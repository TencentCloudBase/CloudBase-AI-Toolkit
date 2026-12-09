import { z } from "zod";
import { getCloudBaseManager, getEnvId } from "../cloudbase-manager.js";
import type { ExtendedMcpServer } from "../server.js";
import { buildJsonToolResult } from "../utils/tool-result.js";
import { runWithEnvSlot } from "../utils/env-binding.js";
import { normalizeEnvIdValue } from "../utils/env-id.js";
import { t } from "../i18n/index.js";

const CATEGORY = "issue";
const TCB_SERVICE = "tcb";
const TCB_VERSION = "2018-06-08";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const issueFilterSchema = {
  envId: z.string().optional().describe("env.schema.toolEnvId"),
  categories: z.array(z.enum(["SECURITY", "PERFORMANCE", "RELIABILITY", "COST"]))
    .optional().describe("issue.queryIssuesCategories"),
  levels: z.array(z.enum(["CRITICAL", "WARNING", "SUGGESTION", "NOTICE"]))
    .optional().describe("issue.queryIssuesLevels"),
  sources: z.array(z.enum(["CONFIG", "METRIC", "LOG", "OPERATION"]))
    .optional().describe("issue.queryIssuesSources"),
};

type IssueRuleToolInput = z.infer<z.ZodObject<typeof issueFilterSchema>>;

type IssueToolInput = IssueRuleToolInput & {
  action: "list" | "get";
  issueId?: string;
  codes?: string[];
  statuses?: IssueStatus[];
  limit?: number;
  offset?: number;
};

type IssueStatus = "OPEN" | "IGNORED";

type IssueFilterName = "Category" | "Level" | "Source" | "Status" | "Code";

type IssueFilter = {
  Name: IssueFilterName;
  Values: string[];
};

type IssueAffected = {
  EnvIssueId?: unknown;
  Status?: unknown;
  Resource?: { Type?: unknown; Id?: unknown; Name?: unknown; Region?: unknown };
};

type IssueGroupLike = {
  Code?: unknown;
  Title?: unknown;
  Category?: unknown;
  Level?: unknown;
  Affected?: unknown;
};

type IssueListResponse = Record<string, unknown> & { EnvIssueGroups?: unknown };

export type IssueCandidate = {
  EnvIssueId: string;
  Code?: string;
  Title?: string;
  Category?: string;
  Level?: string;
  Status?: string;
  Resource?: Record<string, unknown>;
};

export type IssueCodeResolution = {
  candidates: IssueCandidate[];
  affectedCount: number;
};

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function buildIssueFilters(input: {
  codes?: string[];
  categories?: string[];
  levels?: string[];
  sources?: string[];
  statuses?: string[];
}): IssueFilter[] {
  const filters: IssueFilter[] = [];
  if (input.codes?.length) {
    filters.push({ Name: "Code", Values: input.codes });
  }
  if (input.categories?.length) {
    filters.push({ Name: "Category", Values: input.categories });
  }
  if (input.levels?.length) {
    filters.push({ Name: "Level", Values: input.levels });
  }
  if (input.sources?.length) {
    filters.push({ Name: "Source", Values: input.sources });
  }
  if (input.statuses?.length) {
    filters.push({ Name: "Status", Values: input.statuses });
  }
  return filters;
}

/**
 * Detail only accepts the resource-level EnvIssueId. A code can match many
 * resources, so candidates are returned instead of silently picking one.
 */
export function collectIssueCandidates(
  listResponse: IssueListResponse,
): IssueCandidate[] {
  const groups = Array.isArray(listResponse.EnvIssueGroups)
    ? (listResponse.EnvIssueGroups as IssueGroupLike[])
    : [];

  const candidates: IssueCandidate[] = [];
  for (const group of groups) {
    const affected = Array.isArray(group?.Affected)
      ? (group.Affected as IssueAffected[])
      : [];
    for (const item of affected) {
      const issueId = stringField(item?.EnvIssueId);
      if (!issueId) {
        continue;
      }
      candidates.push({
        EnvIssueId: issueId,
        Code: stringField(group.Code),
        Title: stringField(group.Title),
        Category: stringField(group.Category),
        Level: stringField(group.Level),
        Status: stringField(item.Status),
        Resource:
          item.Resource && typeof item.Resource === "object"
            ? (item.Resource as Record<string, unknown>)
            : undefined,
      });
    }
  }
  return candidates;
}

/**
 * Affected[] is capped per group, so uniqueness must come from AffectedCount.
 * A group with 21 resources still shows one preview page; treating that preview
 * as a unique match would silently pick an arbitrary resource.
 */
export function resolveIssueCode(
  listResponse: IssueListResponse,
): IssueCodeResolution {
  const groups = Array.isArray(listResponse.EnvIssueGroups)
    ? (listResponse.EnvIssueGroups as Array<
        IssueGroupLike & { AffectedCount?: unknown }
      >)
    : [];
  const affectedCount = groups.reduce((total, group) => {
    const count =
      typeof group?.AffectedCount === "number" ? group.AffectedCount : 0;
    return total + count;
  }, 0);
  return { candidates: collectIssueCandidates(listResponse), affectedCount };
}

