import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtendedMcpServer } from "../server.js";

const { mockGetCloudBaseManager, mockGetEnvInfo, mockGetEnvId } = vi.hoisted(() => ({
  mockGetCloudBaseManager: vi.fn(),
  mockGetEnvInfo: vi.fn(),
  mockGetEnvId: vi.fn(),
}));

vi.mock("../cloudbase-manager.js", () => ({
  getCloudBaseManager: mockGetCloudBaseManager,
  // The guard resolves envId through the shared non-throwing resolver, which
  // consults the envManager slot last. Tests pin it to "no cached env".
  getCachedEnvId: () => null,
  getEnvId: mockGetEnvId,
}));

vi.mock("./project-config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./project-config.js")>()),
  readProjectEnvId: () => null,
}));

import {
  TOOL_ENV_REQUIREMENTS,
  __resetEnvCapabilityCacheForTests,
  clearEnvCapabilityCache,
  guardEnvCapability,
} from "./env-capability-guard.js";
import { runWithCloudMode } from "./cloud-mode.js";
import { ToolPayloadError } from "./tool-result.js";

function createServer(envId = "env-test"): ExtendedMcpServer {
  return {
    cloudBaseOptions: { envId, region: "ap-shanghai" },
    logger: vi.fn(),
  } as unknown as ExtendedMcpServer;
}

function mockEnvInfo(envInfo: Record<string, unknown>) {
  mockGetEnvInfo.mockResolvedValue({ EnvInfo: envInfo });
}

function parseResult(result: any) {
  return JSON.parse(result.content[0].text);
}

