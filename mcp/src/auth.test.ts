import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockAuthGetLoginState,
  mockAuthLoginByWebAuth,
  mockAuthLoginByApiKey,
  mockAuthLogout,
  mockAuthStore,
  authStoreData,
  cliConfigDir,
  mockCheckAndGetCredential,
  mockExchangeApiKeyForCredential,
  projectAuthDir,
} = vi.hoisted(() => {
  const { tmpdir } = require("node:os") as typeof import("node:os");
  const { join: joinPath } = require("node:path") as typeof import("node:path");
  const authStoreData: Record<string, any> = {};
  /**
   * 忠实模拟 @cloudbase/toolbox 的 LocalStore：文件解析结果缓存在 `db` 上，此后只读缓存，
   * 清掉 `db` 才会重新读盘——这正是被测代码要在 mtime 变化时触发的那一步。
   * 未设置 `db` 时行为与「每次都读 authStoreData」完全一致，既有用例不受影响。
   */
  const mockAuthStore = {
    db: undefined as Record<string, any> | undefined,
    get: vi.fn(async (key: string) => {
      const source = mockAuthStore.db ?? authStoreData;
      return source[key];
    }),
    set: vi.fn(async (key: string, value: any) => {
      authStoreData[key] = value;
      const cache = mockAuthStore.db;
      if (cache) {
        cache[key] = value;
      }
    }),
    delete: vi.fn(async (key: string) => {
      delete authStoreData[key];
      const cache = mockAuthStore.db;
      if (cache) {
        delete cache[key];
      }
    }),
  };
  return {
    mockAuthGetLoginState: vi.fn(),
    mockAuthLoginByWebAuth: vi.fn(),
    mockAuthLoginByApiKey: vi.fn(),
    mockAuthLogout: vi.fn(),
    authStoreData,
    cliConfigDir: joinPath(tmpdir(), `cb-mcp-auth-flat-${process.pid}`),
    mockCheckAndGetCredential: vi.fn(),
    mockExchangeApiKeyForCredential: vi.fn(),
    // 项目级凭据目录：默认不存在 ⇒ 探测一律落空、回落到全局登录态
    projectAuthDir: joinPath(tmpdir(), `cb-mcp-auth-project-${process.pid}`),
    mockAuthStore,
  };
});

vi.mock("@cloudbase/toolbox", () => ({
  AuthSupervisor: {
    getInstance: vi.fn(() => ({
      getLoginState: mockAuthGetLoginState,
      loginByWebAuth: mockAuthLoginByWebAuth,
      loginByApiKey: mockAuthLoginByApiKey,
      logout: mockAuthLogout,
    })),
  },
  authStore: mockAuthStore,
  cloudbaseConfigDir: cliConfigDir,
  resolveCredential: (data: any) => data,
  refreshTmpToken: vi.fn(),
  exchangeApiKeyForCredential: mockExchangeApiKeyForCredential,
  checkAndGetCredential: mockCheckAndGetCredential,
  getProjectDir: vi.fn(() => projectAuthDir),
}));

vi.mock("./utils/logger.js", () => ({
  debug: vi.fn(),
}));

vi.mock("./utils/site-map.js", () => {
  const normalizeSite = (v: unknown) =>
    v === "intl" ? "intl" : v === "domestic" ? "domestic" : undefined;
  const getSite = (region?: string, site?: string) => {
    const normalized = normalizeSite(site);
    if (normalized) {
      return normalized;
    }
    if (region === "ap-singapore") {
      return "ambiguous" as const;
    }
    return "domestic" as const;
  };
  return {
    normalizeSite,
    getSite,
    resolveSite: (region?: string, site?: string) => {
      const result = getSite(region, site);
      return result === "ambiguous" ? "intl" : result;
    },
    // 行为等价简化版：仅显式 intl 站点返回 ap-singapore，其余回落默认网关
    resolveApiKeyExchangeRegion: (opts?: { site?: string; region?: string }) => {
      const site = normalizeSite(opts?.site) ?? normalizeSite(process.env.TCB_SITE);
      return site === "intl" ? "ap-singapore" : undefined;
    },
    resolveSiteAndRegion: (opts?: { site?: string; region?: string }) => {
      const site = normalizeSite(opts?.site) ?? normalizeSite(process.env.TCB_SITE) ?? "domestic";
      return { site, region: opts?.region ?? "ap-shanghai" };
    },
    SITE_REGION_MAP: {
      domestic: {
        authHost: "tcb.cloud.tencent.com",
        oauthEndpoint: "https://tcb-api.cloud.tencent.com/qcloud-tcb/v1/oauth",
      },
      intl: {
        authHost: "tcb.tencentcloud.com",
        oauthEndpoint: "https://tcb-api.tencentcloud.com/qcloud-tcb/v1/oauth",
      },
    },
  };
});

vi.mock("./utils/tencent-cloud.js", () => ({
  isInternationalRegion: vi.fn(() => false),
}));

beforeEach(() => {
  Object.keys(authStoreData).forEach((key) => delete authStoreData[key]);
  mockAuthStore.db = undefined;
  mkdirSync(cliConfigDir, { recursive: true });
  rmSync(join(cliConfigDir, "config.json"), { force: true });
  rmSync(projectAuthDir, { recursive: true, force: true });
  vi.clearAllMocks();
  mockAuthGetLoginState.mockResolvedValue(null);
  mockCheckAndGetCredential.mockResolvedValue(null);
  mockAuthLoginByWebAuth.mockResolvedValue({
    secretId: "sid",
    secretKey: "skey",
  });
});

