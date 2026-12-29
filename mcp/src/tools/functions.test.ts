import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import CloudBase from "@cloudbase/manager-node";
import {
  analyzeFunctionAvailability,
  buildCreateLayerNameWarning,
  buildFunctionOperationErrorMessage,
  DEFAULT_RUNTIME,
  detectFunctionBackend,
  extractFunctionBackend,
  formatRuntimeList,
  functionUpdateMisuseWarnings,
  FUNCTION_V2_DEFAULT_MEMORY_SIZE,
  FUNCTION_V2_DEFAULT_RUNTIME,
  FUNCTION_V2_INSTANCE_SPECS,
  FUNCTION_V2_SUPPORTED_NODEJS_RUNTIMES,
  getDefaultRuntimeForBackend,
  getFunctionRuntimeInfo,
  LAYER_SOFT_WARN,
  layerNameIncludesEnvId,
  pickManageFunctionName,
  registerFunctionTools,
  resolveEventFunctionRuntime,
  resolveFunctionLogWindow,
  resolveFunctionMemorySize,
  shouldInstallDependencyForFunction,
  SUPPORTED_NODEJS_RUNTIMES,
  validateTimerCron,
} from "./functions.js";
import { FUNCTION_IMAGE_CONFIG_COMMON_FIELDS } from "./function-deploy-schema.js";
import {
  FUNCTION_UPDATING_ERROR_CODE,
  FUNCTION_UPDATING_RETRY_AFTER_SECONDS,
  functionUpdatingRuntime,
} from "./function-updating.js";
import type { ExtendedMcpServer } from "../server.js";
import { functions as functionsDict } from "../i18n/locales/modules/functions.js";

const personalCredential = {
  username: "100000000001",
  password: "test-password",
};
const {
  mockCreateFunction,
  mockUpdateFunctionCode,
  mockUpdateFunctionConfig,
  mockGetFunctionDetail,
  mockCreateAccess,
  mockGetCloudBaseManager,
  mockGetEnvId,
  mockLogCloudBaseResult,
  mockIsCloudMode,
  mockCheckDeployConfig,
  mockDeployFunction,
  mockProbeCamCapabilityForLogin,
  mockPublishVersion,
  mockListVersionByFunction,
  mockUpdateFunctionAliasConfig,
  mockGetFunctionAlias,
  mockSearchClsLog,
  mockCheckLogServiceEnabled,
} = vi.hoisted(() => ({
  mockCreateFunction: vi.fn(),
  mockUpdateFunctionCode: vi.fn(),
  mockUpdateFunctionConfig: vi.fn(),
  mockGetFunctionDetail: vi.fn(),
  mockCreateAccess: vi.fn(),
  mockGetCloudBaseManager: vi.fn(),
  mockGetEnvId: vi.fn(),
  mockLogCloudBaseResult: vi.fn(),
  mockIsCloudMode: vi.fn(),
  mockCheckDeployConfig: vi.fn(),
  mockDeployFunction: vi.fn(),
  mockProbeCamCapabilityForLogin: vi.fn(),
  mockPublishVersion: vi.fn(),
  mockListVersionByFunction: vi.fn(),
  mockUpdateFunctionAliasConfig: vi.fn(),
  mockGetFunctionAlias: vi.fn(),
  mockSearchClsLog: vi.fn(),
  mockCheckLogServiceEnabled: vi.fn(),
}));

vi.mock("../cloudbase-manager.js", () => ({
  getCloudBaseManager: mockGetCloudBaseManager,
  getEnvId: mockGetEnvId,
  logCloudBaseResult: mockLogCloudBaseResult,
  probeCamCapabilityForLogin: mockProbeCamCapabilityForLogin,
  extractRequestId: (value: any) => value?.RequestId ?? value?.requestId,
}));

vi.mock("../utils/cloud-mode.js", () => ({
  isCloudMode: mockIsCloudMode,
}));

vi.mock("../utils/logger.js", () => ({
  debug: vi.fn(),
  warn: vi.fn(),
}));

function createMockServer(
  cloudBaseOptionsOverride?: Partial<NonNullable<ExtendedMcpServer["cloudBaseOptions"]>>,
) {
  const tools: Record<
    string,
    {
      meta: any;
      handler: (args: any) => Promise<any>;
    }
  > = {};

  const server: ExtendedMcpServer = {
    cloudBaseOptions: {
      envId: "env-test",
      region: "ap-guangzhou",
      ...cloudBaseOptionsOverride,
    },
    logger: vi.fn(),
    registerTool: vi.fn(
      (name: string, meta: any, handler: (args: any) => Promise<any>) => {
        tools[name] = { meta, handler };
      },
    ),
  } as unknown as ExtendedMcpServer;

  registerFunctionTools(server);

  return { tools };
}

