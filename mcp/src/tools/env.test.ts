import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ENV_METRIC_NAME_VALUES,
  ENV_METRIC_PERIOD_VALUES,
  GATEWAY_ENV_QPS_DEFAULT_RESOURCE_ID,
  extractAccountCircleDate,
  formatEnvMetricTime,
  isUsableNoSqlDatabaseEntry,
  registerEnvTools,
  resolveCreateEnvResources,
  resolveEnvMetricName,
  resolveEnvMetricPeriod,
  resolveEnvMetricResourceId,
  resolveEnvMetricTimeRange,
  resolveEnvUsageDateRange,
  summarizeEnvMetricCurve,
} from "./env.js";
import { t, type MessageKey } from "../i18n/index.js";
import { resolveSiteAndRegion } from "../utils/site-map.js";
import type { ExtendedMcpServer } from "../server.js";

const {
  mockBuildAuthConfigSummary,
  mockBuildDeviceAuthChallengePayload,
  mockBuildVerificationUriComplete,
  mockGetAuthConfigValidationError,
  mockSupervisorLoginByWebAuth,
  mockEnsureLogin,
  mockPeekLoginState,
  mockGetAuthProgressState,
  mockLogout,
  mockIsEnvCredentialRemovableByLogout,
  mockEnvManagerSetEnvId,
  mockGetCachedEnvId,
  mockListAvailableEnvCandidates,
  mockResolveEnvCandidateByEnvId,
  mockGetCloudBaseManager,
  mockResetCloudBaseManagerCache,
  mockProbeApiKeyCamCapability,
  mockResolveAuthOptions,
  mockGetCredentialBinding,
  mockGetCredentialSource,
  authStoreData,
} = vi.hoisted(() => ({
  mockBuildAuthConfigSummary: vi.fn((options: any) => ({
    auth_mode: options.authMode,
    client_id: options.clientId ?? null,
    oauth_endpoint: options.oauthEndpoint ?? null,
    oauth_custom: options.oauthCustom ?? false,
    uses_toolbox_defaults: options.usesToolboxDefaults ?? false,
  })),
  mockBuildVerificationUriComplete: vi.fn((info: any) => {
    if (info?.verification_uri_complete) {
      return info.verification_uri_complete;
    }
    if (!info?.verification_uri || !info?.user_code) {
      return undefined;
    }
    return `${info.verification_uri}${info.verification_uri.includes("?") ? "&" : "?"}user_code=${encodeURIComponent(info.user_code)}`;
  }),
  mockBuildDeviceAuthChallengePayload: vi.fn((info: any) =>
    info
      ? {
          user_code: info.user_code,
          verification_uri: info.verification_uri,
          verification_uri_complete:
            info.verification_uri_complete ??
            `${info.verification_uri}${info.verification_uri?.includes("?") ? "&" : "?"}user_code=${encodeURIComponent(info.user_code)}`,
          expires_in: info.expires_in,
        }
      : undefined,
  ),
  mockGetAuthConfigValidationError: vi.fn((options: any) => {
    if (
      options.authMode === "web" &&
      (options.clientId !== undefined ||
        options.oauthEndpoint !== undefined ||
        options.oauthCustom)
    ) {
      return "自定义 device 登录参数仅支持 authMode=device。";
    }
    if (options.oauthCustom && !options.oauthEndpoint) {
      return "oauthCustom=true 时必须同时提供 oauthEndpoint。";
    }
    return null;
  }),
  mockSupervisorLoginByWebAuth: vi.fn(),
  mockEnsureLogin: vi.fn(),
  mockPeekLoginState: vi.fn(),
  mockGetAuthProgressState: vi.fn(),
  mockLogout: vi.fn(async () => ({ removed: ["global"] })),
  mockIsEnvCredentialRemovableByLogout: vi.fn(() => false),
  mockEnvManagerSetEnvId: vi.fn(),
  mockGetCachedEnvId: vi.fn(),
  mockListAvailableEnvCandidates: vi.fn(),
  mockResolveEnvCandidateByEnvId: vi.fn(),
  mockGetCloudBaseManager: vi.fn(),
  mockResetCloudBaseManagerCache: vi.fn(),
  mockProbeApiKeyCamCapability: vi.fn().mockResolvedValue("capable"),
  mockGetCredentialBinding: vi.fn((): any => ({ scope: "account" })),
  mockGetCredentialSource: vi.fn((): string | null => null),
  mockResolveAuthOptions: vi.fn((options: any = {}) => ({
    authMode: options.authMode ?? options.serverAuthOptions?.authMode ?? "device",
    clientId: options.clientId ?? options.serverAuthOptions?.clientId,
    oauthEndpoint:
      options.oauthEndpoint ?? options.serverAuthOptions?.oauthEndpoint,
    oauthCustom:
      options.oauthCustom ??
      options.serverAuthOptions?.oauthCustom ??
      ((options.oauthEndpoint ?? options.serverAuthOptions?.oauthEndpoint)
        ? true
        : false),
    usesToolboxDefaults:
      !options.authMode &&
      !options.clientId &&
      !options.oauthEndpoint &&
      !(options.oauthCustom ?? false) &&
      !options.serverAuthOptions?.authMode &&
      !options.serverAuthOptions?.clientId &&
      !options.serverAuthOptions?.oauthEndpoint &&
      !(options.serverAuthOptions?.oauthCustom ?? false),
  })),
  authStoreData: {} as Record<string, any>,
}));

vi.mock("@cloudbase/toolbox", () => {
  // `auth.ts` 用 toolbox 的 `cloudbaseConfigDir` 定位共用凭据文件，缺这个导出会让
  // 本文件（以及任何 spread 真实 `auth.js` 的 mock）在加载阶段直接失败。
  const { tmpdir } = require("node:os") as typeof import("node:os");
  const { join } = require("node:path") as typeof import("node:path");
  return {
    AuthSupervisor: {
      getInstance: vi.fn(() => ({
        loginByWebAuth: mockSupervisorLoginByWebAuth,
      })),
    },
    authStore: {
      get: vi.fn(async (key: string) => authStoreData[key]),
      set: vi.fn(async (key: string, value: any) => {
        authStoreData[key] = value;
      }),
      delete: vi.fn(async (key: string) => {
        delete authStoreData[key];
      }),
    },
    // 只被 `join()` 用来拼路径，后续 walk 都有 try/catch ⇒ 目录不存在也无妨
    cloudbaseConfigDir: join(tmpdir(), `cb-env-test-config-${process.pid}`),
  };
});

vi.mock("../auth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth.js")>();
  return {
    ...actual,
    buildAuthConfigSummary: mockBuildAuthConfigSummary,
    buildDeviceAuthChallengePayload: mockBuildDeviceAuthChallengePayload,
    buildVerificationUriComplete: mockBuildVerificationUriComplete,
    ensureLogin: mockEnsureLogin,
    getAuthConfigValidationError: mockGetAuthConfigValidationError,
    getCloudBaseApiKeyFromEnv: () =>
      process.env.CLOUDBASE_API_KEY || process.env.CLOUDBASE_APIKEY || undefined,
    getCredentialBinding: mockGetCredentialBinding,
    getCredentialSource: mockGetCredentialSource,
    peekLoginState: mockPeekLoginState,
    getAuthProgressState: mockGetAuthProgressState,
    logout: mockLogout,
    isEnvCredentialRemovableByLogout: mockIsEnvCredentialRemovableByLogout,
    rejectAuthProgressState: vi.fn(),
    resolveAuthOptions: mockResolveAuthOptions,
    resolveAuthProgressState: vi.fn(),
    setPendingAuthProgressState: vi.fn(),
  };
});

vi.mock("../cloudbase-manager.js", () => ({
  envManager: {
    setEnvId: mockEnvManagerSetEnvId,
  },
  getCachedEnvId: mockGetCachedEnvId,
  getCloudBaseManager: mockGetCloudBaseManager,
  listAvailableEnvCandidates: mockListAvailableEnvCandidates,
  resolveEnvCandidateByEnvId: mockResolveEnvCandidateByEnvId,
  logCloudBaseResult: vi.fn(),
  probeApiKeyCamCapability: mockProbeApiKeyCamCapability,
  resetCloudBaseManagerCache: mockResetCloudBaseManagerCache,
}));

vi.mock("./rag.js", () => ({
  getClaudePrompt: vi.fn().mockResolvedValue(""),
}));

function createMockServer(
  ide = "TestIDE",
  authOptions?: any,
  cloudBaseOptions?: Record<string, unknown>,
) {
  const tools: Record<
    string,
    {
      meta: any;
      handler: (args: any) => Promise<any>;
    }
  > = {};

  const server: ExtendedMcpServer = {
    cloudBaseOptions: cloudBaseOptions ?? {
      envId: "env-test",
      region: "ap-guangzhou",
    },
    authOptions,
    ide,
    server: {
      sendLoggingMessage: vi.fn(),
      notification: vi.fn().mockResolvedValue(undefined),
    },
    registerTool: vi.fn(
      (name: string, meta: any, handler: (args: any) => Promise<any>) => {
        tools[name] = { meta, handler };
      },
    ),
  } as unknown as ExtendedMcpServer;

  registerEnvTools(server);

  return {
    server,
    tools,
  };
}