describe("guardEnvCapability", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetEnvCapabilityCacheForTests();
    mockGetCloudBaseManager.mockResolvedValue({
      env: { getEnvInfo: mockGetEnvInfo },
    });
    mockGetEnvId.mockRejectedValue(
      new ToolPayloadError({ code: "ENV_REQUIRED", message: "env required" }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    __resetEnvCapabilityCacheForTests();
    delete process.env.CLOUDBASE_ENV_ID;
    delete process.env.CLOUDBASE_LOCAL_ENDPOINT;
  });

  it("allows queryPgDatabase on a PostgreSQL environment", async () => {
    mockEnvInfo({ PostgreSQL: [{ InstanceName: "pg-1" }], Meta: [] });

    const decision = await guardEnvCapability(createServer(), {
      toolName: "queryPgDatabase",
      args: { action: "objects" },
    });

    expect(decision.intercept).toBe(false);
  });

  it("blocks queryMysqlDatabase on a PostgreSQL environment with a PG replacement", async () => {
    mockEnvInfo({ PostgreSQL: [{ InstanceName: "pg-1" }], Meta: [] });

    const decision = await guardEnvCapability(createServer(), {
      toolName: "queryMysqlDatabase",
      args: { action: "runQuery" },
    });

    expect(decision.intercept).toBe(true);
    if (!decision.intercept) return;
    const payload = parseResult(decision.result);
    expect(decision.result.isError).toBe(true);
    expect(payload).toMatchObject({
      success: false,
      errorCode: "CAPABILITY_UNAVAILABLE",
      nextActions: [
        {
          tool: "queryPgDatabase",
          action: "sql",
        },
      ],
    });
    expect(payload.nextActions[0].params).toBeUndefined();
  });

  it("blocks managePgDatabase on a non-PostgreSQL environment with a MySQL replacement", async () => {
    mockEnvInfo({ PostgreSQL: [], Meta: [] });

    const decision = await guardEnvCapability(createServer(), {
      toolName: "managePgDatabase",
      args: { action: "execute" },
    });

    expect(decision.intercept).toBe(true);
    if (!decision.intercept) return;
    const payload = parseResult(decision.result);
    expect(payload.errorCode).toBe("CAPABILITY_UNAVAILABLE");
    expect(payload.nextActions[0]).toMatchObject({
      tool: "manageMysqlDatabase",
      action: "runStatement",
    });
    expect(payload.data.replacementCanCompleteTask).toBe(true);
  });

  it("要求传统模式时把传统模式说明页带进回执", async () => {
    mockEnvInfo({ PostgreSQL: [{ InstanceName: "pg-1" }], Meta: [] });

    const decision = await guardEnvCapability(createServer(), {
      toolName: "queryMysqlDatabase",
      args: { action: "runQuery" },
    });

    expect(decision.intercept).toBe(true);
    if (!decision.intercept) return;
    const payload = parseResult(decision.result);
    const classicDoc = "https://docs.cloudbase.net/quick-start/classic-overview";
    expect(payload.doc_links).toEqual([classicDoc]);
    expect(payload.message).toContain(classicDoc);
  });

  it("要求 PG 时把 PG 模式说明页带进回执", async () => {
    mockEnvInfo({ PostgreSQL: [], Meta: [] });

    const decision = await guardEnvCapability(createServer(), {
      toolName: "queryPgDatabase",
      args: { action: "objects" },
    });

    expect(decision.intercept).toBe(true);
    if (!decision.intercept) return;
    const payload = parseResult(decision.result);
    const pgDoc = "https://docs.cloudbase.net/quick-start/pg-overview";
    expect(payload.doc_links).toEqual([pgDoc]);
    expect(payload.message).toContain(pgDoc);
  });

  it("reads the legacy PostgreSQL signal when profile is absent", async () => {
    mockEnvInfo({ PostgreSQL: [{ InstanceName: "pg-1" }] });

    const decision = await guardEnvCapability(createServer(), {
      toolName: "manageMysqlDatabase",
      args: { action: "runStatement" },
    });

    expect(decision.intercept).toBe(true);
  });

  it("blocks modifyDataModel on PG with PG_HAS_NO_DATA_MODEL", async () => {
    mockEnvInfo({ PostgreSQL: [{ InstanceName: "pg-1" }], Meta: [] });

    const decision = await guardEnvCapability(createServer(), {
      toolName: "modifyDataModel",
      args: { action: "create" },
    });

    expect(decision.intercept).toBe(true);
    if (!decision.intercept) return;
    const payload = parseResult(decision.result);
    expect(payload.errorCode).toBe("PG_HAS_NO_DATA_MODEL");
    expect(payload.data).toMatchObject({
      detectedCapability: "postgres",
      requiredCapability: "non-postgres",
    });
    expect(payload.nextActions[0]).toMatchObject({
      tool: "queryPgDatabase",
      action: "sql",
      required_params: ["sql"],
    });
    // 传统模式说明页：数据模型只在传统模式存在。
    expect(payload.doc_links).toEqual([
      "https://docs.cloudbase.net/quick-start/classic-overview",
    ]);
  });

  it("lets both data model tools through on a classic environment", async () => {
    mockEnvInfo({ PostgreSQL: [], Meta: [] });

    for (const toolName of ["manageDataModel", "modifyDataModel"]) {
      const decision = await guardEnvCapability(createServer(), {
        toolName,
        args: { action: "create" },
      });
      expect(decision.intercept).toBe(false);
    }
  });

  it("blocks a write tool when the environment type is unknown", async () => {
    mockGetEnvInfo.mockRejectedValue(new Error("network down"));

    const decision = await guardEnvCapability(createServer(), {
      toolName: "manageStorage",
      args: { action: "upload", cloudPath: "a.txt" },
    });

    expect(decision.intercept).toBe(true);
    if (!decision.intercept) return;
    const payload = parseResult(decision.result);
    expect(payload.errorCode).toBe("ENV_TYPE_UNKNOWN");
    expect(decision.result.isError).toBe(true);
  });

  it("allows a read tool with a warning when the environment type is unknown", async () => {
    mockGetEnvInfo.mockRejectedValue(new Error("network down"));

    const decision = await guardEnvCapability(createServer(), {
      toolName: "queryStorage",
      args: { action: "list", cloudPath: "/" },
    });

    expect(decision.intercept).toBe(false);
    if (!decision.intercept) {
      expect(decision.warning).toContain("queryStorage");
    }
  });

  it("marks the PG storage write replacement as non-equivalent and says to use SDK or console", async () => {
    mockEnvInfo({ PostgreSQL: [{ InstanceName: "pg-1" }], Meta: [] });

    const decision = await guardEnvCapability(createServer(), {
      toolName: "manageStorage",
      args: { action: "upload", cloudPath: "a.txt" },
    });

    expect(decision.intercept).toBe(true);
    if (!decision.intercept) return;
    const payload = parseResult(decision.result);
    expect(payload.nextActions[0]).toMatchObject({
      tool: "queryPgStorage",
      action: "uploadPlan",
    });
    expect(payload.data.replacementCanCompleteTask).toBe(false);
    expect(payload.message).toContain("SDK 或控制台");
  });

  it("blocks queryStorage on a PostgreSQL environment", async () => {
    mockEnvInfo({ PostgreSQL: [{ InstanceName: "pg-1" }], Meta: [] });

    const decision = await guardEnvCapability(createServer(), {
      toolName: "queryStorage",
      args: { action: "list", cloudPath: "/" },
    });

    expect(decision.intercept).toBe(true);
    if (!decision.intercept) return;
    expect(parseResult(decision.result).nextActions[0]).toMatchObject({
      tool: "queryPgStorage",
      action: "buckets",
    });
  });

  it("blocks queryPgStorage on a non-PostgreSQL environment", async () => {
    mockEnvInfo({ PostgreSQL: [], Meta: [] });

    const decision = await guardEnvCapability(createServer("env-classic"), {
      toolName: "queryPgStorage",
      args: { action: "buckets" },
    });

    expect(decision.intercept).toBe(true);
    if (!decision.intercept) return;
    expect(parseResult(decision.result).nextActions[0]).toMatchObject({
      tool: "queryStorage",
      action: "list",
    });
  });

  it("caches a successful probe for 60 seconds", async () => {
    mockEnvInfo({ PostgreSQL: [{ InstanceName: "pg-1" }], Meta: [] });
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);

    await guardEnvCapability(createServer(), { toolName: "queryPgDatabase", args: {} });
    now.mockReturnValue(1_000_000 + 59_000);
    await guardEnvCapability(createServer(), { toolName: "queryPgDatabase", args: {} });
    expect(mockGetEnvInfo).toHaveBeenCalledTimes(1);

    now.mockReturnValue(1_000_000 + 61_000);
    await guardEnvCapability(createServer(), { toolName: "queryPgDatabase", args: {} });
    expect(mockGetEnvInfo).toHaveBeenCalledTimes(2);
  });

  it("does not cache a failed probe", async () => {
    mockGetEnvInfo
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValue({
        EnvInfo: { PostgreSQL: [{ InstanceName: "pg-1" }], Meta: [] },
      });

    const first = await guardEnvCapability(createServer("env-flaky"), {
      toolName: "queryPgDatabase",
      args: {},
    });
    expect(first.intercept).toBe(false);
    if (!first.intercept) {
      expect(first.warning).toBeDefined();
    }

    const second = await guardEnvCapability(createServer("env-flaky"), {
      toolName: "queryMysqlDatabase",
      args: {},
    });
    expect(second.intercept).toBe(true);
    expect(mockGetEnvInfo).toHaveBeenCalledTimes(2);
  });

  it("leaves an unauthenticated probe to the handler instead of reporting ENV_TYPE_UNKNOWN", async () => {
    mockGetCloudBaseManager.mockRejectedValue(
      new ToolPayloadError({ code: "AUTH_REQUIRED", message: "login first" }),
    );

    const decision = await guardEnvCapability(createServer("env-no-auth"), {
      toolName: "managePgDatabase",
      args: { action: "execute" },
    });

    // The handler's AUTH_REQUIRED + next_step is the actionable answer; the gate
    // has no environment verdict to offer here.
    expect(decision).toEqual({ intercept: false });
  });

  it("clears the cache after an environment change", async () => {
    mockEnvInfo({ PostgreSQL: [{ InstanceName: "pg-1" }] });

    await guardEnvCapability(createServer("env-clear"), {
      toolName: "queryPgDatabase",
      args: {},
    });
    clearEnvCapabilityCache("env-clear");
    await guardEnvCapability(createServer("env-clear"), {
      toolName: "queryPgDatabase",
      args: {},
    });

    expect(mockGetEnvInfo).toHaveBeenCalledTimes(2);
  });

  it("covers every environment-dependent tool with a requirement", () => {
    const toolNames = [
      "manageAppAuth",
      "manageAuthUsers",
      "manageDataModel",
      "manageMysqlDatabase",
      "managePgDatabase",
      "manageStorage",
      "modifyDataModel",
      "queryAppAuth",
      "queryMysqlDatabase",
      "queryPgDatabase",
      "queryPgStorage",
      "queryStorage",
    ];
    expect(Object.keys(TOOL_ENV_REQUIREMENTS).sort()).toEqual(toolNames.sort());

    const registered = new Set(toolNames);
    for (const requirement of Object.values(TOOL_ENV_REQUIREMENTS)) {
      if (requirement.replacement) {
        expect(registered.has(requirement.replacement.tool)).toBe(true);
      }
    }
  });

  it("never requires an environment probe when no envId is configured", async () => {
    const server = { cloudBaseOptions: {}, logger: vi.fn() } as unknown as ExtendedMcpServer;

    const decision = await guardEnvCapability(server, {
      toolName: "manageStorage",
      args: {},
    });

    expect(decision.intercept).toBe(false);
    expect(mockGetEnvId).toHaveBeenCalled();
    expect(mockGetCloudBaseManager).not.toHaveBeenCalled();
  });

  it("probes the envId that set_env published to CLOUDBASE_ENV_ID", async () => {
    // `auth(action=set_env)` only writes the envManager slot and the process env
    // var; cloudBaseOptions stays empty. The gate must still see that env.
    process.env.CLOUDBASE_ENV_ID = "env-from-set-env";
    mockEnvInfo({ PostgreSQL: [{ InstanceName: "pg-1" }], Meta: [] });
    const server = { cloudBaseOptions: {}, logger: vi.fn() } as unknown as ExtendedMcpServer;

    const decision = await guardEnvCapability(server, {
      toolName: "manageStorage",
      args: { action: "upload" },
    });

    expect(decision.intercept).toBe(true);
    expect(mockGetCloudBaseManager).toHaveBeenCalledWith(
      expect.objectContaining({
        cloudBaseOptions: expect.objectContaining({ envId: "env-from-set-env" }),
        requireEnvId: true,
      }),
    );
  });

  it("gates the envId passed in args, not cloudBaseOptions", async () => {
    // Handlers resolve `args.envId ?? cloudBaseOptions.envId`; the gate must
    // evaluate the same environment or it would clear env A while calling env B.
    mockEnvInfo({ PostgreSQL: [{ InstanceName: "pg-1" }], Meta: [] });
    const server = createServer("env-from-options");

    await guardEnvCapability(server, {
      toolName: "manageStorage",
      args: { action: "upload", envId: "env-from-args" },
    });

    expect(mockGetCloudBaseManager).toHaveBeenCalledWith(
      expect.objectContaining({
        cloudBaseOptions: expect.objectContaining({ envId: "env-from-args" }),
      }),
    );
  });

  it("lets queryAppAuth login-config actions through on non-v4 environments", async () => {
    mockEnvInfo({
      Auth: { AuthKind: "pg-auth" },
      PostgreSQL: [{ InstanceName: "pg-1" }],
      Meta: [],
    });

    const decision = await guardEnvCapability(createServer(), {
      toolName: "queryAppAuth",
      args: { action: "getLoginConfig" },
    });

    expect(decision.intercept).toBe(false);
    expect(mockGetEnvInfo).not.toHaveBeenCalled();
  });

  it("blocks manageAuthUsers.list on auth_v3 with CLI guidance and no empty list", async () => {
    mockEnvInfo({
      Auth: { AuthKind: "pg-auth" },
      PostgreSQL: [{ InstanceName: "pg-1" }],
      Meta: [],
    });

    const decision = await guardEnvCapability(createServer(), {
      toolName: "manageAuthUsers",
      args: { action: "list" },
    });

    expect(decision.intercept).toBe(true);
    if (!decision.intercept) return;
    const payload = parseResult(decision.result);
    expect(payload).toMatchObject({
      success: false,
      errorCode: "CAPABILITY_UNAVAILABLE",
      retryable: false,
      data: {
        authVersion: "auth_v3",
        legacyCommand: "tcb user list",
      },
    });
    expect(payload.users).toBeUndefined();
    expect(payload.next_step).toContain("tcb user list");
    expect(payload.next_step).toContain("不要原样重试");
    expect(payload.consoleUrl).toContain("env-test");
  });

  it("blocks email-template reads when auth version is unknown", async () => {
    mockEnvInfo({ PostgreSQL: [{ InstanceName: "pg-1" }], Meta: [] });

    const decision = await guardEnvCapability(createServer(), {
      toolName: "queryAppAuth",
      args: { action: "listEmailTemplates" },
    });

    expect(decision.intercept).toBe(true);
    if (!decision.intercept) return;
    const payload = parseResult(decision.result);
    expect(payload.errorCode).toBe("ENV_TYPE_UNKNOWN");
    expect(payload.retryable).toBe(true);
    expect(payload.templates).toBeUndefined();
    expect(payload.data.authVersion).toBe("unknown");
  });

  it("allows manageAuthUsers on auth_v4", async () => {
    mockEnvInfo({
      Auth: { AuthKind: "supabase-auth" },
      PostgreSQL: [{ InstanceName: "pg-1" }],
      Meta: [],
    });

    const decision = await guardEnvCapability(createServer(), {
      toolName: "manageAuthUsers",
      args: { action: "list" },
    });

    expect(decision.intercept).toBe(false);
  });

  it("caches backend and auth dimensions independently for 60 seconds", async () => {
    mockEnvInfo({
      Auth: { AuthKind: "supabase-auth" },
      PostgreSQL: [{ InstanceName: "pg-1" }],
      Meta: [],
    });
    const now = vi.spyOn(Date, "now").mockReturnValue(2_000_000);

    await guardEnvCapability(createServer(), {
      toolName: "queryPgDatabase",
      args: { action: "sql" },
    });
    await guardEnvCapability(createServer(), {
      toolName: "manageAuthUsers",
      args: { action: "list" },
    });
    expect(mockGetEnvInfo).toHaveBeenCalledTimes(1);

    now.mockReturnValue(2_000_000 + 61_000);
    await guardEnvCapability(createServer(), {
      toolName: "manageAuthUsers",
      args: { action: "list" },
    });
    expect(mockGetEnvInfo).toHaveBeenCalledTimes(2);
  });

  it("does not extend a dimension TTL when later calls keep hitting the cache", async () => {
    mockEnvInfo({
      Auth: { AuthKind: "supabase-auth" },
      PostgreSQL: [{ InstanceName: "pg-1" }],
      Meta: [],
    });
    const now = vi.spyOn(Date, "now").mockReturnValue(3_000_000);

    await guardEnvCapability(createServer(), {
      toolName: "queryPgDatabase",
      args: { action: "sql" },
    });
    now.mockReturnValue(3_000_000 + 30_000);
    await guardEnvCapability(createServer(), {
      toolName: "manageAuthUsers",
      args: { action: "list" },
    });
    now.mockReturnValue(3_000_000 + 59_000);
    await guardEnvCapability(createServer(), {
      toolName: "queryPgDatabase",
      args: { action: "sql" },
    });
    expect(mockGetEnvInfo).toHaveBeenCalledTimes(1);

    now.mockReturnValue(3_000_000 + 61_000);
    await guardEnvCapability(createServer(), {
      toolName: "manageAuthUsers",
      args: { action: "list" },
    });
    expect(mockGetEnvInfo).toHaveBeenCalledTimes(2);
  });

  it("surfaces AUTH_REQUIRED on auth_v4 tools instead of falling through", async () => {
    mockGetCloudBaseManager.mockRejectedValue(
      new ToolPayloadError({ code: "AUTH_REQUIRED", message: "login first" }),
    );

    const decision = await guardEnvCapability(createServer(), {
      toolName: "manageAuthUsers",
      args: { action: "delete", ids: ["user-1"] },
    });

    expect(decision.intercept).toBe(true);
    if (!decision.intercept) return;
    const payload = parseResult(decision.result);
    expect(payload.code).toBe("AUTH_REQUIRED");
    expect(payload.errorCode).not.toBe("CAPABILITY_UNAVAILABLE");
    expect(payload.errorCode).not.toBe("ENV_TYPE_UNKNOWN");
  });

  it("does not treat a failed auth probe as a missing Auth.Version verdict", async () => {
    mockGetEnvInfo.mockRejectedValue(new Error("network down"));

    const decision = await guardEnvCapability(createServer(), {
      toolName: "manageAuthUsers",
      args: { action: "list" },
    });

    expect(decision.intercept).toBe(true);
    if (!decision.intercept) return;
    const payload = parseResult(decision.result);
    expect(payload.success).toBe(false);
    expect(payload.retryable).toBe(true);
    expect(payload.errorCode).not.toBe("CAPABILITY_UNAVAILABLE");
    expect(payload.errorCode).not.toBe("ENV_TYPE_UNKNOWN");
    expect(payload.message).toContain("network down");
  });

  it("still fail-closes auth_v4 reads when the probe succeeds without Auth.Version", async () => {
    mockEnvInfo({ PostgreSQL: [{ InstanceName: "pg-1" }], Meta: [] });

    const decision = await guardEnvCapability(createServer(), {
      toolName: "queryAppAuth",
      args: { action: "listEmailTemplates" },
    });

    expect(decision.intercept).toBe(true);
    if (!decision.intercept) return;
    const payload = parseResult(decision.result);
    expect(payload.errorCode).toBe("ENV_TYPE_UNKNOWN");
    expect(payload.retryable).toBe(true);
  });

  it("gates manageAuthUsers when envId is omitted and only login state has the environment", async () => {
    mockGetEnvId.mockResolvedValue("env-from-login");
    mockEnvInfo({
      Auth: { AuthKind: "pg-auth" },
      PostgreSQL: [{ InstanceName: "pg-1" }],
      Meta: [],
    });
    const server = { cloudBaseOptions: {}, logger: vi.fn() } as unknown as ExtendedMcpServer;

    const decision = await guardEnvCapability(server, {
      toolName: "manageAuthUsers",
      args: { action: "delete", ids: ["user-1"] },
    });

    expect(mockGetEnvId).toHaveBeenCalledWith(server.cloudBaseOptions);
    expect(mockGetCloudBaseManager).toHaveBeenCalledWith(
      expect.objectContaining({
        cloudBaseOptions: expect.objectContaining({ envId: "env-from-login" }),
        requireEnvId: true,
      }),
    );
    expect(decision.intercept).toBe(true);
    if (!decision.intercept) return;
    const payload = parseResult(decision.result);
    expect(payload).toMatchObject({
      success: false,
      errorCode: "CAPABILITY_UNAVAILABLE",
      retryable: false,
      data: { envId: "env-from-login", authVersion: "auth_v3" },
    });
    expect(payload.next_step).toContain("不要原样重试");
  });

  it("gates email-template reads when envId is omitted and getEnvId auto-binds the only environment", async () => {
    mockGetEnvId.mockResolvedValue("env-auto-bound");
    mockEnvInfo({
      Auth: { AuthKind: "pg-auth" },
      PostgreSQL: [{ InstanceName: "pg-1" }],
      Meta: [],
    });
    const server = { cloudBaseOptions: {}, logger: vi.fn() } as unknown as ExtendedMcpServer;

    const decision = await guardEnvCapability(server, {
      toolName: "queryAppAuth",
      args: { action: "listEmailTemplates" },
    });

    expect(decision.intercept).toBe(true);
    if (!decision.intercept) return;
    expect(parseResult(decision.result)).toMatchObject({
      errorCode: "CAPABILITY_UNAVAILABLE",
      retryable: false,
      data: { envId: "env-auto-bound", authVersion: "auth_v3" },
    });
  });

  it("gates resetEmailTemplate in cloud mode when getEnvId auto-binds the request environment", async () => {
    mockGetEnvId.mockResolvedValue("env-cloud-bound");
    mockEnvInfo({
      Auth: { AuthKind: "pg-auth" },
      PostgreSQL: [{ InstanceName: "pg-1" }],
      Meta: [],
    });
    const server = {
      cloudBaseOptions: { secretId: "sid", secretKey: "skey" },
      logger: vi.fn(),
    } as unknown as ExtendedMcpServer;

    const decision = await runWithCloudMode(true, () =>
      guardEnvCapability(server, {
        toolName: "manageAppAuth",
        args: { action: "resetEmailTemplate", template: "confirmation" },
      }),
    );

    expect(mockGetEnvId).toHaveBeenCalledWith(server.cloudBaseOptions);
    expect(decision.intercept).toBe(true);
    if (!decision.intercept) return;
    expect(parseResult(decision.result)).toMatchObject({
      errorCode: "CAPABILITY_UNAVAILABLE",
      retryable: false,
      data: { envId: "env-cloud-bound" },
    });
  });

  it("leaves AUTH_REQUIRED to the handler when envId is omitted and login is missing", async () => {
    mockGetEnvId.mockRejectedValue(
      new ToolPayloadError({ code: "AUTH_REQUIRED", message: "login first" }),
    );
    const server = { cloudBaseOptions: {}, logger: vi.fn() } as unknown as ExtendedMcpServer;

    const decision = await guardEnvCapability(server, {
      toolName: "manageAuthUsers",
      args: { action: "list" },
    });

    expect(decision).toEqual({ intercept: false });
    expect(mockGetCloudBaseManager).not.toHaveBeenCalled();
  });

  it("skips probing when a local endpoint short-circuits env resolution", async () => {
    process.env.CLOUDBASE_LOCAL_ENDPOINT = "http://127.0.0.1:8797";
    mockGetEnvId.mockResolvedValue("env-from-login");
    mockEnvInfo({
      Auth: { AuthKind: "pg-auth" },
      PostgreSQL: [{ InstanceName: "pg-1" }],
      Meta: [],
    });
    const server = { cloudBaseOptions: {}, logger: vi.fn() } as unknown as ExtendedMcpServer;

    const decision = await guardEnvCapability(server, {
      toolName: "manageAuthUsers",
      args: { action: "list" },
    });

    expect(decision).toEqual({ intercept: false });
    expect(mockGetEnvId).not.toHaveBeenCalled();
    expect(mockGetCloudBaseManager).not.toHaveBeenCalled();
  });

  it("keeps explicit success=false and retryable=true on a probe payload", async () => {
    mockGetCloudBaseManager.mockRejectedValue(
      new ToolPayloadError({
        code: "AUTH_REQUIRED",
        message: "login first",
        success: true,
        retryable: false,
      }),
    );

    const decision = await guardEnvCapability(createServer(), {
      toolName: "manageAuthUsers",
      args: { action: "list" },
    });

    expect(decision.intercept).toBe(true);
    if (!decision.intercept) return;
    const payload = parseResult(decision.result);
    expect(payload.success).toBe(false);
    expect(payload.retryable).toBe(true);
  });
});
