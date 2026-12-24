import { beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "../i18n/index.js";
import type { ExtendedMcpServer } from "../server.js";
import {
  buildAuthModulePendingEnvelope,
  isAuthModulePendingError,
  registerAppAuthTools,
} from "./app-auth.js";

const {
  mockGetCloudBaseManager,
  mockGetEnvId,
  mockLogCloudBaseResult,
  mockTcbCall,
  mockCreateCustomLoginKey,
  mockGetLoginConfig,
  mockModifyLoginConfig,
  mockGetProviders,
  mockDescribeClient,
  mockModifyClient,
  mockAddProvider,
  mockModifyProvider,
  mockDeleteProvider,
  mockCreateApiKey,
  mockDeleteApiKey,
  mockDescribeApiKeyList,
  mockGetAuthVersion,
  mockGetAuthKind,
  mockListAuthUsers,
  mockGetAuthUser,
  mockCreateAuthUser,
  mockUpdateAuthUser,
  mockDeleteAuthUser,
  mockDescribeAuthConfig,
  mockModifyAuthEmailTemplate,
} = vi.hoisted(() => ({
  mockGetCloudBaseManager: vi.fn(),
  mockGetEnvId: vi.fn(),
  mockLogCloudBaseResult: vi.fn(),
  mockTcbCall: vi.fn(),
  mockCreateCustomLoginKey: vi.fn(),
  mockGetLoginConfig: vi.fn(),
  mockModifyLoginConfig: vi.fn(),
  mockGetProviders: vi.fn(),
  mockDescribeClient: vi.fn(),
  mockModifyClient: vi.fn(),
  mockAddProvider: vi.fn(),
  mockModifyProvider: vi.fn(),
  mockDeleteProvider: vi.fn(),
  mockCreateApiKey: vi.fn(),
  mockDeleteApiKey: vi.fn(),
  mockDescribeApiKeyList: vi.fn(),
  mockGetAuthVersion: vi.fn(),
  mockGetAuthKind: vi.fn(),
  mockListAuthUsers: vi.fn(),
  mockGetAuthUser: vi.fn(),
  mockCreateAuthUser: vi.fn(),
  mockUpdateAuthUser: vi.fn(),
  mockDeleteAuthUser: vi.fn(),
  mockDescribeAuthConfig: vi.fn(),
  mockModifyAuthEmailTemplate: vi.fn(),
}));

vi.mock("../cloudbase-manager.js", () => ({
  getCloudBaseManager: mockGetCloudBaseManager,
  getEnvId: mockGetEnvId,
  logCloudBaseResult: mockLogCloudBaseResult,
}));

function createMockServer() {
  const tools: Record<string, { meta: any; handler: (args: any) => Promise<any> }> = {};

  const server: ExtendedMcpServer = {
    cloudBaseOptions: { envId: "env-test", region: "ap-guangzhou" },
    logger: vi.fn(),
    registerTool: vi.fn((name, meta, handler) => {
      tools[name] = { meta, handler };
    }),
  } as unknown as ExtendedMcpServer;

  registerAppAuthTools(server);

  return { tools };
}

describe("app auth tools", () => {
  let tools: ReturnType<typeof createMockServer>["tools"];

  const expectedSdkHints = {
    phoneOtp: "auth.signInWithOtp({ phone })",
    emailOtp: "auth.signInWithOtp({ email })",
    password: "auth.signInWithPassword({ username|email|phone, password })",
    signup: "auth.signUp({ phone|email, ... })",
    verifyOtp:
      "const { data, error } = await auth.signInWithOtp({ email })\nconst { data: loginData, error: loginError } = await data.verifyOtp({ token })",
    anonymous: "auth.signInAnonymously()",
    caution: t("appAuth.sdkHintCaution"),
  };

  beforeEach(() => {
    vi.resetAllMocks();
    mockGetEnvId.mockResolvedValue("env-test");
    mockGetLoginConfig.mockResolvedValue({
      AnonymousLogin: true,
      UserNameLogin: true,
      PhoneNumberLogin: false,
      EmailLogin: true,
      SmsVerificationConfig: { Type: "default" },
      MfaConfig: null,
      PwdUpdateStrategy: null,
    });
    mockModifyLoginConfig.mockResolvedValue(true);
    mockGetProviders.mockResolvedValue({
      RequestId: "req-providers",
      Providers: [],
    });
    mockDescribeClient.mockResolvedValue({
      RequestId: "req-client",
      Id: "env-test",
      AccessTokenExpiresIn: 7200,
    });
    mockModifyClient.mockResolvedValue({
      RequestId: "req-update-client",
      Id: "env-test",
      AccessTokenExpiresIn: 3600,
    });
    mockAddProvider.mockResolvedValue({ RequestId: "req-add-provider" });
    mockModifyProvider.mockResolvedValue({ RequestId: "req-provider-update" });
    mockDeleteProvider.mockResolvedValue({ RequestId: "req-delete-provider" });
    mockCreateApiKey.mockResolvedValue({
      Name: "publish_key",
      KeyId: "publish-key-id",
      ApiKey: "publish-key-token",
      ExpireAt: "2099-03-16T15:48:48+08:00",
      CreateAt: "2026-03-16T15:48:48+08:00",
    });
    mockDeleteApiKey.mockResolvedValue({ RequestId: "req-delete-api-key" });
    mockDescribeApiKeyList.mockResolvedValue({
      RequestId: "req-api-key-list",
      ApiKeyList: [
        {
          Name: "publish_key",
          KeyId: "publish-key-id",
          ApiKey: "publish-key-token",
          ExpireAt: "2099-03-16T15:48:48+08:00",
          CreateAt: "2026-03-16T15:48:48+08:00",
        },
      ],
      Total: 1,
    });
    mockTcbCall.mockResolvedValue({
      RequestId: "req-static",
      Data: [
        {
          EnvId: "env-test",
          CdnDomain: "env-test.cdn.tcloudbaseapp.com",
          Status: "online",
        },
      ],
    });
    mockCreateCustomLoginKey.mockResolvedValue({
      PrivateKey: "private-key",
      KeyID: "custom-login-key-id",
      RequestId: "req-auth-keys",
    });
    mockGetAuthVersion.mockResolvedValue("auth_v4");
    mockGetAuthKind.mockReturnValue("supabase-auth");
    mockListAuthUsers.mockResolvedValue({
      users: [
        {
          id: "user-1",
          email: "user@example.com",
          nickname: "Alice",
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
      total: 1,
    });
    mockGetAuthUser.mockResolvedValue({
      id: "user-1",
      email: "user@example.com",
      nickname: "Alice",
    });
    mockCreateAuthUser.mockResolvedValue({
      id: "user-created",
      email: "new@example.com",
      nickname: "Alice",
    });
    mockUpdateAuthUser.mockResolvedValue({
      id: "user-1",
      email: "user@example.com",
      bannedUntil: "2026-01-02T00:00:00Z",
    });
    mockDeleteAuthUser.mockResolvedValue({
      ids: ["user-1"],
      soft: false,
      successCount: 1,
      failedCount: 0,
    });
    mockDescribeAuthConfig.mockResolvedValue({
      Config: {
        MailerSubjectsConfirmation: "Confirm your email",
        MailerTemplatesConfirmationContent: "<p>Confirm</p>",
        MailerUrlPathsConfirmation: "/confirm",
        MailerSubjectsRecovery: "Reset password",
        MailerTemplatesRecoveryContent: "<p>Reset</p>",
        MailerUrlPathsRecovery: "/reset",
      },
    });
    mockModifyAuthEmailTemplate.mockResolvedValue({ RequestId: "req-reset-template" });
    mockGetCloudBaseManager.mockResolvedValue({
      commonService: vi.fn(() => ({
        call: mockTcbCall,
      })),
      env: {
        getLoginConfig: mockGetLoginConfig,
        modifyLoginConfig: mockModifyLoginConfig,
        getProviders: mockGetProviders,
        describeClient: mockDescribeClient,
        modifyClient: mockModifyClient,
        addProvider: mockAddProvider,
        modifyProvider: mockModifyProvider,
        deleteProvider: mockDeleteProvider,
        createApiKey: mockCreateApiKey,
        deleteApiKey: mockDeleteApiKey,
        describeApiKeyList: mockDescribeApiKeyList,
        createCustomLoginKey: mockCreateCustomLoginKey,
        getAuthVersion: mockGetAuthVersion,
        getAuthKind: mockGetAuthKind,
        authUsers: {
          list: mockListAuthUsers,
          get: mockGetAuthUser,
          create: mockCreateAuthUser,
          update: mockUpdateAuthUser,
          delete: mockDeleteAuthUser,
        },
        describeAuthConfig: mockDescribeAuthConfig,
        modifyAuthEmailTemplate: mockModifyAuthEmailTemplate,
      },
    });
    ({ tools } = createMockServer());
  });

  it("appAuth should expose the compact action surface", () => {
    const queryActions = tools.queryAppAuth.meta.inputSchema.action.options;
    const manageActions = tools.manageAppAuth.meta.inputSchema.action.options;

    expect(queryActions).toEqual([
      "getLoginConfig",
      "listProviders",
      "getProvider",
      "getClientConfig",
      "getPublishableKey",
      "getStaticDomain",
      "listApiKeys",
      "listEmailTemplates",
      "getEmailTemplate",
    ]);
    expect(manageActions).toEqual([
      "patchLoginStrategy",
      "addProvider",
      "updateProvider",
      "deleteProvider",
      "updateClientConfig",
      "ensurePublishableKey",
      "createApiKey",
      "deleteApiKey",
      "createCustomLoginKey",
      "resetEmailTemplate",
    ]);
    expect(tools.manageAuthUsers.meta.inputSchema.action.options).toEqual([
      "list",
      "get",
      "create",
      "update",
      "delete",
    ]);
    expect(tools.manageAppAuth.meta.inputSchema.loginConfig).toBeUndefined();
  });

  it("manageAppAuth schema should expose providerType as supported enum values", () => {
    const providerTypeSchema = tools.manageAppAuth.meta.inputSchema.providerType;

    expect(providerTypeSchema.safeParse("OAUTH").success).toBe(true);
    expect(providerTypeSchema.safeParse("OIDC").success).toBe(true);
    expect(providerTypeSchema.safeParse("EMAIL").success).toBe(true);
    expect(providerTypeSchema.safeParse("WX_OPEN").success).toBe(true);
    expect(providerTypeSchema.safeParse("oauth").success).toBe(false);
    expect(providerTypeSchema._def.innerType.options).toEqual([
      "OAUTH",
      "OIDC",
      "SAML",
      "WX_MICRO_APP",
      "WX_QRCODE_MICRO_APP",
      "WX_CLOUDBASE_MICRO_APP",
      "WX_MP",
      "WX_OPEN",
      "WX_WORK_INTERNAL",
      "WX_WORK_AGENT",
      "WX_WORK_THIRD_PARTY",
      "WX_WORK_THIRD_PARTY_ASSOCIATION",
      "CUSTOM",
      "EMAIL",
    ]);
  });

  it("queryAppAuth(action=getLoginConfig) should use manager sdk helper", async () => {
    const result = await tools.queryAppAuth.handler({ action: "getLoginConfig" });
    const payload = JSON.parse(result.content[0].text);

    expect(mockGetLoginConfig).toHaveBeenCalled();
    expect(payload).toMatchObject({
      success: true,
      envId: "env-test",
      sdkStyle: "supabase-like",
      sdkHints: expectedSdkHints,
      loginMethods: {
        usernamePassword: true,
        email: true,
        anonymous: true,
        phone: false,
      },
      webSdkHint: {
        blocked: false,
        register:
          t("appAuth.webSdkRegisterHint"),
        login: "auth.signInWithPassword({ username, password })",
        accountInputType: "text",
        avoidEmailHelpers: true,
      },
    });
  });

  it("manageAppAuth(action=patchLoginStrategy) should use manager sdk helper", async () => {
    mockGetLoginConfig
      .mockResolvedValueOnce({
        AnonymousLogin: true,
        UserNameLogin: true,
        PhoneNumberLogin: false,
        EmailLogin: true,
        SmsVerificationConfig: { Type: "default" },
      })
      .mockResolvedValueOnce({
        AnonymousLogin: false,
        UserNameLogin: true,
        PhoneNumberLogin: false,
        EmailLogin: true,
        SmsVerificationConfig: { Type: "default" },
      });

    const result = await tools.manageAppAuth.handler({
      action: "patchLoginStrategy",
      patch: {
        usernamePassword: true,
        anonymous: false,
      },
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockGetLoginConfig).toHaveBeenCalledTimes(2);
    expect(mockModifyLoginConfig).toHaveBeenCalledWith({
      PhoneNumberLogin: false,
      EmailLogin: true,
      AnonymousLogin: false,
      UserNameLogin: true,
      SmsVerificationConfig: { Type: "default" },
    });
    expect(payload).toMatchObject({
      success: true,
      envId: "env-test",
      sdkStyle: "supabase-like",
      sdkHints: expectedSdkHints,
      loginMethods: {
        usernamePassword: true,
        email: true,
        anonymous: false,
        phone: false,
      },
      webSdkHint: {
        blocked: false,
        register:
          t("appAuth.webSdkRegisterHint"),
        login: "auth.signInWithPassword({ username, password })",
        accountInputType: "text",
        avoidEmailHelpers: true,
      },
    });
  });

  it("queryAppAuth(action=getLoginConfig) should return next_step when username login is disabled", async () => {
    mockGetLoginConfig.mockResolvedValueOnce({
      AnonymousLogin: true,
      UserNameLogin: false,
      PhoneNumberLogin: false,
      EmailLogin: true,
    });

    const result = await tools.queryAppAuth.handler({ action: "getLoginConfig" });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toMatchObject({
      success: true,
      envId: "env-test",
      loginMethods: {
        usernamePassword: false,
        email: true,
        anonymous: true,
        phone: false,
      },
      next_step: {
        tool: "manageAppAuth",
        action: "patchLoginStrategy",
        patch: {
          usernamePassword: true,
        },
      },
      sdkStyle: "supabase-like",
      sdkHints: expectedSdkHints,
      webSdkHint: {
        blocked: true,
        reason: t("appAuth.webSdkBlockedReason"),
        nextStep:
          'manageAppAuth({ action: "patchLoginStrategy", patch: { usernamePassword: true } })',
        accountInputType: "text",
        avoidEmailHelpers: true,
      },
    });
  });

  it("queryAppAuth(action=getLoginConfig) should return smsHint when phone login is on", async () => {
    mockGetLoginConfig.mockResolvedValueOnce({
      AnonymousLogin: false,
      UserNameLogin: true,
      PhoneNumberLogin: true,
      EmailLogin: false,
    });

    const result = await tools.queryAppAuth.handler({ action: "getLoginConfig" });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toMatchObject({
      success: true,
      loginMethods: {
        phone: true,
      },
      smsHint: {
        defaultChannelReady: false,
        requiresCustomSmsProvider: true,
      },
    });
    expect(payload.smsHint.message).toContain("接入短信服务商");
    expect(payload.smsHint.message).toContain("邮箱验证码");
    expect(payload.smsHint.message).toContain(
      "docs.cloudbase.net/authentication-v2/auth/custom-sms-provider"
    );
  });

  it("queryAppAuth(action=getLoginConfig) should omit smsHint when phone login is off", async () => {
    mockGetLoginConfig.mockResolvedValueOnce({
      AnonymousLogin: false,
      UserNameLogin: true,
      PhoneNumberLogin: false,
      EmailLogin: false,
    });

    const result = await tools.queryAppAuth.handler({ action: "getLoginConfig" });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(true);
    expect(payload.smsHint).toBeUndefined();
  });

  it("queryAppAuth should return a short error when no active environment is selected", async () => {
    mockGetEnvId.mockRejectedValueOnce({
      name: "ToolPayloadError",
      payload: { code: "ENV_REQUIRED", message: "请选择环境" },
    });

    const result = await tools.queryAppAuth.handler({ action: "getLoginConfig" });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toEqual({
      success: false,
      error: t("appAuth.noActiveEnv"),
      code: "ENV_REQUIRED",
    });
  });

  it("queryAppAuth should keep auth-required errors distinct from env-required errors", async () => {
    mockGetEnvId.mockRejectedValueOnce({
      name: "ToolPayloadError",
      payload: { code: "AUTH_REQUIRED", message: "请先登录" },
    });

    const result = await tools.queryAppAuth.handler({ action: "getLoginConfig" });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toEqual({
      success: false,
      error: t("appAuth.authRequired"),
      code: "AUTH_REQUIRED",
    });
  });

  it("queryAppAuth(action=listProviders) should call getProviders", async () => {
    mockGetProviders.mockResolvedValue({
      RequestId: "req-providers",
      Providers: [
        {
          Id: "email",
          PlatformLoginConfig: { On: "TRUE" },
        },
      ],
    });

    const result = await tools.queryAppAuth.handler({ action: "listProviders" });
    const payload = JSON.parse(result.content[0].text);

    expect(mockGetProviders).toHaveBeenCalled();
    expect(payload).toMatchObject({
      success: true,
      envId: "env-test",
      providers: expect.arrayContaining([
        expect.objectContaining({ Id: "email" }),
      ]),
    });
  });

  it("queryAppAuth(action=getProvider) should call getProviders and find provider", async () => {
    mockGetProviders.mockResolvedValue({
      RequestId: "req-providers",
      Providers: [
        {
          Id: "email",
          PlatformLoginConfig: { On: "TRUE" },
        },
      ],
    });

    const result = await tools.queryAppAuth.handler({
      action: "getProvider",
      providerId: "email",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockGetProviders).toHaveBeenCalled();
    expect(payload).toMatchObject({
      success: true,
      envId: "env-test",
      providerId: "email",
      provider: expect.objectContaining({ Id: "email" }),
    });
  });

  it("manageAppAuth(action=addProvider) should call addProvider", async () => {
    mockAddProvider.mockResolvedValueOnce({ RequestId: "req-add-provider", Id: "github" });

    const result = await tools.manageAppAuth.handler({
      action: "addProvider",
      providerId: "github",
      providerType: "OAUTH",
      displayName: "GitHub Login",
      config: { ClientId: "cid", ClientSecret: "secret" },
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockAddProvider).toHaveBeenCalledWith({
      Id: "github",
      Name: { Message: "GitHub Login" },
      ProviderType: "OAUTH",
      Config: { ClientId: "cid", ClientSecret: "secret" },
    });
    expect(payload).toMatchObject({
      success: true,
      envId: "env-test",
      providerId: "github",
      providerType: "OAUTH",
    });
  });

  it("manageAppAuth(action=updateProvider) should call modifyProvider", async () => {
    const result = await tools.manageAppAuth.handler({
      action: "updateProvider",
      providerId: "email",
      config: {
        On: "TRUE",
      },
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockModifyProvider).toHaveBeenCalledWith({
      Id: "email",
      On: "TRUE",
    });
    expect(payload).toMatchObject({
      success: true,
      envId: "env-test",
      providerId: "email",
    });
  });

  it("manageAppAuth(action=deleteProvider) should call deleteProvider", async () => {
    mockDeleteProvider.mockResolvedValueOnce({ RequestId: "req-delete-provider" });

    const result = await tools.manageAppAuth.handler({
      action: "deleteProvider",
      providerId: "github",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockDeleteProvider).toHaveBeenCalledWith("github");
    expect(payload).toMatchObject({
      success: true,
      envId: "env-test",
      providerId: "github",
      deleted: true,
    });
  });

  it("queryAppAuth(action=getClientConfig) should call describeClient with envId", async () => {
    mockDescribeClient.mockResolvedValue({
      RequestId: "req-client",
      Id: "env-test",
      AccessTokenExpiresIn: 7200,
    });

    const result = await tools.queryAppAuth.handler({ action: "getClientConfig" });
    const payload = JSON.parse(result.content[0].text);

    expect(mockDescribeClient).toHaveBeenCalledWith("env-test");
    expect(payload).toMatchObject({
      success: true,
      envId: "env-test",
      clientId: "env-test",
      clientConfig: {
        Id: "env-test",
        AccessTokenExpiresIn: 7200,
      },
    });
  });

  it("queryAppAuth(action=getClientConfig) should pass clientId as describeClient Id", async () => {
    mockDescribeClient.mockResolvedValue({ RequestId: "req-client-2" });

    await tools.queryAppAuth.handler({
      action: "getClientConfig",
      clientId: "custom-client-id",
    });

    expect(mockDescribeClient).toHaveBeenCalledWith("custom-client-id");
  });

  it("manageAppAuth(action=updateClientConfig) should call modifyClient and describeClient", async () => {
    mockModifyClient.mockResolvedValueOnce({
      RequestId: "req-update-client",
      Id: "env-test",
      AccessTokenExpiresIn: 3600,
    });
    mockDescribeClient.mockResolvedValueOnce({
      RequestId: "req-describe-client",
      Id: "env-test",
      AccessTokenExpiresIn: 3600,
      RefreshTokenExpiresIn: 2592000,
      MaxDevice: 2,
    });

    const result = await tools.manageAppAuth.handler({
      action: "updateClientConfig",
      config: {
        AccessTokenExpiresIn: 3600,
        MaxDevice: 2,
      },
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockModifyClient).toHaveBeenCalledWith({
      Id: "env-test",
      AccessTokenExpiresIn: 3600,
      MaxDevice: 2,
    });
    expect(mockDescribeClient).toHaveBeenCalledWith("env-test");
    expect(payload).toMatchObject({
      success: true,
      envId: "env-test",
      clientId: "env-test",
      clientConfig: {
        AccessTokenExpiresIn: 3600,
        RefreshTokenExpiresIn: 2592000,
        MaxDevice: 2,
      },
    });
  });

  it("queryAppAuth(action=getStaticDomain) should call DescribeStaticStore via commonService", async () => {
    const result = await tools.queryAppAuth.handler({ action: "getStaticDomain" });
    const payload = JSON.parse(result.content[0].text);

    expect(mockTcbCall).toHaveBeenCalledWith({
      Action: "DescribeStaticStore",
      Param: { EnvId: "env-test" },
    });
    expect(payload).toMatchObject({
      success: true,
      envId: "env-test",
      cdnDomain: "env-test.cdn.tcloudbaseapp.com",
      staticDomain: "env-test.cdn.tcloudbaseapp.com",
      staticStores: [
        expect.objectContaining({ CdnDomain: "env-test.cdn.tcloudbaseapp.com" }),
      ],
    });
  });

  it("queryAppAuth(action=getStaticDomain) should fall back to StaticDomain when CdnDomain is blank", async () => {
    mockTcbCall.mockResolvedValueOnce({
      RequestId: "req-static-fallback",
      Data: [
        {
          EnvId: "env-test",
          CdnDomain: "   ",
          StaticDomain: "env-test.static.tcloudbaseapp.com",
          Status: "online",
        },
      ],
    });

    const result = await tools.queryAppAuth.handler({ action: "getStaticDomain" });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toMatchObject({
      success: true,
      envId: "env-test",
      cdnDomain: "env-test.static.tcloudbaseapp.com",
      staticDomain: "env-test.static.tcloudbaseapp.com",
      staticStores: [
        expect.objectContaining({
          CdnDomain: "   ",
          StaticDomain: "env-test.static.tcloudbaseapp.com",
        }),
      ],
    });
  });

  it("queryAppAuth(action=getPublishableKey) should force publish_key lookup and return a short payload", async () => {
    const result = await tools.queryAppAuth.handler({ action: "getPublishableKey" });
    const payload = JSON.parse(result.content[0].text);

    expect(mockDescribeApiKeyList).toHaveBeenCalledWith({
      KeyType: "publish_key",
      PageNumber: 1,
      PageSize: 10,
    });
    expect(payload).toMatchObject({
      success: true,
      envId: "env-test",
      sdkStyle: "supabase-like",
      sdkHints: expectedSdkHints,
      publishableKey: "publish-key-token",
      keyId: "publish-key-id",
      keyName: "publish_key",
      expireAt: "2099-03-16T15:48:48+08:00",
      createdAt: "2026-03-16T15:48:48+08:00",
    });
  });

  it("queryAppAuth(action=listApiKeys) should call describeApiKeyList with filters", async () => {
    mockDescribeApiKeyList.mockResolvedValueOnce({
      RequestId: "req-api-key-list-2",
      ApiKeyList: [
        {
          Name: "publish_key",
          KeyId: "publish-key-id",
          ApiKey: "publish-key-token",
          KeyType: "publish_key",
        },
      ],
      Total: 1,
    });

    const result = await tools.queryAppAuth.handler({
      action: "listApiKeys",
      keyType: "publish_key",
      pageNumber: 2,
      pageSize: 5,
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockDescribeApiKeyList).toHaveBeenCalledWith({
      KeyType: "publish_key",
      PageNumber: 2,
      PageSize: 5,
    });
    expect(payload).toMatchObject({
      success: true,
      envId: "env-test",
      total: 1,
      pageNumber: 2,
      pageSize: 5,
      apiKeys: [expect.objectContaining({ KeyId: "publish-key-id" })],
    });
  });

  it("manageAppAuth(action=createApiKey) should call createApiKey and report created=true", async () => {
    mockDescribeApiKeyList
      // pre-create inventory: the new key does not exist yet
      .mockResolvedValueOnce({ ApiKeyList: [], Total: 0 })
      // post-create inventory: the new key is present with its server-side name
      .mockResolvedValueOnce({
        ApiKeyList: [
          {
            Name: "server-key",
            KeyId: "api-key-id",
            ExpireAt: "2026-03-16T16:48:48+08:00",
            CreateAt: "2026-03-16T15:48:48+08:00",
          },
        ],
        Total: 1,
      });
    mockCreateApiKey.mockResolvedValueOnce({
      Name: "server-key",
      KeyId: "api-key-id",
      ApiKey: "secret-api-key",
      ExpireAt: "2026-03-16T16:48:48+08:00",
      CreateAt: "2026-03-16T15:48:48+08:00",
    });

    const result = await tools.manageAppAuth.handler({
      action: "createApiKey",
      keyType: "api_key",
      keyName: "server-key",
      expireIn: 3600,
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockCreateApiKey).toHaveBeenCalledWith({
      KeyType: "api_key",
      KeyName: "server-key",
      ExpireIn: 3600,
    });
    expect(payload).toMatchObject({
      success: true,
      envId: "env-test",
      keyId: "api-key-id",
      keyName: "server-key",
      keyType: "api_key",
      apiKey: "secret-api-key",
      expireAt: "2026-03-16T16:48:48+08:00",
      created: true,
    });
    expect(payload.warnings).toBeUndefined();
  });

  it("manageAppAuth(action=createApiKey) should report created=false and warn when an existing key is reused", async () => {
    const existing = {
      Name: "publish_key",
      KeyId: "publish-key-id",
      ExpireAt: "2099-03-16T15:48:48+08:00",
      CreateAt: "2026-03-16T15:48:48+08:00",
    };
    mockDescribeApiKeyList
      .mockResolvedValueOnce({ ApiKeyList: [existing], Total: 1 })
      .mockResolvedValueOnce({ ApiKeyList: [existing], Total: 1 });
    mockCreateApiKey.mockResolvedValueOnce({
      Name: "publish_key",
      KeyId: "publish-key-id",
      ApiKey: "publish-key-token",
      ExpireAt: "2099-03-16T15:48:48+08:00",
      CreateAt: "2026-03-16T15:48:48+08:00",
    });

    const result = await tools.manageAppAuth.handler({
      action: "createApiKey",
      keyType: "publish_key",
      keyName: "mcptest0802key",
      expireIn: 3600,
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toMatchObject({
      success: true,
      keyId: "publish-key-id",
      // server-side name, never the request echo
      keyName: "publish_key",
      expireAt: "2099-03-16T15:48:48+08:00",
      created: false,
    });
    expect(payload.keyName).not.toBe("mcptest0802key");
    expect(payload.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining("未创建新的 key"),
        expect.stringContaining('请求的 keyName="mcptest0802key" 未生效'),
        expect.stringContaining("请求的 expireIn=3600 未生效"),
      ]),
    );
  });

  it("manageAppAuth(action=createApiKey) should still succeed but omit created when the inventory read fails", async () => {
    mockDescribeApiKeyList.mockRejectedValue(new Error("describe failed"));
    mockCreateApiKey.mockResolvedValueOnce({
      Name: "server-key",
      KeyId: "api-key-id",
      ApiKey: "secret-api-key",
      ExpireAt: "2026-03-16T16:48:48+08:00",
      CreateAt: "2026-03-16T15:48:48+08:00",
    });

    const result = await tools.manageAppAuth.handler({
      action: "createApiKey",
      keyType: "api_key",
      keyName: "server-key",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toMatchObject({
      success: true,
      keyId: "api-key-id",
      keyName: "server-key",
      apiKey: "secret-api-key",
    });
    // creation could not be verified, so no misleading created flag is emitted
    expect(payload.created).toBeUndefined();
  });

  it("manageAppAuth(action=deleteApiKey) should call deleteApiKey", async () => {
    mockDeleteApiKey.mockResolvedValueOnce({ RequestId: "req-delete-key" });

    const result = await tools.manageAppAuth.handler({
      action: "deleteApiKey",
      keyId: "api-key-id",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockDeleteApiKey).toHaveBeenCalledWith("api-key-id");
    expect(payload).toMatchObject({
      success: true,
      envId: "env-test",
      keyId: "api-key-id",
      deleted: true,
    });
  });

  it("manageAppAuth(action=ensurePublishableKey) should reuse an existing publish_key", async () => {
    const result = await tools.manageAppAuth.handler({
      action: "ensurePublishableKey",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockDescribeApiKeyList).toHaveBeenCalledTimes(1);
    expect(payload).toMatchObject({
      success: true,
      envId: "env-test",
      sdkStyle: "supabase-like",
      sdkHints: expectedSdkHints,
      publishableKey: "publish-key-token",
      keyId: "publish-key-id",
      keyName: "publish_key",
      created: false,
    });
  });

  it("manageAppAuth(action=ensurePublishableKey) should create publish_key when missing", async () => {
    mockDescribeApiKeyList
      .mockResolvedValueOnce({
        RequestId: "req-api-key-list",
        ApiKeyList: [],
        Total: 0,
      })
      .mockResolvedValueOnce({
        RequestId: "req-create-api-key",
        Name: "publish_key",
        KeyId: "publish-key-id",
        ApiKey: "publish-key-token",
        ExpireAt: "2099-03-16T15:48:48+08:00",
        CreateAt: "2026-03-16T15:48:48+08:00",
      });

    const result = await tools.manageAppAuth.handler({
      action: "ensurePublishableKey",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockDescribeApiKeyList).toHaveBeenNthCalledWith(1, {
      KeyType: "publish_key",
      PageNumber: 1,
      PageSize: 10,
    });
    expect(mockCreateApiKey).toHaveBeenCalledWith({ KeyType: "publish_key" });
    expect(payload).toMatchObject({
      success: true,
      envId: "env-test",
      sdkStyle: "supabase-like",
      sdkHints: expectedSdkHints,
      publishableKey: "publish-key-token",
      keyId: "publish-key-id",
      keyName: "publish_key",
      created: true,
    });
  });

  it("manageAppAuth(action=ensurePublishableKey) should re-read publish_key after ResourceInUse race", async () => {
    mockDescribeApiKeyList
      .mockResolvedValueOnce({
        RequestId: "req-api-key-list-empty",
        ApiKeyList: [],
        Total: 0,
      })
      .mockResolvedValueOnce({
        RequestId: "req-api-key-list-after-race",
        ApiKeyList: [
          {
            Name: "publish_key",
            KeyId: "publish-key-id",
            ApiKey: "publish-key-token",
          },
        ],
        Total: 1,
      });
    mockCreateApiKey.mockImplementationOnce(() => {
      const err = new Error("ResourceInUse");
      (err as any).code = "ResourceInUse";
      throw err;
    });

    const result = await tools.manageAppAuth.handler({
      action: "ensurePublishableKey",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockDescribeApiKeyList).toHaveBeenNthCalledWith(1, {
      KeyType: "publish_key",
      PageNumber: 1,
      PageSize: 10,
    });
    expect(mockCreateApiKey).toHaveBeenCalledWith({ KeyType: "publish_key" });
    expect(mockDescribeApiKeyList).toHaveBeenNthCalledWith(2, {
      KeyType: "publish_key",
      PageNumber: 1,
      PageSize: 10,
    });
    expect(payload).toMatchObject({
      success: true,
      envId: "env-test",
      publishableKey: "publish-key-token",
      keyId: "publish-key-id",
      keyName: "publish_key",
      created: false,
    });
  });


  it("queryAppAuth(action=getStaticDomain) should call DescribeStaticStore", async () => {
    mockTcbCall.mockResolvedValue({
      RequestId: "req-static",
      Data: [
        {
          EnvId: "env-test",
          CdnDomain: "env-test.cdn.tcloudbaseapp.com",
          Status: "online",
        },
      ],
    });

    const result = await tools.queryAppAuth.handler({ action: "getStaticDomain" });
    const payload = JSON.parse(result.content[0].text);

    expect(mockTcbCall).toHaveBeenCalledWith({
      Action: "DescribeStaticStore",
      Param: { EnvId: "env-test" },
    });
    expect(payload).toMatchObject({
      success: true,
      envId: "env-test",
      cdnDomain: "env-test.cdn.tcloudbaseapp.com",
      staticDomain: "env-test.cdn.tcloudbaseapp.com",
      staticStores: [
        expect.objectContaining({ CdnDomain: "env-test.cdn.tcloudbaseapp.com" }),
      ],
    });
  });

  it("manageAppAuth(action=createCustomLoginKey) should use manager sdk helper", async () => {
    const result = await tools.manageAppAuth.handler({
      action: "createCustomLoginKey",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockCreateCustomLoginKey).toHaveBeenCalled();
    expect(payload).toMatchObject({
      success: true,
      envId: "env-test",
      privateKey: "private-key",
      keyId: "custom-login-key-id",
    });
  });

  it("manageAuthUsers schema should expose enum-constrained fields", () => {
    const schema = tools.manageAuthUsers.meta.inputSchema;
    expect(schema.status.safeParse("ACTIVE").success).toBe(true);
    expect(schema.status.safeParse("BLOCKED").success).toBe(true);
    expect(schema.status.safeParse("BANNED").success).toBe(false);
    expect(schema.limit.safeParse(0).success).toBe(false);
    expect(schema.limit.safeParse(101).success).toBe(false);
    expect(schema.offset.safeParse(-1).success).toBe(false);
    expect(tools.queryAppAuth.meta.inputSchema.template.safeParse("confirmation").success).toBe(true);
    expect(tools.queryAppAuth.meta.inputSchema.template.safeParse("unknown").success).toBe(false);
  });

  it("manageAuthUsers(action=list) should list users and pass filter/paging params", async () => {
    const result = await tools.manageAuthUsers.handler({
      action: "list",
      limit: 10,
      offset: 5,
      emailFilter: " alice ",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockGetAuthVersion).toHaveBeenCalled();
    expect(mockListAuthUsers).toHaveBeenCalledWith({
      limit: 10,
      offset: 5,
      email: "alice",
    });
    expect(payload).toMatchObject({
      success: true,
      envId: "env-test",
      total: 1,
      limit: 10,
      offset: 5,
      users: [expect.objectContaining({ id: "user-1" })],
    });
  });

  it("manageAuthUsers(action=get) should call authUsers.get", async () => {
    const result = await tools.manageAuthUsers.handler({
      action: "get",
      userId: " user-1 ",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockGetAuthUser).toHaveBeenCalledWith({ id: "user-1" });
    expect(payload).toMatchObject({
      success: true,
      userId: "user-1",
      user: expect.objectContaining({ id: "user-1" }),
    });
  });

  it("manageAuthUsers(action=create) should create a user without echoing password", async () => {
    mockCreateAuthUser.mockResolvedValueOnce({
      id: "user-created",
      email: "new@example.com",
      password: "should-not-leak",
    });
    const result = await tools.manageAuthUsers.handler({
      action: "create",
      email: "new@example.com",
      password: "secret-pass",
      username: "alice",
      nickname: "Alice",
      userMetadata: { department: "eng" },
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockCreateAuthUser).toHaveBeenCalledWith({
      email: "new@example.com",
      password: "secret-pass",
      username: "alice",
      nickname: "Alice",
      userMetadata: { department: "eng" },
    });
    expect(payload).toMatchObject({
      success: true,
      user: expect.objectContaining({ id: "user-created" }),
    });
    expect(JSON.stringify(payload)).not.toContain("secret-pass");
    expect(JSON.stringify(payload)).not.toContain("should-not-leak");
    expect(payload.user.password).toBeUndefined();
  });

  it("manageAuthUsers(action=create) should require email or phone", async () => {
    const result = await tools.manageAuthUsers.handler({ action: "create" });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(false);
    expect(mockCreateAuthUser).not.toHaveBeenCalled();
  });

  it("manageAuthUsers should strip password-like and token fields case-insensitively", async () => {
    mockListAuthUsers.mockResolvedValueOnce({
      users: [
        {
          id: "user-sensitive",
          email: "safe@example.com",
          Password: "plain-capitalized",
          passwordHash: "hash-1",
          password_hash: "hash-2",
          encrypted_password: "encrypted",
          confirmationToken: "confirm-token",
          recoveryToken: "recovery-token",
          reauthenticationToken: "reauth-token",
          userMetadata: { safeKey: "kept" },
        },
      ],
      total: 1,
    });

    const result = await tools.manageAuthUsers.handler({ action: "list" });
    const payload = JSON.parse(result.content[0].text);
    const serialized = JSON.stringify(payload);

    expect(payload.users[0]).toMatchObject({
      id: "user-sensitive",
      email: "safe@example.com",
      userMetadata: { safeKey: "kept" },
    });
    for (const value of [
      "plain-capitalized",
      "hash-1",
      "hash-2",
      "encrypted",
      "confirm-token",
      "recovery-token",
      "reauth-token",
    ]) {
      expect(serialized).not.toContain(value);
    }
  });

  it("manageAuthUsers should reject empty passwords on create and update", async () => {
    const createResult = await tools.manageAuthUsers.handler({
      action: "create",
      email: "new@example.com",
      password: "   ",
    });
    const createPayload = JSON.parse(createResult.content[0].text);
    expect(createPayload.success).toBe(false);
    expect(mockCreateAuthUser).not.toHaveBeenCalled();

    const updateResult = await tools.manageAuthUsers.handler({
      action: "update",
      userId: "user-1",
      password: "",
    });
    const updatePayload = JSON.parse(updateResult.content[0].text);
    expect(updatePayload.success).toBe(false);
    expect(mockUpdateAuthUser).not.toHaveBeenCalled();
  });

  it("manageAuthUsers(action=update) should normalize ban duration and reject conflicts", async () => {
    const banResult = await tools.manageAuthUsers.handler({
      action: "update",
      userId: "user-1",
      banDuration: "7d",
    });
    const banPayload = JSON.parse(banResult.content[0].text);
    expect(mockUpdateAuthUser).toHaveBeenCalledWith({
      id: "user-1",
      banDuration: "168h",
    });
    expect(banPayload).toMatchObject({
      success: true,
      userId: "user-1",
      user: expect.objectContaining({ id: "user-1" }),
    });

    mockUpdateAuthUser.mockClear();
    const conflictResult = await tools.manageAuthUsers.handler({
      action: "update",
      userId: "user-1",
      status: "BLOCKED",
      banDuration: "24h",
    });
    const conflictPayload = JSON.parse(conflictResult.content[0].text);
    expect(conflictPayload.success).toBe(false);
    expect(mockUpdateAuthUser).not.toHaveBeenCalled();
  });

  it("manageAuthUsers(action=update) should map status BLOCKED and permanent ban", async () => {
    await tools.manageAuthUsers.handler({
      action: "update",
      userId: "user-1",
      status: "BLOCKED",
    });
    expect(mockUpdateAuthUser).toHaveBeenCalledWith({
      id: "user-1",
      status: "BLOCKED",
    });

    mockUpdateAuthUser.mockClear();
    await tools.manageAuthUsers.handler({
      action: "update",
      userId: "user-1",
      banDuration: "permanent",
    });
    expect(mockUpdateAuthUser).toHaveBeenCalledWith({
      id: "user-1",
      banDuration: "876000h",
    });
  });

  it("manageAuthUsers(action=delete) should batch delete with soft flag and report partial failures", async () => {
    mockDeleteAuthUser.mockResolvedValueOnce({
      ids: ["user-1", "user-2"],
      soft: true,
      successCount: 1,
      failedCount: 1,
    });
    const result = await tools.manageAuthUsers.handler({
      action: "delete",
      ids: ["user-1", "user-2"],
      soft: true,
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockDeleteAuthUser).toHaveBeenCalledWith({
      ids: ["user-1", "user-2"],
      soft: true,
    });
    expect(payload).toMatchObject({
      success: true,
      ids: ["user-1", "user-2"],
      soft: true,
      successCount: 1,
      failedCount: 1,
      warnings: [expect.stringContaining("失败 1 个")],
    });
  });

  it("manageAuthUsers should return CAPABILITY_UNAVAILABLE with legacy guidance on non-auth_v4 envs", async () => {
    mockGetAuthVersion.mockResolvedValue("auth_v2");
    const result = await tools.manageAuthUsers.handler({ action: "list" });
    const payload = JSON.parse(result.content[0].text);

    expect(mockListAuthUsers).not.toHaveBeenCalled();
    expect(payload).toMatchObject({
      success: false,
      errorCode: "CAPABILITY_UNAVAILABLE",
      data: {
        envId: "env-test",
        authVersion: "auth_v2",
        legacyCommand: "tcb user list",
      },
    });
    expect(payload.message).toContain("auth_v2");
    expect(payload.next_step).toContain("tcb user list");
  });

  it("manageAuthUsers should return CAPABILITY_UNAVAILABLE when auth version is unknown", async () => {
    mockGetAuthVersion.mockResolvedValue("unknown");
    mockGetAuthKind.mockReturnValue("");
    const result = await tools.manageAuthUsers.handler({ action: "get", userId: "user-1" });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toMatchObject({
      success: false,
      errorCode: "CAPABILITY_UNAVAILABLE",
      data: { authVersion: "unknown" },
    });
    expect(payload.message).toContain("Auth 字段缺失");
  });

  it("queryAppAuth should list and get email templates on auth_v4", async () => {
    const listResult = await tools.queryAppAuth.handler({ action: "listEmailTemplates" });
    const listPayload = JSON.parse(listResult.content[0].text);
    expect(mockDescribeAuthConfig).toHaveBeenCalled();
    expect(listPayload.success).toBe(true);
    expect(listPayload.templates).toHaveLength(6);
    expect(listPayload.templates[0]).toMatchObject({
      type: "confirmation",
      subject: "Confirm your email",
      urlPath: "/confirm",
      contentLength: 14,
      resetSupported: true,
      configFields: {
        subject: "mailerSubjectsConfirmation",
        content: "mailerTemplatesConfirmationContent",
        urlPath: "mailerUrlPathsConfirmation",
      },
    });

    const getResult = await tools.queryAppAuth.handler({
      action: "getEmailTemplate",
      template: "recovery",
    });
    const getPayload = JSON.parse(getResult.content[0].text);
    expect(getPayload).toMatchObject({
      success: true,
      emailTemplate: {
        type: "recovery",
        subject: "Reset password",
        content: "<p>Reset</p>",
      },
    });
  });

  it("queryAppAuth email template actions should return CAPABILITY_UNAVAILABLE on non-auth_v4", async () => {
    mockGetAuthVersion.mockResolvedValue("auth_v3");
    const result = await tools.queryAppAuth.handler({ action: "listEmailTemplates" });
    const payload = JSON.parse(result.content[0].text);

    expect(mockDescribeAuthConfig).not.toHaveBeenCalled();
    expect(payload).toMatchObject({
      success: false,
      errorCode: "CAPABILITY_UNAVAILABLE",
      data: { authVersion: "auth_v3" },
    });
    expect(payload.next_step).toContain("控制台");
  });

  it("manageAppAuth(action=resetEmailTemplate) should call modifyAuthEmailTemplate", async () => {
    const result = await tools.manageAppAuth.handler({
      action: "resetEmailTemplate",
      template: "confirmation",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockModifyAuthEmailTemplate).toHaveBeenCalledWith({ Template: "confirmation" });
    expect(payload).toMatchObject({
      success: true,
      envId: "env-test",
      template: "confirmation",
      reset: true,
      requestId: "req-reset-template",
    });
  });

  it("manageAppAuth(action=resetEmailTemplate) should return CAPABILITY_UNAVAILABLE on non-auth_v4", async () => {
    mockGetAuthVersion.mockResolvedValue("auth_v2");
    const result = await tools.manageAppAuth.handler({
      action: "resetEmailTemplate",
      template: "confirmation",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockModifyAuthEmailTemplate).not.toHaveBeenCalled();
    expect(payload).toMatchObject({
      success: false,
      errorCode: "CAPABILITY_UNAVAILABLE",
    });
  });
});

describe("认证模块未就绪的错误改写", () => {
  // 真实样本，来自灯塔 toolkit_tool_call 的 c04（2.37.4，2026-11-06）
  const realMessage =
    "[DescribeLoginConfig] PG环境 possible-coral-d5g9838da33b47a16 当前状态为 pending，请稍后重试";

  it("识别后端的 pending 文案", () => {
    expect(isAuthModulePendingError(new Error(realMessage))).toBe(true);
    expect(isAuthModulePendingError(new Error("[DescribeApiKeyList] status is pending"))).toBe(true);
  });

  it("不误伤其它错误", () => {
    expect(isAuthModulePendingError(new Error("需要先完成认证"))).toBe(false);
    expect(isAuthModulePendingError(new Error("The parameter `EnvId` is not recognized"))).toBe(false);
    expect(isAuthModulePendingError("not an error")).toBe(false);
  });

  it("改写后不再出现「请稍后重试」，并带上环境 ID 与下一步", () => {
    const envelope = buildAuthModulePendingEnvelope(new Error(realMessage));
    const text = JSON.stringify(envelope);
    expect(text).not.toContain("请稍后重试");
    expect(text).toContain("不要原样重试");
    expect(text).toContain("possible-coral-d5g9838da33b47a16");
    expect(envelope.success).toBe(false);
    expect(envelope.next_step).toContain("queryAppAuth");
  });
});