describe("function invocation routing", () => {
  afterEach(() => vi.unstubAllGlobals());

  function setup(
    backend: "cbf" | "scf",
    options?: {
      authConfig?: Record<string, unknown> | null;
      omitCurrentEnvironment?: boolean;
      functionDetail?: Record<string, unknown>;
      cloudBaseOptionsOverride?: Partial<NonNullable<ExtendedMcpServer["cloudBaseOptions"]>>;
    },
  ) {
    const invokeFunction = vi.fn().mockResolvedValue({ RequestId: "scf-request" });
    const getFunctionDetail = vi.fn().mockResolvedValue(
      options?.functionDetail ?? { Type: "Event" },
    );
    const manager: Record<string, unknown> = {
      env: { getEnvInfo: async () => ({ Functions: [{ Backend: backend }] }) },
      functions: { invokeFunction, getFunctionDetail },
    };
    if (!options?.omitCurrentEnvironment) {
      manager.currentEnvironment = () => ({
        getAuthConfig: () =>
          options?.authConfig !== undefined
            ? options.authConfig
            : { envId: "env-test", secretId: "id", secretKey: "key", token: "sts" },
      });
    }
    mockGetCloudBaseManager.mockResolvedValue(manager);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const invoke = () =>
      createMockServer(options?.cloudBaseOptionsOverride).tools.manageFunctions.handler({
        action: "invokeFunction",
        functionName: "hello",
        params: { name: "MCP" },
      });
    return { invoke, invokeFunction, getFunctionDetail, fetch };
  }

  it.each(["scf", "cbf"] as const)("blocks single-env invocation before contacting %s", async (backend) => {
    const { invoke, invokeFunction, getFunctionDetail, fetch } = setup(backend, {
      cloudBaseOptionsOverride: { credentialScope: "env" },
    });
    const result = JSON.parse((await invoke()).content[0].text);
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/单环境凭据|single-env credential/);
    expect(result.message).not.toMatch(/Cam authentication|auth\(action="status"\)/);
    expect(invokeFunction).not.toHaveBeenCalled();
    expect(getFunctionDetail).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("invokes a function_v2 Event function through the signed gateway and returns its request ID", async () => {
    const { invoke, invokeFunction, fetch } = setup("cbf");
    fetch.mockResolvedValue(new Response(JSON.stringify({ code: 0, result: { message: "Hello MCP!" } }), {
      headers: { "x-cloudbase-request-id": "v2-request" },
    }));
    const result = JSON.parse((await invoke()).content[0].text);
    expect(result.data.invokeResult).toMatchObject({
      FunctionRequestId: "v2-request", InvokeResult: 0, RetMsg: '{"message":"Hello MCP!"}',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, request] = fetch.mock.calls[0];
    expect(String(url)).toBe("https://env-test.api.tcloudbasegateway.com/v1/functions/hello");
    expect(request).toMatchObject({ method: "POST", body: '{"name":"MCP"}', redirect: "error" });
    expect(request.headers.Authorization).toMatch(/^TC3-HMAC-SHA256 Credential=id\/.*Signature=[a-f0-9]{64}.*Token=sts$/);
    expect(invokeFunction).not.toHaveBeenCalled();
  });

  it("preserves HTTP 200 user JSON payload even when business code is non-zero", async () => {
    const { invoke, invokeFunction, fetch } = setup("cbf");
    fetch.mockResolvedValue(
      new Response(JSON.stringify({ code: 200, data: { ok: true } }), {
        status: 200,
        headers: { "x-cloudbase-request-id": "v2-biz-200" },
      }),
    );
    const result = JSON.parse((await invoke()).content[0].text);
    expect(result.success).toBe(true);
    expect(result.data.invokeResult).toMatchObject({
      FunctionRequestId: "v2-biz-200",
      InvokeResult: 0,
      RetMsg: '{"code":200,"data":{"ok":true}}',
    });
    expect(invokeFunction).not.toHaveBeenCalled();
  });

  it("does not fall back to SCF when function_v2 gateway rejects the invocation", async () => {
    const { invoke, invokeFunction, fetch } = setup("cbf");
    fetch.mockResolvedValue(
      new Response(JSON.stringify({ code: 123, message: "gateway rejected" }), {
        status: 500,
      }),
    );
    const result = JSON.parse((await invoke()).content[0].text);
    expect(result).toMatchObject({ success: false, message: expect.stringContaining("gateway rejected") });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(invokeFunction).not.toHaveBeenCalled();
  });

  it("rejects HTTP functions on function_v2 invokeFunction with dedicated guidance", async () => {
    const { invoke, invokeFunction, fetch } = setup("cbf", {
      functionDetail: { Type: "HTTP" },
    });
    const result = JSON.parse((await invoke()).content[0].text);
    expect(result.success).toBe(false);
    expect(result.message).toContain("HTTP");
    expect(fetch).not.toHaveBeenCalled();
    expect(invokeFunction).not.toHaveBeenCalled();
  });

  it("surfaces functionV2InvokeCredentialMissing without COS wording when keys are missing", async () => {
    const { invoke, invokeFunction, fetch } = setup("cbf", {
      authConfig: { envId: "env-test" },
    });
    const result = JSON.parse((await invoke()).content[0].text);
    expect(result.success).toBe(false);
    expect(result.message).toContain("TC3");
    expect(result.message).not.toContain("COS");
    expect(fetch).not.toHaveBeenCalled();
    expect(invokeFunction).not.toHaveBeenCalled();
  });

  it("rejects invalid envId before calling gateway on function_v2", async () => {
    const { invoke, fetch } = setup("cbf", {
      authConfig: { envId: "bad env!", secretId: "id", secretKey: "key" },
    });
    const result = JSON.parse((await invoke()).content[0].text);
    expect(result.success).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("routes intl site function_v2 invocation to the intl gateway host", async () => {
    const { invoke, fetch } = setup("cbf", {
      cloudBaseOptionsOverride: { site: "intl" },
    });
    fetch.mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "x-tc-requestid": "intl-req-1" },
      }),
    );
    const result = JSON.parse((await invoke()).content[0].text);
    expect(result.success).toBe(true);
    expect(result.data.invokeResult.FunctionRequestId).toBe("intl-req-1");
    expect(String(fetch.mock.calls[0][0])).toBe(
      "https://env-test.api.intl.tcloudbasegateway.com/v1/functions/hello",
    );
  });

  it("keeps SCF invocation on the SDK even when currentEnvironment is omitted", async () => {
    const { invoke, invokeFunction, getFunctionDetail, fetch } = setup("scf", {
      omitCurrentEnvironment: true,
    });
    await invoke();
    expect(invokeFunction).toHaveBeenCalledWith("hello", { name: "MCP" });
    expect(getFunctionDetail).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("functions tool helpers", () => {
  let tools: ReturnType<typeof createMockServer>["tools"];
  const originalSleep = functionUpdatingRuntime.sleep;

  beforeEach(() => {
    vi.clearAllMocks();
    functionUpdatingRuntime.sleep = async () => undefined;
    // 凭证环境变量会影响镜像部署用例，逐个用例自行设置，默认必须干净
    delete process.env.TCB_TCR_USERNAME;
    delete process.env.TCB_TCR_PASSWORD;
    mockIsCloudMode.mockReturnValue(false);
    mockGetEnvId.mockResolvedValue("env-test");
    // 默认登录态可用；需要验证 CAM 前置拦截的用例自行改成 "limited"
    mockProbeCamCapabilityForLogin.mockResolvedValue("capable");
    mockCreateFunction.mockResolvedValue({
      RequestId: "req-create-function",
      FunctionName: "httpDemo",
    });
    mockCreateAccess.mockResolvedValue({
      RequestId: "req-create-access",
    });
    mockUpdateFunctionCode.mockResolvedValue({
      RequestId: "req-update-code",
    });
    mockUpdateFunctionConfig.mockResolvedValue({
      RequestId: "req-update-config",
    });
    mockGetFunctionDetail.mockResolvedValue({
      Status: "Active",
      Timeout: 20,
      Environment: { Variables: [] },
      VpcConfig: {},
    });
    mockCheckDeployConfig.mockReturnValue({ ready: true, checks: [] });
    mockDeployFunction.mockResolvedValue({
      functionName: "http-image-demo",
      functionType: "HTTP",
      requestedStrategy: "image",
      effectiveStrategy: "image",
      action: "create",
      operations: ["deploy-function"],
      dryRun: true,
      steps: [{ stage: "done", status: "success" }],
      warnings: [],
      plan: { action: "create", operations: ["deploy-function"] },
    });
    mockCheckLogServiceEnabled.mockResolvedValue(true);
    mockSearchClsLog.mockResolvedValue({
      LogResults: { Results: [], Context: "", ListOver: true },
      RequestId: "req-search-cls",
    });
    mockGetCloudBaseManager.mockResolvedValue({
      functions: {
        createFunction: mockCreateFunction,
        updateFunctionCode: mockUpdateFunctionCode,
        updateFunctionConfig: mockUpdateFunctionConfig,
        getFunctionDetail: mockGetFunctionDetail,
        publishVersion: mockPublishVersion,
        listVersionByFunction: mockListVersionByFunction,
        updateFunctionAliasConfig: mockUpdateFunctionAliasConfig,
        getFunctionAlias: mockGetFunctionAlias,
      },
      functionDeployer: {
        prepareMinimalConfig: (config: unknown) => ({ config, missing: [], appliedDefaults: [] }),
        checkConfig: mockCheckDeployConfig,
        deployFunction: mockDeployFunction,
      },
      access: {
        createAccess: mockCreateAccess,
      },
      log: {
        searchClsLog: mockSearchClsLog,
        checkLogServiceEnabled: mockCheckLogServiceEnabled,
      },
    });

    ({ tools } = createMockServer());
  });

  afterEach(() => {
    functionUpdatingRuntime.sleep = originalSleep;
    delete process.env.TCB_TCR_USERNAME;
    delete process.env.TCB_TCR_PASSWORD;
    delete process.env.CLOUDBASE_FUNCTION_ROLE;
    delete process.env.CLOUDBASE_CLS_LOGSET_ID;
    delete process.env.CLOUDBASE_CLS_TOPIC_ID;
  });

  it("soft-warns bare layer names and accepts env-suffixed names", () => {
    const envId = "cloud1-d9ghadgak3edf6b36";
    expect(layerNameIncludesEnvId("common", envId)).toBe(false);
    expect(layerNameIncludesEnvId(`common_${envId}`, envId)).toBe(true);
    expect(buildCreateLayerNameWarning("common", envId)).toBe(
      LAYER_SOFT_WARN.createNameFormat(envId),
    );
    expect(buildCreateLayerNameWarning(`common_${envId}`, envId)).toBeUndefined();
  });

  it("documents fixed layer naming format in manageFunctions description", () => {
    // meta.description 已 i18n 化：工具注册的是词典 key，server.ts 包装层负责解析
    expect(tools.manageFunctions.meta.description).toBe("functions.manageDescription");
    // 词典 zh 文案仍保留固定的层命名格式说明
    expect(functionsDict.zh.manageDescription).toContain("{layerName}_{当前envId}");
    expect(functionsDict.zh.manageDescription).toContain("common_cloud1-d9ghadgak3edf6b36");
    expect(functionsDict.zh.manageDescription).toContain("SCF 账号级共享命名空间");
  });

  it("keeps HTTP functions from forcing dependency install when package.json is absent", () => {
    expect(shouldInstallDependencyForFunction("HTTP", false)).toBe(false);
    expect(shouldInstallDependencyForFunction("HTTP", true)).toBe(true);
  });

  it("returns a clearer HTTP path hint for undefined paths[0] failures", () => {
    const message = buildFunctionOperationErrorMessage(
      "createFunction",
      "httpDemo",
      "/tmp/project/cloudfunctions",
      new Error('[createFunction] The "paths[0]" argument must be of type string. Received undefined'),
    );

    expect(message).toContain("functionRootPath");
    expect(message).toContain("zipFile");
  });

  it("adds dependency-install guidance for HTTP function failures", () => {
    const message = buildFunctionOperationErrorMessage(
      "createFunction",
      "httpDemo",
      "/tmp/project/cloudfunctions",
      new Error("[httpDemo] 函数代码更新失败：云函数创建失败\n状态描述: 依赖安装失败"),
    );

    expect(message).toContain("原生 Node.js API");
    expect(message).toContain("package.json");
  });

  it("warns when functionRootPath looks like project root on path-not-found errors", () => {
    const message = buildFunctionOperationErrorMessage(
      "createFunction",
      "hello",
      "/home/user/my-project",
      new Error("路径不存在"),
    );

    expect(message).toContain("functionRootPath");
    expect(message).toContain("cloudfunctions");
    expect(message).toContain("functions");
    expect(message).toContain("/home/user/my-project/cloudfunctions");
    expect(message).toContain("/home/user/my-project/functions");
  });

  it("does not warn about project root when functionRootPath already ends with cloudfunctions", () => {
    const message = buildFunctionOperationErrorMessage(
      "createFunction",
      "hello",
      "/home/user/my-project/cloudfunctions",
      new Error("路径不存在"),
    );

    expect(message).not.toContain("functionRootPath 应该是直接包含函数文件夹的目录");
  });

  it("normalizes supported Event runtimes with whitespace", () => {
    expect(resolveEventFunctionRuntime("Python 3.9")).toBe("Python3.9");
    expect(resolveEventFunctionRuntime("Php 7.4")).toBe("Php7.4");
  });

  it("falls back to the default runtime when Event runtime is omitted", () => {
    expect(resolveEventFunctionRuntime(undefined)).toBe(DEFAULT_RUNTIME);
  });

  it("rejects unsupported Event runtimes with a helpful message", () => {
    expect(() => resolveEventFunctionRuntime("Ruby3.2")).toThrow(/不支持的运行时环境/);
    expect(() => resolveEventFunctionRuntime("Ruby3.2")).toThrow(/Python3.9/);
  });

  it("guides HTTP functions through anonymous-access follow-up without auto-creating gateway access", async () => {
    const result = await tools.manageFunctions.handler({
      action: "createFunction",
      func: {
        name: "httpDemo",
        type: "HTTP",
        runtime: "Nodejs18.15",
      },
      functionRootPath: "/tmp/cloudfunctions",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(mockCreateFunction).toHaveBeenCalledWith({
      func: expect.objectContaining({
        name: "httpDemo",
        type: "HTTP",
        installDependency: false,
      }),
      functionRootPath: "/tmp/cloudfunctions",
      force: false,
    });
    expect(mockCreateAccess).not.toHaveBeenCalled();
    expect(payload.message).toContain("manageGateway(action=\"createRoute\")");
    expect(payload.message).toContain("upstreamResourceType=\"WEB_SCF\"");
    expect(payload.message).toContain("WEB_SCF");
    expect(payload.message).toContain("匿名身份访问");
    expect(payload.message).toContain("EXCEED_AUTHORITY");
    expect(payload.nextActions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          tool: "manageGateway",
          action: "createRoute",
        }),
        expect.objectContaining({
          tool: "queryPermissions",
          action: "getResourcePermission",
        }),
        expect.objectContaining({
          tool: "managePermissions",
          action: "updateResourcePermission",
        }),
      ]),
    );
  });

  it("maps createFunction cloud buildStrategy to functionDeployer dry-run", async () => {
    const result = await tools.manageFunctions.handler({
      action: "createFunction",
      dryRun: true,
      func: {
        name: "http-cloud-demo",
        type: "HTTP",
        buildStrategy: "cloud",
        imageConfig: {
          imageType: "personal",
          build: {
            cwd: "/workspace/functions/http-cloud-demo",
            namespace: "demo",
            repository: "http-cloud-demo",
            registryCredential: personalCredential,
          },
        },
      },
    });

    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(true);
    // func 的镜像/构建字段原样透传给 functionDeployer，runtime/imagePort 默认值由 SDK 补齐。
    expect(mockCheckDeployConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "http-cloud-demo",
        type: "HTTP",
        imageConfig: expect.objectContaining({
          buildStrategy: "cloud",
          imageType: "personal",
          build: expect.objectContaining({
            cwd: "/workspace/functions/http-cloud-demo",
          }),
        }),
      }),
    );
    expect(mockDeployFunction).toHaveBeenCalledWith(
      expect.objectContaining({
        imageConfig: expect.objectContaining({
          buildStrategy: "cloud", imageType: "personal" }),
      }),
      expect.objectContaining({
        dryRun: true,
        onProgress: expect.any(Function),
      }),
    );
  });

  it("image deploy forwards explicit role and CLS overrides to the deploy config", async () => {
    const result = await tools.manageFunctions.handler({
      action: "createFunction",
      dryRun: true,
      func: {
        name: "http-role-demo",
        type: "HTTP",
        buildStrategy: "cloud",
        role: "PlatformScfRole",
        clsLogsetId: "logset-custom",
        clsTopicId: "topic-custom",
        imageConfig: {
          imageType: "personal",
          build: {
            cwd: "/workspace/functions/http-role-demo",
            namespace: "demo",
            repository: "http-role-demo",
            registryCredential: personalCredential,
          },
        },
      },
    });

    expect(JSON.parse(result.content[0].text).success).toBe(true);
    expect(mockDeployFunction).toHaveBeenCalledWith(
      expect.objectContaining({
        role: "PlatformScfRole",
        clsLogsetId: "logset-custom",
        clsTopicId: "topic-custom",
      }),
      expect.anything(),
    );
  });

  it("image deploy applies CLOUDBASE_FUNCTION_ROLE when the tool argument is absent", async () => {
    process.env.CLOUDBASE_FUNCTION_ROLE = "EnvScfRole";
    const result = await tools.manageFunctions.handler({
      action: "createFunction",
      dryRun: true,
      func: {
        name: "http-env-role-demo",
        type: "HTTP",
        buildStrategy: "cloud",
        imageConfig: {
          imageType: "personal",
          build: {
            cwd: "/workspace/functions/http-env-role-demo",
            namespace: "demo",
            repository: "http-env-role-demo",
            registryCredential: personalCredential,
          },
        },
      },
    });

    expect(JSON.parse(result.content[0].text).success).toBe(true);
    expect(mockDeployFunction).toHaveBeenCalledWith(
      expect.objectContaining({ role: "EnvScfRole" }),
      expect.anything(),
    );
  });

  it.each(["createFunction", "updateFunctionCode"] as const)(
    "accepts the new nested strategy for %s and applies manager-node defaults",
    async (action) => {
      const manager = await mockGetCloudBaseManager();
      const deployer = new CloudBase({ envId: "envA-test" }).functionDeployer;
      manager.functionDeployer.prepareMinimalConfig = deployer.prepareMinimalConfig.bind(deployer);
      mockCheckDeployConfig.mockImplementation(deployer.checkConfig.bind(deployer));
      const schema = z.object(tools.manageFunctions.meta.inputSchema);
      const args = schema.parse({
        action,
        functionRootPath: "/workspace/functions",
        func: {
          name: "nested-image",
          buildStrategy: "local",
          imageConfig: {
            buildStrategy: "cloud",
            localFallback: "cloud",
            build: { buildArgs: { FEATURE: "on" }, forceBuild: true, retainedTags: 5 },
          },
        },
      });

      const result = await tools.manageFunctions.handler(args);
      const response = JSON.parse(result.content[0].text);
      expect(response.success, response.message).toBe(true);
      const config = mockDeployFunction.mock.lastCall?.[0];
      expect(config).not.toHaveProperty("buildStrategy");
      expect(config.imageConfig).toMatchObject({
        buildStrategy: "cloud",
        build: {
          cwd: "/workspace/functions/nested-image",
          dockerfile: "Dockerfile",
          repository: "nested-image",
          forceBuild: true,
          buildArgs: { FEATURE: "on" },
        },
      });
      expect(config.imageConfig).not.toHaveProperty("localFallback");
      expect(config.imageConfig.build).not.toHaveProperty("retainedTags");
      expect(config.imageConfig.build).not.toHaveProperty("registryCredential");
    },
  );

  it("deploys an existing image in Hosted MCP even with a build strategy", async () => {
    mockIsCloudMode.mockReturnValue(true);
    const args = z.object(tools.manageFunctions.meta.inputSchema).parse({
      action: "createFunction",
      func: {
        name: "nested-image",
        imageConfig: {
          buildStrategy: "local",
          imageUri: "ccr.ccs.tencentyun.com/demo/image:v1",
        },
      },
    });
    const result = await tools.manageFunctions.handler(args);
    expect(JSON.parse(result.content[0].text).success).toBe(true);
    expect(mockDeployFunction).not.toHaveBeenCalled();
    expect(mockCreateFunction.mock.lastCall?.[0].func.imageConfig).toEqual({
      imageUri: "ccr.ccs.tencentyun.com/demo/image:v1",
      imageType: "personal",
    });
  });

  it("keeps a mixed build and existing-image dry run read-only", async () => {
    const result = await tools.manageFunctions.handler({
      action: "createFunction",
      dryRun: true,
      func: {
        name: "nested-image",
        imageConfig: {
          buildStrategy: "cloud",
          imageUri: "ccr.ccs.tencentyun.com/demo/image:v1",
        },
      },
    });
    expect(JSON.parse(result.content[0].text).success).toBe(true);
    expect(mockCreateFunction).not.toHaveBeenCalled();
    expect(mockDeployFunction).toHaveBeenCalledWith(
      { name: "nested-image", type: "HTTP", imageConfig: { imageType: "personal", imageUri: "ccr.ccs.tencentyun.com/demo/image:v1" } },
      expect.objectContaining({ dryRun: true }),
    );
  });

  it("starts a confirmed deployment asynchronously and exposes task status", async () => {
    const result = await tools.manageFunctions.handler({
      action: "createFunction",
      dryRun: false,
      wait: false,
      confirm: true,
      func: {
        name: "http-async-demo",
        type: "HTTP",
        buildStrategy: "cloud",
        imageConfig: {
          imageType: "personal",
          build: {
            cwd: "/workspace/functions/http-async-demo",
            namespace: "demo",
            repository: "http-async-demo",
            registryCredential: personalCredential,
          },
        },
      },
    });

    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(true);
    expect(payload.data.taskId).toEqual(expect.any(String));
    expect(payload.data.status).toBe("running");
    expect(payload.message).toContain("异步镜像部署任务");
    expect(mockDeployFunction).toHaveBeenCalledWith(
      expect.objectContaining({ imageConfig: expect.objectContaining({ buildStrategy: "cloud" }) }),
      expect.objectContaining({ dryRun: false }),
    );

    const statusResult = await tools.queryFunctions.handler({
      action: "getFunctionDeployStatus",
      taskId: payload.data.taskId,
    });
    const statusPayload = JSON.parse(statusResult.content[0].text);
    expect(statusPayload.success).toBe(true);
    expect(statusPayload.data.taskId).toBe(payload.data.taskId);
    expect(["running", "succeeded"]).toContain(statusPayload.data.status);
  });

  it("rejects status lookup for an unknown deployment task", async () => {
    const result = await tools.queryFunctions.handler({
      action: "getFunctionDeployStatus",
      taskId: "missing-task",
    });

    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(false);
    expect(payload.message).toContain("未找到部署任务");
  });

  it("exposes buildStrategy as an enum on the func Inspector schema", () => {
    const funcSchema = tools.manageFunctions.meta.inputSchema.func;
    expect(funcSchema).toBeDefined();
    const buildStrategy = funcSchema.unwrap().shape.buildStrategy;
    expect(buildStrategy).toBeDefined();
    expect(buildStrategy.unwrap().options).toEqual([
      "zip",
      "cloud",
      "local",
      "image",
    ]);
  });
  it("rejects real deploy without explicit confirmation", async () => {
    const result = await tools.manageFunctions.handler({
      action: "createFunction",
      dryRun: false,
      func: {
        name: "http-cloud-demo",
        type: "HTTP",
        buildStrategy: "cloud",
        imageConfig: {
          imageType: "personal",
          build: {
            cwd: "/workspace/functions/http-cloud-demo",
            namespace: "demo",
            repository: "http-cloud-demo",
            registryCredential: personalCredential,
          },
        },
      },
    });

    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(false);
    expect(payload.message).toContain("confirm=true");
    expect(mockDeployFunction).not.toHaveBeenCalled();
  });

  it("executes a confirmed cloud deployment without auto-grant", async () => {
    mockDeployFunction.mockResolvedValueOnce({
      functionName: "http-cloud-demo",
      functionType: "HTTP",
      requestedStrategy: "cloud",
      effectiveStrategy: "cloud",
      action: "create",
      operations: ["create-function"],
      dryRun: false,
      buildId: "build-456",
      imageUri: "demo.tencentcloudcr.com/team/http-cloud-demo:v1",
      gatewayUrl: "https://example.com/functions/http-cloud-demo",
      steps: [
        { stage: "build", status: "success" },
        { stage: "deploy-function", status: "success" },
      ],
      warnings: [],
    });

    const result = await tools.manageFunctions.handler({
      action: "createFunction",
      dryRun: false,
      confirm: true,
      func: {
        name: "http-cloud-demo",
        type: "HTTP",
        buildStrategy: "cloud",
        imageConfig: {
          imageType: "personal",
          build: {
            cwd: "/workspace/functions/http-cloud-demo",
            namespace: "demo",
            repository: "http-cloud-demo",
            registryCredential: personalCredential,
          },
        },
      },
    });

    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(true);
    expect(payload.message).toContain("部署成功");
    expect(mockDeployFunction).toHaveBeenCalledWith(
      expect.objectContaining({
        imageConfig: expect.objectContaining({
          buildStrategy: "cloud", imageType: "personal" }),
      }),
      expect.objectContaining({
        dryRun: false,
        onProgress: expect.any(Function),
      }),
    );
  });

  it("directs local function builds to deployBuild before deployment", async () => {
    const result = await tools.manageFunctions.handler({
      action: "createFunction",
      dryRun: false,
      confirm: true,
      func: { name: "http-local-demo", type: "HTTP", imageConfig: { buildStrategy: "local" } },
    });

    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(false);
    expect(payload.message).toContain("deployBuild");
    expect(mockDeployFunction).not.toHaveBeenCalled();
  });

  it("fills personal registry credential from TCB_TCR_* env when omitted from args", async () => {
    process.env.TCB_TCR_USERNAME = "100012345678";
    process.env.TCB_TCR_PASSWORD = "env-only-secret";

    await tools.manageFunctions.handler({
      action: "createFunction",
      func: {
        name: "http-env-cred",
        type: "HTTP",
        buildStrategy: "cloud",
        imageConfig: {
          imageType: "personal",
          // 请求参数里完全没有 registryCredential
          build: { cwd: "/workspace/functions/http-env-cred" },
        },
      },
    });

    expect(mockCheckDeployConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        imageConfig: expect.objectContaining({
          build: expect.objectContaining({
            registryCredential: {
              username: "100012345678",
              password: "env-only-secret",
            },
          }),
        }),
      }),
    );
  });

  it("lets an explicit credential argument win over the environment", async () => {
    process.env.TCB_TCR_USERNAME = "100000000000";
    process.env.TCB_TCR_PASSWORD = "env-secret";

    await tools.manageFunctions.handler({
      action: "createFunction",
      func: {
        name: "http-arg-cred",
        type: "HTTP",
        buildStrategy: "cloud",
        imageConfig: {
          imageType: "personal",
          build: {
            cwd: "/workspace/functions/http-arg-cred",
            registryCredential: personalCredential,
          },
        },
      },
    });

    expect(mockCheckDeployConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        imageConfig: expect.objectContaining({
          build: expect.objectContaining({
            registryCredential: personalCredential,
          }),
        }),
      }),
    );
  });

  it("does not inject TCR credential for the enterprise image type", async () => {
    process.env.TCB_TCR_USERNAME = "100012345678";
    process.env.TCB_TCR_PASSWORD = "env-secret";

    await tools.manageFunctions.handler({
      action: "createFunction",
      func: {
        name: "http-enterprise",
        type: "HTTP",
        buildStrategy: "cloud",
        imageConfig: {
          imageType: "enterprise",
          build: {
            cwd: "/workspace/functions/http-enterprise",
            registryId: "tcr-abcd1234",
          },
        },
      },
    });

    // 企业版走实例临时令牌，不需要也不应注入个人版固定密码
    const config = mockCheckDeployConfig.mock.calls.at(-1)?.[0] as any;
    expect(config.imageConfig.build.registryCredential).toBeUndefined();
  });

  it("does not read TCR credential from process env in cloud mode", async () => {
    mockIsCloudMode.mockReturnValue(true);
    process.env.TCB_TCR_USERNAME = "100012345678";
    process.env.TCB_TCR_PASSWORD = "env-secret";

    // cloud mode 是多租户共享进程，进程环境变量属于部署方而非调用方
    await tools.manageFunctions.handler({
      action: "createFunction",
      dryRun: true,
      func: {
        name: "http-cloud-mode",
        type: "HTTP",
        buildStrategy: "cloud",
        imageConfig: {
          imageType: "personal",
          build: { cwd: "/workspace/functions/http-cloud-mode" },
        },
      },
    });

    const config = mockCheckDeployConfig.mock.calls.at(-1)?.[0] as any;
    expect(config.imageConfig.build.registryCredential).toBeUndefined();
  });

  it("guides towards env vars without echoing secrets when credential check fails", async () => {
    mockCheckDeployConfig.mockReturnValueOnce({
      ready: false,
      checks: [
        {
          code: "CLOUD_REGISTRY_CREDENTIAL_MISSING",
          status: "fail",
          message: "个人版 TCR 构建缺少推送凭证",
        },
      ],
    });

    const result = await tools.manageFunctions.handler({
      action: "createFunction",
      func: {
        name: "http-missing-cred",
        type: "HTTP",
        buildStrategy: "cloud",
        imageConfig: {
          imageType: "personal",
          build: { cwd: "/workspace/functions/http-missing-cred" },
        },
      },
    });

    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(false);
    expect(payload.errorCode).toBe("CONFIG_INVALID");
    expect(payload.message).toContain("TCB_TCR_USERNAME");
    expect(payload.message).toContain("TCB_TCR_PASSWORD");
    expect(payload.message).toContain("不要向用户索要密码明文");
  });

  it("accepts legacy autoGrant without forwarding it to the SDK", async () => {
    mockDeployFunction.mockResolvedValueOnce({
      functionName: "http-cloud-demo",
      functionType: "HTTP",
      requestedStrategy: "cloud",
      effectiveStrategy: "cloud",
      action: "create",
      operations: ["create-function"],
      dryRun: false,
      buildId: "build-123",
      imageUri: "demo.tencentcloudcr.com/team/http-cloud-demo:v1",
      steps: [
        { stage: "upload", status: "success" },
        { stage: "build", status: "success" },
        { stage: "deploy-function", status: "success" },
      ],
      warnings: [],
    });

    const result = await tools.manageFunctions.handler({
      action: "createFunction",
      dryRun: false,
      confirm: true,
      autoGrant: true,
      func: {
        name: "http-cloud-demo",
        type: "HTTP",
        buildStrategy: "cloud",
        imageConfig: {
          imageType: "enterprise",
          build: {
            cwd: "/workspace/functions/http-cloud-demo",
            registryId: "tcr-12345678",
            repository: "demo.tencentcloudcr.com/team/http-cloud-demo",
          },
        },
      },
    });

    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(true);
    expect(mockDeployFunction.mock.lastCall?.[1]).not.toHaveProperty("autoGrant");
    expect(mockDeployFunction).toHaveBeenCalledWith(
      expect.objectContaining({
        imageConfig: expect.objectContaining({
          buildStrategy: "cloud",
          imageType: "enterprise",
          build: expect.objectContaining({
            cwd: "/workspace/functions/http-cloud-demo",
            registryId: "tcr-12345678",
            repository: "demo.tencentcloudcr.com/team/http-cloud-demo",
          }),
        }),
      }),
      expect.objectContaining({
        dryRun: false,
        onProgress: expect.any(Function),
      }),
    );
  });

  it("lets the SDK handle cloud registry authorization", async () => {
    // 环境级 API Key / OAuth STS 不带 CAM 策略，无法铸造企业版 TCR 临时令牌
    mockProbeCamCapabilityForLogin.mockResolvedValue("limited");

    const result = await tools.manageFunctions.handler({
      action: "createFunction",
      dryRun: false,
      confirm: true,
      func: {
        name: "http-cloud-demo",
        type: "HTTP",
        buildStrategy: "cloud",
        imageConfig: {
          imageType: "enterprise",
          registryId: "tcr-12345678",
          build: { cwd: "/workspace/functions/http-cloud-demo" },
        },
      },
    });

    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(true);
    expect(mockProbeCamCapabilityForLogin).not.toHaveBeenCalled();
    expect(mockDeployFunction).toHaveBeenCalled();
  });


  it("does not run the CAM preflight for a personal-registry build", async () => {
    // 个人版走静态密码直接 docker login，不经过 CAM，不该被拦
    mockProbeCamCapabilityForLogin.mockResolvedValue("limited");
    mockDeployFunction.mockResolvedValueOnce({
      functionName: "http-personal-demo",
      functionType: "HTTP",
      requestedStrategy: "cloud",
      effectiveStrategy: "cloud",
      action: "create",
      operations: ["create-function"],
      dryRun: false,
      steps: [],
      warnings: [],
    });

    const result = await tools.manageFunctions.handler({
      action: "createFunction",
      dryRun: false,
      confirm: true,
      func: {
        name: "http-personal-demo",
        type: "HTTP",
        buildStrategy: "cloud",
        imageConfig: {
          imageType: "personal",
          build: {
            cwd: "/workspace/functions/http-personal-demo",
            registryCredential: personalCredential,
          },
        },
      },
    });

    expect(JSON.parse(result.content[0].text).success).toBe(true);
    expect(mockProbeCamCapabilityForLogin).not.toHaveBeenCalled();
    expect(mockDeployFunction).toHaveBeenCalled();
  });

  it("does not run the CAM preflight for a dry-run", async () => {
    mockProbeCamCapabilityForLogin.mockResolvedValue("limited");

    const result = await tools.manageFunctions.handler({
      action: "createFunction",
      dryRun: true,
      func: {
        name: "http-cloud-demo",
        type: "HTTP",
        buildStrategy: "cloud",
        imageConfig: {
          imageType: "enterprise",
          registryId: "tcr-12345678",
          build: { cwd: "/workspace/functions/http-cloud-demo" },
        },
      },
    });

    expect(JSON.parse(result.content[0].text).success).toBe(true);
    expect(mockProbeCamCapabilityForLogin).not.toHaveBeenCalled();
  });

  it("lets an inconclusive CAM probe through instead of blocking the deployment", async () => {
    // 超时/网络失败归为 unknown；据此拦截会误伤正常用户
    mockProbeCamCapabilityForLogin.mockResolvedValue("unknown");
    mockDeployFunction.mockResolvedValueOnce({
      functionName: "http-cloud-demo",
      functionType: "HTTP",
      requestedStrategy: "cloud",
      effectiveStrategy: "cloud",
      action: "create",
      operations: ["create-function"],
      dryRun: false,
      steps: [],
      warnings: [],
    });

    const result = await tools.manageFunctions.handler({
      action: "createFunction",
      dryRun: false,
      confirm: true,
      func: {
        name: "http-cloud-demo",
        type: "HTTP",
        buildStrategy: "cloud",
        imageConfig: {
          imageType: "enterprise",
          registryId: "tcr-12345678",
          build: { cwd: "/workspace/functions/http-cloud-demo" },
        },
      },
    });

    expect(JSON.parse(result.content[0].text).success).toBe(true);
    expect(mockDeployFunction).toHaveBeenCalled();
  });

  it("allows cloud strategy dry-run in cloud mode", async () => {
    mockIsCloudMode.mockReturnValue(true);
    const result = await tools.manageFunctions.handler({
      action: "createFunction",
      dryRun: true,
      func: {
        name: "http-cloud-demo",
        type: "HTTP",
        buildStrategy: "cloud",
        imageConfig: {
          imageType: "personal",
          build: {
            cwd: "/workspace/http-cloud-demo",
            namespace: "demo",
            repository: "http-cloud-demo",
            registryCredential: personalCredential,
          },
        },
      },
    });

    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(true);
    expect(mockDeployFunction).toHaveBeenCalledWith(
      expect.objectContaining({ imageConfig: expect.objectContaining({ buildStrategy: "cloud" }) }),
      expect.objectContaining({ dryRun: true }),
    );
  });

  it("rejects local strategy in cloud mode", async () => {
    mockIsCloudMode.mockReturnValue(true);
    const result = await tools.manageFunctions.handler({
      action: "createFunction",
      dryRun: true,
      func: {
        name: "http-local-demo",
        type: "HTTP",
        buildStrategy: "local",
        imageConfig: {
          imageType: "personal",
          build: {
            cwd: "/workspace/http-local-demo",
            repository: "ccr.ccs.tencentyun.com/demo/http-local-demo",
            registryCredential: personalCredential,
          },
        },
      },
    });

    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(false);
    expect(payload.message).toContain("buildStrategy=local");
    expect(mockDeployFunction).not.toHaveBeenCalled();
  });

  it("rejects real cloud deployment in cloud mode", async () => {
    mockIsCloudMode.mockReturnValue(true);
    const result = await tools.manageFunctions.handler({
      action: "createFunction",
      dryRun: false,
      confirm: true,
      func: {
        name: "http-cloud-demo",
        type: "HTTP",
        buildStrategy: "cloud",
        imageConfig: {
          imageType: "personal",
          build: {
            cwd: "/workspace/http-cloud-demo",
            namespace: "demo",
            repository: "http-cloud-demo",
            registryCredential: personalCredential,
          },
        },
      },
    });

    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(false);
    expect(payload.message).toContain("读取并打包本地构建上下文");
    expect(mockDeployFunction).not.toHaveBeenCalled();
  });

  it("creates a CustomImage HTTP function via image deploy mode", async () => {
    const result = await tools.manageFunctions.handler({
      action: "createFunction",
      func: {
        name: "imageDemo",
        type: "HTTP",
        runtime: "CustomImage",
      },
      imageConfig: {
        imageType: "enterprise",
        imageUri: "ccr.ccs.tencentyun.com/your-ns/demo-app:demo-app-001",
        registryId: "tcr-xxxxxxxx",
        command: "python",
        args: "-u app.py",
        imagePort: 9000,
      },
    });

    const payload = JSON.parse(result.content[0].text);

    expect(mockCreateFunction).toHaveBeenCalledWith(
      expect.objectContaining({
        deployMode: "image",
        func: expect.objectContaining({
          name: "imageDemo",
          runtime: "CustomImage",
          imageConfig: expect.objectContaining({
            imageUri: "ccr.ccs.tencentyun.com/your-ns/demo-app:demo-app-001",
            registryId: "tcr-xxxxxxxx",
          }),
        }),
      }),
    );
    // 镜像部署不得携带本地代码安装依赖标志
    const createArg = mockCreateFunction.mock.calls[0][0];
    expect(createArg.func.installDependency).toBeUndefined();
    expect(createArg.functionRootPath).toBeUndefined();
    expect(payload.success).toBe(true);
    expect(payload.data.deployMode).toBe("image");
    expect(payload.data.imageUri).toBe(
      "ccr.ccs.tencentyun.com/your-ns/demo-app:demo-app-001",
    );
  });

  it("requires imageUri for image deploy", async () => {
    const result = await tools.manageFunctions.handler({
      action: "createFunction",
      func: { name: "imageDemo", type: "HTTP", runtime: "CustomImage" },
    });

    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(false);
    expect(payload.message).toContain("imageUri");
    expect(mockCreateFunction).not.toHaveBeenCalled();
  });

  it("requires registryId for enterprise image type", async () => {
    const result = await tools.manageFunctions.handler({
      action: "createFunction",
      func: { name: "imageDemo", type: "HTTP", runtime: "CustomImage" },
      imageConfig: {
        imageType: "enterprise",
        imageUri: "ccr.ccs.tencentyun.com/your-ns/demo-app:demo-app-001",
      },
    });

    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(false);
    expect(payload.message).toContain("registryId");
    expect(mockCreateFunction).not.toHaveBeenCalled();
  });

  it("updates a function image via updateFunctionCode image deploy mode", async () => {
    const result = await tools.manageFunctions.handler({
      action: "updateFunctionCode",
      functionName: "imageDemo",
      imageConfig: {
        imageType: "enterprise",
        imageUri: "ccr.ccs.tencentyun.com/your-ns/demo-app:demo-app-002",
        registryId: "tcr-xxxxxxxx",
      },
    });

    const payload = JSON.parse(result.content[0].text);

    expect(mockUpdateFunctionCode).toHaveBeenCalledWith(
      expect.objectContaining({
        deployMode: "image",
        func: expect.objectContaining({
          name: "imageDemo",
          imageConfig: expect.objectContaining({
            imageUri: "ccr.ccs.tencentyun.com/your-ns/demo-app:demo-app-002",
          }),
        }),
      }),
    );
    expect(payload.success).toBe(true);
    expect(payload.data.deployMode).toBe("image");
    expect(payload.data.imageUri).toBe(
      "ccr.ccs.tencentyun.com/your-ns/demo-app:demo-app-002",
    );
  });

  it("allows image deploy in cloud mode (no local code dependency)", async () => {
    mockIsCloudMode.mockReturnValue(true);

    const result = await tools.manageFunctions.handler({
      action: "createFunction",
      func: { name: "imageDemo", type: "HTTP", runtime: "CustomImage" },
      imageConfig: {
        imageType: "personal",
        imageUri: "ccr.ccs.tencentyun.com/your-ns/demo-app:demo-app-001",
      },
    });

    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(true);
    expect(mockCreateFunction).toHaveBeenCalled();
  });

  it("protocolType schema should only accept WS (reject HTTP)", async () => {
    const schema = tools.manageFunctions.meta.inputSchema;
    const protocolType = schema.func.unwrap().shape.protocolType;

    expect(protocolType.unwrap().options).toEqual(["WS"]);
    expect(protocolType.safeParse("WS").success).toBe(true);
    expect(protocolType.safeParse("HTTP").success).toBe(false);
    expect(protocolType.description).toBe(
      "functions.schema.create.protocolType",
    );
    expect(functionsDict.zh["schema.create.protocolType"]).toContain("WS");
    expect(functionsDict.zh["schema.create.protocolType"]).toContain(
      "WebSocket",
    );
  });

  it("falls back to func.name when top-level functionName is missing", () => {
    expect(pickManageFunctionName({ functionName: "top" })).toBe("top");
    expect(pickManageFunctionName({ func: { name: "nested" } })).toBe("nested");
    expect(
      pickManageFunctionName({ functionName: "top", func: { name: "nested" } }),
    ).toBe("top");
  });

  it("accepts updateFunctionCode when name is only provided via func.name", async () => {
    const result = await tools.manageFunctions.handler({
      action: "updateFunctionCode",
      func: { name: "imageDemo" },
      imageConfig: {
        imageType: "personal",
        imageUri: "ccr.ccs.tencentyun.com/your-ns/demo-app:demo-app-003",
      },
    });

    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(true);
    expect(mockUpdateFunctionCode).toHaveBeenCalledWith(
      expect.objectContaining({
        deployMode: "image",
        func: expect.objectContaining({ name: "imageDemo" }),
      }),
    );
  });

  it("rejects updateFunctionCode without a usable code source instead of leaking a Node fs error", async () => {
    // 之前这两种情况都会直通 manager-node，抛
    // `The "paths[0]" argument must be of type string`——缺的是「代码来源」，
    // 报的却是 fs 内部错误，调用方完全看不出要补什么（灯塔 168h：200 次 / 123 环境）。
    // contentPath 在 schema 里对所有 action 可见，但它只服务 createLayerVersion。
    for (const extra of [{}, { contentPath: "/tmp/dist" }]) {
      const result = await tools.manageFunctions.handler({
        action: "updateFunctionCode",
        functionName: "webApi",
        ...extra,
      });

      const payload = JSON.parse(result.content[0].text);
      expect(payload.success).toBe(false);
      expect(payload.message).toContain("缺少代码来源");
      expect(payload.message).toContain("contentPath");
      expect(payload.message).not.toContain("paths[0]");
    }
    expect(mockUpdateFunctionCode).not.toHaveBeenCalled();
  });

  it("guides updateFunctionConfig when Status stays Updating instead of throwing raw SCF copy", async () => {
    mockGetFunctionDetail.mockResolvedValue({
      Status: "Updating",
      Timeout: 20,
      Environment: { Variables: [] },
      VpcConfig: {},
    });

    const result = await tools.manageFunctions.handler({
      action: "updateFunctionConfig",
      functionName: "hello",
      timeout: 30,
    });

    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(false);
    expect(payload.errorCode).toBe(FUNCTION_UPDATING_ERROR_CODE);
    expect(payload.retryAfterSeconds).toBe(FUNCTION_UPDATING_RETRY_AFTER_SECONDS);
    expect(payload.message).toContain("不要立即重试");
    expect(payload.message).toContain("getFunctionDetail");
    expect(payload.nextActions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          tool: "queryFunctions",
          action: "getFunctionDetail",
        }),
        expect.objectContaining({
          tool: "manageFunctions",
          action: "updateFunctionConfig",
        }),
      ]),
    );
    expect(mockUpdateFunctionConfig).not.toHaveBeenCalled();
  });

  it("returns nextActions when UpdateFunctionConfiguration reports Updating after Status was Active", async () => {
    mockUpdateFunctionConfig.mockRejectedValue(
      new Error("[scf/UpdateFunctionConfiguration] 当前函数处于 Updating"),
    );

    const result = await tools.manageFunctions.handler({
      action: "updateFunctionConfig",
      functionName: "hello",
      envVariables: { FOO: "bar" },
    });

    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(false);
    expect(payload.errorCode).toBe(FUNCTION_UPDATING_ERROR_CODE);
    expect(payload.message).toContain("当前函数处于 Updating");
    expect(payload.message).not.toBe(
      "[scf/UpdateFunctionConfiguration] 当前函数处于 Updating",
    );
    expect(payload.nextActions[0]).toMatchObject({
      tool: "queryFunctions",
      action: "getFunctionDetail",
    });
    expect(mockUpdateFunctionConfig).toHaveBeenCalledTimes(1);
  });

  it("returns Updating guidance for updateFunctionCode instead of only wrapping the SCF message", async () => {
    mockUpdateFunctionCode.mockRejectedValue(
      new Error("[scf/UpdateFunctionCode] 当前函数处于 Updating"),
    );

    const result = await tools.manageFunctions.handler({
      action: "updateFunctionCode",
      functionName: "imageDemo",
      imageConfig: {
        imageType: "personal",
        imageUri: "ccr.ccs.tencentyun.com/your-ns/demo-app:demo-app-004",
      },
    });

    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(false);
    expect(payload.errorCode).toBe(FUNCTION_UPDATING_ERROR_CODE);
    expect(payload.message).toContain("不要立即重试");
    expect(payload.nextActions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          tool: "manageFunctions",
          action: "updateFunctionCode",
        }),
      ]),
    );
  });

  it("adds Updating wait guidance on wrapped create/update code errors", () => {
    const message = buildFunctionOperationErrorMessage(
      "updateFunctionCode",
      "hello",
      "/tmp/cloudfunctions",
      new Error("[scf/UpdateFunctionCode] 当前函数处于 Updating"),
    );

    expect(message).toContain("Updating");
    expect(message).toContain("getFunctionDetail");
    expect(message).toContain("不要立即重试");
  });

  it("updates function config when Status is Active", async () => {
    const result = await tools.manageFunctions.handler({
      action: "updateFunctionConfig",
      functionName: "hello",
      timeout: 60,
    });

    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(true);
    expect(mockUpdateFunctionConfig).toHaveBeenCalledTimes(1);
    expect(payload.message).toContain("hello");
  });

  it("retries updateFunctionConfig after Status leaves Updating within the wait budget", async () => {
    mockGetFunctionDetail
      .mockResolvedValueOnce({
        Status: "Updating",
        Timeout: 20,
        Environment: { Variables: [] },
        VpcConfig: {},
      })
      .mockResolvedValueOnce({
        Status: "Updating",
        Timeout: 20,
        Environment: { Variables: [] },
        VpcConfig: {},
      })
      .mockResolvedValue({
        Status: "Active",
        Timeout: 20,
        Environment: { Variables: [] },
        VpcConfig: {},
      });

    const result = await tools.manageFunctions.handler({
      action: "updateFunctionConfig",
      functionName: "hello",
      timeout: 30,
    });

    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(true);
    expect(mockUpdateFunctionConfig).toHaveBeenCalledTimes(1);
    expect(mockGetFunctionDetail.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  describe("env variable masking (getFunctionDetail / listFunctionTriggers)", () => {
    const detailWithSecret = {
      Status: "Active",
      Timeout: 20,
      Environment: {
        Variables: [
          { Key: "DB_PASSWORD", Value: "super-secret-value" },
          { Key: "NODE_ENV", Value: "production" },
        ],
      },
      VpcConfig: {},
    };

    it("masks env variable values by default and keeps Key + ValueLength", async () => {
      mockGetFunctionDetail.mockResolvedValue(detailWithSecret);

      const result = await tools.queryFunctions.handler({
        action: "getFunctionDetail",
        functionName: "hello",
      });

      const payload = JSON.parse(result.content[0].text);
      const variables = payload.data.functionDetail.Environment.Variables;
      expect(variables[0]).toMatchObject({
        Key: "DB_PASSWORD",
        Value: "***",
        ValueLength: "super-secret-value".length,
      });
      expect(variables[1]).toMatchObject({
        Key: "NODE_ENV",
        Value: "***",
        ValueLength: "production".length,
      });
      // raw 与 functionDetail 同步脱敏，明文不出现在任何返回字段
      expect(JSON.stringify(payload)).not.toContain("super-secret-value");
      // 日志侧也拿到脱敏后的结果
      const logged = mockLogCloudBaseResult.mock.calls.at(-1)?.[1];
      expect(logged.Environment.Variables[0].Value).toBe("***");
    });

    it("returns plaintext env values only when revealEnvValues=true, but still masks logs", async () => {
      mockGetFunctionDetail.mockResolvedValue(detailWithSecret);

      const result = await tools.queryFunctions.handler({
        action: "getFunctionDetail",
        functionName: "hello",
        revealEnvValues: true,
      });

      const payload = JSON.parse(result.content[0].text);
      expect(payload.data.functionDetail.Environment.Variables[0]).toMatchObject({
        Key: "DB_PASSWORD",
        Value: "super-secret-value",
      });
      const logged = mockLogCloudBaseResult.mock.calls.at(-1)?.[1];
      expect(logged.Environment.Variables[0].Value).toBe("***");
    });

    it("masks env variable values in listFunctionTriggers raw payload", async () => {
      mockGetFunctionDetail.mockResolvedValue(detailWithSecret);

      const result = await tools.queryFunctions.handler({
        action: "listFunctionTriggers",
        functionName: "hello",
      });

      const payload = JSON.parse(result.content[0].text);
      expect(JSON.stringify(payload)).not.toContain("super-secret-value");
      expect(payload.data.raw.Environment.Variables[0]).toMatchObject({
        Key: "DB_PASSWORD",
        Value: "***",
      });
    });

    it("masks env variable values in listFunctionLayers raw payload", async () => {
      mockGetFunctionDetail.mockResolvedValue(detailWithSecret);

      const result = await tools.queryFunctions.handler({
        action: "listFunctionLayers",
        functionName: "hello",
      });

      const payload = JSON.parse(result.content[0].text);
      // 这个 action 只想取 Layers，但 raw 里带着 getFunctionDetail 的完整返回，
      // 明文环境变量不能从这里漏出去
      expect(JSON.stringify(payload)).not.toContain("super-secret-value");
      expect(payload.data.raw.Environment.Variables[0]).toMatchObject({
        Key: "DB_PASSWORD",
        Value: "***",
        ValueLength: "super-secret-value".length,
      });
      const logged = mockLogCloudBaseResult.mock.calls.at(-1)?.[1];
      expect(logged.Environment.Variables[0].Value).toBe("***");
    });

    it("listFunctionLayers reveals plaintext only when revealEnvValues=true, logs stay masked", async () => {
      mockGetFunctionDetail.mockResolvedValue(detailWithSecret);

      const result = await tools.queryFunctions.handler({
        action: "listFunctionLayers",
        functionName: "hello",
        revealEnvValues: true,
      });

      const payload = JSON.parse(result.content[0].text);
      expect(payload.data.raw.Environment.Variables[0]).toMatchObject({
        Key: "DB_PASSWORD",
        Value: "super-secret-value",
      });
      const logged = mockLogCloudBaseResult.mock.calls.at(-1)?.[1];
      expect(logged.Environment.Variables[0].Value).toBe("***");
    });

    it("documents the default-masking behavior in the queryFunctions schema", () => {
      const schema = tools.queryFunctions.meta.inputSchema;
      expect(schema.revealEnvValues).toBeDefined();
      expect(schema.revealEnvValues.description).toBe(
        "functions.schema.query.revealEnvValues",
      );
      expect(
        functionsDict.zh["schema.query.revealEnvValues"],
      ).toContain("默认 false");
    });
  });

  describe("getFunctionDeployStatus availability", () => {
    it("explains why the action cannot work in cloud mode", async () => {
      // 异步任务只由真实云构建部署创建，该路径在 cloud mode 下不可用；
      // image 策略走同步 createFunction(deployMode="image")，也不产生 taskId。
      // 因此这里必然查不到任务，要给出原因而不是通用的「任务不存在」。
      mockIsCloudMode.mockReturnValue(true);

      const result = await tools.queryFunctions.handler({
        action: "getFunctionDeployStatus",
        taskId: "any-task-id",
      });

      const payload = JSON.parse(result.content[0].text);
      expect(payload.success).toBe(false);
      expect(payload.errorCode).toBe("DEPLOY_TASK_NOT_FOUND");
      expect(payload.message).toContain("cloud mode");
      expect(payload.message).toContain("buildStrategy=cloud");
      // 明确拒绝，不该再去翻任务表
      expect(payload.data.cloudMode).toBe(true);
    });

    it("reports a missing task with the current envId in local mode", async () => {
      const result = await tools.queryFunctions.handler({
        action: "getFunctionDeployStatus",
        taskId: "missing-task-id",
      });

      const payload = JSON.parse(result.content[0].text);
      expect(payload.success).toBe(false);
      expect(payload.errorCode).toBe("DEPLOY_TASK_NOT_FOUND");
      expect(payload.message).toContain("env-test");
    });
  });

  /**
   * manageFunctions 对外的 imageConfig 入参 schema 与部署侧的 strict 联合共用同一份
   * 字段定义。这组用例守住这个不变量：两边任一侧单独演进都会在这里失败。
   */
  describe("imageConfig input schema contract", () => {
    const parseFunc = (imageConfig: Record<string, unknown>) =>
      tools.manageFunctions.meta.inputSchema.func.safeParse({
        name: "http-image-demo",
        type: "HTTP",
        buildStrategy: "image",
        imageConfig: {
          imageType: "personal",
          imageUri: "ccr.ccs.tencentyun.com/demo/http-image-demo:v1",
          ...imageConfig,
        },
      });

    it("keeps commandList and argsList instead of silently stripping them", () => {
      // 回归：扁平入参 schema 曾缺这两个字段，z.object 默认 strip 会把它们静默丢掉——
      // 用户传了完全不生效，也拿不到任何报错
      const parsed = parseFunc({
        commandList: ["python"],
        argsList: ["-u", "app.py"],
      });

      expect(parsed.success).toBe(true);
      expect(parsed.data?.imageConfig).toMatchObject({
        commandList: ["python"],
        argsList: ["-u", "app.py"],
      });
    });

    it("accepts the only imagePort the SDK allows", () => {
      expect(parseFunc({ imagePort: 9000 }).success).toBe(true);
    });

    it("rejects any imagePort other than 9000", () => {
      // SDK 契约注明「容器监听端口，仅允许 9000」。这里曾是任意 number，
      // 描述还写着「Job 型镜像填 -1」，照着填就会撞上部署侧 z.literal(9000) 的费解报错
      expect(parseFunc({ imagePort: -1 }).success).toBe(false);
      expect(parseFunc({ imagePort: 8080 }).success).toBe(false);
    });

    it("rejects an unknown field instead of dropping it", () => {
      expect(parseFunc({ imagePortt: 9000 }).success).toBe(false);
    });

    it("exposes the same field set as the deploy-side schema", () => {
      const toolFields = Object.keys(
        tools.manageFunctions.meta.inputSchema.func._def.innerType.shape
          .imageConfig._def.innerType.shape,
      ).sort();

      // 工具入参 = 公共字段 + 三个按 buildStrategy 分叉的字段
      expect(toolFields).toEqual(
        [
          ...Object.keys(FUNCTION_IMAGE_CONFIG_COMMON_FIELDS),
          "imageUri",
          "build",
          "localFallback",
          "buildStrategy",
        ].sort(),
      );
    });
  });

  describe("function version and alias actions", () => {
    beforeEach(() => {
      mockPublishVersion.mockResolvedValue({
        FunctionVersion: "3",
        Description: "release",
        CodeSize: 1024,
        MemorySize: 256,
        Handler: "index.main",
        Timeout: 20,
        Runtime: "Nodejs18.15",
        Namespace: "env-test",
        RequestId: "req-publish",
      });
      mockListVersionByFunction.mockResolvedValue({
        FunctionVersion: ["$LATEST", "1", "2", "3"],
        Versions: [
          { Version: "3", Description: "release", Status: "Active" },
          { Version: "2", Description: "", Status: "Active" },
        ],
        TotalCount: 4,
        RequestId: "req-list-versions",
      });
      mockGetFunctionAlias.mockResolvedValue({
        FunctionVersion: "$LATEST",
        Name: "$DEFAULT",
        RoutingConfig: {
          AdditionalVersionWeights: [{ Version: "2", Weight: 0.1 }],
        },
        Description: "",
        AddTime: "2026-01-01",
        ModTime: "2026-01-02",
        RequestId: "req-get-alias",
      });
      mockUpdateFunctionAliasConfig.mockResolvedValue({
        RequestId: "req-update-alias",
      });
    });

    it("exposes publishVersion and listVersionByFunction in action enums", () => {
      const queryActions =
        tools.queryFunctions.meta.inputSchema.action.options;
      const manageActions =
        tools.manageFunctions.meta.inputSchema.action.options;
      expect(queryActions).toContain("listVersionByFunction");
      expect(queryActions).toContain("getFunctionAlias");
      expect(manageActions).toContain("publishVersion");
      expect(manageActions).toContain("updateFunctionAliasConfig");
    });

    it("publishes a function version via manageFunctions publishVersion", async () => {
      const result = await tools.manageFunctions.handler({
        action: "publishVersion",
        functionName: "demo-fn",
        description: "release",
      });
      const payload = JSON.parse(result.content[0].text);

      expect(mockPublishVersion).toHaveBeenCalledWith({
        functionName: "demo-fn",
        description: "release",
      });
      expect(payload.success).toBe(true);
      expect(payload.data.action).toBe("publishVersion");
      expect(payload.data.functionVersion).toBe("3");
      expect(payload.message).toContain("demo-fn");
    });

    it("lists function versions via queryFunctions listVersionByFunction", async () => {
      const result = await tools.queryFunctions.handler({
        action: "listVersionByFunction",
        functionName: "demo-fn",
        limit: 20,
        offset: 0,
      });
      const payload = JSON.parse(result.content[0].text);

      expect(mockListVersionByFunction).toHaveBeenCalledWith({
        functionName: "demo-fn",
        limit: 20,
        offset: 0,
        order: undefined,
        orderBy: undefined,
      });
      expect(payload.success).toBe(true);
      expect(payload.data.versions).toHaveLength(2);
      expect(payload.data.totalCount).toBe(4);
    });

    it("defaults aliasName to $DEFAULT for getFunctionAlias", async () => {
      const result = await tools.queryFunctions.handler({
        action: "getFunctionAlias",
        functionName: "demo-fn",
      });
      const payload = JSON.parse(result.content[0].text);

      expect(mockGetFunctionAlias).toHaveBeenCalledWith({
        functionName: "demo-fn",
        name: "$DEFAULT",
      });
      expect(payload.data.aliasName).toBe("$DEFAULT");
      expect(payload.data.routingConfig.AdditionalVersionWeights[0].Weight).toBe(
        0.1,
      );
    });

    it("updates function alias config via manageFunctions", async () => {
      const routingConfig = {
        AdditionalVersionWeights: [{ Version: "3", Weight: 0.2 }],
      };
      const result = await tools.manageFunctions.handler({
        action: "updateFunctionAliasConfig",
        functionName: "demo-fn",
        functionVersion: "$LATEST",
        routingConfig,
      });
      const payload = JSON.parse(result.content[0].text);

      expect(mockUpdateFunctionAliasConfig).toHaveBeenCalledWith({
        functionName: "demo-fn",
        name: "$DEFAULT",
        functionVersion: "$LATEST",
        description: undefined,
        routingConfig,
      });
      expect(payload.success).toBe(true);
      expect(payload.data.action).toBe("updateFunctionAliasConfig");
    });

    it("requires functionVersion for updateFunctionAliasConfig", async () => {
      const result = await tools.manageFunctions.handler({
        action: "updateFunctionAliasConfig",
        functionName: "demo-fn",
      });
      const payload = JSON.parse(result.content[0].text);

      expect(payload.success).toBe(false);
      expect(payload.message).toContain("functionVersion");
      expect(mockUpdateFunctionAliasConfig).not.toHaveBeenCalled();
    });
  });
});

/**
 * 云函数 ZIP 两段式部署：阶段 A（服务端签发上传地址）与阶段 B
 *（tempCosObjectName 回执 → deployMode=cos）。这里守住 MCP 侧的接线契约。
 */
describe("function zip two-phase deployment", () => {
  let tools: ReturnType<typeof createMockServer>["tools"];
  const originalSleep = functionUpdatingRuntime.sleep;

  const ISSUED_PUT_URL = "https://upload.example.invalid/issued";
  const ISSUED_OBJECT_KEY = "2026-12-10/12345/env-test/zipDemo.zip";

  const mockManagerWith = (
    storages: unknown[],
    issued?: Record<string, unknown> | Error,
    backend: "cbf" | "scf" = "cbf",
  ) => {
    mockCheckLogServiceEnabled.mockResolvedValue(true);
    mockSearchClsLog.mockResolvedValue({
      LogResults: { Results: [], Context: "", ListOver: true },
      RequestId: "req-search-cls",
    });
    const call = vi.fn(async (args: { Action: string; Param?: unknown }) => {
      if (args.Action === "GetTempCosInfo") {
        if (issued instanceof Error) throw issued;
        return (
          issued ?? {
            PutUrl: ISSUED_PUT_URL,
            ObjectKey: ISSUED_OBJECT_KEY,
            Date: "2026-12-10",
            Sign: "FIXTURE_SIGN_PLACEHOLDER",
          }
        );
      }
      // DescribeEnvs 是账号级动作（API Key 等环境级凭据会被拒），
      // 真实现会回退到环境级 DescribeEnvInfo（EnvBaseInfo.Storages 同构）
      if (args.Action === "DescribeEnvs") {
        return { EnvList: [{ Storages: storages }] };
      }
      expect(args.Action).toBe("DescribeEnvInfo");
      return {
        EnvInfo: {
          EnvBaseInfo: { Storages: storages, Functions: [{ Backend: backend }] },
          UserInfo: { AppId: 1251119057 },
        },
      };
    });
    mockGetCloudBaseManager.mockResolvedValue({
      functions: {
        createFunction: mockCreateFunction,
        updateFunctionCode: mockUpdateFunctionCode,
        getFunctionDetail: mockGetFunctionDetail,
      },
      commonService: (service: string) => {
        expect(service === "tcb" || service === "scf").toBe(true);
        return { call };
      },
      currentEnvironment: () => ({
        getAuthConfig: () => ({
          envId: "env-test",
          secretId: "FIXTURE_COS_SECRET_ID_PLACEHOLDER_000002",
          secretKey: "FIXTURE_COS_SECRET_KEY_PLACEHOLDER_000002",
          token: "two-phase-token",
          proxy: "",
          region: "ap-guangzhou",
        }),
      }),
    });
    return call;
  };

  const storages = [
    { Bucket: "envtest-bucket-1258016615", Region: "ap-guangzhou" },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    functionUpdatingRuntime.sleep = async () => undefined;
    mockIsCloudMode.mockReturnValue(false);
    mockGetEnvId.mockResolvedValue("env-test");

    ({ tools } = createMockServer());
  });

  afterEach(() => {
    functionUpdatingRuntime.sleep = originalSleep;
  });

  it("getFunctionUploadUrl returns a server-issued URL and the phase-B receipt", async () => {
    const call = mockManagerWith(storages);

    const result = await tools.queryFunctions.handler({
      action: "getFunctionUploadUrl",
      functionName: "zipDemo",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(true);
    expect(call).toHaveBeenCalledWith(
      expect.objectContaining({
        Action: "GetTempCosInfo",
        Param: expect.objectContaining({ FileName: "zipDemo.zip" }),
      }),
    );
    expect(payload.data.uploadUrl).toBe(ISSUED_PUT_URL);
    expect(payload.data.uploadHeaders).toEqual([]);
    expect(payload.data.tempCosObjectName).toBe(ISSUED_OBJECT_KEY);
    expect(payload.data.cosBucketRegion).toBe("ap-guangzhou");
    expect(payload.data.expiresInSeconds).toBe(300);
    expect(payload.message).toContain("manageFunctions");
    expect(payload.message).toContain("code");
  });

  it("reads a Response-wrapped GetTempCosInfo result", async () => {
    mockManagerWith(storages, {
      Response: { PutUrl: ISSUED_PUT_URL, ObjectKey: ISSUED_OBJECT_KEY },
    });

    const payload = JSON.parse(
      (
        await tools.queryFunctions.handler({
          action: "getFunctionUploadUrl",
          functionName: "zipDemo",
        })
      ).content[0].text,
    );
    expect(payload.data.tempCosObjectName).toBe(ISSUED_OBJECT_KEY);
  });

  it("gives an actionable error when the service returns no upload address", async () => {
    mockManagerWith(storages, { ObjectKey: ISSUED_OBJECT_KEY });

    const payload = JSON.parse(
      (
        await tools.queryFunctions.handler({ action: "getFunctionUploadUrl" })
      ).content[0].text,
    );
    expect(payload.success).toBe(false);
    expect(payload.message).toContain("getFunctionUploadUrl");
  });

  it("gives an actionable error when the signing request fails", async () => {
    mockManagerWith(storages, new Error("gateway unavailable"));

    const payload = JSON.parse(
      (
        await tools.queryFunctions.handler({ action: "getFunctionUploadUrl" })
      ).content[0].text,
    );
    expect(payload.success).toBe(false);
    expect(payload.message).not.toContain("gateway unavailable");
  });

  it("getFunctionUploadUrl errors with storage guidance when env has no bucket", async () => {
    mockManagerWith([]);

    const payload = JSON.parse(
      (
        await tools.queryFunctions.handler({ action: "getFunctionUploadUrl" })
      ).content[0].text,
    );
    expect(payload.success).toBe(false);
    expect(payload.message).toContain("Storages");
  });

  it("code schema requires the server-issued receipt and rejects unknown fields", () => {
    const schema = tools.manageFunctions.meta.inputSchema.code;
    expect(schema.safeParse({ tempCosObjectName: ISSUED_OBJECT_KEY }).success).toBe(
      true,
    );
    expect(schema.safeParse({ cosBucketRegion: "ap-guangzhou" }).success).toBe(false);
    expect(
      schema.safeParse({
        tempCosObjectName: ISSUED_OBJECT_KEY,
        cosObjectKey: "typo-field",
      }).success,
    ).toBe(false);
  });

  it("keeps an explicit func.installDependency in the tool input schema", () => {
    const funcSchema = tools.manageFunctions.meta.inputSchema.func;
    const parsed = funcSchema.safeParse({ name: "zipDemo", installDependency: false });
    expect(parsed.success).toBe(true);
    expect((parsed as any).data.installDependency).toBe(false);
  });

  it("createFunction with code forwards installDependency=false to the SDK", async () => {
    mockManagerWith(storages);

    await tools.manageFunctions.handler({
      action: "createFunction",
      func: { name: "zipDemo", installDependency: false },
      code: { tempCosObjectName: ISSUED_OBJECT_KEY },
      force: false,
    });

    expect(mockCreateFunction.mock.calls[0][0].func.installDependency).toBe(false);
  });

  it("createFunction with code leaves installDependency to the SDK when unspecified", async () => {
    mockManagerWith(storages);

    await tools.manageFunctions.handler({
      action: "createFunction",
      func: { name: "zipDemo" },
      code: { tempCosObjectName: ISSUED_OBJECT_KEY },
      force: false,
    });

    expect(mockCreateFunction.mock.calls[0][0].func.installDependency).toBeUndefined();
  });

  it("cloud mode does not block createFunction when the receipt is provided", async () => {
    mockManagerWith(storages);
    mockIsCloudMode.mockReturnValue(true);

    const payload = JSON.parse(
      (
        await tools.manageFunctions.handler({
          action: "createFunction",
          func: { name: "zipDemo" },
          code: { tempCosObjectName: ISSUED_OBJECT_KEY },
          force: false,
        })
      ).content[0].text,
    );

    expect(payload.message).not.toContain("cloud mode");
    expect(mockCreateFunction).toHaveBeenCalledTimes(1);
    expect(payload.data.deployMode).toBe("cos");
  });

  it("createFunction passes TempCosObjectName to the SDK", async () => {
    mockManagerWith(storages);

    await tools.manageFunctions.handler({
      action: "createFunction",
      func: { name: "zipDemo" },
      code: { tempCosObjectName: ISSUED_OBJECT_KEY },
      force: false,
    });

    const args = mockCreateFunction.mock.calls[0][0];
    expect(args.deployMode).toBe("cos");
    expect(args.code).toEqual({
      CosBucketRegion: "ap-guangzhou",
      TempCosObjectName: ISSUED_OBJECT_KEY,
    });
  });

  it("updateFunctionCode passes TempCosObjectName to the SDK", async () => {
    mockManagerWith(storages);
    mockUpdateFunctionCode.mockReset().mockResolvedValue({
      RequestId: "req-update-code",
    });
    mockGetFunctionDetail.mockResolvedValue({
      Status: "Active",
      Environment: { Variables: [] },
    });

    const payload = JSON.parse(
      (
        await tools.manageFunctions.handler({
          action: "updateFunctionCode",
          functionName: "zipDemo",
          code: { tempCosObjectName: ISSUED_OBJECT_KEY },
        })
      ).content[0].text,
    );

    expect(payload.success).toBe(true);
    expect(mockUpdateFunctionCode).toHaveBeenCalledTimes(1);
    const args = mockUpdateFunctionCode.mock.calls[0][0];
    expect(args.deployMode).toBe("cos");
    expect(args.code).toEqual({
      CosBucketRegion: "ap-guangzhou",
      TempCosObjectName: ISSUED_OBJECT_KEY,
    });
    expect(args.func.name).toBe("zipDemo");
  });

  it("updateFunctionCode with code forwards installDependency=false to the SDK", async () => {
    mockManagerWith(storages);
    mockUpdateFunctionCode.mockReset().mockResolvedValue({ RequestId: "req-update-code" });
    mockGetFunctionDetail.mockResolvedValue({
      Status: "Active",
      Environment: { Variables: [] },
    });

    await tools.manageFunctions.handler({
      action: "updateFunctionCode",
      functionName: "zipDemo",
      func: { name: "zipDemo", installDependency: false },
      code: { tempCosObjectName: ISSUED_OBJECT_KEY },
    });

    expect(mockUpdateFunctionCode.mock.calls[0][0].func.installDependency).toBe(false);
  });

  it("accepts a well-shaped receipt without any in-process registration", async () => {
    // 校验刻意不依赖「本进程签过」：托管形态可多副本，跨进程的登记必然丢。
    mockManagerWith(storages);

    const payload = JSON.parse(
      (
        await tools.manageFunctions.handler({
          action: "createFunction",
          func: { name: "zipDemo" },
          code: { tempCosObjectName: `/${ISSUED_OBJECT_KEY}` },
          force: false,
        })
      ).content[0].text,
    );

    expect(payload.success).toBe(true);
    expect(mockCreateFunction.mock.calls[0][0].code.TempCosObjectName).toBe(
      `/${ISSUED_OBJECT_KEY}`,
    );
  });

  it.each([
    ["URL", "https://example.com/x.zip"],
    ["path traversal", "/tmp/../x.zip"],
    ["control character", "/tmp/x\u0000.zip"],
    ["empty", ""],
  ])("rejects an invalid receipt (%s) before calling the cloud", async (_label, value) => {
    mockManagerWith(storages);

    const payload = JSON.parse(
      (
        await tools.manageFunctions.handler({
          action: "createFunction",
          func: { name: "zipDemo" },
          code: { tempCosObjectName: value },
          force: false,
        })
      ).content[0].text,
    );

    expect(payload.success).toBe(false);
    expect(payload.errorCode).toBe("FUNCTION_UPLOAD_TARGET_NOT_FOUND");
    expect(payload.message).toContain("getFunctionUploadUrl");
    expect(mockCreateFunction).not.toHaveBeenCalled();
  });

  it("SCF environments use a server-issued COS authorization", async () => {
    const call = mockManagerWith(storages, undefined, "scf");
    const payload = JSON.parse(
      (
        await tools.queryFunctions.handler({
          action: "getFunctionUploadUrl",
          functionName: "helloWorld",
        })
      ).content[0].text,
    );
    expect(payload.success).toBe(true);
    expect(call).toHaveBeenCalledWith(
      expect.objectContaining({
        Action: "GetTempCosInfo",
        Param: expect.objectContaining({
          ObjectPath: "1251119057/env-test/helloWorld.zip",
        }),
      }),
    );
    expect(payload.data.uploadUrl).toMatch(
      /^https:\/\/gztempcos-1253665819\.cos\.ap-guangzhou\.myqcloud\.com\//,
    );
    expect(payload.data.tempCosObjectName).toBe(
      "/2026-12-10/1251119057/env-test/helloWorld.zip",
    );
    expect(payload.data.cosObjectName).toBeUndefined();
    expect(payload.data.uploadHeaders.map((h: { Key: string }) => h.Key)).toEqual([
      "Authorization",
    ]);
    expect(payload.data.cosBucketRegion).toBe("ap-guangzhou");
  });

  it("SCF phase B passes the server-issued receipt to the SDK", async () => {
    mockManagerWith(storages, undefined, "scf");
    await tools.manageFunctions.handler({
      action: "createFunction",
      func: { name: "zipDemo" },
      code: { tempCosObjectName: ISSUED_OBJECT_KEY },
      force: false,
    });
    expect(mockCreateFunction.mock.calls[0][0].code).toEqual({
      CosBucketRegion: "ap-guangzhou",
      TempCosObjectName: ISSUED_OBJECT_KEY,
    });
  });

  it("refuses to issue an SCF upload URL for a region with no known temp bucket", async () => {
    const call = mockManagerWith(
      [{ Bucket: "envtest-bucket-1258016615", Region: "ap-nanjing" }],
      undefined,
      "scf",
    );

    const payload = JSON.parse(
      (
        await tools.queryFunctions.handler({
          action: "getFunctionUploadUrl",
          functionName: "helloWorld",
        })
      ).content[0].text,
    );

    expect(payload.success).toBe(false);
    expect(payload.message).toContain("ap-nanjing");
    // 签发前就失败：不能先拿一次性凭据再告诉调用方这个地域走不通
    expect(call).not.toHaveBeenCalledWith(
      expect.objectContaining({ Action: "GetTempCosInfo" }),
    );
    expect(payload.data?.uploadUrl).toBeUndefined();
  });

  it("rejects a legacy bucket triplet before any cloud call", async () => {
    mockManagerWith(storages);
    const result = await tools.manageFunctions.handler({
      action: "createFunction",
      func: { name: "zipDemo" },
      code: {
        cosBucketName: "envtest-bucket",
        cosObjectName: "fnzip-upload/1759200000-0123456789abcdef/zipDemo.zip",
      },
      force: false,
    } as never);
    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(false);
    expect(payload.errorCode).toBe("FUNCTION_UPLOAD_TARGET_NOT_FOUND");
    expect(mockCreateFunction).not.toHaveBeenCalled();
  });
});

describe("queryFunctions logs via CLS", () => {
  let tools: ReturnType<typeof createMockServer>["tools"];

  const clsItem = (content: Record<string, unknown>, timestamp = "2026-10-18 20:02:09.045") => ({
    Timestamp: timestamp,
    Content: JSON.stringify(content),
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockIsCloudMode.mockReturnValue(false);
    mockCheckLogServiceEnabled.mockResolvedValue(true);
    mockSearchClsLog.mockResolvedValue({
      LogResults: { Results: [], Context: "", ListOver: true },
      RequestId: "req-search-cls",
    });
    mockGetCloudBaseManager.mockResolvedValue({
      log: {
        searchClsLog: mockSearchClsLog,
        checkLogServiceEnabled: mockCheckLogServiceEnabled,
      },
    });
    ({ tools } = createMockServer());
  });

  it("listFunctionLogs reads CLS by function_name and parses the payload", async () => {
    mockSearchClsLog.mockResolvedValue({
      LogResults: {
        Results: [
          clsItem({
            request_id: "req-1",
            function_name: "finish-rank",
            log: "START RequestId: req-1",
            status_code: "202",
            ret_code: "2",
            duration: "0",
            memory: "256",
            mem_usage: "0",
            src: "system",
            request_source: "TRIGGER_TIMER",
          }),
        ],
        ListOver: true,
      },
    });

    const result = await tools.queryFunctions.handler({
      action: "listFunctionLogs",
      functionName: "finish-rank",
      startTime: "2026-10-18 00:00:00",
      endTime: "2026-10-18 23:59:59",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockSearchClsLog).toHaveBeenCalledWith(
      expect.objectContaining({
        queryString: '(src:app OR src:system) AND function_name:"finish-rank"',
        StartTime: "2026-10-18 00:00:00",
        EndTime: "2026-10-18 23:59:59",
        Sort: "desc",
        service: "tcb",
      }),
    );
    expect(payload.success).toBe(true);
    expect(payload.data.logs[0]).toMatchObject({
      requestId: "req-1",
      functionName: "finish-rank",
      statusCode: "202",
      durationMs: 0,
      memoryMb: 256,
      timestamp: "2026-10-18 20:02:09.045",
    });
    expect(payload.data.hasMore).toBe(false);
  });

  it("listFunctionLogs surfaces the CLS cursor when more logs exist", async () => {
    mockSearchClsLog.mockResolvedValue({
      LogResults: {
        Results: [clsItem({ request_id: "req-1", function_name: "finish-rank", log: "line" })],
        Context: "cursor-1",
        ListOver: false,
      },
    });

    const result = await tools.queryFunctions.handler({
      action: "listFunctionLogs",
      functionName: "finish-rank",
      limit: 1,
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.data.hasMore).toBe(true);
    expect(payload.data.context).toBe("cursor-1");
    expect(payload.nextActions[0]).toMatchObject({
      tool: "queryFunctions",
      action: "listFunctionLogs",
      suggested_args: { context: "cursor-1" },
    });
  });

  it("getFunctionLogDetail filters CLS by request_id in ascending order", async () => {
    mockSearchClsLog.mockResolvedValue({
      LogResults: {
        Results: [
          clsItem({ request_id: "req-1", function_name: "finish-rank", log: "START", src: "system" }),
          clsItem({ request_id: "req-1", function_name: "finish-rank", log: "REPORT", src: "system" }),
        ],
        ListOver: true,
      },
    });

    const result = await tools.queryFunctions.handler({
      action: "getFunctionLogDetail",
      requestId: "req-1",
      startTime: "2026-10-18 00:00:00",
      endTime: "2026-10-18 23:59:59",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockSearchClsLog).toHaveBeenCalledWith(
      expect.objectContaining({
        queryString: '(src:app OR src:system) AND request_id:"req-1"',
        Sort: "asc",
      }),
    );
    expect(payload.data.logs).toHaveLength(2);
    expect(payload.data.functionName).toBe("finish-rank");
  });

  it("points at createLogService when the environment has no log service", async () => {
    mockCheckLogServiceEnabled.mockResolvedValue(false);

    const result = await tools.queryFunctions.handler({
      action: "listFunctionLogs",
      functionName: "finish-rank",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(false);
    expect(payload.errorCode).toBe("LOG_SERVICE_NOT_ENABLED");
    expect(payload.nextActions[0]).toMatchObject({
      tool: "manageLogs",
      action: "createLogService",
      suggested_args: { confirm: true },
    });
  });
});

describe("function_v2 vs SCF function backend detection and runtime lists", () => {
  let tools: ReturnType<typeof createMockServer>["tools"];

  beforeEach(() => {
    vi.clearAllMocks();
    mockIsCloudMode.mockReturnValue(false);
    mockGetEnvId.mockResolvedValue("env-v2");
    mockCreateFunction.mockResolvedValue({
      RequestId: "req-v2-create",
      FunctionName: "v2Demo",
    });
    ({ tools } = createMockServer());
  });

  it("extractFunctionBackend maps Backend === 'cbf' or 'function_v2' to 'function_v2' and falls back to 'scf'", () => {
    expect(extractFunctionBackend({ Functions: [{ Backend: "cbf" }] })).toBe("function_v2");
    expect(extractFunctionBackend({ Functions: [{ Backend: "function_v2" }] })).toBe("function_v2");
    expect(
      extractFunctionBackend({ EnvInfo: { Functions: [{ Backend: "cbf" }] } }),
    ).toBe("function_v2");
    expect(
      extractFunctionBackend({
        EnvInfo: { EnvBaseInfo: { Functions: [{ Backend: "cbf" }] } },
      }),
    ).toBe("function_v2");

    expect(extractFunctionBackend({ Functions: [{ Backend: "scf" }] })).toBe("scf");
    // 严格小写匹配，与 CLI/manager-node 一致
    expect(extractFunctionBackend({ Functions: [{ Backend: "CBF" }] })).toBe("scf");
    expect(extractFunctionBackend({ Functions: [{ Backend: "cbr" }] })).toBe("scf");
    expect(extractFunctionBackend({ Functions: [] })).toBe("scf");
    expect(extractFunctionBackend({ Functions: [{ Namespace: "ns" }] })).toBe("scf");
    expect(extractFunctionBackend({})).toBe("scf");
    expect(extractFunctionBackend(null)).toBe("scf");
  });

  it("detectFunctionBackend prefers env.getEnvInfo, falls back to DescribeEnvInfo, and defaults to scf on error", async () => {
    const v2Manager = {
      env: {
        getEnvInfo: vi.fn().mockResolvedValue({
          EnvInfo: { Functions: [{ Backend: "cbf" }] },
        }),
      },
      commonService: vi.fn(),
    };
    await expect(detectFunctionBackend(v2Manager, "env-v2")).resolves.toBe("function_v2");
    expect(v2Manager.env.getEnvInfo).toHaveBeenCalledTimes(1);
    expect(v2Manager.commonService).not.toHaveBeenCalled();

    const fallbackManager = {
      env: {
        getEnvInfo: vi.fn().mockRejectedValue(new Error("getEnvInfo unavailable")),
      },
      commonService: vi.fn(() => ({
        call: vi.fn().mockResolvedValue({
          EnvInfo: { EnvBaseInfo: { Functions: [{ Backend: "cbf" }] } },
        }),
      })),
    };
    await expect(detectFunctionBackend(fallbackManager, "env-v2")).resolves.toBe("function_v2");
    expect(fallbackManager.commonService).toHaveBeenCalledWith("tcb", "2018-06-08");

    const brokenManager = {
      env: {
        getEnvInfo: vi.fn().mockRejectedValue(new Error("network error")),
      },
      commonService: vi.fn(() => ({
        call: vi.fn().mockRejectedValue(new Error("capi error")),
      })),
    };
    await expect(detectFunctionBackend(brokenManager, "env-v2")).resolves.toBe("scf");
  });

  it("returns backend-specific runtime catalogs and defaults", () => {
    const v2Info = getFunctionRuntimeInfo("function_v2");
    expect(v2Info.backend).toBe("function_v2");
    expect(v2Info.defaultRuntime).toBe(FUNCTION_V2_DEFAULT_RUNTIME);
    expect(v2Info.nodejs).toEqual(["Nodejs24.11"]);
    expect(v2Info.all).toEqual(["Nodejs24.11"]);
    expect(getDefaultRuntimeForBackend("function_v2")).toBe("Nodejs24.11");
    expect(formatRuntimeList("function_v2")).toBe("  Nodejs: Nodejs24.11");

    const scfInfo = getFunctionRuntimeInfo("scf");
    expect(scfInfo.backend).toBe("scf");
    expect(scfInfo.defaultRuntime).toBe(DEFAULT_RUNTIME);
    expect(scfInfo.nodejs).toEqual([...SUPPORTED_NODEJS_RUNTIMES]);
    expect(scfInfo.nodejs).toContain("Nodejs24.11");
    expect(scfInfo.runtimes.python).toContain("Python3.9");
    expect(getDefaultRuntimeForBackend("scf")).toBe(DEFAULT_RUNTIME);
  });

  it("resolveEventFunctionRuntime enforces function_v2 allowlist and defaults to Nodejs24.11", () => {
    expect(resolveEventFunctionRuntime(undefined, "function_v2")).toBe("Nodejs24.11");
    expect(resolveEventFunctionRuntime("Nodejs24.11", "function_v2")).toBe("Nodejs24.11");
    expect(resolveEventFunctionRuntime("Nodejs 24.11", "function_v2")).toBe("Nodejs24.11");

    expect(() => resolveEventFunctionRuntime("Nodejs18.15", "function_v2")).toThrow(/function_v2/);
    expect(() => resolveEventFunctionRuntime("Nodejs18.15", "function_v2")).toThrow(/Nodejs24\.11/);
    expect(() => resolveEventFunctionRuntime("Nodejs20.19", "function_v2")).toThrow(/function_v2/);
    expect(() => resolveEventFunctionRuntime("Python3.9", "function_v2")).toThrow(/function_v2/);

    // SCF supports Nodejs24.11 as well as legacy runtimes
    expect(resolveEventFunctionRuntime("Nodejs24.11", "scf")).toBe("Nodejs24.11");
    expect(resolveEventFunctionRuntime(undefined, "scf")).toBe(DEFAULT_RUNTIME);
  });

  it("queryFunctions(action=getFunctionRuntimes) returns function_v2-only Nodejs24.11 list on function_v2 env", async () => {
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        getEnvInfo: vi.fn().mockResolvedValue({
          EnvInfo: {
            EnvId: "env-v2",
            Functions: [{ Backend: "cbf", Namespace: "env-v2" }],
          },
        }),
      },
    });

    const result = await tools.queryFunctions.handler({
      action: "getFunctionRuntimes",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(true);
    expect(payload.data).toMatchObject({
      action: "getFunctionRuntimes",
      backend: "function_v2",
      defaultRuntime: "Nodejs24.11",
      recommendedRuntime: "Nodejs24.11",
      nodejsRuntimes: [...FUNCTION_V2_SUPPORTED_NODEJS_RUNTIMES],
      supportedRuntimes: { nodejs: ["Nodejs24.11"] },
      allSupportedRuntimes: ["Nodejs24.11"],
      defaultMemorySize: FUNCTION_V2_DEFAULT_MEMORY_SIZE,
      instanceSpecs: [...FUNCTION_V2_INSTANCE_SPECS],
    });
    expect(payload.message).toContain("function_v2");
    expect(payload.message).toContain("Nodejs24.11");
  });

  it("queryFunctions(action=getFunctionRuntimes) returns full SCF runtime list on SCF env", async () => {
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        getEnvInfo: vi.fn().mockResolvedValue({
          EnvInfo: {
            EnvId: "env-scf",
            Functions: [{ Backend: "scf", Namespace: "env-scf" }],
          },
        }),
      },
    });

    const result = await tools.queryFunctions.handler({
      action: "getFunctionRuntimes",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(true);
    expect(payload.data.backend).toBe("scf");
    expect(payload.data.defaultRuntime).toBe(DEFAULT_RUNTIME);
    expect(payload.data.nodejsRuntimes).toContain("Nodejs24.11");
    expect(payload.data.nodejsRuntimes).toContain("Nodejs18.15");
    expect(payload.data.supportedRuntimes.python).toContain("Python3.9");
  });

  it("createFunction defaults runtime to Nodejs24.11 on function_v2 env when omitted", async () => {
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        getEnvInfo: vi.fn().mockResolvedValue({
          EnvInfo: { Functions: [{ Backend: "cbf" }] },
        }),
      },
      functions: {
        createFunction: mockCreateFunction,
      },
    });

    const result = await tools.manageFunctions.handler({
      action: "createFunction",
      func: { name: "v2EventFn", type: "Event" },
      functionRootPath: "/tmp/cloudfunctions",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(true);
    expect(mockCreateFunction).toHaveBeenCalledWith(
      expect.objectContaining({
        func: expect.objectContaining({
          name: "v2EventFn",
          runtime: "Nodejs24.11",
        }),
      }),
    );
  });

  it("createFunction rejects unsupported Nodejs18.15 on function_v2 env for both Event and HTTP functions", async () => {
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        getEnvInfo: vi.fn().mockResolvedValue({
          EnvInfo: { Functions: [{ Backend: "cbf" }] },
        }),
      },
      functions: {
        createFunction: mockCreateFunction,
      },
    });

    for (const type of ["Event", "HTTP"] as const) {
      const result = await tools.manageFunctions.handler({
        action: "createFunction",
        func: { name: `v2Bad${type}`, type, runtime: "Nodejs18.15" },
        functionRootPath: "/tmp/cloudfunctions",
      });
      const payload = JSON.parse(result.content[0].text);

      expect(payload.success).toBe(false);
      expect(payload.message).toContain("function_v2");
      expect(payload.message).toContain("Nodejs24.11");
    }
    expect(mockCreateFunction).not.toHaveBeenCalled();
  });

  it("createFunction accepts Nodejs24.11 on SCF env", async () => {
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        getEnvInfo: vi.fn().mockResolvedValue({
          EnvInfo: { Functions: [{ Backend: "scf" }] },
        }),
      },
      functions: {
        createFunction: mockCreateFunction,
      },
    });

    const result = await tools.manageFunctions.handler({
      action: "createFunction",
      func: { name: "scfNode24Fn", type: "Event", runtime: "Nodejs24.11" },
      functionRootPath: "/tmp/cloudfunctions",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(true);
    expect(mockCreateFunction).toHaveBeenCalledWith(
      expect.objectContaining({
        func: expect.objectContaining({
          name: "scfNode24Fn",
          runtime: "Nodejs24.11",
        }),
      }),
    );
    expect(mockCreateFunction.mock.calls[0][0].func.memorySize).toBeUndefined();
  });

  describe("SCF-only function identity fields", () => {
    afterEach(() => {
      mockIsCloudMode.mockReturnValue(false);
      delete process.env.CLOUDBASE_FUNCTION_ROLE;
      delete process.env.CLOUDBASE_CLS_LOGSET_ID;
      delete process.env.CLOUDBASE_CLS_TOPIC_ID;
    });

    const setScfBackend = () => {
      mockGetCloudBaseManager.mockResolvedValue({
        env: {
          getEnvInfo: vi.fn().mockResolvedValue({
            EnvInfo: { Functions: [{ Backend: "scf" }] },
          }),
        },
        functions: { createFunction: mockCreateFunction },
      });
    };
    const setFunctionV2Backend = () => {
      mockGetCloudBaseManager.mockResolvedValue({
        env: {
          getEnvInfo: vi.fn().mockResolvedValue({
            EnvInfo: { Functions: [{ Backend: "cbf" }] },
          }),
        },
        functions: { createFunction: mockCreateFunction },
      });
    };

    it("keeps role/clsLogsetId/clsTopicId in the zod schema instead of stripping them", () => {
      const parsed = tools.manageFunctions.meta.inputSchema.func.parse({
        name: "roleFn",
        role: "PlatformScfRole",
        clsLogsetId: "logset-custom",
        clsTopicId: "topic-custom",
      });
      expect(parsed).toMatchObject({
        role: "PlatformScfRole",
        clsLogsetId: "logset-custom",
        clsTopicId: "topic-custom",
      });
    });

    it("forwards explicit identity fields to the SDK on the SCF backend", async () => {
      setScfBackend();
      const result = await tools.manageFunctions.handler({
        action: "createFunction",
        func: {
          name: "roleFn",
          type: "Event",
          role: "PlatformScfRole",
          clsLogsetId: "logset-custom",
          clsTopicId: "topic-custom",
        },
        functionRootPath: "/tmp/cloudfunctions",
      });

      expect(JSON.parse(result.content[0].text).success).toBe(true);
      expect(mockCreateFunction).toHaveBeenCalledWith(
        expect.objectContaining({
          func: expect.objectContaining({
            role: "PlatformScfRole",
            clsLogsetId: "logset-custom",
            clsTopicId: "topic-custom",
          }),
        }),
      );
    });

    it("applies env defaults but lets explicit arguments win", async () => {
      setScfBackend();
      process.env.CLOUDBASE_FUNCTION_ROLE = "EnvScfRole";
      process.env.CLOUDBASE_CLS_LOGSET_ID = "logset-env";
      process.env.CLOUDBASE_CLS_TOPIC_ID = "topic-env";

      const result = await tools.manageFunctions.handler({
        action: "createFunction",
        func: { name: "envRoleFn", type: "Event", role: "ExplicitScfRole" },
        functionRootPath: "/tmp/cloudfunctions",
      });

      expect(JSON.parse(result.content[0].text).success).toBe(true);
      expect(mockCreateFunction).toHaveBeenCalledWith(
        expect.objectContaining({
          func: expect.objectContaining({
            role: "ExplicitScfRole",
            clsLogsetId: "logset-env",
            clsTopicId: "topic-env",
          }),
        }),
      );
    });

    it("rejects identity fields on the function_v2 backend before calling the SDK", async () => {
      setFunctionV2Backend();
      const result = await tools.manageFunctions.handler({
        action: "createFunction",
        func: { name: "v2RoleFn", type: "Event", role: "PlatformScfRole" },
        functionRootPath: "/tmp/cloudfunctions",
      });
      const payload = JSON.parse(result.content[0].text);

      expect(payload.success).toBe(false);
      expect(payload.message).toContain("function_v2");
      expect(payload.message).toContain("role");
      expect(mockCreateFunction).not.toHaveBeenCalled();
    });

    it("rejects env-injected identity fields on the function_v2 backend as well", async () => {
      setFunctionV2Backend();
      process.env.CLOUDBASE_FUNCTION_ROLE = "EnvScfRole";
      const result = await tools.manageFunctions.handler({
        action: "createFunction",
        func: { name: "v2EnvRoleFn", type: "Event" },
        functionRootPath: "/tmp/cloudfunctions",
      });
      const payload = JSON.parse(result.content[0].text);

      expect(payload.success).toBe(false);
      expect(payload.message).toContain("function_v2");
      expect(mockCreateFunction).not.toHaveBeenCalled();
    });

    it("treats blank or whitespace-only role/CLS values as unset on both backends", async () => {
      setFunctionV2Backend();
      process.env.CLOUDBASE_FUNCTION_ROLE = "   ";
      process.env.CLOUDBASE_CLS_LOGSET_ID = "";

      const result = await tools.manageFunctions.handler({
        action: "createFunction",
        func: { name: "v2BlankRoleFn", type: "Event", role: "  ", clsTopicId: "" },
        functionRootPath: "/tmp/cloudfunctions",
      });
      const payload = JSON.parse(result.content[0].text);

      expect(payload.success).toBe(true);
      expect(mockCreateFunction).toHaveBeenCalledTimes(1);
      const passedFunc = mockCreateFunction.mock.calls[0][0].func;
      expect(passedFunc.role).toBeUndefined();
      expect(passedFunc.clsLogsetId).toBeUndefined();
      expect(passedFunc.clsTopicId).toBeUndefined();
    });

    it("rejects partial CLS override when only clsLogsetId or clsTopicId is provided", async () => {
      setScfBackend();

      const result = await tools.manageFunctions.handler({
        action: "createFunction",
        func: { name: "halfClsFn", type: "Event", clsTopicId: "topic-only" },
        functionRootPath: "/tmp/cloudfunctions",
      });
      const payload = JSON.parse(result.content[0].text);

      expect(payload.success).toBe(false);
      expect(payload.message).toContain("clsLogsetId");
      expect(payload.message).toContain("clsTopicId");
      expect(mockCreateFunction).not.toHaveBeenCalled();
    });

    it("ignores CLOUDBASE_FUNCTION_ROLE and CLOUDBASE_CLS_* process env in cloud mode", async () => {
      mockIsCloudMode.mockReturnValue(true);
      const mockStorageCall = vi.fn().mockResolvedValue({
        EnvList: [{ Storages: [{ Bucket: "envtest-bucket-1258", Region: "ap-guangzhou" }] }],
      });
      const setCloudBackend = (backend: "scf" | "cbf") => {
        mockGetCloudBaseManager.mockResolvedValue({
          env: {
            getEnvInfo: vi.fn().mockResolvedValue({
              EnvInfo: { Functions: [{ Backend: backend }] },
            }),
          },
          commonService: vi.fn(() => ({ call: mockStorageCall })),
          functions: { createFunction: mockCreateFunction },
        });
      };

      setCloudBackend("cbf");
      process.env.CLOUDBASE_FUNCTION_ROLE = "HostScfRole";
      process.env.CLOUDBASE_CLS_LOGSET_ID = "host-logset";
      process.env.CLOUDBASE_CLS_TOPIC_ID = "host-topic";

      // In cloud mode (multi-tenant shared process), host process.env must NOT bleed into
      // tenant instances or break function_v2 tenants in the same process.
      const v2Result = await tools.manageFunctions.handler({
        action: "createFunction",
        func: { name: "v2CloudModeFn", type: "Event" },
        code: { tempCosObjectName: "temp-dir/v2CloudModeFn.zip" },
      });
      const v2Payload = JSON.parse(v2Result.content[0].text);
      expect(v2Payload.success).toBe(true);
      expect(mockCreateFunction).toHaveBeenCalledTimes(1);
      const v2Passed = mockCreateFunction.mock.calls[0][0].func;
      expect(v2Passed.role).toBeUndefined();
      expect(v2Passed.clsLogsetId).toBeUndefined();
      expect(v2Passed.clsTopicId).toBeUndefined();

      // On SCF in cloud mode: process.env is still ignored, while explicit per-call args work.
      mockCreateFunction.mockClear();
      setCloudBackend("scf");
      const scfNoArgsResult = await tools.manageFunctions.handler({
        action: "createFunction",
        func: { name: "scfCloudNoArgs", type: "Event" },
        code: { tempCosObjectName: "temp-dir/scfCloudNoArgs.zip" },
      });
      expect(JSON.parse(scfNoArgsResult.content[0].text).success).toBe(true);
      const scfNoArgsPassed = mockCreateFunction.mock.calls[0][0].func;
      expect(scfNoArgsPassed.role).toBeUndefined();
      expect(scfNoArgsPassed.clsLogsetId).toBeUndefined();
      expect(scfNoArgsPassed.clsTopicId).toBeUndefined();

      mockCreateFunction.mockClear();
      const scfExplicitResult = await tools.manageFunctions.handler({
        action: "createFunction",
        func: {
          name: "scfCloudExplicit",
          type: "Event",
          role: "TenantExplicitRole",
          clsLogsetId: "tenant-logset",
          clsTopicId: "tenant-topic",
        },
        code: { tempCosObjectName: "temp-dir/scfCloudExplicit.zip" },
      });
      expect(JSON.parse(scfExplicitResult.content[0].text).success).toBe(true);
      const scfExplicitPassed = mockCreateFunction.mock.calls[0][0].func;
      expect(scfExplicitPassed.role).toBe("TenantExplicitRole");
      expect(scfExplicitPassed.clsLogsetId).toBe("tenant-logset");
      expect(scfExplicitPassed.clsTopicId).toBe("tenant-topic");
    });
  });

  it("resolveFunctionMemorySize enforces function_v2 3 tiers and default 1024 while keeping SCF flexible", () => {
    expect(resolveFunctionMemorySize(undefined, "function_v2", { applyDefault: true })).toBe(1024);
    expect(resolveFunctionMemorySize(undefined, "function_v2", { applyDefault: false })).toBeUndefined();
    expect(resolveFunctionMemorySize(1024, "function_v2")).toBe(1024);
    expect(resolveFunctionMemorySize(2048, "function_v2")).toBe(2048);
    expect(resolveFunctionMemorySize(3072, "function_v2")).toBe(3072);

    expect(() => resolveFunctionMemorySize(256, "function_v2")).toThrow(/function_v2/);
    expect(() => resolveFunctionMemorySize(4096, "function_v2")).toThrow(/3072/);

    expect(resolveFunctionMemorySize(undefined, "scf", { applyDefault: true })).toBeUndefined();
    expect(resolveFunctionMemorySize(512, "scf")).toBe(512);
    expect(() => resolveFunctionMemorySize(32, "scf")).toThrow(/64/);
  });

  it("createFunction defaults memorySize to 1024 on function_v2 (local & code) and validates tiers", async () => {
    const mockCall = vi.fn().mockResolvedValue({
      EnvList: [{ Storages: [{ Bucket: "envtest-bucket-1258", Region: "ap-guangzhou" }] }],
    });
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        getEnvInfo: vi.fn().mockResolvedValue({
          EnvInfo: { Functions: [{ Backend: "cbf" }] },
        }),
      },
      commonService: vi.fn(() => ({ call: mockCall })),
      functions: {
        createFunction: mockCreateFunction,
      },
    });

    // 1. Local path defaults memorySize to 1024
    await tools.manageFunctions.handler({
      action: "createFunction",
      func: { name: "v2DefaultMem", type: "Event" },
      functionRootPath: "/tmp/cloudfunctions",
    });
    expect(mockCreateFunction.mock.calls[0][0].func.memorySize).toBe(1024);

    // 2. COS two-phase code path defaults memorySize to 1024 and accepts explicit 3072
    const cosResult = await tools.manageFunctions.handler({
      action: "createFunction",
      func: { name: "v2CosMem", type: "Event", memorySize: 3072 },
      code: {
        tempCosObjectName: "2026-12-10/12345/env-test/v2CosMem.zip",
      },
    });
    expect(JSON.parse(cosResult.content[0].text).success).toBe(true);
    expect(mockCreateFunction.mock.calls[1][0].func.memorySize).toBe(3072);

    // 3. Rejects 256 MB on function_v2
    const badResult = await tools.manageFunctions.handler({
      action: "createFunction",
      func: { name: "v2BadMem", type: "Event", memorySize: 256 },
      functionRootPath: "/tmp/cloudfunctions",
    });
    const badPayload = JSON.parse(badResult.content[0].text);
    expect(badPayload.success).toBe(false);
    expect(badPayload.message).toContain("1024");
    expect(badPayload.message).toContain("3072");
    expect(mockCreateFunction).toHaveBeenCalledTimes(2);
  });

  it("updateFunctionConfig validates function_v2 memorySize tiers and preserves legacy memory when omitted", async () => {
    const tcbRequest = vi.fn().mockResolvedValue({ RequestId: "req-cfg-v2" });
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        getEnvInfo: vi.fn().mockResolvedValue({
          EnvInfo: { Functions: [{ Backend: "cbf" }] },
        }),
      },
      functions: {
        getFunctionDetail: vi.fn().mockResolvedValue({
          Status: "Active",
          Timeout: 10,
          MemorySize: 256,
          Environment: { Variables: [] },
        }),
        tcbService: { request: tcbRequest },
      },
    });

    // Omitting memorySize must NOT rewrite legacy 256 MB
    const keepResult = await tools.manageFunctions.handler({
      action: "updateFunctionConfig",
      functionName: "v2LegacyFn",
      timeout: 20,
    });
    expect(JSON.parse(keepResult.content[0].text).success).toBe(true);
    expect(tcbRequest).toHaveBeenCalledWith(
      "UpdateFunctionConfiguration",
      expect.not.objectContaining({ MemorySize: expect.anything() }),
    );

    // Explicit valid tier 2048 is forwarded
    const validResult = await tools.manageFunctions.handler({
      action: "updateFunctionConfig",
      functionName: "v2LegacyFn",
      memorySize: 2048,
    });
    expect(JSON.parse(validResult.content[0].text).success).toBe(true);
    expect(tcbRequest).toHaveBeenLastCalledWith(
      "UpdateFunctionConfiguration",
      expect.objectContaining({ MemorySize: 2048 }),
    );

    // Explicit invalid tier 256 is rejected on function_v2
    const badResult = await tools.manageFunctions.handler({
      action: "updateFunctionConfig",
      functionName: "v2LegacyFn",
      memorySize: 256,
    });
    expect(JSON.parse(badResult.content[0].text).success).toBe(false);
  });

  it("getFunctionDetail attaches instanceSpec for function_v2 functions matching a tier", async () => {
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        getEnvInfo: vi.fn().mockResolvedValue({
          EnvInfo: { Functions: [{ Backend: "cbf" }] },
        }),
      },
      functions: {
        getFunctionDetail: vi.fn().mockResolvedValue({
          FunctionName: "v2SpecFn",
          MemorySize: 3072,
          RequestId: "req-detail-v2",
        }),
      },
    });

    const result = await tools.queryFunctions.handler({
      action: "getFunctionDetail",
      functionName: "v2SpecFn",
    });
    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(true);
    expect(payload.data.instanceSpec).toEqual({
      memorySize: 3072,
      memoryGb: 4,
      cpu: 2,
      cu: 2,
      pointsPerMinute: 7.3,
    });
  });
});

