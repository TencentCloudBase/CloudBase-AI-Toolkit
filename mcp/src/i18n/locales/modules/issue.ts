import { defineModule } from "../types.js";

export const issue = defineModule(
  {
    queryIssuesTitle: "查询环境 Issue",
    queryIssuesDescription:
      "只读查询环境里平台检测出的 Issue（按“规则 × 环境”聚合，GroupId = RuleId）。需在 MCP 配置里显式启用可选 issue 插件（不在默认插件列表中）。" +
      "action=list 返回按规则聚合的 EnvIssueGroups（每组 Resources 最多 20 条预览，ResourceCount 为全量资源数）、筛选后跨页去重的 Summary.ResourceTypes 与扫描摘要 Summary（Summary.LastCheckedAt 为最近一次真实落库扫描完成的时间，从未有可信结果落库时省略）；" +
      "action=group 按 GroupId（RuleId）调用 DescribeEnvIssueGroup 返回该组全量 Resources、Markdown 的 Description/FixGuide、ResourceType/ResourceTypeLabel、Status/IgnoredUntil 与跳转 Actions（ActionType 为 navigation 或 anchor；解析 ActionParam.url：以 https:// 开头的公网链接可直接给用户，以 / 开头的是控制台相对路由，需拼成 https://tcb.cloud.tencent.com/dev?envId=<envId>#<url> 给用户（国际站用 https://tcb.tencentcloud.com/dev），不要在服务端把相对路由当公网页面抓取）；" +
      "action=get 兼容按 GroupId、RuleId、规则 Code 或单资源 UUID（EnvIssueId）查询。" +
      "整组忽略语义：组 Status 为 OPEN 或 IGNORED，整组忽略会影响同规则下全部资源（Status=IGNORED）。资源类型收敛为 pg_table、pg_view、pg_function、pg_policy、pg_instance、storage_bucket、pg_extension 七种。" +
      "Summary 描述整个环境，Healthy 只有在 SUCCEEDED 且 Undetectable=0、全部适用规则本轮已覆盖、HiddenIssueCount=0 且没有任何事项组（含 IGNORED）时才为 true；Summary.ScanStatus 为 SUCCEEDED/PARTIAL/FAILED，为 NOT_APPLICABLE 表示环境无 PostgreSQL（旧版事项中心适用），为空字符串表示有 PG 但从未扫描；Partial=true 或 LastCheckedAt 非空而 Checks[].CheckedAt < LastCheckedAt 表示部分规则本轮未扫完（旧 Issue 被保留）。" +
      "扫描（RunEnvIssueScan）与整组忽略（IgnoreEnvIssue）不暴露给 MCP，避免模型自动触发扫描或隐藏风险。",
    queryIssuesAction:
      "list 查询规则组列表与摘要；group 查询指定规则组的全部资源详情（推荐）；get 按 GroupId/RuleId/Code/UUID 查询详情",
    queryIssuesGroupId:
      "action=group 或 get 时使用的规则组 ID（GroupId = RuleId，例如 pg.rls_disabled_public）；也可传规则 Code 解析",
    queryIssuesIssueId:
      "action=get 时兼容使用的标识：GroupId（RuleId）、规则 Code，或单条资源级 UUID（EnvIssueId，走 DescribeEnvIssue）",
    queryIssuesCodes: "按对外规则编码筛选，例：PG_RLS_NOT_ENABLED",
    queryIssuesCategories: "按问题分类筛选",
    queryIssuesLevels: "按严重等级筛选",
    queryIssuesSources: "按检测来源筛选",
    queryIssuesStatuses: "按处理状态筛选（OPEN 或 IGNORED）；不传时只返回 OPEN",
    queryIssuesLimit: "分页条数，按规则组计；默认 20，上限 200",
    queryIssuesOffset: "分页偏移，不可为负",
    queryIssueRulesTitle: "查询 Issue 规则目录",
    queryIssueRulesDescription:
      "只读查询已注册的 Issue 展示规则目录，回答平台会检查什么；不触发扫描，也不要求环境已经产生 Issue。需在 MCP 配置里显式启用可选 issue 插件。查询环境中的实际命中组请使用 queryIssues(action=list)。" +
      "envId 只用于校验当前用户对该环境的访问权限；不传时使用当前绑定环境。" +
      "每条规则包含 RuleId、Code、Category、Level、Source、Module、Title、Brief、Description 和 FixGuide（Markdown）、Detection、DocLink（公网文档 URL）、Link（云侧控制台相对路由，仅浏览器控制台可用）与 IsIgnorable。" +
      "DocLink 可直接作为公网链接给用户；Link 以 / 开头（如 /db/postgres/policies），不是完整 URL，给用户的可点击链接需拼成 https://tcb.cloud.tencent.com/dev?envId=<envId>#<Link>（国际站用 https://tcb.tencentcloud.com/dev），模型不要直接抓取 Link 本身。",
    issueIdRequired: "issueId 或 groupId 必填：传 GroupId（RuleId）、规则 Code 或资源级 UUID（EnvIssueId）",
    groupIdRequired: "groupId 必填：action=group 需要 GroupId（RuleId）或规则 Code",
    previewMissing:
      "列表计数显示唯一命中组，但没有返回可用的组信息。请直接传 GroupId（RuleId）查询",
  },
  {
    queryIssuesTitle: "Query environment issues",
    queryIssuesDescription:
      "Read-only query for platform-detected issues aggregated by (rule, environment) where GroupId = RuleId. Requires explicitly enabling the optional issue plugin in MCP config (not in the default plugin list). " +
      "action=list returns rule-grouped EnvIssueGroups (up to 20 Resources preview items per group; ResourceCount is the full resource count), Summary.ResourceTypes (deduplicated across pages for the active filter), and Summary (Summary.LastCheckedAt is the last committed scan completion time, omitted before any trustworthy scan commits). " +
      "action=group calls DescribeEnvIssueGroup by GroupId (RuleId) and returns all Resources, Markdown Description/FixGuide, ResourceType/ResourceTypeLabel, Status/IgnoredUntil and Actions (ActionType is navigation or anchor; parse ActionParam.url: https:// public URLs can be given to the user directly, while urls starting with / are console relative routes - build https://tcb.cloud.tencent.com/dev?envId=<envId>#<url> for the user, or https://tcb.tencentcloud.com/dev on the international site; never fetch relative routes as public pages yourself). " +
      "action=get also accepts a GroupId, RuleId, rule Code, or a single-resource UUID (EnvIssueId). " +
      "Group-level ignore applies to all resources of that rule (Status=IGNORED). Resource types are limited to pg_table, pg_view, pg_function, pg_policy, pg_instance, storage_bucket and pg_extension. " +
      "Summary describes the environment: Healthy is true only when ScanStatus is SUCCEEDED with Undetectable=0, all applicable rules were covered in this run, HiddenIssueCount=0, and no issue groups exist (ignored groups also prevent Healthy). Summary.ScanStatus is SUCCEEDED/PARTIAL/FAILED; NOT_APPLICABLE means the environment has no PostgreSQL (legacy backlog applies); an empty string means it has PostgreSQL but has never been scanned. Partial=true, or non-empty LastCheckedAt with Checks[].CheckedAt < LastCheckedAt, indicates rules not finished in the latest run (old issues are kept). " +
      "RunEnvIssueScan and IgnoreEnvIssue are not exposed through MCP so models cannot trigger scans or hide findings.",
    queryIssuesAction:
      "list for rule groups and summary; group for full detail of one rule group (recommended); get by GroupId, RuleId, Code or UUID",
    queryIssuesGroupId:
      "Rule group ID (GroupId = RuleId, e.g. pg.rls_disabled_public) for action=group/get; a rule Code is also accepted",
    queryIssuesIssueId:
      "For action=get: GroupId (RuleId), rule Code, or a single-resource UUID (EnvIssueId, which calls DescribeEnvIssue)",
    queryIssuesCodes: "Filter by external rule code, e.g. PG_RLS_NOT_ENABLED",
    queryIssuesCategories: "Filter by issue category",
    queryIssuesLevels: "Filter by severity level",
    queryIssuesSources: "Filter by detection source",
    queryIssuesStatuses: "Filter by status (OPEN or IGNORED); defaults to OPEN only",
    queryIssuesLimit: "Page size in rule groups; default 20, max 200",
    queryIssuesOffset: "Pagination offset; must not be negative",
    queryIssueRulesTitle: "Query issue rule catalog",
    queryIssueRulesDescription:
      "Read-only catalog of registered issue rules. Does not trigger scans or require existing issues. Requires explicitly enabling the optional issue plugin in MCP config. Use queryIssues(action=list) for findings in an environment. " +
      "envId only authorizes the caller against that environment; when omitted, the currently bound environment is used. " +
      "Each rule includes RuleId, Code, Category, Level, Source, Module, Title, Brief, Markdown Description and FixGuide, Detection, public DocLink, web-console relative route Link, and IsIgnorable. " +
      "DocLink is a public URL safe to give users directly. Link starts with / (e.g. /db/postgres/policies) and is not a full URL; to give users a clickable link, build https://tcb.cloud.tencent.com/dev?envId=<envId>#<Link> (use https://tcb.tencentcloud.com/dev for the international site). Do not fetch Link itself as a public URL.",
    issueIdRequired:
      "issueId or groupId is required: pass GroupId (RuleId), a rule Code, or a resource-level UUID (EnvIssueId)",
    groupIdRequired: "groupId is required for action=group: pass GroupId (RuleId) or a rule Code",
    previewMissing:
      "The list reported a matching group without usable group data. Query directly with GroupId (RuleId).",
  },
);