describe("auth config resolution", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    delete process.env.TCB_AUTH_MODE;
    delete process.env.TCB_AUTH_CLIENT_ID;
    delete process.env.TCB_AUTH_OAUTH_ENDPOINT;
    delete process.env.TCB_AUTH_OAUTH_CUSTOM;
    delete process.env.TENCENTCLOUD_SECRETID;
    delete process.env.TENCENTCLOUD_SECRETKEY;
    delete process.env.TENCENTCLOUD_SESSIONTOKEN;
    delete process.env.CLOUDBASE_ENV_ID;
    delete process.env.CLOUDBASE_API_KEY;
    delete process.env.CLOUDBASE_APIKEY;
    mockAuthGetLoginState.mockResolvedValue(null);
    mockAuthLoginByWebAuth.mockResolvedValue({
      secretId: "sid",
      secretKey: "skey",
    });
    mockAuthLoginByApiKey.mockResolvedValue({
      secretId: "api-sid",
      secretKey: "api-skey",
      envId: "env-from-api-key",
    });
    mockAuthLogout.mockResolvedValue(undefined);
  });

  afterEach(() => {
    delete process.env.TCB_AUTH_MODE;
    delete process.env.TCB_AUTH_CLIENT_ID;
    delete process.env.TCB_AUTH_OAUTH_ENDPOINT;
    delete process.env.TCB_AUTH_OAUTH_CUSTOM;
    delete process.env.CLOUDBASE_API_KEY;
    delete process.env.CLOUDBASE_APIKEY;
    delete process.env.CLOUDBASE_ENV_ID;
  });

  it("should use toolbox defaults when no auth overrides are configured", async () => {
    const { resolveAuthOptions } = await import("./auth.js");

    expect(resolveAuthOptions()).toMatchObject({
      authMode: "device",
      clientId: undefined,
      oauthEndpoint: undefined,
      oauthCustom: false,
      usesToolboxDefaults: true,
    });
  });

  it("should resolve auth overrides from env, server, and tool with correct precedence", async () => {
    process.env.TCB_AUTH_MODE = "device";
    process.env.TCB_AUTH_CLIENT_ID = "env-client";
    process.env.TCB_AUTH_OAUTH_ENDPOINT = "https://env.example.com/oauth";
    process.env.TCB_AUTH_OAUTH_CUSTOM = "true";

    const { resolveAuthOptions } = await import("./auth.js");

    expect(
      resolveAuthOptions({
        serverAuthOptions: {
          clientId: "server-client",
          oauthEndpoint: "https://server.example.com/oauth",
        },
        clientId: "tool-client",
      }),
    ).toMatchObject({
      authMode: "device",
      clientId: "tool-client",
      oauthEndpoint: "https://server.example.com/oauth",
      oauthCustom: true,
      usesToolboxDefaults: false,
    });
  });

  it("should default oauthCustom to true when oauthEndpoint is configured", async () => {
    const { resolveAuthOptions } = await import("./auth.js");

    expect(
      resolveAuthOptions({
        oauthEndpoint: "https://custom.example.com/oauth",
      }),
    ).toMatchObject({
      oauthEndpoint: "https://custom.example.com/oauth",
      oauthCustom: true,
    });
  });

  it("should validate oauthCustom requires endpoint", async () => {
    const { getAuthConfigValidationError } = await import("./auth.js");

    expect(
      getAuthConfigValidationError({
        authMode: "device",
        oauthCustom: true,
        usesToolboxDefaults: false,
      }),
    ).toContain("oauthCustom=true");
  });

  it("should allow oauthEndpoint when oauthCustom is explicitly false (standard wrapped endpoint)", async () => {
    const { getAuthConfigValidationError } = await import("./auth.js");

    expect(
      getAuthConfigValidationError({
        authMode: "device",
        oauthEndpoint: "https://tcb-api.tencentcloud.com/qcloud-tcb/v1/oauth",
        oauthCustom: false,
        usesToolboxDefaults: false,
      }),
    ).toBeNull();
  });

  it("buildDeviceLoginOptions should apply intl endpoint override and auth URL rewrite", async () => {
    const { buildDeviceLoginOptions } = await import("./auth.js");

    const loginOptions = buildDeviceLoginOptions(
      {
        authMode: "device",
        oauthCustom: false,
        usesToolboxDefaults: true,
      },
      { site: "intl" },
    );

    expect(loginOptions.flow).toBe("device");
    expect((loginOptions.getOAuthEndpoint as (h: string) => string)("ignored")).toBe(
      "https://tcb-api.tencentcloud.com/qcloud-tcb/v1/oauth",
    );
    const rewritten = (loginOptions.getAuthUrl as (u: string) => string)(
      "https://tcb.cloud.tencent.com/dev#/cli-auth?from=cli&flow=device",
    );
    expect(rewritten).toBe(
      "https://tcb.tencentcloud.com/dev#/cli-auth?from=cli&flow=device&allowNoEnv=true",
    );
    expect(loginOptions.custom).toBeUndefined();
  });

  it("buildDeviceLoginOptions should prefer explicit oauthEndpoint over intl override", async () => {
    const { buildDeviceLoginOptions } = await import("./auth.js");

    const loginOptions = buildDeviceLoginOptions(
      {
        authMode: "device",
        oauthEndpoint: "https://custom.example.com/oauth",
        oauthCustom: true,
        usesToolboxDefaults: false,
      },
      { site: "intl" },
    );

    expect((loginOptions.getOAuthEndpoint as (h: string) => string)("ignored")).toBe(
      "https://custom.example.com/oauth",
    );
    expect(loginOptions.custom).toBe(true);
  });

  it("buildDeviceLoginOptions should add allowNoEnv to the domestic auth URL", async () => {
    const { buildDeviceLoginOptions } = await import("./auth.js");

    const loginOptions = buildDeviceLoginOptions(
      {
        authMode: "device",
        oauthCustom: false,
        usesToolboxDefaults: true,
      },
      { site: "domestic" },
    );

    expect(loginOptions.getOAuthEndpoint).toBeUndefined();
    const authUrl = (loginOptions.getAuthUrl as (u: string) => string)(
      "https://tcb.cloud.tencent.com/dev#/cli-auth?user_code=WDJB-MJHT&from=cli&flow=device",
    );
    expect(authUrl).toBe(
      "https://tcb.cloud.tencent.com/dev#/cli-auth?user_code=WDJB-MJHT&from=cli&flow=device&allowNoEnv=true",
    );
  });

  it("buildDeviceLoginOptions should put the requested envId in the auth URL top-level query", async () => {
    const { buildDeviceLoginOptions } = await import("./auth.js");

    const loginOptions = buildDeviceLoginOptions(
      {
        authMode: "device",
        oauthCustom: false,
        usesToolboxDefaults: true,
      },
      { site: "domestic", envId: "ethan01-d6gve6s8d57a1e48" },
    );

    const authUrl = (loginOptions.getAuthUrl as (u: string) => string)(
      "https://tcb.cloud.tencent.com/dev#/cli-auth?user_code=WDJB-MJHT&from=cli&flow=device",
    );
    expect(authUrl).toBe(
      "https://tcb.cloud.tencent.com/dev?envId=ethan01-d6gve6s8d57a1e48#/cli-auth?user_code=WDJB-MJHT&from=cli&flow=device&allowNoEnv=true",
    );
  });

  it("appendEnvIdParam should rewrite the inner _redirect_uri auth page without eating outer params", async () => {
    const { appendEnvIdParam } = await import("./auth.js");
    const inner = "https://tcb.cloud.tencent.com/dev#/cli-auth?from=cli&flow=device";
    const outer = `https://tcb.cloud.tencent.com/login?cliAuth=1&_redirect_uri=${encodeURIComponent(inner)}&port=12345`;

    const result = appendEnvIdParam(outer, "ethan01-d6gve6s8d57a1e48");
    const parsed = new URL(result);

    expect(parsed.searchParams.get("port")).toBe("12345");
    expect(parsed.searchParams.get("_redirect_uri")).toBe(
      "https://tcb.cloud.tencent.com/dev?envId=ethan01-d6gve6s8d57a1e48#/cli-auth?from=cli&flow=device",
    );
  });

  it("appendEnvIdParam should not overwrite an existing envId", async () => {
    const { appendEnvIdParam } = await import("./auth.js");
    const url = "https://tcb.cloud.tencent.com/dev?envId=env-existing#/cli-auth?user_code=WDJB-MJHT";
    expect(appendEnvIdParam(url, "env-requested")).toBe(url);
  });

  it("appendEnvIdParam should skip invalid values and non-official hosts", async () => {
    const { appendEnvIdParam } = await import("./auth.js");
    const custom = "https://example.com/dev#/cli-auth?user_code=WDJB-MJHT";
    expect(appendEnvIdParam(custom, "env-requested")).toBe(custom);
    const official = "https://tcb.cloud.tencent.com/dev#/cli-auth";
    expect(appendEnvIdParam(official, "undefined")).toBe(official);
    expect(appendEnvIdParam(official, "  ")).toBe(official);
  });

  it("buildDeviceLoginOptions should leave a custom verification_uri untouched", async () => {
    const { buildDeviceLoginOptions } = await import("./auth.js");

    const loginOptions = buildDeviceLoginOptions(
      {
        authMode: "device",
        oauthEndpoint: "https://custom.example.com/oauth",
        oauthCustom: true,
        usesToolboxDefaults: false,
      },
      { site: "domestic" },
    );

    const authUrl = (loginOptions.getAuthUrl as (u: string) => string)(
      "https://custom.example.com/device?user_code=WDJB-MJHT",
    );
    expect(authUrl).toBe("https://custom.example.com/device?user_code=WDJB-MJHT");
  });

  it("should reject device-only overrides when authMode is web", async () => {
    const { ensureLogin } = await import("./auth.js");

    await expect(
      ensureLogin({
        authMode: "web",
        oauthEndpoint: "https://custom.example.com/oauth",
      }),
    ).rejects.toThrow("authMode=device");
  });

  it("should pass resolved device auth options to toolbox login", async () => {
    mockAuthGetLoginState
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        secretId: "sid",
        secretKey: "skey",
      });

    const { ensureLogin } = await import("./auth.js");

    await ensureLogin({
      clientId: "tool-client",
      oauthEndpoint: "https://custom.example.com/oauth",
      oauthCustom: true,
    });

    expect(mockAuthLoginByWebAuth).toHaveBeenCalledWith(
      expect.objectContaining({
        flow: "device",
        client_id: "tool-client",
        custom: true,
        getOAuthEndpoint: expect.any(Function),
      }),
    );

    const loginOptions = mockAuthLoginByWebAuth.mock.calls.at(-1)![0];
    expect(loginOptions.getOAuthEndpoint("ignored")).toBe(
      "https://custom.example.com/oauth",
    );
  });
});