describe("analyzeFunctionAvailability", () => {
  it("treats Status=Active + AvailableStatus=InsufficientBalance as unavailable", () => {
    const result = analyzeFunctionAvailability({
      Status: "Active",
      AvailableStatus: "InsufficientBalance",
    });
    expect(result.state).toBe("unavailable");
    if (result.state === "unavailable") {
      expect(result.availableStatus).toBe("InsufficientBalance");
      expect(result.status).toBe("Active");
      expect(result.reasonKey).toBe("functions.availability.insufficientBalance");
    }
  });

  it("treats AvailableStatus=Available as ok", () => {
    expect(
      analyzeFunctionAvailability({ Status: "Active", AvailableStatus: "Available" }),
    ).toEqual({
      state: "ok",
      availableStatus: "Available",
    });
  });

  it("does not guess when AvailableStatus is missing or non-string", () => {
    expect(analyzeFunctionAvailability({ Status: "Active" })).toEqual({
      state: "ok",
      availableStatus: null,
    });
    expect(analyzeFunctionAvailability({ Status: "Active", AvailableStatus: 123 })).toEqual({
      state: "ok",
      availableStatus: null,
    });
    expect(analyzeFunctionAvailability(null)).toEqual({ state: "ok", availableStatus: null });
  });

  it("maps unknown AvailableStatus values to the generic reason", () => {
    const result = analyzeFunctionAvailability({
      Status: "Active",
      AvailableStatus: "SomeOtherReason",
    });
    expect(result.state).toBe("unavailable");
    if (result.state === "unavailable") {
      expect(result.reasonKey).toBe("functions.availability.other");
    }
  });

  it("does not treat Status=Active as an AvailableStatus value", () => {
    const result = analyzeFunctionAvailability({ AvailableStatus: "Active" });
    expect(result.state).toBe("unavailable");
    if (result.state === "unavailable") {
      expect(result.reasonKey).toBe("functions.availability.other");
    }
  });

  it("is case-insensitive on both status fields", () => {
    expect(analyzeFunctionAvailability({ AvailableStatus: "AVAILABLE" }).state).toBe("ok");
    const result = analyzeFunctionAvailability({ AvailableStatus: "insufficientbalance" });
    expect(result.state).toBe("unavailable");
    if (result.state === "unavailable") {
      expect(result.reasonKey).toBe("functions.availability.insufficientBalance");
    }
  });
});

