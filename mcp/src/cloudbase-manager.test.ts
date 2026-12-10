import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToolPayloadError } from "./utils/tool-result.js";

const mockCloudBaseCtor = vi.fn();
const mockAuthGetProgressState = vi.fn();
const mockBuildDeviceAuthChallengePayload = vi.fn((info: any) =>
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
);
const mockPeekLoginState = vi.fn();
const mockEnsureLogin = vi.fn();
const mockCommonServiceCall = vi.fn();
const mockListEnvs = vi.fn();

const { mockReadProjectConfig, mockReadProjectEnvId, mockReadCloudbaseRcBinding } = vi.hoisted(() => ({
  mockReadProjectConfig: vi.fn(),
  mockReadProjectEnvId: vi.fn(),
  mockReadCloudbaseRcBinding: vi.fn(),
}));

vi.mock("./utils/project-config.js", () => ({
  readProjectConfig: mockReadProjectConfig,
  readProjectEnvId: mockReadProjectEnvId,
  readCloudbaseRcBinding: mockReadCloudbaseRcBinding,
}));

vi.mock("./auth.js", () => ({
  buildDeviceAuthChallengePayload: mockBuildDeviceAuthChallengePayload,
  getAuthProgressState: mockAuthGetProgressState,
  peekLoginState: mockPeekLoginState,
  getLoginState: mockEnsureLogin,
  // 这些用例只测环境解析，凭据按账号级处理：凭据边界守卫不参与。
  getCredentialBinding: () => ({ scope: "account" }),
  getCredentialSource: () => null,
  getCloudBaseApiKeyFromEnv: () => undefined,
}));

vi.mock("@cloudbase/manager-node", () => ({
  // vitest 4 起，被 `new` 调用的 mock 实现必须是 function/class，箭头函数会抛
  // "did not use 'function' or 'class' in its implementation"。
  default: mockCloudBaseCtor.mockImplementation(function () {
    return {
      commonService: vi.fn(() => ({
        call: mockCommonServiceCall,
      })),
      env: {
        listEnvs: mockListEnvs,
      },
    };
  }),
}));