describe("CloudBase API Key env resolution", () => {
  beforeEach(() => {
    vi.resetModules();
    delete process.env.CLOUDBASE_API_KEY;
    delete process.env.CLOUDBASE_APIKEY;
    delete process.env.CLOUDBASE_ENV_ID;
    delete process.env.TENCENTCLOUD_SECRETID;
    delete process.env.TENCENTCLOUD_SECRETKEY;
    mockAuthGetLoginState.mockResolvedValue(null);
    mockAuthLoginByApiKey.mockResolvedValue({
      secretId: "api-sid",
      secretKey: "api-skey",
      envId: "env-test",
    });
  });

  afterEach(() => {
    delete process.env.CLOUDBASE_API_KEY;
    delete process.env.CLOUDBASE_APIKEY;
    delete process.env.CLOUDBASE_ENV_ID;
  });

  it("should prefer CLOUDBASE_API_KEY over CLOUDBASE_APIKEY", async () => {
    process.env.CLOUDBASE_API_KEY = "primary-key";
    process.env.CLOUDBASE_APIKEY = "fallback-key";

    const { getCloudBaseApiKeyFromEnv } = await import("./auth.js");

    expect(getCloudBaseApiKeyFromEnv()).toBe("primary-key");
  });

  it("should fall back to CLOUDBASE_APIKEY when CLOUDBASE_API_KEY is unset", async () => {
    process.env.CLOUDBASE_APIKEY = "fallback-key";

    const { getCloudBaseApiKeyFromEnv } = await import("./auth.js");

    expect(getCloudBaseApiKeyFromEnv()).toBe("fallback-key");
  });

  it("peekLoginState should use CLOUDBASE_APIKEY fallback for API Key mode", async () => {
    process.env.CLOUDBASE_APIKEY = "compat-api-key";
    process.env.CLOUDBASE_ENV_ID = "env-test";

    const { peekLoginState } = await import("./auth.js");
    const loginState = await peekLoginState();

    expect(mockAuthLoginByApiKey).toHaveBeenCalledWith(
      "compat-api-key",
      "env-test",
      expect.objectContaining({ cwd: expect.any(String) }),
    );
    expect(loginState).toMatchObject({
      secretId: "api-sid",
      secretKey: "api-skey",
      envId: "env-test",
    });
  });

  it("peekLoginState should drop a serialized undefined envId", async () => {
    // 无环境账号的 web 授权回调写进 auth.json 的是 envId="undefined" 字符串
    authStoreData.credential = {
      secretId: "flat-sid",
      secretKey: "flat-skey",
      envId: "undefined",
    };

    const { peekLoginState } = await import("./auth.js");
    const loginState = await peekLoginState();

    expect(loginState?.secretId).toBe("flat-sid");
    expect(loginState?.envId).toBeUndefined();
  });

  it("peekLoginState should prefer CLOUDBASE_API_KEY when both are set", async () => {
    process.env.CLOUDBASE_API_KEY = "primary-key";
    process.env.CLOUDBASE_APIKEY = "fallback-key";
    process.env.CLOUDBASE_ENV_ID = "env-test";

    const { peekLoginState } = await import("./auth.js");
    await peekLoginState();

    expect(mockAuthLoginByApiKey).toHaveBeenCalledWith(
      "primary-key",
      "env-test",
      expect.objectContaining({ cwd: expect.any(String) }),
    );
  });

  it("peekLoginState should pass ap-singapore region when TCB_SITE=intl", async () => {
    process.env.CLOUDBASE_API_KEY = "intl-key";
    process.env.CLOUDBASE_ENV_ID = "env-intl";
    process.env.TCB_SITE = "intl";

    const { peekLoginState } = await import("./auth.js");
    await peekLoginState();

    expect(mockAuthLoginByApiKey).toHaveBeenCalledWith(
      "intl-key",
      "env-intl",
      expect.objectContaining({ cwd: expect.any(String), region: "ap-singapore" }),
    );
  });

  it("peekLoginState should pass through TENCENTCLOUD_SECRETID/SECRETKEY directly under TCB_SITE=intl", async () => {
    // 国际站腾讯云密钥直登：密钥凭据与站点无关，原样透传，不触发 API Key 换取或 device flow
    process.env.TENCENTCLOUD_SECRETID = "intl-secret-id";
    process.env.TENCENTCLOUD_SECRETKEY = "intl-secret-key";
    process.env.CLOUDBASE_ENV_ID = "test-env-0000000000000000";
    process.env.TCB_SITE = "intl";

    const { peekLoginState } = await import("./auth.js");
    const loginState = await peekLoginState();

    expect(mockAuthLoginByApiKey).not.toHaveBeenCalled();
    expect(mockAuthLoginByWebAuth).not.toHaveBeenCalled();
    expect(loginState).toMatchObject({
      secretId: "intl-secret-id",
      secretKey: "intl-secret-key",
      envId: "test-env-0000000000000000",
    });
  });

  it("peekLoginState should not pass region for domestic default gateway", async () => {
    process.env.CLOUDBASE_API_KEY = "cn-key";
    process.env.CLOUDBASE_ENV_ID = "env-cn";
    delete process.env.TCB_SITE;
    delete process.env.TCB_REGION;

    const { peekLoginState } = await import("./auth.js");
    await peekLoginState();

    const opts = mockAuthLoginByApiKey.mock.calls.at(-1)?.[2];
    expect(opts).toEqual(expect.objectContaining({ cwd: expect.any(String) }));
    expect(opts?.region).toBeUndefined();
  });
});

describe("device auth challenge helpers", () => {
  it("should append user_code to standard verification_uri", async () => {
    const { buildVerificationUriComplete } = await import("./auth.js");

    expect(
      buildVerificationUriComplete({
        user_code: "WDJB-MJHT",
        verification_uri: "https://example.com/device",
      }),
    ).toBe("https://example.com/device?user_code=WDJB-MJHT");
  });

  it("should append user_code inside hash route query", async () => {
    const { buildVerificationUriComplete } = await import("./auth.js");

    expect(
      buildVerificationUriComplete({
        user_code: "48NK-MSUK",
        verification_uri:
          "https://tcb.cloud.tencent.com/dev#/cli-auth?from=cli&flow=device",
      }),
    ).toBe(
      "https://tcb.cloud.tencent.com/dev#/cli-auth?from=cli&flow=device&user_code=48NK-MSUK",
    );
  });

  it("should prefer explicit verification_uri_complete without modification", async () => {
    const { buildVerificationUriComplete } = await import("./auth.js");

    expect(
      buildVerificationUriComplete({
        user_code: "48NK-MSUK",
        verification_uri:
          "https://tcb.cloud.tencent.com/dev#/cli-auth?from=cli&flow=device",
        verification_uri_complete:
          "https://tcb.cloud.tencent.com/dev#/cli-auth?from=cli&flow=device&user_code=48NK-MSUK",
      }),
    ).toBe(
      "https://tcb.cloud.tencent.com/dev#/cli-auth?from=cli&flow=device&user_code=48NK-MSUK",
    );
  });

  it("should build challenge payload with complete URL", async () => {
    const { buildDeviceAuthChallengePayload } = await import("./auth.js");

    expect(
      buildDeviceAuthChallengePayload({
        user_code: "WDJB-MJHT",
        verification_uri: "https://example.com/device",
        device_code: "device-code",
        expires_in: 600,
      }),
    ).toEqual({
      user_code: "WDJB-MJHT",
      verification_uri: "https://example.com/device",
      verification_uri_complete: "https://example.com/device?user_code=WDJB-MJHT",
      expires_in: 600,
    });
  });
});

