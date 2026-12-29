import { z } from "zod";
import { getCloudBaseManager, getEnvId } from "../cloudbase-manager.js";
import type { ExtendedMcpServer } from "../server.js";
import { buildJsonToolResult } from "../utils/tool-result.js";
import { assertEnvIdAllowed } from "../utils/bound-env.js";
import { runInEnvSlot } from "../utils/env-binding.js";
import { normalizeEnvIdValue } from "../utils/env-id.js";
import { errorMessageOf, resolveErrorCode, resolveRequestId } from "../utils/error-guidance.js";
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
  action: "list" | "group" | "get";
  groupId?: string;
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

type IssueResourceItem = {
  EnvIssueId?: unknown;
  Status?: unknown;
  FirstSeen?: unknown;
  LastSeenAt?: unknown;
  Resource?: { Type?: unknown; Id?: unknown; Name?: unknown; Region?: unknown };
};

type IssueGroupLike = {
  GroupId?: unknown;
  RuleId?: unknown;
  Code?: unknown;
  Title?: unknown;
  Category?: unknown;
  Level?: unknown;
  Resources?: unknown;
};

type IssueListResponse = Record<string, unknown> & { EnvIssueGroups?: unknown };

export type IssueCandidate = {
  GroupId: string;
  Code?: string;
  Title?: string;
  Category?: string;
  Level?: string;
  Status?: string;
  ResourceCount?: number;
  ResourceType?: string;
};

export type IssueCodeResolution = {
  candidates: IssueCandidate[];
  groupCount: number;
  resourceCount: number;
};

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isIssueGroupNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  const message = error instanceof Error ? error.message : String((error as { message?: unknown }).message ?? "");
  return code === "ResourceNotFound" && message.toLowerCase().includes("issue group");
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
 * Collect group-level candidates from EnvIssueGroups. GroupId equals RuleId;
 * Resources[] is a preview (up to 20 items) so per-resource counting must use
 * ResourceCount rather than Resources.length.
 */
export function collectIssueCandidates(
  listResponse: IssueListResponse,
): IssueCandidate[] {
  const groups = Array.isArray(listResponse.EnvIssueGroups)
    ? (listResponse.EnvIssueGroups as IssueGroupLike[])
    : [];

  const candidates: IssueCandidate[] = [];
  for (const group of groups) {
    const groupId = stringField(group?.GroupId) ?? stringField(group?.RuleId);
    if (!groupId) {
      continue;
    }
    candidates.push({
      GroupId: groupId,
      Code: stringField(group.Code),
      Title: stringField(group.Title),
      Category: stringField(group.Category),
      Level: stringField(group.Level),
      ResourceCount: typeof (group as { ResourceCount?: unknown }).ResourceCount === "number"
        ? (group as { ResourceCount: number }).ResourceCount
        : undefined,
      ResourceType: stringField((group as { ResourceType?: unknown }).ResourceType),
    });
  }
  return candidates;
}