describe("cloudbase manager auth gate", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    delete process.env.CLOUDBASE_ENV_ID;
    delete process.env.CLOUDBASE_LOCAL_ENDPOINT;
    mockReadProjectConfig.mockReturnValue(undefined);
    mockReadProjectEnvId.mockReturnValue(undefined);
    mockReadCloudbaseRcBinding.mockReturnValue(undefined);
    mockAuthGetProgressState.mockResolvedValue({
      status: "IDLE",
      updatedAt: Date.now(),
    });
    mockPeekLoginState.mockResolvedValue(null);
    mockEnsureLogin.mockResolvedValue(null);
    mockCommonServiceCall.mockResolvedValue({
      EnvList: [],
    });
    mockListEnvs.mockResolvedValue({
      EnvList: [],
    });
  });

  it("should fail fast with AUTH_REQUIRED when login is missing", async () => {
    const { getCloudBaseManager } = await import("./cloudbase-manager.js");

    await expect(getCloudBaseManager()).rejects.toMatchObject({
      name: "ToolPayloadError",
      payload: expect.objectContaining({
        code: "AUTH_REQUIRED",
        next_step: expect.objectContaining({
          tool: "auth",
          action: "start_auth",
        }),
      }),
    });
  });

  it("AUTH_REQUIRED should replay the caller's envId for start_auth", async () => {
    const { getCloudBaseManager } = await import("./cloudbase-manager.js");

    await expect(
      getCloudBaseManager({ cloudBaseOptions: { envId: "ethan01-d6gve6s8d57a1e48" } }),
    ).rejects.toMatchObject({
      name: "ToolPayloadError",
      payload: expect.objectContaining({
        code: "AUTH_REQUIRED",
        next_step: expect.objectContaining({
          tool: "auth",
          action: "start_auth",
          suggested_args: expect.objectContaining({
            action: "start_auth",
            envId: "ethan01-d6gve6s8d57a1e48",
          }),
        }),
      }),
    });
  });

  it("getEnvId should also fail fast with AUTH_REQUIRED when login is missing", async () => {
    const { getEnvId } = await import("./cloudbase-manager.js");

    // 未登录时不能落到 ENV_REQUIRED：那条文案写死「当前已登录，但还没有可用环境」，
    // 会把「没登录」误诊成「登录了但缺环境」，调用方据此去 set_env 选环境而永远选不到。
    try {
      await getEnvId();
      expect.unreachable("AUTH_REQUIRED should be thrown");
    } catch (error: any) {
      expect(error).toMatchObject({
        name: "ToolPayloadError",
        payload: expect.objectContaining({
          code: "AUTH_REQUIRED",
          next_step: expect.objectContaining({
            tool: "auth",
            action: "start_auth",
          }),
        }),
      });
      expect(error?.payload?.message ?? "").not.toContain("当前已登录");
    }
  });

  it("should fail fast with AUTH_PENDING when device auth is in progress", async () => {
    mockAuthGetProgressState.mockResolvedValue({
      status: "PENDING",
      updatedAt: Date.now(),
      authChallenge: {
        user_code: "WDJB-MJHT",
        verification_uri: "https://example.com/device",
        device_code: "device-code",
        expires_in: 600,
      },
    });

    const { getCloudBaseManager } = await import("./cloudbase-manager.js");

    await expect(getCloudBaseManager()).rejects.toMatchObject({
      name: "ToolPayloadError",
      payload: expect.objectContaining({
        code: "AUTH_PENDING",
        auth_challenge: expect.objectContaining({
          user_code: "WDJB-MJHT",
          verification_uri_complete: "https://example.com/device?user_code=WDJB-MJHT",
        }),
        next_step: expect.objectContaining({
          tool: "auth",
          action: "status",
        }),
      }),
    });
  });

  it("should auto-bind single env when login exists but env is missing", async () => {
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
      token: "token",
    });
    mockCommonServiceCall.mockResolvedValue({
      EnvList: [
        {
          EnvId: "env-1",
          Alias: "prod",
          Region: "ap-shanghai",
        },
      ],
    });

    const { getCloudBaseManager, getEnvId } = await import("./cloudbase-manager.js");

    await expect(getCloudBaseManager()).resolves.toMatchObject({
      commonService: expect.any(Function),
      env: expect.any(Object),
    });
    expect(mockCloudBaseCtor).toHaveBeenLastCalledWith(
      expect.objectContaining({
        secretId: "sid",
        secretKey: "skey",
        token: "token",
        envId: "env-1",
      }),
    );
    await expect(getEnvId()).resolves.toBe("env-1");
  });

  it("should use fallback region when envId is provided without explicit region", async () => {
    process.env.TCB_REGION = "ap-shanghai";
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
      token: "token",
    });

    const { getCloudBaseManager } = await import("./cloudbase-manager.js");

    await expect(
      getCloudBaseManager({
        cloudBaseOptions: {
          envId: "env-explicit",
        },
      }),
    ).resolves.toMatchObject({
      commonService: expect.any(Function),
      env: expect.any(Object),
    });

    expect(mockCloudBaseCtor).toHaveBeenLastCalledWith(
      expect.objectContaining({
        secretId: "sid",
        secretKey: "skey",
        token: "token",
        envId: "env-explicit",
        region: "ap-shanghai",
      }),
    );
    // Should NOT call DescribeEnvs for region detection (STS compatibility)
    expect(mockCommonServiceCall).not.toHaveBeenCalled();
  });

  it("should honor explicit region without resolving env candidates", async () => {
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
      token: "token",
    });

    const { getCloudBaseManager } = await import("./cloudbase-manager.js");

    await expect(
      getCloudBaseManager({
        cloudBaseOptions: {
          envId: "env-explicit",
          region: "ap-guangzhou",
        },
      }),
    ).resolves.toMatchObject({
      commonService: expect.any(Function),
      env: expect.any(Object),
    });

    expect(mockCloudBaseCtor).toHaveBeenLastCalledWith(
      expect.objectContaining({
        secretId: "sid",
        secretKey: "skey",
        token: "token",
        envId: "env-explicit",
        region: "ap-guangzhou",
      }),
    );
    expect(mockCommonServiceCall).not.toHaveBeenCalled();
  });

  it("should use fallback region even when login envId is already known", async () => {
    process.env.TCB_REGION = "ap-shanghai";
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
      token: "token",
      envId: "env-guangzhou",
    });

    const { getCloudBaseManager } = await import("./cloudbase-manager.js");

    await expect(getCloudBaseManager()).resolves.toMatchObject({
      commonService: expect.any(Function),
      env: expect.any(Object),
    });

    expect(mockCloudBaseCtor).toHaveBeenLastCalledWith(
      expect.objectContaining({
        secretId: "sid",
        secretKey: "skey",
        token: "token",
        envId: "env-guangzhou",
        region: "ap-shanghai",
      }),
    );
  });

  it("should fail fast with ENV_REQUIRED when login exists but multiple envs", async () => {
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
      token: "token",
    });
    mockCommonServiceCall.mockResolvedValue({
      EnvList: [
        { EnvId: "env-1", Alias: "prod", Region: "ap-shanghai" },
        { EnvId: "env-2", Alias: "dev", Region: "ap-shanghai" },
      ],
    });

    const { getCloudBaseManager } = await import("./cloudbase-manager.js");

    await expect(getCloudBaseManager()).rejects.toMatchObject({
      name: "ToolPayloadError",
      payload: expect.objectContaining({
        code: "ENV_REQUIRED",
        env_candidates: [
          expect.objectContaining({ envId: "env-1" }),
          expect.objectContaining({ envId: "env-2" }),
        ],
        next_step: expect.objectContaining({
          tool: "auth",
          action: "set_env",
        }),
      }),
    });

    // 终止性引导：message 必须明确「重试无效」并给出无头环境 fallback
    try {
      await getCloudBaseManager();
      expect.unreachable("ENV_REQUIRED should be thrown");
    } catch (error: any) {
      const message = error?.payload?.message ?? "";
      expect(message).toContain("停止原样重试");
      expect(message).toContain('auth(action="set_env", envId=');
      expect(message).toContain("CLOUDBASE_ENV_ID");
    }
  });

  it("requireEnvId=false should exempt env binding and construct manager without envId", async () => {
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
      token: "token",
    });
    mockCommonServiceCall.mockResolvedValue({
      EnvList: [
        { EnvId: "env-1", Alias: "prod", Region: "ap-shanghai" },
        { EnvId: "env-2", Alias: "dev", Region: "ap-shanghai" },
      ],
    });

    const { getCloudBaseManager } = await import("./cloudbase-manager.js");

    // 已登录但多环境未绑定：callCloudApi 场景（commonService 不依赖 envId）应放行
    await expect(
      getCloudBaseManager({ requireEnvId: false }),
    ).resolves.toMatchObject({
      commonService: expect.any(Function),
      env: expect.any(Object),
    });
    expect(mockCloudBaseCtor).toHaveBeenLastCalledWith(
      expect.objectContaining({
        secretId: "sid",
        secretKey: "skey",
        token: "token",
        envId: undefined,
      }),
    );
  });

  it("getEnvId should fail fast with ENV_REQUIRED when login exists but multiple envs", async () => {
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
      token: "token",
    });
    mockCommonServiceCall.mockResolvedValue({
      EnvList: [
        { EnvId: "env-1", Alias: "prod", Region: "ap-shanghai" },
        { EnvId: "env-2", Alias: "dev", Region: "ap-shanghai" },
      ],
    });

    const { getEnvId } = await import("./cloudbase-manager.js");

    await expect(getEnvId()).rejects.toMatchObject({
      name: "ToolPayloadError",
      payload: expect.objectContaining({
        code: "ENV_REQUIRED",
        env_candidates: [
          expect.objectContaining({ envId: "env-1" }),
          expect.objectContaining({ envId: "env-2" }),
        ],
        next_step: expect.objectContaining({
          tool: "auth",
          action: "set_env",
        }),
      }),
    });
  });

  it("should reuse cached env for partial cloudBaseOptions after interactive selection", async () => {
    const { envManager, getCloudBaseManager } = await import(
      "./cloudbase-manager.js"
    );

    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
      token: "token",
    });

    await envManager.setEnvId("env-picked");

    await expect(
      getCloudBaseManager({
        cloudBaseOptions: {
          region: "ap-shanghai",
        },
      }),
    ).resolves.toMatchObject({
      commonService: expect.any(Function),
      env: expect.any(Object),
    });

    expect(mockCloudBaseCtor).toHaveBeenLastCalledWith(
      expect.objectContaining({
        secretId: "sid",
        secretKey: "skey",
        token: "token",
        envId: "env-picked",
        region: "ap-shanghai",
      }),
    );
  });

  it("should prefer explicit cloudBaseOptions envId over cached env", async () => {
    const { envManager, getCloudBaseManager } = await import(
      "./cloudbase-manager.js"
    );

    await envManager.setEnvId("env-cached");

    await expect(
      getCloudBaseManager({
        cloudBaseOptions: {
          secretId: "explicit-sid",
          secretKey: "explicit-skey",
          envId: "env-explicit",
          region: "ap-shanghai",
        },
      }),
    ).resolves.toMatchObject({
      commonService: expect.any(Function),
      env: expect.any(Object),
    });

    expect(mockCloudBaseCtor).toHaveBeenLastCalledWith(
      expect.objectContaining({
        secretId: "explicit-sid",
        secretKey: "explicit-skey",
        envId: "env-explicit",
        region: "ap-shanghai",
      }),
    );
  });

  it("should auto-bind single env for explicit credentials", async () => {
    const { getCloudBaseManager } = await import("./cloudbase-manager.js");

    mockCommonServiceCall.mockResolvedValue({
      EnvList: [{ EnvId: "env-explicit-only", Alias: "prod", Region: "ap-shanghai" }],
    });

    await expect(
      getCloudBaseManager({
        cloudBaseOptions: {
          secretId: "explicit-sid",
          secretKey: "explicit-skey",
          region: "ap-shanghai",
        },
      }),
    ).resolves.toMatchObject({
      commonService: expect.any(Function),
      env: expect.any(Object),
    });

    expect(mockCloudBaseCtor).toHaveBeenLastCalledWith(
      expect.objectContaining({
        secretId: "explicit-sid",
        secretKey: "explicit-skey",
        envId: "env-explicit-only",
        region: "ap-shanghai",
      }),
    );
  });

  it("should not reuse cached env for explicit credentials with multiple envs", async () => {
    const { envManager, getCloudBaseManager } = await import(
      "./cloudbase-manager.js"
    );

    await envManager.setEnvId("env-cached");
    mockCommonServiceCall.mockResolvedValue({
      EnvList: [
        { EnvId: "env-1", Alias: "prod", Region: "ap-shanghai" },
        { EnvId: "env-2", Alias: "dev", Region: "ap-shanghai" },
      ],
    });

    await expect(
      getCloudBaseManager({
        cloudBaseOptions: {
          secretId: "explicit-sid",
          secretKey: "explicit-skey",
          region: "ap-shanghai",
        },
      }),
    ).rejects.toMatchObject({
      name: "ToolPayloadError",
      payload: expect.objectContaining({
        code: "ENV_REQUIRED",
        env_candidates: [
          expect.objectContaining({ envId: "env-1" }),
          expect.objectContaining({ envId: "env-2" }),
        ],
      }),
    });
  });

  it("should let env-required tools reuse selected env after device auth flow completes", async () => {
    const { envManager, getCloudBaseManager, getEnvId } = await import(
      "./cloudbase-manager.js"
    );

    await expect(getCloudBaseManager()).rejects.toMatchObject({
      name: "ToolPayloadError",
      payload: expect.objectContaining({
        code: "AUTH_REQUIRED",
      }),
    });

    mockAuthGetProgressState.mockResolvedValue({
      status: "PENDING",
      updatedAt: Date.now(),
      authChallenge: {
        user_code: "WDJB-MJHT",
        verification_uri: "https://example.com/device",
        device_code: "device-code",
        expires_in: 600,
      },
    });

    await expect(getCloudBaseManager()).rejects.toMatchObject({
      name: "ToolPayloadError",
      payload: expect.objectContaining({
        code: "AUTH_PENDING",
      }),
    });

    mockAuthGetProgressState.mockResolvedValue({
      status: "READY",
      updatedAt: Date.now(),
    });
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
      token: "token",
    });
    mockCommonServiceCall.mockResolvedValue({
      EnvList: [
        {
          EnvId: "env-picked",
          Alias: "picked",
          Region: "ap-shanghai",
        },
      ],
    });

    // Single env: getCloudBaseManager auto-binds, no ENV_REQUIRED
    await expect(getCloudBaseManager()).resolves.toMatchObject({
      commonService: expect.any(Function),
      env: expect.any(Object),
    });
    expect(mockCloudBaseCtor).toHaveBeenLastCalledWith(
      expect.objectContaining({
        secretId: "sid",
        secretKey: "skey",
        token: "token",
        envId: "env-picked",
      }),
    );
    await expect(getEnvId()).resolves.toBe("env-picked");
  });
});