describe("flat credential storage", () => {
  it("should read the same flat credential for an explicit intl site", async () => {
    authStoreData.credential = {
      secretId: "flat-sid",
      secretKey: "flat-skey",
      refreshToken: "rt",
    };

    const { peekLoginState } = await import("./auth.js");
    const loginState = await peekLoginState({ site: "intl" });

    expect(loginState).toMatchObject({
      secretId: "flat-sid",
      secretKey: "flat-skey",
    });
    expect(authStoreData.credential).not.toHaveProperty("domestic");
    expect(authStoreData.credential).not.toHaveProperty("intl");
  });

  it("should read a flat credential when no site is requested", async () => {
    authStoreData.credential = {
      secretId: "legacy-sid",
      secretKey: "legacy-skey",
    };

    const { peekLoginState } = await import("./auth.js");
    const loginState = await peekLoginState();

    expect(loginState).toMatchObject({
      secretId: "legacy-sid",
      secretKey: "legacy-skey",
    });
  });

  it("should keep uin when refreshing an expired temp credential", async () => {
    authStoreData.credential = {
      secretId: "old-sid",
      secretKey: "old-skey",
      refreshToken: "rt",
      uin: 123811017,
      accessTokenExpired: Date.now() - 60_000,
      expired: Date.now() + 10 * 60_000,
    };
    const toolbox = await import("@cloudbase/toolbox");
    vi.mocked(toolbox.refreshTmpToken).mockResolvedValueOnce({
      secretId: "new-sid",
      secretKey: "new-skey",
      accessTokenExpired: Date.now() + 60 * 60_000,
    } as any);

    const { peekLoginState } = await import("./auth.js");
    const loginState = await peekLoginState();

    expect(loginState?.secretId).toBe("new-sid");
    expect(loginState?.uin).toBe(123811017);
    expect(authStoreData.credential).toMatchObject({
      secretId: "new-sid",
      uin: 123811017,
    });
    expect(authStoreData.credential).not.toHaveProperty("domestic");
  });

  it("renews an expired global API Key credential by exchanging the key again", async () => {
    authStoreData.credential = {
      secretId: "old-sid",
      secretKey: "old-skey",
      authSource: "api_key",
      apiKey: "ak",
      envId: "env-1",
      uin: 123811017,
      accessTokenExpired: Date.now() - 60_000,
    };
    const toolbox = await import("@cloudbase/toolbox");
    vi.mocked(toolbox.exchangeApiKeyForCredential).mockResolvedValueOnce({
      secretId: "fresh-sid",
      secretKey: "fresh-skey",
      token: "fresh-token",
      accessTokenExpired: Date.now() + 60 * 60_000,
      envId: "env-1",
    } as any);

    const { peekLoginState } = await import("./auth.js");
    const loginState = await peekLoginState();

    expect(loginState?.secretId).toBe("fresh-sid");
    expect(toolbox.exchangeApiKeyForCredential).toHaveBeenCalledWith({
      apiKey: "ak",
      envId: "env-1",
    });
    expect(authStoreData.credential).toMatchObject({
      secretId: "fresh-sid",
      authSource: "api_key",
      apiKey: "ak",
      uin: 123811017,
    });
  });

  it("returns a permanent key unchanged and never exchanges it", async () => {
    authStoreData.credential = {
      secretId: "permanent-sid",
      secretKey: "permanent-skey",
    };
    const toolbox = await import("@cloudbase/toolbox");
    vi.mocked(toolbox.exchangeApiKeyForCredential).mockClear();

    const { peekLoginState } = await import("./auth.js");
    const loginState = await peekLoginState();

    expect(loginState?.secretId).toBe("permanent-sid");
    expect(toolbox.exchangeApiKeyForCredential).not.toHaveBeenCalled();
  });

  it("reports not logged in when an expired credential cannot be renewed", async () => {
    authStoreData.credential = {
      secretId: "stale-sid",
      secretKey: "stale-skey",
      accessTokenExpired: Date.now() - 60_000,
    };
    const { peekLoginState } = await import("./auth.js");
    expect(await peekLoginState()).toBeNull();
  });

  it("shares one forced renewal across concurrent cloud-side rejections", async () => {
    authStoreData.credential = {
      secretId: "old-sid",
      secretKey: "old-skey",
      authSource: "api_key",
      apiKey: "ak",
      envId: "env-1",
      accessTokenExpired: Date.now() + 60 * 60_000,
    };
    const toolbox = await import("@cloudbase/toolbox");
    vi.mocked(toolbox.exchangeApiKeyForCredential).mockResolvedValue({
      secretId: "renewed-sid",
      secretKey: "renewed-skey",
      accessTokenExpired: Date.now() + 60 * 60_000,
      envId: "env-1",
    } as any);

    const { forceRefreshCredential } = await import("./auth.js");
    const results = await Promise.all([
      forceRefreshCredential(),
      forceRefreshCredential(),
      forceRefreshCredential(),
    ]);

    expect(results.every((state) => state?.secretId === "renewed-sid")).toBe(true);
    expect(toolbox.exchangeApiKeyForCredential).toHaveBeenCalledTimes(1);
  });

  it("should return the flat credential for an ambiguous region", async () => {
    authStoreData.credential = {
      secretId: "flat-sid",
      secretKey: "flat-skey",
    };

    const { peekLoginState } = await import("./auth.js");
    const loginState = await peekLoginState({ region: "ap-singapore" });

    expect(loginState).toMatchObject({
      secretId: "flat-sid",
      secretKey: "flat-skey",
    });
  });

  it("should keep the flat credential when site is explicit", async () => {
    authStoreData.credential = {
      secretId: "flat-sid",
      secretKey: "flat-skey",
    };

    const { peekLoginState } = await import("./auth.js");
    await expect(
      peekLoginState({ region: "ap-singapore", site: "intl" }),
    ).resolves.toMatchObject({ secretId: "flat-sid" });
  });

  it("should collapse a slotted credential to the domestic slot by default", async () => {
    authStoreData.credential = {
      domestic: { secretId: "dom-sid", secretKey: "dom-skey" },
      intl: { secretId: "intl-sid", secretKey: "intl-skey" },
    };

    const { peekLoginState } = await import("./auth.js");
    const loginState = await peekLoginState();

    expect(loginState).toMatchObject({ secretId: "dom-sid", secretKey: "dom-skey" });
    expect(authStoreData.credential).toEqual({
      secretId: "dom-sid",
      secretKey: "dom-skey",
    });
  });

  it("should collapse a slotted credential to the site selected by TCB_SITE", async () => {
    process.env.TCB_SITE = "intl";
    try {
      authStoreData.credential = {
        domestic: { secretId: "dom-sid", secretKey: "dom-skey" },
        intl: { secretId: "intl-sid", secretKey: "intl-skey" },
      };

      const { peekLoginState } = await import("./auth.js");
      const loginState = await peekLoginState();

      expect(loginState).toMatchObject({ secretId: "intl-sid", secretKey: "intl-skey" });
      expect(authStoreData.credential).toEqual({
        secretId: "intl-sid",
        secretKey: "intl-skey",
      });
    } finally {
      delete process.env.TCB_SITE;
    }
  });

  it("should prefer the intl slot when config.json isIntl is true", async () => {
    writeFileSync(join(cliConfigDir, "config.json"), JSON.stringify({ isIntl: true, lang: "zh" }));
    process.env.TCB_SITE = "domestic";
    try {
      authStoreData.credential = {
        domestic: { secretId: "dom-sid", secretKey: "dom-skey" },
        intl: { secretId: "intl-sid", secretKey: "intl-skey" },
      };

      const { peekLoginState } = await import("./auth.js");
      const loginState = await peekLoginState();

      expect(loginState).toMatchObject({ secretId: "intl-sid" });
      expect(authStoreData.credential).toEqual({
        secretId: "intl-sid",
        secretKey: "intl-skey",
      });
    } finally {
      delete process.env.TCB_SITE;
    }
  });

  it("should keep the only usable slot when the preferred slot is empty", async () => {
    authStoreData.credential = {
      domestic: {},
      intl: { secretId: "intl-sid", secretKey: "intl-skey" },
    };

    const { peekLoginState } = await import("./auth.js");
    const loginState = await peekLoginState();

    expect(loginState).toMatchObject({ secretId: "intl-sid", secretKey: "intl-skey" });
    expect(authStoreData.credential).toEqual({
      secretId: "intl-sid",
      secretKey: "intl-skey",
    });
  });

  it("should leave the toolbox flat credential in place after login", async () => {
    mockAuthLoginByWebAuth.mockImplementation(async () => {
      authStoreData.credential = {
        tmpSecretId: "new-intl-sid",
        tmpSecretKey: "new-intl-skey",
        refreshToken: "rt",
      };
      return {
        secretId: "new-intl-sid",
        secretKey: "new-intl-skey",
        refreshToken: "rt",
      };
    });

    const { ensureLogin } = await import("./auth.js");
    await ensureLogin({ site: "intl" });

    expect(authStoreData.credential).toEqual({
      tmpSecretId: "new-intl-sid",
      tmpSecretKey: "new-intl-skey",
      refreshToken: "rt",
    });
    const { resolveCredential } = await import("@cloudbase/toolbox");
    expect(resolveCredential(authStoreData.credential)).toMatchObject({
      tmpSecretId: "new-intl-sid",
      tmpSecretKey: "new-intl-skey",
    });
  });

  it("resolveDeviceLoginSite should prefer explicit site over TCB_SITE and region", async () => {
    const { resolveDeviceLoginSite } = await import("./auth.js");

    process.env.TCB_SITE = "intl";
    try {
      // 显式 site 优先
      expect(
        resolveDeviceLoginSite({ site: "domestic", region: "ap-singapore" }),
      ).toBe("domestic");
      // 无显式 site 时回落 TCB_SITE
      expect(resolveDeviceLoginSite({ region: "ap-shanghai" })).toBe("intl");
    } finally {
      delete process.env.TCB_SITE;
    }
    // 均未提供时按 region 映射（ap-singapore 歧义默认 intl），缺省 domestic
    expect(resolveDeviceLoginSite({ region: "ap-singapore" })).toBe("intl");
    expect(resolveDeviceLoginSite({ region: "ap-shanghai" })).toBe("domestic");
    expect(resolveDeviceLoginSite()).toBe("domestic");
  });

  it("should log out the single credential instead of deleting one slot", async () => {
    rmSync(projectAuthDir, { recursive: true, force: true });
    authStoreData.credential = {
      secretId: "flat-sid",
      secretKey: "flat-skey",
      refreshToken: "rt",
    };

    const { logout } = await import("./auth.js");
    await logout({ site: "intl" });

    // 只退账号登录：不传 cwd，避免 toolbox 顺手把项目级凭据一起删掉
    expect(mockAuthLogout.mock.calls[0]).toHaveLength(0);
    expect(mockAuthStore.set).not.toHaveBeenCalled();
  });

  it("should keep domestic auth host for domestic site with ap-singapore region", async () => {
    mockAuthGetLoginState
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ secretId: "sid", secretKey: "skey" });

    const { ensureLogin } = await import("./auth.js");
    await ensureLogin({ authMode: "web", region: "ap-singapore", site: "domestic" });

    const getAuthUrl = mockAuthLoginByWebAuth.mock.calls.at(-1)![0].getAuthUrl;
    const url = getAuthUrl("https://tcb.cloud.tencent.com/oauth/authorize?client_id=x");
    expect(url).toContain("cloud.tencent.com");
    expect(url).not.toContain("tencentcloud.com");
    expect(url).toContain("allowNoEnv=true");
  });

  it("should rewrite auth host to intl for intl site", async () => {
    mockAuthGetLoginState
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ secretId: "sid", secretKey: "skey" });

    const { ensureLogin } = await import("./auth.js");
    await ensureLogin({ authMode: "web", region: "ap-singapore", site: "intl" });

    const getAuthUrl = mockAuthLoginByWebAuth.mock.calls.at(-1)![0].getAuthUrl;
    const url = getAuthUrl("https://tcb.cloud.tencent.com/oauth/authorize?client_id=x");
    expect(url).toContain("tencentcloud.com");
  });

  it("should use intl OAuth endpoint and rewrite device verification URL for intl site", async () => {
    mockAuthGetLoginState
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ secretId: "sid", secretKey: "skey" });

    const { ensureLogin } = await import("./auth.js");
    await ensureLogin({ authMode: "device", region: "ap-singapore", site: "intl" });

    const loginOptions = mockAuthLoginByWebAuth.mock.calls.at(-1)![0];
    expect(loginOptions.getOAuthEndpoint()).toBe(
      "https://tcb-api.tencentcloud.com/qcloud-tcb/v1/oauth",
    );
    const rewritten = loginOptions.getAuthUrl(
      "https://tcb.cloud.tencent.com/dev#/cli-auth?user_code=ABCD-1234&from=cli&flow=device",
    );
    expect(rewritten).toContain("tcb.tencentcloud.com/dev#/cli-auth");
    expect(rewritten).not.toContain("tcb.cloud.tencent.com");
    expect(rewritten).toContain("user_code=ABCD-1234");
  });

  it("should keep toolbox default OAuth endpoint for domestic device login", async () => {
    mockAuthGetLoginState
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ secretId: "sid", secretKey: "skey" });

    const { ensureLogin } = await import("./auth.js");
    await ensureLogin({ authMode: "device", site: "domestic" });

    const loginOptions = mockAuthLoginByWebAuth.mock.calls.at(-1)![0];
    expect(loginOptions.getOAuthEndpoint).toBeUndefined();
    // 国内站不改 host，但仍要带「没有环境也能完成授权」的开关
    expect(
      (loginOptions.getAuthUrl as (u: string) => string)(
        "https://tcb.cloud.tencent.com/dev#/cli-auth?user_code=ABCD-1234&from=cli&flow=device",
      ),
    ).toBe(
      "https://tcb.cloud.tencent.com/dev#/cli-auth?user_code=ABCD-1234&from=cli&flow=device&allowNoEnv=true",
    );
  });

  it("should let explicit oauthEndpoint override the intl default in device mode", async () => {
    mockAuthGetLoginState
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ secretId: "sid", secretKey: "skey" });

    const { ensureLogin } = await import("./auth.js");
    await ensureLogin({
      authMode: "device",
      region: "ap-singapore",
      site: "intl",
      oauthEndpoint: "https://custom.example.com/oauth",
    });

    const loginOptions = mockAuthLoginByWebAuth.mock.calls.at(-1)![0];
    expect(loginOptions.getOAuthEndpoint()).toBe("https://custom.example.com/oauth");
  });

  it("should use domestic login page URL fromCloudBaseLoginPage on domestic site", async () => {
    mockAuthGetLoginState
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ secretId: "sid", secretKey: "skey" });

    const { ensureLogin } = await import("./auth.js");
    await ensureLogin({
      authMode: "web",
      region: "ap-singapore",
      site: "domestic",
      fromCloudBaseLoginPage: true,
    });

    const getAuthUrl = mockAuthLoginByWebAuth.mock.calls.at(-1)![0].getAuthUrl;
    const url = getAuthUrl("https://tcb.cloud.tencent.com/oauth/authorize?client_id=x");
    expect(url).toContain("https://tcb.cloud.tencent.com/login?_redirect_uri=");
  });
});