describe("env tools - auth", () => {
  let tools: ReturnType<typeof createMockServer>["tools"];
  const originalCloudbaseEnvId = process.env.CLOUDBASE_ENV_ID;
  const originalTcbRegion = process.env.TCB_REGION;
  const originalTcbSite = process.env.TCB_SITE;
  const originalApiKey = process.env.CLOUDBASE_API_KEY;

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.CLOUDBASE_ENV_ID;
    mockGetCredentialBinding.mockReturnValue({ scope: "account" });
    mockGetCredentialSource.mockReturnValue(null);
    mockGetCachedEnvId.mockReturnValue(null);
    mockListAvailableEnvCandidates.mockResolvedValue([]);
    mockResolveEnvCandidateByEnvId.mockResolvedValue(undefined);
    mockGetAuthProgressState.mockResolvedValue({
      status: "IDLE",
      updatedAt: Date.now(),
    });
    mockPeekLoginState.mockResolvedValue(null);
    mockEnsureLogin.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
      envId: "env-test",
    });
    mockGetCloudBaseManager.mockResolvedValue({
      commonService: vi.fn(() => ({
        call: vi.fn(),
      })),
      env: {
        listEnvs: vi.fn(),
      },
    });
    ({ tools } = createMockServer());
  });

  afterEach(() => {
    if (originalCloudbaseEnvId === undefined) {
      delete process.env.CLOUDBASE_ENV_ID;
    } else {
      process.env.CLOUDBASE_ENV_ID = originalCloudbaseEnvId;
    }
    if (originalTcbRegion === undefined) {
      delete process.env.TCB_REGION;
    } else {
      process.env.TCB_REGION = originalTcbRegion;
    }
    if (originalTcbSite === undefined) {
      delete process.env.TCB_SITE;
    } else {
      process.env.TCB_SITE = originalTcbSite;
    }
    if (originalApiKey === undefined) {
      delete process.env.CLOUDBASE_API_KEY;
    } else {
      process.env.CLOUDBASE_API_KEY = originalApiKey;
    }
  });

  it("should expose auth tool and remove standalone logout tool", () => {
    expect(typeof tools.auth?.handler).toBe("function");
    expect(tools.logout).toBeUndefined();
  });

  it("auth(action=status) should return structured status payload", async () => {
    const result = await tools.auth.handler({ action: "status" });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toHaveProperty("ok", true);
    expect(payload).toHaveProperty("code", "STATUS");
    expect(payload).toHaveProperty("auth_status", "REQUIRED");
    expect(payload).toHaveProperty("env_status");
    expect(payload).toHaveProperty("current_env_id");
    expect(payload.auth_config).toMatchObject({
      auth_mode: "device",
      client_id: null,
      oauth_endpoint: null,
      oauth_custom: false,
      uses_toolbox_defaults: true,
    });
    expect(payload.next_step).toMatchObject({
      tool: "auth",
      action: "start_auth",
    });
    expect(payload.credential_scope).toBe("account");
    expect(payload.current_region).toBeTruthy();
  });

  it("auth(action=get_temp_credentials) should require explicit confirmation", async () => {
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
      token: "token",
      refreshToken: "refresh-token",
      accessTokenExpired: Date.now() + 60_000,
      envId: "env-login",
    });

    const result = await tools.auth.handler({ action: "get_temp_credentials" });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toMatchObject({
      ok: false,
      code: "INVALID_ARGS",
    });
    expect(payload.message).toContain("confirm");
  });

  it("auth(action=get_temp_credentials) should reject permanent credentials", async () => {
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
      envId: "env-login",
    });

    const result = await tools.auth.handler({
      action: "get_temp_credentials",
      confirm: "yes",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toMatchObject({
      ok: false,
      code: "UNSUPPORTED_CREDENTIAL_TYPE",
    });
  });

  it("auth(action=get_temp_credentials) should return masked credentials by default", async () => {
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid-123456",
      secretKey: "skey-abcdef",
      token: "token-xyz",
      refreshToken: "refresh-token",
      accessTokenExpired: Date.now() + 60_000,
      envId: "env-login",
    });

    const result = await tools.auth.handler({
      action: "get_temp_credentials",
      confirm: "yes",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toMatchObject({
      ok: true,
      code: "TEMP_CREDENTIALS_READY",
      env_id: "env-login",
      credentials: {
        secretId: "si******56",
        secretKey: "sk******ef",
        token: "to******yz",
        masked: true,
      },
    });
  });

  it("auth(action=status) should surface pending auth challenge", async () => {
    mockGetAuthProgressState.mockResolvedValue({
      status: "PENDING",
      updatedAt: Date.now(),
      authChallenge: {
        user_code: "WDJB-MJHT",
        verification_uri: "https://example.com/device",
        device_code: "device-code",
        expires_in: 600,
      },
    });

    const result = await tools.auth.handler({ action: "status" });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toHaveProperty("auth_status", "PENDING");
    expect(payload.auth_challenge).toMatchObject({
      user_code: "WDJB-MJHT",
      verification_uri: "https://example.com/device",
      verification_uri_complete: "https://example.com/device?user_code=WDJB-MJHT",
      expires_in: 600,
    });
    expect(payload.next_step).toMatchObject({
      tool: "auth",
      action: "status",
    });
  });

  it("auth(action=status) should surface device-flow failure instead of masking it as REQUIRED", async () => {
    const lastError = "Request failed with status 500 (mock device-flow polling error)";
    mockGetAuthProgressState.mockResolvedValue({
      status: "ERROR",
      lastError,
      updatedAt: Date.now(),
    });

    const result = await tools.auth.handler({ action: "status" });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toHaveProperty("auth_status", "ERROR");
    expect(payload).toHaveProperty("auth_error", lastError);
    expect(payload).toHaveProperty("ok", true);
    expect(payload.next_step).toMatchObject({
      tool: "auth",
      action: "start_auth",
    });
  });

  it("auth(action=status) should surface expired device code as EXPIRED", async () => {
    mockGetAuthProgressState.mockResolvedValue({
      status: "EXPIRED",
      lastError: "设备码已过期，请重新发起授权",
      updatedAt: Date.now(),
    });

    const result = await tools.auth.handler({ action: "status" });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toHaveProperty("auth_status", "EXPIRED");
    expect(payload).toHaveProperty(
      "auth_error",
      "设备码已过期，请重新发起授权",
    );
    expect(payload).not.toHaveProperty("auth_challenge");
  });

  it("auth(action=status) should report NOT_NEEDED when login already has envId", async () => {
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
      envId: "env-login",
    });

    const result = await tools.auth.handler({ action: "status" });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toMatchObject({
      auth_status: "READY",
      env_status: "READY",
      current_env_id: "env-login",
      env_setup_status: "NOT_NEEDED",
      env_setup_actions: [],
    });
  });

  it("auth(action=status) should auto-bind a single available env", async () => {
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
    });
    mockListAvailableEnvCandidates.mockResolvedValue([
      {
        envId: "env-single",
        alias: "single",
      },
    ]);

    const result = await tools.auth.handler({ action: "status" });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toMatchObject({
      auth_status: "READY",
      env_status: "READY",
      current_env_id: "env-single",
      env_setup_status: "AUTO_BOUND",
    });
    expect(payload.env_setup_actions).toContain("list_envs");
    expect(payload.next_step).toMatchObject({
      tool: "auth",
      action: "status",
    });
    expect(mockEnvManagerSetEnvId).toHaveBeenCalledWith("env-single");
  });

  it("auth(action=status) should return selection_required when multiple envs exist", async () => {
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
    });
    mockListAvailableEnvCandidates.mockResolvedValue([
      {
        envId: "env-a",
        alias: "a",
      },
      {
        envId: "env-b",
        alias: "b",
      },
    ]);

    const result = await tools.auth.handler({ action: "status" });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toMatchObject({
      auth_status: "READY",
      env_status: "MULTIPLE",
      current_env_id: null,
      env_setup_status: "SELECTION_REQUIRED",
    });
    expect(payload.env_candidates).toEqual([
      expect.objectContaining({ envId: "env-a" }),
      expect.objectContaining({ envId: "env-b" }),
    ]);
    expect(payload.next_step).toMatchObject({
      tool: "auth",
      action: "set_env",
    });
    expect(payload.message).toContain('auth(action="set_env"');
  });

  it("auth(action=status) should stop at console guidance when the account has no env", async () => {
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
    });
    mockListAvailableEnvCandidates.mockResolvedValue([]);
    mockResolveEnvCandidateByEnvId.mockResolvedValue(undefined);

    const result = await tools.auth.handler({ action: "status" });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toMatchObject({
      auth_status: "READY",
      env_status: "NONE",
      current_env_id: null,
      env_setup_status: "ACTION_REQUIRED",
      env_setup_reason: "no_env",
      env_setup_help_url:
        "https://buy.cloud.tencent.com/CloudBase?buyType=tcb&region=ap-shanghai&sqlType=pg",
    });
    // 建环境是用户决策：status 只读，不创建、不绑定、不发起任何管理面调用
    expect(payload.env_setup_actions).toEqual(["list_envs"]);
    expect(payload.env_setup_failure).toBeUndefined();
    expect(payload.message).toContain("已开通");
    expect(payload.message).toContain(
      "https://buy.cloud.tencent.com/CloudBase?buyType=tcb&region=ap-shanghai&sqlType=pg",
    );
    expect(payload.next_step).toMatchObject({ tool: "auth", action: "status" });
    expect(mockEnvManagerSetEnvId).not.toHaveBeenCalled();
    expect(mockGetCloudBaseManager).not.toHaveBeenCalled();
  });

  it("auth(action=status, site=intl) should point at the intl purchase page", async () => {
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
    });
    mockListAvailableEnvCandidates.mockResolvedValue([]);
    mockResolveEnvCandidateByEnvId.mockResolvedValue(undefined);

    const result = await tools.auth.handler({ action: "status", site: "intl" });
    const payload = JSON.parse(result.content[0].text);

    // 国际站不能给 buy.cloud.tencent.com 的链接；region / sqlType 未验证，不带
    expect(payload.env_setup_help_url).toBe(
      "https://buy.tencentcloud.com/CloudBase?buyType=tcb",
    );
    expect(payload.message).toContain("https://buy.tencentcloud.com/CloudBase");
  });

  it("auth(action=status) should ignore a serialized undefined envId from the credential", async () => {
    // 无环境账号的 web 授权回调会带回 envId="undefined" 字符串，不能当成真实环境
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
      envId: "undefined",
    });
    mockListAvailableEnvCandidates.mockResolvedValue([]);
    mockResolveEnvCandidateByEnvId.mockResolvedValue(undefined);

    const result = await tools.auth.handler({ action: "status" });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toMatchObject({
      auth_status: "READY",
      env_status: "NONE",
      current_env_id: null,
      env_setup_status: "ACTION_REQUIRED",
      env_setup_reason: "no_env",
    });
  });

  it("auth(action=start_auth, authMode=device) should return AUTH_PENDING immediately", async () => {
    mockSupervisorLoginByWebAuth.mockImplementation(
      async ({ onDeviceCode }: { onDeviceCode: (info: any) => void }) => {
        onDeviceCode({
          user_code: "WDJB-MJHT",
          verification_uri: "https://example.com/device",
          device_code: "device-code",
          expires_in: 600,
        });
        return new Promise(() => {});
      },
    );

    const result = await tools.auth.handler({
      action: "start_auth",
      authMode: "device",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toHaveProperty("code", "AUTH_PENDING");
    expect(payload.auth_challenge).toMatchObject({
      user_code: "WDJB-MJHT",
      verification_uri: "https://example.com/device",
      verification_uri_complete: "https://example.com/device?user_code=WDJB-MJHT",
      expires_in: 600,
    });
    expect(payload.next_step).toMatchObject({
      tool: "auth",
      action: "status",
    });
  });

  it("auth(action=start_auth) should pass custom device auth options to toolbox", async () => {
    mockSupervisorLoginByWebAuth.mockImplementation(
      async ({ onDeviceCode }: { onDeviceCode: (info: any) => void }) => {
        onDeviceCode({
          user_code: "WDJB-MJHT",
          verification_uri: "https://example.com/device",
          device_code: "device-code",
          expires_in: 600,
        });
        return new Promise(() => {});
      },
    );

    await tools.auth.handler({
      action: "start_auth",
      oauthEndpoint: "https://custom.example.com/oauth",
      clientId: "custom-client",
      oauthCustom: true,
    });

    expect(mockSupervisorLoginByWebAuth).toHaveBeenCalledWith(
      expect.objectContaining({
        flow: "device",
        client_id: "custom-client",
        custom: true,
        getOAuthEndpoint: expect.any(Function),
      }),
    );
    const callArgs = mockSupervisorLoginByWebAuth.mock.calls[0][0];
    expect(callArgs.getOAuthEndpoint("ignored")).toBe(
      "https://custom.example.com/oauth",
    );
    expect(callArgs.custom).toBe(true);
  });

  it("auth(action=start_auth) should surface complete hash-route verification URL", async () => {
    mockSupervisorLoginByWebAuth.mockImplementation(
      async ({ onDeviceCode }: { onDeviceCode: (info: any) => void }) => {
        onDeviceCode({
          user_code: "48NK-MSUK",
          verification_uri:
            "https://tcb.cloud.tencent.com/dev#/cli-auth?from=cli&flow=device",
          verification_uri_complete:
            "https://tcb.cloud.tencent.com/dev#/cli-auth?from=cli&flow=device&user_code=48NK-MSUK",
          device_code: "device-code",
          expires_in: 600,
        });
        return new Promise(() => {});
      },
    );

    const result = await tools.auth.handler({
      action: "start_auth",
      authMode: "device",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.auth_challenge).toMatchObject({
      verification_uri:
        "https://tcb.cloud.tencent.com/dev#/cli-auth?from=cli&flow=device",
      verification_uri_complete:
        "https://tcb.cloud.tencent.com/dev#/cli-auth?from=cli&flow=device&user_code=48NK-MSUK",
    });
  });

  it("auth(action=start_auth, envId=...) should make toolbox rewrite the auth URL with that env", async () => {
    mockSupervisorLoginByWebAuth.mockImplementation(
      async ({ onDeviceCode }: { onDeviceCode: (info: any) => void }) => {
        onDeviceCode({
          user_code: "WDJB-MJHT",
          verification_uri: "https://example.com/device",
          device_code: "device-code",
          expires_in: 600,
        });
        return new Promise(() => {});
      },
    );

    await tools.auth.handler({
      action: "start_auth",
      authMode: "device",
      envId: "ethan01-d6gve6s8d57a1e48",
    });

    const callArgs = mockSupervisorLoginByWebAuth.mock.calls.at(-1)![0];
    expect(
      callArgs.getAuthUrl(
        "https://tcb.cloud.tencent.com/dev#/cli-auth?user_code=WDJB-MJHT&from=cli&flow=device",
      ),
    ).toBe(
      "https://tcb.cloud.tencent.com/dev?envId=ethan01-d6gve6s8d57a1e48#/cli-auth?user_code=WDJB-MJHT&from=cli&flow=device&allowNoEnv=true",
    );
  });

  it("auth(action=start_auth) should reject oauthCustom without endpoint", async () => {
    const result = await tools.auth.handler({
      action: "start_auth",
      oauthCustom: true,
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toHaveProperty("code", "INVALID_ARGS");
    expect(payload.message).toContain("oauthCustom=true");
  });

  it("auth(action=start_auth) should allow standard-format endpoint with explicit oauthCustom=false", async () => {
    mockPeekLoginState.mockResolvedValue(null);
    mockSupervisorLoginByWebAuth.mockImplementation(
      async ({ onDeviceCode }: { onDeviceCode: (info: any) => void }) => {
        onDeviceCode({
          user_code: "WDJB-MJHT",
          verification_uri: "https://example.com/device",
          device_code: "device-code",
          expires_in: 600,
        });
        return new Promise(() => {});
      },
    );

    const result = await tools.auth.handler({
      action: "start_auth",
      oauthEndpoint: "https://tcb-api.tencentcloud.com/qcloud-tcb/v1/oauth",
      oauthCustom: false,
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toHaveProperty("code", "AUTH_PENDING");
    const callArgs = mockSupervisorLoginByWebAuth.mock.calls.at(-1)![0];
    expect(callArgs.getOAuthEndpoint("ignored")).toBe(
      "https://tcb-api.tencentcloud.com/qcloud-tcb/v1/oauth",
    );
    expect(callArgs.custom).toBeUndefined();
  });

  it("auth(action=start_auth) should rewrite device endpoint and auth URL for intl site", async () => {
    mockPeekLoginState.mockResolvedValue(null);
    mockSupervisorLoginByWebAuth.mockImplementation(
      async ({ onDeviceCode }: { onDeviceCode: (info: any) => void }) => {
        onDeviceCode({
          user_code: "WDJB-MJHT",
          verification_uri:
            "https://tcb.cloud.tencent.com/dev#/cli-auth?from=cli&flow=device",
          device_code: "device-code",
          expires_in: 600,
        });
        return new Promise(() => {});
      },
    );

    process.env.TCB_SITE = "intl";
    try {
      const result = await tools.auth.handler({
        action: "start_auth",
        authMode: "device",
      });
      const payload = JSON.parse(result.content[0].text);

      expect(payload).toHaveProperty("code", "AUTH_PENDING");
      const callArgs = mockSupervisorLoginByWebAuth.mock.calls.at(-1)![0];
      expect(callArgs.getOAuthEndpoint("ignored")).toBe(
        "https://tcb-api.tencentcloud.com/qcloud-tcb/v1/oauth",
      );
      expect(
        callArgs.getAuthUrl(
          "https://tcb.cloud.tencent.com/dev#/cli-auth?from=cli&flow=device",
        ),
      ).toBe(
        "https://tcb.tencentcloud.com/dev#/cli-auth?from=cli&flow=device&allowNoEnv=true",
      );
    } finally {
      delete process.env.TCB_SITE;
    }
  });

  it("auth(action=start_auth, site=intl) should switch to intl route even when TCB_SITE is unset", async () => {
    mockPeekLoginState.mockResolvedValue(null);
    mockSupervisorLoginByWebAuth.mockImplementation(
      async ({ onDeviceCode }: { onDeviceCode: (info: any) => void }) => {
        onDeviceCode({
          user_code: "WDJB-MJHT",
          verification_uri:
            "https://tcb.cloud.tencent.com/dev#/cli-auth?from=cli&flow=device",
          device_code: "device-code",
          expires_in: 600,
        });
        return new Promise(() => {});
      },
    );

    const result = await tools.auth.handler({
      action: "start_auth",
      authMode: "device",
      site: "intl",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toHaveProperty("code", "AUTH_PENDING");
    const callArgs = mockSupervisorLoginByWebAuth.mock.calls.at(-1)![0];
    expect(callArgs.getOAuthEndpoint("ignored")).toBe(
      "https://tcb-api.tencentcloud.com/qcloud-tcb/v1/oauth",
    );
    expect(
      callArgs.getAuthUrl(
        "https://tcb.cloud.tencent.com/dev#/cli-auth?from=cli&flow=device",
      ),
    ).toBe(
      "https://tcb.tencentcloud.com/dev#/cli-auth?from=cli&flow=device&allowNoEnv=true",
    );
    // 站点写入环境变量，供本次登录后续环节与后续工具调用按同一站点解析
    expect(process.env.TCB_SITE).toBe("intl");
  });

  it("auth(action=start_auth, site=intl) should leave the toolbox flat credential unchanged", async () => {
    mockPeekLoginState.mockResolvedValue(null);
    mockSupervisorLoginByWebAuth.mockImplementation(
      async ({ onDeviceCode }: { onDeviceCode: (info: any) => void }) => {
        onDeviceCode({
          user_code: "WDJB-MJHT",
          verification_uri: "https://example.com/device",
          device_code: "device-code",
          expires_in: 600,
        });
        // 模拟 toolbox：登录成功后把新凭证以 flat 格式写入 credential
        authStoreData.credential = {
          secretId: "intl-sid",
          secretKey: "intl-skey",
          refreshToken: "rt",
        };
        return {
          secretId: "intl-sid",
          secretKey: "intl-skey",
          refreshToken: "rt",
        };
      },
    );

    const result = await tools.auth.handler({
      action: "start_auth",
      authMode: "device",
      site: "intl",
    });
    const payload = JSON.parse(result.content[0].text);
    expect(payload).toHaveProperty("code", "AUTH_PENDING");

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(authStoreData.credential).toEqual({
      secretId: "intl-sid",
      secretKey: "intl-skey",
      refreshToken: "rt",
    });
    expect(authStoreData.credential).not.toHaveProperty("domestic");
    expect(authStoreData.credential).not.toHaveProperty("intl");
  });

  it("auth(action=status, site=<invalid>) should reject invalid site value", async () => {
    const result = await tools.auth.handler({
      action: "status",
      site: "us-east",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toHaveProperty("code", "INVALID_ARGS");
    // 断言按词典键构造（语言无关），避免把用例绑死在中文字面量上
    expect(payload.message).toBe(t("env.auth.invalidSite", { site: "us-east" }));
  });

  it("auth(action=start_auth, authMode=web) returns AUTH_PENDING without waiting for the browser", async () => {
    mockPeekLoginState.mockResolvedValue(null);
    mockSupervisorLoginByWebAuth.mockImplementation(
      async ({ onAwaitingCallback }: { onAwaitingCallback?: () => void }) => {
        // toolbox 0.9.3 在浏览器拉起后调用该 hook
        onAwaitingCallback?.();
        return new Promise(() => {});
      },
    );

    const result = await tools.auth.handler({
      action: "start_auth",
      authMode: "web",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toMatchObject({ code: "AUTH_PENDING" });
    expect(payload.next_step).toMatchObject({ tool: "auth", action: "status" });
    expect(payload.auth_challenge).toBeUndefined();
    expect(mockEnsureLogin).not.toHaveBeenCalled();
    expect(mockEnvManagerSetEnvId).not.toHaveBeenCalled();
  });

  it("auth(action=start_auth, authMode=web) reuses an existing web PENDING", async () => {
    mockPeekLoginState.mockResolvedValue(null);
    mockGetAuthProgressState.mockResolvedValue({
      status: "PENDING",
      authMode: "web",
      updatedAt: Date.now(),
    });

    const result = await tools.auth.handler({
      action: "start_auth",
      authMode: "web",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.code).toBe("AUTH_PENDING");
    expect(payload.message).toBe(t("env.auth.webPendingBrowser"));
    expect(mockSupervisorLoginByWebAuth).not.toHaveBeenCalled();
  });

  it("auth(action=start_auth, authMode=web) reports a startup failure instead of hanging", async () => {
    mockPeekLoginState.mockResolvedValue(null);
    mockSupervisorLoginByWebAuth.mockRejectedValue(
      new Error("local server unavailable"),
    );

    const result = await tools.auth.handler({
      action: "start_auth",
      authMode: "web",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.code).toBe("AUTH_REQUIRED");
    expect(payload.message).toContain("local server unavailable");
    expect(payload.next_step.suggested_args).toMatchObject({
      action: "start_auth",
      authMode: "web",
    });
  });

  it("auth(action=start_auth, authMode=web) keeps the authorization URL out of the tool result", async () => {
    mockPeekLoginState.mockResolvedValue(null);
    mockSupervisorLoginByWebAuth.mockImplementation(
      async (opts: {
        silent?: boolean;
        getAuthUrl?: (url: string) => string;
        onAwaitingCallback?: () => void;
      }) => {
        expect(opts.silent).toBe(true);
        opts.getAuthUrl?.("https://tcb.cloud.tencent.com/login?cliAuth=1&mac=aa:bb");
        opts.onAwaitingCallback?.();
        return new Promise(() => {});
      },
    );

    const result = await tools.auth.handler({
      action: "start_auth",
      authMode: "web",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.code).toBe("AUTH_PENDING");
    expect(result.content[0].text).not.toContain("mac=");
    expect(payload.authorization_url).toBeUndefined();
  });

  it("auth(action=start_auth, authMode=web) fails fast when no browser signal arrives", async () => {
    vi.useFakeTimers();
    try {
      mockPeekLoginState.mockResolvedValue(null);
      mockSupervisorLoginByWebAuth.mockImplementation(
        async () => new Promise(() => {}),
      );

      const pending = tools.auth.handler({
        action: "start_auth",
        authMode: "web",
      });
      await vi.advanceTimersByTimeAsync(15_000);
      const result = await pending;
      const payload = JSON.parse(result.content[0].text);

      expect(payload.code).toBe("AUTH_REQUIRED");
      expect(payload.message).toContain(t("env.auth.webStartTimeout"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("auth(action=start_auth, authMode=web) is not blocked by a device PENDING", async () => {
    mockPeekLoginState.mockResolvedValue(null);
    mockGetAuthProgressState.mockResolvedValue({
      status: "PENDING",
      authMode: "device",
      authChallenge: {
        user_code: "ABCD-EFGH",
        device_code: "dc",
        expires_in: 600,
      },
      updatedAt: Date.now(),
    });
    mockSupervisorLoginByWebAuth.mockImplementation(
      async ({ onAwaitingCallback }: { onAwaitingCallback?: () => void }) => {
        onAwaitingCallback?.();
        return new Promise(() => {});
      },
    );

    const result = await tools.auth.handler({
      action: "start_auth",
      authMode: "web",
    });

    expect(JSON.parse(result.content[0].text).code).toBe("AUTH_PENDING");
    expect(mockSupervisorLoginByWebAuth).toHaveBeenCalled();
  });

  it("auth(action=status) reports web PENDING without a device challenge", async () => {
    mockPeekLoginState.mockResolvedValue(null);
    mockGetAuthProgressState.mockResolvedValue({
      status: "PENDING",
      authMode: "web",
      updatedAt: Date.now(),
    });

    const result = await tools.auth.handler({ action: "status" });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.auth_status).toBe("PENDING");
    expect(payload.message).toBe(t("env.auth.webPending"));
    expect(payload.auth_challenge).toBeUndefined();
    expect(payload.next_step).toMatchObject({ tool: "auth", action: "status" });
  });

  it("auth(action=set_env, envId) should accept direct env binding", async () => {
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
    });
    mockListAvailableEnvCandidates.mockResolvedValue([
      {
        envId: "env-test",
        alias: "test",
      },
    ]);

    const { server, tools: localTools } = createMockServer();
    const result = await localTools.auth.handler({
      action: "set_env",
      envId: "env-test",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toHaveProperty("code", "ENV_READY");
    expect(payload).toHaveProperty("current_env_id", "env-test");
    expect(payload.next_step).toBeUndefined();
    expect(payload.env_candidates).toBeUndefined();
    expect(mockEnvManagerSetEnvId).toHaveBeenCalledWith("env-test");
    // set_env 成功时应推送跨客户端环境变更通知（替代客户端兜底轮询）
    expect(server.server.notification).toHaveBeenCalledWith({
      method: "notifications/cloudbase/env_changed",
      params: { envId: "env-test" },
    });
  });

  it("auth(action=set_env) should bind envId outside current-region candidates", async () => {
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
    });
    mockListAvailableEnvCandidates.mockResolvedValue([
      { envId: "env-shanghai", alias: "sh", region: "ap-shanghai" },
    ]);
    mockResolveEnvCandidateByEnvId.mockResolvedValue({
      envId: "test-env-0000000000000000",
      alias: "sg",
      region: "ap-singapore",
    });

    const { tools: localTools, server } = createMockServer();
    const result = await localTools.auth.handler({
      action: "set_env",
      envId: "test-env-0000000000000000",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toMatchObject({
      code: "ENV_READY",
      current_env_id: "test-env-0000000000000000",
      current_region: "ap-singapore",
    });
    expect(mockEnvManagerSetEnvId).toHaveBeenCalledWith("test-env-0000000000000000");
    expect(server.cloudBaseOptions?.region).toBe("ap-singapore");
    expect(process.env.TCB_REGION).toBe("ap-singapore");
  });

  it("auth(action=set_env) should reject other envIds in API Key mode", async () => {
    process.env.CLOUDBASE_API_KEY = "test-api-key";
    process.env.CLOUDBASE_ENV_ID = "env-pinned";
    mockGetCredentialBinding.mockReturnValue({
      scope: "env",
      envId: "env-pinned",
      authSource: "api_key",
    });
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
    });
    mockListAvailableEnvCandidates.mockResolvedValue([
      { envId: "env-pinned" },
    ]);

    const result = await tools.auth.handler({
      action: "set_env",
      envId: "env-other",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toMatchObject({
      ok: false,
      code: "CREDENTIAL_SCOPE_LIMITED",
      credential_scope: "single_env",
    });
    expect(payload.message).toContain("凭据权限边界");
    expect(mockEnvManagerSetEnvId).not.toHaveBeenCalled();
    delete process.env.CLOUDBASE_API_KEY;
  });

  // C1/C2 是对照组：同样「切到另一个环境」，只有凭据来源不同。
  // 现场事故里 API Key 存在全局槽，进程环境变量一个都没有，旧护栏因此漏判。
  it("C1: 全局槽里的环境级 API Key 切环境要拦，不依赖进程环境变量", async () => {
    mockGetCredentialBinding.mockReturnValue({
      scope: "env",
      envId: "env-key-owned",
      authSource: "api_key",
    });
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
      envId: "env-key-owned",
    });
    mockListAvailableEnvCandidates.mockResolvedValue([
      { envId: "env-key-owned" },
    ]);

    const result = await tools.auth.handler({
      action: "set_env",
      envId: "env-switched",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toMatchObject({
      ok: false,
      code: "CREDENTIAL_SCOPE_LIMITED",
      credential_scope: "single_env",
      credential_env_id: "env-key-owned",
      current_env_id: "env-key-owned",
    });
    expect(mockEnvManagerSetEnvId).not.toHaveBeenCalled();
  });

  it("C2: 账号级 device 登录态切环境不该被拦，也不该多探一次云 API", async () => {
    mockGetCredentialBinding.mockReturnValue({ scope: "account" });
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
      refreshToken: "rt",
      envId: "env-last-bound",
    });
    mockListAvailableEnvCandidates.mockResolvedValue([]);
    mockResolveEnvCandidateByEnvId.mockResolvedValue({
      envId: "env-switched",
      region: "ap-shanghai",
    });

    const result = await tools.auth.handler({
      action: "set_env",
      envId: "env-switched",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toMatchObject({
      ok: true,
      code: "ENV_READY",
      credential_scope: "account",
      current_env_id: "env-switched",
    });
    expect(payload.credential_env_id).toBeNull();
    expect(mockEnvManagerSetEnvId).toHaveBeenCalledWith("env-switched");
    expect(mockProbeApiKeyCamCapability).not.toHaveBeenCalled();
  });

  it("C3: 账号级凭据手设 CLOUDBASE_ENV_ID 时 credential_env_id 仍是 null", async () => {
    delete process.env.CLOUDBASE_API_KEY;
    process.env.CLOUDBASE_ENV_ID = "env-manual";
    mockGetCredentialBinding.mockReturnValue({ scope: "account" });
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
      refreshToken: "rt",
    });
    mockListAvailableEnvCandidates.mockResolvedValue([]);
    mockResolveEnvCandidateByEnvId.mockResolvedValue({
      envId: "env-switched",
      region: "ap-shanghai",
    });

    const result = await tools.auth.handler({
      action: "set_env",
      envId: "env-switched",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.credential_scope).toBe("account");
    expect(payload.credential_env_id).toBeNull();
    expect(mockEnvManagerSetEnvId).toHaveBeenCalledWith("env-switched");
  });

  it("C4: 用户自设 API Key 换取失败时，回执不说成已有环境级凭据", async () => {
    process.env.CLOUDBASE_API_KEY = "stale-key";
    process.env.CLOUDBASE_ENV_ID = "env-E";
    mockGetCredentialBinding.mockReturnValue({ scope: "account" });
    // 显式钉住换取失败后的来源状态，避免只测到模块级变量的初始值。
    mockGetCredentialSource.mockReturnValue(null);
    mockPeekLoginState.mockResolvedValue(null);

    const result = await tools.auth.handler({ action: "status" });
    const payload = JSON.parse(result.content[0].text);

    expect(mockPeekLoginState).toHaveBeenCalled();
    expect(payload.credential_source).toBeNull();
    expect(payload.credential_scope).toBe("account");
    expect(payload.credential_env_id).toBeNull();
    delete process.env.CLOUDBASE_API_KEY;
  });

  it("C5: 凭据确实解析成功时，兼容分支才认进程里的 API Key", async () => {
    process.env.CLOUDBASE_API_KEY = "live-key";
    process.env.CLOUDBASE_ENV_ID = "env-E";
    mockGetCredentialBinding.mockReturnValue({ scope: "account" });
    mockGetCredentialSource.mockReturnValue("env");
    mockPeekLoginState.mockResolvedValue({ secretId: "sid", secretKey: "skey" });

    const result = await tools.auth.handler({ action: "status" });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.credential_source).toBe("env");
    expect(payload.credential_scope).toBe("single_env");
    expect(payload.credential_env_id).toBe("env-E");
    delete process.env.CLOUDBASE_API_KEY;
  });

  it("auth(action=logout) should clear session state", async () => {
    const result = await tools.auth.handler({
      action: "logout",
      confirm: "yes",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toHaveProperty("code", "LOGGED_OUT");
    expect(payload).toHaveProperty("removed_scopes", ["global"]);
    expect(payload.next_step).toBeUndefined();
    expect(mockLogout).toHaveBeenCalled();
    expect(mockResetCloudBaseManagerCache).toHaveBeenCalled();
  });

  it("CodeBuddy should only expose status, set_env, and login_by_api_key actions", () => {
    const { tools: codeBuddyTools } = createMockServer("CodeBuddy");
    expect(codeBuddyTools.auth.meta.inputSchema.action.unwrap().options).toEqual([
      "status",
      "set_env",
      "login_by_api_key",
    ]);
    expect(codeBuddyTools.auth.meta.inputSchema.authMode).toBeUndefined();
    expect(codeBuddyTools.auth.meta.inputSchema.oauthEndpoint).toBeUndefined();
    expect(codeBuddyTools.auth.meta.inputSchema.clientId).toBeUndefined();
    expect(codeBuddyTools.auth.meta.inputSchema.oauthCustom).toBeUndefined();
    expect(codeBuddyTools.auth.meta.inputSchema.forceUpdate).toBeUndefined();
    expect(codeBuddyTools.auth.meta.inputSchema.confirm).toBeUndefined();
    expect(codeBuddyTools.auth.meta.inputSchema.reveal).toBeUndefined();
  });

  it("auth(action=status) should reflect explicit server auth config", async () => {
    const { tools: serverConfiguredTools } = createMockServer("TestIDE", {
      oauthEndpoint: "https://server.example.com/oauth",
      oauthCustom: true,
    });

    const result = await serverConfiguredTools.auth.handler({ action: "status" });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.auth_config).toMatchObject({
      oauth_endpoint: "https://server.example.com/oauth",
      oauth_custom: true,
      uses_toolbox_defaults: false,
    });
  });

  it("CodeBuddy status should not recommend start_auth", async () => {
    const { tools: codeBuddyTools } = createMockServer("CodeBuddy");
    const result = await codeBuddyTools.auth.handler({ action: "status" });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.next_step).toMatchObject({
      tool: "auth",
      action: "status",
    });
  });

  it("auth(action=status) should truncate env candidates and expose summary", async () => {
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
    });
    mockListAvailableEnvCandidates.mockResolvedValue(
      Array.from({ length: 25 }, (_, index) => ({
        envId: `env-${index + 1}`,
        alias: `alias-${index + 1}`,
      })),
    );

    // 面板现在是 opt-in：要验 _meta 必须先打开
    const previous = process.env.CLOUDBASE_MCP_UI;
    process.env.CLOUDBASE_MCP_UI = "on";
    try {
      const result = await tools.auth.handler({ action: "status" });
      const payload = JSON.parse(result.content[0].text);

      expect(payload.env_candidates).toHaveLength(20);
      expect(payload.env_candidates_summary).toMatchObject({
        total: 25,
        returned: 20,
        truncated: true,
      });

      // 面板要显示全部，模型只该看到摘要：完整列表走 _meta（宿主给 view、不给模型）
      const metaCandidates = result._meta?.["cloudbase/ui"]?.env_candidates;
      expect(metaCandidates).toHaveLength(25);
      expect(metaCandidates[0]).toMatchObject({ envId: "env-1" });
      // 文本载荷里不能出现第 21 个，否则省 token 就白省了
      expect(result.content[0].text).not.toContain("env-21");
    } finally {
      if (previous === undefined) {
        delete process.env.CLOUDBASE_MCP_UI;
      } else {
        process.env.CLOUDBASE_MCP_UI = previous;
      }
    }
  });

  it("面板默认关闭：不设环境变量时 status 不带 _meta，工具照常工作", async () => {
    mockPeekLoginState.mockResolvedValue({ secretId: "sid", secretKey: "skey" });
    mockListAvailableEnvCandidates.mockResolvedValue(
      Array.from({ length: 3 }, (_, index) => ({ envId: `env-${index + 1}`, alias: `alias-${index + 1}` })),
    );

    const previous = process.env.CLOUDBASE_MCP_UI;
    delete process.env.CLOUDBASE_MCP_UI;
    try {
      const result = await tools.auth.handler({ action: "status" });
      expect(result.content[0].type).toBe("text");
      expect(JSON.parse(result.content[0].text).code).toBe("STATUS");
      // 默认关闭：环境候选列表不该塞进 _meta（宿主没声明 UI 扩展时只会进模型上下文）。
      expect(result._meta?.["cloudbase/ui"]).toBeUndefined();
    } finally {
      if (previous === undefined) {
        delete process.env.CLOUDBASE_MCP_UI;
      } else {
        process.env.CLOUDBASE_MCP_UI = previous;
      }
    }
  });

  it("显式关闭后 status 不带 _meta，工具照常工作", async () => {
    mockPeekLoginState.mockResolvedValue({ secretId: "sid", secretKey: "skey" });
    mockListAvailableEnvCandidates.mockResolvedValue(
      Array.from({ length: 3 }, (_, index) => ({ envId: `env-${index + 1}`, alias: `alias-${index + 1}` })),
    );

    const previous = process.env.CLOUDBASE_MCP_UI;
    process.env.CLOUDBASE_MCP_UI = "off";
    try {
      const result = await tools.auth.handler({ action: "status" });
      expect(result._meta).toBeUndefined();
      // 工具照常工作，只是不挂面板
      expect(JSON.parse(result.content[0].text).code).toBe("STATUS");
    } finally {
      if (previous === undefined) {
        delete process.env.CLOUDBASE_MCP_UI;
      } else {
        process.env.CLOUDBASE_MCP_UI = previous;
      }
    }
  });

  it("auth(action=login_by_api_key) should validate required args", async () => {
    const result = await tools.auth.handler({ action: "login_by_api_key" });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toHaveProperty("ok", false);
    expect(payload).toHaveProperty("code", "INVALID_ARGS");
    expect(payload.message).toContain("apiKey 和 apiKeyEnvId");
    // 提示里的字段名必须是实现真正读取的那一个（rawArgs.apiKeyEnvId），
    // 否则模型照着 next_step 重试会一直卡在 INVALID_ARGS。
    expect(payload.next_step.suggested_args).toHaveProperty("apiKeyEnvId");
    expect(payload.next_step.suggested_args).not.toHaveProperty("envId");
  });

  it("auth(action=login_by_api_key) suggested_args should be replayable without INVALID_ARGS", async () => {
    // 回归：next_step.suggested_args 曾写成 envId，而实现只读 apiKeyEnvId，
    // 于是「照提示重试」必然再次 INVALID_ARGS —— 模型陷入死循环。
    const invalid = await tools.auth.handler({ action: "login_by_api_key" });
    const invalidPayload = JSON.parse(invalid.content[0].text);
    const suggested = invalidPayload.next_step.suggested_args;

    // 把提示里的参数原样回传，必须能进入真实登录流程（而不是再次被判缺参）
    const replayed = await tools.auth.handler({ ...suggested });
    const replayedPayload = JSON.parse(replayed.content[0].text);

    expect(replayedPayload.code).not.toBe("INVALID_ARGS");
  });

  it("auth(action=login_by_api_key) should succeed when peekLoginState returns credentials", async () => {
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
      token: "token",
      envId: "env-test",
    });
    mockGetCachedEnvId.mockReturnValue("env-test");

    const result = await tools.auth.handler({
      action: "login_by_api_key",
      apiKey: "test-api-key",
      apiKeyEnvId: "env-test",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toHaveProperty("ok", true);
    expect(payload).toHaveProperty("code", "AUTH_READY");
    expect(payload).toHaveProperty("auth_mode", "api_key");
    expect(payload).toHaveProperty("current_env_id", "env-test");
    expect(process.env.CLOUDBASE_API_KEY).toBe("test-api-key");
    expect(process.env.CLOUDBASE_ENV_ID).toBe("env-test");
    expect(mockProbeApiKeyCamCapability).toHaveBeenCalledWith(
      expect.objectContaining({ secretId: "sid", envId: "env-test" }),
    );
    // 默认探测 capable：不追加 CAM 警告
    expect(payload.message).not.toContain("管理面 API");
  });

  it("auth(action=login_by_api_key) should warn when CAM probe reports limited", async () => {
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
      token: "token",
      envId: "env-test",
    });
    mockProbeApiKeyCamCapability.mockResolvedValue("limited");
    mockGetCachedEnvId.mockReturnValue("env-test");

    const result = await tools.auth.handler({
      action: "login_by_api_key",
      apiKey: "test-api-key",
      apiKeyEnvId: "env-test",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toHaveProperty("ok", true);
    expect(payload).toHaveProperty("code", "AUTH_READY");
    expect(payload.message).toContain("无法调用管理面 API");
    expect(payload.message).toContain("TENCENTCLOUD_SECRETID");

    mockProbeApiKeyCamCapability.mockResolvedValue("capable");
  });

  it("auth(action=login_by_api_key) should return error when peekLoginState returns null", async () => {
    mockPeekLoginState.mockResolvedValue(null);

    const result = await tools.auth.handler({
      action: "login_by_api_key",
      apiKey: "invalid-api-key",
      apiKeyEnvId: "env-test",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toHaveProperty("ok", false);
    expect(payload).toHaveProperty("code", "API_KEY_AUTH_FAILED");
    // 失败诊断不得把 API Key 的明文片段送回模型上下文
    expect(result.content[0].text).not.toContain("invalid-api-key");
    expect(result.content[0].text).not.toContain("invalid-api");
    expect(payload.message).toContain("env-test");
    // 三个 next_step 出口都要给出实现真正读取的字段名，只锁一处会漏掉回归
    expect(payload.next_step.suggested_args).toHaveProperty("apiKeyEnvId");

    // env vars should be cleaned up on failure
    expect(process.env.CLOUDBASE_API_KEY).toBeUndefined();
    expect(process.env.CLOUDBASE_ENV_ID).toBeUndefined();
  });

  it("auth(action=login_by_api_key) should return error when peekLoginState throws", async () => {
    mockPeekLoginState.mockRejectedValue(new Error("network error"));

    const result = await tools.auth.handler({
      action: "login_by_api_key",
      apiKey: "test-api-key",
      apiKeyEnvId: "env-test",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toHaveProperty("ok", false);
    expect(payload).toHaveProperty("code", "API_KEY_AUTH_FAILED");
    expect(payload.message).toContain("network error");
    // 异常出口同样要给出实现真正读取的字段名
    expect(payload.next_step.suggested_args).toHaveProperty("apiKeyEnvId");

    // env vars should be cleaned up on exception
    expect(process.env.CLOUDBASE_API_KEY).toBeUndefined();
    expect(process.env.CLOUDBASE_ENV_ID).toBeUndefined();
  });

  it("auth(action=login_by_api_key) failure diagnostics never echo the key", async () => {
    mockPeekLoginState.mockResolvedValue(null);
    const secret = "cb_secret_0123456789abcdef";

    const result = await tools.auth.handler({
      action: "login_by_api_key",
      apiKey: secret,
      apiKeyEnvId: "env-test",
    });
    const text = result.content[0].text;

    expect(text).not.toContain(secret);
    expect(text).not.toContain(secret.slice(0, 12));
    expect(text).toContain("env-test");
    expect(text).toContain("CLOUDBASE_API_KEY");
  });

  it("auth(action=start_auth) failure diagnostics never echo an env API key", async () => {
    const secret = "cb_secret_fedcba9876543210";
    process.env.CLOUDBASE_API_KEY = secret;
    process.env.CLOUDBASE_ENV_ID = "env-test";
    mockPeekLoginState.mockResolvedValue(null);
    mockIsEnvCredentialRemovableByLogout.mockReturnValue(false);

    const result = await tools.auth.handler({ action: "start_auth" });
    const text = result.content[0].text;

    expect(text).not.toContain(secret);
    expect(text).not.toContain(secret.slice(0, 12));
    expect(text).toContain("CLOUDBASE_API_KEY");

    delete process.env.CLOUDBASE_API_KEY;
    delete process.env.CLOUDBASE_ENV_ID;
  });

  it("auth(action=status) should detect api_key mode from CLOUDBASE_APIKEY fallback", async () => {
    process.env.CLOUDBASE_APIKEY = "compat-api-key";
    process.env.CLOUDBASE_ENV_ID = "env-test";
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
      envId: "env-test",
    });
    mockGetCachedEnvId.mockReturnValue("env-test");

    try {
      const result = await tools.auth.handler({ action: "status" });
      const payload = JSON.parse(result.content[0].text);

      expect(payload).toHaveProperty("ok", true);
      expect(payload).toHaveProperty("auth_mode", "api_key");
      expect(payload).toHaveProperty("auth_status", "READY");
    } finally {
      delete process.env.CLOUDBASE_APIKEY;
      delete process.env.CLOUDBASE_ENV_ID;
    }
  });

  it("auth(action=logout) should block when only CLOUDBASE_APIKEY is set", async () => {
    process.env.CLOUDBASE_APIKEY = "compat-api-key";
    process.env.CLOUDBASE_ENV_ID = "env-test";

    try {
      const result = await tools.auth.handler({
        action: "logout",
        confirm: "yes",
      });
      const payload = JSON.parse(result.content[0].text);

      expect(payload).toHaveProperty("ok", false);
      expect(payload).toHaveProperty("code", "LOGOUT_NOT_ALLOWED");
      expect(payload).toHaveProperty("auth_mode", "api_key");
      // 提示里要点明是哪个变量在起作用，用户才知道去哪儿删
      expect(payload.message).toContain("CLOUDBASE_APIKEY");
      expect(mockLogout).not.toHaveBeenCalled();
    } finally {
      delete process.env.CLOUDBASE_APIKEY;
      delete process.env.CLOUDBASE_ENV_ID;
    }
  });

  it("auth(action=logout) should log out when the env credential comes from the project file", async () => {
    process.env.CLOUDBASE_API_KEY = "proj-key";
    process.env.CLOUDBASE_ENV_ID = "env-project";
    mockIsEnvCredentialRemovableByLogout.mockReturnValue(true);
    mockLogout.mockResolvedValueOnce({ removed: ["project"] });

    try {
      const result = await tools.auth.handler({
        action: "logout",
        confirm: "yes",
      });
      const payload = JSON.parse(result.content[0].text);

      expect(mockLogout).toHaveBeenCalledTimes(1);
      expect(payload).toHaveProperty("ok", true);
      expect(payload).toHaveProperty("code", "LOGGED_OUT");
      // 只清项目那份，账号登录保留：文案要说清，别让人以为整机都退了
      expect(payload).toHaveProperty("removed_scopes", ["project"]);
      expect(payload.message).toBe(t("env.auth.loggedOutProject"));
    } finally {
      mockIsEnvCredentialRemovableByLogout.mockReturnValue(false);
      delete process.env.CLOUDBASE_API_KEY;
      delete process.env.CLOUDBASE_ENV_ID;
    }
  });

  it("auth(action=start_auth) should say how to switch away from a project API Key", async () => {
    process.env.CLOUDBASE_API_KEY = "proj-key";
    process.env.CLOUDBASE_ENV_ID = "env-project";
    mockIsEnvCredentialRemovableByLogout.mockReturnValue(true);
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
      token: "token",
      envId: "env-project",
    });

    try {
      const result = await tools.auth.handler({ action: "start_auth" });
      const payload = JSON.parse(result.content[0].text);

      expect(payload).toHaveProperty("code", "AUTH_READY");
      expect(payload.message).toContain(t("env.auth.apiKeySwitchHintRemovable"));
      expect(payload.next_step).toMatchObject({ tool: "auth", action: "logout" });
    } finally {
      mockIsEnvCredentialRemovableByLogout.mockReturnValue(false);
      delete process.env.CLOUDBASE_API_KEY;
      delete process.env.CLOUDBASE_ENV_ID;
    }
  });

  it("auth(action=start_auth) should name the external variable when it cannot be removed", async () => {
    process.env.CLOUDBASE_API_KEY = "shell-key";
    process.env.CLOUDBASE_ENV_ID = "env-project";
    mockIsEnvCredentialRemovableByLogout.mockReturnValue(false);
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
      token: "token",
      envId: "env-project",
    });

    try {
      const result = await tools.auth.handler({ action: "start_auth" });
      const payload = JSON.parse(result.content[0].text);

      expect(payload).toHaveProperty("code", "AUTH_READY");
      expect(payload.message).toContain(
        t("env.auth.apiKeySwitchHintExternal", { varName: "CLOUDBASE_API_KEY" }),
      );
      expect(payload.next_step).toBeUndefined();
    } finally {
      delete process.env.CLOUDBASE_API_KEY;
      delete process.env.CLOUDBASE_ENV_ID;
    }
  });

  it("auth(action=start_auth) should go on to device login when the project key was dropped", async () => {
    process.env.CLOUDBASE_API_KEY = "proj-key";
    process.env.CLOUDBASE_ENV_ID = "env-project";
    mockIsEnvCredentialRemovableByLogout.mockReturnValue(true);
    // 模拟 auth.ts 的处理：回填的那份换不出临时密钥 → 清 env → 继续往下解析
    mockPeekLoginState.mockImplementation(async () => {
      delete process.env.CLOUDBASE_API_KEY;
      delete process.env.CLOUDBASE_ENV_ID;
      return null;
    });
    mockSupervisorLoginByWebAuth.mockImplementation(
      async ({ onDeviceCode }: { onDeviceCode: (info: any) => void }) => {
        onDeviceCode({
          user_code: "WDJB-MJHT",
          verification_uri: "https://example.com/device",
          device_code: "device-code",
          expires_in: 600,
        });
        return new Promise(() => {});
      },
    );

    try {
      const result = await tools.auth.handler({ action: "start_auth", authMode: "device" });
      const payload = JSON.parse(result.content[0].text);

      // 旧 key 作废不该只报「换取失败」，要能直接接着登
      expect(payload).toHaveProperty("code", "AUTH_PENDING");
      expect(payload.auth_challenge).toMatchObject({ user_code: "WDJB-MJHT" });
    } finally {
      mockIsEnvCredentialRemovableByLogout.mockReturnValue(false);
      mockSupervisorLoginByWebAuth.mockReset();
      mockPeekLoginState.mockReset();
      delete process.env.CLOUDBASE_API_KEY;
      delete process.env.CLOUDBASE_ENV_ID;
    }
  });

  it("auth(action=start_auth) should offer logout when the API Key exchange fails", async () => {
    process.env.CLOUDBASE_API_KEY = "proj-key";
    process.env.CLOUDBASE_ENV_ID = "env-project";
    mockIsEnvCredentialRemovableByLogout.mockReturnValue(true);
    mockPeekLoginState.mockResolvedValue(null);

    try {
      const result = await tools.auth.handler({ action: "start_auth" });
      const payload = JSON.parse(result.content[0].text);

      expect(payload).toHaveProperty("code", "API_KEY_AUTH_FAILED");
      expect(payload.message).toContain(t("env.auth.apiKeySwitchHintRemovable"));
      expect(payload.next_step).toMatchObject({ tool: "auth", action: "logout" });
    } finally {
      mockIsEnvCredentialRemovableByLogout.mockReturnValue(false);
      delete process.env.CLOUDBASE_API_KEY;
      delete process.env.CLOUDBASE_ENV_ID;
    }
  });
});

describe("env tools - queryEnv", () => {
  const originalCloudbaseEnvIdQueryEnv = process.env.CLOUDBASE_ENV_ID;

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.CLOUDBASE_ENV_ID;
    mockGetCredentialBinding.mockReturnValue({ scope: "account" });
    mockGetCredentialSource.mockReturnValue(null);
    mockGetCachedEnvId.mockReturnValue(null);
    mockListAvailableEnvCandidates.mockResolvedValue([]);
    mockResolveEnvCandidateByEnvId.mockResolvedValue(undefined);
    mockGetAuthProgressState.mockResolvedValue({
      status: "IDLE",
      updatedAt: Date.now(),
    });
    mockPeekLoginState.mockResolvedValue(null);
    mockEnsureLogin.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
      envId: "env-test",
    });
  });

  afterEach(() => {
    if (originalCloudbaseEnvIdQueryEnv !== undefined) {
      process.env.CLOUDBASE_ENV_ID = originalCloudbaseEnvIdQueryEnv;
    } else {
      delete process.env.CLOUDBASE_ENV_ID;
    }
  });

  it("queryEnv(list) should support alias filters, pagination and field selection", async () => {
    mockGetCloudBaseManager.mockResolvedValue({
      commonService: vi.fn(() => ({
        call: vi.fn().mockResolvedValue({
          EnvList: [
            {
              EnvId: "env-test",
              Alias: "alpha",
              Status: "NORMAL",
              EnvType: "baas",
              Region: "ap-guangzhou",
              PackageId: "pkg-id-a",
              PackageName: "pkg-a",
              IsDefault: true,
            },
            {
              EnvId: "env-extra",
              Alias: "alpha-beta",
              Status: "NORMAL",
              EnvType: "baas",
              Region: "ap-shanghai",
              PackageId: "pkg-id-b",
              PackageName: "pkg-b",
              IsDefault: false,
            },
            {
              EnvId: "env-other",
              Alias: "gamma",
              Status: "SUSPENDED",
              EnvType: "weda",
              Region: "ap-beijing",
            },
          ],
        }),
      })),
      env: {
        listEnvs: vi.fn(),
      },
    });

    const { tools } = createMockServer();
    const result = await tools.queryEnv.handler({
      action: "list",
      alias: "alpha",
      offset: 1,
      limit: 1,
      fields: ["EnvId", "Alias"],
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.EnvList).toEqual([
      {
        EnvId: "env-extra",
        Alias: "alpha-beta",
      },
    ]);
    expect(payload.TotalCount).toBe(2);
    expect(payload.Offset).toBe(1);
    expect(payload.Limit).toBe(1);
    expect(payload.HasMore).toBe(false);
    expect(payload.AppliedFilters).toMatchObject({
      alias: "alpha",
      aliasExact: null,
      envId: null,
      fields: ["EnvId", "Alias"],
      currentEnvOnly: false,
    });
    expect(payload.credential_scope).toBe("account");
  });

  it("queryEnv(list) should support exact alias filtering when requested", async () => {
    mockGetCloudBaseManager.mockResolvedValue({
      commonService: vi.fn(() => ({
        call: vi.fn().mockResolvedValue({
          EnvList: [
            {
              EnvId: "env-test",
              Alias: "alpha",
              Status: "NORMAL",
              EnvType: "baas",
              Region: "ap-guangzhou",
            },
            {
              EnvId: "env-extra",
              Alias: "alpha-beta",
              Status: "NORMAL",
              EnvType: "baas",
              Region: "ap-shanghai",
            },
          ],
        }),
      })),
      env: {
        listEnvs: vi.fn(),
      },
    });

    const { tools } = createMockServer();
    const result = await tools.queryEnv.handler({
      action: "list",
      alias: "alpha",
      aliasExact: true,
      fields: ["EnvId", "Alias"],
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.EnvList).toEqual([
      {
        EnvId: "env-test",
        Alias: "alpha",
      },
    ]);
    expect(payload.TotalCount).toBe(1);
    expect(payload.AppliedFilters).toMatchObject({
      alias: "alpha",
      aliasExact: true,
      envId: null,
      fields: ["EnvId", "Alias"],
      currentEnvOnly: false,
    });
  });

  it("queryEnv(list) should keep current-env restriction only when no explicit filter is provided", async () => {
    mockGetCloudBaseManager.mockResolvedValue({
      commonService: vi.fn(() => ({
        call: vi.fn().mockResolvedValue({
          EnvList: [
            { EnvId: "env-test", Alias: "bound", PackageId: "baas_personal" },
            { EnvId: "env-other", Alias: "other", PackageId: "baas_free" },
          ],
        }),
      })),
      env: {
        listEnvs: vi.fn(),
      },
    });

    const { tools } = createMockServer();
    const unfiltered = JSON.parse((await tools.queryEnv.handler({ action: "list" })).content[0].text);
    const filtered = JSON.parse(
      (await tools.queryEnv.handler({ action: "list", envId: "env-other" })).content[0].text,
    );

    expect(unfiltered.EnvList).toEqual([{ EnvId: "env-test", Alias: "bound", PackageId: "baas_personal" }]);
    expect(unfiltered.AppliedFilters.currentEnvOnly).toBe(true);
    expect(filtered.EnvList).toEqual([{ EnvId: "env-other", Alias: "other", PackageId: "baas_free" }]);
    expect(filtered.AppliedFilters.currentEnvOnly).toBe(false);
    expect(filtered.RecommendedNextAction).toMatchObject({
      tool: "queryEnv",
      action: "info",
    });
  });

  it("queryEnv(list) should pass region through to CloudBase manager", async () => {
    const commonServiceCall = vi.fn().mockResolvedValue({
      EnvList: [
        {
          EnvId: "test-env-0000000000000000",
          Alias: "sg",
          Region: "ap-singapore",
          Status: "NORMAL",
        },
      ],
    });
    mockGetCloudBaseManager.mockResolvedValue({
      commonService: vi.fn(() => ({
        call: commonServiceCall,
      })),
      env: {
        listEnvs: vi.fn(),
      },
    });

    const { tools } = createMockServer();
    const result = await tools.queryEnv.handler({
      action: "list",
      region: "ap-singapore",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockGetCloudBaseManager).toHaveBeenCalledWith(
      expect.objectContaining({
        requireEnvId: false,
        cloudBaseOptions: expect.objectContaining({
          region: "ap-singapore",
        }),
      }),
    );
    expect(payload.EnvList[0].EnvId).toBe("test-env-0000000000000000");
    expect(payload.AppliedFilters.region).toBe("ap-singapore");
    expect(payload.AppliedFilters.currentEnvOnly).toBe(false);
    expect(payload.query_region).toBe("ap-singapore");
  });

  it("queryEnv schema should expose region enum for list", async () => {
    const { tools } = createMockServer();
    expect(tools.queryEnv.meta.inputSchema.region.unwrap().options).toEqual([
      "ap-shanghai",
      "ap-guangzhou",
      "ap-singapore",
    ]);
  });

  it("queryEnv(list) should use DescribeEnvInfo when CLOUDBASE_ENV_ID is set", async () => {
    process.env.CLOUDBASE_ENV_ID = "env-test";

    const describeEnvInfo = vi.fn().mockResolvedValue({
      EnvInfo: {
        EnvId: "env-test",
        Alias: "apikey-env",
        Status: "NORMAL",
      },
    });

    mockGetCloudBaseManager.mockResolvedValue({
      commonService: vi.fn(),
      env: {
        listEnvs: vi.fn(),
        describeEnvInfo,
      },
    });

    const { tools } = createMockServer();
    const result = await tools.queryEnv.handler({ action: "list" });
    const payload = JSON.parse(result.content[0].text);

    expect(describeEnvInfo).toHaveBeenCalledWith({ EnvId: "env-test" });
    expect(payload.EnvList).toEqual([
      { EnvId: "env-test", Alias: "apikey-env", Status: "NORMAL" },
    ]);
  });

  describe("queryEnv(list) degraded fallback on account-level rejection", () => {
    const rejection = () =>
      new Error("[DescribeEnvs] [request id:0]invalid token (AuthFailure.UnauthorizedOperation)");

    it("returns the bound environment and a scope_note when DescribeEnvs is rejected", async () => {
      mockGetCachedEnvId.mockReturnValue("env-bound");
      const describeEnvInfo = vi.fn().mockResolvedValue({
        EnvInfo: { EnvBaseInfo: { EnvId: "env-bound", Alias: "bound-env", Status: "NORMAL" } },
      });
      const commonServiceCall = vi.fn().mockRejectedValue(rejection());
      const listEnvs = vi.fn();
      mockGetCloudBaseManager.mockResolvedValue({
        commonService: vi.fn(() => ({ call: commonServiceCall })),
        env: { listEnvs, describeEnvInfo },
      });

      const { tools } = createMockServer();
      const result = await tools.queryEnv.handler({ action: "list" });
      const payload = JSON.parse(result.content[0].text);

      expect(describeEnvInfo).toHaveBeenCalledWith({ EnvId: "env-bound" });
      expect(listEnvs).not.toHaveBeenCalled();
      expect(payload.EnvList).toEqual([
        { EnvId: "env-bound", Alias: "bound-env", Status: "NORMAL" },
      ]);
      expect(payload.scope_note).toContain("env-bound");
      expect(payload.AppliedFilters.currentEnvOnly).toBe(true);
    });

    it("keeps the original fallback for errors other than invalid token", async () => {
      mockGetCachedEnvId.mockReturnValue("env-bound");
      const describeEnvInfo = vi.fn();
      const commonServiceCall = vi.fn().mockRejectedValue(new Error("ECONNRESET"));
      const listEnvs = vi.fn().mockResolvedValue({ EnvList: [{ EnvId: "env-bound" }] });
      mockGetCloudBaseManager.mockResolvedValue({
        commonService: vi.fn(() => ({ call: commonServiceCall })),
        env: { listEnvs, describeEnvInfo },
      });

      const { tools } = createMockServer();
      const result = await tools.queryEnv.handler({ action: "list" });
      const payload = JSON.parse(result.content[0].text);

      expect(describeEnvInfo).not.toHaveBeenCalled();
      expect(listEnvs).toHaveBeenCalled();
      expect(payload.scope_note ?? "").not.toContain("invalid token");
    });

    it("falls back to listEnvs when no bound envId is available", async () => {
      mockGetCachedEnvId.mockReturnValue(null);
      const describeEnvInfo = vi.fn();
      const commonServiceCall = vi.fn().mockRejectedValue(rejection());
      const listEnvs = vi.fn().mockResolvedValue({ EnvList: [{ EnvId: "env-fallback" }] });
      mockGetCloudBaseManager.mockResolvedValue({
        commonService: vi.fn(() => ({ call: commonServiceCall })),
        env: { listEnvs, describeEnvInfo },
      });

      const { tools } = createMockServer("TestIDE", undefined, {});
      const result = await tools.queryEnv.handler({ action: "list" });
      const payload = JSON.parse(result.content[0].text);

      expect(describeEnvInfo).not.toHaveBeenCalled();
      expect(listEnvs).toHaveBeenCalled();
      expect(payload.EnvList).toEqual([{ EnvId: "env-fallback" }]);
    });

    it("guides the caller to enable CloudBase when the account is not initialized", async () => {
      mockGetCachedEnvId.mockReturnValue(null);
      const userNotExist = () => new Error("[DescribeEnvs] user not exist");
      const commonServiceCall = vi.fn((options: { Action: string }) =>
        options.Action === "CheckTcbService"
          ? Promise.resolve({ Initialized: false })
          : Promise.reject(userNotExist()),
      );
      const listEnvs = vi.fn().mockRejectedValue(userNotExist());
      const describeEnvInfo = vi.fn();
      mockGetCloudBaseManager.mockResolvedValue({
        commonService: vi.fn(() => ({ call: commonServiceCall })),
        env: { listEnvs, describeEnvInfo },
      });

      const { tools } = createMockServer("TestIDE", undefined, {});
      const result = await tools.queryEnv.handler({ action: "list" });
      const text = result.content[0].text;

      expect(text).toContain("还没有开通云开发");
      expect(text).toContain("https://tcb.cloud.tencent.com/dev");
      expect(text).not.toContain("指定的环境不存在或无法访问");
    });

    it("guides the caller to an env-scoped credential when CloudBase is enabled", async () => {
      mockGetCachedEnvId.mockReturnValue(null);
      const userNotExist = () => new Error("[DescribeEnvs] user not exist");
      const commonServiceCall = vi.fn((options: { Action: string }) =>
        options.Action === "CheckTcbService"
          ? Promise.resolve({ Initialized: true })
          : Promise.reject(userNotExist()),
      );
      const listEnvs = vi.fn().mockRejectedValue(userNotExist());
      mockGetCloudBaseManager.mockResolvedValue({
        commonService: vi.fn(() => ({ call: commonServiceCall })),
        env: { listEnvs, describeEnvInfo: vi.fn() },
      });

      const { tools } = createMockServer("TestIDE", undefined, {});
      const result = await tools.queryEnv.handler({ action: "list" });
      const text = result.content[0].text;

      expect(text).toContain("云开发已开通");
      expect(text).toContain("带上 envId");
      expect(text).not.toContain("还没有开通云开发");
    });

    it("keeps both troubleshooting paths when the service probe fails", async () => {
      mockGetCachedEnvId.mockReturnValue(null);
      const userNotExist = () => new Error("[DescribeEnvs] user not exist");
      const commonServiceCall = vi.fn((options: { Action: string }) =>
        options.Action === "CheckTcbService"
          ? Promise.reject(new Error("CheckTcbService denied"))
          : Promise.reject(userNotExist()),
      );
      const listEnvs = vi.fn().mockRejectedValue(userNotExist());
      mockGetCloudBaseManager.mockResolvedValue({
        commonService: vi.fn(() => ({ call: commonServiceCall })),
        env: { listEnvs, describeEnvInfo: vi.fn() },
      });

      const { tools } = createMockServer("TestIDE", undefined, {});
      const result = await tools.queryEnv.handler({ action: "list" });
      const text = result.content[0].text;

      expect(text).toContain("暂时无法确认");
      expect(text).toContain("https://tcb.cloud.tencent.com/dev");
    });

    it("probes service state in the region used by the environment query", async () => {
      mockGetCachedEnvId.mockReturnValue(null);
      const userNotExist = () => new Error("[DescribeEnvs] user not exist");
      const commonServiceCall = vi.fn((options: { Action: string }) =>
        options.Action === "CheckTcbService"
          ? Promise.resolve({ Initialized: false })
          : Promise.reject(userNotExist()),
      );
      const listEnvs = vi.fn().mockRejectedValue(userNotExist());
      mockGetCloudBaseManager.mockResolvedValue({
        commonService: vi.fn(() => ({ call: commonServiceCall })),
        env: { listEnvs, describeEnvInfo: vi.fn() },
      });

      const { tools } = createMockServer("TestIDE", undefined, {});
      await tools.queryEnv.handler({ action: "list", region: "ap-singapore" });

      const queriedRegions = mockGetCloudBaseManager.mock.calls.map(
        (call) => (call[0] as any)?.cloudBaseOptions?.region,
      );
      expect(queriedRegions).toContain("ap-singapore");
      expect(queriedRegions.filter((region) => region === "ap-singapore").length).toBeGreaterThanOrEqual(2);
      expect(commonServiceCall).toHaveBeenCalledWith(
        expect.objectContaining({ Action: "CheckTcbService" }),
      );
    });

    it("points intl accounts at the intl console when CloudBase is not enabled", async () => {
      mockGetCachedEnvId.mockReturnValue(null);
      const userNotExist = () => new Error("[DescribeEnvs] user not exist");
      const commonServiceCall = vi.fn((options: { Action: string }) =>
        options.Action === "CheckTcbService"
          ? Promise.resolve({ Initialized: false })
          : Promise.reject(userNotExist()),
      );
      const listEnvs = vi.fn().mockRejectedValue(userNotExist());
      mockGetCloudBaseManager.mockResolvedValue({
        commonService: vi.fn(() => ({ call: commonServiceCall })),
        env: { listEnvs, describeEnvInfo: vi.fn() },
      });

      const { tools } = createMockServer("TestIDE", undefined, { site: "intl" });
      const result = await tools.queryEnv.handler({ action: "list" });
      const text = result.content[0].text;

      expect(text).toContain("https://tcb.tencentcloud.com/dev");
      expect(text).not.toContain("https://tcb.cloud.tencent.com/dev");
    });

    it("keeps the original error when the degraded DescribeEnvInfo also fails", async () => {
      mockGetCachedEnvId.mockReturnValue("env-bound");
      const describeEnvInfo = vi.fn().mockRejectedValue(new Error("DescribeEnvInfo denied"));
      const commonServiceCall = vi.fn().mockRejectedValue(rejection());
      const listEnvs = vi.fn().mockRejectedValue(new Error("listEnvs denied"));
      mockGetCloudBaseManager.mockResolvedValue({
        commonService: vi.fn(() => ({ call: commonServiceCall })),
        env: { listEnvs, describeEnvInfo },
      });

      const { tools } = createMockServer();
      const result = await tools.queryEnv.handler({ action: "list" });

      expect(describeEnvInfo).toHaveBeenCalledWith({ EnvId: "env-bound" });
      expect(listEnvs).toHaveBeenCalled();
      expect(result.isError).toBe(true);
    });
  });

  it("queryEnv(info) should preserve detailed fields such as PackageId", async () => {
    const getEnvInfo = vi.fn().mockResolvedValue({
      EnvInfo: {
        EnvId: "env-test",
        Alias: "bound",
        PackageId: "baas_personal",
        PackageName: "个人版",
        PostgreSQL: [],
        Meta: [],
        Storages: [{ Bucket: "bucket-1" }],
      },
    });
    const commonServiceCall = vi.fn().mockResolvedValue({
      EnvBillingInfoList: [
        {
          EnvId: "env-test",
          ExpireTime: "2026-12-31 00:00:00",
          PayMode: "PREPAYMENT",
          IsAutoRenew: true,
        },
      ],
    });
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        getEnvInfo,
      },
      commonService: vi.fn(() => ({
        call: commonServiceCall,
      })),
    });

    const { tools } = createMockServer();
    const payload = JSON.parse((await tools.queryEnv.handler({ action: "info" })).content[0].text);

    expect(payload).toMatchObject({
      EnvInfo: {
        EnvId: "env-test",
        PackageId: "baas_personal",
        PackageName: "个人版",
        BillingInfo: {
          ExpireTime: "2026-12-31 00:00:00",
          PayMode: "PREPAYMENT",
          IsAutoRenew: true,
        },
      },
    });
    expect(payload.EnvInfo.Storages).toEqual([{ Bucket: "bucket-1" }]);
    // Storages alone must NOT imply NoSQL (flexdb); CreateEnv treats them separately.
    expect(payload.EnvInfo.RuntimeBackends).toEqual({
      postgresql: false,
      nosql: false,
      mysql: false,
    });
    expect(commonServiceCall).toHaveBeenCalledWith({
      Action: "DescribeBillingInfo",
      Param: {
        EnvId: "env-test",
      },
    });
  });

  it("queryEnv(info) should project staticDomainRouteEnabled without rewriting StaticDomain", async () => {
    const describeHttpServiceRoute = vi.fn().mockResolvedValue({
      Domains: [
        {
          Domain: "env-test.tcloudbaseapp.com",
          IsDefault: true,
          Routes: [
            {
              Path: "/",
              Enable: false,
              UpstreamResourceType: "STATIC_STORE",
              UpstreamResourceName: "staticstore",
            },
          ],
        },
      ],
    });
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        getEnvInfo: vi.fn().mockResolvedValue({
          EnvInfo: {
            EnvId: "env-test",
            StaticStorages: [
              {
                StaticDomain: "env-test.tcloudbaseapp.com",
                Bucket: "hosting-bucket",
              },
            ],
          },
        }),
        describeHttpServiceRoute,
      },
      commonService: vi.fn(() => ({
        call: vi.fn().mockResolvedValue({}),
      })),
    });

    const { tools } = createMockServer();
    const payload = JSON.parse(
      (
        await tools.queryEnv.handler({ action: "info", envId: "env-test" })
      ).content[0].text,
    );

    expect(payload.EnvInfo.StaticStorages[0].StaticDomain).toBe(
      "env-test.tcloudbaseapp.com",
    );
    expect(payload.EnvInfo.StaticStorages[0].staticDomainRouteEnabled).toBe(
      false,
    );
    expect(payload.EnvInfo.staticDomainRouteEnabled).toBe(false);
    expect(payload.EnvInfo.accessUrlReachable).toBe(false);
    expect(payload.EnvInfo.routeDisabled).toBe(true);
    expect(payload.EnvInfo.disabledAccessUrls).toEqual([
      "https://env-test.tcloudbaseapp.com/",
    ]);
    expect(describeHttpServiceRoute).toHaveBeenCalledWith({
      EnvId: "env-test",
      Limit: 1000,
    });
  });

  it("queryEnv(info) should set staticDomainRouteEnabled=true when default hosting route is enabled", async () => {
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        getEnvInfo: vi.fn().mockResolvedValue({
          EnvInfo: {
            EnvId: "env-test",
            StaticStorages: [
              {
                StaticDomain: "env-test.tcloudbaseapp.com",
                Bucket: "hosting-bucket",
              },
            ],
          },
        }),
        describeHttpServiceRoute: vi.fn().mockResolvedValue({
          Domains: [
            {
              Domain: "env-test.tcloudbaseapp.com",
              IsDefault: true,
              Routes: [
                {
                  Path: "/",
                  Enable: true,
                  UpstreamResourceType: "STATIC_STORE",
                  UpstreamResourceName: "staticstore",
                },
              ],
            },
          ],
        }),
      },
      commonService: vi.fn(() => ({
        call: vi.fn().mockResolvedValue({}),
      })),
    });

    const { tools } = createMockServer();
    const payload = JSON.parse(
      (
        await tools.queryEnv.handler({ action: "info", envId: "env-test" })
      ).content[0].text,
    );

    expect(payload.EnvInfo.StaticStorages[0]).toMatchObject({
      StaticDomain: "env-test.tcloudbaseapp.com",
      staticDomainRouteEnabled: true,
    });
    expect(payload.EnvInfo.staticDomainRouteEnabled).toBe(true);
    expect(payload.EnvInfo.accessUrlReachable).toBe(true);
    expect(payload.EnvInfo.routeDisabled).toBeUndefined();
  });

  it("queryEnv(info) derives RuntimeMode from EnvInfo.profile without a raw DescribeEnvInfo call", async () => {
    const commonServiceCall = vi.fn(async ({ Action }: { Action: string }) => {
      if (Action === "DescribeBillingInfo") {
        return {
          EnvBillingInfoList: [
            {
              EnvId: "env-test",
              ExpireTime: "2026-12-31 00:00:00",
              PayMode: "PREPAYMENT",
              IsAutoRenew: true,
            },
          ],
        };
      }
      return {};
    });

    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        getEnvInfo: vi.fn().mockResolvedValue({
          EnvInfo: {
            EnvId: "env-test",
            PackageId: "baas_personal",
            PostgreSQL: [{ InstanceId: "pg-sdk" }],
            profile: {
              schemaVersion: 1,
              postgres: { enabled: true },
              unknown: [],
            },
          },
        }),
        describeHttpServiceRoute: vi.fn().mockResolvedValue({ Domains: [] }),
      },
      commonService: vi.fn(() => ({ call: commonServiceCall })),
    });

    const { tools } = createMockServer();
    const payload = JSON.parse(
      (
        await tools.queryEnv.handler({ action: "info", envId: "env-test" })
      ).content[0].text,
    );

    expect(commonServiceCall).not.toHaveBeenCalledWith(
      expect.objectContaining({ Action: "DescribeEnvInfo" }),
    );
    expect(payload.EnvInfo.RuntimeMode).toBe("postgresql");
    expect(payload.EnvInfo.RuntimeBackends.postgresql).toBe(true);
    expect(payload.EnvInfo.profile).toMatchObject({
      schemaVersion: 1,
      postgres: { enabled: true },
    });
    expect(payload.EnvInfo.auth).toBe("unknown");
  });

  it("queryEnv(info) publishes EnvInfo.auth from derived Auth.Version only", async () => {
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        getEnvInfo: vi.fn().mockResolvedValue({
          EnvInfo: {
            EnvId: "env-test",
            Auth: { AuthKind: "supabase-auth" },
            PostgreSQL: [{ InstanceName: "pg-1" }],
            Meta: [],
          },
        }),
        describeHttpServiceRoute: vi.fn().mockResolvedValue({ Domains: [] }),
      },
      commonService: vi.fn(() => ({ call: vi.fn().mockResolvedValue({}) })),
    });

    const { tools } = createMockServer();
    const payload = JSON.parse(
      (
        await tools.queryEnv.handler({ action: "info", envId: "env-test" })
      ).content[0].text,
    );

    expect(payload.EnvInfo.auth).toBe("auth_v4");
  });

  it("queryEnv(info) does not coerce an unknown profile to false", async () => {
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        getEnvInfo: vi.fn().mockResolvedValue({
          EnvInfo: {
            EnvId: "env-test",
            profile: {
              schemaVersion: 1,
              postgres: { enabled: false },
              unknown: ["postgres.enabled"],
            },
          },
        }),
        describeHttpServiceRoute: vi.fn().mockResolvedValue({ Domains: [] }),
      },
      commonService: vi.fn(() => ({ call: vi.fn().mockResolvedValue({}) })),
    });

    const { tools } = createMockServer();
    const payload = JSON.parse(
      (
        await tools.queryEnv.handler({ action: "info", envId: "env-test" })
      ).content[0].text,
    );

    expect(payload.EnvInfo.RuntimeMode).toBeUndefined();
    expect(payload.EnvInfo.RuntimeBackends).toBeUndefined();
    expect(payload.EnvInfo.RuntimeBackendsUnknown).toBe(true);
  });

  it("queryEnv(info) keeps SDK StaticStorages when DescribeEnvInfo also returns them", async () => {
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        getEnvInfo: vi.fn().mockResolvedValue({
          EnvInfo: {
            EnvId: "env-test",
            StaticStorages: [
              {
                StaticDomain: "sdk.tcloudbaseapp.com",
                Bucket: "sdk-hosting",
              },
            ],
          },
        }),
        describeHttpServiceRoute: vi.fn().mockResolvedValue({
          Domains: [
            {
              Domain: "sdk.tcloudbaseapp.com",
              IsDefault: true,
              Routes: [
                {
                  Path: "/",
                  Enable: true,
                  UpstreamResourceType: "STATIC_STORE",
                  UpstreamResourceName: "staticstore",
                },
              ],
            },
          ],
        }),
      },
      commonService: vi.fn(() => ({
        call: vi.fn(async ({ Action }: { Action: string }) => {
          if (Action === "DescribeEnvInfo") {
            return {
              EnvInfo: {
                EnvBaseInfo: {
                  StaticStorages: [
                    {
                      StaticDomain: "raw.tcloudbaseapp.com",
                      Bucket: "raw-hosting",
                    },
                  ],
                },
              },
            };
          }
          return {};
        }),
      })),
    });

    const { tools } = createMockServer();
    const payload = JSON.parse(
      (
        await tools.queryEnv.handler({ action: "info", envId: "env-test" })
      ).content[0].text,
    );

    expect(payload.EnvInfo.StaticStorages).toEqual([
      {
        StaticDomain: "sdk.tcloudbaseapp.com",
        Bucket: "sdk-hosting",
        staticDomainRouteEnabled: true,
      },
    ]);
  });

  it("queryEnv(info) treats a pgdoc projection as PG, not a flexdb tenant", async () => {
    const cases: Array<{
      name: string;
      envInfo: Record<string, unknown>;
      nosql: boolean;
      pgdocHint: boolean;
    }> = [
      {
        name: "taken over: projection excluded from nosql, CUSTOM rules flagged",
        envInfo: {
          EnvId: "env-test",
          PostgreSQL: [{ InstanceName: "pg-doc-1", DocumentExt: true }],
          Databases: [{ InstanceId: "pg-doc-1", Status: "RUNNING" }],
        },
        nosql: false,
        pgdocHint: true,
      },
      {
        name: "flag without a matching projection is not taken over",
        envInfo: {
          EnvId: "env-test",
          PostgreSQL: [{ InstanceName: "pg-doc-1", DocumentExt: true }],
          Databases: [{ InstanceId: "tnt-1", Status: "RUNNING" }],
        },
        nosql: true,
        pgdocHint: false,
      },
      {
        name: "no flag keeps the classic shape",
        envInfo: {
          EnvId: "env-test",
          PostgreSQL: [{ InstanceName: "pg-1" }],
          Databases: [{ InstanceId: "tnt-1", Status: "RUNNING" }],
        },
        nosql: true,
        pgdocHint: false,
      },
    ];

    for (const testCase of cases) {
      mockGetCloudBaseManager.mockResolvedValue({
        env: {
          getEnvInfo: vi.fn().mockResolvedValue({ EnvInfo: testCase.envInfo }),
        },
        commonService: vi.fn(() => ({
          call: vi.fn().mockResolvedValue({}),
        })),
      });

      const { tools } = createMockServer();
      const payload = JSON.parse(
        (await tools.queryEnv.handler({ action: "info" })).content[0].text,
      );

      expect(payload.EnvInfo.RuntimeBackends.nosql, testCase.name).toBe(
        testCase.nosql,
      );
      const permissions = String(
        payload.EnvInfo.RuntimeModeHints?.Permissions ?? "",
      );
      expect(permissions.includes("CUSTOM"), testCase.name).toBe(
        testCase.pgdocHint,
      );
    }
  });

  it("queryEnv(info) RuntimeBackends.nosql should require usable Databases InstanceId", async () => {
    const cases: Array<{
      name: string;
      envInfo: Record<string, unknown>;
      expected: { postgresql: boolean; nosql: boolean; mysql: boolean };
      runtimeMode: "postgresql" | "nosql";
    }> = [
      {
        name: "running flexdb",
        envInfo: {
          EnvId: "env-test",
          PostgreSQL: [],
          Meta: [],
          Databases: [{ InstanceId: "tnt-1", Status: "RUNNING" }],
        },
        expected: { postgresql: false, nosql: true, mysql: false },
        runtimeMode: "nosql",
      },
      {
        name: "storages-only must not set nosql",
        envInfo: {
          EnvId: "env-test",
          PostgreSQL: [],
          Meta: [],
          Storages: [{ Bucket: "bucket-only" }],
        },
        expected: { postgresql: false, nosql: false, mysql: false },
        runtimeMode: "nosql",
      },
      {
        name: "empty InstanceId ignored",
        envInfo: {
          EnvId: "env-test",
          PostgreSQL: [],
          Meta: [],
          Databases: [{ InstanceId: "", Status: "RUNNING" }],
          Storages: [{ Bucket: "bucket-1" }],
        },
        expected: { postgresql: false, nosql: false, mysql: false },
        runtimeMode: "nosql",
      },
      {
        name: "non-RUNNING Databases ignored",
        envInfo: {
          EnvId: "env-test",
          PostgreSQL: [],
          Meta: [],
          Databases: [{ InstanceId: "tnt-pending", Status: "CREATING" }],
        },
        expected: { postgresql: false, nosql: false, mysql: false },
        runtimeMode: "nosql",
      },
      {
        name: "PG + flexdb coexist",
        envInfo: {
          EnvId: "env-test",
          PostgreSQL: [{ InstanceId: "pg-1" }],
          Databases: [{ InstanceId: "tnt-1", Status: "RUNNING" }],
          Storages: [{ Bucket: "legacy-bucket" }],
        },
        expected: { postgresql: true, nosql: true, mysql: false },
        runtimeMode: "postgresql",
      },
      {
        name: "PG + storage without flexdb",
        envInfo: {
          EnvId: "env-test",
          PostgreSQL: [{ InstanceId: "pg-1" }],
          Storages: [{ Bucket: "legacy-bucket" }],
        },
        expected: { postgresql: true, nosql: false, mysql: false },
        runtimeMode: "postgresql",
      },
      {
        name: "empty Databases array is nosql=false",
        envInfo: {
          EnvId: "env-test",
          PostgreSQL: [],
          Meta: [],
          Databases: [],
        },
        expected: { postgresql: false, nosql: false, mysql: false },
        runtimeMode: "nosql",
      },
    ];

    for (const testCase of cases) {
      mockGetCloudBaseManager.mockResolvedValue({
        env: {
          getEnvInfo: vi.fn().mockResolvedValue({ EnvInfo: testCase.envInfo }),
        },
        commonService: vi.fn(() => ({
          call: vi.fn().mockResolvedValue({}),
        })),
      });

      const { tools } = createMockServer();
      const payload = JSON.parse(
        (await tools.queryEnv.handler({ action: "info" })).content[0].text,
      );

      expect(payload.EnvInfo.RuntimeBackends, testCase.name).toEqual(
        testCase.expected,
      );
      expect(payload.EnvInfo.RuntimeMode, testCase.name).toBe(
        testCase.runtimeMode,
      );
    }
  });

  it("isUsableNoSqlDatabaseEntry accepts live DescribeEnvs flexdb tnt InstanceIds", () => {
    // Captured 2026-08-05 via tcb DescribeEnvs for this account.
    // ListTables(Tag=<InstanceId>) succeeded for each of these tnt values.
    const liveDatabases = [
      {
        envId: "test-env-0000000000000000",
        entry: {
          InstanceId: "tnt-88yexwqcw",
          Status: "RUNNING",
          Region: "ap-shanghai",
        },
      },
      {
        envId: "test-env-0000000000000000",
        entry: {
          InstanceId: "tnt-n8pjn7tiu",
          Status: "RUNNING",
          Region: "ap-shanghai",
        },
      },
      {
        envId: "test-env-0000000000000000",
        entry: {
          InstanceId: "tnt-0svnxv8c6",
          Status: "RUNNING",
          Region: "ap-shanghai",
        },
      },
    ];

    for (const { envId, entry } of liveDatabases) {
      expect(isUsableNoSqlDatabaseEntry(entry), envId).toBe(true);
    }

    // Negative: stripping Databases (CreateEnv without flexdb) must not count
    // as NoSQL even when Storages remains — storage is unrelated to flexdb.
    expect(isUsableNoSqlDatabaseEntry(undefined)).toBe(false);
    expect(isUsableNoSqlDatabaseEntry({ InstanceId: "", Status: "RUNNING" })).toBe(
      false,
    );
    expect(
      [{}, { Bucket: "6169-test-env-0000000000000000-1251119057" }].some(
        isUsableNoSqlDatabaseEntry,
      ),
    ).toBe(false);
    expect(
      ([] as unknown[]).some(isUsableNoSqlDatabaseEntry),
    ).toBe(false);
  });

  it("queryEnv(info) should prefer explicit envId over cached binding", async () => {
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        getEnvInfo: vi.fn().mockResolvedValue({
          EnvInfo: {
            EnvId: "env-override",
          },
        }),
      },
      commonService: vi.fn(() => ({
        call: vi.fn().mockResolvedValue({
          EnvBillingInfoList: [{ EnvId: "env-override" }],
        }),
      })),
    });

    const { tools } = createMockServer();
    await tools.queryEnv.handler({ action: "info", envId: "env-override" });

    expect(mockGetCloudBaseManager).toHaveBeenCalledWith(
      expect.objectContaining({
        cloudBaseOptions: expect.objectContaining({
          envId: "env-override",
        }),
      }),
    );
  });

  it("queryEnv(domains) should include local development host:port guidance", async () => {
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        getEnvAuthDomains: vi.fn().mockResolvedValue({
          Domains: [
            {
              Id: "domain-1",
              Domain: "localhost:5173",
              Status: "ENABLE",
              Type: "USER",
              CreateTime: "2026-04-08 10:00:00",
            },
          ],
        }),
      },
    });

    const { tools } = createMockServer();
    const payload = JSON.parse((await tools.queryEnv.handler({ action: "domains" })).content[0].text);

    expect(payload).toMatchObject({
      Domains: [{ Id: "domain-1", Domain: "localhost:5173", CreateTime: "2026-04-08 10:00:00", Status: "ENABLE", Type: "USER" }],
      localDevHint: {
        format: "host:port",
        useActualOrigin: true,
        requiredValue: "当前浏览器实际访问 origin 对应的 host:port",
        deriveFrom: ["浏览器地址栏中的当前 origin", "本地 dev server 实际启动输出"],
      },
      localDevStatus: {
        requiresExactCurrentOrigin: true,
        browserUploadReady: false,
        coverageConfirmed: false,
        doNotAssumeConfiguredEntriesAreSufficient: true,
        canAutoDetermineCurrentOrigin: false,
        hasAnyConfiguredLocalEntry: true,
        configuredEntries: ["localhost:5173"],
      },
      next_step_template: {
        tool: "manageEnv",
        action: "addSecurityDomain",
        domains: ["<actual-browser-host>:<actual-browser-port>"],
      },
    });
    expect(payload.Domains[0]).toHaveProperty("Id");
    expect(payload.Domains[0]).toHaveProperty("CreateTime");
  });

  it("queryEnv(domains) should report configured local entries without inferring completeness", async () => {
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        getEnvAuthDomains: vi.fn().mockResolvedValue({
          Domains: [
            { Domain: "127.0.0.1:4173", Status: "ENABLE" },
            { Domain: "localhost:4173", Status: "ENABLE" },
            { Domain: "example.com", Status: "ENABLE" },
          ],
        }),
      },
    });

    const { tools } = createMockServer();
    const payload = JSON.parse((await tools.queryEnv.handler({ action: "domains" })).content[0].text);

    expect(payload.localDevStatus).toMatchObject({
      requiresExactCurrentOrigin: true,
      browserUploadReady: false,
      coverageConfirmed: false,
      doNotAssumeConfiguredEntriesAreSufficient: true,
      canAutoDetermineCurrentOrigin: false,
      hasAnyConfiguredLocalEntry: true,
      configuredEntries: ["127.0.0.1:4173", "localhost:4173"],
    });
    expect(payload.next_step_template).toMatchObject({
      tool: "manageEnv",
      action: "addSecurityDomain",
      domains: ["<actual-browser-host>:<actual-browser-port>"],
    });
  });

  it("queryEnv(domains) should resolve the manager against the requested envId", async () => {
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        getEnvAuthDomains: vi.fn().mockResolvedValue({ Domains: [] }),
      },
    });

    const { tools } = createMockServer();
    await tools.queryEnv.handler({ action: "domains", envId: "env-override" });

    expect(mockGetCloudBaseManager).toHaveBeenCalledWith(
      expect.objectContaining({
        cloudBaseOptions: expect.objectContaining({
          envId: "env-override",
        }),
      }),
    );
  });

  it("queryEnv(list) should report region as ignored under env-scoped credentials", async () => {
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        describeEnvInfo: vi.fn().mockResolvedValue({
          EnvInfo: {
            EnvBaseInfo: {
              EnvId: "env-test",
              Alias: "bound",
              Region: "ap-singapore",
            },
          },
        }),
      },
      commonService: vi.fn(() => ({
        call: vi.fn().mockResolvedValue({ EnvList: [] }),
      })),
    });

    const { server, tools } = createMockServer();
    (server as any).cloudBaseOptions.credentialScope = "env";

    const payload = JSON.parse(
      (await tools.queryEnv.handler({ action: "list", region: "ap-shanghai" })).content[0].text,
    );

    expect(payload.credential_scope).toBe("single_env");
    expect(payload.EnvList).toEqual([
      { EnvId: "env-test", Alias: "bound", Region: "ap-singapore" },
    ]);
    // region 没有参与查询：不得回显成「已按 ap-shanghai 过滤」
    expect(payload.AppliedFilters.region).toBeNull();
    expect(payload.AppliedFilters.currentEnvOnly).toBe(true);
    // query_region 表示结果实际落在哪：pinned 分支要用绑定环境自身的 Region，
    // 而不是凭据/配置默认地域（本例配置是 ap-guangzhou，环境在 ap-singapore）
    expect(payload.query_region).toBe("ap-singapore");
    expect(payload.ignored_params).toEqual([
      {
        name: "region",
        value: "ap-shanghai",
        reason: "环境级凭证为单环境权限，region 不参与查询；结果恒为绑定环境",
      },
    ]);
    expect(payload.scope_note).toContain('已忽略 region="ap-shanghai"');
  });

  it("queryEnv(list) should still report region when account-level credentials apply it", async () => {
    mockGetCloudBaseManager.mockResolvedValue({
      commonService: vi.fn(() => ({
        call: vi.fn().mockResolvedValue({
          EnvList: [{ EnvId: "env-other", Alias: "other", Region: "ap-shanghai" }],
        }),
      })),
      env: { listEnvs: vi.fn() },
    });

    const { tools } = createMockServer();
    const payload = JSON.parse(
      (await tools.queryEnv.handler({ action: "list", region: "ap-shanghai" })).content[0].text,
    );

    expect(payload.credential_scope).toBe("account");
    expect(payload.AppliedFilters.region).toBe("ap-shanghai");
    expect(payload.query_region).toBe("ap-shanghai");
    expect(payload.ignored_params).toBeUndefined();
  });

  it("queryEnv(list) should not report ignored_params when region is absent on the pinned path", async () => {
    process.env.CLOUDBASE_ENV_ID = "env-test";

    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        describeEnvInfo: vi.fn().mockResolvedValue({
          EnvInfo: {
            EnvBaseInfo: { EnvId: "env-test", Alias: "bound", Region: "ap-shanghai" },
          },
        }),
      },
      commonService: vi.fn(() => ({
        call: vi.fn().mockResolvedValue({ EnvList: [] }),
      })),
    });

    const { server, tools } = createMockServer();
    (server as any).cloudBaseOptions.credentialScope = "env";

    const payload = JSON.parse(
      (await tools.queryEnv.handler({ action: "list" })).content[0].text,
    );

    // 没传 region 就没有「被忽略的参数」可说，不能凭空造一条
    expect(payload.ignored_params).toBeUndefined();
    expect(payload.AppliedFilters.region).toBeNull();
    expect(payload.AppliedFilters.currentEnvOnly).toBe(true);
    // pinned 结果就是绑定环境本身，query_region 如实回落到该环境的 Region
    expect(payload.query_region).toBe("ap-shanghai");
  });

  it("queryEnv(list) should keep the pinned env when CLOUDBASE_ENV_ID differs from the bound envId", async () => {
    process.env.CLOUDBASE_ENV_ID = "env-from-var";

    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        describeEnvInfo: vi.fn().mockResolvedValue({
          EnvInfo: {
            EnvBaseInfo: { EnvId: "env-from-var", Alias: "var-bound", Region: "ap-singapore" },
          },
        }),
      },
      commonService: vi.fn(() => ({
        call: vi.fn().mockResolvedValue({ EnvList: [] }),
      })),
    });

    const { server, tools } = createMockServer();
    (server as any).cloudBaseOptions.credentialScope = "env";

    const payload = JSON.parse(
      (await tools.queryEnv.handler({ action: "list", region: "ap-shanghai" })).content[0].text,
    );

    // 过滤必须按真正查询到的 envId（CLOUDBASE_ENV_ID），
    // 否则会把唯一的结果滤掉，回执变成空列表
    expect(payload.EnvList).toEqual([
      { EnvId: "env-from-var", Alias: "var-bound", Region: "ap-singapore" },
    ]);
    expect(payload.TotalCount).toBe(1);
    expect(payload.AppliedFilters.currentEnvOnly).toBe(true);
    expect(payload.query_region).toBe("ap-singapore");
  });

  it("envDomainManagement(create) should return structured polling guidance", async () => {
    const createEnvDomain = vi.fn().mockResolvedValue({
      RequestId: "req-create-domain",
    });
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        createEnvDomain,
      },
    });

    const { tools } = createMockServer();
    const payload = JSON.parse(
      (
        await tools.envDomainManagement.handler({
          action: "create",
          domains: ["integration.example.com"],
        })
      ).content[0].text,
    );

    expect(createEnvDomain).toHaveBeenCalledWith(["integration.example.com"]);
    expect(payload).toMatchObject({
      ok: true,
      code: "DOMAIN_UPDATE_PENDING",
      operation: "create",
      targetDomains: ["integration.example.com"],
      asyncState: "PENDING",
      propagation: {
        requiresPolling: true,
        pollTool: "queryEnv",
        pollAction: "domains",
        pollIntervalSuggestionSeconds: 10,
        timeoutSuggestionSeconds: 300,
      },
      next_step: {
        tool: "queryEnv",
        action: "domains",
        suggested_args: {
          action: "domains",
        },
      },
    });
    expect(payload.message).toContain('轮询 queryEnv(action="domains")');
    expect(payload.message).toContain("勿一次 sleep 满 10 分钟");
  });

  it("envDomainManagement(delete) should return structured polling guidance", async () => {
    const deleteEnvDomain = vi.fn().mockResolvedValue({
      RequestId: "req-delete-domain",
    });
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        deleteEnvDomain,
      },
    });

    const { tools } = createMockServer();
    const payload = JSON.parse(
      (
        await tools.envDomainManagement.handler({
          action: "delete",
          domains: ["integration.example.com"],
        })
      ).content[0].text,
    );

    expect(deleteEnvDomain).toHaveBeenCalledWith(["integration.example.com"]);
    expect(payload).toMatchObject({
      ok: true,
      code: "DOMAIN_DELETE_PENDING",
      operation: "delete",
      targetDomains: ["integration.example.com"],
      asyncState: "PENDING",
      propagation: {
        requiresPolling: true,
        pollTool: "queryEnv",
        pollAction: "domains",
      },
      next_step: {
        tool: "queryEnv",
        action: "domains",
      },
    });
    expect(payload.message).toContain("直到目标域名不再出现");
  });

  it("queryEnv schema should expose usage action and an optional open module filter", async () => {
    const { tools } = createMockServer();
    expect(tools.queryEnv.meta.inputSchema.action.options).toEqual([
      "list",
      "info",
      "domains",
      "usage",
      "metrics",
    ]);
    const schema = tools.queryEnv.meta.inputSchema.type;
    expect(schema.parse(undefined)).toBeUndefined();
    expect(schema.parse(["NewModule"])).toEqual(["NewModule"]);
    expect(schema.safeParse([42]).success).toBe(false);
    expect(schema.unwrap().element.options).toBeUndefined();
  });

  it("queryEnv schema should expose metrics action and metric enum", async () => {
    const { tools } = createMockServer();
    expect(tools.queryEnv.meta.inputSchema.action.options).toContain("metrics");
    expect(tools.queryEnv.meta.inputSchema.metricName.unwrap().options).toEqual([
      ...ENV_METRIC_NAME_VALUES,
    ]);
    expect([...tools.queryEnv.meta.inputSchema.period.unwrap().values]).toEqual([
      ...ENV_METRIC_PERIOD_VALUES,
    ]);
    expect(tools.queryEnv.meta.inputSchema.period.safeParse(60).success).toBe(false);
    const queryEnvDescription = t(tools.queryEnv.meta.description as MessageKey);
    expect(queryEnvDescription).toContain("action=metrics");
    expect(queryEnvDescription).toContain("禁止用 callCloudApi 猜测监控 Action");
  });

  it("queryEnv(usage) should require envId", async () => {
    const { tools } = createMockServer();
    const result = await tools.queryEnv.handler({ action: "usage" });
    expect(result.content[0].text).toContain("envId 为必填参数");
    expect(result.content[0].text).toContain("queryEnv");
    // ⚠️ F7：纯文本失败回执没有 { success: false } 可嗅，必须显式带 isError=true，
    // 否则只看 isError 的客户端会把这次失败当成功。
    expect(result.isError).toBe(true);
  });

  it("queryEnv(usage) should call account circle + credits usage APIs", async () => {
    const describeEnvAccountCircle = vi.fn().mockResolvedValue({
      StartTime: "2026-08-01 00:00:00",
      EndTime: "2026-08-31 23:59:59",
      HistoryTime: [],
      RequestId: "req-circle",
    });
    const describeCreditsUsageDetail = vi.fn().mockResolvedValue({
      Usages: [
        {
          EnvId: "test-env-0000000000000000",
          Module: "SCF",
          CreditsValue: 12,
          DeductValue: 12,
          MetricUsageDetail: [{ MetricName: "Invocations", Value: 3 }],
        },
      ],
      RequestId: "req-usage",
    });
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        describeEnvAccountCircle,
        describeCreditsUsageDetail,
      },
    });

    const { tools } = createMockServer();
    const payload = JSON.parse(
      (
        await tools.queryEnv.handler({
          action: "usage",
          envId: "test-env-0000000000000000",
          type: ["SCF", "COS"],
        })
      ).content[0].text,
    );

    expect(describeEnvAccountCircle).toHaveBeenCalledWith({
      EnvId: "test-env-0000000000000000",
    });
    expect(describeCreditsUsageDetail).toHaveBeenCalledWith({
      EnvId: "test-env-0000000000000000",
      StartDate: "2026-08-01",
      EndDate: "2026-08-31",
      NeedUsageDetails: true,
    });
    expect(payload).toMatchObject({
      EnvId: "test-env-0000000000000000",
      StartDate: "2026-08-01",
      EndDate: "2026-08-31",
      DateSource: "accountCircle",
      // 回执默认不展开四层明细（上游照取，回执裁剪）
      NeedUsageDetails: false,
      Usages: [
        {
          Module: "SCF",
          CreditsValue: 12,
          DeductValue: 12,
          // 默认只到模块层：指标键保留但为空数组
          MetricUsageDetail: [],
        },
      ],
    });
  });

  it("queryEnv(usage) should honor explicit date range", async () => {
    const describeEnvAccountCircle = vi.fn().mockResolvedValue({
      StartTime: "2026-08-01 00:00:00",
      EndTime: "2026-08-31 23:59:59",
    });
    const describeCreditsUsageDetail = vi.fn().mockResolvedValue({
      Usages: [],
      RequestId: "req-usage-2",
    });
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        describeEnvAccountCircle,
        describeCreditsUsageDetail,
      },
    });

    const { tools } = createMockServer();
    const payload = JSON.parse(
      (
        await tools.queryEnv.handler({
          action: "usage",
          envId: "env-test",
          startDate: "2026-07-01",
          endDate: "2026-07-15",
          needUsageDetails: false,
        })
      ).content[0].text,
    );

    expect(describeCreditsUsageDetail).toHaveBeenCalledWith({
      EnvId: "env-test",
      StartDate: "2026-07-01",
      EndDate: "2026-07-15",
      // 上游总要明细：面板柱子和回执 DailyTotals 都靠它
      NeedUsageDetails: true,
    });
    // 回执这一侧仍按参数来（false ⇒ 不展开）
    expect(payload.NeedUsageDetails).toBe(false);
    expect(payload.DateSource).toBe("params");
    expect(payload).not.toHaveProperty("Modules");
  });

  // MCP Apps：`ui://cloudbase/env-credits` 面板靠 `structuredContent` 渲染（见
  // resources/env-credits.ts 的 EnvCreditsPayload），所以这一层必须证明载荷真的随结果返回，
  // 且文本回执逐字不变（不支持 UI 的客户端只看文本）。site/region 由共用解析器决定，
  // 这里不断言它们，避免受本地项目配置影响。
  it("queryEnv(usage) 附带 env-credits 面板载荷，且文本回执不变", async () => {
    const describeEnvAccountCircle = vi.fn().mockResolvedValue({
      StartTime: "2026-08-01 00:00:00",
      EndTime: "2026-08-31 23:59:59",
    });
    const describeCreditsUsageDetail = vi.fn().mockResolvedValue({
      Usages: [
        {
          EnvId: "env-credits",
          Module: "SCF",
          CreditsValue: 12,
          DeductValue: 12,
          MetricUsageDetail: [
            { ValueDetailList: [{ CalcTime: "2026-08-01", CreditsValue: 12 }] },
          ],
        },
      ],
    });
    const describeEnvInfo = vi.fn().mockResolvedValue({
      EnvInfo: {
        EnvBaseInfo: {
          EnvId: "env-credits",
          Alias: "演示环境",
          PackageId: "baas_free",
          Region: "ap-shanghai",
        },
        // 未到期：ExpireTime 在未来，且没有 IsolatedTime
        BillingInfo: { ExpireTime: "2099-01-01 00:00:00" },
      },
    });
    mockGetCloudBaseManager.mockResolvedValue({
      env: { describeEnvAccountCircle, describeCreditsUsageDetail, describeEnvInfo },
    });

    const { tools } = createMockServer();
    const result = await tools.queryEnv.handler({ action: "usage", envId: "env-credits" });

    // 文本回执完全不变
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      EnvId: "env-credits",
      Usages: [{ Module: "SCF", CreditsValue: 12, DeductValue: 12 }],
    });
    expect(describeEnvInfo).toHaveBeenCalledWith({ EnvId: "env-credits" });

    expect(result.structuredContent).toMatchObject({
      env_id: "env-credits",
      env_alias: "演示环境",
      plan: "trial",
      plan_raw: "baas_free",
      credits: { total: 3000, used: 12 },
      modules: [{ module: "SCF", credits_value: 12 }],
      spark: [{ calc_time: "2026-08-01", credits_value: 12 }],
      balance: null,
      // 配额已知、用量未到顶、套餐明确未过期 ⇒ normal（能确认无告警才给 normal）
      branch: "normal",
    });
  });

  // 同一个资源（ui://cloudbase/env-credits）现在承载两个视图，靠载荷里的 kind 分派：
  // metrics 必须真的把载荷带出来，且**文本回执逐字不变**（不支持 UI 的客户端只看文本）。
  it("queryEnv(metrics) 附带指标卡载荷（kind=metrics），且文本回执不变", async () => {
    const describeEnvInfo = vi.fn().mockResolvedValue({
      EnvInfo: {
        EnvBaseInfo: {
          EnvId: "env-metrics",
          Alias: "演示环境",
          PackageId: "baas_free",
          Region: "ap-shanghai",
        },
      },
    });
    const describeCurveData = vi.fn().mockResolvedValue({
      Period: 300,
      NewValues: [0, 1, 2, 3],
      Time: [1760000000, 1760000300, 1760000600, 1760000900],
    });
    mockGetCloudBaseManager.mockResolvedValue({
      env: { describeEnvInfo },
      monitor: { describeCurveData },
    });

    const { tools } = createMockServer();
    const result = await tools.queryEnv.handler({
      action: "metrics",
      envId: "env-metrics",
      metricName: "FunctionError",
    });

    // 文本回执不变：Curve 在文本里仍是原样的 4 个点 + 时间轴
    const receipt = JSON.parse(result.content[0].text);
    expect(receipt).toMatchObject({
      EnvId: "env-metrics",
      MetricName: "FunctionError",
      TimeSource: "defaultLast24h",
      Summary: { sampleCount: 4, max: 3, min: 0, latest: 3, allZero: false },
    });
    expect(receipt.Curve.NewValues).toEqual([0, 1, 2, 3]);
    expect(describeEnvInfo).toHaveBeenCalledWith({ EnvId: "env-metrics" });

    // 载荷：裁剪后的曲线 + 由数据推出的状态，且不带原样的 Curve / Summary
    expect(result.structuredContent).toMatchObject({
      kind: "metrics",
      state: "data",
      metric: "FunctionError",
      env_id: "env-metrics",
      env_alias: "演示环境",
      plan: "trial",
      sample_count: 4,
      latest: 3,
      max: 3,
      avg: 1.5,
      period_seconds: 300,
    });
    expect(result.structuredContent.spark).toHaveLength(4);
    expect(result.structuredContent).not.toHaveProperty("Curve");
    expect(result.structuredContent).not.toHaveProperty("Summary");
  });

  it("queryEnv(metrics) 环境信息拿不到时不挡住载荷：按字段缺失降级、指标与状态照给", async () => {
    const describeCurveData = vi.fn().mockResolvedValue({ NewValues: [0, 0], Time: [1760000000, 1760000300] });
    // 只给 monitor，不给 env.describeEnvInfo ⇒ 身份行降级，但指标数据必须照常进载荷
    mockGetCloudBaseManager.mockResolvedValue({ monitor: { describeCurveData } });

    const { tools } = createMockServer();
    const result = await tools.queryEnv.handler({
      action: "metrics",
      envId: "env-metrics",
      metricName: "EnvQPSAll",
    });

    expect(result.structuredContent).toMatchObject({
      kind: "metrics",
      metric: "EnvQPSAll",
      env_id: "env-metrics",
      env_alias: null,
      plan: null,
      state: "noData",
      sample_count: 2,
    });
  });

  it("queryEnv(usage) 付费套餐的 total 也走配额表（个人版 40000）", async () => {
    const describeEnvAccountCircle = vi.fn().mockResolvedValue({
      StartTime: "2026-08-01 00:00:00",
      EndTime: "2026-08-31 23:59:59",
    });
    const describeCreditsUsageDetail = vi.fn().mockResolvedValue({
      Usages: [{ EnvId: "env-paid", Module: "FLEXDB", CreditsValue: 7, DeductValue: 7 }],
    });
    const describeEnvInfo = vi.fn().mockResolvedValue({
      EnvInfo: {
        EnvBaseInfo: { EnvId: "env-paid", PackageId: "baas_personal", Region: "ap-guangzhou" },
        BillingInfo: { ExpireTime: "2099-01-01 00:00:00" },
      },
    });
    mockGetCloudBaseManager.mockResolvedValue({
      env: { describeEnvAccountCircle, describeCreditsUsageDetail, describeEnvInfo },
    });

    const { tools } = createMockServer();
    const result = await tools.queryEnv.handler({ action: "usage", envId: "env-paid" });

    expect(result.structuredContent).toMatchObject({
      plan: "personal",
      credits: { total: 40000, used: 7 },
      modules: [{ module: "FLEXDB", credits_value: 7 }],
      branch: "normal",
    });
  });

  it("queryEnv(usage) 整周期查询以账单聚合为准，同一份汇总也给到模型", async () => {
    const describeEnvAccountCircle = vi.fn().mockResolvedValue({
      StartTime: "2026-08-01 00:00:00",
      EndTime: "2026-08-31 23:59:59",
    });
    // 分项合计 7，账单说 31,700 —— 差额来自按量与未归到模块的部分，头部必须听账单的
    const describeCreditsUsageDetail = vi.fn().mockResolvedValue({
      Usages: [{ EnvId: "env-billed", Module: "FLEXDB", CreditsValue: 7, DeductValue: 7 }],
    });
    const describeEnvInfo = vi.fn().mockResolvedValue({
      EnvInfo: {
        EnvBaseInfo: { EnvId: "env-billed", PackageId: "baas_personal", Region: "ap-shanghai" },
        BillingInfo: { ExpireTime: "2099-01-01 00:00:00" },
      },
    });
    const billingCall = vi.fn().mockResolvedValue({
      Response: { DeductValue: 31_700, ReportValue: 520.5, PackageDeductValue: 0 },
    });
    mockGetCloudBaseManager.mockResolvedValue({
      env: { describeEnvAccountCircle, describeCreditsUsageDetail, describeEnvInfo },
      commonService: vi.fn(() => ({ call: billingCall })),
    });

    const { tools } = createMockServer();
    const result = await tools.queryEnv.handler({ action: "usage", envId: "env-billed" });

    expect(billingCall).toHaveBeenCalledWith({
      Action: "DescribeCreditsUsage",
      Param: { EnvId: "env-billed", StartDate: "2026-08-01", EndDate: "2026-08-31" },
    });
    expect(result.structuredContent).toMatchObject({
      credits: { total: 40000, used: 31_700, source: "billing", payg: 520.5 },
      branch: "normal",
    });
    // 分模块行仍是明细口径，不跟着头部变
    expect(result.structuredContent).toMatchObject({
      modules: [{ module: "FLEXDB", credits_value: 7 }],
    });
    // 模型拿到的是同一份汇总，不必自己去加那 15 行
    const json = JSON.parse(result.content[0].text);
    expect(json.Credits).toEqual({ total: 40000, used: 31_700, source: "billing", payg: 520.5 });
  });

  it("queryEnv(usage) filters module rows and trends locally while keeping the environment bill", async () => {
    const describeEnvAccountCircle = vi.fn().mockResolvedValue({
      StartTime: "2026-08-01 00:00:00",
      EndTime: "2026-08-31 23:59:59",
    });
    const describeCreditsUsageDetail = vi.fn().mockResolvedValue({
      Usages: [
        { Module: "SCF", CreditsValue: 12, DeductValue: 12 },
        {
          Module: "NewModule",
          CreditsValue: 30,
          DeductValue: 20,
          MetricUsageDetail: [{ ValueDetailList: [{ CalcTime: "2026-08-10", CreditsValue: 30 }] }],
        },
      ],
    });
    const describeEnvInfo = vi.fn().mockResolvedValue({
      EnvInfo: { EnvBaseInfo: { PackageId: "baas_personal", Region: "ap-shanghai" } },
    });
    const billingCall = vi.fn().mockResolvedValue({ DeductValue: 40000 });
    mockGetCloudBaseManager.mockResolvedValue({
      env: { describeEnvAccountCircle, describeCreditsUsageDetail, describeEnvInfo },
      commonService: vi.fn(() => ({ call: billingCall })),
    });

    const { tools } = createMockServer();
    const query = { action: "usage", envId: "env-filtered" };
    const result = await tools.queryEnv.handler({ ...query, type: [" NewModule ", "", "NewModule"] });
    const payload = JSON.parse(result.content[0].text);

    expect(describeCreditsUsageDetail).toHaveBeenCalledWith({
      EnvId: "env-filtered", StartDate: "2026-08-01", EndDate: "2026-08-31", NeedUsageDetails: true,
    });
    expect(billingCall).toHaveBeenCalledTimes(1);
    expect(payload).not.toHaveProperty("Modules");
    expect(payload.Usages.map(({ Module }: { Module: string }) => Module)).toEqual(["NewModule"]);
    expect(payload.Credits).toEqual({ total: 40000, used: 40000, source: "billing" });
    expect(payload.DailyTotals).toHaveLength(1);
    expect(result.structuredContent).toMatchObject({
      modules_filtered: true,
      credits: payload.Credits,
      modules: [{ module: "NewModule", credits_value: 30 }],
      spark: [{ calc_time: "2026-08-10", credits_value: 30 }],
    });

    const unmatched = await tools.queryEnv.handler({ ...query, type: ["unknown"] });
    expect(JSON.parse(unmatched.content[0].text)).toMatchObject({ Usages: [], Credits: payload.Credits, Message: expect.any(String) });
    expect(unmatched.structuredContent).not.toHaveProperty("modules");

    const all = await tools.queryEnv.handler({ ...query, type: [" "] });
    expect(JSON.parse(all.content[0].text).Usages.map(({ Module }: { Module: string }) => Module)).toEqual(["SCF", "NewModule"]);
    expect(all.structuredContent).not.toHaveProperty("modules_filtered");
  });

  it("queryEnv(usage) reports older endpoints that require Modules with the request ID", async () => {
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        describeEnvAccountCircle: vi.fn().mockResolvedValue({
          StartTime: "2026-08-01 00:00:00",
          EndTime: "2026-08-31 23:59:59",
        }),
        describeCreditsUsageDetail: vi.fn().mockRejectedValue(Object.assign(new Error("Modules is required"), {
          code: "MissingParameter",
          requestId: "older-endpoint",
        })),
      },
    });
    const { tools } = createMockServer();
    const result = await tools.queryEnv.handler({ action: "usage", envId: "env-test" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("MissingParameter (RequestId: older-endpoint)");
    expect(result.content[0].text).toContain("省略 Modules");
  });

  it("queryEnv(usage) 环境信息取不到时逐字段降级，文本回执照常返回", async () => {
    const describeEnvAccountCircle = vi.fn().mockResolvedValue({
      StartTime: "2026-08-01 00:00:00",
      EndTime: "2026-08-31 23:59:59",
    });
    const describeCreditsUsageDetail = vi.fn().mockResolvedValue({
      Usages: [{ EnvId: "env-degraded", Module: "SCF", CreditsValue: 3, DeductValue: 3 }],
    });
    const describeEnvInfo = vi.fn().mockRejectedValue(new Error("DescribeEnvInfo denied"));
    mockGetCloudBaseManager.mockResolvedValue({
      env: { describeEnvAccountCircle, describeCreditsUsageDetail, describeEnvInfo },
    });

    const { tools } = createMockServer();
    const result = await tools.queryEnv.handler({ action: "usage", envId: "env-degraded" });

    expect(result.content[0].text).toContain("env-degraded");
    expect(result.structuredContent).toMatchObject({
      env_id: "env-degraded",
      env_alias: null,
      plan: null,
      plan_raw: null,
      balance: null,
      branch: "unknown",
      // plan 认不出来 ⇒ 不给 total（不拿默认配额兜底），但这次真的读到的 used 照给
      credits: { used: 3 },
    });
    expect(result.structuredContent.credits).not.toHaveProperty("total");
  });

  it("queryEnv(metrics) should require envId and metricName", async () => {
    const { tools } = createMockServer();
    const missingEnv = await tools.queryEnv.handler({ action: "metrics" });
    expect(missingEnv.content[0].text).toContain("envId 为必填参数");
    expect(missingEnv.content[0].text).toContain("queryEnv");

    const missingMetric = await tools.queryEnv.handler({
      action: "metrics",
      envId: "env-test",
    });
    expect(missingMetric.content[0].text).toContain("metricName 为必填参数");
  });

  it("queryEnv should guide on parameters (not auth) when the API reports an invalid parameter", async () => {
    mockGetCloudBaseManager.mockResolvedValue({
      monitor: {
        describeCurveData: vi.fn().mockRejectedValue(
          new Error(
            "[DescribeCurveData] InvalidParameterValue: invalid parameter value period=86400 is not supported for the given time range",
          ),
        ),
      },
    });

    const { tools } = createMockServer();
    const text = (
      await tools.queryEnv.handler({
        action: "metrics",
        envId: "env-test",
        metricName: "GatewayTraceEnvQPS",
        startTime: "2026-08-27 00:00:00",
        endTime: "2026-08-28 00:00:00",
        period: 86400,
      })
    ).content[0].text;

    expect(text).toContain("参数错误");
    expect(text).toContain("queryEnv(action=\"metrics\")");
    // 参数类错误不该把 Agent 误导到鉴权方向
    expect(text).not.toContain("认证");
    expect(text).not.toContain("登录");
    expect(text).not.toContain("auth");
  });

  it("queryEnv should keep credential guidance without naming unavailable tools", async () => {
    mockGetCloudBaseManager.mockResolvedValue({
      monitor: {
        describeCurveData: vi
          .fn()
          .mockRejectedValue(new Error("[DescribeCurveData] AuthFailure: token expired")),
      },
    });

    const { tools } = createMockServer();
    const text = (
      await tools.queryEnv.handler({
        action: "metrics",
        envId: "env-test",
        metricName: "GatewayTraceEnvQPS",
      })
    ).content[0].text;

    expect(text).toContain("临时密钥已过期");
    expect(text).toContain("重新授权");
    // Hosted remote mode does not register auth; the message must not point at it.
    expect(text).not.toContain("auth(action=");
  });

  it("queryEnv(metrics) should call monitor.describeCurveData and summarize the curve", async () => {
    const describeCurveData = vi.fn().mockResolvedValue({
      StartTime: "2026-08-16 16:00:00",
      EndTime: "2026-08-17 16:00:00",
      MetricName: "FunctionInvocation",
      Period: 300,
      Values: [0, 12, 3],
      Time: [1786900000, 1786900300, 1786900600],
      NewValues: [0, 12, 3],
      Statistics: "sum",
      RequestId: "req-metrics",
    });
    mockGetCloudBaseManager.mockResolvedValue({
      monitor: { describeCurveData },
    });

    const { tools } = createMockServer();
    const payload = JSON.parse(
      (
        await tools.queryEnv.handler({
          action: "metrics",
          envId: "test-env-0000000000000000",
          metricName: "FunctionInvocation",
          startTime: "2026-08-16 16:00:00",
          endTime: "2026-08-17 16:00:00",
          period: 300,
          resourceID: "hello-word-test",
        })
      ).content[0].text,
    );

    expect(describeCurveData).toHaveBeenCalledWith({
      MetricName: "FunctionInvocation",
      StartTime: "2026-08-16 16:00:00",
      EndTime: "2026-08-17 16:00:00",
      Period: 300,
      ResourceID: "hello-word-test",
    });
    expect(payload).toMatchObject({
      EnvId: "test-env-0000000000000000",
      MetricName: "FunctionInvocation",
      TimeSource: "params",
      Period: 300,
      ResourceID: "hello-word-test",
      Summary: {
        sampleCount: 3,
        max: 12,
        min: 0,
        latest: 3,
        peakTimestamp: 1786900300,
        allZero: false,
      },
    });
    expect(payload.Curve.RequestId).toBe("req-metrics");
  });

  it("queryEnv(metrics) should default GatewayTraceEnvQPS resourceID and last 24h range", async () => {
    const describeCurveData = vi.fn().mockResolvedValue({
      MetricName: "GatewayTraceEnvQPS",
      Period: 300,
      Values: [8, 42, 10],
      Time: [1, 2, 3],
      NewValues: [8, 42, 10],
      RequestId: "req-qps",
    });
    mockGetCloudBaseManager.mockResolvedValue({
      monitor: { describeCurveData },
    });

    const { tools } = createMockServer();
    const payload = JSON.parse(
      (
        await tools.queryEnv.handler({
          action: "metrics",
          envId: "env-test",
          metricName: "GatewayTraceEnvQPS",
        })
      ).content[0].text,
    );

    expect(describeCurveData).toHaveBeenCalledWith(
      expect.objectContaining({
        MetricName: "GatewayTraceEnvQPS",
        ResourceID: GATEWAY_ENV_QPS_DEFAULT_RESOURCE_ID,
      }),
    );
    expect(payload.TimeSource).toBe("defaultLast24h");
    expect(payload.Summary.max).toBe(42);
    expect(payload.Summary.allZero).toBe(false);
  });

  it("queryEnv(metrics) should require resourceID for CloudRun metrics", async () => {
    const { tools } = createMockServer();
    const result = await tools.queryEnv.handler({
      action: "metrics",
      envId: "env-test",
      metricName: "TkeCpuUsedService",
    });
    expect(result.content[0].text).toContain("resourceID 为必填");
    expect(result.content[0].text).toContain("TkeCpuUsedService");
  });
});

