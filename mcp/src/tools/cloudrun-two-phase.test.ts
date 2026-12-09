import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const { mockGetCloudBaseManager, mockGetEnvId } = vi.hoisted(() => ({
  mockGetCloudBaseManager: vi.fn(),
  mockGetEnvId: vi.fn(),
}));

vi.mock("../cloudbase-manager.js", () => ({
  getCloudBaseManager: mockGetCloudBaseManager,
  getEnvId: mockGetEnvId,
}));

type RegisteredTool = { meta: any; handler: (args: any) => Promise<any> };

async function createCloudRunTools() {
  const tools: Record<string, RegisteredTool> = {};
  const server: any = {
    cloudBaseOptions: {},
    ide: "CodeBuddy",
    server: { sendLoggingMessage: vi.fn() },
    registerTool: vi.fn((name: string, meta: any, handler: (args: any) => Promise<any>) => {
      tools[name] = { meta, handler };
    }),
  };
  const { registerCloudRunTools } = await import("./cloudrun.js");
  registerCloudRunTools(server);
  return { tools, server };
}

function parseToolResult(res: any) {
  return JSON.parse(res.content[0].text);
}

/** 线上签发地址：host 来自 DescribeCloudBaseBuildService 的真实返回体，路径与签名是占位值。 */
const VALID_UPLOAD_URL =
  "https://cloudbaserun-code-cos.cloudbase.net/pkg/placeholder/pkg.zip?q-signature=placeholder";
const LEGACY_COS_UPLOAD_URL =
  "https://build-1250000000.cos.ap-shanghai.myqcloud.com/pkg/code.zip?sign=placeholder";

function makeManager(options: {
  uploadUrl?: string;
  detailExists?: boolean;
  detailServerConfig?: Record<string, unknown>;
  onCall?: (action: string, param: any) => void;
} = {}) {
  const calls: Array<{ service: string; version: string; action: string; param: any }> = [];
  const call = vi.fn(async ({ Action, Param }: { Action: string; Param: any }) => {
    calls.push({ service: "", version: "", action: Action, param: Param });
    options.onCall?.(Action, Param);
    if (Action === "DescribeEnvBaseInfo") {
      return { IsExist: true, EnvBaseInfo: { Status: "normal" } };
    }
    if (Action === "DescribeCloudBaseBuildService") {
      return {
        Response: {
          UploadUrl: options.uploadUrl ?? VALID_UPLOAD_URL,
          UploadHeaders: [{ Key: "x-cos-security-token", Value: "placeholder" }],
          PackageName: "pkg-2f8c1a.zip",
          PackageVersion: "v1",
          RequestId: "req-a",
        },
      };
    }
    return { Response: { TaskId: 42, RequestId: "req-b" } };
  });
  const commonService = vi.fn(() => ({ call }));
  const manager = {
    commonService,
    cloudrun: {
      detail: vi.fn(async () => {
        if (!options.detailExists) throw Object.assign(new Error("ResourceNotFound.ServerNotFound"), { code: "ResourceNotFound.ServerNotFound" });
        return { ServerConfig: options.detailServerConfig ?? {} };
      }),
      deploy: vi.fn(async () => ({})),
      getDeployRecords: vi.fn(async () => ({})),
    },
  };
  return { manager, commonService, call, calls, deploy: manager.cloudrun.deploy };
}

async function issueReceipt(tools: Record<string, RegisteredTool>) {
  const res = await tools.queryCloudRun.handler({
    action: "getUploadUrl",
    serverName: "my-service",
  });
  return parseToolResult(res).data.package;
}