function toolResult(
  payload: Record<string, unknown>,
  options?: { isError?: boolean },
) {
  return {
    ...buildJsonToolResult(payload),
    structuredContent: payload,
    ...(options?.isError ? { isError: true as const } : {}),
  };
}

export function registerIssueTools(server: ExtendedMcpServer) {
  const cloudBaseOptions = server.cloudBaseOptions;

  // The transport can share its environment slot across overlapping calls.
  function withIssueEnv<T>(requested: string | undefined, call: (envId: string) => Promise<T>) {
    return runWithEnvSlot({ binding: null, requestedEnvId: normalizeEnvIdValue(requested) }, async () =>
      call(await getEnvId({ ...cloudBaseOptions })),
    );
  }

  const callIssueApi = async (
    envId: string,
    action: string,
    param: Record<string, unknown>,
  ) => {
    const manager = await getCloudBaseManager({
      cloudBaseOptions: { ...cloudBaseOptions, envId },
      requireEnvId: true,
      mcpServer: server,
    });
    const result = await manager.commonService(TCB_SERVICE, TCB_VERSION).call({
      Action: action,
      Param: { EnvId: envId, ...param },
    });
    return result as Record<string, unknown>;
  };

  server.registerTool?.(
    "queryIssues",
    {
      title: "issue.queryIssuesTitle",
      description: "issue.queryIssuesDescription",
      inputSchema: {
        action: z.enum(["list", "get"]).describe("issue.queryIssuesAction"),
        issueId: z.string().optional().describe("issue.queryIssuesIssueId"),
        codes: z
          .array(z.string())
          .optional()
          .describe("issue.queryIssuesCodes"),
        ...issueFilterSchema,
        statuses: z
          .array(z.enum(["OPEN", "IGNORED"]))
          .optional()
          .describe("issue.queryIssuesStatuses"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe("issue.queryIssuesLimit"),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("issue.queryIssuesOffset"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
        category: CATEGORY,
      },
    },
    (input: IssueToolInput) => withIssueEnv(input.envId, async (envId) => {

      if (input.action === "list") {
        const filters = buildIssueFilters(input);
        const result = await callIssueApi(envId, "DescribeEnvIssueList", {
          ...(filters.length > 0 ? { Filters: filters } : {}),
          Limit: input.limit ?? 20,
          ...(input.offset !== undefined ? { Offset: input.offset } : {}),
        });
        return toolResult(result);
      }

      const detailStep = {
        tool: "queryIssues",
        action: "get",
        required_params: ["issueId"],
        suggested_args: { action: "get", envId },
      };
      const requestedId = input.issueId?.trim();
      if (!requestedId) {
        return toolResult({
          success: false,
          code: "ISSUE_ID_REQUIRED",
          message: t("issue.issueIdRequired"),
          next_step: detailStep,
        }, { isError: true });
      }

      let issueId = requestedId;
      if (!UUID_PATTERN.test(requestedId)) {
        const listResult = (await callIssueApi(envId, "DescribeEnvIssueList", {
          Filters: [
            { Name: "Code", Values: [requestedId] },
            { Name: "Status", Values: ["OPEN", "IGNORED"] },
          ],
          Limit: 200,
        })) as IssueListResponse;
        const { candidates, affectedCount } = resolveIssueCode(listResult);
        if (affectedCount === 0) {
          return toolResult(
            {
              Resolution: "not_found",
              Code: requestedId,
              Candidates: [],
              next_step: { tool: "queryIssues", action: "list", suggested_args: { action: "list", envId, statuses: ["OPEN", "IGNORED"] } },
            },
            { isError: true },
          );
        }
        if (affectedCount > 1) {
          return toolResult({
            Resolution: "ambiguous",
            Code: requestedId,
            CandidateCount: affectedCount,
            next_step: detailStep,
            Candidates: candidates,
          });
        }
        const unique = candidates[0];
        if (!unique) {
          return toolResult(
            {
              Resolution: "preview_missing",
              Code: requestedId,
              Message: t("issue.previewMissing"),
              next_step: detailStep,
            },
            { isError: true },
          );
        }
        issueId = unique.EnvIssueId;
      }

      const detail = await callIssueApi(envId, "DescribeEnvIssue", {
        EnvIssueId: issueId,
      });
      return toolResult(detail);
    }),
  );

  server.registerTool?.(
    "queryIssueRules",
    {
      title: "issue.queryIssueRulesTitle",
      description: "issue.queryIssueRulesDescription",
      inputSchema: {
        ...issueFilterSchema,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
        category: CATEGORY,
      },
    },
    (input: IssueRuleToolInput) => withIssueEnv(input.envId, async (envId) => {
      const filters = buildIssueFilters(input);
      const result = await callIssueApi(envId, "DescribeEnvIssueRuleList", {
        ...(filters.length > 0 ? { Filters: filters } : {}),
      });
      return toolResult(result);
    }),
  );
}