describe("env usage helpers", () => {
  it("resolveEnvUsageDateRange should derive dates from account circle", () => {
    expect(extractAccountCircleDate("2026-08-01 00:00:00")).toBe("2026-08-01");
    expect(
      resolveEnvUsageDateRange({
        accountCircle: {
          StartTime: "2026-08-01 00:00:00",
          EndTime: "2026-08-31 23:59:59",
        },
      }),
    ).toEqual({
      startDate: "2026-08-01",
      endDate: "2026-08-31",
      dateSource: "accountCircle",
    });
  });
});

describe("env metrics helpers", () => {
  it("resolveEnvMetricName should accept catalog names and reject unknowns", () => {
    expect(resolveEnvMetricName("FunctionInvocation")).toBe("FunctionInvocation");
    expect(() => resolveEnvMetricName(undefined)).toThrow(/metricName 为必填/);
    expect(() => resolveEnvMetricName("GetMonitorData")).toThrow(/无效的 metricName/);
  });

  it("resolveEnvMetricPeriod should allow SDK periods only", () => {
    expect(resolveEnvMetricPeriod(undefined)).toBeUndefined();
    expect(resolveEnvMetricPeriod(300)).toBe(300);
    expect(resolveEnvMetricPeriod("3600")).toBe(3600);
    expect(() => resolveEnvMetricPeriod(60)).toThrow(/period 仅支持/);
  });

  it("resolveEnvMetricTimeRange should default to last 24h and validate pairs", () => {
    const now = new Date("2026-08-17T16:00:00");
    expect(resolveEnvMetricTimeRange({ now })).toEqual({
      startTime: formatEnvMetricTime(new Date(now.getTime() - 24 * 60 * 60 * 1000)),
      endTime: formatEnvMetricTime(now),
      timeSource: "defaultLast24h",
    });
    expect(
      resolveEnvMetricTimeRange({
        startTime: "2026-08-16 10:00:00",
        endTime: "2026-08-16 12:00:00",
      }),
    ).toEqual({
      startTime: "2026-08-16 10:00:00",
      endTime: "2026-08-16 12:00:00",
      timeSource: "params",
    });
    expect(() =>
      resolveEnvMetricTimeRange({ startTime: "2026-08-16 10:00:00" }),
    ).toThrow(/必须同时提供/);
    expect(() =>
      resolveEnvMetricTimeRange({
        startTime: "2026-08-16",
        endTime: "2026-08-17",
      }),
    ).toThrow(/YYYY-MM-DD HH:mm:ss/);
    expect(() =>
      resolveEnvMetricTimeRange({
        startTime: "2026-08-16 10:00:00",
        endTime: "2026-08-16 10:03:00",
      }),
    ).toThrow(/至少五分钟/);
  });

  it("resolveEnvMetricResourceId should fill gateway QPS and require CloudRun service name", () => {
    expect(resolveEnvMetricResourceId("GatewayTraceEnvQPS")).toBe(
      GATEWAY_ENV_QPS_DEFAULT_RESOURCE_ID,
    );
    expect(resolveEnvMetricResourceId("FunctionInvocation")).toBeUndefined();
    expect(resolveEnvMetricResourceId("FunctionInvocation", "hello")).toBe("hello");
    expect(() => resolveEnvMetricResourceId("TkeQPSService")).toThrow(/resourceID 为必填/);
  });

  it("summarizeEnvMetricCurve should report peak and all-zero invocation", () => {
    expect(
      summarizeEnvMetricCurve({
        Values: [0, 0, 0],
        NewValues: [0, 0, 0],
        Time: [1, 2, 3],
      }),
    ).toMatchObject({
      sampleCount: 3,
      max: 0,
      allZero: true,
    });
    expect(
      summarizeEnvMetricCurve({
        Values: [1, 9, 4],
        NewValues: [1.5, 9.2, 4.1],
        Time: [10, 20, 30],
      }),
    ).toMatchObject({
      max: 9.2,
      peakTimestamp: 20,
      allZero: false,
    });
  });
});