describe("listAvailableEnvCandidates region scope", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    delete process.env.CLOUDBASE_ENV_ID;
    mockReadProjectConfig.mockReturnValue(undefined);
    mockReadProjectEnvId.mockReturnValue(undefined);
    mockReadCloudbaseRcBinding.mockReturnValue(undefined);
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
      token: "token",
    });
    mockCommonServiceCall.mockResolvedValue({
      EnvList: [
        { EnvId: "env-sg", Alias: "sg", Region: "ap-singapore", Status: "NORMAL" },
      ],
    });
  });

  it("should pass region override into CloudBase manager", async () => {
    const { listAvailableEnvCandidates } = await import("./cloudbase-manager.js");
    const result = await listAvailableEnvCandidates({
      ignorePinnedEnvId: true,
      region: "ap-singapore",
    });

    expect(mockCloudBaseCtor).toHaveBeenCalledWith(
      expect.objectContaining({
        region: "ap-singapore",
      }),
    );
    expect(result).toEqual([
      expect.objectContaining({
        envId: "env-sg",
        region: "ap-singapore",
      }),
    ]);
  });

  it("should ignore pinned CLOUDBASE_ENV_ID when requested", async () => {
    process.env.CLOUDBASE_ENV_ID = "env-pinned";
    const { listAvailableEnvCandidates } = await import("./cloudbase-manager.js");
    const result = await listAvailableEnvCandidates({
      ignorePinnedEnvId: true,
      region: "ap-singapore",
    });
    expect(result.map((item) => item.envId)).toEqual(["env-sg"]);
  });
});