export function resolveIssueCode(listResponse: IssueListResponse): IssueCodeResolution {
  const groups = Array.isArray(listResponse.EnvIssueGroups)
    ? (listResponse.EnvIssueGroups as Array<IssueGroupLike & { ResourceCount?: unknown }>)
    : [];
  let resourceCount = 0;
  for (const group of groups) {
    resourceCount += typeof group?.ResourceCount === "number" ? group.ResourceCount : 0;
  }
  return {
    candidates: collectIssueCandidates(listResponse),
    groupCount: groups.length,
    resourceCount,
  };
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

  // Issue handlers run in a fresh env slot so concurrent calls on a shared transport slot
  // cannot read or overwrite each other's requestedEnvId via getEnvId/getCloudBaseManager.
  async function resolveIssueEnvId(requested: string | undefined): Promise<string> {
    const trimmed = normalizeEnvIdValue(requested);
    if (trimmed) {
      assertEnvIdAllowed(trimmed, cloudBaseOptions);
      return trimmed;
    }
    return getEnvId(cloudBaseOptions);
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
    try {
      const result = await manager.commonService(TCB_SERVICE, TCB_VERSION).call({
        Action: action,
        Param: { EnvId: envId, ...param },
      });
      return result as Record<string, unknown>;
    } catch (error) {
      // Convert upstream API failures into structured tool errors (code + message + requestId).
      // Throw so isError=true is set without relying on success:false shaping.
      const code = resolveErrorCode(error) || "InternalError";
      const requestId = resolveRequestId(error);
      throw Object.assign(new Error(errorMessageOf(error)), {
        code,
        ...(requestId ? { requestId } : {}),
        cause: error,
      });
    }
  };

  server.registerTool?.(
    "queryIssues",
    {
      title: "issue.queryIssuesTitle",
      description: "issue.queryIssuesDescription",
      inputSchema: {
        action: z.enum(["list", "group", "get"]).describe("issue.queryIssuesAction"),
        groupId: z.string().optional().describe("issue.queryIssuesGroupId"),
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
    (input: IssueToolInput) => runInEnvSlot(async () => {
      const envId = await resolveIssueEnvId(input.envId);
      if (input.action === "list") {
        const filters = buildIssueFilters(input);
        const result = await callIssueApi(envId, "DescribeEnvIssueList", {
          ...(filters.length > 0 ? { Filters: filters } : {}),
          Limit: input.limit ?? 20,
          ...(input.offset !== undefined ? { Offset: input.offset } : {}),
        });
        return toolResult(result);
      }

      // action=group: describe one rule group (GroupId = RuleId) with all resources.
      if (input.action === "group") {
        const groupId = (input.groupId ?? input.issueId)?.trim();
        if (!groupId) {
          return toolResult({
            success: false,
            code: "INVALID_ARGS",
            message: t("issue.groupIdRequired"),
            next_step: { tool: "queryIssues", action: "list", suggested_args: { action: "list", envId } },
          }, { isError: true });
        }
        return fetchGroupDetailByTarget(envId, groupId);
      }

      // action=get: prefer group-level lookup by GroupId/RuleId/Code; accept a
      // UUID EnvIssueId for single-resource detail via DescribeEnvIssue.
      const groupStep = {
        tool: "queryIssues",
        action: "group",
        required_params: ["groupId"],
        suggested_args: { action: "group", envId },
      };
      const requestedId = (input.groupId ?? input.issueId)?.trim();
      if (!requestedId) {
        return toolResult({
          success: false,
          code: "INVALID_ARGS",
          message: t("issue.issueIdRequired"),
          next_step: groupStep,
        }, { isError: true });
      }

      if (UUID_PATTERN.test(requestedId)) {
        const detail = await callIssueApi(envId, "DescribeEnvIssue", {
          EnvIssueId: requestedId,
        });
        return toolResult(detail);
      }

      return fetchGroupDetailByTarget(envId, requestedId);
    }),
  );

  async function fetchGroupDetailByTarget(envId: string, target: string): Promise<ReturnType<typeof toolResult>> {
    if (target.includes(".")) {
      try {
        const detail = await callIssueApi(envId, "DescribeEnvIssueGroup", { GroupId: target });
        return toolResult(detail);
      } catch (error) {
        if (!isIssueGroupNotFoundError(error)) {
          throw error;
        }
      }
    }

    const resolved = await resolveGroupByCodeOrId(envId, target);
    if ("groupId" in resolved) {
      const detail = await callIssueApi(envId, "DescribeEnvIssueGroup", {
        GroupId: resolved.groupId,
      });
      return toolResult(detail);
    }

    const notFound = (resolved.error.structuredContent as { Resolution?: string } | undefined)?.Resolution === "not_found";
    if (notFound && !target.includes(".")) {
      try {
        const detail = await callIssueApi(envId, "DescribeEnvIssueGroup", { GroupId: target });
        return toolResult(detail);
      } catch (error) {
        if (!isIssueGroupNotFoundError(error)) {
          throw error;
        }
      }
    }
    return resolved.error;
  }

  async function resolveGroupByCodeOrId(envId: string, target: string): Promise<{ groupId: string } | { error: ReturnType<typeof toolResult> }> {
    const listResult = (await callIssueApi(envId, "DescribeEnvIssueList", {
      Filters: [
        { Name: "Code", Values: [target] },
        { Name: "Status", Values: ["OPEN", "IGNORED"] },
      ],
      Limit: 200,
    })) as IssueListResponse;
    const { candidates, groupCount } = resolveIssueCode(listResult);
    if (groupCount === 0) {
      return {
        error: toolResult(
          {
            Resolution: "not_found",
            Code: target,
            Candidates: [],
            next_step: { tool: "queryIssues", action: "list", suggested_args: { action: "list", envId, statuses: ["OPEN", "IGNORED"] } },
          },
          { isError: true },
        ),
      };
    }
    if (groupCount > 1) {
      return {
        error: toolResult({
          Resolution: "ambiguous",
          Code: target,
          GroupCount: groupCount,
          next_step: { tool: "queryIssues", action: "group", required_params: ["groupId"] },
          Candidates: candidates,
        }),
      };
    }
    const unique = candidates[0];
    if (!unique) {
      return {
        error: toolResult(
          {
            Resolution: "preview_missing",
            Code: target,
            Message: t("issue.previewMissing"),
          },
          { isError: true },
        ),
      };
    }
    return { groupId: unique.GroupId };
  }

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
    (input: IssueRuleToolInput) => runInEnvSlot(async () => {
      const envId = await resolveIssueEnvId(input.envId);
      const filters = buildIssueFilters(input);
      const result = await callIssueApi(envId, "DescribeEnvIssueRuleList", {
        ...(filters.length > 0 ? { Filters: filters } : {}),
      });
      return toolResult(result);
    }),
  );
}
