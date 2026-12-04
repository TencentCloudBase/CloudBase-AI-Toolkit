import { beforeEach, describe, expect, it, vi } from "vitest";

const { authStoreData, call } = vi.hoisted(() => ({
  call: vi.fn(async (): Promise<any> => { throw new Error("invalid token"); }),
  authStoreData: {} as Record<string, any>,
}));

vi.mock("@cloudbase/toolbox", () => ({
  AuthSupervisor: {
    getInstance: vi.fn(() => ({
      getLoginState: vi.fn(),
      loginByWebAuth: vi.fn(),
      loginByApiKey: vi.fn(),
      logout: vi.fn(),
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
  cloudbaseConfigDir: "/tmp/cb-capi-scope-test-config",
  resolveCredential: (data: any) => data,
  refreshTmpToken: vi.fn(),
  exchangeApiKeyForCredential: vi.fn(),
  checkAndGetCredential: vi.fn(async () => null),
  getProjectDir: vi.fn(() => "/tmp/cb-capi-scope-test-project"),
}));

vi.mock("../cloudbase-manager.js", () => ({
  getCloudBaseManager: vi.fn(async () => ({
    commonService: () => ({
      call,
    }),
  })),
  extractRequestId: vi.fn(),
  logCloudBaseResult: vi.fn(),
}));

import { getCloudBaseManager } from "../cloudbase-manager.js";
import { registerFunctionTools } from "./functions.js";
import { peekLoginState } from "../auth.js";
import { getActiveCredentialScope, getCredentialScope } from "./env.js";
import { buildCapiFailureResult, registerCapiTools } from "./capi.js";

/**
 * 跨模块回归：callCloudApi 的失败分类必须取「本轮真正生效的凭据」的范围，
 * 而不是调用方随手传的一个字符串。全局槽里的 API Key 凭据没有进程环境变量，
 * 旧版范围判定会把它当成账号级，把「权限边界」误报成「凭据无效」。
 */
describe("callCloudApi credential scope comes from the resolved credential", () => {
  beforeEach(() => {
    for (const key of Object.keys(authStoreData)) delete authStoreData[key];
    delete process.env.CLOUDBASE_API_KEY;
    delete process.env.CLOUDBASE_ENV_ID;
    delete process.env.TENCENTCLOUD_SECRETID;
    delete process.env.TENCENTCLOUD_SECRETKEY;
  });

  it.each(["manageFunctions", "callCloudApi"])("blocks the first %s invocation with a stored API key", async (tool) => {
    await peekLoginState();
    expect(getCredentialScope({})).toBe("account");
    authStoreData.credential = {
      secretId: "sid", secretKey: "skey", authSource: "api_key", apiKey: "k", envId: "env-a",
    };
    const getEnvInfo = vi.fn();
    call.mockClear();
    vi.mocked(getCloudBaseManager).mockImplementationOnce(async () => {
      await peekLoginState();
      return { env: { getEnvInfo }, commonService: () => ({ call }) } as any;
    });
    const handlers: Record<string, any> = {};
    const server = {
      cloudBaseOptions: { envId: "env-a" },
      logger: vi.fn(),
      registerTool: (name: string, _meta: any, handler: any) => { handlers[name] = handler; },
    };
    if (tool === "manageFunctions") {
      registerFunctionTools(server as any);
      const result = await handlers.manageFunctions({ action: "invokeFunction", functionName: "hello" });
      expect(JSON.parse(result.content[0].text).message).toMatch(/单环境凭据|single-env credential/);
    } else {
      registerCapiTools(server as any);
      await expect(handlers.callCloudApi({ service: "scf", action: "invoke" }))
        .rejects.toThrow(/单环境凭据|single-env credential/);
    }
    expect(getEnvInfo).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
  });

  it.each(["manageFunctions", "callCloudApi"])("lets %s invoke with host-supplied account credentials after a local API key was resolved", async (tool) => {
    authStoreData.credential = {
      secretId: "sid", secretKey: "skey", authSource: "api_key", apiKey: "k", envId: "env-a",
    };
    await peekLoginState();
    expect(getCredentialScope({})).toBe("single_env");
    const getEnvInfo = vi.fn(async () => { throw new Error("no env info in test"); });
    const invokeFunction = vi.fn(async () => ({ RequestId: "req-1", RetMsg: "ok" }));
    call.mockClear();
    call.mockImplementationOnce(async () => ({ RequestId: "req-2" }));
    vi.mocked(getCloudBaseManager).mockImplementationOnce(async () => ({
      env: { getEnvInfo },
      functions: { invokeFunction },
      commonService: () => ({ call }),
    }) as any);
    const handlers: Record<string, any> = {};
    const server = {
      cloudBaseOptions: { envId: "env-a", secretId: "host-sid", secretKey: "host-skey", credentialScope: "account" },
      logger: vi.fn(),
      registerTool: (name: string, _meta: any, handler: any) => { handlers[name] = handler; },
    };
    if (tool === "manageFunctions") {
      registerFunctionTools(server as any);
      const result = await handlers.manageFunctions({ action: "invokeFunction", functionName: "hello" });
      expect(result.content[0].text).not.toMatch(/单环境凭据|single-env credential/);
      expect(invokeFunction).toHaveBeenCalled();
    } else {
      registerCapiTools(server as any);
      await handlers.callCloudApi({ service: "scf", action: "Invoke" });
      expect(call).toHaveBeenCalled();
    }
  });

  it("does not let a resolved local API key decide scope for the loopback endpoint", async () => {
    authStoreData.credential = {
      secretId: "sid", secretKey: "skey", authSource: "api_key", apiKey: "k", envId: "env-a",
    };
    await peekLoginState();
    expect(getActiveCredentialScope({})).toBe("single_env");
    process.env.CLOUDBASE_LOCAL_ENDPOINT = "http://127.0.0.1:3000";
    try {
      expect(getActiveCredentialScope({})).toBe("account");
      expect(getActiveCredentialScope({ credentialScope: "env" })).toBe("single_env");
    } finally {
      delete process.env.CLOUDBASE_LOCAL_ENDPOINT;
    }
  });

  it("全局槽 api_key 凭据：invalid token 判为 credential_scope_limited", async () => {
    authStoreData.credential = {
      secretId: "sid",
      secretKey: "skey",
      authSource: "api_key",
      apiKey: "k",
      envId: "env-a",
    };

    await peekLoginState();
    const scope = getCredentialScope({});
    expect(scope).toBe("single_env");

    const result = buildCapiFailureResult(
      "tcb",
      "DescribeEnvs",
      new Error("invalid token"),
      scope,
    );
    const payload = JSON.parse(result.content[0].text);
    expect(payload.credential_scope).toBe("single_env");
    expect(payload.error_category).toBe("credential_scope_limited");
  });

  // 账号级凭据调用管控面接口被 CAM 拒绝时，网关同样返回 invalid token；
  // 不能因为 scope 是 account 就把它说成「凭据无效，去重新登录」。
  it("device 登录态：同样的 invalid token 仍判为权限边界", async () => {
    authStoreData.credential = {
      secretId: "sid",
      secretKey: "skey",
      refreshToken: "rt",
      envId: "env-a",
    };

    await peekLoginState();
    const scope = getCredentialScope({});
    expect(scope).toBe("account");

    const result = buildCapiFailureResult(
      "tcb",
      "DescribeEnvs",
      new Error("invalid token"),
      scope,
    );
    const payload = JSON.parse(result.content[0].text);
    expect(payload.credential_scope).toBe("account");
    expect(payload.error_category).toBe("credential_scope_limited");
  });
});


describe("callCloudApi handler 自己取凭据范围", () => {
  it("宿主声明环境级凭据时，失败回执由 handler 内部判定，不靠调用方传 scope", async () => {
    authStoreData.credential = {
      secretId: "sid",
      secretKey: "skey",
      refreshToken: "rt",
    };
    await peekLoginState();

    const handlers: Record<string, any> = {};
    const server = {
      cloudBaseOptions: { credentialScope: "env", envId: "env-host" },
      logger: vi.fn(),
      lang: "zh",
      registerTool: (name: string, _meta: any, handler: any) => {
        handlers[name] = handler;
      },
    };
    registerCapiTools(server as any);

    call.mockClear();
    for (const action of ["Invoke", "InvokeFunction"]) {
      await expect(handlers.callCloudApi({ service: "scf", action }))
        .rejects.toThrow(/单环境凭据|single-env credential/);
    }
    expect(call).not.toHaveBeenCalled();

    const result = await handlers.callCloudApi({
      service: "tcb",
      action: "DescribeEnvs",
    });
    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(false);
    expect(payload.credential_scope).toBe("single_env");
    expect(payload.error_category).toBe("credential_scope_limited");
  });
});