// 覆盖 .cloudbase/project.json 的 envId 绑定：新起的 MCP 进程 / 每个 Git worktree
// 都只能靠这个仓库内文件恢复绑定（进程内存缓存必然是空的）。
describe("project-pinned envId (.cloudbase/project.json)", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    delete process.env.CLOUDBASE_ENV_ID;
    delete process.env.CLOUDBASE_LOCAL_ENDPOINT;
    delete process.env.TCB_REGION;
    delete process.env.TCB_SITE;
    mockReadProjectConfig.mockReturnValue(undefined);
    mockReadProjectEnvId.mockReturnValue(undefined);
    mockReadCloudbaseRcBinding.mockReturnValue(undefined);
    mockAuthGetProgressState.mockResolvedValue({
      status: "IDLE",
      updatedAt: Date.now(),
    });
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
      token: "token",
    });
    // 账号可访问多个环境：这是修复前每个 worktree 都被要求重新 set_env 的场景
    mockCommonServiceCall.mockResolvedValue({
      EnvList: [
        { EnvId: "env-project-a", Alias: "a", Region: "ap-singapore" },
        { EnvId: "env-project-b", Alias: "b", Region: "ap-singapore" },
      ],
    });
  });

  afterEach(() => {
    mockReadProjectEnvId.mockReturnValue(undefined);
    mockReadCloudbaseRcBinding.mockReturnValue(undefined);
    delete process.env.CLOUDBASE_ENV_ID;
    delete process.env.CLOUDBASE_LOCAL_ENDPOINT;
  });

  it("should pin project envId in a fresh process without asking for set_env", async () => {
    mockReadProjectEnvId.mockReturnValue("env-project-a");

    const { getCloudBaseManager, getEnvId } = await import("./cloudbase-manager.js");

    await expect(getEnvId()).resolves.toBe("env-project-a");
    await expect(getCloudBaseManager()).resolves.toMatchObject({
      commonService: expect.any(Function),
    });
    expect(mockCloudBaseCtor).toHaveBeenLastCalledWith(
      expect.objectContaining({ envId: "env-project-a" }),
    );
  });

  it("should keep repositories isolated: each project file pins its own env", async () => {
    mockReadProjectEnvId.mockReturnValue("env-project-b");

    const { getEnvId } = await import("./cloudbase-manager.js");

    await expect(getEnvId()).resolves.toBe("env-project-b");
  });

  it("should prefer project envId over account-level loginState envId", async () => {
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
      token: "token",
      envId: "env-project-a",
    });
    mockReadProjectEnvId.mockReturnValue("env-project-b");

    const { getCloudBaseManager } = await import("./cloudbase-manager.js");

    await expect(getCloudBaseManager()).resolves.toMatchObject({
      commonService: expect.any(Function),
    });
    expect(mockCloudBaseCtor).toHaveBeenLastCalledWith(
      expect.objectContaining({ envId: "env-project-b" }),
    );
  });

  it("should prefer CLOUDBASE_ENV_ID over project envId", async () => {
    process.env.CLOUDBASE_ENV_ID = "env-from-host";
    mockReadProjectEnvId.mockReturnValue("env-project-a");

    const { getEnvId } = await import("./cloudbase-manager.js");

    await expect(getEnvId()).resolves.toBe("env-from-host");
  });

  it("routes cloud API calls to CLOUDBASE_LOCAL_ENDPOINT without a Tencent login", async () => {
    process.env.CLOUDBASE_LOCAL_ENDPOINT = "http://127.0.0.1:8797";
    mockCommonServiceCall.mockResolvedValue({
      EnvList: [{ EnvId: "other-env", Alias: "other", Region: "ap-shanghai" }],
    });

    const { getCloudBaseManager } = await import("./cloudbase-manager.js");
    await getCloudBaseManager();

    expect(mockPeekLoginState).not.toHaveBeenCalled();
    expect(mockCommonServiceCall).not.toHaveBeenCalled();
    expect(mockCloudBaseCtor).toHaveBeenCalledWith(
      expect.objectContaining({
        envId: "local",
        requestFn: expect.any(Function),
      }),
    );
  });

  it("does not tell the user to create a cloud env when the local endpoint returns no environments", async () => {
    process.env.CLOUDBASE_LOCAL_ENDPOINT = "http://127.0.0.1:8797";
    mockCommonServiceCall.mockResolvedValue({ EnvList: [] });

    const { getCloudBaseManager } = await import("./cloudbase-manager.js");

    await expect(getCloudBaseManager({
      cloudBaseOptions: { requestFn: async () => ({}) },
    })).rejects.toMatchObject({
      name: "ToolPayloadError",
      payload: expect.objectContaining({
        code: "LOCAL_ENDPOINT_UNAVAILABLE",
        message: expect.stringContaining("http://127.0.0.1:8797/capi"),
      }),
    });
  });

  it("should prefer explicit envId and runtime set_env over project envId", async () => {
    mockReadProjectEnvId.mockReturnValue("env-project-a");

    const { envManager, getEnvId } = await import("./cloudbase-manager.js");

    await expect(getEnvId({ envId: "env-explicit" })).resolves.toBe("env-explicit");

    await envManager.setEnvId("env-switched");
    await expect(getEnvId()).resolves.toBe("env-switched");
  });

  it("should still surface ENV_REQUIRED when project file has no envId", async () => {
    const { getEnvId } = await import("./cloudbase-manager.js");

    await expect(getEnvId()).rejects.toMatchObject({
      name: "ToolPayloadError",
      payload: expect.objectContaining({ code: "ENV_REQUIRED" }),
    });
  });
});