describe("SDK contract regressions", () => {
  let tools: ReturnType<typeof createMockServer>["tools"];

  beforeEach(() => {
    vi.clearAllMocks();
    functionUpdatingRuntime.sleep = async () => undefined;
    delete process.env.TCB_TCR_USERNAME;
    delete process.env.TCB_TCR_PASSWORD;
    mockIsCloudMode.mockReturnValue(false);
    mockGetEnvId.mockResolvedValue("env-test");
    mockProbeCamCapabilityForLogin.mockResolvedValue("capable");
    mockCreateFunction.mockResolvedValue({ RequestId: "req-create-function" });
    mockUpdateFunctionCode.mockResolvedValue({ RequestId: "req-update-code" });
    mockGetFunctionDetail.mockResolvedValue({
      Status: "Active",
      Timeout: 20,
      Environment: { Variables: [] },
      VpcConfig: {},
    });
    mockCheckDeployConfig.mockReturnValue({ ready: true, checks: [] });
    mockGetCloudBaseManager.mockResolvedValue({
      functions: {
        createFunction: mockCreateFunction,
        updateFunctionCode: mockUpdateFunctionCode,
        getFunctionDetail: mockGetFunctionDetail,
      },
      functionDeployer: {
        prepareMinimalConfig: (config: unknown) => ({ config, missing: [], appliedDefaults: [] }),
        checkConfig: mockCheckDeployConfig,
        deployFunction: mockDeployFunction,
      },
    });
    ({ tools } = createMockServer());
  });

  it("accepts 7-field crons and rejects 5-field and 8-field expressions", () => {
    expect(validateTimerCron("0 */5 * * * * *")).toBe("0 */5 * * * * *");
    expect(validateTimerCron("  0 */5 * * * * *  ")).toBe("0 */5 * * * * *");
    expect(() => validateTimerCron("*/5 * * * *")).toThrow(/5 段/);
    expect(() => validateTimerCron("0 0 0 0 0 0 0 0")).toThrow(/8/);
    expect(() => validateTimerCron("0 0 0 0 0 0")).toThrow(/6/);
  });

  it("parses single-sided CLS timestamps as UTC+8 so the window stays within 24h", () => {
    const later = Date.UTC(2026, 9, 5);
    expect(resolveFunctionLogWindow("2026-10-01 00:00:00", undefined, later)).toEqual({
      StartTime: "2026-10-01 00:00:00",
      EndTime: "2026-10-02 00:00:00",
    });
    expect(resolveFunctionLogWindow(undefined, "2026-10-02 00:00:00", later)).toEqual({
      StartTime: "2026-10-01 00:00:00",
      EndTime: "2026-10-02 00:00:00",
    });
    expect(resolveFunctionLogWindow("2026-10-01 00:00:00", "2026-10-01 01:00:00")).toEqual({
      StartTime: "2026-10-01 00:00:00",
      EndTime: "2026-10-01 01:00:00",
    });
  });

  it("passes zipFile to the SDK as base64Code on create and update", async () => {
    await tools.manageFunctions.handler({
      action: "createFunction",
      zipFile: "UEsDBAoAAAAA",
      func: { name: "zipDemo", runtime: "Nodejs18.15" },
    });
    expect(mockCreateFunction).toHaveBeenCalledWith(expect.objectContaining({
      base64Code: "UEsDBAoAAAAA",
    }));
    expect(mockCreateFunction.mock.calls[0][0].zipFile).toBeUndefined();

    await tools.manageFunctions.handler({
      action: "updateFunctionCode",
      functionName: "zipDemo",
      zipFile: "UEsDBAoAAAAA",
    });
    expect(mockUpdateFunctionCode).toHaveBeenCalledWith(expect.objectContaining({
      base64Code: "UEsDBAoAAAAA",
    }));
    expect(mockUpdateFunctionCode.mock.calls.at(-1)?.[0].zipFile).toBeUndefined();
  });

  it("honors func.installDependency=false on zipFile create and ordinary code update", async () => {
    await tools.manageFunctions.handler({
      action: "createFunction",
      zipFile: "UEsDBAoAAAAA",
      func: { name: "zipDemo", installDependency: false },
    });
    expect(mockCreateFunction.mock.calls[0][0].func.installDependency).toBe(false);

    await tools.manageFunctions.handler({
      action: "updateFunctionCode",
      functionName: "zipDemo",
      zipFile: "UEsDBAoAAAAA",
      func: { name: "zipDemo", installDependency: false },
    });
    expect(mockUpdateFunctionCode.mock.calls.at(-1)?.[0].func.installDependency).toBe(false);
  });

  it("fills TCR credentials when imageType is omitted and no registryId is set", async () => {
    process.env.TCB_TCR_USERNAME = "100012345678";
    process.env.TCB_TCR_PASSWORD = "env-only-secret";
    await tools.manageFunctions.handler({
      action: "createFunction",
      func: {
        name: "http-inferred-personal",
        type: "HTTP",
        buildStrategy: "cloud",
        imageConfig: {
          build: { cwd: "/workspace/functions/http-inferred-personal" },
        },
      },
    });
    const config = mockCheckDeployConfig.mock.calls.at(-1)?.[0] as {
      imageConfig: { build: { registryCredential?: { username: string; password: string } } };
    };
    expect(config.imageConfig.build.registryCredential).toEqual({
      username: "100012345678",
      password: "env-only-secret",
    });
  });

  it("does not default wait in the schema or warn when the caller omits it", () => {
    const parsed = z.object(tools.manageFunctions.meta.inputSchema).safeParse({
      action: "updateFunctionConfig",
      functionName: "fn",
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.wait).toBeUndefined();
    }
    expect(functionUpdateMisuseWarnings({})).toEqual([]);
    expect(functionUpdateMisuseWarnings({ wait: true }).join("\n")).toContain("wait");
  });

  describe("function_v2 network configuration", () => {
    function mockFunctionV2Manager() {
      mockGetCloudBaseManager.mockResolvedValue({
        env: {
          getEnvInfo: async () => ({ Functions: [{ Backend: "cbf" }] }),
        },
        functions: {
          createFunction: mockCreateFunction,
          updateFunctionCode: mockUpdateFunctionCode,
          updateFunctionConfig: mockUpdateFunctionConfig,
          getFunctionDetail: mockGetFunctionDetail,
          publishVersion: mockPublishVersion,
          listVersionByFunction: mockListVersionByFunction,
          updateFunctionAliasConfig: mockUpdateFunctionAliasConfig,
          getFunctionAlias: mockGetFunctionAlias,
        },
        functionDeployer: {
          prepareMinimalConfig: (config: unknown) => ({
            config,
            missing: [],
            appliedDefaults: [],
          }),
          checkConfig: mockCheckDeployConfig,
          deployFunction: mockDeployFunction,
        },
        access: { createAccess: mockCreateAccess },
        log: {
          searchClsLog: mockSearchClsLog,
          checkLogServiceEnabled: mockCheckLogServiceEnabled,
        },
      });
    }

    it("creates a function_v2 function with a full VPC triple and public net status", async () => {
      mockFunctionV2Manager();
      const result = await tools.manageFunctions.handler({
        action: "createFunction",
        functionRootPath: "/tmp/cloudfunctions",
        func: {
          name: "netDemo",
          runtime: "Nodejs24.11",
          vpc: {
            vpcId: "vpc-1",
            subnetId: "subnet-1",
            securityGroupId: "sg-1",
          },
          publicNetConfig: { publicNetStatus: "ENABLE" },
        },
      });
      const payload = JSON.parse(result.content[0].text);
      expect(payload.success).toBe(true);
      expect(mockCreateFunction).toHaveBeenCalledWith(
        expect.objectContaining({
          func: expect.objectContaining({
            vpc: {
              vpcId: "vpc-1",
              subnetId: "subnet-1",
              securityGroupId: "sg-1",
            },
            publicNetConfig: { publicNetStatus: "ENABLE" },
          }),
        }),
      );
      expect(payload.warnings?.join("\n")).toContain("HAVIP");
    });

    it("rejects function_v2 create without a security group and does not call the SDK", async () => {
      mockFunctionV2Manager();
      const result = await tools.manageFunctions.handler({
        action: "createFunction",
        functionRootPath: "/tmp/cloudfunctions",
        func: {
          name: "netDemo",
          runtime: "Nodejs24.11",
          vpc: { vpcId: "vpc-1", subnetId: "subnet-1" },
        },
      });
      const payload = JSON.parse(result.content[0].text);
      expect(payload.success).toBe(false);
      expect(payload.errorCode).toBe("FUNCTION_NETWORK_INVALID");
      expect(payload.data.errors[0].code).toBe("FUNCTION_VPC_SECURITY_GROUP_REQUIRED");
      expect(mockCreateFunction).not.toHaveBeenCalled();
    });

    it("warns and strips EIP on function_v2 create", async () => {
      mockFunctionV2Manager();
      const result = await tools.manageFunctions.handler({
        action: "createFunction",
        functionRootPath: "/tmp/cloudfunctions",
        func: {
          name: "netDemo",
          runtime: "Nodejs24.11",
          vpc: {
            vpcId: "vpc-1",
            subnetId: "subnet-1",
            securityGroupId: "sg-1",
          },
          publicNetConfig: {
            publicNetStatus: "ENABLE",
            eipConfig: { eipStatus: "ENABLE" },
          },
        },
      });
      const payload = JSON.parse(result.content[0].text);
      expect(payload.success).toBe(true);
      expect(payload.warnings?.join("\n")).toContain("固定公网 IP");
      const createdFunc = mockCreateFunction.mock.calls[0][0].func;
      expect(createdFunc.publicNetConfig).toEqual({ publicNetStatus: "ENABLE" });
      expect(createdFunc.publicNetConfig.eipConfig).toBeUndefined();
    });

    it("rejects SCF securityGroupId", async () => {
      const result = await tools.manageFunctions.handler({
        action: "createFunction",
        functionRootPath: "/tmp/cloudfunctions",
        func: {
          name: "scfNet",
          runtime: "Nodejs20.19",
          vpc: {
            vpcId: "vpc-1",
            subnetId: "subnet-1",
            securityGroupId: "sg-1",
          },
        },
      });
      const payload = JSON.parse(result.content[0].text);
      expect(payload.success).toBe(false);
      expect(payload.errorCode).toBe("FUNCTION_NETWORK_INVALID");
      expect(payload.data.errors[0].code).toBe(
        "FUNCTION_VPC_SECURITY_GROUP_UNSUPPORTED",
      );
      expect(mockCreateFunction).not.toHaveBeenCalled();
    });

    it("maps HAVIP quota errors on create", async () => {
      mockFunctionV2Manager();
      mockCreateFunction.mockRejectedValue({
        code: "ResourceInsufficient.HAVIPQuota",
        message: "quota",
      });
      const result = await tools.manageFunctions.handler({
        action: "createFunction",
        functionRootPath: "/tmp/cloudfunctions",
        func: {
          name: "netDemo",
          runtime: "Nodejs24.11",
          vpc: {
            vpcId: "vpc-1",
            subnetId: "subnet-1",
            securityGroupId: "sg-1",
          },
        },
      });
      const payload = JSON.parse(result.content[0].text);
      expect(payload.success).toBe(false);
      expect(payload.errorCode).toBe("HAVIP_QUOTA_EXCEEDED");
    });

    it("returns a stable networkConfig summary from getFunctionDetail", async () => {
      mockFunctionV2Manager();
      mockGetFunctionDetail.mockResolvedValue({
        Status: "Active",
        MemorySize: 1024,
        Timeout: 20,
        Environment: { Variables: [] },
        VpcConfig: {
          VpcId: "vpc-1",
          SubnetId: "subnet-1",
          SecurityGroupId: "sg-1",
          vpc: { VpcName: "e2e-vpc" },
          subnet: { SubnetName: "e2e-subnet", CidrBlock: "10.0.0.0/16" },
        },
        PublicNetConfig: { PublicNetStatus: "ENABLE" },
      });
      const result = await tools.queryFunctions.handler({
        action: "getFunctionDetail",
        functionName: "netDemo",
      });
      const payload = JSON.parse(result.content[0].text);
      expect(payload.success).toBe(true);
      expect(payload.data.networkConfig).toMatchObject({
        backend: "function_v2",
        vpcId: "vpc-1",
        subnetId: "subnet-1",
        securityGroupId: "sg-1",
        publicNetStatus: "ENABLE",
        vpcName: "e2e-vpc",
      });
      expect(payload.data.functionDetail).toBeDefined();
      expect(payload.data.raw).toBeDefined();
    });
  });
});
