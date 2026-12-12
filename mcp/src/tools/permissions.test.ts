import { beforeEach, describe, expect, it, vi } from "vitest";
import { registerPermissionTools, validateUserRegoContent } from "./permissions.js";
import { t } from "../i18n/index.js";
import type { ExtendedMcpServer } from "../server.js";

const {
  mockGetCloudBaseManager,
  mockGetEnvId,
  mockLogCloudBaseResult,
  mockDescribeResourcePermission,
  mockDescribeRoleList,
  mockModifyResourcePermission,
  mockCreateRole,
  mockDescribeUserList,
  mockCreateUser,
  mockDescribeEnvAuthzConfig,
  mockModifyEnvAuthzConfig,
  mockDescribeResourcePolicyList,
} = vi.hoisted(() => ({
  mockGetCloudBaseManager: vi.fn(),
  mockGetEnvId: vi.fn(),
  mockLogCloudBaseResult: vi.fn(),
  mockDescribeResourcePermission: vi.fn(),
  mockDescribeRoleList: vi.fn(),
  mockModifyResourcePermission: vi.fn(),
  mockCreateRole: vi.fn(),
  mockDescribeUserList: vi.fn(),
  mockCreateUser: vi.fn(),
  mockDescribeEnvAuthzConfig: vi.fn(),
  mockModifyEnvAuthzConfig: vi.fn(),
  mockDescribeResourcePolicyList: vi.fn(),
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

  registerPermissionTools(server);

  return { tools };
}

describe("permission tools", () => {
  let tools: ReturnType<typeof createMockServer>["tools"];

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetEnvId.mockResolvedValue("env-test");
    mockDescribeResourcePermission.mockResolvedValue({
      Data: {
        TotalCount: 1,
        PermissionList: [
          {
            ResourceType: "collection",
            Resource: "todos",
            Permission: "READONLY",
          },
        ],
      },
      RequestId: "req-resource-perm",
    });
    mockDescribeRoleList.mockResolvedValue({
      Data: {
        TotalCount: 1,
        CustomRoles: [
          {
            RoleId: "role-1",
            RoleName: "editor",
          },
        ],
      },
      RequestId: "req-role-list",
    });
    mockModifyResourcePermission.mockResolvedValue({
      Data: { Success: true },
      RequestId: "req-modify-perm",
    });
    mockCreateRole.mockResolvedValue({
      Data: {
        RoleId: "role-2",
      },
      RequestId: "req-create-role",
    });
    mockDescribeUserList.mockResolvedValue({
      Data: {
        Total: 1,
        UserList: [
          {
            Uuid: "user-1",
            Username: "alice",
          },
        ],
      },
      RequestId: "req-user-list",
    });
    mockCreateUser.mockResolvedValue({
      Data: {
        Uuid: "user-2",
      },
      RequestId: "req-create-user",
    });
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        getEnvInfo: vi.fn().mockResolvedValue({
          EnvInfo: {
            Storages: [{ Bucket: "bucket-1" }],
          },
        }),
      },
      permission: {
        describeResourcePermission: mockDescribeResourcePermission,
        describeRoleList: mockDescribeRoleList,
        modifyResourcePermission: mockModifyResourcePermission,
        createRole: mockCreateRole,
        describeEnvAuthzConfig: mockDescribeEnvAuthzConfig,
        modifyEnvAuthzConfig: mockModifyEnvAuthzConfig,
        describeResourcePolicyList: mockDescribeResourcePolicyList,
      },
      user: {
        describeUserList: mockDescribeUserList,
        createUser: mockCreateUser,
      },
    });
    ({ tools } = createMockServer());
  });

  it("queryPermissions(action=listUsers) should use user service", async () => {
    const result = await tools.queryPermissions.handler({ action: "listUsers" });
    const payload = JSON.parse(result.content[0].text);

    expect(mockDescribeUserList).toHaveBeenCalledWith({
      pageNo: 1,
      pageSize: 20,
    });
    expect(payload).toMatchObject({
      success: true,
      data: {
        action: "listUsers",
        users: [expect.objectContaining({ Username: "alice" })],
      },
    });
  });

  it("queryPermissions(action=getResourcePermission) should map resource type", async () => {
    const result = await tools.queryPermissions.handler({
      action: "getResourcePermission",
      resourceType: "noSqlDatabase",
      resourceId: "todos",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockDescribeResourcePermission).toHaveBeenCalledWith({
      resourceType: "collection",
      resources: ["todos"],
    });
    expect(payload).toMatchObject({
      success: true,
      data: {
        action: "getResourcePermission",
        resourceType: "noSqlDatabase",
        resourceId: "todos",
        aclTag: "READONLY",
      },
    });
  });

  it("queryPermissions(action=getResourcePermission) should return a doc-id write hint for risky custom rules", async () => {
    mockDescribeResourcePermission.mockResolvedValueOnce({
      Data: {
        TotalCount: 1,
        PermissionList: [
          {
            ResourceType: "collection",
            Resource: "articles",
            Permission: "CUSTOM",
            SecurityRule:
              "{\"update\": \"auth.uid == doc.authorId\", \"delete\": \"auth.uid == doc.authorId\"}",
          },
        ],
      },
      RequestId: "req-resource-perm-risky",
    });

    const result = await tools.queryPermissions.handler({
      action: "getResourcePermission",
      resourceType: "noSqlDatabase",
      resourceId: "articles",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.data.hints).toEqual([
      expect.objectContaining({
        type: "docIdWriteRuleWarning",
        appliesTo: ["update", "delete"],
        recommendedPermission: "CUSTOM",
        recommendedSecurityRule:
          "{\"create\":\"auth.uid != null\",\"update\":\"auth.uid != null && (get(`database.user_roles.${auth.uid}`).role == 'admin' || doc.authorId == auth.uid)\",\"delete\":\"auth.uid != null && (get(`database.user_roles.${auth.uid}`).role == 'admin' || doc.authorId == auth.uid)\"}",
      }),
    ]);
  });

  it("queryPermissions(action=getResourcePermission) should fail when storage bucket does not exist", async () => {
    const result = await tools.queryPermissions.handler({
      action: "getResourcePermission",
      resourceType: "storage",
      resourceId: "missing-bucket",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockDescribeResourcePermission).not.toHaveBeenCalled();
    expect(payload).toMatchObject({
      success: false,
      message: "存储 Bucket missing-bucket 不存在",
    });
  });

  it("queryPermissions(action=getResourcePermission) should allow existing storage bucket", async () => {
    mockDescribeResourcePermission.mockResolvedValueOnce({
      Data: {
        TotalCount: 1,
        PermissionList: [
          {
            ResourceType: "storage",
            Resource: "bucket-1",
            Permission: "ADMINWRITE",
          },
        ],
      },
      RequestId: "req-storage-perm",
    });

    const result = await tools.queryPermissions.handler({
      action: "getResourcePermission",
      resourceType: "storage",
      resourceId: "bucket-1",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockDescribeResourcePermission).toHaveBeenCalledWith({
      resourceType: "storage",
      resources: ["bucket-1"],
    });
    expect(payload).toMatchObject({
      success: true,
      data: {
        resourceType: "storage",
        resourceId: "bucket-1",
      },
    });
  });

  it("queryPermissions(action=getResourcePermission) should accept the shared bucket name in a shared-bucket environment", async () => {
    // 共享桶环境 Storages[0].Bucket 为空，平台以 ExternalStorage.BucketName 作为资源 ID
    const current = await mockGetCloudBaseManager();
    mockGetCloudBaseManager.mockResolvedValue({
      ...current,
      env: {
        ...current.env,
        getEnvInfo: vi.fn().mockResolvedValue({
          EnvInfo: {
            Storages: [{ Bucket: "", ExternalStorage: { Enabled: true, BucketName: "shared-cos-1259548930" } }],
          },
        }),
      },
    });
    mockDescribeResourcePermission.mockResolvedValueOnce({
      Data: {
        TotalCount: 1,
        PermissionList: [{ ResourceType: "storage", Resource: "shared-cos-1259548930", Permission: "PRIVATE" }],
      },
      RequestId: "req-shared-storage-perm",
    });

    const result = await tools.queryPermissions.handler({
      action: "getResourcePermission",
      resourceType: "storage",
      resourceId: "shared-cos-1259548930",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockDescribeResourcePermission).toHaveBeenCalledWith({
      resourceType: "storage",
      resources: ["shared-cos-1259548930"],
    });
    expect(payload).toMatchObject({ success: true, data: { resourceId: "shared-cos-1259548930" } });
  });

  it("queryPermissions(action=listResourcePermissions) treats resources.empty as no-resource, not a failure", async () => {
    // `[DescribeResourcePermission] resources.empty` 的意思是「这个环境没有该类资源」，
    // 不是「没有权限」。原样透传时调用方分不清两者，只能反复重试
    // （灯塔 168h：252 次 / 178 环境，其中 165 次是 noSqlDatabase）。
    mockDescribeResourcePermission.mockRejectedValueOnce(
      new Error("[DescribeResourcePermission] resources.empty"),
    );

    const result = await tools.queryPermissions.handler({
      action: "listResourcePermissions",
      resourceType: "noSqlDatabase",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toMatchObject({
      success: true,
      data: {
        action: "listResourcePermissions",
        resourceType: "noSqlDatabase",
        permissions: [],
        total: 0,
        emptyReason: "NO_RESOURCE",
      },
      nextActions: [
        expect.objectContaining({
          tool: "queryPgDatabase",
          action: "sql",
        }),
      ],
    });
  });

  it("queryPermissions(action=listResourcePermissions) should include resource-level hints for risky custom rules", async () => {
    mockDescribeResourcePermission.mockResolvedValueOnce({
      Data: {
        TotalCount: 2,
        PermissionList: [
          {
            ResourceType: "collection",
            Resource: "articles",
            Permission: "CUSTOM",
            SecurityRule:
              "{\"update\": \"get('database.user_roles.${auth.uid}').role == 'admin' || get('database.articles.${doc._id}').authorId == auth.uid\", \"delete\": \"get('database.user_roles.${auth.uid}').role == 'admin' || get('database.articles.${doc._id}').authorId == auth.uid\"}",
          },
          {
            ResourceType: "collection",
            Resource: "users",
            Permission: "READONLY",
          },
        ],
      },
      RequestId: "req-resource-perm-list-risky",
    });

    const result = await tools.queryPermissions.handler({
      action: "listResourcePermissions",
      resourceType: "noSqlDatabase",
      resourceIds: ["articles", "users"],
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.data.resourceHints).toEqual([
      expect.objectContaining({
        resourceId: "articles",
        permission: "CUSTOM",
        hints: expect.arrayContaining([
          expect.objectContaining({ type: "templateLiteralRuleWarning" }),
        ]),
      }),
    ]);
  });

  it("managePermissions(action=createRole) should call permission service", async () => {
    const result = await tools.managePermissions.handler({
      action: "createRole",
      roleName: "editor",
      roleIdentity: "editor",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockCreateRole).toHaveBeenCalledWith({
      roleName: "editor",
      roleIdentity: "editor",
      description: undefined,
      memberUids: undefined,
      policies: undefined,
    });
    expect(payload).toMatchObject({
      success: true,
      data: {
        action: "createRole",
        roleName: "editor",
      },
    });
  });

  it("managePermissions(action=addRolePolicies) should fail fast when policyIds are provided", async () => {
    const result = await tools.managePermissions.handler({
      action: "addRolePolicies",
      roleId: "role-1",
      policyIds: ["policy-id-1"],
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toMatchObject({
      success: false,
      message: expect.stringContaining("暂不支持 policyIds"),
    });
  });

  it("managePermissions(action=createUser) should call user service", async () => {
    const result = await tools.managePermissions.handler({
      action: "createUser",
      username: "bob",
      password: "secret123",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockCreateUser).toHaveBeenCalledWith({
      name: "bob",
      password: "secret123",
      userStatus: undefined,
      description: undefined,
      type: undefined,
      nickName: undefined,
      phone: undefined,
      email: undefined,
      avatarUrl: undefined,
      uid: undefined,
    });
    expect(payload).toMatchObject({
      success: true,
      data: {
        action: "createUser",
        username: "bob",
      },
    });
  });

  it("managePermissions(action=updateResourcePermission) should return a doc-id write hint for risky custom rules", async () => {
    const result = await tools.managePermissions.handler({
      action: "updateResourcePermission",
      resourceType: "noSqlDatabase",
      resourceId: "articles",
      permission: "CUSTOM",
      securityRule:
        "{\"update\": \"auth.uid == doc.authorId\", \"delete\": \"auth.uid == doc.authorId\"}",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockModifyResourcePermission).toHaveBeenCalledWith({
      resourceType: "collection",
      resource: "articles",
      permission: "CUSTOM",
      securityRule:
        "{\"update\": \"auth.uid == doc.authorId\", \"delete\": \"auth.uid == doc.authorId\"}",
    });
    expect(payload.data.hints).toEqual([
      expect.objectContaining({
        type: "docIdWriteRuleWarning",
        appliesTo: ["update", "delete"],
        roleLookupNote: expect.stringContaining("不要把 where({ uid }) 查询得到的集合误写成"),
        recommendedClientWritePattern: expect.stringContaining("db.collection('articles').doc(id).update(...) / remove(...)"),
      }),
    ]);
    expect(payload.data.verificationHint).toContain("updated / deleted 是否大于 0");
    expect(payload.data.propagationHint).toContain("数秒到约 30 秒");
    expect(payload.data.propagationHint).toContain("不要盲等数分钟");
    expect(payload.data.propagationHint).toContain("DATABASE_PERMISSION_DENIED");
  });

  it("managePermissions(action=updateResourcePermission) should return an invalid get path hint", async () => {
    const result = await tools.managePermissions.handler({
      action: "updateResourcePermission",
      resourceType: "noSqlDatabase",
      resourceId: "articles",
      permission: "CUSTOM",
      securityRule:
        "{\"update\": \"get('database.articles.' + doc._id + '.authorId') == auth.uid\"}",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.data.hints).toEqual([
      expect.objectContaining({
        type: "invalidGetPathWarning",
        recommendedPermission: "CUSTOM",
        recommendedSecurityRule:
          "{\"create\":\"auth.uid != null\",\"update\":\"auth.uid != null && (get(`database.user_roles.${auth.uid}`).role == 'admin' || doc.authorId == auth.uid)\",\"delete\":\"auth.uid != null && (get(`database.user_roles.${auth.uid}`).role == 'admin' || doc.authorId == auth.uid)\"}",
      }),
    ]);
  });

  it("managePermissions(action=updateResourcePermission) should return a template literal rule hint", async () => {
    const result = await tools.managePermissions.handler({
      action: "updateResourcePermission",
      resourceType: "noSqlDatabase",
      resourceId: "articles",
      permission: "CUSTOM",
      securityRule:
        "{\"update\": \"get('database.articles.${doc._id}').authorId == auth.uid\"}",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.data.hints).toEqual([
      expect.objectContaining({
        type: "templateLiteralRuleWarning",
        roleLookupNote: expect.stringContaining("文档主键就是 auth.uid"),
      }),
    ]);
  });

  it("managePermissions(action=updateResourcePermission) should not warn on a backtick template literal get() path", async () => {
    // 反引号模板字符串是 get() path 的官方形态，不能报成模板字符串用法错误
    const result = await tools.managePermissions.handler({
      action: "updateResourcePermission",
      resourceType: "noSqlDatabase",
      resourceId: "articles",
      permission: "CUSTOM",
      securityRule:
        "{\"update\": \"auth.uid != null && get(`database.user_roles.${auth.uid}`).role == 'admin'\"}",
    });
    const payload = JSON.parse(result.content[0].text);

    const types = (payload.data.hints ?? []).map((hint: { type: string }) => hint.type);
    expect(types).not.toContain("templateLiteralRuleWarning");
    expect(types).not.toContain("invalidGetPathWarning");
  });

  it("managePermissions(action=updateResourcePermission) should flag a field name embedded in a backtick get() path", async () => {
    const result = await tools.managePermissions.handler({
      action: "updateResourcePermission",
      resourceType: "noSqlDatabase",
      resourceId: "articles",
      permission: "CUSTOM",
      securityRule:
        "{\"update\": \"get(`database.articles.${doc._id}.authorId`) == auth.uid\"}",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.data.hints).toEqual([
      expect.objectContaining({
        type: "invalidGetPathWarning",
      }),
    ]);
  });

  it("managePermissions(action=updateResourcePermission) should return a create-rule-doc warning when create references doc.*", async () => {
    const result = await tools.managePermissions.handler({
      action: "updateResourcePermission",
      resourceType: "noSqlDatabase",
      resourceId: "posts",
      permission: "CUSTOM",
      securityRule: JSON.stringify({
        read: "auth.uid != null && doc._openid == auth.openid",
        write: "auth.uid != null && auth.loginType != 'ANONYMOUS' && doc._openid == auth.openid",
      }),
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.data.hints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "createRuleDocWarning",
          summary: expect.stringContaining("create"),
          recommendedPermission: "CUSTOM",
          recommendedSecurityRule: expect.stringContaining("auth.loginType"),
        }),
      ]),
    );
  });

  it("queryPermissions(action=getResourcePermission) falls back to describeEnvAuthzConfig on PG function API rejection", async () => {
    mockDescribeResourcePermission.mockRejectedValueOnce(
      new Error("[DescribeResourcePermission] The current API does not support PostgreSQL type environments."),
    );
    mockDescribeEnvAuthzConfig.mockResolvedValueOnce({
      Item: {
        Key: "authz.user.rego",
        Value: 'package authz.user\n\ndefault allow := false\n',
      },
      RequestId: "req-describe-env-authz",
    });

    const result = await tools.queryPermissions.handler({
      action: "getResourcePermission",
      resourceType: "function",
      resourceId: "atoPgPermProbe",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockDescribeEnvAuthzConfig).toHaveBeenCalledWith({
      key: "authz.user.rego",
    });
    expect(payload).toMatchObject({
      success: true,
      message: expect.stringContaining("describeEnvAuthzConfig"),
      data: {
        action: "getResourcePermission",
        resourceType: "function",
        resourceId: "atoPgPermProbe",
        aclTag: "CUSTOM",
        fallback: "describeEnvAuthzConfig",
      },
    });
    expect(payload.data.permissions[0]).toMatchObject({
      Resource: "atoPgPermProbe",
      Permission: "CUSTOM",
      SecurityRule: expect.stringContaining("package authz.user"),
    });
  });

  it("managePermissions(action=updateResourcePermission) falls back to modifyEnvAuthzConfig on PG function API rejection", async () => {
    mockModifyResourcePermission.mockRejectedValueOnce(
      new Error("[ModifyResourcePermission] The current API does not support PostgreSQL type environments."),
    );
    mockModifyEnvAuthzConfig.mockResolvedValueOnce({
      AffectedRows: 1,
      RequestId: "req-modify-env-authz",
    });

    const result = await tools.managePermissions.handler({
      action: "updateResourcePermission",
      resourceType: "function",
      resourceId: "atoPgPermProbe",
      permission: "CUSTOM",
      securityRule: JSON.stringify({ invoke: true }),
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockModifyEnvAuthzConfig).toHaveBeenCalledWith({
      key: "authz.user.rego",
      value: expect.stringContaining("package authz.user"),
    });
    expect(mockModifyEnvAuthzConfig.mock.calls[0][0].value).toContain(
      'input.cloudbase.resource_type == "functions"',
    );
    expect(mockModifyEnvAuthzConfig.mock.calls[0][0].value).toContain("anonymous");
    expect(payload).toMatchObject({
      success: true,
      message: expect.stringContaining("modifyEnvAuthzConfig"),
      data: {
        action: "updateResourcePermission",
        resourceType: "function",
        resourceId: "atoPgPermProbe",
        permission: "CUSTOM",
        fallback: "modifyEnvAuthzConfig",
      },
    });
    expect(payload.data.rego).toContain("package authz.user");
  });

  it("queryPermissions schema includes listPolicy/getPolicy enums", () => {
    const actionSchema = tools.queryPermissions.meta.inputSchema.action;
    expect(actionSchema.options).toEqual(
      expect.arrayContaining(["listPolicy", "getPolicy"]),
    );
    const policyResourceType = tools.queryPermissions.meta.inputSchema.policyResourceType;
    expect(policyResourceType._def.innerType.options).toEqual(["policy"]);
  });

  it("managePermissions schema includes setPolicy and confirm", () => {
    const actionSchema = tools.managePermissions.meta.inputSchema.action;
    expect(actionSchema.options).toEqual(expect.arrayContaining(["setPolicy"]));
    expect(tools.managePermissions.meta.inputSchema.confirm).toBeDefined();
    expect(tools.managePermissions.meta.inputSchema.regoContent).toBeDefined();
  });

  it("validateUserRegoContent rejects empty and non-user packages", () => {
    expect(() => validateUserRegoContent("")).toThrow(/非空/);
    expect(() => validateUserRegoContent("package other\n")).toThrow(/package authz\.user/);
    expect(() => validateUserRegoContent("package authz.user\nallow if {\n")).toThrow(/花括号/);
    expect(
      validateUserRegoContent("package authz.user\n\ndefault allow := false\n"),
    ).toContain("package authz.user");
  });

  it("queryPermissions(action=listPolicy) calls describeResourcePolicyList", async () => {
    mockDescribeResourcePolicyList.mockResolvedValueOnce({
      Data: { PolicyList: [], Total: "0" },
      RequestId: "req-list-policy",
    });

    const result = await tools.queryPermissions.handler({
      action: "listPolicy",
      policyResourceType: "policy",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockDescribeResourcePolicyList).toHaveBeenCalledWith({
      resourceType: "policy",
    });
    expect(payload).toMatchObject({
      success: true,
      data: {
        action: "listPolicy",
        policies: [],
        total: "0",
        policyResourceType: "policy",
      },
    });
  });

  it("queryPermissions(action=listPolicy) marks empty list as skipped when RequestId is empty", async () => {
    mockDescribeResourcePolicyList.mockResolvedValueOnce({
      Data: { PolicyList: [], Total: "0" },
      RequestId: "",
    });

    const result = await tools.queryPermissions.handler({
      action: "listPolicy",
      policyResourceType: "policy",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.data.skipped).toBe(true);
    expect(payload.data.note).toContain("不代表");
    expect(payload.nextActions.map((item: { action: string }) => item.action)).toEqual([
      "getPolicy",
      "getPolicy",
    ]);
    expect(payload.nextActions[1].suggested_args).toEqual({ extension: true });
  });

  it("queryPermissions(action=listPolicy) does not mark a real empty result as skipped", async () => {
    mockDescribeResourcePolicyList.mockResolvedValueOnce({
      Data: { PolicyList: [], Total: "0" },
      RequestId: "req-list-policy",
    });

    const result = await tools.queryPermissions.handler({ action: "listPolicy" });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.data.skipped).toBe(false);
    expect(payload.data.note).toContain("真实查询结果为空");
    expect(payload.nextActions).toBeUndefined();
  });

  it("queryPermissions(action=listPolicy) treats a response without RequestId as a real request", async () => {
    // requestFn-based local endpoints return the gateway's raw inner response,
    // which may omit RequestId even when a real query returned policies.
    // An absent field must not be mistaken for the SDK short-circuit signal.
    mockDescribeResourcePolicyList.mockResolvedValueOnce({
      Data: {
        PolicyList: [{ Resource: "todos", Permission: "READONLY" }],
        Total: "1",
      },
    });

    const result = await tools.queryPermissions.handler({ action: "listPolicy" });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.data.skipped).toBe(false);
    expect(payload.data.policies).toHaveLength(1);
    expect(payload.nextActions).toBeUndefined();
  });

  it("queryPermissions(action=listPolicy) fails instead of reporting zero when the payload has no policy fields", async () => {
    mockDescribeResourcePolicyList.mockResolvedValueOnce({ RequestId: "req-list-policy" });

    const result = await tools.queryPermissions.handler({ action: "listPolicy" });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toMatchObject({ success: false });
    expect(payload.message).toContain("策略数据");
  });

  it("queryPermissions(action=listPolicy) reads the unwrapped response from local endpoints", async () => {
    // With CLOUDBASE_LOCAL_ENDPOINT the injected requestFn returns the gateway's inner
    // response: no `Data` wrapper, only the flat fields.
    mockDescribeResourcePolicyList.mockResolvedValueOnce({
      PolicyList: [{ Resource: "todos", Permission: "READONLY" }],
      Total: "1",
      RequestId: "req-local",
    });

    const result = await tools.queryPermissions.handler({ action: "listPolicy" });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toMatchObject({ success: true, data: { skipped: false, total: "1" } });
    expect(payload.data.policies).toHaveLength(1);
  });

  it("queryPermissions(action=getPolicy) reads authz.user.rego by default", async () => {
    mockDescribeEnvAuthzConfig.mockResolvedValueOnce({
      Item: {
        Key: "authz.user.rego",
        Value: "package authz.user\n\ndefault allow := false\n",
      },
      RequestId: "req-get-policy",
    });

    const result = await tools.queryPermissions.handler({ action: "getPolicy" });
    const payload = JSON.parse(result.content[0].text);

    expect(mockDescribeEnvAuthzConfig).toHaveBeenCalledWith({
      key: "authz.user.rego",
    });
    expect(payload).toMatchObject({
      success: true,
      data: {
        action: "getPolicy",
        key: "authz.user.rego",
        extension: false,
        rego: expect.stringContaining("package authz.user"),
      },
    });
  });

  it("queryPermissions(action=getPolicy, extension=true) reads platform extension key", async () => {
    mockDescribeEnvAuthzConfig.mockResolvedValueOnce({
      Item: {
        Key: "authz.platform.extension.rego",
        Value: "package authz.platform.extension\n",
      },
    });

    const result = await tools.queryPermissions.handler({
      action: "getPolicy",
      extension: true,
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockDescribeEnvAuthzConfig).toHaveBeenCalledWith({
      key: "authz.platform.extension.rego",
    });
    expect(payload.data.key).toBe("authz.platform.extension.rego");
    expect(payload.data.extension).toBe(true);
  });

  it("managePermissions(action=setPolicy) requires confirm=true", async () => {
    const result = await tools.managePermissions.handler({
      action: "setPolicy",
      regoContent: "package authz.user\n\ndefault allow := false\n",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(false);
    expect(payload.message).toContain("confirm=true");
    expect(mockModifyEnvAuthzConfig).not.toHaveBeenCalled();
  });

  it("managePermissions(action=setPolicy) validates Rego then calls modifyEnvAuthzConfig", async () => {
    mockModifyEnvAuthzConfig.mockResolvedValueOnce({
      AffectedRows: 1,
      RequestId: "req-set-policy",
    });

    const rego = [
      "package authz.user",
      "",
      "default allow := false",
      "",
      "allow if {",
      '  input.cloudbase.resource_type == "functions"',
      '  input.subject.auth_type == "anonymous"',
      "}",
      "",
    ].join("\n");

    const result = await tools.managePermissions.handler({
      action: "setPolicy",
      regoContent: rego,
      confirm: true,
    });
    const payload = JSON.parse(result.content[0].text);

    expect(mockModifyEnvAuthzConfig).toHaveBeenCalledWith({
      key: "authz.user.rego",
      value: rego.trim(),
    });
    expect(payload).toMatchObject({
      success: true,
      data: {
        action: "setPolicy",
        key: "authz.user.rego",
        rego: expect.stringContaining("package authz.user"),
        sideEffect: expect.stringContaining(t("permissions.setPolicySideEffect")),
      },
    });
  });

  it("managePermissions(action=setPolicy) rejects invalid Rego before API call", async () => {
    const result = await tools.managePermissions.handler({
      action: "setPolicy",
      regoContent: "package wrong\n",
      confirm: true,
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(false);
    expect(payload.message).toContain("package authz.user");
    expect(mockModifyEnvAuthzConfig).not.toHaveBeenCalled();
  });

  // PG 没有传统资源权限与角色体系：这些 action 必然被平台拒绝，
  // 就地短路并给出环境类型 + 下一步，而不是把平台英文原文透传出去。
  function usePostgresEnv() {
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        getEnvInfo: vi.fn().mockResolvedValue({
          EnvInfo: { PostgreSQL: [{ InstanceName: "pg-1" }], Meta: [] },
        }),
      },
      permission: {
        describeResourcePermission: mockDescribeResourcePermission,
        describeRoleList: mockDescribeRoleList,
        modifyResourcePermission: mockModifyResourcePermission,
      },
    });
  }

  it("queryPermissions short-circuits role actions on a PostgreSQL environment", async () => {
    usePostgresEnv();

    const payload = JSON.parse(
      (await tools.queryPermissions.handler({ action: "listRoles" })).content[0].text,
    );

    expect(payload).toMatchObject({
      success: false,
      data: { action: "listRoles", detectedCapability: "postgres" },
    });
    expect(payload.nextActions[0]).toMatchObject({
      tool: "queryPermissions",
      action: "getPolicy",
    });
    expect(mockDescribeRoleList).not.toHaveBeenCalled();
  });

  it("managePermissions short-circuits sqlDatabase on a PostgreSQL environment", async () => {
    usePostgresEnv();

    const payload = JSON.parse(
      (
        await tools.managePermissions.handler({
          action: "updateResourcePermission",
          resourceType: "sqlDatabase",
          resourceId: "t1",
          permission: "READONLY",
          confirm: true,
        })
      ).content[0].text,
    );

    expect(payload).toMatchObject({
      success: false,
      data: { resourceType: "sqlDatabase", detectedCapability: "postgres" },
    });
    expect(payload.nextActions[0]).toMatchObject({
      tool: "managePermissions",
      action: "setPolicy",
    });
    expect(mockModifyResourcePermission).not.toHaveBeenCalled();
  });

  it("keeps collection permissions working on a PostgreSQL environment", async () => {
    usePostgresEnv();

    const payload = JSON.parse(
      (
        await tools.managePermissions.handler({
          action: "updateResourcePermission",
          resourceType: "noSqlDatabase",
          resourceId: "todos",
          permission: "READONLY",
          confirm: true,
        })
      ).content[0].text,
    );

    expect(payload.success).toBe(true);
    expect(mockModifyResourcePermission).toHaveBeenCalled();
  });
});
