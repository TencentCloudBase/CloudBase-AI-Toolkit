import { defineModule } from "../types.js";

export const issue = defineModule(
  {
    queryIssuesTitle: "查询环境 Issue",
    queryIssuesDescription:
      "只读查询环境里平台检测出的 Issue。action=list 返回按规则聚合的 EnvIssueGroups、每组最多 20 条 Affected 预览和整个环境的 Summary；" +
      "action=get 只按资源级 EnvIssueId 查详情，传入规则 Code 时先用列表解析：唯一命中才取详情，多条命中返回 Candidates 由调用方选择。" +
      "Summary 描述整个环境，不受筛选和分页影响：Healthy 只有在扫描成功、Undetectable=0、全部规则都有成功覆盖且没有 OPEN/IGNORED Issue 时才为 true；" +
      "Undetectable 表示本轮无法判定的规则，不等于健康。状态只有 OPEN/IGNORED；扫描和忽略不暴露给 MCP。",
    queryIssuesAction:
      "list 查询规则组列表和摘要，get 查询单条资源级 Issue 详情",
    queryIssuesEnvId: "CloudBase 环境 ID；不传时使用已绑定环境",
    queryIssuesIssueId:
      "action=get 必填；资源级 EnvIssueId。传规则 Code 时会先按 Code 筛选列表解析",
    queryIssuesCodes: "按对外规则编码筛选，例：PG_RLS_NOT_ENABLED",
    queryIssuesCategories: "按问题分类筛选",
    queryIssuesLevels: "按严重等级筛选",
    queryIssuesSources: "按检测来源筛选",
    queryIssuesStatuses: "按处理状态筛选；不传时只返回 OPEN",
    queryIssuesLimit: "分页条数，按规则组计；默认 20，上限 200",
    queryIssuesOffset: "分页偏移，不可为负",
    queryIssueRulesTitle: "查询 Issue 规则目录",
    queryIssueRulesDescription:
      "只读查询已启用的 Issue 展示规则目录，回答平台会检查什么；不依赖某个环境已经产生 Issue。" +
      "envId 只用于校验当前用户对该环境的访问权限；不传时使用当前绑定环境。" +
      "每条规则包含 RuleId、对外 Code、分类、等级、来源、标题、判定说明、文档链接和是否可忽略。",
    queryIssueRulesEnvId: "CloudBase 环境 ID，可选；用于归属校验",
    issueIdRequired: "issueId 必填：action=get 需要资源级 EnvIssueId 或规则 Code",
    previewMissing:
      "列表计数显示唯一命中，但没有返回可用的 Affected 预览。请改用资源级 EnvIssueId 查询详情",
  },
  {
    queryIssuesTitle: "Query environment issues",
    queryIssuesDescription:
      "Read-only query for platform-detected issues in an environment. action=list returns rule-grouped EnvIssueGroups, up to 20 Affected previews per group, and a whole-environment Summary; " +
      "action=get resolves details by resource-level EnvIssueId. When a rule Code is passed, the list is queried first: the detail is fetched only on a single match, and multiple matches return Candidates for the caller to choose. " +
      "Summary always describes the whole environment, independent of filters and pagination. Healthy is true only when the last scan succeeded, Undetectable=0, every rule has successful coverage, and no OPEN/IGNORED issue remains; " +
      "Undetectable counts rules that could not be evaluated and is not health. Status is limited to OPEN/IGNORED; scan and ignore operations are not exposed through MCP.",
    queryIssuesAction:
      "list for rule groups and summary, get for one resource-level issue",
    queryIssuesEnvId: "CloudBase environment ID; defaults to the bound environment",
    queryIssuesIssueId:
      "Required for action=get. Resource-level EnvIssueId; a rule Code is resolved through the Code filter first",
    queryIssuesCodes: "Filter by external rule code, e.g. PG_RLS_NOT_ENABLED",
    queryIssuesCategories: "Filter by issue category",
    queryIssuesLevels: "Filter by severity level",
    queryIssuesSources: "Filter by detection source",
    queryIssuesStatuses: "Filter by status; defaults to OPEN only",
    queryIssuesLimit: "Page size in rule groups; default 20, max 200",
    queryIssuesOffset: "Pagination offset; must not be negative",
    queryIssueRulesTitle: "Query issue rule catalog",
    queryIssueRulesDescription:
      "Read-only catalog of enabled issue display rules, answering what the platform checks without requiring issues in an environment. " +
      "envId only authorizes the caller against that environment; when omitted, the currently bound environment is used. " +
      "Each rule carries RuleId, external Code, category, level, source, title, detection text, doc link, and ignorable flag.",
    queryIssueRulesEnvId:
      "CloudBase environment ID, optional; used for ownership authorization",
    issueIdRequired:
      "issueId is required: action=get needs a resource-level EnvIssueId or rule Code",
    previewMissing:
      "The list reports a single match but returned no usable Affected preview. Query the detail by resource-level EnvIssueId.",
  },
);