describe("project-level credential priority", () => {
  beforeEach(() => {
    vi.resetModules();
    delete process.env.CLOUDBASE_API_KEY;
    delete process.env.CLOUDBASE_APIKEY;
    delete process.env.CLOUDBASE_ENV_ID;
    mockAuthGetLoginState.mockResolvedValue(null);
  });

  afterEach(() => {
    delete process.env.CLOUDBASE_API_KEY;
    delete process.env.CLOUDBASE_APIKEY;
    delete process.env.CLOUDBASE_ENV_ID;
  });

  function writeProjectCredential(credential: Record<string, unknown>) {
    mkdirSync(projectAuthDir, { recursive: true });
    writeFileSync(join(projectAuthDir, "auth.json"), JSON.stringify({ credential }));
  }

  it("should prefer the project credential over the global login state", async () => {
    writeProjectCredential({
      secretId: "proj-sid",
      secretKey: "proj-skey",
      token: "proj-token",
      envId: "env-project",
      authSource: "api_key",
      apiKey: "proj-key",
    });
    mockCheckAndGetCredential.mockResolvedValue({
      secretId: "proj-sid",
      secretKey: "proj-skey",
      token: "proj-token",
      envId: "env-project",
      authSource: "api_key",
      apiKey: "proj-key",
    });
    // 全局登录态指向另一个环境：项目级必须压过它
    authStoreData.credential = {
      secretId: "global-sid",
      secretKey: "global-skey",
      envId: "env-global",
    };

    const { peekLoginState, getCredentialSource } = await import("./auth.js");
    const loginState = await peekLoginState();

    expect(loginState?.envId).toBe("env-project");
    expect(getCredentialSource()).toBe("project");
    // 回填进进程 env，下游 credential_scope / auth_mode 才会跟着变成环境级
    expect(process.env.CLOUDBASE_API_KEY).toBe("proj-key");
    expect(process.env.CLOUDBASE_ENV_ID).toBe("env-project");
  });

  it("should keep reporting project after the env backfill is re-read", async () => {
    writeProjectCredential({
      secretId: "proj-sid",
      secretKey: "proj-skey",
      envId: "env-project",
      authSource: "api_key",
      apiKey: "proj-key",
    });
    mockCheckAndGetCredential.mockResolvedValue({
      secretId: "proj-sid",
      secretKey: "proj-skey",
      envId: "env-project",
      authSource: "api_key",
      apiKey: "proj-key",
    });
    mockAuthLoginByApiKey.mockResolvedValue({
      secretId: "proj-sid",
      secretKey: "proj-skey",
      envId: "env-project",
    });

    const { peekLoginState, getCredentialSource } = await import("./auth.js");
    await peekLoginState();
    // 第二次调用会走 env 分支（env 已被回填），来源不能说成 env
    await peekLoginState();

    expect(getCredentialSource()).toBe("project");
  });

  it("should fall back to the global credential when no project file exists", async () => {
    authStoreData.credential = {
      secretId: "global-sid",
      secretKey: "global-skey",
      envId: "env-global",
    };

    const { peekLoginState, getCredentialSource } = await import("./auth.js");
    const loginState = await peekLoginState();

    expect(loginState?.envId).toBe("env-global");
    expect(getCredentialSource()).toBe("global");
    expect(mockCheckAndGetCredential).not.toHaveBeenCalled();
  });

  it("should fall back to the global credential when the project credential is unusable", async () => {
    writeProjectCredential({
      secretId: "proj-sid",
      secretKey: "proj-skey",
      envId: "env-project",
      authSource: "api_key",
      apiKey: "proj-key",
    });
    // 换取失败：toolbox 返回 null
    mockCheckAndGetCredential.mockResolvedValue(null);
    authStoreData.credential = {
      secretId: "global-sid",
      secretKey: "global-skey",
      envId: "env-global",
    };

    const { peekLoginState, getCredentialSource } = await import("./auth.js");
    const loginState = await peekLoginState();

    expect(loginState?.envId).toBe("env-global");
    expect(getCredentialSource()).toBe("global");
    expect(process.env.CLOUDBASE_API_KEY).toBeUndefined();
  });

  it("should ignore a project file without authSource (web/device credential)", async () => {
    writeProjectCredential({
      secretId: "proj-sid",
      secretKey: "proj-skey",
      envId: "env-project",
      refreshToken: "rt",
    });
    authStoreData.credential = {
      secretId: "global-sid",
      secretKey: "global-skey",
      envId: "env-global",
    };

    const { peekLoginState, getCredentialSource } = await import("./auth.js");
    const loginState = await peekLoginState();

    expect(loginState?.envId).toBe("env-global");
    expect(getCredentialSource()).toBe("global");
    expect(mockCheckAndGetCredential).not.toHaveBeenCalled();
  });
});