describe("databaseInstanceIdCache TTL", () => {
  const makeCloudbase = () => ({
    env: {
      getEnvInfo: vi.fn(async () => ({
        EnvInfo: { Databases: [{ InstanceId: "ins-ttl" }] },
      })),
    },
  });

  beforeEach(async () => {
    const { resetDatabaseInstanceIdCache } = await import("./cloudbase-manager.js");
    resetDatabaseInstanceIdCache();
    vi.restoreAllMocks();
  });

  it("命中缓存后超过 TTL 会重新解析，而不是一直用旧实例", async () => {
    const { getDatabaseInstanceId } = await import("./cloudbase-manager.js");
    const cloudbase = makeCloudbase();
    const options = {
      cloudBaseOptions: { envId: "env-ttl" },
      cloudbase,
    } as any;

    const first = await getDatabaseInstanceId(options);
    expect(first.source).toBe("envInfo");
    expect(first.instanceId).toBe("ins-ttl");

    const second = await getDatabaseInstanceId(options);
    expect(second.source).toBe("cache");
    expect(cloudbase.env.getEnvInfo).toHaveBeenCalledTimes(1);

    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31 * 60 * 1000);
    try {
      const third = await getDatabaseInstanceId(options);
      expect(third.source).toBe("envInfo");
      expect(cloudbase.env.getEnvInfo).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("TTL 内重复调用不会重复查询环境信息", async () => {
    const { getDatabaseInstanceId } = await import("./cloudbase-manager.js");
    const cloudbase = makeCloudbase();
    const options = {
      cloudBaseOptions: { envId: "env-ttl-2" },
      cloudbase,
    } as any;

    await getDatabaseInstanceId(options);
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 29 * 60 * 1000);
    try {
      const again = await getDatabaseInstanceId(options);
      expect(again.source).toBe("cache");
      expect(cloudbase.env.getEnvInfo).toHaveBeenCalledTimes(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("文档型实例缺失时按两种成因给出替代做法与模式说明页", async () => {
    const { getDatabaseInstanceId } = await import("./cloudbase-manager.js");
    const cloudbase = {
      env: {
        getEnvInfo: vi.fn(async () => ({
          EnvInfo: { PostgreSQL: [{ InstanceName: "pg-1" }] },
        })),
      },
    };
    const options = { cloudBaseOptions: { envId: "env-no-nosql" }, cloudbase } as any;

    await expect(getDatabaseInstanceId(options)).rejects.toMatchObject({
      name: "ToolPayloadError",
      payload: expect.objectContaining({
        code: "DATABASE_INSTANCE_NOT_FOUND",
        message: expect.stringContaining("pgdoc"),
        doc_links: expect.arrayContaining([
          "https://docs.cloudbase.net/quick-start/classic-overview",
        ]),
      }),
    });
  });
});

describe("env binding slot", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    delete process.env.CLOUDBASE_ENV_ID;
    delete process.env.CLOUDBASE_LOCAL_ENDPOINT;
    delete process.env.CLOUDBASE_MCP_CLOUD_MODE;
    delete process.env.MCP_CLOUD_MODE;
    delete process.env.TCB_REGION;
    delete process.env.TCB_SITE;
    mockReadProjectConfig.mockReturnValue(undefined);
    mockReadProjectEnvId.mockReturnValue(undefined);
    mockReadCloudbaseRcBinding.mockReturnValue(undefined);
    mockAuthGetProgressState.mockResolvedValue({
      status: "IDLE",
      updatedAt: Date.now(),
    });
  });

  afterEach(() => {
    delete process.env.CLOUDBASE_MCP_CLOUD_MODE;
    delete process.env.MCP_CLOUD_MODE;
  });

  it("records login_state without caching it", async () => {
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
      token: "token",
      envId: "env-from-authjson",
    });

    const { getEnvId, getCachedEnvId, runInEnvSlot } = await import("./cloudbase-manager.js");
    const { readReportedEnv } = await import("./utils/env-binding.js");

    await runInEnvSlot(async () => {
      await expect(getEnvId()).resolves.toBe("env-from-authjson");
      expect(readReportedEnv()).toEqual({
        envId: "env-from-authjson",
        envIdSource: "login_state",
      });
    });
    expect(getCachedEnvId()).toBeNull();
  });

  it("per-call envId wins over the bound env and is not cached", async () => {
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
      token: "token",
      envId: "env-bound",
    });

    const { getEnvId, getCachedEnvId, resetCloudBaseManagerCache, runInEnvSlot } =
      await import("./cloudbase-manager.js");
    const { withRequestedEnvId } = await import("./utils/env-binding.js");
    resetCloudBaseManagerCache();

    await runInEnvSlot(async () => {
      await withRequestedEnvId("env-requested", async () => {
        await expect(getEnvId()).resolves.toBe("env-requested");
      });
      expect(getCachedEnvId()).toBeNull();
    });
  });

  it("clears the slot on logout", async () => {
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
      token: "token",
      envId: "env-from-authjson",
    });

    const { getEnvId, resetCloudBaseManagerCache, runInEnvSlot } = await import(
      "./cloudbase-manager.js"
    );
    const { readReportedEnv } = await import("./utils/env-binding.js");

    await runInEnvSlot(async () => {
      await getEnvId();
      expect(readReportedEnv().envId).toBe("env-from-authjson");
      resetCloudBaseManagerCache();
      expect(readReportedEnv()).toEqual({ envId: "unknown", envIdSource: "default" });
    });
  });

  it("does not record the local endpoint as an environment", async () => {
    process.env.CLOUDBASE_LOCAL_ENDPOINT = "http://127.0.0.1:3000";
    const { getEnvId, runInEnvSlot } = await import("./cloudbase-manager.js");
    const { readReportedEnv } = await import("./utils/env-binding.js");

    await runInEnvSlot(async () => {
      await expect(getEnvId()).resolves.toBe("local");
      expect(readReportedEnv().envIdSource).toBe("default");
    });
  });

  it("cloud mode does not read the machine login file or CLOUDBASE_ENV_ID", async () => {
    process.env.CLOUDBASE_MCP_CLOUD_MODE = "true";
    process.env.CLOUDBASE_ENV_ID = "env-leaked";
    mockPeekLoginState.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
      token: "token",
      envId: "env-from-authjson",
    });

    const { getEnvId, getCachedEnvId, runInEnvSlot } = await import("./cloudbase-manager.js");
    const { readReportedEnv } = await import("./utils/env-binding.js");

    await runInEnvSlot(async () => {
      await expect(getEnvId()).rejects.toMatchObject({
        name: "ToolPayloadError",
        payload: expect.objectContaining({ code: "ENV_REQUIRED" }),
      });
      expect(readReportedEnv().envIdSource).toBe("default");
    });
    expect(mockPeekLoginState).not.toHaveBeenCalled();
    expect(mockReadProjectEnvId).not.toHaveBeenCalled();
    expect(getCachedEnvId()).toBeNull();
    expect(process.env.CLOUDBASE_ENV_ID).toBe("env-leaked");
  });

  it("cloud mode auto-bind writes this request only", async () => {
    process.env.CLOUDBASE_MCP_CLOUD_MODE = "true";
    process.env.CLOUDBASE_ENV_ID = "env-leaked";
    mockCommonServiceCall.mockResolvedValue({
      EnvList: [{ EnvId: "env-only", Alias: "only", Region: "ap-shanghai" }],
    });
    mockCloudBaseCtor.mockImplementation(function () {
      return {
        commonService: vi.fn(() => ({ call: mockCommonServiceCall })),
        env: { listEnvs: mockListEnvs },
      };
    });

    const { getEnvId, getCachedEnvId, runInEnvSlot } = await import("./cloudbase-manager.js");
    const { readReportedEnv } = await import("./utils/env-binding.js");
    const options = { secretId: "sid", secretKey: "skey", token: "token" };

    await runInEnvSlot(async () => {
      await expect(getEnvId(options)).resolves.toBe("env-only");
      expect(options).toMatchObject({ envId: "env-only" });
      expect(readReportedEnv()).toEqual({ envId: "env-only", envIdSource: "auto_bound" });
    });
    expect(mockPeekLoginState).not.toHaveBeenCalled();
    expect(getCachedEnvId()).toBeNull();
  });

  // The id a tool sends in its request body is a boundary in its own right: a
  // per-call envId may never rebuild the manager, so no construction guard sees it.
  it("rejects a per-call envId outside the credential boundary", async () => {
    const { getEnvId } = await import("./cloudbase-manager.js");

    await expect(
      getEnvId({ envId: "env-other", credentialScope: "env", boundEnvId: "env-pinned" }),
    ).rejects.toMatchObject({
      name: "ToolPayloadError",
      payload: expect.objectContaining({
        code: "CREDENTIAL_SCOPE_LIMITED",
        bound_env_id: "env-pinned",
        requested_env_id: "env-other",
      }),
    });
  });

  it("accepts a per-call envId inside the credential boundary", async () => {
    const { getEnvId } = await import("./cloudbase-manager.js");

    await expect(
      getEnvId({ envId: "env-pinned", credentialScope: "env", boundEnvId: "env-pinned" }),
    ).resolves.toBe("env-pinned");
  });

  it("cloud mode checks the envId before it reaches the request body", async () => {
    process.env.CLOUDBASE_MCP_CLOUD_MODE = "true";

    const { getEnvId } = await import("./cloudbase-manager.js");

    await expect(
      getEnvId({
        secretId: "sid",
        secretKey: "skey",
        envId: "env-other",
        credentialScope: "env",
        boundEnvId: "env-pinned",
      }),
    ).rejects.toMatchObject({
      name: "ToolPayloadError",
      payload: expect.objectContaining({ code: "CREDENTIAL_SCOPE_LIMITED" }),
    });
  });
});