describe("cloudrun two-phase deploy", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetEnvId.mockResolvedValue("env-abc");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("phase A returns a server-issued URL, headers and a bound receipt", async () => {
    const { manager } = makeManager();
    mockGetCloudBaseManager.mockReturnValue(manager);
    const { tools } = await createCloudRunTools();

    const res = parseToolResult(
      await tools.queryCloudRun.handler({ action: "getUploadUrl", serverName: "my-service" }),
    );

    expect(res.success).toBe(true);
    expect(res.data.uploadUrl).toBe(VALID_UPLOAD_URL);
    expect(res.data.uploadHeaders).toHaveLength(1);
    expect(res.data.package).toMatchObject({
      envId: "env-abc",
      serverName: "my-service",
      packageName: "pkg-2f8c1a.zip",
      packageVersion: "v1",
    });
    expect(res.data.usage).toMatchObject({
      method: "PUT",
      followRedirects: false,
      allowedHost: "cloudbaserun-code-cos.cloudbase.net",
    });
  });

  it("phase A still accepts a server-issued COS domain URL", async () => {
    const { manager } = makeManager({ uploadUrl: LEGACY_COS_UPLOAD_URL });
    mockGetCloudBaseManager.mockReturnValue(manager);
    const { tools } = await createCloudRunTools();

    const res = parseToolResult(
      await tools.queryCloudRun.handler({ action: "getUploadUrl", serverName: "my-service" }),
    );
    expect(res.success).toBe(true);
    expect(res.data.usage.allowedHost).toBe("build-1250000000.cos.ap-shanghai.myqcloud.com");
  });

  it("phase A refuses a server-issued URL that points at cloud metadata", async () => {
    const { manager } = makeManager({
      uploadUrl: "https://169.254.169.254/latest/meta-data/iam/security-credentials/",
    });
    mockGetCloudBaseManager.mockReturnValue(manager);
    const { tools } = await createCloudRunTools();

    await expect(
      tools.queryCloudRun.handler({ action: "getUploadUrl", serverName: "my-service" }),
    ).rejects.toThrow(/upload_url/);
  });

  it("phase B schema rejects address-return fields (no uploadUrl / endpoint / service)", async () => {
    const { manager } = makeManager();
    mockGetCloudBaseManager.mockReturnValue(manager);
    const { tools } = await createCloudRunTools();
    const schema = z.object(tools.manageCloudRun.meta.inputSchema);

    const base = {
      action: "deploy",
      serverName: "my-service",
      package: await issueReceipt(tools),
    };
    expect(schema.safeParse(base).success).toBe(true);
    // package 是 strict：地址回流字段在 schema 校验阶段就被拒绝，不会进入 handler。
    for (const extra of [
      { uploadUrl: VALID_UPLOAD_URL },
      { uploadHeaders: [] },
      { endpoint: "https://evil.example.com" },
      { service: "tcbr" },
      { action: "CreateCloudRunServer" },
      { bucket: "other-bucket" },
      { region: "ap-shanghai" },
    ]) {
      expect(schema.safeParse({ ...base, package: { ...base.package, ...extra } }).success).toBe(
        false,
      );
    }
  });

  function deployParamsOf(deploy: any): any[] {
    return deploy.mock.calls.map((c: any[]) => c[0]);
  }

  it("phase B delegates to the SDK deploy path with only the package receipt", async () => {
    const { manager, call, deploy } = makeManager();
    mockGetCloudBaseManager.mockReturnValue(manager);
    const { tools } = await createCloudRunTools();
    const receipt = await issueReceipt(tools);

    const res = parseToolResult(
      await tools.manageCloudRun.handler({
        action: "deploy",
        serverName: "my-service",
        package: receipt,
        waitRegistration: false,
      }),
    );

    expect(res.success).toBe(true);
    expect(res.data.deployMode).toBe("package");
    const params = deployParamsOf(deploy);
    expect(params).toHaveLength(1);
    expect(params[0]).toMatchObject({
      serverName: "my-service",
      serverType: "container",
      packageInfo: { PackageName: "pkg-2f8c1a.zip", PackageVersion: "v1" },
      deployInfo: { ReleaseType: "FULL" },
      serverConfig: { Port: 8080 },
    });
    expect(params[0].targetPath).toBeUndefined();
    expect(JSON.stringify(params[0])).not.toContain("http");
    // 不再自己拼 Create/UpdateCloudRunServer 请求，这两条 Action 由 SDK 内部发起。
    const actions = call.mock.calls.map((c: any[]) => c[0].Action);
    expect(actions).not.toContain("CreateCloudRunServer");
    expect(actions).not.toContain("UpdateCloudRunServer");
  });

  it("phase B keeps an explicit serverType and does not force a port on function services", async () => {
    const { manager, deploy } = makeManager({ detailExists: true });
    mockGetCloudBaseManager.mockReturnValue(manager);
    const { tools } = await createCloudRunTools();
    const receipt = await issueReceipt(tools);

    const res = parseToolResult(
      await tools.manageCloudRun.handler({
        action: "deploy",
        serverName: "my-service",
        serverType: "function",
        package: receipt,
        waitRegistration: false,
      }),
    );

    expect(res.success).toBe(true);
    const params = deployParamsOf(deploy);
    expect(params).toHaveLength(1);
    expect(params[0].serverType).toBe("function");
    expect(params[0].serverConfig?.Port).toBeUndefined();
    expect(params[0].deployInfo).toEqual({ ReleaseType: "FULL" });
  });

  it("phase B does not overwrite the port of an existing container service", async () => {
    const { manager, deploy } = makeManager({
      detailExists: true,
      detailServerConfig: { Port: 9090 },
    });
    mockGetCloudBaseManager.mockReturnValue(manager);
    const { tools } = await createCloudRunTools();
    const receipt = await issueReceipt(tools);

    const res = parseToolResult(
      await tools.manageCloudRun.handler({
        action: "deploy",
        serverName: "my-service",
        package: receipt,
        waitRegistration: false,
      }),
    );

    expect(res.success).toBe(true);
    const params = deployParamsOf(deploy);
    expect(params).toHaveLength(1);
    // Updating sends no Port at all, so the SDK cannot push 8080 onto a service using 9090.
    expect(params[0].serverConfig?.Port).toBeUndefined();
    expect(params[0].deployInfo).toEqual({ ReleaseType: "FULL" });
  });

  it("phase B keeps an explicitly requested port when updating an existing service", async () => {
    const { manager, deploy } = makeManager({
      detailExists: true,
      detailServerConfig: { Port: 9090 },
    });
    mockGetCloudBaseManager.mockReturnValue(manager);
    const { tools } = await createCloudRunTools();
    const receipt = await issueReceipt(tools);

    await tools.manageCloudRun.handler({
      action: "deploy",
      serverName: "my-service",
      serverConfig: { Port: 9091 },
      package: receipt,
      waitRegistration: false,
    });

    expect(deployParamsOf(deploy)[0].serverConfig?.Port).toBe(9091);
  });

  it("phase B keeps an explicitly requested port when creating a service", async () => {
    const { manager, deploy } = makeManager();
    mockGetCloudBaseManager.mockReturnValue(manager);
    const { tools } = await createCloudRunTools();
    const receipt = await issueReceipt(tools);

    await tools.manageCloudRun.handler({
      action: "deploy",
      serverName: "my-service",
      serverConfig: { Port: 7070 },
      package: receipt,
      waitRegistration: false,
    });

    expect(deployParamsOf(deploy)[0].serverConfig?.Port).toBe(7070);
  });

  it("phase B refuses a receipt issued for another environment", async () => {
    const { manager, deploy } = makeManager();
    mockGetCloudBaseManager.mockReturnValue(manager);
    const { tools } = await createCloudRunTools();
    const receipt = await issueReceipt(tools);
    deploy.mockClear();

    await expect(
      tools.manageCloudRun.handler({
        action: "deploy",
        serverName: "my-service",
        package: { ...receipt, envId: "env-other" },
      }),
    ).rejects.toThrow(/receipt_env_mismatch/);
    expect(deploy).not.toHaveBeenCalled();
  });

  it("phase B refuses a receipt mixed with a local code source", async () => {
    const { manager, deploy } = makeManager();
    mockGetCloudBaseManager.mockReturnValue(manager);
    const { tools } = await createCloudRunTools();
    const receipt = await issueReceipt(tools);
    deploy.mockClear();

    await expect(
      tools.manageCloudRun.handler({
        action: "deploy",
        serverName: "my-service",
        targetPath: "/tmp/project",
        package: receipt,
      }),
    ).rejects.toThrow(/只接受一种代码来源/);
    expect(deploy).not.toHaveBeenCalled();
  });

  it("cloud mode keeps the tool registered and rejects only local actions", async () => {
    const { manager } = makeManager();
    mockGetCloudBaseManager.mockReturnValue(manager);
    vi.stubEnv("CLOUDBASE_MCP_CLOUD_MODE", "true");
    const { shouldRegisterTool } = await import("../utils/cloud-mode.js");
    expect(shouldRegisterTool("manageCloudRun")).toBe(true);

    const { tools } = await createCloudRunTools();
    await expect(
      tools.manageCloudRun.handler({ action: "run", serverName: "my-service" }),
    ).rejects.toThrow(/cloud mode/);
    await expect(
      tools.manageCloudRun.handler({
        action: "deploy",
        serverName: "my-service",
        targetPath: "/tmp/project",
      }),
    ).rejects.toThrow(/cloud mode/);
  });

  it("cloud mode still allows a pure-cloud package deploy", async () => {
    const { manager, deploy } = makeManager();
    mockGetCloudBaseManager.mockReturnValue(manager);
    vi.stubEnv("CLOUDBASE_MCP_CLOUD_MODE", "true");
    const { tools } = await createCloudRunTools();
    const receipt = await issueReceipt(tools);

    const res = parseToolResult(
      await tools.manageCloudRun.handler({
        action: "deploy",
        serverName: "my-service",
        package: receipt,
        waitRegistration: false,
      }),
    );
    expect(res.success).toBe(true);
    expect(res.data.deployMode).toBe("package");
    expect(deployParamsOf(deploy)).toHaveLength(1);
  });
});