/**
 * `logout` 能不能清掉环境变量里那份凭据：只有来自项目级文件的那份才清得掉。
 * 用户自己在 shell / 宿主配置里设的变量，进程删不掉，工具层只能提示他去源头改。
 */
describe("env credential removability for logout", () => {
  beforeEach(() => {
    vi.resetModules();
    delete process.env.CLOUDBASE_API_KEY;
    delete process.env.CLOUDBASE_APIKEY;
    delete process.env.CLOUDBASE_ENV_ID;
    mockAuthGetLoginState.mockResolvedValue(null);
    mockCheckAndGetCredential.mockResolvedValue(null);
  });

  afterEach(() => {
    rmSync(projectAuthDir, { recursive: true, force: true });
    delete process.env.CLOUDBASE_API_KEY;
    delete process.env.CLOUDBASE_APIKEY;
    delete process.env.CLOUDBASE_ENV_ID;
  });

  function writeProjectCredential(credential: Record<string, unknown>) {
    mkdirSync(projectAuthDir, { recursive: true });
    writeFileSync(join(projectAuthDir, "auth.json"), JSON.stringify({ credential }));
  }

  it("should be removable when the env credential equals the project-level file", async () => {
    writeProjectCredential({
      secretId: "proj-sid",
      secretKey: "proj-skey",
      envId: "env-project",
      authSource: "api_key",
      apiKey: "proj-key",
    });
    process.env.CLOUDBASE_API_KEY = "proj-key";
    process.env.CLOUDBASE_ENV_ID = "env-project";

    const { isEnvCredentialRemovableByLogout } = await import("./auth.js");

    expect(isEnvCredentialRemovableByLogout()).toBe(true);
  });

  it("should not be removable for a credential set outside the process", async () => {
    process.env.CLOUDBASE_API_KEY = "shell-key";
    process.env.CLOUDBASE_ENV_ID = "env-shell";

    const { isEnvCredentialRemovableByLogout } = await import("./auth.js");

    expect(isEnvCredentialRemovableByLogout()).toBe(false);
  });

  it("should not be removable when the project file holds a different key", async () => {
    writeProjectCredential({
      secretId: "proj-sid",
      envId: "env-project",
      authSource: "api_key",
      apiKey: "other-key",
    });
    process.env.CLOUDBASE_API_KEY = "shell-key";
    process.env.CLOUDBASE_ENV_ID = "env-project";

    const { isEnvCredentialRemovableByLogout } = await import("./auth.js");

    expect(isEnvCredentialRemovableByLogout()).toBe(false);
  });

  it("should stay removable after adoption even if the project file went away", async () => {
    writeProjectCredential({
      secretId: "proj-sid",
      secretKey: "proj-skey",
      envId: "env-project",
      authSource: "api_key",
      apiKey: "proj-key",
    });
    mockCheckAndGetCredential.mockResolvedValue({
      secretId: "proj-sid",
      secretKey: "proj-skey",
      envId: "env-project",
      authSource: "api_key",
      apiKey: "proj-key",
    });

    const { peekLoginState, isEnvCredentialRemovableByLogout } = await import("./auth.js");
    await peekLoginState();
    expect(process.env.CLOUDBASE_API_KEY).toBe("proj-key");

    rmSync(join(projectAuthDir, "auth.json"), { force: true });

    expect(isEnvCredentialRemovableByLogout()).toBe(true);
  });

  it("logout should remove only the project credential and keep the account login", async () => {
    writeProjectCredential({
      secretId: "proj-sid",
      secretKey: "proj-skey",
      envId: "env-project",
      authSource: "api_key",
      apiKey: "proj-key",
    });
    mockCheckAndGetCredential.mockResolvedValue({
      secretId: "proj-sid",
      secretKey: "proj-skey",
      envId: "env-project",
      authSource: "api_key",
      apiKey: "proj-key",
    });
    authStoreData.credential = {
      secretId: "global-sid",
      secretKey: "global-skey",
      envId: "env-global",
    };

    const { logout, peekLoginState, getCredentialSource } = await import("./auth.js");
    // 先读一次：项目级凭据被采纳，env 里有了回填值
    await peekLoginState();
    expect(process.env.CLOUDBASE_API_KEY).toBe("proj-key");

    const result = await logout();

    expect(result.removed).toEqual(["project"]);
    expect(existsSync(join(projectAuthDir, "auth.json"))).toBe(false);
    // 关键：不能连带注销账号登录
    expect(mockAuthLogout).not.toHaveBeenCalled();
    expect(process.env.CLOUDBASE_API_KEY).toBeUndefined();
    // 删掉项目那份之后，账号登录直接接上
    const afterLogout = await peekLoginState();
    expect(afterLogout?.envId).toBe("env-global");
    expect(getCredentialSource()).toBe("global");
  });

  it("logout should sign out the account when no project credential is in effect", async () => {
    rmSync(projectAuthDir, { recursive: true, force: true });
    authStoreData.credential = {
      secretId: "global-sid",
      secretKey: "global-skey",
      envId: "env-global",
    };

    const { logout } = await import("./auth.js");
    const result = await logout();

    expect(result.removed).toEqual(["global"]);
    // 不传 cwd：否则 toolbox 会顺带删掉项目级凭据
    expect(mockAuthLogout.mock.calls[0]).toHaveLength(0);
  });

  it("should clear the adopted env and fall back to the account login when the project key stops working", async () => {
    writeProjectCredential({
      secretId: "proj-sid",
      secretKey: "proj-skey",
      envId: "env-project",
      authSource: "api_key",
      apiKey: "proj-key",
    });
    mockCheckAndGetCredential.mockResolvedValue({
      secretId: "proj-sid",
      secretKey: "proj-skey",
      envId: "env-project",
      authSource: "api_key",
      apiKey: "proj-key",
    });

    const { peekLoginState, getCredentialSource } = await import("./auth.js");
    await peekLoginState();
    expect(process.env.CLOUDBASE_API_KEY).toBe("proj-key");

    // 密钥被撤销：换取失败；此时账号登录仍然有效
    mockCheckAndGetCredential.mockResolvedValue(null);
    mockAuthLoginByApiKey.mockRejectedValueOnce(new Error("invalid api key"));
    authStoreData.credential = {
      secretId: "global-sid",
      secretKey: "global-skey",
      envId: "env-global",
    };

    const loginState = await peekLoginState();

    expect(loginState?.envId).toBe("env-global");
    expect(getCredentialSource()).toBe("global");
    // 失效的 key 不能继续占着 env，否则 start_auth / logout 都会被堵在这条分支上
    expect(process.env.CLOUDBASE_API_KEY).toBeUndefined();
    expect(process.env.CLOUDBASE_ENV_ID).toBeUndefined();
  });
});

