import { beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "../i18n/index.js";
import type { ExtendedMcpServer } from "../server.js";
import { registerIssueTools } from "./issues.js";

const { mockGetEnvId, mockGetCloudBaseManager, mockCommonServiceCall } =
  vi.hoisted(() => {
    const mockCommonServiceCall = vi.fn();
    return {
      mockGetEnvId: vi.fn(async (options?: { envId?: string }) => {
        if (!options?.envId) throw new Error("envId required");
        return options.envId;
      }),
      mockGetCloudBaseManager: vi.fn(async () => ({
        currentEnvironment: () => ({
          cloudBaseContext: {
            region: "ap-shanghai",
            requestFn: ({ action, payload }: { action: string; payload: Record<string, unknown> }) =>
              mockCommonServiceCall({ Action: action, Param: payload }),
          },
        }),
      })),
      mockCommonServiceCall,
    };
  });

vi.mock("../cloudbase-manager.js", () => ({
  getCloudBaseManager: mockGetCloudBaseManager,
  getEnvId: mockGetEnvId,
}));

const GROUP = {
  GroupId: "pg.rls_disabled_public",
  RuleId: "pg.rls_disabled_public",
  Code: "PG_RLS_NOT_ENABLED",
  Category: "SECURITY",
  Level: "WARNING",
  Source: "CONFIG",
  Title: "public schema tables have RLS disabled",
  ResourceType: "pg_table",
  ResourceTypeLabel: "Table",
  ResourceCount: 2,
  Status: "OPEN",
  Resources: [
    {
      EnvIssueId: "550e8400-e29b-41d4-a716-446655440000",
      Resource: {
        Type: "pg_table",
        Id: '42:["public","orders"]',
        Name: "public.orders",
        Region: "ap-shanghai",
      },
      Status: "OPEN",
      FirstSeen: "2026-12-25T09:00:00Z",
      LastSeenAt: "2026-12-25T10:00:00Z",
    },
    {
      EnvIssueId: "550e8400-e29b-41d4-a716-446655440001",
      Resource: {
        Type: "pg_table",
        Id: '42:["public","users"]',
        Name: "public.users",
        Region: "ap-shanghai",
      },
      Status: "OPEN",
      FirstSeen: "2026-12-25T09:00:00Z",
      LastSeenAt: "2026-12-25T10:00:00Z",
    },
  ],
  HasMoreResources: false,
  FixGuide: "1. Enable RLS.",
  Actions: [
    { ActionName: "Configure Policy", ActionType: "navigation", ActionParam: '{"url":"/db/postgres/policies"}' },
    { ActionName: "View Documentation", ActionType: "anchor", ActionParam: '{"url":"https://docs.cloudbase.net/database/postgresql/data-permission#configuration-method"}' },
  ],
};

const SUMMARY = {
  Total: 1,
  ResourceCount: 2,
  Undetectable: 0,
  CheckedRules: 30,
  ScanStatus: "SUCCEEDED",
  Healthy: false,
  Partial: false,
  HighestLevel: "WARNING",
  LastCheckedAt: "2026-12-25T10:00:00Z",
  ResourceTypes: [{ Value: "pg_table", Label: "Table" }],
  Checks: [
    { RuleId: "pg.rls_disabled_public", Status: "SUCCEEDED", Reason: "", CheckedAt: "2026-12-25T10:00:00Z" },
  ],
};

const LIST_RESPONSE = {
  TotalCount: 1,
  TotalResourceCount: 2,
  Summary: SUMMARY,
  EnvIssueGroups: [GROUP],
  RequestId: "req-list",
};

function createMockServer(envId?: string) {
  const tools: Record<
    string,
    { meta: any; handler: (args: any) => Promise<any> }
  > = {};
  const server: ExtendedMcpServer = {
    cloudBaseOptions: envId ? { envId } : undefined,
    registerTool: vi.fn((name, meta, handler) => {
      tools[name] = { meta, handler };
    }),
  } as unknown as ExtendedMcpServer;

  registerIssueTools(server);
  return tools;
}

describe("issue tools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCommonServiceCall.mockResolvedValue(LIST_RESPONSE);
  });

  it("registers two read-only tools with list/get only and no manage actions", () => {
    const tools = createMockServer("env-test");

    expect(Object.keys(tools).sort()).toEqual([
      "queryIssueRules",
      "queryIssues",
    ]);
    expect(tools.queryIssues.meta.inputSchema.action.options).toEqual([
      "list",
      "group",
      "get",
    ]);
    expect(tools.queryIssues.meta.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(tools.queryIssueRules.meta.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(tools.queryIssues.meta.inputSchema).not.toHaveProperty("ignore");
    expect(tools.queryIssues.meta.inputSchema).not.toHaveProperty("ignoreDays");
  });

  it("queryIssues list maps Filters and defaults Limit to 20", async () => {
    const tools = createMockServer("env-test");

    await tools.queryIssues.handler({
      action: "list",
      codes: ["PG_RLS_NOT_ENABLED"],
      categories: ["SECURITY"],
      levels: ["WARNING"],
      sources: ["CONFIG"],
      statuses: ["OPEN"],
      offset: 5,
    });

    expect(mockGetCloudBaseManager).toHaveBeenCalledWith(
      expect.objectContaining({
        cloudBaseOptions: expect.objectContaining({ envId: "env-test" }),
        requireEnvId: true,
      }),
    );
    expect(mockCommonServiceCall).toHaveBeenCalledWith({
      Action: "DescribeEnvIssueList",
      Param: {
        EnvId: "env-test",
        Filters: [
          { Name: "Code", Values: ["PG_RLS_NOT_ENABLED"] },
          { Name: "Category", Values: ["SECURITY"] },
          { Name: "Level", Values: ["WARNING"] },
          { Name: "Source", Values: ["CONFIG"] },
          { Name: "Status", Values: ["OPEN"] },
        ],
        Limit: 20,
        Offset: 5,
      },
    });
  });

  it("queryIssues list passes an explicit limit and omits empty filters", async () => {
    const tools = createMockServer("env-test");

    await tools.queryIssues.handler({
      action: "list",
      categories: [],
      statuses: [],
      limit: 200,
    });

    expect(mockCommonServiceCall).toHaveBeenCalledWith({
      Action: "DescribeEnvIssueList",
      Param: { EnvId: "env-test", Limit: 200 },
    });
  });

  it("queryIssues list accepts offset 0 and keeps it", async () => {
    const tools = createMockServer("env-test");

    await tools.queryIssues.handler({ action: "list", offset: 0 });

    expect(mockCommonServiceCall).toHaveBeenCalledWith({
      Action: "DescribeEnvIssueList",
      Param: { EnvId: "env-test", Limit: 20, Offset: 0 },
    });
  });

  it("accepts only OPEN/IGNORED statuses and rejects EXPIRED", async () => {
    const tools = createMockServer("env-test");
    const statusSchema = tools.queryIssues.meta.inputSchema.statuses;

    expect(statusSchema.parse(["OPEN", "IGNORED"])).toEqual([
      "OPEN",
      "IGNORED",
    ]);
    expect(() => statusSchema.parse(["EXPIRED"])).toThrow();
  });

  it("queryIssues list returns EnvIssueGroups, Resources, Summary and Checks unchanged", async () => {
    const tools = createMockServer("env-test");

    const result = await tools.queryIssues.handler({ action: "list" });

    expect(result.structuredContent).toEqual(LIST_RESPONSE);
    expect(result.structuredContent.EnvIssueGroups[0].Resources).toHaveLength(2);
    expect(result.structuredContent.EnvIssueGroups[0]).toMatchObject({
      GroupId: "pg.rls_disabled_public",
      ResourceCount: 2,
      ResourceType: "pg_table",
      HasMoreResources: false,
    });
    expect(result.structuredContent.EnvIssueGroups[0].Actions).toEqual(GROUP.Actions);
    expect(t(tools.queryIssues.meta.description)).toContain("navigation");
    expect(t(tools.queryIssues.meta.description)).toContain("anchor");
    expect(t(tools.queryIssueRules.meta.description)).toContain("Link");
    expect(result.structuredContent.Summary.ResourceTypes).toEqual([{ Value: "pg_table", Label: "Table" }]);
    expect(result.structuredContent.Summary).toMatchObject({
      Total: 1,
      ResourceCount: 2,
      Undetectable: 0,
      Healthy: false,
      Partial: false,
    });
    expect(result.structuredContent.Summary.Checks).toEqual(SUMMARY.Checks);
    expect(JSON.parse(result.content[0].text)).toEqual(LIST_RESPONSE);
    expect(result.isError).toBeUndefined();
  });

  it("queryIssues list requires an environment", async () => {
    const tools = createMockServer();

    await expect(tools.queryIssues.handler({ action: "list" })).rejects.toThrow(
      "envId",
    );
    expect(mockCommonServiceCall).not.toHaveBeenCalled();
  });

  it("uses the current session environment for both tools when envId is omitted", async () => {
    const tools = createMockServer();
    mockGetEnvId.mockResolvedValueOnce("session-first");
    await tools.queryIssues.handler({ action: "list" });
    mockGetEnvId.mockResolvedValueOnce("session-switched");
    await tools.queryIssueRules.handler({});

    expect(mockGetEnvId).toHaveBeenCalledTimes(2);
    expect(mockCommonServiceCall).toHaveBeenNthCalledWith(1, {
      Action: "DescribeEnvIssueList",
      Param: { EnvId: "session-first", Limit: 20 },
    });
    expect(mockCommonServiceCall).toHaveBeenNthCalledWith(2, {
      Action: "DescribeEnvIssueRuleList",
      Param: { EnvId: "session-switched" },
    });
  });

  it("constrains category, level and source in both tool schemas", () => {
    const tools = createMockServer();
    for (const { meta } of Object.values(tools)) {
      const schema = meta.inputSchema;
      expect(schema.categories.safeParse(["SECURITY", "COST"]).success).toBe(true);
      expect(schema.levels.safeParse(["WARNING", "NOTICE"]).success).toBe(true);
      expect(schema.sources.safeParse(["METRIC", "OPERATION"]).success).toBe(true);
      expect(schema.categories.safeParse(["BILLING"]).success).toBe(false);
      expect(schema.levels.safeParse(["INFO"]).success).toBe(false);
      expect(schema.sources.safeParse(["BARAD"]).success).toBe(false);
    }
    expect(tools.queryIssues.meta.inputSchema.codes.safeParse(["FUTURE_RULE"]).success).toBe(true);
  });

  it("queryIssues get with a UUID EnvIssueId calls DescribeEnvIssue directly", async () => {
    const tools = createMockServer("env-test");
    mockCommonServiceCall.mockResolvedValueOnce({
      EnvIssue: { EnvIssueId: "550e8400-e29b-41d4-a716-446655440000" },
    });

    await tools.queryIssues.handler({
      action: "get",
      issueId: "550e8400-e29b-41d4-a716-446655440000",
    });

    expect(mockCommonServiceCall).toHaveBeenCalledTimes(1);
    expect(mockCommonServiceCall).toHaveBeenCalledWith({
      Action: "DescribeEnvIssue",
      Param: {
        EnvId: "env-test",
        EnvIssueId: "550e8400-e29b-41d4-a716-446655440000",
      },
    });
  });

  it("queryIssues group calls DescribeEnvIssueGroup by GroupId", async () => {
    const tools = createMockServer("env-test");
    mockCommonServiceCall.mockResolvedValueOnce({ Group: GROUP });

    const result = await tools.queryIssues.handler({
      action: "group",
      groupId: "pg.rls_disabled_public",
    });

    expect(mockCommonServiceCall).toHaveBeenCalledTimes(1);
    expect(mockCommonServiceCall).toHaveBeenCalledWith({
      Action: "DescribeEnvIssueGroup",
      Param: { EnvId: "env-test", GroupId: "pg.rls_disabled_public" },
    });
    expect(result.structuredContent.Group.GroupId).toBe("pg.rls_disabled_public");
  });

  it("queryIssues group requires groupId", async () => {
    const tools = createMockServer("env-test");
    const result = await tools.queryIssues.handler({ action: "group" });
    expect(result.isError).toBe(true);
    expect(result.structuredContent.code).toBe("INVALID_ARGS");
    expect(mockCommonServiceCall).not.toHaveBeenCalled();
  });

  it("queryIssues get by rule Code fetches DescribeEnvIssueGroup for the matching rule", async () => {
    const tools = createMockServer("env-test");
    mockCommonServiceCall
      .mockResolvedValueOnce(LIST_RESPONSE)
      .mockResolvedValueOnce({ Group: { ...GROUP, Resources: GROUP.Resources, HasMoreResources: false } });

    const result = await tools.queryIssues.handler({
      action: "get",
      issueId: "PG_RLS_NOT_ENABLED",
    });

    expect(mockCommonServiceCall).toHaveBeenNthCalledWith(1, {
      Action: "DescribeEnvIssueList",
      Param: {
        EnvId: "env-test",
        Filters: [
          { Name: "Code", Values: ["PG_RLS_NOT_ENABLED"] },
          { Name: "Status", Values: ["OPEN", "IGNORED"] },
        ],
        Limit: 200,
      },
    });
    expect(mockCommonServiceCall).toHaveBeenNthCalledWith(2, {
      Action: "DescribeEnvIssueGroup",
      Param: { EnvId: "env-test", GroupId: "pg.rls_disabled_public" },
    });
    expect(result.structuredContent.Group.GroupId).toBe("pg.rls_disabled_public");
  });

  it("queryIssues get returns candidates when a code matches multiple groups", async () => {
    const tools = createMockServer("env-test");
    const other = { ...GROUP, GroupId: "pg.policy_missing", RuleId: "pg.policy_missing", Code: "PG_RLS_NOT_ENABLED" };
    mockCommonServiceCall.mockReset();
    mockCommonServiceCall.mockResolvedValue({
      ...LIST_RESPONSE,
      TotalCount: 2,
      EnvIssueGroups: [GROUP, other],
    });

    const result = await tools.queryIssues.handler({
      action: "get",
      issueId: "PG_RLS_NOT_ENABLED",
    });

    expect(result.structuredContent.Resolution).toBe("ambiguous");
    expect(result.structuredContent.GroupCount).toBe(2);
    expect(result.structuredContent.Candidates.map((c: any) => c.GroupId)).toEqual([
      "pg.rls_disabled_public",
      "pg.policy_missing",
    ]);
    mockCommonServiceCall.mockReset();
    mockCommonServiceCall.mockResolvedValue(LIST_RESPONSE);
  });

  it("queryIssues get reports not_found for an unused code", async () => {
    const tools = createMockServer("env-test");
    mockCommonServiceCall
      .mockResolvedValueOnce({
        ...LIST_RESPONSE,
        EnvIssueGroups: [],
      })
      .mockRejectedValueOnce(Object.assign(new Error("The issue group was not found."), { code: "ResourceNotFound" }));

    const result = await tools.queryIssues.handler({
      action: "get",
      issueId: "UNKNOWN_CODE",
    });

    expect(result.structuredContent).toMatchObject({
      Resolution: "not_found",
      Candidates: [],
    });
    expect(result.isError).toBe(true);
    expect(mockCommonServiceCall).toHaveBeenCalledTimes(2);
  });

  it("resolves a non-pg GroupId containing a dot directly via DescribeEnvIssueGroup", async () => {
    const tools = createMockServer("env-test");
    mockCommonServiceCall.mockResolvedValueOnce({ Group: { ...GROUP, GroupId: "storage.bucket_public" } });

    const result = await tools.queryIssues.handler({
      action: "group",
      groupId: "storage.bucket_public",
    });

    expect(mockCommonServiceCall).toHaveBeenCalledTimes(1);
    expect(mockCommonServiceCall).toHaveBeenCalledWith({
      Action: "DescribeEnvIssueGroup",
      Param: { EnvId: "env-test", GroupId: "storage.bucket_public" },
    });
    expect(result.structuredContent.Group.GroupId).toBe("storage.bucket_public");
  });

  it("falls back from GroupId lookup to Code resolution only on group-not-found", async () => {
    const tools = createMockServer("env-test");
    mockCommonServiceCall
      .mockRejectedValueOnce(Object.assign(new Error("The issue group was not found."), { code: "ResourceNotFound" }))
      .mockResolvedValueOnce(LIST_RESPONSE)
      .mockResolvedValueOnce({ Group: GROUP });

    const result = await tools.queryIssues.handler({
      action: "get",
      groupId: "some.code_like",
    });

    expect(mockCommonServiceCall).toHaveBeenNthCalledWith(1, {
      Action: "DescribeEnvIssueGroup",
      Param: { EnvId: "env-test", GroupId: "some.code_like" },
    });
    expect(mockCommonServiceCall).toHaveBeenNthCalledWith(2, {
      Action: "DescribeEnvIssueList",
      Param: expect.objectContaining({ Filters: expect.arrayContaining([{ Name: "Code", Values: ["some.code_like"] }]) }),
    });
    expect(result.structuredContent.Group.GroupId).toBe("pg.rls_disabled_public");
  });

  it("does not swallow non-group-not-found errors when probing GroupId", async () => {
    const tools = createMockServer("env-test");
    mockCommonServiceCall.mockRejectedValueOnce(
      Object.assign(new Error("The environment does not exist."), { code: "ResourceNotFound" }),
    );

    await expect(
      tools.queryIssues.handler({ action: "group", groupId: "pg.rls_disabled_public" }),
    ).rejects.toThrow("The environment does not exist.");
    expect(mockCommonServiceCall).toHaveBeenCalledTimes(1);
  });

  it("queryIssues get rejects a missing issueId before any request", async () => {
    const tools = createMockServer("env-test");

    await expect(tools.queryIssues.handler({ action: "get" })).resolves.toMatchObject({
      isError: true,
      structuredContent: { code: "INVALID_ARGS", next_step: { required_params: ["groupId"] } },
    });
    expect(mockCommonServiceCall).not.toHaveBeenCalled();
  });

  it("queryIssueRules requires an environment when none is bound", async () => {
    const tools = createMockServer();

    await expect(
      tools.queryIssueRules.handler({ envId: " ", categories: ["COST"] }),
    ).rejects.toThrow();

    expect(mockCommonServiceCall).not.toHaveBeenCalled();
  });

  it("queryIssueRules uses the bound environment when envId is omitted", async () => {
    const tools = createMockServer("env-test");
    mockCommonServiceCall.mockResolvedValueOnce({
      EnvIssueRules: [],
      RequestId: "req-rules",
    });

    await tools.queryIssueRules.handler({});

    expect(mockGetCloudBaseManager).toHaveBeenCalledWith(
      expect.objectContaining({
        cloudBaseOptions: expect.objectContaining({ envId: "env-test" }),
        requireEnvId: true,
      }),
    );
    expect(mockCommonServiceCall).toHaveBeenCalledWith({
      Action: "DescribeEnvIssueRuleList",
      Param: { EnvId: "env-test" },
    });
  });

  it("queryIssueRules maps filters without Status", async () => {
    const tools = createMockServer("env-test");
    mockCommonServiceCall.mockResolvedValueOnce({ EnvIssueRules: [] });

    mockGetEnvId.mockResolvedValueOnce("env-explicit");
    await tools.queryIssueRules.handler({
      categories: ["SECURITY"],
      levels: ["WARNING"],
      sources: ["CONFIG"],
    });

    expect(mockGetEnvId).toHaveBeenCalled();

    expect(mockCommonServiceCall).toHaveBeenCalledWith({
      Action: "DescribeEnvIssueRuleList",
      Param: {
        EnvId: "env-explicit",
        Filters: [
          { Name: "Category", Values: ["SECURITY"] },
          { Name: "Level", Values: ["WARNING"] },
          { Name: "Source", Values: ["CONFIG"] },
        ],
      },
    });
  });

  it("passes service errors through to the caller", async () => {
    const tools = createMockServer("env-test");
    mockCommonServiceCall.mockRejectedValueOnce(new Error("permission denied"));

    await expect(tools.queryIssues.handler({ action: "list" })).rejects.toThrow(
      "permission denied",
    );
  });
});
