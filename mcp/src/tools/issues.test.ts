import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtendedMcpServer } from "../server.js";
import { registerIssueTools } from "./issues.js";

const { mockGetEnvId, mockGetCloudBaseManager, mockCommonServiceCall, mockCommonService } =
  vi.hoisted(() => {
    const mockCommonServiceCall = vi.fn();
    const mockCommonService = vi.fn(() => ({ call: mockCommonServiceCall }));
    return {
      mockGetEnvId: vi.fn(async (options?: { envId?: string }) => {
        if (!options?.envId) throw new Error("envId required");
        return options.envId;
      }),
      mockGetCloudBaseManager: vi.fn(async () => ({
        commonService: mockCommonService,
      })),
      mockCommonServiceCall,
      mockCommonService,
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
  AffectedCount: 2,
  OpenCount: 2,
  Affected: [
    {
      EnvIssueId: "550e8400-e29b-41d4-a716-446655440000",
      Resource: {
        Type: "postgres_table",
        Id: "42:public.orders",
        Name: "orders",
        Region: "ap-shanghai",
      },
      Status: "OPEN",
    },
    {
      EnvIssueId: "550e8400-e29b-41d4-a716-446655440001",
      Resource: {
        Type: "postgres_table",
        Id: "42:public.users",
        Name: "users",
        Region: "ap-shanghai",
      },
      Status: "OPEN",
    },
  ],
  HasMoreAffected: false,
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
  LastCheckedAt: "2026-11-23T02:00:00Z",
  CategoryCounts: { SECURITY: 1 },
  Checks: [
    { RuleId: "pg.rls_disabled_public", Status: "SUCCEEDED", Reason: "" },
  ],
};

const LIST_RESPONSE = {
  TotalCount: 1,
  TotalEnvIssueCount: 2,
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
    expect(mockCommonService).toHaveBeenCalledWith("tcb", "2018-06-08");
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

  it("queryIssues list returns EnvIssueGroups, Affected, Summary and Checks unchanged", async () => {
    const tools = createMockServer("env-test");

    const result = await tools.queryIssues.handler({ action: "list" });

    expect(result.structuredContent).toEqual(LIST_RESPONSE);
    expect(result.structuredContent.EnvIssueGroups[0].Affected).toHaveLength(2);
    expect(result.structuredContent.EnvIssueGroups[0]).toMatchObject({
      AffectedCount: 2,
      OpenCount: 2,
      HasMoreAffected: false,
    });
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

  it("queryIssues get resolves a unique code through the list and then fetches detail", async () => {
    const tools = createMockServer("env-test");
    const singleCandidateResponse = {
      ...LIST_RESPONSE,
      EnvIssueGroups: [
        { ...GROUP, AffectedCount: 1, Affected: [GROUP.Affected[0]] },
      ],
    };
    mockCommonServiceCall
      .mockResolvedValueOnce(singleCandidateResponse)
      .mockResolvedValueOnce({ EnvIssue: { EnvIssueId: GROUP.Affected[0].EnvIssueId } });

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
      Action: "DescribeEnvIssue",
      Param: { EnvId: "env-test", EnvIssueId: GROUP.Affected[0].EnvIssueId },
    });
    expect(result.structuredContent.EnvIssue.EnvIssueId).toBe(
      GROUP.Affected[0].EnvIssueId,
    );
  });

  it("queryIssues get returns candidates for an ambiguous code without guessing detail", async () => {
    const tools = createMockServer("env-test");
    mockCommonServiceCall.mockResolvedValueOnce(LIST_RESPONSE);

    const result = await tools.queryIssues.handler({
      action: "get",
      issueId: "PG_RLS_NOT_ENABLED",
    });

    expect(mockCommonServiceCall).toHaveBeenCalledTimes(1);
    expect(mockCommonServiceCall).toHaveBeenCalledWith({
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
    expect(result.structuredContent.Resolution).toBe("ambiguous");
    expect(result.structuredContent.CandidateCount).toBe(2);
    expect(result.structuredContent.next_step).toMatchObject({ action: "get", required_params: ["issueId"] });
    expect(result.structuredContent.Candidates[0]).toMatchObject({
      EnvIssueId: GROUP.Affected[0].EnvIssueId,
      Code: "PG_RLS_NOT_ENABLED",
      Resource: GROUP.Affected[0].Resource,
    });
    expect(result.isError).toBeUndefined();
  });

  it("queryIssues get treats a truncated Affected preview as ambiguous via AffectedCount", async () => {
    const tools = createMockServer("env-test");
    mockCommonServiceCall.mockResolvedValueOnce({
      ...LIST_RESPONSE,
      EnvIssueGroups: [{ ...GROUP, AffectedCount: 21, HasMoreAffected: true }],
    });

    const result = await tools.queryIssues.handler({
      action: "get",
      issueId: "PG_RLS_NOT_ENABLED",
    });

    expect(mockCommonServiceCall).toHaveBeenCalledTimes(1);
    expect(result.structuredContent).toMatchObject({
      Resolution: "ambiguous",
      CandidateCount: 21,
    });
    expect(result.structuredContent.Candidates).toHaveLength(2);
  });

  it("queryIssues get reports not_found for an unused code", async () => {
    const tools = createMockServer("env-test");
    mockCommonServiceCall.mockResolvedValueOnce({
      ...LIST_RESPONSE,
      EnvIssueGroups: [],
    });

    const result = await tools.queryIssues.handler({
      action: "get",
      issueId: "UNKNOWN_CODE",
    });

    expect(result.structuredContent).toMatchObject({
      Resolution: "not_found",
      Candidates: [],
    });
    expect(result.isError).toBe(true);
  });

  it("queryIssues get rejects a missing issueId before any request", async () => {
    const tools = createMockServer("env-test");

    await expect(tools.queryIssues.handler({ action: "get" })).resolves.toMatchObject({
      isError: true,
      structuredContent: { code: "ISSUE_ID_REQUIRED", next_step: { required_params: ["issueId"] } },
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