/**
 * 全局凭据文件 `~/.config/.cloudbase/auth.json` 与 CloudBase CLI 共用一份，
 * 用户可能在终端里 `tcb login`（宿主连接器的登录按钮跑的也是同一条命令），
 * 也就是**另一个进程**会重写这个文件。LocalStore 的进程内缓存必须能被感知到，
 * 否则既读不到外部写入的凭据，写回时还会用陈旧快照把它覆盖掉。
 */
describe("global credential cache freshness", () => {
  const globalAuthFile = join(cliConfigDir, "auth.json");
  /** 每次写入都推进 mtime，用例之间不依赖执行顺序。 */
  let mtimeClock = 1_700_000_000_000;

  /**
   * 写入全局凭据文件，并把 `authStoreData` 同步成「文件当前内容」——
   * mock 的 `authStore.get()` 在缓存被清掉后会回落到 `authStoreData`，
   * 等价于真实 LocalStore 重新读盘拿到的值。
   */
  function writeGlobalCredential(credential: Record<string, unknown>) {
    mkdirSync(cliConfigDir, { recursive: true });
    writeFileSync(globalAuthFile, JSON.stringify({ credential }));
    mtimeClock += 60_000;
    const seconds = mtimeClock / 1000;
    utimesSync(globalAuthFile, seconds, seconds);
    authStoreData.credential = credential;
  }

  beforeEach(() => {
    vi.resetModules();
    rmSync(globalAuthFile, { force: true });
    mockAuthStore.db = undefined;
    delete process.env.CLOUDBASE_API_KEY;
    delete process.env.CLOUDBASE_APIKEY;
    delete process.env.CLOUDBASE_ENV_ID;
    delete process.env.TENCENTCLOUD_SECRETID;
    delete process.env.TENCENTCLOUD_SECRETKEY;
    delete process.env.TENCENTCLOUD_SESSIONTOKEN;
    mockAuthGetLoginState.mockResolvedValue(null);
    mockCheckAndGetCredential.mockResolvedValue(null);
  });

  afterEach(() => {
    rmSync(globalAuthFile, { force: true });
    mockAuthStore.db = undefined;
  });

  it("should pick up a global credential rewritten by another process", async () => {
    const { peekLoginState } = await import("./auth.js");

    // 本进程早先读到并缓存了一份凭据
    writeGlobalCredential({ secretId: "cached-sid", secretKey: "cached-skey" });
    await peekLoginState();
    mockAuthStore.db = { credential: authStoreData.credential };

    // 另一个进程重写了同一个文件
    writeGlobalCredential({ secretId: "external-sid", secretKey: "external-skey" });

    const loginState = await peekLoginState();

    expect(mockAuthStore.db).toBeUndefined();
    expect(loginState?.secretId).toBe("external-sid");
  });

  it("should keep the cached credential when the file was not rewritten", async () => {
    const { peekLoginState } = await import("./auth.js");

    writeGlobalCredential({ secretId: "disk-sid", secretKey: "disk-skey" });
    await peekLoginState();

    mockAuthStore.db = { credential: { secretId: "cached-sid", secretKey: "cached-skey" } };

    const loginState = await peekLoginState();

    expect(mockAuthStore.db).toEqual({
      credential: { secretId: "cached-sid", secretKey: "cached-skey" },
    });
    expect(loginState?.secretId).toBe("cached-sid");
  });

  it("should drop the cache before logging out so a stale snapshot cannot overwrite the file", async () => {
    const { logout, peekLoginState } = await import("./auth.js");

    writeGlobalCredential({ secretId: "cached-sid", secretKey: "cached-skey" });
    await peekLoginState();
    mockAuthStore.db = { credential: authStoreData.credential };

    // 外部进程在我们登出之前又写了一次
    writeGlobalCredential({ secretId: "external-sid", secretKey: "external-skey" });

    // 记录 toolbox 真正执行登出那一刻的缓存状态：失效必须发生在这之前，
    // 否则登出仍会把本进程启动时的陈旧快照写回盘、覆盖外部凭据。
    let dbAtLogout: unknown = "logout-not-called";
    mockAuthLogout.mockImplementationOnce(async () => {
      dbAtLogout = mockAuthStore.db;
    });

    await logout();

    expect(dbAtLogout).toBeUndefined();
    expect(mockAuthStore.db).toBeUndefined();
  });
});