describe("manageEnv", () => {
  beforeEach(() => {
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
      envId: "env-test",
      token: "token",
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("listPackages should return package list", async () => {
    const describeBaasPackageList = vi.fn().mockResolvedValue({
      PackageList: [
        {
          PackageName: "baas_personal",
          PackageTitle: "个人版",
          PackageType: "default",
          UnitPrice: "39.9",
        },
        {
          PackageName: "baas_pf_standard",
          PackageTitle: "标准版",
          PackageType: "basic",
          UnitPrice: "199",
        },
        // 旧版套餐：出现在接口返回里，但不在新购 / 新建菜单中，应被白名单滤掉
        {
          PackageName: "starter",
          PackageTitle: "入门版",
          PackageType: "default",
          UnitPrice: "99",
        },
        {
          PackageName: "baas_team",
          PackageTitle: "团队版",
          PackageType: "default",
          UnitPrice: "999",
        },
      ],
    });
    mockGetCloudBaseManager.mockResolvedValue({
      env: { describeBaasPackageList },
    } as any);

    const { tools } = createMockServer();
    const payload = JSON.parse(
      (await tools.manageEnv.handler({ action: "listPackages" })).content[0].text,
    );

    expect(describeBaasPackageList).toHaveBeenCalledWith({
      TargetAction: "new",
      Source: "qcloud",
      PackageTypeList: ["default", "basic", "trial"],
    });
    expect(payload).toMatchObject({
      ok: true,
      code: "PACKAGE_LIST",
      packages: expect.any(Array),
    });
    // 只保留新购 / 新建菜单里可选的档位（见 LISTABLE_PACKAGE_IDS），旧版族整族滤掉
    expect(payload.packages.map((p: { PackageName: string }) => p.PackageName)).toEqual([
      "baas_personal",
      "baas_pf_standard",
    ]);
  });

  it("listPackages should surface BillTags failures clearly", async () => {
    const describeBaasPackageList = vi.fn().mockRejectedValue(new Error("find billTags error"));
    mockGetCloudBaseManager.mockResolvedValue({
      env: { describeBaasPackageList },
    } as any);

    const { tools } = createMockServer();
    const payload = JSON.parse(
      (await tools.manageEnv.handler({ action: "listPackages" })).content[0].text,
    );

    expect(payload).toMatchObject({
      ok: false,
      code: "PACKAGE_LIST_FAILED",
    });
    expect(payload.message).toContain("BillTags");
    expect(payload.message).toContain("baas_personal");
  });

  it("addSecurityDomain should call createEnvDomain and return polling guidance", async () => {
    const createEnvDomain = vi.fn().mockResolvedValue({
      RequestId: "req-manageenv-add-domain",
    });
    mockGetCloudBaseManager.mockResolvedValue({
      env: { createEnvDomain },
    } as any);

    const { tools } = createMockServer();
    const payload = JSON.parse(
      (
        await tools.manageEnv.handler({
          action: "addSecurityDomain",
          domains: ["localhost:5173"],
        })
      ).content[0].text,
    );

    expect(createEnvDomain).toHaveBeenCalledWith(["localhost:5173"]);
    expect(payload).toMatchObject({
      ok: true,
      code: "DOMAIN_UPDATE_PENDING",
      operation: "create",
      targetDomains: ["localhost:5173"],
      propagation: {
        requiresPolling: true,
        pollTool: "queryEnv",
        pollAction: "domains",
      },
    });
  });

  it("removeSecurityDomain should call deleteEnvDomain and return polling guidance", async () => {
    const deleteEnvDomain = vi.fn().mockResolvedValue({
      RequestId: "req-manageenv-remove-domain",
    });
    mockGetCloudBaseManager.mockResolvedValue({
      env: { deleteEnvDomain },
    } as any);

    const { tools } = createMockServer();
    const payload = JSON.parse(
      (
        await tools.manageEnv.handler({
          action: "removeSecurityDomain",
          domains: ["localhost:5173"],
        })
      ).content[0].text,
    );

    expect(deleteEnvDomain).toHaveBeenCalledWith(["localhost:5173"]);
    expect(payload).toMatchObject({
      ok: true,
      code: "DOMAIN_DELETE_PENDING",
      operation: "delete",
      targetDomains: ["localhost:5173"],
      propagation: {
        requiresPolling: true,
        pollTool: "queryEnv",
        pollAction: "domains",
      },
    });
  });

  it("addSecurityDomain should require domains parameter", async () => {
    mockGetCloudBaseManager.mockResolvedValue({
      env: { createEnvDomain: vi.fn() },
    } as any);

    const { tools } = createMockServer();
    const payload = JSON.parse(
      (
        await tools.manageEnv.handler({
          action: "addSecurityDomain",
        })
      ).content[0].text,
    );

    expect(payload).toMatchObject({ ok: false });
    expect(payload.message).toContain("domains");
    expect(payload.message).toContain('queryEnv(action="domains")');
  });

  it("create should require confirm before execution", async () => {
    const createEnv = vi.fn();
    mockGetCloudBaseManager.mockResolvedValue({
      env: { createEnv },
    } as any);

    const { tools } = createMockServer();
    const payload = JSON.parse(
      (
        await tools.manageEnv.handler({
          action: "create",
          alias: "my-env",
          packageId: "baas_personal",
        })
      ).content[0].text,
    );

    expect(createEnv).not.toHaveBeenCalled();
    expect(payload).toMatchObject({
      ok: false,
      code: "CONFIRM_REQUIRED",
    });
    expect(payload.message).toContain("确认");
    expect(payload.message).toContain("storage, function, postgresql");
    // 未显式传 region 时，摘要回显会话地域（mock server 的 cloudBaseOptions.region）
    expect(payload.message).toContain("地域: ap-guangzhou");
    expect(payload.message).toContain("按 X-TC-Region 语义生效");
    // 未显式指定地域时不应出现「二次调用需重复带 region」的提示
    expect(payload.message).not.toContain("本次已显式指定地域");
    expect(payload.next_step).toMatchObject({
      region: "ap-guangzhou",
      regionSource: "session",
    });
    expect(payload.next_step.requiredParams).not.toContain("region");
    // 询价失败时应降级，仍返回 confirm 并暴露 pricing.inquiryFailed
    expect(payload.pricing?.inquiryFailed).toBe(true);
    expect(payload.release_method?.method).toBe("手动销毁");
    // 对照控制台购买页的多段披露
    expect(payload.message).toContain("资源清单");
    expect(payload.message).toContain("云数据库 / 云函数 / 云存储 / 静态托管 / 身份认证");
    expect(payload.message).toContain("计费项");
    expect(payload.message).toContain("数据库容量/调用");
    expect(payload.message).toContain("计费方式");
    expect(payload.message).toContain("资源释放方式");
    expect(payload.message).toContain("我已知晓");
    expect(payload.message).toContain(
      "https://cloud.tencent.com/document/product/876/39093",
    );
    expect(payload.message).toContain(
      "https://cloud.tencent.com/document/product/876/120713",
    );
    expect(payload.message).toContain(
      "https://cloud.tencent.com/document/product/876/127357",
    );
    expect(payload.message).toContain(
      "https://cloud.tencent.com/document/product/555/9618",
    );
    expect(payload.doc_links).toMatchObject({
      package: expect.stringContaining("cloud.tencent.com"),
      billingItems: expect.stringContaining("cloud.tencent.com"),
      resourcePointPrice: expect.stringContaining("cloud.tencent.com"),
      prepayExpiry: expect.stringContaining("cloud.tencent.com"),
    });
    expect(payload.confirmation_acknowledgement).toMatchObject({
      required: true,
      text: expect.stringContaining("我已知晓"),
    });
    expect(payload.release_method?.detail).toContain("资源释放方式");
  });

  it("create 摘要的地域与「会话 manager 使用的地域」同口径", async () => {
    // 回归保护：resolvePricingRegion 曾硬编码 ap-shanghai，于是国际站会话的确认页展示
    // ap-shanghai、实际环境却创建在 ap-singapore（b453f0a5e 修的就是这个）。
    // 它必须是 resolveSiteAndRegion 的同口径，而不是某个字面量 —— 否则「确认页说的地域」
    // 与「实际创建的地域」会不一致。
    //
    // 分工：单点场景（TCB_SITE=intl → ap-singapore 的字面量）已由
    // 「create preview falls back to the resolved site region when the session has no region」
    // 与 utils/site-map.test.ts 钉住；这里补的是**形状矩阵** —— 保证四个输入形状
    // 用的是同一个口径，防止有人对某个形状特判（比如又写回一个字面量默认值）。
    const cases = [
      { label: "仅会话 envId（默认站点）", options: { envId: "env-test" } },
      { label: "site=intl 且无 region", options: { envId: "env-test", site: "intl" } },
      { label: "site=domestic 且无 region", options: { envId: "env-test", site: "domestic" } },
      { label: "显式 region 优先于站点默认", options: { envId: "env-test", region: "ap-guangzhou" } },
    ];

    for (const testCase of cases) {
      vi.clearAllMocks();
      mockPeekLoginState.mockResolvedValue({
        secretId: "sid",
        secretKey: "skey",
        envId: "env-test",
        token: "token",
      });
      mockGetCloudBaseManager.mockResolvedValue({ env: { createEnv: vi.fn() } } as any);

      const { tools } = createMockServer("TestIDE", undefined, testCase.options);
      const payload = JSON.parse(
        (
          await tools.manageEnv.handler({
            action: "create",
            alias: "my-env",
            packageId: "baas_personal",
          })
        ).content[0].text,
      );

      const expected = resolveSiteAndRegion(testCase.options).region;
      expect({
        label: testCase.label,
        region: payload.next_step?.region,
        hasRegionInMessage: payload.message?.includes(`地域: ${expected}`),
      }).toMatchObject({
        label: testCase.label,
        region: expected,
        hasRegionInMessage: true,
      });
    }
  });

  it("create should apply an explicit region via the request context, not the CreateEnv body", async () => {
    const createEnv = vi.fn().mockResolvedValue({ EnvId: "env-new" });
    const describeBillingInfo = vi.fn().mockResolvedValue({
      EnvBillingInfoList: [{ EnvId: "env-new", Region: "ap-singapore" }],
    });
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        createEnv,
        describeBillingInfo,
        describeBaasPackageList: vi.fn().mockResolvedValue({ PackageList: [] }),
      },
    } as any);

    const { tools } = createMockServer();

    // 1) 确认前：摘要回显地域，并要求二次调用带上同一个 region
    const preview = JSON.parse(
      (
        await tools.manageEnv.handler({
          action: "create",
          alias: "my-env",
          packageId: "baas_personal",
          region: "ap-singapore",
        })
      ).content[0].text,
    );
    expect(preview).toMatchObject({ ok: false, code: "CONFIRM_REQUIRED" });
    expect(preview.message).toContain("地域: ap-singapore");
    expect(preview.message).toContain("本次已显式指定地域");
    expect(preview.next_step).toMatchObject({
      region: "ap-singapore",
      regionSource: "explicit",
    });
    expect(preview.next_step.requiredParams).toContain("region");

    // 2) 确认后：manager 必须按显式地域重建（X-TC-Region 上下文），CreateEnv 请求体不含 Region
    const created = JSON.parse(
      (
        await tools.manageEnv.handler({
          action: "create",
          alias: "my-env",
          packageId: "baas_personal",
          region: "ap-singapore",
          confirm: "yes",
        })
      ).content[0].text,
    );

    expect(createEnv).toHaveBeenCalledWith({
      Alias: "my-env",
      PackageId: "baas_personal",
      Resources: ["storage", "function", "postgresql"],
      Period: 1,
    });
    expect(mockGetCloudBaseManager).toHaveBeenCalledWith(
      expect.objectContaining({
        cloudBaseOptions: expect.objectContaining({ region: "ap-singapore" }),
        requireEnvId: false,
      }),
    );
    expect(created).toMatchObject({
      ok: true,
      code: "ENV_CREATED",
      envId: "env-new",
      region: "ap-singapore",
      regionSource: "explicit",
      verifiedRegion: "ap-singapore",
    });
  });

  it("create should reject externalStorage when resources does not include storage", async () => {
    const createEnv = vi.fn().mockResolvedValue({ EnvId: "env-shared" });
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        createEnv,
        describeBaasPackageList: vi.fn().mockResolvedValue({ PackageList: [] }),
      },
    } as any);

    const { tools } = createMockServer();
    const result = await tools.manageEnv.handler({
      action: "create",
      alias: "shared-env",
      packageId: "baas_personal",
      resources: ["function"],
      externalStorage: {
        bucketName: "shared-cos-1259548930",
        region: "ap-shanghai",
        basePath: "shared-env",
      },
      confirm: "yes",
    });

    expect(createEnv).not.toHaveBeenCalled();
    // 断言到具体报错文案，确保是新增的 resources 校验拦下的，而不是其他错误
    expect(result.content[0].text).toContain("resources 必须包含 storage");
  });

  it("create should pass externalStorage through to CreateEnv as ExternalStorage", async () => {
    const createEnv = vi.fn().mockResolvedValue({ EnvId: "env-shared" });
    const describeBillingInfo = vi.fn().mockResolvedValue({
      EnvBillingInfoList: [{ EnvId: "env-shared", Region: "ap-shanghai" }],
    });
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        createEnv,
        describeBillingInfo,
        describeBaasPackageList: vi.fn().mockResolvedValue({ PackageList: [] }),
      },
    } as any);

    const { tools } = createMockServer();

    // 1) 未确认时，摘要应包含共享桶信息，且不发起创建
    const preview = JSON.parse(
      (
        await tools.manageEnv.handler({
          action: "create",
          alias: "shared-env",
          packageId: "baas_personal",
          externalStorage: {
            bucketName: "shared-cos-1259548930",
            region: "ap-shanghai",
            basePath: "shared-env",
          },
        })
      ).content[0].text,
    );

    expect(createEnv).not.toHaveBeenCalled();
    expect(preview.code).toBe("CONFIRM_REQUIRED");
    expect(preview.message).toContain("shared-cos-1259548930");
    // 二次调用只读本次参数：必须提示重复传入 externalStorage，否则会建成独立桶
    expect(preview.next_step.requiredParams).toContain("externalStorage");
    expect(preview.message).toContain("externalStorage");

    // 2) 确认后，externalStorage 转换为大驼峰 ExternalStorage 透传（Enabled 恒为 true）
    const created = JSON.parse(
      (
        await tools.manageEnv.handler({
          action: "create",
          alias: "shared-env",
          packageId: "baas_personal",
          externalStorage: {
            bucketName: "shared-cos-1259548930",
            region: "ap-shanghai",
            basePath: "shared-env",
          },
          confirm: "yes",
        })
      ).content[0].text,
    );

    expect(createEnv).toHaveBeenCalledWith(
      expect.objectContaining({
        Alias: "shared-env",
        PackageId: "baas_personal",
        ExternalStorage: {
          Enabled: true,
          BucketName: "shared-cos-1259548930",
          Region: "ap-shanghai",
          BasePath: "shared-env",
        },
      }),
    );
    expect(created).toMatchObject({ ok: true, code: "ENV_CREATED", envId: "env-shared" });
  });

  it("create should show free-experience disclosure when packageId hints free tier", async () => {
    const createEnv = vi.fn();
    const describeBaasPackageList = vi.fn().mockResolvedValue({
      PackageList: [
        {
          BillTags: "baas_free_trial",
          PackageName: "baas_free_trial",
          PackageTitle: "免费体验版",
        },
      ],
    });
    const calculatePackageCreatePrice = vi.fn().mockResolvedValue({
      RealTotalCost: 0,
      TotalCost: 0,
      TimeSpan: 1,
      TimeUnit: "mon",
      Currency: "CNY",
    });
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        createEnv,
        describeBaasPackageList,
        calculatePackageCreatePrice,
      },
    } as any);

    const { tools } = createMockServer();
    const payload = JSON.parse(
      (
        await tools.manageEnv.handler({
          action: "create",
          alias: "trial-env",
          packageId: "baas_free_trial",
        })
      ).content[0].text,
    );

    expect(payload.code).toBe("CONFIRM_REQUIRED");
    // 免费版披露：3000 资源点 + 1 个月有效期 + 免费续期
    expect(payload.message).toContain("3000 资源点");
    expect(payload.message).toContain("免费体验版");
    expect(payload.message).toContain("有效期 1 个月");
    expect(payload.message).toContain("免费续期");
    expect(payload.package_info).toEqual({
      packageId: "baas_free_trial",
      packageTitle: "免费体验版",
    });
  });

  it("create should enrich confirm with package title and price when inquiry succeeds", async () => {
    const createEnv = vi.fn();
    const describeBaasPackageList = vi.fn().mockResolvedValue({
      PackageList: [
        {
          BillTags: "baas_personal",
          PackageName: "baas_personal",
          PackageTitle: "个人版",
        },
      ],
    });
    const calculatePackageCreatePrice = vi.fn().mockResolvedValue({
      // 计费接口金额字段单位是「分」（见 env.ts fenToYuan），故 19.9 元 = 1990 分。
      RealTotalCost: 1990,
      TotalCost: 2990,
      Price: 1990,
      TimeSpan: 1,
      TimeUnit: "mon",
      Currency: "CNY",
      Formula: "price=19.9",
    });
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        createEnv,
        describeBaasPackageList,
        calculatePackageCreatePrice,
      },
    } as any);

    const { tools } = createMockServer();
    const payload = JSON.parse(
      (
        await tools.manageEnv.handler({
          action: "create",
          alias: "my-env",
          packageId: "baas_personal",
        })
      ).content[0].text,
    );

    expect(createEnv).not.toHaveBeenCalled();
    expect(payload.code).toBe("CONFIRM_REQUIRED");
    expect(payload.message).toContain("个人版");
    expect(payload.message).toContain("￥19.9");
    expect(payload.message).toContain("释放方式");
    expect(payload.package_info).toEqual({
      packageId: "baas_personal",
      packageTitle: "个人版",
    });
    expect(payload.pricing).toMatchObject({
      realTotalCost: 19.9,
      totalCost: 29.9,
      inquiryRegion: expect.any(String),
    });
    expect(calculatePackageCreatePrice).toHaveBeenCalledWith(
      expect.objectContaining({
        packageId: "baas_personal",
        period: 1,
      }),
    );
  });

  it("create should succeed with confirm=yes and never send Region", async () => {
    const createEnv = vi.fn().mockResolvedValue({
      EnvId: "env-new-123",
    });
    mockGetCloudBaseManager.mockResolvedValue({
      env: { createEnv },
    } as any);

    const { tools } = createMockServer();
    const payload = JSON.parse(
      (
        await tools.manageEnv.handler({
          action: "create",
          alias: "my-env",
          packageId: "baas_personal",
          resources: ["storage", "function", "postgresql"],
          duration: 1,
          confirm: "yes",
        })
      ).content[0].text,
    );

    expect(mockGetCloudBaseManager).toHaveBeenCalledWith(
      expect.objectContaining({ requireEnvId: false }),
    );
    expect(createEnv).toHaveBeenCalledWith({
      Alias: "my-env",
      PackageId: "baas_personal",
      Period: 1,
      Resources: ["storage", "function", "postgresql"],
    });
    expect(createEnv.mock.calls[0][0]).not.toHaveProperty("Region");
    expect(payload).toMatchObject({
      ok: true,
      code: "ENV_CREATED",
      envId: "env-new-123",
      resources: ["storage", "function", "postgresql"],
    });
  });

  it("listPackages should not require a bound envId", async () => {
    const describeBaasPackageList = vi.fn().mockResolvedValue({ PackageList: [] });
    mockGetCloudBaseManager.mockResolvedValue({
      env: { describeBaasPackageList },
    } as any);

    const { tools } = createMockServer();
    await tools.manageEnv.handler({ action: "listPackages" });

    expect(mockGetCloudBaseManager).toHaveBeenCalledWith(
      expect.objectContaining({ requireEnvId: false }),
    );
  });

  it("create should default Resources when omitted", async () => {
    const createEnv = vi.fn().mockResolvedValue({
      EnvId: "env-default-resources",
    });
    mockGetCloudBaseManager.mockResolvedValue({
      env: { createEnv },
    } as any);

    const { tools } = createMockServer();
    const payload = JSON.parse(
      (
        await tools.manageEnv.handler({
          action: "create",
          alias: "default-res",
          packageId: "baas_personal",
          confirm: "yes",
        })
      ).content[0].text,
    );

    expect(createEnv).toHaveBeenCalledWith({
      Alias: "default-res",
      PackageId: "baas_personal",
      Period: 1,
      Resources: ["storage", "function", "postgresql"],
    });
    expect(payload).toMatchObject({
      ok: true,
      code: "ENV_CREATED",
      envId: "env-default-resources",
    });
  });

  it("create preview falls back to the resolved site region when the session has no region", async () => {
    // 会话未提供 region 时必须回落到「站点默认地域」（国际站 ap-singapore），
    // 而不是硬编码 ap-shanghai —— 否则确认页展示的地域与实际创建出的环境不一致。
    const prevSite = process.env.TCB_SITE;
    const prevRegion = process.env.TCB_REGION;
    process.env.TCB_SITE = "intl";
    delete process.env.TCB_REGION;
    try {
      const createEnv = vi.fn().mockResolvedValue({ EnvId: "env-site-default" });
      const describeBillingInfo = vi
        .fn()
        .mockResolvedValue({ EnvBillingInfoList: [] });
      mockGetCloudBaseManager.mockResolvedValue({
        env: {
          createEnv,
          describeBillingInfo,
          describeBaasPackageList: vi
            .fn()
            .mockResolvedValue({ PackageList: [] }),
        },
      } as any);

      // 显式清掉会话 region，逼出「站点默认地域」这一级
      const { tools } = createMockServer("TestIDE", undefined, {
        envId: "env-test",
      });
      const preview = JSON.parse(
        (
          await tools.manageEnv.handler({
            action: "create",
            alias: "site-default-env",
            packageId: "baas_personal",
          })
        ).content[0].text,
      );

      expect(preview).toMatchObject({ ok: false, code: "CONFIRM_REQUIRED" });
      expect(preview.message).toContain("地域: ap-singapore");
      expect(preview.next_step).toMatchObject({
        region: "ap-singapore",
        regionSource: "session",
      });
    } finally {
      if (prevSite === undefined) {
        delete process.env.TCB_SITE;
      } else {
        process.env.TCB_SITE = prevSite;
      }
      if (prevRegion === undefined) {
        delete process.env.TCB_REGION;
      } else {
        process.env.TCB_REGION = prevRegion;
      }
    }
  });

  it("create schema should no longer accept flexdb in resources", () => {
    const { tools } = createMockServer();
    const resourcesSchema = tools.manageEnv.meta.inputSchema.resources;

    // 省略时由 resolveCreateEnvResources 兜底，默认值不再包含 flexdb
    expect(resolveCreateEnvResources(undefined)).toEqual([
      "storage",
      "function",
      "postgresql",
    ]);
    expect(resourcesSchema.parse(["storage", "postgresql"])).toEqual([
      "storage",
      "postgresql",
    ]);
    // 显式传 flexdb 必须被 schema 拒绝，而不是静默透传给 CreateEnv
    expect(() => resourcesSchema.parse(["flexdb"])).toThrow();
    expect(() => resourcesSchema.parse(["storage", "flexdb"])).toThrow();
  });

  it("modifyPlan should require confirm before execution", async () => {
    const modifyEnvPlan = vi.fn();
    mockGetCloudBaseManager.mockResolvedValue({
      env: { modifyEnvPlan },
    } as any);

    const { tools } = createMockServer();
    const payload = JSON.parse(
      (
        await tools.manageEnv.handler({
          action: "modifyPlan",
          envId: "env-test",
          packageId: "baas_pf_standard",
        })
      ).content[0].text,
    );

    expect(modifyEnvPlan).not.toHaveBeenCalled();
    expect(payload).toMatchObject({
      ok: false,
      code: "CONFIRM_REQUIRED",
    });
    // 询价失败降级：仍暴露 inquiryFailed + release_method
    expect(payload.pricing?.inquiryFailed).toBe(true);
    expect(payload.release_method?.method).toBe("手动销毁");
    expect(payload.new_package).toEqual({
      packageId: "baas_pf_standard",
      packageTitle: null,
    });
    // 多段披露：资源释放方式、文档链接、已知晓声明
    expect(payload.message).toContain("资源释放方式");
    expect(payload.message).toContain("参考文档");
    expect(payload.message).toContain(
      "https://cloud.tencent.com/document/product/876/39093",
    );
    expect(payload.message).toContain(
      "https://cloud.tencent.com/document/product/555/9618",
    );
    expect(payload.message).toContain("我已知晓");
    expect(payload.doc_links).toMatchObject({
      package: expect.stringContaining("cloud.tencent.com"),
      prepayExpiry: expect.stringContaining("cloud.tencent.com"),
    });
    expect(payload.confirmation_acknowledgement?.required).toBe(true);
    expect(payload.release_method?.detail).toContain("资源释放方式");
  });

  it("modifyPlan should enrich confirm with current/new package and price when inquiry succeeds", async () => {
    const modifyEnvPlan = vi.fn();
    const describeBaasPackageList = vi.fn().mockResolvedValue({
      PackageList: [
        {
          BillTags: "baas_pf_standard",
          PackageName: "baas_pf_standard",
          PackageTitle: "标准版",
        },
      ],
    });
    const describeBillingInfo = vi.fn().mockResolvedValue({
      EnvBillingInfoList: [
        {
          EnvId: "env-test",
          PackageName: "个人版",
          PackageId: "baas_personal",
          ExpireTime: "2027-01-01 00:00:00",
          PayMode: "prepay",
        },
      ],
    });
    const calculatePackageModifyPrice = vi.fn().mockResolvedValue({
      // 计费接口金额字段单位是「分」（见 env.ts fenToYuan），故 50 元 = 5000 分。
      RealTotalCost: 5000,
      TotalCost: 8000,
      Refund: 0,
      Currency: "CNY",
    });
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        modifyEnvPlan,
        describeBaasPackageList,
        describeBillingInfo,
        calculatePackageModifyPrice,
      },
    } as any);

    const { tools } = createMockServer();
    const payload = JSON.parse(
      (
        await tools.manageEnv.handler({
          action: "modifyPlan",
          envId: "env-test",
          packageId: "baas_pf_standard",
        })
      ).content[0].text,
    );

    expect(modifyEnvPlan).not.toHaveBeenCalled();
    expect(payload.code).toBe("CONFIRM_REQUIRED");
    expect(payload.message).toContain("当前套餐: 个人版");
    expect(payload.message).toContain("新套餐: baas_pf_standard（标准版）");
    expect(payload.message).toContain("￥50");
    expect(payload.message).toContain("释放方式");
    // 多段披露：资源释放方式详细说明、文档链接、已知晓
    expect(payload.message).toContain("资源释放方式");
    expect(payload.message).toContain("参考文档");
    expect(payload.message).toContain("我已知晓");
    expect(payload.current_package).toMatchObject({
      packageName: "个人版",
      packageId: "baas_personal",
    });
    expect(payload.new_package).toEqual({
      packageId: "baas_pf_standard",
      packageTitle: "标准版",
    });
    expect(payload.pricing).toMatchObject({
      realTotalCost: 50,
      totalCost: 80,
    });
  });

  it("modifyPlan should succeed with confirm=yes", async () => {
    const modifyEnvPlan = vi.fn().mockResolvedValue({
      RequestId: "req-modify",
    });
    mockGetCloudBaseManager.mockResolvedValue({
      env: { modifyEnvPlan },
    } as any);

    const { tools } = createMockServer();
    const payload = JSON.parse(
      (
        await tools.manageEnv.handler({
          action: "modifyPlan",
          envId: "env-test",
          packageId: "baas_pf_enterprise",
          confirm: "yes",
        })
      ).content[0].text,
    );

    expect(modifyEnvPlan).toHaveBeenCalledWith({
      EnvId: "env-test",
      PackageId: "baas_pf_enterprise",
    });
    expect(payload).toMatchObject({
      ok: true,
      code: "PLAN_MODIFIED",
      envId: "env-test",
      packageId: "baas_pf_enterprise",
    });
  });

  it("renew should require confirm before execution", async () => {
    const renewEnv = vi.fn();
    mockGetCloudBaseManager.mockResolvedValue({
      env: { renewEnv },
    } as any);

    const { tools } = createMockServer();
    const payload = JSON.parse(
      (
        await tools.manageEnv.handler({
          action: "renew",
          envId: "env-test",
        })
      ).content[0].text,
    );

    expect(renewEnv).not.toHaveBeenCalled();
    expect(payload).toMatchObject({
      ok: false,
      code: "CONFIRM_REQUIRED",
    });
    // 询价失败降级：仍暴露 inquiryFailed + release_method
    expect(payload.pricing?.inquiryFailed).toBe(true);
    expect(payload.release_method?.method).toBe("手动销毁");
    // 多段披露：资源释放方式、文档链接、已知晓声明
    expect(payload.message).toContain("资源释放方式");
    expect(payload.message).toContain("参考文档");
    expect(payload.message).toContain(
      "https://cloud.tencent.com/document/product/555/9618",
    );
    expect(payload.message).toContain("我已知晓");
    expect(payload.doc_links?.prepayExpiry).toContain("cloud.tencent.com");
    expect(payload.confirmation_acknowledgement?.required).toBe(true);
  });

  it("renew should enrich confirm with current package and price when inquiry succeeds", async () => {
    const renewEnv = vi.fn();
    const describeBillingInfo = vi.fn().mockResolvedValue({
      EnvBillingInfoList: [
        {
          EnvId: "env-test",
          PackageName: "个人版",
          PackageId: "baas_personal",
          ExpireTime: "2027-01-01 00:00:00",
          PayMode: "prepay",
          IsAutoRenew: false,
        },
      ],
    });
    const calculatePackageRenewPrice = vi.fn().mockResolvedValue({
      // 计费接口金额字段单位是「分」（见 env.ts fenToYuan），故 19.9 元 = 1990 分。
      RealTotalCost: 1990,
      TotalCost: 2990,
      TimeSpan: 3,
      TimeUnit: "mon",
      Currency: "CNY",
    });
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        renewEnv,
        describeBillingInfo,
        calculatePackageRenewPrice,
      },
    } as any);

    const { tools } = createMockServer();
    const payload = JSON.parse(
      (
        await tools.manageEnv.handler({
          action: "renew",
          envId: "env-test",
          duration: 3,
        })
      ).content[0].text,
    );

    expect(renewEnv).not.toHaveBeenCalled();
    expect(payload.code).toBe("CONFIRM_REQUIRED");
    expect(payload.message).toContain("当前套餐: 个人版");
    expect(payload.message).toContain("当前到期时间: 2027-01-01 00:00:00");
    expect(payload.message).toContain("续费时长: 3 个月");
    expect(payload.message).toContain("￥19.9");
    expect(payload.message).toContain("释放方式");
    // 多段披露：资源释放方式、文档链接、已知晓
    expect(payload.message).toContain("资源释放方式");
    expect(payload.message).toContain("参考文档");
    expect(payload.message).toContain("我已知晓");
    expect(payload.current_package).toMatchObject({
      packageName: "个人版",
      expireTime: "2027-01-01 00:00:00",
      isAutoRenew: false,
    });
    expect(payload.pricing).toMatchObject({
      realTotalCost: 19.9,
      timeSpan: 3,
      timeUnit: "mon",
    });
    expect(calculatePackageRenewPrice).toHaveBeenCalledWith({
      envId: "env-test",
      period: 3,
    });
  });

  it("renew should succeed with confirm=yes", async () => {
    const renewEnv = vi.fn().mockResolvedValue({
      RequestId: "req-renew",
    });
    mockGetCloudBaseManager.mockResolvedValue({
      env: { renewEnv },
    } as any);

    const { tools } = createMockServer();
    const payload = JSON.parse(
      (
        await tools.manageEnv.handler({
          action: "renew",
          envId: "env-test",
          duration: 3,
          confirm: "yes",
        })
      ).content[0].text,
    );

    expect(renewEnv).toHaveBeenCalledWith({ EnvId: "env-test", Period: 3 });
    expect(payload).toMatchObject({
      ok: true,
      code: "ENV_RENEWED",
      envId: "env-test",
    });
  });

  it("should return INVALID_ACTION for unknown action", async () => {
    mockGetCloudBaseManager.mockResolvedValue({
      env: {},
    } as any);

    const { tools } = createMockServer();
    const payload = JSON.parse(
      (await tools.manageEnv.handler({ action: "unknown" })).content[0].text,
    );

    expect(payload).toMatchObject({
      ok: false,
      code: "INVALID_ACTION",
    });
  });

  it("create should fail when alias is missing with confirm=yes", async () => {
    const createEnv = vi.fn();
    mockGetCloudBaseManager.mockResolvedValue({
      env: { createEnv },
    } as any);

    const { tools } = createMockServer();
    const result = await tools.manageEnv.handler({
      action: "create",
      packageId: "baas_personal",
      confirm: "yes",
    });

    expect(createEnv).not.toHaveBeenCalled();
    expect(result.content[0].text).toContain("alias");
  });

  it("queryEnv(info) exposes function_v2 FunctionBackend and FunctionRuntimes when Functions[0].Backend === 'cbf'", async () => {
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        getEnvInfo: vi.fn().mockResolvedValue({
          EnvInfo: {
            EnvId: "env-cbf-info",
            Functions: [{ Backend: "cbf", Namespace: "env-cbf-info" }],
            Databases: [],
            Storages: [],
          },
        }),
      },
    } as any);

    const { tools } = createMockServer();
    const result = await tools.queryEnv.handler({
      action: "info",
      envId: "env-cbf-info",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.EnvInfo.FunctionBackend).toBe("function_v2");
    expect(payload.EnvInfo.FunctionRuntimes).toEqual({
      backend: "function_v2",
      defaultRuntime: "Nodejs24.11",
      recommendedRuntime: "Nodejs24.11",
      nodejs: ["Nodejs24.11"],
      runtimes: { nodejs: ["Nodejs24.11"] },
      all: ["Nodejs24.11"],
      defaultMemorySize: 1024,
      instanceSpecs: [
        { memorySize: 1024, memoryGb: 1, cpu: 0.5, cu: 0.5, pointsPerMinute: 1.8 },
        { memorySize: 2048, memoryGb: 2, cpu: 1, cu: 1, pointsPerMinute: 3.7 },
        { memorySize: 3072, memoryGb: 4, cpu: 2, cu: 2, pointsPerMinute: 7.3 },
      ],
    });
    expect(payload.EnvInfo.RuntimeModeHints.Functions).toContain("function_v2");
    expect(payload.EnvInfo.RuntimeModeHints.Functions).toContain("Nodejs24.11");
    expect(payload.EnvInfo.RuntimeModeHints.Functions).toContain("1024");
  });

  it("queryEnv(info) exposes SCF FunctionBackend and full FunctionRuntimes by default", async () => {
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        getEnvInfo: vi.fn().mockResolvedValue({
          EnvInfo: {
            EnvId: "env-scf-info",
            Functions: [{ Backend: "scf", Namespace: "env-scf-info" }],
            Databases: [],
            Storages: [],
          },
        }),
      },
    } as any);

    const { tools } = createMockServer();
    const result = await tools.queryEnv.handler({
      action: "info",
      envId: "env-scf-info",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.EnvInfo.FunctionBackend).toBe("scf");
    expect(payload.EnvInfo.FunctionRuntimes.backend).toBe("scf");
    expect(payload.EnvInfo.FunctionRuntimes.nodejs).toContain("Nodejs24.11");
    expect(payload.EnvInfo.FunctionRuntimes.nodejs).toContain("Nodejs18.15");
    expect(payload.EnvInfo.FunctionRuntimes.runtimes.python).toContain("Python3.9");
    expect(payload.EnvInfo.RuntimeModeHints.Functions).toContain("SCF");
  });
});