describe("credential binding derivation", () => {
  it("只有 api_key 来源才算环境级；device 登录态带 envId 仍是账号级", async () => {
    const { deriveCredentialBinding } = await import("./auth.js");

    expect(
      deriveCredentialBinding({ authSource: "api_key", envId: "env-637" }),
    ).toEqual({ scope: "env", envId: "env-637", authSource: "api_key" });

    // 现场回执里 credential_scope=account、auth_mode=device，但登录态同样带
    // envId（上次绑定的环境）。这个字段不是权限边界，拦它会误伤多环境切换。
    expect(
      deriveCredentialBinding({ refreshToken: "rt", envId: "env-637" }),
    ).toEqual({ scope: "account" });
    expect(
      deriveCredentialBinding({ authSource: "web", envId: "env-637" }),
    ).toEqual({ scope: "account" });
  });

  it("兼容 legacy slotted 凭据；字段不明时保守回落 account", async () => {
    const { deriveCredentialBinding } = await import("./auth.js");

    expect(
      deriveCredentialBinding({
        domestic: { authSource: "api_key", envId: "env-domestic" },
      }),
    ).toEqual({
      scope: "env",
      envId: "env-domestic",
      authSource: "api_key",
    });
    expect(deriveCredentialBinding(null)).toEqual({ scope: "account" });
    expect(deriveCredentialBinding({ authSource: "api_key" })).toEqual({
      scope: "account",
    });
    expect(deriveCredentialBinding({})).toEqual({ scope: "account" });
  });
});

describe("credential binding through the real resolution chain", () => {
  it("全局槽 api_key 凭据解析后仍是环境级，envId 取自最终生效凭据", async () => {
    authStoreData.credential = {
      secretId: "sid",
      secretKey: "skey",
      authSource: "api_key",
      apiKey: "k",
      envId: "env-a",
    };
    const { peekLoginState, getCredentialBinding } = await import("./auth.js");

    await peekLoginState();

    expect(getCredentialBinding()).toEqual({
      scope: "env",
      envId: "env-a",
      authSource: "api_key",
    });
  });

  it("device 登录态即使带 envId 也是账号级，不误拦多环境切换", async () => {
    authStoreData.credential = {
      secretId: "sid",
      secretKey: "skey",
      refreshToken: "rt",
      envId: "env-a",
    };
    const { peekLoginState, getCredentialBinding } = await import("./auth.js");

    await peekLoginState();

    expect(getCredentialBinding()).toEqual({ scope: "account" });
  });

  it("凭据文件没写 authSource 但有 apiKey 时仍能兜底判成环境级", async () => {
    authStoreData.credential = {
      secretId: "sid",
      secretKey: "skey",
      apiKey: "k",
      envId: "env-a",
    };
    const { peekLoginState, getCredentialBinding } = await import("./auth.js");

    await peekLoginState();

    expect(getCredentialBinding()).toEqual({
      scope: "env",
      envId: "env-a",
      authSource: "api_key",
    });
  });

  it("双 slot 凭据迁移后，binding 跟最终选中的 intl slot 一致", async () => {
    vi.stubEnv("TCB_SITE", "intl");
    try {
      authStoreData.credential = {
        domestic: {
          secretId: "d-sid",
          secretKey: "d-skey",
          refreshToken: "rt",
          envId: "env-domestic",
        },
        intl: {
          secretId: "i-sid",
          secretKey: "i-skey",
          authSource: "api_key",
          apiKey: "k",
          envId: "env-intl",
        },
      };
      const { peekLoginState, getCredentialBinding } = await import("./auth.js");

      await peekLoginState();

      expect(getCredentialBinding()).toEqual({
        scope: "env",
        envId: "env-intl",
        authSource: "api_key",
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("web auth progress state", () => {
  let api: typeof import("./auth.js");

  beforeEach(async () => {
    api = await import("./auth.js");
    api.resetAuthProgressState();
  });

  afterEach(() => {
    api.resetAuthProgressState();
  });

  it("an active web PENDING stays PENDING and carries its deadline", () => {
    const expiresAt = Date.now() + 600_000;
    api.setPendingAuthProgressState(undefined, "web", expiresAt);

    expect(api.getAuthProgressStateSync()).toMatchObject({
      status: "PENDING",
      authMode: "web",
      expiresAt,
    });
    expect(api.getAuthProgressStateSync().authChallenge).toBeUndefined();
  });

  it("an expired web PENDING becomes EXPIRED instead of hanging forever", async () => {
    api.setPendingAuthProgressState(undefined, "web", Date.now() - 1_000);

    const state = await api.getAuthProgressState();

    expect(state.status).toBe("EXPIRED");
    expect(state.lastError).toContain("网页授权");
    expect(state.expiresAt).toBeUndefined();
  });

  it("a callback timeout error is classified as EXPIRED", () => {
    api.rejectAuthProgressState(
      new Error("等待浏览器授权回调超时(600s)!"),
    );

    expect(api.getAuthProgressStateSync().status).toBe("EXPIRED");
  });

  it("resolving the web flow clears its deadline", () => {
    api.setPendingAuthProgressState(undefined, "web", Date.now() + 600_000);
    api.resolveAuthProgressState();

    expect(api.getAuthProgressStateSync()).toMatchObject({
      status: "READY",
      expiresAt: undefined,
    });
  });

  it("buildWebLoginOptions passes the awaiting hook through to toolbox 0.9.3", () => {
    let signalled = 0;
    const options = api.buildWebLoginOptions(
      {},
      {
        callbackTimeoutMs: 1234,
        onAwaitingCallback: () => {
          signalled += 1;
        },
      },
    );

    expect(options.flow).toBe("web");
    expect(options.silent).toBe(true);
    expect(options.callbackTimeout).toBe(1234);
    expect(typeof options.onAwaitingCallback).toBe("function");
    // getAuthUrl 只改写授权链接，不再承担提前返回的信号
    expect(
      (options.getAuthUrl as (url: string) => string)(
        "https://tcb.cloud.tencent.com/login?cliAuth=1",
      ),
    ).toContain("allowNoEnv=true");
    expect(signalled).toBe(0);
    (options.onAwaitingCallback as () => void)();
    expect(signalled).toBe(1);
  });

  it("a written credential resolves a web PENDING through the real status lookup", async () => {
    delete process.env.CLOUDBASE_API_KEY;
    delete process.env.CLOUDBASE_APIKEY;
    delete process.env.CLOUDBASE_ENV_ID;
    api.setPendingAuthProgressState(undefined, "web", Date.now() + 600_000);
    authStoreData.credential = {
      secretId: "sid",
      secretKey: "skey",
      authSource: "device",
    };

    const state = await api.getAuthProgressState();

    expect(state.status).toBe("READY");
    expect(state.expiresAt).toBeUndefined();
  });
});
