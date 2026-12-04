import { AuthSupervisor } from "@cloudbase/toolbox";
import { z } from "zod";
import {
  buildAuthConfigSummary,
  buildDeviceAuthChallengePayload,
  buildDeviceLoginOptions,
  buildVerificationUriComplete,
  buildWebLoginOptions,
  ensureLogin,
  getAuthConfigValidationError,
  getAuthProgressState,
  getCloudBaseApiKeyFromEnv,
  getCredentialBinding,
  getCredentialSource,
  isEnvCredentialRemovableByLogout,
  logout,
  peekLoginState,
  rejectAuthProgressState,
  resolveAuthOptions,
  resolveAuthProgressState,
  setPendingAuthProgressState,
  type AuthOptions,
  type DeviceFlowAuthInfo,
} from "../auth.js";
import { isCredentialExpiredError, isCredentialScopeLimitedError, resolveErrorCode } from "../utils/error-guidance.js";
import {
  envManager,
  getCachedEnvId,
  getCloudBaseManager,
  listAvailableEnvCandidates,
  logCloudBaseResult,
  probeApiKeyCamCapability,
  resetCloudBaseManagerCache,
  resolveEnvCandidateByEnvId,
  type EnvCandidate,
} from "../cloudbase-manager.js";
import type { ExtendedMcpServer } from "../server-contract.js";
import { debug } from "../utils/logger.js";
import {
  getConsoleDevUrl,
  normalizeSite,
  resolveApiKeyExchangeRegion,
  resolveSiteAndRegion,
  TCB_QUERY_REGIONS,
} from "../utils/site-map.js";
import { readProjectEnvId, writeProjectConfig } from "../utils/project-config.js";
import { buildDescribeEnvsFilter } from "../utils/describe-envs-query.js";
import { normalizeLang, setPanelLang, t, type Lang } from "../i18n/index.js";
import {
  buildAuthNextStep,
  buildJsonToolResult,
  buildTextErrorResult,
  toolPayloadErrorToResult,
} from "../utils/tool-result.js";
import {
  flattenHttpServiceRoutes,
  isDomainPathReachableViaGateway,
} from "../utils/gateway-access-urls.js";
import { resolveEnvConsoleUrl, resolveEnvPurchaseUrl } from "../utils/console-links.js";
import { normalizeEnvIdValue } from "../utils/env-id.js";
import {
  buildEnvCreditsPayload,
  buildEnvMetricsPayload,
  buildReceiptDailyTotals,
  isBillingExpired,
  pickCreditsBilling,
  resolveIsolatedDaysLeft,
  summarizeUsageDetail,
  trimUsageForReceipt,
  type CreditsBillingLike,
} from "./env-credits-payload.js";
import type { EnvCreditsPayload, EnvMetricsPayload } from "../resources/env-credits.js";
import type { CreateEnvParams } from "@cloudbase/manager-node/types/interfaces/tcb.interface.js";
import { isMcpUiEnabled, mcpUiMeta } from "../utils/mcp-ui.js";
import { extractClientCapabilities } from "../utils/telemetry.js";
import {
  extractFunctionBackend,
  getFunctionRuntimeInfo,
} from "./function-runtimes.js";

/**
 * Resources accepted by CreateEnv. Matches Cloud API / Manager SDK contract.
 * `postgresql` enables CloudBase PostgreSQL (PG mode) when supported by the package.
 *
 * `flexdb` (NoSQL document database) is intentionally NOT offered: new environments are
 * created without a document-database tenant. It is not a queryable flag either — the
 * NoSQL capability is probed at runtime from `EnvInfo.Databases[]`
 * (see `isUsableNoSqlDatabaseEntry`), not from the CreateEnv `Resources` list.
 */
export const CREATE_ENV_RESOURCE_VALUES = [
  "storage",
  "function",
  "postgresql",
] as const;

export type CreateEnvResource = (typeof CREATE_ENV_RESOURCE_VALUES)[number];

/** Default Resources when callers omit the field (schema promises "all three"). */
export const DEFAULT_CREATE_ENV_RESOURCES: CreateEnvResource[] = [
  ...CREATE_ENV_RESOURCE_VALUES,
];

/**
 * Regions accepted by `manageEnv(action="create")`。
 *
 * 刻意与 `TCB_QUERY_REGIONS` 分开命名：后者描述的是「可以拿去探测既有环境」的地域集合，
 * 而 create 还取决于站点 / 套餐可用性（例如国内站的 ap-guangzhou 是按白名单提供的）。
 * 取值当前与查询集一致 —— 这是公开契约下能确认的唯一集合，未拿到文档依据前不要放宽。
 */
export const CREATE_ENV_REGIONS = TCB_QUERY_REGIONS;

export function resolveCreateEnvResources(
  resources: readonly string[] | undefined,
): CreateEnvResource[] {
  if (Array.isArray(resources) && resources.length > 0) {
    return [...resources] as CreateEnvResource[];
  }
  return [...DEFAULT_CREATE_ENV_RESOURCES];
}

/**
 * 新购 / 新建菜单里真正可选的套餐 id —— `manageEnv(action="listPackages")` 的过滤白名单。
 *
 * 为什么用 id 白名单而不是按 `PackageTypeList` 过滤：**类型分不出「新版 / 旧版」**。
 * 个人版 `baas_personal` 与旧版入门版 `starter` 同属 `default` 族；标准版 `baas_pf_standard`
 * 与旧版教育体验版 `education_demo` 分别混在 `basic` / `vip` 族里。
 * 控制台同样是枚举硬编码而非类型过滤 —— 新版套餐枚举、新建环境套餐清单、购买页套餐枚举
 * 三处收敛到同一套：个人版 / 标准版 / 企业版 / 企业高级版（另有体验版；购买页还含集成版）。
 *
 * 旧版族（入门版 / 初创版 / 商用版 / 团队版 / 团队高级版 / 团队进阶版 / 团队旗舰版 /
 * 企业入门版 / 企业基础版 / 教育体验版 / 企业标准版~企业旗舰版）不出现在任何新购或新建菜单里，
 * 只在套餐升级映射中作为「可升级来源」存在，故不列出。
 *
 * 取数仍传多个 `PackageTypeList`（将来新增档位不会被类型过滤静默丢掉），只在返回前按本表收敛。
 */
export const LISTABLE_PACKAGE_IDS = [
  "baas_trial",
  "baas_integration",
  "baas_personal",
  "baas_pf_standard",
  "baas_pf_enterprise",
  "baas_pf_enterprise_senior",
] as const;

const LISTABLE_PACKAGE_ID_SET: ReadonlySet<string> = new Set(LISTABLE_PACKAGE_IDS);

/**
 * Resource-usage modules accepted by `DescribeCreditsUsageDetail.Modules`.
 *
 * `Modules` 是必传参数且没有「全部」取值（省略报 `MissingParameter`），没点名的模块连行都不返回，
 * 所以这份清单少一项，那一项的用量就**整块消失**、而且不报错。
 *
 * 取值口径：与云开发控制台「功能用量概览」实际请求的 Modules 一致（19 项），
 * 这样同一个环境的合计与控制台显示的是同一个数。
 *
 * 几个容易踩的点：
 *   - 云 API 文档《获取资源点用量明细》`product/876/132934` 的枚举只有 15 项，是这份清单的**子集**；
 *     照文档抄会少 `CBF` / `Gateway` / `CLS` / `EO` / `STORAGE_EO` / `CI` 六项。
 *   - 别把 `Gateway` 拆成 `APIInvocation` + `HTTPInvocation` 一起传：后两个是 `Gateway` 的拆分子类，
 *     同传会让「环境调用」这笔钱算两遍（实测正好翻倍）。`COS` 与 `COS_SIA`/`COS_ARC` 同理。
 *   - `EO` 与 `STORAGE_EO` 是两项独立计费，一起传不会重复。
 *   - 未开通的模块一律返回 0、不报错，所以清单不需要按环境裁剪。
 */
export const ENV_USAGE_MODULE_VALUES = [
  "FLEXDB",
  "TDSQL",
  "PostgreSQL",
  "SCF",
  "CBF",
  "EKS",
  "COS",
  "AI",
  "Token",
  "HOSTING",
  "Auth",
  "Gateway",
  "Workflow",
  "CLS",
  "EO",
  "STORAGE_EO",
  "CI",
  "VM",
  "Other",
] as const;

export type EnvUsageModule = (typeof ENV_USAGE_MODULE_VALUES)[number];

const ENV_USAGE_MODULE_SET = new Set<string>(ENV_USAGE_MODULE_VALUES);

const ENV_USAGE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function resolveEnvUsageModules(
  type: readonly string[] | undefined,
): EnvUsageModule[] {
  if (!Array.isArray(type) || type.length === 0) {
    return [...ENV_USAGE_MODULE_VALUES];
  }
  const normalized = type
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter(Boolean);
  const invalid = normalized.filter((item) => !ENV_USAGE_MODULE_SET.has(item));
  if (invalid.length > 0) {
    throw new Error(
      t("env.usage.invalidModules", {
        invalid: invalid.join(", "),
        allowed: ENV_USAGE_MODULE_VALUES.join(", "),
      }),
    );
  }
  return normalized as EnvUsageModule[];
}

export function extractAccountCircleDate(
  rawTime: unknown,
): string | undefined {
  if (typeof rawTime !== "string" || rawTime.trim().length === 0) {
    return undefined;
  }
  const datePart = rawTime.trim().split(/\s+/)[0];
  return ENV_USAGE_DATE_RE.test(datePart) ? datePart : undefined;
}

function normalizeUsageDateInput(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

export function resolveEnvUsageDateRange(options: {
  startDate?: string;
  endDate?: string;
  accountCircle?: { StartTime?: string; EndTime?: string } | null;
}): { startDate: string; endDate: string; dateSource: "params" | "accountCircle" } {
  const startFromParams = normalizeUsageDateInput(options.startDate);
  const endFromParams = normalizeUsageDateInput(options.endDate);

  if (startFromParams || endFromParams) {
    if (!startFromParams || !endFromParams) {
      throw new Error(t("env.usage.datePairRequired"));
    }
    if (!ENV_USAGE_DATE_RE.test(startFromParams) || !ENV_USAGE_DATE_RE.test(endFromParams)) {
      throw new Error(t("env.usage.dateFormatInvalid"));
    }
    if (startFromParams > endFromParams) {
      throw new Error(t("env.usage.dateOrderInvalid"));
    }
    return {
      startDate: startFromParams,
      endDate: endFromParams,
      dateSource: "params",
    };
  }

  const startDate = extractAccountCircleDate(options.accountCircle?.StartTime);
  const endDate = extractAccountCircleDate(options.accountCircle?.EndTime);
  if (!startDate || !endDate) {
    throw new Error(t("env.usage.dateRangeUnresolvable"));
  }
  return { startDate, endDate, dateSource: "accountCircle" };
}

/**
 * Monitor metric names for queryEnv(action=metrics).
 * Subset of TCB DescribeCurveData MetricName from the CloudBase monitor catalog
 * (gateway/env QPS, functions, NoSQL, MySQL, CloudRun).
 */
export const ENV_METRIC_NAME_VALUES = [
  "GatewayTraceEnvQPS",
  "EnvQPSAll",
  "FunctionInvocation",
  "FunctionError",
  "FunctionTimeout",
  "FunctionThrottle",
  "FunctionDuration",
  "FunctionConcurrentExecutions",
  "DbRead",
  "DbWrite",
  "DbSizepkg",
  "MysqlCpuUsageRate",
  "MysqlMemoryUse",
  "MysqlStorageUsage",
  "MysqlQps",
  "MysqlSlowQueries",
  "MysqlDbConnections",
  "TkeCpuUsedService",
  "TkeMemUsedService",
  "TkeQPSService",
  "TkeHttpErrorService",
  "TkeInvokeNumService",
] as const;

export type EnvMetricName = (typeof ENV_METRIC_NAME_VALUES)[number];

export const ENV_METRIC_PERIOD_VALUES = [300, 3600, 86400] as const;

export type EnvMetricPeriod = (typeof ENV_METRIC_PERIOD_VALUES)[number];

/** Console default ResourceID for environment-level gateway QPS. */
export const GATEWAY_ENV_QPS_DEFAULT_RESOURCE_ID = "all|:|all|:|all|:|all";

const ENV_METRIC_NAME_SET = new Set<string>(ENV_METRIC_NAME_VALUES);
const ENV_METRIC_PERIOD_SET = new Set<number>(ENV_METRIC_PERIOD_VALUES);
const ENV_METRICS_REQUIRING_RESOURCE_ID = new Set<string>([
  "TkeCpuUsedService",
  "TkeMemUsedService",
  "TkeQPSService",
  "TkeHttpErrorService",
  "TkeInvokeNumService",
]);
const ENV_METRIC_TIME_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const ENV_METRIC_MIN_RANGE_MS = 5 * 60 * 1000;

function padMetricTimeUnit(value: number): string {
  return value.toString().padStart(2, "0");
}

export function formatEnvMetricTime(date: Date): string {
  return `${date.getFullYear()}-${padMetricTimeUnit(date.getMonth() + 1)}-${padMetricTimeUnit(date.getDate())} ${padMetricTimeUnit(date.getHours())}:${padMetricTimeUnit(date.getMinutes())}:${padMetricTimeUnit(date.getSeconds())}`;
}

export function resolveEnvMetricName(metricName: unknown): EnvMetricName {
  const normalized =
    typeof metricName === "string" && metricName.trim().length > 0
      ? metricName.trim()
      : undefined;
  if (!normalized) {
    throw new Error(
      t("env.metrics.nameRequired", { allowed: ENV_METRIC_NAME_VALUES.join(", ") }),
    );
  }
  if (!ENV_METRIC_NAME_SET.has(normalized)) {
    throw new Error(
      t("env.metrics.nameInvalid", {
        metricName: normalized,
        allowed: ENV_METRIC_NAME_VALUES.join(", "),
      }),
    );
  }
  return normalized as EnvMetricName;
}

export function resolveEnvMetricPeriod(period: unknown): EnvMetricPeriod | undefined {
  if (period === undefined || period === null || period === "") {
    return undefined;
  }
  const numericPeriod =
    typeof period === "number"
      ? period
      : typeof period === "string" && /^\d+$/.test(period.trim())
        ? Number(period.trim())
        : Number.NaN;
  if (!ENV_METRIC_PERIOD_SET.has(numericPeriod)) {
    throw new Error(t("env.metrics.periodInvalid", { period: String(period) }));
  }
  return numericPeriod as EnvMetricPeriod;
}

export function resolveEnvMetricTimeRange(options: {
  startTime?: string;
  endTime?: string;
  now?: Date;
}): { startTime: string; endTime: string; timeSource: "params" | "defaultLast24h" } {
  const startFromParams =
    typeof options.startTime === "string" && options.startTime.trim().length > 0
      ? options.startTime.trim()
      : undefined;
  const endFromParams =
    typeof options.endTime === "string" && options.endTime.trim().length > 0
      ? options.endTime.trim()
      : undefined;

  if (startFromParams || endFromParams) {
    if (!startFromParams || !endFromParams) {
      throw new Error(t("env.metrics.timePairRequired"));
    }
    if (!ENV_METRIC_TIME_RE.test(startFromParams) || !ENV_METRIC_TIME_RE.test(endFromParams)) {
      throw new Error(t("env.metrics.timeFormatInvalid"));
    }
    const startMs = Date.parse(startFromParams.replace(" ", "T"));
    const endMs = Date.parse(endFromParams.replace(" ", "T"));
    if (Number.isNaN(startMs) || Number.isNaN(endMs)) {
      throw new Error(t("env.metrics.timeUnparsable"));
    }
    if (endMs - startMs < ENV_METRIC_MIN_RANGE_MS) {
      throw new Error(t("env.metrics.timeRangeTooShort"));
    }
    return {
      startTime: startFromParams,
      endTime: endFromParams,
      timeSource: "params",
    };
  }

  const now = options.now ?? new Date();
  const start = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  return {
    startTime: formatEnvMetricTime(start),
    endTime: formatEnvMetricTime(now),
    timeSource: "defaultLast24h",
  };
}

export function resolveEnvMetricResourceId(
  metricName: EnvMetricName,
  resourceID?: string,
): string | undefined {
  const normalized =
    typeof resourceID === "string" && resourceID.trim().length > 0
      ? resourceID.trim()
      : undefined;
  if (normalized) {
    return normalized;
  }
  if (metricName === "GatewayTraceEnvQPS") {
    return GATEWAY_ENV_QPS_DEFAULT_RESOURCE_ID;
  }
  if (ENV_METRICS_REQUIRING_RESOURCE_ID.has(metricName)) {
    throw new Error(t("env.metrics.resourceIdRequired", { metricName }));
  }
  return undefined;
}

export function summarizeEnvMetricCurve(curve: {
  Values?: unknown;
  NewValues?: unknown;
  Time?: unknown;
}): {
  sampleCount: number;
  max: number | null;
  min: number | null;
  avg: number | null;
  latest: number | null;
  peakTimestamp: number | null;
  allZero: boolean;
} {
  const newValues = Array.isArray(curve.NewValues) ? curve.NewValues : [];
  const values = Array.isArray(curve.Values) ? curve.Values : [];
  const times = Array.isArray(curve.Time) ? curve.Time : [];
  const series = (newValues.length > 0 ? newValues : values).filter(
    (item): item is number => typeof item === "number" && Number.isFinite(item),
  );

  if (series.length === 0) {
    return {
      sampleCount: 0,
      max: null,
      min: null,
      avg: null,
      latest: null,
      peakTimestamp: null,
      allZero: true,
    };
  }

  let max = series[0];
  let min = series[0];
  let sum = 0;
  let peakIndex = 0;
  for (let i = 0; i < series.length; i++) {
    const value = series[i];
    sum += value;
    if (value > max) {
      max = value;
      peakIndex = i;
    }
    if (value < min) {
      min = value;
    }
  }

  return {
    sampleCount: series.length,
    max,
    min,
    avg: sum / series.length,
    latest: series[series.length - 1],
    peakTimestamp: typeof times[peakIndex] === "number" ? times[peakIndex] : null,
    allZero: series.every((value) => value === 0),
  };
}

/**
 * Simplify environment list data by keeping only essential fields for AI assistant
 * This reduces token consumption when returning environment lists via MCP tools
 * @param envList - Full environment list from API
 * @returns Simplified environment list with only essential fields
 */
export function simplifyEnvList(envList: any[]): any[] {
  if (!Array.isArray(envList)) {
    return envList;
  }

  return envList.map((env: any) => {
    // Only keep essential fields that are useful for AI assistant
    const simplified: any = {};
    
    if (env.EnvId !== undefined) simplified.EnvId = env.EnvId;
    if (env.Alias !== undefined) simplified.Alias = env.Alias;
    if (env.Status !== undefined) simplified.Status = env.Status;
    if (env.EnvType !== undefined) simplified.EnvType = env.EnvType;
    if (env.Region !== undefined) simplified.Region = env.Region;
    if (env.PackageId !== undefined) simplified.PackageId = env.PackageId;
    if (env.PackageName !== undefined) simplified.PackageName = env.PackageName;
    if (env.IsDefault !== undefined) simplified.IsDefault = env.IsDefault;
    
    return simplified;
  });
}

const DEFAULT_ENV_CANDIDATE_LIMIT = 20;
const DEFAULT_ENV_FIELDS = [
  "EnvId",
  "Alias",
  "Status",
  "EnvType",
  "Region",
  "PackageId",
  "PackageName",
  "IsDefault",
] as const;

type EnvFieldName = (typeof DEFAULT_ENV_FIELDS)[number];

function selectEnvFields(env: Record<string, any>, fields?: EnvFieldName[]) {
  const selectedFields = fields && fields.length > 0 ? fields : DEFAULT_ENV_FIELDS;
  const simplified: Record<string, any> = {};

  for (const field of selectedFields) {
    if (env[field] !== undefined) {
      simplified[field] = env[field];
    }
  }

  return simplified;
}

function filterEnvList(
  envList: Record<string, any>[],
  filters: { alias?: string; aliasExact?: boolean; envId?: string },
) {
  const alias = filters.alias?.trim().toLowerCase();
  const aliasExact = filters.aliasExact === true;
  const envId = filters.envId?.trim().toLowerCase();

  return envList.filter((env) => {
    const normalizedAlias = String(env.Alias ?? "").toLowerCase();
    const matchesAlias = alias
      ? aliasExact
        ? normalizedAlias === alias
        : normalizedAlias.includes(alias)
      : true;
    const matchesEnvId = envId
      ? String(env.EnvId ?? "").toLowerCase() === envId
      : true;

    return matchesAlias && matchesEnvId;
  });
}

function paginateEnvList(envList: Record<string, any>[], offset?: number, limit?: number) {
  const safeOffset = Math.max(0, Math.floor(offset ?? 0));
  const safeLimit = limit === undefined ? undefined : Math.max(1, Math.floor(limit));
  const items =
    safeLimit === undefined
      ? envList.slice(safeOffset)
      : envList.slice(safeOffset, safeOffset + safeLimit);

  return {
    total: envList.length,
    offset: safeOffset,
    limit: safeLimit ?? envList.length,
    items,
  };
}

function buildEnvCandidatePayload(
  envCandidates: EnvCandidate[],
  limit = DEFAULT_ENV_CANDIDATE_LIMIT,
) {
  const env_candidates = envCandidates.slice(0, limit);

  return {
    env_candidates,
    env_candidates_summary: {
      total: envCandidates.length,
      returned: env_candidates.length,
      truncated: envCandidates.length > env_candidates.length,
    },
  };
}

/**
 * The full candidate list for the UI only.
 *
 * `env_candidates` in the text payload is capped at 20 so a 60-environment account does not burn
 * the model's context on ids it will never use. The panel still has to show all of them, so the
 * uncapped list rides in `_meta`.
 *
 * **`_meta` 是否对模型隐藏取决于宿主实现，不是协议保证。** 所以除了看开关，还要看宿主有没有
 * 在 `initialize` 里声明 MCP Apps 扩展：不声明的宿主根本不会渲染面板，这份不截断的列表放进去
 * 唯一的下场是被整份交给模型——那还不如不给。
 */
const UI_META_KEY = "cloudbase/ui";

/** 宿主是否声明了 MCP Apps 扩展。读不到能力时放行，保持既有行为。 */
function clientDeclaresMcpUi(server: { server?: { getClientCapabilities?: () => unknown } }): boolean {
  const caps = extractClientCapabilities(server?.server?.getClientCapabilities?.());
  // `undefined` 表示拿不到（未握手 / 旧 SDK），无法区分「不支持 UI」和「还没连上」，
  // 这时按原来的行为继续附带，避免把面板在 Codex 里弄坏。
  return caps ? caps.ui : true;
}

function buildEnvCandidateUiMeta(
  server: { server?: { getClientCapabilities?: () => unknown } },
  envCandidates?: EnvCandidate[],
) {
  // 面板关掉时这份列表没人看，别往 `_meta` 里塞。
  if (!isMcpUiEnabled() || !envCandidates || envCandidates.length === 0) {
    return undefined;
  }
  // 宿主不认面板，列表塞进去只会进模型上下文。
  if (!clientDeclaresMcpUi(server)) {
    return undefined;
  }
  return { [UI_META_KEY]: { env_candidates: envCandidates } };
}

function buildLocalDevDomainHint() {
  return {
    format: "host:port",
    useActualOrigin: true,
    requiredValue: t("env.domainHint.requiredValue"),
    deriveFrom: [
      t("env.domainHint.deriveFromOrigin"),
      t("env.domainHint.deriveFromDevServer"),
    ],
    note: t("env.domainHint.note"),
  };
}

function summarizeConfiguredLocalDevEntries(
  domains: Array<{ Domain?: unknown }>,
) {
  const localEntries = domains
    .map((domain) => String(domain?.Domain ?? "").trim())
    .filter((domain) => domain.startsWith("127.0.0.1:") || domain.startsWith("localhost:"));

  return {
    hasAnyConfiguredLocalEntry: localEntries.length > 0,
    configuredEntries: localEntries,
  };
}

function simplifyEnvDomains(domains: unknown) {
  if (!Array.isArray(domains)) {
    return domains;
  }

  return domains.map((domain) => {
    if (!domain || typeof domain !== "object") {
      return domain;
    }

    const source = domain as Record<string, unknown>;
    return {
      ...(source.Id !== undefined ? { Id: source.Id } : {}),
      ...(source.Domain !== undefined ? { Domain: source.Domain } : {}),
      ...(source.CreateTime !== undefined ? { CreateTime: source.CreateTime } : {}),
      ...(source.UpdateTime !== undefined ? { UpdateTime: source.UpdateTime } : {}),
      ...(source.Status !== undefined ? { Status: source.Status } : {}),
      ...(source.Type !== undefined ? { Type: source.Type } : {}),
    };
  });
}

function buildEnvDomainManagementResult(params: {
  action: "create" | "delete";
  domains: string[];
  result: unknown;
}) {
  const { action, domains, result } = params;
  const rawResult =
    result && typeof result === "object" && !Array.isArray(result)
      ? (result as Record<string, unknown>)
      : { result };

  if (action === "create") {
    return {
      ...rawResult,
      ok: true,
      code: "DOMAIN_UPDATE_PENDING",
      operation: action,
      targetDomains: domains,
      asyncState: "PENDING",
      message: t("env.domainResult.createMessage"),
      propagation: {
        requiresPolling: true,
        pollTool: "queryEnv",
        pollAction: "domains",
        pollIntervalSuggestionSeconds: 10,
        timeoutSuggestionSeconds: 300,
        successCondition: t("env.domainResult.createSuccess"),
      },
      next_step: {
        tool: "queryEnv",
        action: "domains",
        suggested_args: {
          action: "domains",
        },
      },
    };
  }

  return {
    ...rawResult,
    ok: true,
    code: "DOMAIN_DELETE_PENDING",
    operation: action,
    targetDomains: domains,
    asyncState: "PENDING",
    message: t("env.domainResult.deleteMessage"),
    propagation: {
      requiresPolling: true,
      pollTool: "queryEnv",
      pollAction: "domains",
      pollIntervalSuggestionSeconds: 10,
      timeoutSuggestionSeconds: 300,
      successCondition: t("env.domainResult.deleteSuccess"),
    },
    next_step: {
      tool: "queryEnv",
      action: "domains",
      suggested_args: {
        action: "domains",
      },
    },
  };
}

function formatDeviceAuthHint(deviceAuthInfo?: DeviceFlowAuthInfo): string {
  if (!deviceAuthInfo) {
    return "";
  }

  const verificationUriComplete = buildVerificationUriComplete(deviceAuthInfo);
  const lines = [
    "",
    t("env.deviceAuth.heading"),
    `- user_code: ${deviceAuthInfo.user_code}`,
  ];

  if (deviceAuthInfo.verification_uri) {
    lines.push(`- verification_uri: ${deviceAuthInfo.verification_uri}`);
  }
  if (verificationUriComplete) {
    lines.push(`- verification_uri_complete: ${verificationUriComplete}`);
  }
  lines.push(`- expires_in: ${deviceAuthInfo.expires_in}s`);
  lines.push(
    "",
    t("env.deviceAuth.uriNotice"),
  );
  return lines.join("\n");
}

function emitDeviceAuthNotice(server: ExtendedMcpServer, deviceAuthInfo: DeviceFlowAuthInfo): void {
  // Temporarily disabled: avoid sending logging notifications for device auth
}

async function fetchAvailableEnvCandidates(
  cloudBaseOptions: any,
  server: ExtendedMcpServer,
): Promise<EnvCandidate[]> {
  try {
    return await listAvailableEnvCandidates({
      cloudBaseOptions,
    });
  } catch {
    return [];
  }
}

async function fetchAccountEnvCandidates(
  cloudBaseOptions: any,
): Promise<EnvCandidate[]> {
  try {
    return await listAvailableEnvCandidates({
      cloudBaseOptions,
      ignorePinnedEnvId: true,
    });
  } catch {
    return [];
  }
}

export type CredentialScope = "single_env" | "account";

/**
 * 是否环境级凭据。以 `auth.ts` 解析出的凭据文件事实为准：
 * `authSource: "api_key"` 的凭据（全局槽或项目级文件）即使进程里没有
 * CLOUDBASE_API_KEY，也照样是环境级。进程环境变量是老路径，保留兼容。
 * `loginState.envId` 不参与判定——账号级登录态也带这个字段，它只是
 * 「上次绑定的环境」，不是权限边界。
 */
function isApiKeyCredentialMode(cloudBaseOptions?: {
  credentialScope?: string;
}): boolean {
  const binding = getCredentialBinding();
  if (binding.scope === "env") return true;
  // 宿主显式声明的环境级凭据（hosted OAuth / requestFn STS）也要进护栏。
  if (cloudBaseOptions?.credentialScope === "env") return true;
  // 进程变量只是「用户想用哪个环境」的声明，不是凭据。换证失败时
  // credentialSource 为 null，此时不能把回执说成已有环境级凭据。
  return Boolean(
    getCredentialSource() !== null &&
      getCloudBaseApiKeyFromEnv() &&
      process.env.CLOUDBASE_ENV_ID,
  );
}

export function getCredentialScope(cloudBaseOptions?: {
  credentialScope?: string;
}): CredentialScope {
  // 只认宿主的显式声明 credentialScope: 'env'（如 tcb-bff hosted OAuth 签发的
  // 环境级 federated STS）。账号级 DescribeEnvs（不带 EnvId）会被后端拒绝（invalid token）。
  // 注意：不能用 token 字段的有无推断范围——sessionToken 本身不携带权限范围语义。
  if (cloudBaseOptions?.credentialScope === "env") return "single_env";
  return isApiKeyCredentialMode(cloudBaseOptions) ? "single_env" : "account";
}

function buildCredentialBoundaryPayload(
  cloudBaseOptions?: {
    region?: string;
    envId?: string;
    credentialScope?: string;
  },
  lang?: Lang,
) {
  const binding = getCredentialBinding();
  const credentialScope = getCredentialScope(cloudBaseOptions);
  const currentRegion = resolveSiteAndRegion(cloudBaseOptions ?? {}).region;
  // 凭据边界只认 binding.envId（或宿主显式声明的环境级 envId）：
  // 手设 CLOUDBASE_ENV_ID 只说明想查哪个环境，不能盖过凭据真正绑定的环境。
  // 账号级登录态没有这个概念，恒为 null。
  const hostedEnvId =
    cloudBaseOptions?.credentialScope === "env" &&
    typeof cloudBaseOptions.envId === "string" &&
    cloudBaseOptions.envId.length > 0
      ? cloudBaseOptions.envId
      : undefined;
  // 兼容路径（进程变量里确有 API Key 且凭据已解析成功）没有 binding.envId，
  // 用声明的环境号兜底；优先级仍在 binding 与宿主声明之后。
  const compatEnvId =
    getCredentialSource() !== null ? process.env.CLOUDBASE_ENV_ID : undefined;
  const boundEnvId = binding.envId ?? hostedEnvId ?? compatEnvId ?? null;
  const credentialEnvId =
    credentialScope === "single_env" ? boundEnvId : null;
  const pinnedEnvId = boundEnvId;
  const scopeNote =
    credentialScope === "single_env"
      ? t(
          "env.credential.singleEnvNote",
          {
            pinnedEnvId: pinnedEnvId ? ` ${pinnedEnvId}` : "",
          },
          lang,
        )
      : t("env.credential.accountNote", { currentRegion }, lang);

  return {
    credential_scope: credentialScope,
    // 凭据来源：env=进程环境变量（宿主注入或 login_by_api_key 显式传入）、
    // project=项目级 projects/<项目根>/auth.json 按工作目录自动采纳、
    // global=全局 auth.json 的账号级登录态。只回答「从哪来」，不改范围语义。
    credential_source: getCredentialSource(),
    credential_env_id: credentialEnvId,
    current_region: currentRegion,
    scope_note: scopeNote,
  };
}

function applyBoundEnvRegion(
  server: ExtendedMcpServer,
  region?: string,
) {
  if (!region) {
    return;
  }
  process.env.TCB_REGION = region;
  if (server.cloudBaseOptions) {
    server.cloudBaseOptions.region = region;
  }
}

/**
 * 把 set_env 上**显式传入**的 site/region/lang 持久化到 `.cloudbase/project.json`
 * （MCP 机器管理文件，合并写：undefined 字段不覆盖既有值）。
 *
 * 只写显式参数：解析链推导出的值不落盘，避免把一次性推断固化成项目配置。
 * 未显式传任何一项时不落盘，也不会创建文件——set_env 的常规调用保持零副作用。
 * envId 不在此持久化：绑定态由 envManager 维护，`.cloudbase/project.json` 的 envId
 * 是使用方自己维护的绑定来源（见 readProjectEnvId），MCP 只读不写。
 * cloudbaserc.json 同样保持只读不写（那是 CLI 维护的人工部署配置）。
 * writeProjectConfig 内部 fail-safe（写失败返回 false 而不抛出），不阻塞绑定主流程。
 */
function persistAuthBinding(patch: {
  site?: string;
  region?: string;
  lang?: Lang;
}): void {
  const hasPatch = Object.values(patch).some((value) => value !== undefined);
  if (!hasPatch) {
    return;
  }
  const persisted = writeProjectConfig(patch);
  if (!persisted) {
    debug("persistAuthBinding: writeProjectConfig failed", patch);
  }
}

type AuthAction =
  | "status"
  | "start_auth"
  | "set_env"
  | "logout"
  | "get_temp_credentials"
  | "login_by_api_key";

const CODEBUDDY_AUTH_ACTIONS = ["status", "set_env", "login_by_api_key"] as const;
const DEFAULT_AUTH_ACTIONS = [
  "status",
  "start_auth",
  "set_env",
  "logout",
  "get_temp_credentials",
  "login_by_api_key",
] as const;

function maskSensitiveValue(value: string): string {
  if (value.length <= 4) {
    return "*".repeat(value.length);
  }

  return `${value.slice(0, 2)}******${value.slice(-2)}`;
}

function isTemporaryCredentialLoginState(loginState: Record<string, unknown>): boolean {
  const refreshToken = normalizeOptionalToolString(loginState.refreshToken);
  const token = normalizeOptionalToolString(loginState.token);
  const accessTokenExpired =
    typeof loginState.accessTokenExpired === "number" ||
    typeof loginState.accessTokenExpired === "string";

  return Boolean(token && (refreshToken || accessTokenExpired));
}

function getCurrentIde(server: ExtendedMcpServer): string {
  return server.ide || process.env.INTEGRATION_IDE || "";
}

function isCodeBuddyIde(server: ExtendedMcpServer): boolean {
  return getCurrentIde(server) === "CodeBuddy";
}

function getSupportedAuthActions(server: ExtendedMcpServer): readonly AuthAction[] {
  return isCodeBuddyIde(server) ? CODEBUDDY_AUTH_ACTIONS : DEFAULT_AUTH_ACTIONS;
}

function buildAuthRequiredNextStep(server: ExtendedMcpServer) {
  if (isCodeBuddyIde(server)) {
    return buildAuthNextStep("status", {
      suggestedArgs: { action: "status" },
    });
  }

  return buildAuthNextStep("start_auth", {
    suggestedArgs: { action: "start_auth", authMode: "device" },
  });
}

function buildSetEnvNextStep(envCandidates: EnvCandidate[]) {
  const singleEnvId = envCandidates.length === 1 ? envCandidates[0].envId : undefined;
  return buildAuthNextStep("set_env", {
    requiredParams: singleEnvId ? undefined : ["envId"],
    suggestedArgs: singleEnvId
      ? { action: "set_env", envId: singleEnvId }
      : { action: "set_env" },
  });
}

type AuthEnvSetupStatus =
  | "NOT_NEEDED"
  | "AUTO_BOUND"
  | "SELECTION_REQUIRED"
  | "ACTION_REQUIRED";

type AuthEnvPreparationResult = {
  currentEnvId: string | null;
  envStatus: "READY" | "MULTIPLE" | "NONE";
  envCandidates: EnvCandidate[];
  envSetupStatus: AuthEnvSetupStatus;
  envSetupActions: string[];
  /**
   * 没有环境时为什么停下。只用于遥测归因，不改文案——文案由 message 承载。
   */
  envSetupReason?: string;
  envSetupHelpUrl?: string;
  message: string;
  nextStep: ReturnType<typeof buildAuthNextStep>;
};

function dedupeActions(actions: string[]) {
  return actions.filter((action, index) => actions.indexOf(action) === index);
}

function buildAuthEnvSetupPayload(preparation: AuthEnvPreparationResult) {
  return {
    current_env_id: preparation.currentEnvId,
    env_status: preparation.envStatus,
    env_setup_status: preparation.envSetupStatus,
    env_setup_actions: preparation.envSetupActions,
    ...(preparation.envSetupReason
      ? { env_setup_reason: preparation.envSetupReason }
      : {}),
    ...(preparation.envSetupHelpUrl
      ? { env_setup_help_url: preparation.envSetupHelpUrl }
      : {}),
    ...buildEnvCandidatePayload(preparation.envCandidates),
  };
}

// API Key 登录态 CAM 能力受限时的用户提示（实测：部分 API Key 换出的 STS 不带 CAM 策略）
const getApiKeyCamLimitationWarning = () => t("env.apiKey.camLimitation");

/**
 * API Key 登录态 AUTH_READY 出口统一追加 CAM 能力探测警告。
 * 仅在探测明确返回 limited（CAM 拒绝）时追加；capable/unknown 静默通过。
 */
async function appendApiKeyCamWarningIfNeeded(
  loginState: any,
  message: string,
): Promise<string> {
  try {
    const probe = await probeApiKeyCamCapability(loginState);
    return probe === "limited" ? message + getApiKeyCamLimitationWarning() : message;
  } catch (e) {
    debug("appendApiKeyCamWarningIfNeeded: probe threw", {
      error: e instanceof Error ? e.message : String(e),
    });
    return message;
  }
}

/**
 * 这里曾有一段「绑定前探 CAM」的兜底。它的触发前提（凭据带 apiKey 且记着旧环境）
 * 与 binding 判环境级的前提完全重合：环境级已在护栏处提前 return，账号级不带
 * apiKey，实测 0/72 组合可达。护栏本身已能确定拦截跨环境切换，云端探测没有增量
 * 信息，故删除，避免为每次 set_env 多发一次 DescribeEnvInfo。
 */

async function prepareAuthEnvironment(params: {
  server: ExtendedMcpServer;
  cloudBaseOptions: any;
  loginState: any;
}): Promise<AuthEnvPreparationResult> {
  const { server, cloudBaseOptions, loginState } = params;
  // 每个来源都过一遍清洗：授权页可能把 undefined 序列化成字符串写进凭证，
  // 项目配置 / 环境变量也可能带进同名字符串。非空即有效会让后续请求带 EnvId="undefined"。
  const currentEnvId =
    normalizeEnvIdValue(getCachedEnvId()) ||
    normalizeEnvIdValue(process.env.CLOUDBASE_ENV_ID) ||
    // 项目级绑定（.cloudbase/project.json 的 envId，回退 cloudbaserc.json）优先于账号级登录态：
    // 登录态是全局的，可能指向别的仓库绑定的环境。
    normalizeEnvIdValue(readProjectEnvId()) ||
    normalizeEnvIdValue(loginState?.envId) ||
    null;

  if (currentEnvId) {
    return {
      currentEnvId,
      envStatus: "READY",
      envCandidates: [],
      envSetupStatus: "NOT_NEEDED",
      envSetupActions: [],
      message: t("env.prepare.envReady", { envId: currentEnvId }),
      nextStep: buildAuthNextStep("status", {
        suggestedArgs: { action: "status" },
      }),
    };
  }

  const envSetupActions = ["list_envs"];
  const envCandidates = await fetchAvailableEnvCandidates(cloudBaseOptions, server);

  if (envCandidates.length === 1) {
    const singleEnvId = envCandidates[0].envId;
    await envManager.setEnvId(singleEnvId);
    return {
      currentEnvId: singleEnvId,
      envStatus: "READY",
      envCandidates,
      envSetupStatus: "AUTO_BOUND",
      envSetupActions: dedupeActions(envSetupActions),
      message: t("env.prepare.autoBound", { envId: singleEnvId }),
      nextStep: buildAuthNextStep("status", {
        suggestedArgs: { action: "status" },
      }),
    };
  }

  if (envCandidates.length > 1) {
    return {
      currentEnvId: null,
      envStatus: "MULTIPLE",
      envCandidates,
      envSetupStatus: "SELECTION_REQUIRED",
      envSetupActions: dedupeActions(envSetupActions),
      message: t("env.prepare.multipleEnvs"),
      nextStep: buildSetEnvNextStep(envCandidates),
    };
  }

  // 没有环境时不再「顺手建一个」：创建环境是花钱/占额度的用户决策，
  // 不能藏在 auth(status) 这种查看状态的调用里。这里只返回开通入口和下一步，
  // 用户在控制台开通后回来说一句，再走一次 status 就能接上。
  // 购买页按站点切域名：国际站是 buy.tencentcloud.com，不能给国内站链接。
  const purchaseSite = resolveSiteAndRegion({
    site: cloudBaseOptions?.site,
    region: cloudBaseOptions?.region,
  }).site;
  const purchaseUrl = resolveEnvPurchaseUrl(purchaseSite);
  return {
    currentEnvId: null,
    envStatus: "NONE",
    envCandidates: [],
    envSetupStatus: "ACTION_REQUIRED",
    envSetupActions: dedupeActions(envSetupActions),
    envSetupReason: "no_env",
    envSetupHelpUrl: purchaseUrl,
    message: t("env.prepare.noEnv", { helpUrl: purchaseUrl }),
    nextStep: buildAuthNextStep("status", {
      suggestedArgs: { action: "status" },
    }),
  };
}

/**
 * 账号级 DescribeEnvs 被 CAM 拒绝时，后端返回的是 `invalid token`
 * （AuthFailure.UnauthorizedOperation / rspcode 100011），而不是一个明确的
 * 「无权限」。判据只认这段文本，避免把其它鉴权/网络故障也当成可降级情况。
 */
function isAccountListPermissionRejection(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /invalid token/i.test(message);
}

/**
 * list 降级时要查询的绑定环境。envManager 的缓存是「当前生效绑定」的单一
 * 入口（项目级绑定与 CLOUDBASE_ENV_ID 在登录准备阶段都会写进去），因此优先
 * 读它；环境变量与宿主注入的 envId 只作兜底。清洗规则与 auth 环境准备一致。
 */
function resolveBoundEnvIdForListFallback(
  cloudBaseOptions?: { envId?: unknown } | null,
): string | undefined {
  return (
    normalizeEnvIdValue(getCachedEnvId()) ||
    normalizeEnvIdValue(process.env.CLOUDBASE_ENV_ID) ||
    normalizeEnvIdValue(cloudBaseOptions?.envId) ||
    undefined
  );
}

function buildEnvQueryListResult(params: {
  result: any;
  cloudBaseOptions: any;
  hasEnvId: boolean;
  /** DescribeEnvs 因权限被拒后降级到 DescribeEnvInfo，需要如实告知调用方。 */
  degradedNote?: string;
  /**
   * region 是否真正透传到了按地域的 DescribeEnvs 查询。
   * 环境级凭证（托管授权 token / API Key）下 list 会 pin 到绑定 envId 改走
   * describeEnvInfo，此时 region 不参与查询——回执必须如实反映，否则调用方
   * 会拿 AppliedFilters.region 误判环境地域。缺省视为已生效（向后兼容）。
   */
  regionApplied?: boolean;
  /**
   * 本次查询实际落到的 envId。list 的 pinned 分支用的是
   * `process.env.CLOUDBASE_ENV_ID || cloudBaseOptions.envId`，两者在 API Key
   * 场景下可能不同；过滤「只保留当前环境」时必须按真正查询的那个 id，
   * 否则会把唯一的结果滤成空列表。缺省回落到 cloudBaseOptions.envId。
   */
  targetEnvId?: string;
    filters: {
      alias?: string;
      aliasExact?: boolean;
      envId?: string;
      region?: string;
      limit?: number;
      offset?: number;
      fields?: EnvFieldName[];
  };
}) {
  const envList = Array.isArray(params.result?.EnvList) ? params.result.EnvList : [];
  const currentEnvId = params.targetEnvId || params.cloudBaseOptions?.envId;
  const regionIgnored =
    params.regionApplied === false && Boolean(params.filters.region);
  // region 被忽略时，结果实际仍被限制在绑定环境上
  const shouldRestrictToCurrentEnv =
    (params.hasEnvId || Boolean(params.targetEnvId)) &&
    !params.filters.alias &&
    !params.filters.envId &&
    (!params.filters.region || regionIgnored);
  const baseList = shouldRestrictToCurrentEnv
    ? envList.filter((env: any) => env.EnvId === currentEnvId)
    : envList;
  const filteredList = filterEnvList(baseList, {
    alias: params.filters.alias,
    aliasExact: params.filters.aliasExact,
    envId: params.filters.envId,
  });
  const paginated = paginateEnvList(filteredList, params.filters.offset, params.filters.limit);
  const exactEnvIdSummaryHint = params.filters.envId
    ? {
        tool: "queryEnv",
        action: "info",
        reason:
          "action=list with envId only returns a concise summary. Use action=info to fetch detailed environment information such as full resource metadata and additional environment details.",
      }
    : undefined;
  const credentialBoundary = buildCredentialBoundaryPayload(params.cloudBaseOptions);
  // query_region 表示「本次查询实际落到哪」：
  // - pinned（环境级凭证 / env 变量绑定）：查询不按地域过滤，用结果里该环境自身的
  //   Region 回答；取不到（结果为空）才回落到当前凭据地域；
  // - 账号级：region 生效时就是所传地域，未传时是当前凭据地域。
  // 任何时候都不要拿它判断「某地域有没有环境」。
  const pinnedEnvRegion = params.targetEnvId
    ? envList.find((env: any) => env.EnvId === currentEnvId)?.Region
    : undefined;
  const queryRegion =
    params.filters.region && !regionIgnored
      ? params.filters.region
      : pinnedEnvRegion || credentialBoundary.current_region;
  const currentEnvOnlyNote =
    shouldRestrictToCurrentEnv && credentialBoundary.credential_scope === "account"
      ? t("env.list.currentEnvOnlyNote")
      : undefined;
  const boundEnvId = currentEnvId;
  const regionIgnoredNote = regionIgnored
    ? `已忽略 region="${params.filters.region}"：当前为环境级凭证（单环境权限），查询固定落在绑定环境${boundEnvId ? ` ${boundEnvId}` : ""}，地域参数不参与查询。这是凭据权限边界，不代表该地域没有环境。`
    : undefined;
  const scopeNotes = [currentEnvOnlyNote, regionIgnoredNote, params.degradedNote].filter(
    (note): note is string => Boolean(note),
  );

  return {
    EnvList: paginated.items.map((env) => selectEnvFields(env, params.filters.fields)),
    TotalCount: paginated.total,
    Offset: paginated.offset,
    Limit: paginated.limit,
    HasMore: paginated.offset + paginated.items.length < paginated.total,
    AppliedFilters: {
      alias: params.filters.alias ?? null,
      aliasExact: params.filters.aliasExact ?? null,
      envId: params.filters.envId ?? null,
      // 只回显真正生效的地域；被忽略时置 null，原因见 ignored_params / scope_note
      region: regionIgnored ? null : (params.filters.region ?? null),
      fields: params.filters.fields ?? [...DEFAULT_ENV_FIELDS],
      currentEnvOnly: shouldRestrictToCurrentEnv,
    },
    ...credentialBoundary,
    query_region: queryRegion,
    ...(scopeNotes.length ? { scope_note: scopeNotes.join(" ") } : {}),
    ...(regionIgnored
      ? {
          ignored_params: [
            {
              name: "region",
              value: params.filters.region,
              reason:
                "环境级凭证为单环境权限，region 不参与查询；结果恒为绑定环境",
            },
          ],
        }
      : {}),
    ...(exactEnvIdSummaryHint
      ? {
          RecommendedNextAction: exactEnvIdSummaryHint,
        }
      : {}),
  };
}

async function enrichEnvInfoWithBilling(params: {
  manager: any;
  result: any;
  envId?: string;
  logger?: any;
}) {
  const targetEnvId =
    params.envId ||
    params.result?.EnvInfo?.EnvId;

  if (!targetEnvId || !params.result?.EnvInfo) {
    return params.result;
  }

  try {
    const billingResult = await params.manager.commonService("tcb", "2018-06-08").call({
      Action: "DescribeBillingInfo",
      Param: {
        EnvId: targetEnvId,
      },
    });
    logCloudBaseResult(params.logger, billingResult);

    const billingList =
      billingResult?.EnvBillingInfoList ||
      billingResult?.Response?.EnvBillingInfoList ||
      billingResult?.Data?.EnvBillingInfoList ||
      [];

    const matchedBillingInfo = Array.isArray(billingList)
      ? billingList.find((item: any) => item?.EnvId === targetEnvId) ?? billingList[0]
      : undefined;

    if (!matchedBillingInfo) {
      return params.result;
    }

    return {
      ...params.result,
      EnvInfo: {
        ...params.result.EnvInfo,
        BillingInfo: matchedBillingInfo,
      },
    };
  } catch (billingError) {
    debug("DescribeBillingInfo enrichment failed, continuing without billing info", {
      error: billingError,
      envId: targetEnvId,
    });
    return params.result;
  }
}

/**
 * Derive a RuntimeMode hint from the EnvInfo payload so the AI agent can
 * immediately tell which CloudBase data backends are actually present in
 * this environment.
 *
 * Reality model (revised after observing a real PG environment): a single
 * CloudBase environment can have any combination of:
 * - PostgreSQL (CloudBase PG / pgstore): signaled by `EnvInfo.PostgreSQL[]`
 *   non-empty and/or `EnvInfo.Meta` containing `postgresql=enable`.
 * - NoSQL document database (flexdb): signaled ONLY by a usable entry in
 *   `EnvInfo.Databases[]`. The usable signal is a non-empty `InstanceId`
 *   (FlexDB Tag, typically `tnt-...` — same value `getDatabaseInstanceId`
 *   / ListTables `Tag` consume) with `Status` missing or `RUNNING`.
 *   Cloud storage (`EnvInfo.Storages[]` / CreateEnv `storage`) is unrelated
 *   and must never flip `RuntimeBackends.nosql`.
 * - MySQL: signaled by a non-empty `EnvInfo.MysqlInstances[]` (or similar
 *   field, name varies). In a pure PG environment this is absent.
 *
 * In particular: a CloudBase PG environment commonly STILL has flexdb
 * provisioned in parallel (`Databases[].InstanceId = tnt-...`). NoSQL is
 * therefore "co-present" — its collection APIs and NoSQL `securityRule`s
 * remain valid for collections that already live there. The thing that is
 * NOT a substitute for the new PG surface is using NoSQL collections to
 * model a brand-new business table that the task explicitly puts in PG.
 *
 * What this enrichment does:
 * - Adds `EnvInfo.RuntimeMode = "postgresql" | "nosql"` based on whether
 *   PG is present. This is the recommended primary backend for new
 *   business data when set to "postgresql".
 * - Adds `EnvInfo.RuntimeBackends`, a structured snapshot of which
 *   backends are actually available (postgresql / nosql / mysql), so the
 *   agent does not have to re-read `Databases`/`PostgreSQL`.
 * - Adds `EnvInfo.RuntimeModeHints` summarizing which API/tool to prefer
 *   for new code, including an explicit `MysqlNotAvailable` line when
 *   MySQL is absent — that one IS a hard "do not use" signal.
 */
/** Exported for unit tests / live-fixture checks against FlexDB InstanceId. */
export function isUsableNoSqlDatabaseEntry(db: unknown): boolean {
  if (!db || typeof db !== "object") {
    return false;
  }
  const entry = db as { InstanceId?: unknown; Status?: unknown };
  const instanceId =
    typeof entry.InstanceId === "string" ? entry.InstanceId.trim() : "";
  // Empty InstanceId means no flexdb tenant — same failure mode as
  // getDatabaseInstanceId() throwing "无法获取数据库实例ID".
  if (!instanceId) {
    return false;
  }
  // Some API versions omit Status; when present, only RUNNING counts as usable.
  if (entry.Status != null && String(entry.Status).toUpperCase() !== "RUNNING") {
    return false;
  }
  return true;
}

async function enrichEnvInfoWithRuntimeMode(result: any, manager?: any) {
  const envInfo = result?.EnvInfo;
  if (!envInfo || typeof envInfo !== "object") {
    return result;
  }

  const pgList = Array.isArray(envInfo.PostgreSQL) ? envInfo.PostgreSQL : [];
  const metaList = Array.isArray(envInfo.Meta) ? envInfo.Meta : [];
  const metaPostgresEnabled = metaList.some(
    (item: any) =>
      item &&
      typeof item.Key === "string" &&
      /^postgre[_]?sql$/i.test(item.Key) &&
      String(item.Value).toLowerCase() === "enable",
  );
  const hasPostgresql = pgList.length > 0 || metaPostgresEnabled;

  // NoSQL = flexdb tenant id on Databases[].InstanceId (typically tnt-...).
  // Aligns with getDatabaseInstanceId() / ListTables Tag. Storage is unrelated.
  const databasesList = Array.isArray(envInfo.Databases)
    ? envInfo.Databases
    : [];
  // pgdoc carries the document-database API on PostgreSQL. A Databases[]
  // entry pointing at a taken-over PG instance is that projection, not a
  // flexdb tenant. Responses without the flag keep the classic shape.
  const pgdocInstanceNames: string[] = pgList
    .filter((pg: any) => pg && pg.DocumentExt === true)
    .map((pg: any) => pg.InstanceName)
    .filter(
      (name: unknown): name is string =>
        typeof name === "string" && name.length > 0,
    );
  const pgdocTakenOver =
    pgdocInstanceNames.length > 0 &&
    databasesList.some(
      (db: any) =>
        isUsableNoSqlDatabaseEntry(db) &&
        pgdocInstanceNames.includes(String(db.InstanceId)),
    );
  const hasNoSql = databasesList.some(
    (db: any) =>
      isUsableNoSqlDatabaseEntry(db) &&
      !(pgdocTakenOver && pgdocInstanceNames.includes(String(db.InstanceId))),
  );

  // MySQL field name has been seen as MysqlInstances / MySQLInstances /
  // MySQL across API versions; check any of them.
  const mysqlList = (() => {
    for (const k of ["MysqlInstances", "MySQLInstances", "MySQL"]) {
      const v = (envInfo as any)[k];
      if (Array.isArray(v) && v.length > 0) return v;
    }
    return [];
  })();
  let hasMysql = mysqlList.length > 0;

  // Fallback: if MySQL not detected from DescribeEnvInfo fields, probe via
  // DescribeMySQLClusterDetail (dedicated MySQL API). This covers cases where
  // the SDK strips MySQL fields from the DescribeEnvInfo response.
  if (!hasMysql && manager?.commonService) {
    try {
      const probeResult = await manager
        .commonService("tcb", "2018-06-08")
        .call({
          Action: "DescribeMySQLClusterDetail",
          Param: { EnvId: envInfo.EnvId },
        });
      const clusterId =
        probeResult?.DbClusterId ||
        probeResult?.Response?.DbClusterId ||
        probeResult?.Data?.DbClusterId;
      if (clusterId) {
        hasMysql = true;
      }
    } catch {
      // Probe failure means MySQL is not provisioned — keep hasMysql = false
    }
  }

  // Primary mode: prefer PG when it is provisioned, otherwise fall back to
  // legacy NoSQL labeling. This drives "what skill to read first / what API
  // to reach for when starting new business code".
  const runtimeMode: "postgresql" | "nosql" = hasPostgresql
    ? "postgresql"
    : "nosql";

  const hints = hasPostgresql
    ? {
        PrimaryBackend:
          "PostgreSQL (CloudBase PG) is provisioned — prefer it for any NEW business data the task introduces.",
        BusinessDataAPI:
          "For NEW business data on PG: use CloudBase JS SDK v3 `app.rdb()` (Supabase-style chained query). Existing NoSQL collections in this env keep working through `app.database()`; do not migrate them unless the task asks.",
        Permissions:
          "PG table permissions use Row-Level Security. Run `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` and `CREATE POLICY` via `managePgDatabase(action=\"execute\", confirm=true)`. `managePermissions(resourceType=\"noSqlDatabase\", securityRule=...)` only governs NoSQL collection rules and has NO effect on PG tables — keep using it for the NoSQL collections that already exist here.",
        Storage:
          "PG-mode browser uploads should use `app.storage.from().upload(<bucket>/<key>, file)` against an explicitly-created `pgstore` bucket (same model as Supabase Storage; the v3 SDK does not auto-create one). `EnvInfo.Storages[]` here is the legacy NoSQL bucket — it is still usable for the legacy `app.uploadFile()` flow but is NOT a valid pgstore target.",
        CoexistingNoSQL: hasNoSql
          ? "This env also has a usable NoSQL (flexdb) InstanceId in EnvInfo.Databases[] (FlexDB Tag, typically tnt-...). Existing collections and `managePermissions(resourceType=\"noSqlDatabase\")` rules remain valid for that data."
          : "No usable NoSQL (flexdb) InstanceId in EnvInfo.Databases[] — do not assume app.database() / NoSQL MCP tools work. Cloud storage does not imply flexdb.",
        MysqlNotAvailable: hasMysql
          ? "MySQL instance(s) detected — see EnvInfo.MysqlInstances."
          : "No MySQL instance is provisioned for this env. Do NOT use `manageMysqlDatabase` / `queryMysqlDatabase` (those are MySQL-specific) and do NOT read the `relational-database-mcp-cloudbase` skill — that family targets MySQL, not CloudBase PG.",
        RecommendedSkills:
          "Read `postgresql-development-cloudbase` first for new PG code. `cloudbase-document-database-web-sdk` is still applicable for existing NoSQL collections in this env. Skip `relational-database-mcp-cloudbase` (MySQL-only) entirely.",
      }
    : {
        PrimaryBackend:
          "PostgreSQL is NOT provisioned in this env — this is a legacy NoSQL CloudBase backend.",
        BusinessDataAPI:
          "Use `app.database()` collections via `@cloudbase/js-sdk` for browser business data. Do not switch to `app.rdb()` here — PG is not available.",
        Permissions:
          "Use `managePermissions(resourceType=\"noSqlDatabase\", securityRule=...)` for collection rules. PG-only RLS guidance (e.g. `auth.uid()` SQL policies) does not apply here.",
        Storage:
          "Browser uploads use `app.uploadFile()` against the environment's storage bucket: `EnvInfo.Storages[0].Bucket`, or `EnvInfo.Storages[0].ExternalStorage.BucketName` when `Bucket` is empty and `ExternalStorage.Enabled` is true (shared bucket). Keep `cloudPath` as a normal path; the BasePath is handled by CloudBase.",
        MysqlNotAvailable: hasMysql
          ? "MySQL instance(s) detected — see EnvInfo.MysqlInstances."
          : "No MySQL instance in this env. `manageMysqlDatabase` / `queryMysqlDatabase` and the `relational-database-mcp-cloudbase` skill are not applicable.",
        RecommendedSkills:
          "Read `cloudbase-document-database-web-sdk` (and `cloud-storage-web` for uploads). `postgresql-development-cloudbase` and `relational-database-mcp-cloudbase` are not applicable to this env.",
      };

  // Only taken-over environments need different guidance. Classic responses
  // keep their existing hints byte-for-byte.
  const functionBackend = extractFunctionBackend(envInfo);
  const functionRuntimes = getFunctionRuntimeInfo(functionBackend);
  const functionsHint =
    functionBackend === "function_v2"
      ? `This environment uses the function_v2 backend (raw EnvInfo.Functions[0].Backend may appear as "cbf"; treat it as function_v2). Only ${functionRuntimes.nodejs.join(", ")} is supported (default: ${functionRuntimes.defaultRuntime}). Do NOT pass older Node.js versions (e.g. Nodejs18.15/Nodejs20.19) or non-Node runtimes. Default memorySize is ${functionRuntimes.defaultMemorySize ?? 1024} (0.5 vCPU / 1 GB, 0.5 CU); supported tiers are 1024, 2048 (1 vCPU / 2 GB, 1 CU), and 3072 (2 vCPU / 4 GB, 2 CU — submit 3072 for 4 GB).`
      : `This environment uses the SCF function backend. Supported Node.js runtimes: ${functionRuntimes.nodejs.join(", ")} (see EnvInfo.FunctionRuntimes for the full multi-language list).`;

  const hintsWithPgdoc = pgdocTakenOver
    ? {
        ...hints,
        BusinessDataAPI:
          "pgdoc is active: the document-database API (Web `app.database()` / `db.collection(...)`, Mini Program `wx.cloud.database()`, and the nosql HTTP API) is carried by PostgreSQL. Keep those SDK calls and HTTP paths — do NOT rewrite them into `app.rdb()` unless the task asks for a NEW PG business table.",
        Permissions:
          "pgdoc is active: CUSTOM collection security rules do not take effect. Use the four basic permissions (owner checks via `_openid`) or move validation into a cloud function. `managePermissions(resourceType=\"noSqlDatabase\", securityRule=...)` will not govern pgdoc collections. Direct SQL reads on PG are governed by GRANT / RLS instead.",
        CoexistingNoSQL:
          "RuntimeBackends lists provisioned resources only — it does not say whether the document API has been taken over. Here pgdoc has taken over; a Databases[] entry equal to a taken-over PG instance is its projection, not a flexdb tenant. Any remaining flexdb tenant still holds the original data and must be migrated explicitly.",
        Functions: functionsHint,
      }
    : {
        ...hints,
        Functions: functionsHint,
      };

  return {
    ...result,
    EnvInfo: {
      ...envInfo,
      RuntimeMode: runtimeMode,
      RuntimeBackends: {
        postgresql: hasPostgresql,
        nosql: hasNoSql,
        mysql: hasMysql,
      },
      RuntimeModeHints: hintsWithPgdoc,
      FunctionBackend: functionBackend,
      FunctionRuntimes: functionRuntimes,
    },
  };
}

/**
 * Keys written by later queryEnv(info) enrichers. Raw DescribeEnvInfo must
 * not overwrite them, even when EnvBaseInfo uses the same name.
 */
const ENV_INFO_OWNED_KEYS = new Set([
  "BillingInfo",
  "RuntimeMode",
  "RuntimeBackends",
  "RuntimeModeHints",
  "FunctionBackend",
  "FunctionRuntimes",
  "staticDomainRouteEnabled",
  "accessUrlReachable",
  "routeDisabled",
  "disabledAccessUrls",
]);

/**
 * Fill EnvInfo keys that Manager SDK getEnvInfo() dropped.
 *
 * getEnvInfo() copies DescribeEnvInfo EnvBaseInfo through a handwritten
 * allowlist, so newly added fields (and previously omitted ones such as
 * PostgreSQL, Meta, StaticStorages, LogServices) never reach callers.
 * Copy every missing key from the raw EnvBaseInfo. Values already present
 * on the SDK result stay. Billing and runtime enrichers still run around
 * this step and own their fields.
 */
async function enrichEnvInfoWithMissingFields(
  manager: any,
  result: any,
  envId: string,
): Promise<any> {
  const envInfo = result?.EnvInfo;
  if (!envInfo || typeof envInfo !== "object") {
    return result;
  }

  try {
    const capiResult = await manager.commonService("tcb", "2018-06-08").call({
      Action: "DescribeEnvInfo",
      Param: { EnvId: envId },
    });

    const envBaseInfo =
      capiResult?.EnvInfo?.EnvBaseInfo ||
      capiResult?.Response?.EnvInfo?.EnvBaseInfo;

    if (!envBaseInfo || typeof envBaseInfo !== "object" || Array.isArray(envBaseInfo)) {
      return result;
    }

    const filled: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(envBaseInfo)) {
      if (ENV_INFO_OWNED_KEYS.has(key) || value === undefined) {
        continue;
      }
      if ((envInfo as Record<string, unknown>)[key] !== undefined) {
        continue;
      }
      filled[key] = value;
    }

    if (Object.keys(filled).length === 0) {
      return result;
    }

    return {
      ...result,
      EnvInfo: {
        ...envInfo,
        ...filled,
      },
    };
  } catch {
    // A failed DescribeEnvInfo leaves the SDK payload unchanged.
    return result;
  }
}

export type EnvRuntimeBackends = {
  postgresql: boolean;
  nosql: boolean;
  mysql: boolean;
};

export type EnvRuntimeBackendSnapshot = {
  envId: string;
  runtimeMode: "postgresql" | "nosql";
  runtimeBackends: EnvRuntimeBackends;
};

export async function queryEnvRuntimeBackends(
  cloudBaseOptions: ExtendedMcpServer["cloudBaseOptions"],
  envId: string,
): Promise<EnvRuntimeBackendSnapshot> {
  const manager = await getCloudBaseManager({
    cloudBaseOptions: {
      ...cloudBaseOptions,
      envId,
    },
    requireEnvId: true,
  });
  let result = await manager.env.getEnvInfo();
  result = await enrichEnvInfoWithMissingFields(manager, result, envId);
  result = await enrichEnvInfoWithRuntimeMode(result, manager);

  const enrichedEnvInfo = result?.EnvInfo as
    | {
        RuntimeMode?: unknown;
        RuntimeBackends?: Partial<EnvRuntimeBackends>;
      }
    | undefined;
  const runtimeMode = enrichedEnvInfo?.RuntimeMode;
  const runtimeBackends = enrichedEnvInfo?.RuntimeBackends;
  if (
    (runtimeMode !== "postgresql" && runtimeMode !== "nosql") ||
    !runtimeBackends ||
    typeof runtimeBackends.postgresql !== "boolean" ||
    typeof runtimeBackends.nosql !== "boolean" ||
    typeof runtimeBackends.mysql !== "boolean"
  ) {
    throw new Error("CloudBase environment backend availability is unavailable.");
  }

  return {
    envId,
    runtimeMode,
    runtimeBackends: {
      postgresql: runtimeBackends.postgresql,
      nosql: runtimeBackends.nosql,
      mysql: runtimeBackends.mysql,
    },
  };
}

/**
 * Project gateway Route.Enable onto queryEnv(info) without mutating StaticDomain.
 *
 * StaticStorages[].StaticDomain stays the cloud-API nominal hostname.
 * Sibling field staticDomainRouteEnabled (and EnvInfo-level mirrors for the
 * primary store) tell callers whether the default hosting domain route is
 * actually reachable (Enable !== false). Matches queryHosting websiteConfig.
 */
async function enrichEnvInfoWithStaticDomainRouteEnabled(
  manager: any,
  result: any,
  envId?: string,
): Promise<any> {
  const envInfo = result?.EnvInfo;
  if (!envInfo || typeof envInfo !== "object") {
    return result;
  }

  const staticStorages = Array.isArray(envInfo.StaticStorages)
    ? envInfo.StaticStorages
    : null;
  if (!staticStorages || staticStorages.length === 0) {
    return result;
  }

  if (typeof manager?.env?.describeHttpServiceRoute !== "function") {
    return result;
  }

  const resolvedEnvId =
    (typeof envId === "string" && envId.trim()) ||
    (typeof envInfo.EnvId === "string" && envInfo.EnvId.trim()) ||
    undefined;
  if (!resolvedEnvId) {
    return result;
  }

  try {
    const routeResult = await manager.env.describeHttpServiceRoute({
      EnvId: resolvedEnvId,
      Limit: 1000,
    });
    const routes = flattenHttpServiceRoutes(routeResult);

    let primaryRouteEnabled: boolean | null = null;
    const enrichedStorages = staticStorages.map(
      (store: unknown, index: number) => {
        if (!store || typeof store !== "object" || Array.isArray(store)) {
          return store;
        }
        const record = store as Record<string, unknown>;
        const domain =
          typeof record.StaticDomain === "string" ? record.StaticDomain : "";
        if (!domain) {
          return store;
        }
        const reachable = isDomainPathReachableViaGateway(routes, domain, "/");
        if (index === 0) {
          primaryRouteEnabled = reachable;
        }
        return {
          ...record,
          staticDomainRouteEnabled: reachable,
        };
      },
    );

    const enrichment: Record<string, unknown> = {
      StaticStorages: enrichedStorages,
    };
    if (primaryRouteEnabled !== null) {
      enrichment.staticDomainRouteEnabled = primaryRouteEnabled;
      enrichment.accessUrlReachable = primaryRouteEnabled !== false;
      if (primaryRouteEnabled === false) {
        const primaryDomain =
          typeof (enrichedStorages[0] as Record<string, unknown> | undefined)
            ?.StaticDomain === "string"
            ? String(
                (enrichedStorages[0] as Record<string, unknown>).StaticDomain,
              )
            : "";
        enrichment.routeDisabled = true;
        if (primaryDomain) {
          enrichment.disabledAccessUrls = [`https://${primaryDomain}/`];
        }
      }
    }

    return {
      ...result,
      EnvInfo: {
        ...envInfo,
        ...enrichment,
      },
    };
  } catch {
    // Gateway route lookup is best-effort enrichment only.
    return result;
  }
}

function normalizeOptionalToolString(value: unknown) {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

/**
 * Build enhanced error message for queryEnv tool errors
 * Provides actionable guidance based on error patterns
 */
function buildEnvQueryErrorMessage(
  error: unknown,
  action: string,
  serviceInitialized?: boolean,
  consoleUrl?: string,
): string {
  const baseMessage = error instanceof Error ? error.message : String(error);

  // Check for common error patterns and provide specific guidance
  const hasInvalidParameterError = /400|invalid parameter|invalid argument|parameter value/i.test(baseMessage);
  const hasAuthError = /未登录|auth required|unauthorized|authentication|credential|token|secret/i.test(baseMessage);
  const hasNetworkError = /ECONNRESET|socket hang up|ETIMEDOUT|ENOTFOUND|timeout/i.test(baseMessage);
  const hasPermissionError = /permission|denied|forbidden|无权|拒绝/i.test(baseMessage);
  const hasEnvNotFoundError = /env|environment|环境.*不存在|not found/i.test(baseMessage);
  // "user not exist" from DescribeEnvs has two distinct causes: the account has
  // not enabled CloudBase yet, or the credential is environment-scoped.
  const hasUserNotExistError = /user not exist/i.test(baseMessage);

  const suggestions: string[] = [];

  if (hasInvalidParameterError) {
    suggestions.push(t("env.queryError.paramHeader"));
    suggestions.push(t("env.queryError.paramItem1"));
    suggestions.push(t("env.queryError.paramItem2"));
    suggestions.push(t("env.queryError.paramItem3"));
    suggestions.push(t("env.queryError.paramItem4", { action }));
  }

  if (hasAuthError) {
    // An expired temporary credential is not a lost login. Sending the caller
    // back through authorization does not renew the STS token and hides the
    // actual reason for the failure.
    if (isCredentialExpiredError(error)) {
      suggestions.push(t("credential.expired.env"));
    } else if (isCredentialScopeLimitedError(error)) {
      suggestions.push(t("credential.scopeLimited.env"));
    } else {
      suggestions.push(t("env.queryError.authHeader"));
      suggestions.push(t("env.queryError.authAdvice"));
    }
  }

  if (hasPermissionError) {
    suggestions.push(t("env.queryError.permissionHeader"));
    suggestions.push(t("env.queryError.permissionAdvice"));
  }

  if (hasUserNotExistError) {
    // Prefer the service state over the generic environment guidance: the tool
    // name itself contains "Env", which would otherwise match hasEnvNotFoundError.
    // 控制台链接按当前站点解析：国际站不能把人指到国内站开通页。
    const consoleDevUrl = consoleUrl ?? getConsoleDevUrl(undefined);
    suggestions.push(
      serviceInitialized === false
        ? t("env.queryError.tcbServiceNotEnabled", { consoleDevUrl })
        : serviceInitialized === true
          ? t("env.queryError.tcbServiceEnabledScope")
          : t("env.queryError.tcbServiceUnknown", { consoleDevUrl }),
    );
  } else if (hasEnvNotFoundError) {
    suggestions.push(t("env.queryError.envHeader"));
    suggestions.push(t("env.queryError.envAdvice"));
  }

  if (hasNetworkError) {
    suggestions.push(t("env.queryError.network"));
  }

  if (action === "usage" && suggestions.length === 0) {
    suggestions.push(t("env.queryError.usageHeader"));
    suggestions.push(t("env.queryError.stepAuthStatus"));
    suggestions.push(t("env.queryError.stepListEnv"));
    suggestions.push(
      t("env.queryError.usageStep3", { modules: ENV_USAGE_MODULE_VALUES.join(", ") }),
    );
  }

  if (action === "metrics" && suggestions.length === 0) {
    suggestions.push(t("env.queryError.metricsHeader"));
    suggestions.push(t("env.queryError.stepAuthStatus"));
    suggestions.push(t("env.queryError.stepListEnv"));
    suggestions.push(
      t("env.queryError.metricsStep3", { names: ENV_METRIC_NAME_VALUES.join(", ") }),
    );
    suggestions.push(t("env.queryError.metricsStep4"));
  }

  // If no specific pattern matched, provide general guidance
  if (suggestions.length === 0) {
    suggestions.push(t("env.queryError.generalHeader"));
    suggestions.push(t("env.queryError.generalStep1"));
    suggestions.push(t("env.queryError.generalStep2"));
    suggestions.push(t("env.queryError.generalStep3"));
  }

  return t("env.queryError.wrapper", {
    action,
    message: baseMessage,
    suggestions: suggestions.join("\n"),
  });
}

function normalizeOptionalToolBoolean(value: unknown) {
  return typeof value === "boolean" ? value : undefined;
}

/**
 * 解析 create 未显式传 region 时，实际会落到哪个地域。
 *
 * 必须与「会话 manager 使用的地域」同口径 —— cloudbase-manager.ts 里 manager 的 region
 * 由 `resolveSiteAndRegion(cloudBaseOptions)` 决定，解析链为：
 * cloudBaseOptions.region → TCB_REGION → 项目配置 / rc 绑定 → 站点默认地域
 * （国内站 ap-shanghai、国际站 ap-singapore）。
 *
 * 不要退回硬编码 ap-shanghai：国际站会话的默认地域是 ap-singapore，
 * 硬编码会让确认页展示的地域与实际创建出的环境所在地域不一致。
 */
function resolvePricingRegion(cloudBaseOptions: any): string {
  return resolveSiteAndRegion(cloudBaseOptions ?? {}).region;
}

/**
 * 从 describeBaasPackageList 查询某个 packageId 的人类可读套餐名。
 * 失败时返回 undefined，调用方降级为只显示 packageId。
 */
async function fetchPackageTitle(
  manager: any,
  packageId: string,
): Promise<string | undefined> {
  try {
    // 与 listPackages 同一个坑：漏传 PackageTypeList 会被服务端默认按 ["default"] 过滤，
    // basic 族（baas_pf_standard / baas_pf_enterprise 等）查不到，packageTitle 静默降级为 undefined。
    // 这里只需要「能查到名字」，与 manager-node 询价口径一致，故含 vip。
    const result = await manager.env.describeBaasPackageList({
      TargetAction: "new",
      Source: "qcloud",
      PackageTypeList: ["default", "vip", "basic", "trial"],
    });
    const packageList = result?.PackageList || [];
    const matched = packageList.find(
      (item: any) =>
        item?.BillTags === packageId || item?.PackageName === packageId,
    );
    if (matched) {
      return (
        matched.PackageTitle || matched.PackageName || matched.BillTags
      );
    }
    return undefined;
  } catch (error) {
    debug("fetchPackageTitle failed", { packageId, error });
    return undefined;
  }
}

/**
 * 查询环境的当前计费/套餐信息（PackageName、PackageId、Region、到期时间、PayMode）。
 * 失败时返回 undefined。
 */
async function fetchEnvBillingSummary(
  manager: any,
  envId: string,
): Promise<{
  packageName?: string;
  packageId?: string;
  region?: string;
  expireTime?: string;
  payMode?: string;
  isAutoRenew?: boolean;
} | undefined> {
  try {
    // describeBillingInfo 返回 EnvBillingInfoList；从中挑出 envId 对应项
    const billingResult = await manager.env.describeBillingInfo({ EnvId: envId });
    const billingList =
      billingResult?.EnvBillingInfoList ||
      billingResult?.Response?.EnvBillingInfoList ||
      billingResult?.Data?.EnvBillingInfoList ||
      [];
    const matched = Array.isArray(billingList)
      ? billingList.find((item: any) => item?.EnvId === envId) ?? billingList[0]
      : undefined;
    if (!matched) {
      return undefined;
    }
    return {
      packageName: matched.PackageName,
      packageId: matched.PackageId,
      region: matched.Region,
      expireTime: matched.ExpireTime,
      payMode: matched.PayMode,
      isAutoRenew: matched.IsAutoRenew,
    };
  } catch (error) {
    debug("fetchEnvBillingSummary failed", { envId, error });
    return undefined;
  }
}

/**
 * 询价新购价格。失败时返回 { error }。
 */
async function calculateCreatePrice(
  manager: any,
  params: { packageId: string; region: string; period: number },
): Promise<{ priceResult?: any; error?: string }> {
  try {
    const priceResult = await manager.env.calculatePackageCreatePrice({
      packageId: params.packageId,
      region: params.region,
      period: params.period,
    });
    return { priceResult };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    debug("calculatePackageCreatePrice failed", { params, error });
    return { error: message };
  }
}

/**
 * 询价续费价格。失败时返回 { error }。
 */
async function calculateRenewPrice(
  manager: any,
  envId: string,
  period: number,
): Promise<{ priceResult?: any; error?: string }> {
  try {
    const priceResult = await manager.env.calculatePackageRenewPrice({
      envId,
      period,
    });
    return { priceResult };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    debug("calculatePackageRenewPrice failed", { envId, period, error });
    return { error: message };
  }
}

/**
 * 询价变配价格（含退款）。失败时返回 { error }。
 */
async function calculateModifyPrice(
  manager: any,
  envId: string,
  newPackageId: string,
): Promise<{ priceResult?: any; error?: string }> {
  try {
    const priceResult = await manager.env.calculatePackageModifyPrice({
      envId,
      newPackageId,
    });
    return { priceResult };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    debug("calculatePackageModifyPrice failed", { envId, newPackageId, error });
    return { error: message };
  }
}

/**
 * 计费接口（billing PriceResult / DescribeBaasPackageList）的金额字段单位是「分」，不是「元」。
 * 契约旁证：DescribeBaasPackageList 的 UnitPrice（元）× 100 == create 询价的 TotalCost（分），
 * 四档套餐全部吻合。控制台同样处处 /100 展示（tea-console-buy 的 PricePartDetailResource.tsx、
 * ResPackItem.tsx、PricePartDetailPrivate.tsx）。漏掉这次换算会把 199 元的标准版
 * 报成「预计实付 ￥19900」。
 */
function fenToYuan(value: unknown): number {
  const amount = Number(value);
  return Number.isFinite(amount) ? amount / 100 : NaN;
}

/**
 * 把 PriceResult 格式化为人类可读的价格摘要。
 * 返回 { summary, detail }：summary 是一行短语，detail 是多行明细。
 */
function formatPriceSection(priceResult: any): {
  summary: string;
  detail: string;
} {
  if (!priceResult || typeof priceResult !== "object") {
    return { summary: t("env.price.empty"), detail: "" };
  }

  const currency = priceResult.Currency === "USD" ? "$" : "￥";
  // ⚠️ 计费接口 PriceResult 的金额字段单位是「分」，不是「元」。
  // 契约侧旁证：DescribeBaasPackageList 的 UnitPrice(元) × 100 == create 询价的 TotalCost(分)。
  // 控制台实现同样处处 /100 展示：tea-console-buy/src/components/PricePartDetailResource.tsx、
  // ResPackItem.tsx、PricePartDetailPrivate.tsx。此前漏了这次换算，
  // 导致 199 元的标准版被报成「预计实付 ￥19900」。
  const realTotalCost = fenToYuan(priceResult.RealTotalCost);
  const totalCost = fenToYuan(priceResult.TotalCost);
  const unitPrice = fenToYuan(priceResult.Price);
  const timeSpan = priceResult.TimeSpan;
  const TimeUnit = priceResult.TimeUnit || "";
  const refund = priceResult.Refund ? fenToYuan(priceResult.Refund) : undefined;

  const lines: string[] = [];
  let summary = "";

  if (Number.isFinite(realTotalCost) && realTotalCost > 0) {
    summary = t("env.price.estimatedReal", { currency, amount: realTotalCost });
    lines.push(t("env.price.lineRealTotal", { currency, amount: realTotalCost }));
  } else if (Number.isFinite(totalCost) && totalCost > 0) {
    summary = t("env.price.estimated", { currency, amount: totalCost });
    lines.push(t("env.price.lineTotal", { currency, amount: totalCost }));
  }

  if (Number.isFinite(totalCost) && totalCost > 0 && totalCost !== realTotalCost) {
    lines.push(t("env.price.lineOriginal", { currency, amount: totalCost }));
  }

  if (Number.isFinite(unitPrice) && unitPrice > 0) {
    lines.push(t("env.price.lineUnit", { currency, amount: unitPrice }));
  }

  if (timeSpan !== undefined && TimeUnit) {
    lines.push(t("env.price.lineDuration", { timeSpan, timeUnit: TimeUnit }));
  }

  if (refund !== undefined && Number.isFinite(refund) && refund > 0) {
    lines.push(t("env.price.lineRefund", { currency, amount: refund }));
    if (summary) {
      summary += t("env.price.refundSuffix", { currency, amount: refund });
    } else {
      summary = t("env.price.refundOnly", { currency, amount: refund });
    }
  }

  if (priceResult.Formula && typeof priceResult.Formula === "string") {
    lines.push(t("env.price.lineFormula", { formula: priceResult.Formula }));
  }

  return {
    summary: summary || t("env.price.missingTotal"),
    detail: lines.join("\n"),
  };
}

/**
 * 构建释放方式说明。manageEnv 当前未提供 destroy action，
 * 指向控制台让用户手动销毁。
 */
function buildReleaseMethodHint(): {
  method: string;
  consoleUrl: string;
  note: string;
} {
  return {
    method: t("env.release.method"),
    // 控制台域名按站点切：国际站是 console.tencentcloud.com
    consoleUrl: resolveEnvConsoleUrl(resolveSiteAndRegion({}).site),
    note: t("env.release.note"),
  };
}

/**
 * manageEnv 涉及计费的官方文档链接。来源：腾讯云开发 CloudBase 公开文档。
 * 任何 confirm 消息展示这些链接前不需要再次校验 URL 真实性。
 */
const MANAGE_ENV_DOC_LINKS = {
  // 包年包月套餐说明（个人版 / 标准版 / 企业版 / 企业高级版）
  package:
    "https://cloud.tencent.com/document/product/876/39093",
  // 计费能力项说明
  billingItems:
    "https://cloud.tencent.com/document/product/876/120713",
  // 资源点价格文档
  resourcePointPrice:
    "https://cloud.tencent.com/document/product/876/127357",
  // 预付费计费与到期释放（费用中心通用）
  prepayExpiry:
    "https://cloud.tencent.com/document/product/555/9618",
} as const;

/**
 * 把文档链接渲染为多行 markdown 列表文本。
 * filter 不传时全部展示。
 */
function renderDocLinksBlock(
  filter?: ReadonlyArray<keyof typeof MANAGE_ENV_DOC_LINKS>,
): string {
  const labels: Record<keyof typeof MANAGE_ENV_DOC_LINKS, string> = {
    package: t("env.docLink.package"),
    billingItems: t("env.docLink.billingItems"),
    resourcePointPrice: t("env.docLink.resourcePointPrice"),
    prepayExpiry: t("env.docLink.prepayExpiry"),
  };
  const entries = (filter ?? (Object.keys(MANAGE_ENV_DOC_LINKS) as Array<keyof typeof MANAGE_ENV_DOC_LINKS>))
    .map((k) => `- [${labels[k]}](${MANAGE_ENV_DOC_LINKS[k]})`)
    .join("\n");
  return t("env.docLink.header", { entries });
}

/**
 * 资源清单详细描述（对应控制台购买页"资源清单"段）。
 */
function buildResourceListText(): string {
  return t("env.resourceListText");
}

/**
 * 计费项披露（对应控制台购买页"计费项"段）。
 * 此处为静态披露，调用方在 confirm 消息中拼接即可。
 */
function buildBillingItemsText(): string {
  return t("env.billingItemsText");
}

/**
 * 计费方式披露（对应控制台购买页"计费方式"段）。
 * 针对用户传入的 packageId 判断套餐类型：
 * - 含 free/activity/trial/试用 等关键字视为免费体验版
 * - 其余视为付费套餐
 */
function buildBillingModeText(packageId: string | undefined): string {
  const id = (packageId || "").toLowerCase();
  const isFree =
    id.includes("free") ||
    id.includes("activity") ||
    id.includes("trial") ||
    id.includes("试用") ||
    id.includes("体验");
  if (isFree) {
    return t("env.billingMode.free");
  }
  return t("env.billingMode.paid");
}

/**
 * 资源释放方式详细说明（对应控制台购买页"资源释放方式"段）。
 * - 免费版：1 个月有效期 + 免费续期 + 停服(保留数据) + 1~7天回收站 + 释放(数据不可恢复)
 * - 付费版：到期未续费 → 停服(保留数据) + 1~7天可回收站找回 + 释放(数据不可恢复)
 * 任何时候都可在控制台主动销毁、关闭按量、退订加购资源。
 */
function buildReleaseMethodDetailText(packageId: string | undefined): string {
  const id = (packageId || "").toLowerCase();
  const isFree =
    id.includes("free") ||
    id.includes("activity") ||
    id.includes("trial") ||
    id.includes("试用") ||
    id.includes("体验");
  const lines: string[] = [t("env.releaseDetail.header")];
  if (isFree) {
    lines.push(t("env.releaseDetail.free"));
  } else {
    lines.push(t("env.releaseDetail.paidExpiry"));
    lines.push(t("env.releaseDetail.paidManual"));
  }
  return lines.join("\n");
}

/**
 * 预计费用披露段：把询价结果 + 周期说明 + 超额按量说明组合成人类可读文本。
 */
function buildPricingDisclosureText(
  packageId: string | undefined,
  priceSection: { summary: string; detail: string } | null,
  priceError: string | undefined,
  period: number,
): string {
  const id = (packageId || "").toLowerCase();
  const isFree =
    id.includes("free") ||
    id.includes("activity") ||
    id.includes("trial") ||
    id.includes("试用") ||
    id.includes("体验");
  const lines: string[] = [t("env.pricing.header")];

  if (isFree) {
    lines.push(t("env.pricing.freeLine"));
    lines.push(t("env.pricing.freeUnit"));
  } else {
    const paidSummary =
      priceSection?.summary ??
      (priceError
        ? t("env.pricing.inquiryFailed", { error: priceError })
        : t("env.price.empty"));
    lines.push(t("env.pricing.paidLine", { summary: paidSummary }));
    if (priceSection?.detail) {
      lines.push(priceSection.detail);
    }
    if (priceError && priceSection) {
      lines.push(t("env.pricing.partialMissing", { error: priceError }));
    }
    lines.push(t("env.pricing.period", { period }));
    lines.push(t("env.pricing.overage"));
  }
  return lines.join("\n");
}

function resolveToolAuthOptions(
  server: ExtendedMcpServer,
  overrides?: AuthOptions,
) {
  return resolveAuthOptions({
    ...overrides,
    serverAuthOptions: server.authOptions,
  });
}

export function registerEnvTools(server: ExtendedMcpServer) {
  // 获取 cloudBaseOptions，如果没有则为 undefined
  const cloudBaseOptions = server.cloudBaseOptions;

  // Default: env-scoped tools need a bound envId (domains / domain management use SDK this.envId).
  // manageEnv create/listPackages are account-level — use requireEnvId: false there only.
  const getManager = (options?: { requireEnvId?: boolean }) =>
    getCloudBaseManager({
      cloudBaseOptions,
      requireEnvId: options?.requireEnvId ?? true,
      mcpServer: server,
    });
  const getManagerForEnvQuery = (
    targetEnvId?: string,
    requireEnvId = true,
    region?: string,
  ) =>
    getCloudBaseManager({
      cloudBaseOptions: {
        ...cloudBaseOptions,
        ...(targetEnvId && targetEnvId !== cloudBaseOptions?.envId
          ? { envId: targetEnvId }
          : {}),
        ...(region ? { region } : {}),
      },
      requireEnvId,
      mcpServer: server,
    });

  /**
   * Best-effort service state probe for "user not exist" from DescribeEnvs.
   * Returns undefined when the probe cannot run, so the original error is
   * always returned instead of blocking on a second cloud API call.
   */
  const probeTcbServiceInitialized = async (
    region?: string,
  ): Promise<boolean | undefined> => {
    try {
      // 与主查询用同一个 region：跨地域查询时服务开通状态不能打回默认地域。
      const manager = await getManagerForEnvQuery(undefined, false, region);
      const response = await manager.commonService("tcb", "2018-06-08").call({
        Action: "CheckTcbService",
        Param: {},
      });
      const payload = response as
        | { Initialized?: unknown; Response?: { Initialized?: unknown } }
        | undefined;
      const initialized = payload?.Initialized ?? payload?.Response?.Initialized;
      return typeof initialized === "boolean" ? initialized : undefined;
    } catch {
      return undefined;
    }
  };

  const hasEnvId = typeof cloudBaseOptions?.envId === 'string' && cloudBaseOptions?.envId.length > 0;
  const supportedAuthActions = getSupportedAuthActions(server);
  const authActionEnum = [...supportedAuthActions] as [AuthAction, ...AuthAction[]];

  // auth - CloudBase (云开发) 开发阶段登录与环境绑定
  // 微信 IDE 使用票据认证，不需要登录工具
  if (server.ide !== 'wxide') {
  server.registerTool?.(
    "auth",
    {
      title: "env.authTitle",
      description: "env.authDescription",
      // MCP Apps：把这个工具关到入口面板上（点号嵌套，旧的扁平写法已 deprecated）。
      // 不设 visibility——缺省即 model+app；设成只含 "model" 会让宿主 reject 面板发起的 tools/call。
      ...mcpUiMeta("ui://cloudbase/get-started"),
      inputSchema: {
        action: z
          .enum(authActionEnum)
          .optional()
          .describe("env.schema.auth.action"),
        ...(supportedAuthActions.includes("start_auth")
          ? {
              authMode: z
                .enum(["device", "web"])
                .optional()
                .describe("env.schema.auth.authMode"),
              oauthEndpoint: z
                .string()
                .optional()
                .describe("env.schema.auth.oauthEndpoint"),
              clientId: z
                .string()
                .optional()
                .describe("env.schema.auth.clientId"),
              oauthCustom: z
                .boolean()
                .optional()
                .describe("env.schema.auth.oauthCustom"),
            }
          : {}),
        site: z
          .enum(["domestic", "intl"])
          .optional()
          .describe("env.schema.auth.site"),
        envId: z
          .string()
          .optional()
          .describe("env.schema.auth.envId"),
        region: z
          .string()
          .optional()
          .describe("env.schema.auth.region"),
        lang: z
          .enum(["zh", "en"])
          .optional()
          .describe("env.schema.auth.lang"),
        ...(supportedAuthActions.includes("login_by_api_key")
          ? {
              apiKey: z
                .string()
                .optional()
                .describe("env.schema.auth.apiKey"),
              apiKeyEnvId: z
                .string()
                .optional()
                .describe("env.schema.auth.apiKeyEnvId"),
            }
          : {}),
        ...(supportedAuthActions.includes("logout")
          ? {
              confirm: z
                .literal("yes")
                .optional()
                .describe("env.schema.auth.confirm"),
            }
          : {}),
        ...(supportedAuthActions.includes("get_temp_credentials")
          ? {
              reveal: z
                .boolean()
                .optional()
                .describe("env.schema.auth.reveal"),
            }
          : {}),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
        category: "env",
      },
    },
    async (rawArgs: {
      action?: AuthAction;
      authMode?: unknown;
      oauthEndpoint?: unknown;
      clientId?: unknown;
      oauthCustom?: unknown;
      site?: unknown;
      envId?: string;
      confirm?: unknown;
      reveal?: unknown;
      apiKey?: unknown;
      apiKeyEnvId?: unknown;
      region?: unknown;
      lang?: unknown;
    }) => {
      const action = rawArgs.action ?? "status";
      const authMode =
        rawArgs.authMode === "device" || rawArgs.authMode === "web"
          ? rawArgs.authMode
          : undefined;
      // 调用级站点/地域/语言（优先级高于实例配置与环境变量；底层解析链见 utils/site-map.ts）
      const toolSite = normalizeSite(rawArgs.site);
      const toolRegion =
        typeof rawArgs.region === "string" && rawArgs.region.trim().length > 0
          ? rawArgs.region.trim()
          : undefined;
      const toolLang = normalizeLang(rawArgs.lang);
      // 输出语言：调用级 lang > 实例 lang（createCloudBaseMcpServer / TCB_LANG / project.json）
      const outLang: Lang = toolLang ?? server.lang ?? "zh";
      // MCP Apps HTML is baked on resources/read after this call returns; remember
      // call-time lang even when telemetry wrapping is off (enableTelemetry: false).
      setPanelLang(toolLang);
      const oauthEndpoint = normalizeOptionalToolString(rawArgs.oauthEndpoint);
      const clientId = normalizeOptionalToolString(rawArgs.clientId);
      const oauthCustom = normalizeOptionalToolBoolean(rawArgs.oauthCustom);
      const envId = rawArgs.envId;
      // 只有调用方显式指定的环境才写进授权页 URL：启动配置/环境变量里的 envId
      // 是凭证绑定，不代表用户这次想在授权页切到哪个环境。
      const targetEnvId = normalizeEnvIdValue(envId);
      const confirm = rawArgs.confirm === "yes" ? "yes" : undefined;
      const reveal = normalizeOptionalToolBoolean(rawArgs.reveal) === true;

      // 显式站点：归一化为 domestic/intl，非法取值直接报错而不是静默忽略
      if (rawArgs.site !== undefined && rawArgs.site !== null && toolSite === undefined) {
        return buildJsonToolResult({
          ok: false,
          code: "INVALID_ARGS",
          message: t("env.auth.invalidSite", { site: String(rawArgs.site) }, outLang),
          next_step: buildAuthNextStep(action, {
            suggestedArgs: { action, site: "intl" },
          }),
        });
      }
      if (toolSite) {
        // 与 cli.ts 的 --site 语义一致：同步到环境变量与 cloudBaseOptions，
        // 让本次登录（OAuth 端点/授权页改写、API Key 换取网关）以及后续工具调用都按该站点解析
        process.env.TCB_SITE = toolSite;
        if (server.cloudBaseOptions) {
          server.cloudBaseOptions.site = toolSite;
        }
      }

      const resolvedAuthOptions = resolveToolAuthOptions(server, {
        authMode,
        oauthEndpoint,
        clientId,
        oauthCustom,
      });
      const authConfigSummary = buildAuthConfigSummary(resolvedAuthOptions);
      let deviceAuthInfo: DeviceFlowAuthInfo | undefined;
      const onDeviceCode = (info: DeviceFlowAuthInfo) => {
        deviceAuthInfo = info;
        setPendingAuthProgressState(info, "device");
        // emitDeviceAuthNotice(server, info);
      };
      const authChallenge = () => buildDeviceAuthChallengePayload(deviceAuthInfo);

      try {
        if (!supportedAuthActions.includes(action)) {
          return buildJsonToolResult({
            ok: false,
            code: "NOT_SUPPORTED",
            message: t("env.auth.actionNotSupported", { action }, outLang),
            next_step: buildAuthNextStep("status", {
              suggestedArgs: { action: "status" },
            }),
          });
        }

        if (action === "status") {
          const loginState = await peekLoginState({
            ...(toolSite ? { site: toolSite } : {}),
            ...(toolRegion ? { region: toolRegion } : {}),
          });
          const authFlowState = await getAuthProgressState();

          // Detect API Key mode (CLOUDBASE_API_KEY preferred, CLOUDBASE_APIKEY fallback)
          const apiKeyFromEnv = getCloudBaseApiKeyFromEnv();
          const isApiKeyMode = !!(apiKeyFromEnv && process.env.CLOUDBASE_ENV_ID);

          // 授权失败的真实原因（DENIED/EXPIRED/ERROR）必须原样透出，
          // 否则调用方无法区分"未登录"与"授权了但失败"
          const authFlowFailed =
            authFlowState.status === "DENIED" ||
            authFlowState.status === "EXPIRED" ||
            authFlowState.status === "ERROR";
          const authStatus = loginState
            ? "READY"
            : authFlowState.status === "PENDING"
              ? "PENDING"
              : authFlowFailed
                ? authFlowState.status
                : "REQUIRED";
          let envPreparation:
            | AuthEnvPreparationResult
            | undefined;
          const credentialBoundary = buildCredentialBoundaryPayload(
            cloudBaseOptions,
            outLang,
          );

          if (authStatus === "READY" && loginState) {
            envPreparation = await prepareAuthEnvironment({
              server,
              cloudBaseOptions,
              loginState,
            });
          }

          const statusMessage =
            authStatus === "READY"
              ? envPreparation?.message
                ? `${envPreparation.message} ${credentialBoundary.scope_note}`
                : credentialBoundary.scope_note
              : authStatus === "PENDING"
                ? t(
                    authFlowState.authMode === "web"
                      ? "env.auth.webPending"
                      : "env.auth.devicePending",
                    undefined,
                    outLang,
                  )
                : authFlowFailed
                  ? t(
                      "env.auth.deviceFailed",
                      { error: authFlowState.lastError ?? "" },
                      outLang,
                    )
                  : isCodeBuddyIde(server)
                    ? t("env.auth.notLoggedInCodeBuddy", undefined, outLang)
                    : t("env.auth.notLoggedIn", undefined, outLang);

          return buildJsonToolResult({
            ok: true,
            code: "STATUS",
            auth_status: authStatus,
            ...(toolSite ? { site: toolSite } : {}),
            ...(isApiKeyMode ? { auth_mode: "api_key" } : {}),
            ...(authFlowFailed && authFlowState.lastError
              ? { auth_error: authFlowState.lastError }
              : {}),
            ...credentialBoundary,
            auth_config: authConfigSummary,
            ...(envPreparation
              ? buildAuthEnvSetupPayload(envPreparation)
              : {
                  env_status: "NONE",
                  current_env_id: null,
                  ...buildEnvCandidatePayload([]),
                }),
            auth_challenge:
              authFlowState.status === "PENDING"
                ? buildDeviceAuthChallengePayload(authFlowState.authChallenge)
                : undefined,
            message: statusMessage,
            next_step:
              authStatus === "PENDING"
                ? buildAuthNextStep("status", {
                    suggestedArgs: { action: "status" },
                  })
                : authStatus === "READY"
                  ? envPreparation?.nextStep
                  : buildAuthRequiredNextStep(server),
          }, buildEnvCandidateUiMeta(server, envPreparation?.envCandidates));
        }

        if (action === "start_auth") {
          // API Key mode: exchange for temporary credentials
          const apiKeyFromEnv = getCloudBaseApiKeyFromEnv();
          if (apiKeyFromEnv && process.env.CLOUDBASE_ENV_ID) {
            // 项目级 key 与账号登录并存时，项目级优先——设备码/网页授权即使走完也不生效，
            // 所以短路段必须说清「怎么切」，否则用户会以为换号成功
            const removable = isEnvCredentialRemovableByLogout();
            const apiKeyEnvId = process.env.CLOUDBASE_ENV_ID;
            const switchHint =
              "\n" +
              (removable
                ? t("env.auth.apiKeySwitchHintRemovable", undefined, outLang)
                : t(
                    "env.auth.apiKeySwitchHintExternal",
                    {
                      varName: process.env.CLOUDBASE_API_KEY
                        ? "CLOUDBASE_API_KEY"
                        : "CLOUDBASE_APIKEY",
                    },
                    outLang,
                  ));
            const logoutNextStep = removable
              ? buildAuthNextStep("logout", {
                  suggestedArgs: { action: "logout", confirm: "yes" },
                })
              : undefined;
            // peek 发现回填的那份已失效时会把 env 清掉：那就不是「登录失败」，
            // 而是「旧 key 已经作废」，直接往下走正常登录流程
            let adoptedKeyDropped = false;
            try {
              const existingLoginState = await peekLoginState();
              if (existingLoginState) {
                return buildJsonToolResult({
                  ok: true,
                  code: "AUTH_READY",
                  message:
                    (await appendApiKeyCamWarningIfNeeded(
                      existingLoginState,
                      t("env.auth.apiKeyAutoLogin", undefined, outLang),
                    )) + switchHint,
                  auth_mode: "api_key",
                  envId: apiKeyEnvId,
                  ...(logoutNextStep ? { next_step: logoutNextStep } : {}),
                });
              }
              adoptedKeyDropped = !getCloudBaseApiKeyFromEnv();
            } catch (e) {
              // peekLoginState threw; log and fall through to diagnostic
              debug("start_auth: peekLoginState threw", { error: e instanceof Error ? e.message : String(e) });
            }

            if (!adoptedKeyDropped) {
              // API Key exchange failed: return diagnostic details
              const exchangeRegion = resolveApiKeyExchangeRegion();
              const endpoint =
                process.env.CLOUDBASE_API_ENDPOINT ||
                `https://${apiKeyEnvId}.${exchangeRegion ?? "ap-shanghai"}.tcb-api.tencentcloudapi.com`;
              const diagMessage =
                t("env.auth.apiKeyEnvExchangeFailed", undefined, outLang) +
                t(
                  "env.auth.apiKeyDiagEnv",
                  {
                    envId: String(apiKeyEnvId),
                    site: process.env.TCB_SITE || t("env.auth.siteUnset", undefined, outLang),
                    gatewayRegion:
                      exchangeRegion ?? t("env.auth.gatewayRegionDefault", undefined, outLang),
                    endpoint,
                  },
                  outLang,
                ) +
                switchHint;

              return buildJsonToolResult({
                ok: false,
                code: "API_KEY_AUTH_FAILED",
                message: diagMessage,
                auth_mode: "api_key",
                envId: apiKeyEnvId,
                endpoint,
                ...(logoutNextStep ? { next_step: logoutNextStep } : {}),
              });
            }
          }

          const region = server.cloudBaseOptions?.region || process.env.TCB_REGION;
          const auth = AuthSupervisor.getInstance({});
          const authFlowState = await getAuthProgressState();

          if (
            authFlowState.status === "PENDING" &&
            authFlowState.authMode === resolvedAuthOptions.authMode
          ) {
            const webPending = authFlowState.authMode === "web";
            return buildJsonToolResult({
              ok: true,
              code: "AUTH_PENDING",
              message: t(
                webPending
                  ? "env.auth.webPendingBrowser"
                  : "env.auth.devicePendingBrowser",
                undefined,
                outLang,
              ),
              ...(authFlowState.authChallenge
                ? {
                    auth_challenge: buildDeviceAuthChallengePayload(
                      authFlowState.authChallenge,
                    ),
                  }
                : {}),
              next_step: buildAuthNextStep("status", {
                suggestedArgs: { action: "status" },
              }),
            });
          }

          // 1. 如果已经有登录态，直接返回 AUTH_READY
          try {
            const existingLoginState = await peekLoginState();
            if (existingLoginState) {
              const envPreparation = await prepareAuthEnvironment({
                server,
                cloudBaseOptions,
                loginState: existingLoginState,
              });
              return buildJsonToolResult({
                ok: true,
                code: "AUTH_READY",
                message: envPreparation.message,
                auth_challenge: authChallenge(),
                ...buildAuthEnvSetupPayload(envPreparation),
                next_step: envPreparation.nextStep,
              });
            }
          } catch {
            // 忽略 getLoginState 错误，继续尝试发起登录
          }

          const validationError = getAuthConfigValidationError(resolvedAuthOptions);
          if (validationError) {
            return buildJsonToolResult({
              ok: false,
              code: "INVALID_ARGS",
              message: validationError,
              auth_config: authConfigSummary,
              next_step: buildAuthNextStep("start_auth", {
                suggestedArgs: {
                  action: "start_auth",
                  authMode: "device",
                  ...(targetEnvId ? { envId: targetEnvId } : {}),
                },
              }),
            });
          }

          // 2. 设备码模式：监听到 device code 即返回 AUTH_PENDING，后续由 toolbox 异步轮询并更新本地 credential
          const effectiveMode = resolvedAuthOptions.authMode;

          if (effectiveMode === "device") {
            let resolveCode: (() => void) | undefined;
            let rejectCode: ((reason?: unknown) => void) | undefined;
            const codeReady = new Promise<void>((resolve, reject) => {
              resolveCode = resolve;
              rejectCode = reject;
            });

            const deviceOnCode = (info: DeviceFlowAuthInfo) => {
              onDeviceCode(info);
              if (resolveCode) {
                resolveCode();
              }
            };

            try {
              // 启动 Device Flow，全流程由 toolbox 负责轮询和写入 credential，这里不等待完成。
              // 登录参数（含 TCB_SITE=intl 端点覆写与授权页改写）与 ensureLogin 共享同一 helper，
              // 避免此直连路径绕过国际站改写导致国际站账号拿到的仍是国内站链接
              const deviceSiteHints = {
                region: toolRegion ?? region,
                site: toolSite ?? server.cloudBaseOptions?.site,
                envId: targetEnvId,
              };
              // Site hints select the OAuth endpoint only. toolbox writes one flat credential.
              auth
                .loginByWebAuth({
                  ...buildDeviceLoginOptions(resolvedAuthOptions, deviceSiteHints),
                  onDeviceCode: deviceOnCode,
                })
                .then(() => {
                  resolveAuthProgressState();
                })
                .catch((err: unknown) => {
                  rejectAuthProgressState(err);
                  // 如果在拿到 device code 之前就失败，则唤醒当前调用并返回错误
                  if (!deviceAuthInfo && rejectCode) {
                    rejectCode(err);
                  }
                });
            } catch (err) {
              if (rejectCode) {
                rejectCode(err);
              }
            }

            try {
              await codeReady;
            } catch (err) {
              const message =
                err instanceof Error ? err.message : String(err ?? "unknown error");
              return buildJsonToolResult({
                ok: false,
                code: "AUTH_REQUIRED",
                message: t("env.auth.deviceInitFailed", { message }, outLang),
                next_step: buildAuthNextStep("start_auth", {
                  suggestedArgs: {
                    action: "start_auth",
                    authMode: "device",
                    ...(targetEnvId ? { envId: targetEnvId } : {}),
                  },
                }),
              });
            }

            if (!deviceAuthInfo) {
              return buildJsonToolResult({
                ok: false,
                code: "AUTH_REQUIRED",
                message: t("env.auth.deviceCodeMissing", undefined, outLang),
                next_step: buildAuthNextStep("start_auth", {
                  suggestedArgs: {
                    action: "start_auth",
                    authMode: "device",
                    ...(targetEnvId ? { envId: targetEnvId } : {}),
                  },
                }),
              });
            }

            const envCandidates = await fetchAvailableEnvCandidates(cloudBaseOptions, server);
            return buildJsonToolResult({
              ok: true,
              code: "AUTH_PENDING",
              message: t("env.auth.deviceStarted", undefined, outLang),
              auth_challenge: authChallenge(),
              ...buildEnvCandidatePayload(envCandidates),
              next_step: buildAuthNextStep("status", {
                suggestedArgs: { action: "status" },
              }),
            }, buildEnvCandidateUiMeta(server, envCandidates));
          }

          // 3. web 模式：与 device 同样提前返回，后台等待本机回调写凭据。
          // 不再 await ensureLogin —— 工具调用挂在浏览器回调上会先撞客户端请求超时。
          const WEB_AUTH_TIMEOUT_MS = 600_000;
          let webAwaitingStarted = false;
          let resolveAwaiting: (() => void) | undefined;
          let rejectAwaiting: ((reason?: unknown) => void) | undefined;
          const awaitingReady = new Promise<void>((resolve, reject) => {
            resolveAwaiting = resolve;
            rejectAwaiting = reject;
          });

          const webLoginOptions = buildWebLoginOptions(
            {
              region: toolRegion ?? region,
              site: toolSite ?? server.cloudBaseOptions?.site,
              envId: targetEnvId,
            },
            {
              callbackTimeoutMs: WEB_AUTH_TIMEOUT_MS,
              onAwaitingCallback: () => {
                webAwaitingStarted = true;
                setPendingAuthProgressState(
                  undefined,
                  "web",
                  Date.now() + WEB_AUTH_TIMEOUT_MS,
                );
                resolveAwaiting?.();
              },
            },
          );

          try {
            // toolbox 负责起本地 server、拉起浏览器、接收回调并写入 auth.json；
            // 这里只挂后台任务，不等待它完成
            auth
              .loginByWebAuth(
                webLoginOptions as Parameters<typeof auth.loginByWebAuth>[0],
              )
              .then(() => {
                resolveAuthProgressState();
                if (!webAwaitingStarted) {
                  rejectAwaiting?.(
                    new Error(t("env.auth.webStartTimeout", undefined, outLang)),
                  );
                }
              })
              .catch((err: unknown) => {
                rejectAuthProgressState(err);
                if (!webAwaitingStarted) {
                  rejectAwaiting?.(err);
                }
              });
          } catch (err) {
            rejectAwaiting?.(err);
          }

          // 信号始终不触发时也要在客户端超时前返回，不能把工具调用挂死
          const startTimeout = setTimeout(() => {
            if (!webAwaitingStarted) {
              rejectAwaiting?.(
                new Error(t("env.auth.webStartTimeout", undefined, outLang)),
              );
            }
          }, 15_000);
          try {
            await awaitingReady;
          } catch (err) {
            const message =
              err instanceof Error ? err.message : String(err ?? "unknown error");
            return buildJsonToolResult({
              ok: false,
              code: "AUTH_REQUIRED",
              message: t("env.auth.webInitFailed", { message }, outLang),
              next_step: buildAuthNextStep("start_auth", {
                suggestedArgs: { action: "start_auth", authMode: "web" },
              }),
            });
          } finally {
            clearTimeout(startTimeout);
          }

          return buildJsonToolResult({
            ok: true,
            code: "AUTH_PENDING",
            message: t("env.auth.webStarted", undefined, outLang),
            next_step: buildAuthNextStep("status", {
              suggestedArgs: { action: "status" },
            }),
          });
        }

        if (action === "login_by_api_key") {
          const toolApiKey = normalizeOptionalToolString(rawArgs.apiKey);
          const toolApiKeyEnvId = normalizeOptionalToolString(rawArgs.apiKeyEnvId);

          if (!toolApiKey || !toolApiKeyEnvId) {
            return buildJsonToolResult({
              ok: false,
              code: "INVALID_ARGS",
              message: t("env.auth.apiKeyArgsRequired", undefined, outLang),
              next_step: buildAuthNextStep("login_by_api_key", {
                suggestedArgs: { action: "login_by_api_key", apiKey: "<your-api-key>", apiKeyEnvId: "<your-env-id>" },
              }),
            });
          }

          // 写入 process.env（与 cli.ts 处理 --api-key/--env-id 的逻辑一致）
          process.env.CLOUDBASE_API_KEY = toolApiKey;
          process.env.CLOUDBASE_ENV_ID = toolApiKeyEnvId;

          try {
            // 显式 site/region 直接透传：显式 intl → ap-singapore 换取网关；
            // 国内站 key 不受影响（resolveApiKeyExchangeRegion 对 domestic/歧义回默认网关）
            const loginState = await peekLoginState({
              ...(toolSite ? { site: toolSite } : {}),
              ...(toolRegion ? { region: toolRegion } : {}),
            });
            if (loginState) {
              const envPreparation = await prepareAuthEnvironment({
                server,
                cloudBaseOptions,
                loginState,
              });
              return buildJsonToolResult({
                ok: true,
                code: "AUTH_READY",
                message: await appendApiKeyCamWarningIfNeeded(
                  loginState,
                  t("env.auth.apiKeySuccess", undefined, outLang),
                ),
                auth_mode: "api_key",
                ...buildAuthEnvSetupPayload(envPreparation),
                next_step: envPreparation.nextStep,
              });
            }

            // API Key 换取失败：清理 env vars 并返回诊断信息
            delete process.env.CLOUDBASE_API_KEY;
            delete process.env.CLOUDBASE_ENV_ID;

            const diagMessage =
              t("env.auth.apiKeyExchangeFailed", undefined, outLang) +
              t(
                "env.auth.apiKeyDiagLogin",
                {
                  envId: toolApiKeyEnvId,
                  site: process.env.TCB_SITE || t("env.auth.siteUnset", undefined, outLang),
                },
                outLang,
              );

            return buildJsonToolResult({
              ok: false,
              code: "API_KEY_AUTH_FAILED",
              message: diagMessage,
              auth_mode: "api_key",
              envId: toolApiKeyEnvId,
              next_step: buildAuthNextStep("login_by_api_key", {
                suggestedArgs: { action: "login_by_api_key", apiKey: "<your-api-key>", apiKeyEnvId: "<your-env-id>" },
              }),
            });
          } catch (error) {
            // 异常时清理 env vars
            delete process.env.CLOUDBASE_API_KEY;
            delete process.env.CLOUDBASE_ENV_ID;

            const message = error instanceof Error ? error.message : String(error);
            return buildJsonToolResult({
              ok: false,
              code: "API_KEY_AUTH_FAILED",
              message: t("env.auth.apiKeyException", { message }, outLang),
              auth_mode: "api_key",
              next_step: buildAuthNextStep("login_by_api_key", {
                suggestedArgs: { action: "login_by_api_key", apiKey: "<your-api-key>", apiKeyEnvId: "<your-env-id>" },
              }),
            });
          }
        }

        if (action === "set_env") {
          const loginState = await peekLoginState();
          if (!loginState) {
            return buildJsonToolResult({
              ok: false,
              code: "AUTH_REQUIRED",
              message: isCodeBuddyIde(server)
                ? t("env.auth.notLoggedInCodeBuddy", undefined, outLang)
                : t("env.auth.notLoggedInPeriod", undefined, outLang),
              next_step: buildAuthRequiredNextStep(server),
            });
          }

          const credentialBoundary = buildCredentialBoundaryPayload(
            cloudBaseOptions,
            outLang,
          );
          const envCandidates = isApiKeyCredentialMode(cloudBaseOptions)
            ? await fetchAvailableEnvCandidates(cloudBaseOptions, server)
            : await fetchAccountEnvCandidates(cloudBaseOptions);
          if (!envId) {
            return buildJsonToolResult({
              ok: false,
              code: "INVALID_ARGS",
              message: t("env.auth.setEnvIdRequired", undefined, outLang),
              ...credentialBoundary,
              ...buildEnvCandidatePayload(envCandidates),
              next_step: buildSetEnvNextStep(envCandidates),
            });
          }

          if (isApiKeyCredentialMode(cloudBaseOptions)) {
            // 优先凭据事实；兼容路径没有 binding.envId 时，用「凭据确实已解析」
            // 前提下声明的环境号兜底，避免护栏变成完全不拦。
            const pinnedEnvId =
              getCredentialBinding().envId ||
              (getCredentialSource() !== null
                ? process.env.CLOUDBASE_ENV_ID
                : undefined);
            if (pinnedEnvId && envId !== pinnedEnvId) {
              return buildJsonToolResult({
                ok: false,
                code: "CREDENTIAL_SCOPE_LIMITED",
                message: t(
                  "env.auth.credentialScopeLimited",
                  { pinnedEnvId, envId },
                  outLang,
                ),
                ...credentialBoundary,
                current_env_id: pinnedEnvId,
                ...buildEnvCandidatePayload(envCandidates),
              });
            }
            await envManager.setEnvId(envId);
            persistAuthBinding({
              site: toolSite,
              region: toolRegion,
              lang: toolLang,
            });
            return buildJsonToolResult({
              ok: true,
              code: "ENV_READY",
              message: t("env.auth.envReady", { envId }, outLang),
              current_env_id: envId,
              ...credentialBoundary,
            });
          }

          let target = envCandidates.find((item) => item.envId === envId);
          if (!target) {
            target = await resolveEnvCandidateByEnvId({
              envId,
              cloudBaseOptions,
              loginState,
            });
          }

          await envManager.setEnvId(envId);
          // 跨客户端通用事件推送（MCP 协议 notification，无 id）：任何客户端
          // （如 dsh-plugin 面板）都能通过 notifications/cloudbase/env_changed
          // 感知环境变更，替代客户端本地推断与兜底轮询。通知失败不影响主流程。
          void server.server
            .notification({
              method: "notifications/cloudbase/env_changed",
              params: { envId },
            })
            .catch(() => {});
          applyBoundEnvRegion(server, target?.region);
          persistAuthBinding({
            site: toolSite,
            region: toolRegion,
            lang: toolLang,
          });
          const regionHint = target?.region
            ? t("env.auth.regionHint", { region: target.region }, outLang)
            : target
              ? ""
              : t("env.auth.regionHintUnverified", undefined, outLang);
          return buildJsonToolResult({
            ok: true,
            code: "ENV_READY",
            message: t("env.auth.envReadyWithHint", { envId, regionHint }, outLang),
            ...credentialBoundary,
            current_env_id: envId,
            current_region: target?.region || credentialBoundary.current_region,
          });
        }

        if (action === "logout") {
          // 用户自己在 shell / 宿主配置里设的 API Key 变量，进程内删不掉，只能提示去源头改；
          // 按项目保存的那一份（我们回填的，或 login_by_api_key 写下的）能清，走正常登出。
          if (
            getCloudBaseApiKeyFromEnv() &&
            process.env.CLOUDBASE_ENV_ID &&
            !isEnvCredentialRemovableByLogout()
          ) {
            return buildJsonToolResult({
              ok: false,
              code: "LOGOUT_NOT_ALLOWED",
              message: t(
                "env.auth.logoutNotAllowedApiKey",
                {
                  varName: process.env.CLOUDBASE_API_KEY
                    ? "CLOUDBASE_API_KEY"
                    : "CLOUDBASE_APIKEY",
                },
                outLang,
              ),
              auth_mode: "api_key",
            });
          }

          if (confirm !== "yes") {
            return buildJsonToolResult({
              ok: false,
              code: "INVALID_ARGS",
              message: t("env.auth.logoutConfirmRequired", undefined, outLang),
              next_step: buildAuthNextStep("logout", {
                suggestedArgs: { action: "logout", confirm: "yes" },
              }),
            });
          }

          const { removed } = await logout();
          resetCloudBaseManagerCache();
          return buildJsonToolResult({
            ok: true,
            code: "LOGGED_OUT",
            removed_scopes: removed,
            message: removed.includes("project")
              ? t("env.auth.loggedOutProject", undefined, outLang)
              : t("env.auth.loggedOut", undefined, outLang),
          });
        }

        if (action === "get_temp_credentials") {
          const loginState = (await peekLoginState()) as Record<string, unknown> | null;
          if (!loginState) {
            return buildJsonToolResult({
              ok: false,
              code: "AUTH_REQUIRED",
              message: t("env.auth.tempCredNotLoggedIn", undefined, outLang),
              next_step: buildAuthRequiredNextStep(server),
            });
          }

          if (confirm !== "yes") {
            return buildJsonToolResult({
              ok: false,
              code: "INVALID_ARGS",
              message: t("env.auth.tempCredConfirmRequired", undefined, outLang),
              next_step: buildAuthNextStep("get_temp_credentials", {
                suggestedArgs: { action: "get_temp_credentials", confirm: "yes" },
              }),
            });
          }

          if (!isTemporaryCredentialLoginState(loginState)) {
            return buildJsonToolResult({
              ok: false,
              code: "UNSUPPORTED_CREDENTIAL_TYPE",
              message: t("env.auth.tempCredUnsupportedType", undefined, outLang),
            });
          }

          const secretId = normalizeOptionalToolString(loginState.secretId);
          const secretKey = normalizeOptionalToolString(loginState.secretKey);
          const token = normalizeOptionalToolString(loginState.token);
          if (!secretId || !secretKey || !token) {
            return buildJsonToolResult({
              ok: false,
              code: "INTERNAL_ERROR",
              message: t("env.auth.tempCredIncomplete", undefined, outLang),
            });
          }

          return buildJsonToolResult({
            ok: true,
            code: "TEMP_CREDENTIALS_READY",
            message: reveal
              ? t("env.auth.tempCredReadyReveal", undefined, outLang)
              : t("env.auth.tempCredReadyMasked", undefined, outLang),
            env_id: normalizeOptionalToolString(loginState.envId) ?? null,
            credentials: {
              secretId: reveal ? secretId : maskSensitiveValue(secretId),
              secretKey: reveal ? secretKey : maskSensitiveValue(secretKey),
              token: reveal ? token : maskSensitiveValue(token),
              masked: !reveal,
            },
          });
        }

        return buildJsonToolResult({
          ok: false,
          code: "NOT_SUPPORTED",
          message: t("env.auth.unsupportedAction", { action }, outLang),
          next_step: buildAuthNextStep("status", {
            suggestedArgs: { action: "status" },
          }),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return buildJsonToolResult({
          ok: false,
          code: "INTERNAL_ERROR",
          message: t("env.auth.internalError", { message }, outLang),
          auth_challenge: authChallenge(),
          next_step: buildAuthNextStep("status", {
            suggestedArgs: { action: "status" },
          }),
        });
      }
    },
  );
  } // end: wxide guard for auth tool

  // queryEnv - 环境查询（合并 listEnvs + getEnvInfo + getEnvAuthDomains + usage + metrics）
  const queryEnvHandler: (args: any) => Promise<any> = async ({
    action,
    alias,
    aliasExact,
    envId,
    region,
    limit,
    offset,
    fields,
    type,
    startDate,
    endDate,
    needUsageDetails,
    metricName,
    startTime,
    endTime,
    period,
    resourceID,
    subresourceID,
  }: {
      action: "list" | "info" | "domains" | "usage" | "metrics";
      alias?: string;
      aliasExact?: boolean;
      envId?: string;
      region?: (typeof TCB_QUERY_REGIONS)[number];
      limit?: number;
      offset?: number;
      fields?: EnvFieldName[];
      type?: EnvUsageModule[];
      startDate?: string;
      endDate?: string;
      needUsageDetails?: boolean;
      metricName?: string;
      startTime?: string;
      endTime?: string;
      period?: number;
      resourceID?: string;
      subresourceID?: string;
    }) => {
      try {
        let result;
        // `usage` 分支才有值：结构化载荷只放聚合，四层明细在文本回执里，这个信号给模型看。
        let usageDetailSignal: ReturnType<typeof summarizeUsageDetail>;
        // MCP Apps：`ui://cloudbase/env-credits` 挂在整个 queryEnv 上（resourceUri 是工具级单值），
        // 所以两个视图靠载荷里的 `kind` 分派：usage → 用量卡（credits，缺省），metrics → 指标卡。
        // 面板按 `ui/notifications/tool-result` 收到的 structuredContent 渲染；不带载荷的 action
        // （list/info/domains）面板退回本地兜底态。只读、best-effort：任何一步拿不到都不影响文本回执。
        let creditsPayload: EnvCreditsPayload | undefined;
        let metricsPayload: EnvMetricsPayload | undefined;
        // region 是否真正透传到按地域的 DescribeEnvs：环境级凭证会 pin 到绑定
        // envId 改走 describeEnvInfo（见下方 list 分支），此时 region 不生效，
        // 回执必须如实告知，避免调用方据此误判环境地域。
        let regionAppliedToQuery = false;
        // pinned 分支实际查询的 envId（可能是 CLOUDBASE_ENV_ID，与
        // cloudBaseOptions.envId 不一致）。回执里「只保留当前环境」必须按它过滤。
        let pinnedEnvId: string | undefined;
        // DescribeEnvs 权限被拒后降级到 DescribeEnvInfo 时写给调用方的说明。
        let listDegradedNote: string | undefined;

        switch (action) {
          case "list":
            try {
              const cloudbaseList = await getManagerForEnvQuery(undefined, false, region);

              // API Key / env-var pin: skip DescribeEnvs (STS often cannot list).
              // Account-level sessions that only pinned CLOUDBASE_ENV_ID via set_env
              // can still pass region/alias/envId to list other environments.
              // Hosted OAuth: 宿主（tcb-bff）显式声明 credentialScope: 'env'，签发的
              // 环境级 federated STS 调账号级 DescribeEnvs 会被拒（"invalid token"），
              // 同样 pin 到绑定 envId 降级为 describeEnvInfo。
              const isEnvScopedCredential =
                cloudBaseOptions?.credentialScope === "env" &&
                typeof cloudBaseOptions?.envId === "string" &&
                cloudBaseOptions.envId.length > 0;
              const envIdFromEnv =
                !cloudBaseOptions?.requestFn &&
                !process.env.CLOUDBASE_LOCAL_ENDPOINT &&
                (process.env.CLOUDBASE_ENV_ID ||
                  (isEnvScopedCredential ? cloudBaseOptions.envId : undefined));
              const shouldPinToEnvVar = Boolean(
                envIdFromEnv &&
                (isApiKeyCredentialMode(cloudBaseOptions) ||
                  isEnvScopedCredential ||
                  (!region && !alias && !envId)),
              );
              if (shouldPinToEnvVar && envIdFromEnv) {
                // 记录真正被查询的 envId：后面回执按它过滤，而不是按
                // cloudBaseOptions.envId（两者在 API Key 场景下可能不同）。
                pinnedEnvId = envIdFromEnv;
                try {
                  const envInfo = await cloudbaseList.env.describeEnvInfo({ EnvId: envIdFromEnv });
                  logCloudBaseResult(server.logger, envInfo);
                  // DescribeEnvInfo 返回结构: { EnvInfo: { EnvBaseInfo: { EnvId, Alias, ... }, BillingInfo, ... } }
                  // 需要提取 EnvBaseInfo 作为扁平 env 对象以匹配 DescribeEnvs 返回格式
                  const baseInfo = envInfo?.EnvInfo?.EnvBaseInfo;
                  if (baseInfo) {
                    result = { EnvList: [baseInfo] };
                  } else if (envInfo?.EnvInfo) {
                    // 兼容: 如果没有 EnvBaseInfo 但有 EnvInfo，尝试直接使用
                    result = { EnvList: [{ EnvId: envIdFromEnv, ...envInfo.EnvInfo }] };
                  } else {
                    result = { EnvList: [{ EnvId: envIdFromEnv }] };
                  }
                } catch (envInfoError) {
                  debug("DescribeEnvInfo 失败，返回基础环境信息:", envInfoError instanceof Error ? envInfoError : new Error(String(envInfoError)));
                  result = { EnvList: [{ EnvId: envIdFromEnv }] };
                }
                // 给调用方 AI 说明降级原因，避免误判为"账号只有一个环境"
                if (isEnvScopedCredential) {
                  result = {
                    ...result,
                    scope_note: t("env.list.singleEnvDegradedNote", { envId: envIdFromEnv }),
                  };
                }
              } else {
                // 走到这里说明没有 pin 到绑定环境，region 会随 manager 透传到
                // DescribeEnvs 的 X-TC-Region
                regionAppliedToQuery = Boolean(region);
                // Use commonService to call DescribeEnvs with filter parameters
                // Filter parameters match the reference conditions provided by user
                result = await cloudbaseList.commonService("tcb", "2018-06-08").call({
                  Action: "DescribeEnvs",
                  // 过滤口径与 cloudbase-manager 共用一份，别在这里另写白名单
                  Param: buildDescribeEnvsFilter(),
                });
                logCloudBaseResult(server.logger, result);
                // Transform response format to match original listEnvs() format
                if (result && result.EnvList) {
                  result = { EnvList: result.EnvList };
                } else if (result && result.Data && result.Data.EnvList) {
                  result = { EnvList: result.Data.EnvList };
                } else {
                  // Fallback to original method if format is unexpected
                  debug("Unexpected response format, falling back to listEnvs()");
                  result = await cloudbaseList.env.listEnvs();
                  logCloudBaseResult(server.logger, result);
                }
              }
            } catch (error) {
              debug("获取环境列表时出错，尝试降级到 listEnvs():", error instanceof Error ? error : new Error(String(error)));
              // 账号级 DescribeEnvs 被 CAM 拒绝时，listEnvs() 打的是同一个账号级
              // 接口，重试必然再失败。改用环境级 DescribeEnvInfo 按绑定 envId 返回，
              // 并在回执里写明降级原因。判据只认 invalid token，其它故障保持原兜底。
              const boundEnvId = isAccountListPermissionRejection(error)
                ? resolveBoundEnvIdForListFallback(cloudBaseOptions)
                : undefined;
              let degraded = false;
              if (boundEnvId) {
                try {
                  const cloudbaseList = await getManagerForEnvQuery(undefined, false, region);
                  const envInfo = await cloudbaseList.env.describeEnvInfo({ EnvId: boundEnvId });
                  logCloudBaseResult(server.logger, envInfo);
                  const baseInfo = envInfo?.EnvInfo?.EnvBaseInfo;
                  result = {
                    EnvList: [
                      baseInfo ??
                        (envInfo?.EnvInfo
                          ? { EnvId: boundEnvId, ...envInfo.EnvInfo }
                          : { EnvId: boundEnvId }),
                    ],
                  };
                  pinnedEnvId = boundEnvId;
                  regionAppliedToQuery = false;
                  listDegradedNote = t("env.list.accountListPermissionDegradedNote", {
                    envId: boundEnvId,
                  });
                  degraded = true;
                } catch (envInfoError) {
                  debug("DescribeEnvs 权限不足后降级到 DescribeEnvInfo 也失败:", envInfoError instanceof Error ? envInfoError : new Error(String(envInfoError)));
                }
              }
              if (!degraded) {
                // Fallback to original method on error
                try {
                  const cloudbaseList = await getManagerForEnvQuery(undefined, false, region);
                  regionAppliedToQuery = Boolean(region);
                  result = await cloudbaseList.env.listEnvs();
                  logCloudBaseResult(server.logger, result);
                } catch (fallbackError) {
                  const toolPayloadResult = toolPayloadErrorToResult(fallbackError);
                  if (toolPayloadResult) {
                    return toolPayloadResult;
                  }
                  debug("降级到 listEnvs() 也失败:", fallbackError instanceof Error ? fallbackError : new Error(String(fallbackError)));
                  const fallbackMessage =
                    fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
                  const serviceInitialized = /user not exist/i.test(fallbackMessage)
                    ? await probeTcbServiceInitialized(region)
                    : undefined;
                  const enhancedMessage = buildEnvQueryErrorMessage(
                    fallbackError,
                    "list",
                    serviceInitialized,
                    getConsoleDevUrl(undefined, undefined, server.cloudBaseOptions?.site),
                  );
                  return buildTextErrorResult(enhancedMessage, {
                    code: resolveErrorCode(fallbackError),
                  });
                }
              }
            }
            result = buildEnvQueryListResult({
              result,
              cloudBaseOptions,
              hasEnvId,
              regionApplied: regionAppliedToQuery,
              targetEnvId: pinnedEnvId,
              degradedNote: listDegradedNote,
              filters: {
                alias,
                aliasExact,
                envId,
                region,
                limit,
                offset,
                fields,
              },
            });
            break;

          case "info":
            const cloudbaseInfo = await getManagerForEnvQuery(envId);
            result = await cloudbaseInfo.env.getEnvInfo();
            logCloudBaseResult(server.logger, result);
            result = await enrichEnvInfoWithBilling({
              manager: cloudbaseInfo,
              result,
              envId,
              logger: server.logger,
            });
            // Fill EnvBaseInfo keys the SDK allowlist dropped. Runs before
            // static-domain and runtime enrichers so those still own their fields.
            if (envId) {
              result = await enrichEnvInfoWithMissingFields(cloudbaseInfo, result, envId);
            }
            // Project gateway Route.Enable next to StaticDomain (do not rewrite StaticDomain).
            result = await enrichEnvInfoWithStaticDomainRouteEnabled(
              cloudbaseInfo,
              result,
              envId,
            );
            result = await enrichEnvInfoWithRuntimeMode(result, cloudbaseInfo);
            break;

          case "domains":
            // 与 info/usage/metrics 对齐：必须落到调用方指定的 envId。
            // 之前用 getManager() 会静默返回「当前绑定环境」的域名，
            // 传了别的 envId 时会拿到错误对象（配 Web 安全域名时尤其危险）。
            const cloudbaseDomains = await getManagerForEnvQuery(envId);
            result = await cloudbaseDomains.env.getEnvAuthDomains();
            logCloudBaseResult(server.logger, result);
            if (result && typeof result === "object" && !Array.isArray(result)) {
              const domainsResult = result as unknown as Record<string, unknown>;
              const localDevHint = buildLocalDevDomainHint();
              const simplifiedDomains = simplifyEnvDomains(domainsResult.Domains);
              const localDevSummary = summarizeConfiguredLocalDevEntries(
                Array.isArray(simplifiedDomains)
                  ? (simplifiedDomains as Array<{ Domain?: unknown }>)
                  : [],
              );
              result = {
                ...domainsResult,
                Domains: simplifiedDomains,
                localDevHint,
                localDevStatus: {
                  requiresExactCurrentOrigin: true,
                  browserUploadReady: false,
                  coverageConfirmed: false,
                  doNotAssumeConfiguredEntriesAreSufficient: true,
                  canAutoDetermineCurrentOrigin: false,
                  hasAnyConfiguredLocalEntry: localDevSummary.hasAnyConfiguredLocalEntry,
                  configuredEntries: localDevSummary.configuredEntries,
                  note: t("env.domainStatus.note"),
                },
                next_step_template: {
                  tool: "manageEnv",
                  action: "addSecurityDomain",
                  domains: ["<actual-browser-host>:<actual-browser-port>"],
                  note: t("env.domainStatus.nextStepNote"),
                },
              };
            }
            break;

          case "usage": {
            // Explicit EnvId is required (DescribeEnvPostpayPackage / credits APIs reject missing EnvId).
            const usageEnvId = normalizeOptionalToolString(envId);
            if (!usageEnvId) {
              throw new Error(t("env.usage.envIdRequired"));
            }
            const modules = resolveEnvUsageModules(type);
            // 默认不展开四层明细：4 个环境实测，一次全模块查询的原始明细 4.5 万–5.4 万字符，
            // 而默认该给的是「模块合计」+ 近 7 天合计（裁剪后 163–661 字符）。
            // 要指标 / 资源类型 / 逐日传 needUsageDetails: true。
            const includeDetails =
              typeof needUsageDetails === "boolean" ? needUsageDetails : false;
            const cloudbaseUsage = await getManagerForEnvQuery(usageEnvId);
            const accountCircle = await cloudbaseUsage.env.describeEnvAccountCircle({
              EnvId: usageEnvId,
            });
            logCloudBaseResult(server.logger, accountCircle);
            const dateRange = resolveEnvUsageDateRange({
              startDate,
              endDate,
              accountCircle,
            });
            const modulesFiltered = Array.isArray(type) && type.length > 0;
            // 账单聚合（`DescribeCreditsUsage`）只认"整周期 + 全模块"：它没有模块参数，
            // 传入非周期范围实测会返回全零。所以这里先判能不能用，不能用就回退到分项求和。
            const cycleStart = extractAccountCircleDate(accountCircle?.StartTime);
            const cycleEnd = extractAccountCircleDate(accountCircle?.EndTime);
            const cycleAligned =
              dateRange.dateSource === "accountCircle" ||
              (cycleStart === dateRange.startDate && cycleEnd === dateRange.endDate);
            let billing: CreditsBillingLike | null = null;
            if (!modulesFiltered && cycleAligned) {
              try {
                const billingRaw = await cloudbaseUsage.commonService("tcb", "2018-06-08").call({
                  Action: "DescribeCreditsUsage",
                  Param: {
                    EnvId: usageEnvId,
                    StartDate: dateRange.startDate,
                    EndDate: dateRange.endDate,
                  },
                });
                logCloudBaseResult(server.logger, billingRaw);
                billing = pickCreditsBilling(billingRaw);
              } catch (billingError) {
                // 读不到账单不影响明细：头部退回分项求和，面板标 `source: "detail"`。
                debug(
                  "queryEnv(usage) DescribeCreditsUsage 失败，头部回退到分项求和:",
                  billingError instanceof Error ? billingError : new Error(String(billingError)),
                );
              }
            }
            // 上游**总是**要明细：面板的柱子、卡片的指标/资源类型两层、回执的 DailyTotals 都靠它。
            // 「省 token」省的是回执（下面裁剪），不是这一次请求——多花的只是这次响应本身的字节。
            const usageDetail = await cloudbaseUsage.env.describeCreditsUsageDetail({
              EnvId: usageEnvId,
              Modules: modules,
              StartDate: dateRange.startDate,
              EndDate: dateRange.endDate,
              NeedUsageDetails: true,
            });
            logCloudBaseResult(server.logger, usageDetail);
            // 回执裁剪与面板载荷分开做：面板要逐日数据画柱子、要指标与资源类型两层，回执只给模块合计。
            // 两份数据同源，所以人和模型看到的是同一组数，不是一个多一个少。
            const receiptUsages = includeDetails
              ? (usageDetail?.Usages ?? [])
              : (trimUsageForReceipt(usageDetail?.Usages) ?? []);
            const receiptDaily = includeDetails ? undefined : buildReceiptDailyTotals(usageDetail?.Usages);
            // Record 而非字面类型：`Credits` 要等面板载荷算完（套餐码在后面才取到）再挂上去。
            const usageResult: Record<string, unknown> = {
              EnvId: usageEnvId,
              Modules: modules,
              StartDate: dateRange.startDate,
              EndDate: dateRange.endDate,
              DateSource: dateRange.dateSource,
              NeedUsageDetails: includeDetails,
              AccountCircle: {
                StartTime: accountCircle?.StartTime,
                EndTime: accountCircle?.EndTime,
                HistoryTime: accountCircle?.HistoryTime ?? [],
                RequestId: accountCircle?.RequestId,
              },
              Usages: receiptUsages,
              ...(receiptDaily && receiptDaily.length ? { DailyTotals: receiptDaily } : {}),
              RequestId: usageDetail?.RequestId,
            };
            result = usageResult;
            // 深度信号按**上游**这次真拿到了几层来数，不按裁剪后的回执数：回执默认只到模块层，
            // 用它数会得出「这工具最多给模块」，正是这条信号要防的误判。
            usageDetailSignal = summarizeUsageDetail(usageDetail?.Usages);

            // 面板载荷：套餐码与环境别名只能从环境信息里取（DescribeEnvInfo），
            // 这是本 action 为面板多付的一次只读调用；失败就降级，不影响回执。
            let creditsEnvInfo: any;
            try {
              creditsEnvInfo = await cloudbaseUsage.env.describeEnvInfo({
                EnvId: usageEnvId,
              });
              logCloudBaseResult(server.logger, creditsEnvInfo);
            } catch (envInfoError) {
              debug(
                "queryEnv(usage) describeEnvInfo 失败，面板按字段缺失降级:",
                envInfoError instanceof Error ? envInfoError : new Error(String(envInfoError)),
              );
            }
            const creditsBaseInfo = creditsEnvInfo?.EnvInfo?.EnvBaseInfo;
            const creditsBilling = creditsEnvInfo?.EnvInfo?.BillingInfo;
            const creditsPlanRaw =
              (typeof creditsBaseInfo?.PackageId === "string" && creditsBaseInfo.PackageId) ||
              (typeof creditsBaseInfo?.PackageName === "string" &&
                creditsBaseInfo.PackageName) ||
              null;
            const creditsPlace = resolveSiteAndRegion({
              site: cloudBaseOptions?.site,
              region:
                (typeof creditsBaseInfo?.Region === "string" && creditsBaseInfo.Region) ||
                region,
            });
            creditsPayload = buildEnvCreditsPayload({
              envId: usageEnvId,
              envAlias: typeof creditsBaseInfo?.Alias === "string" ? creditsBaseInfo.Alias : null,
              planRaw: creditsPlanRaw,
              usages: usageDetail?.Usages ?? null,
              site: creditsPlace.site,
              region: creditsPlace.region,
              expired: isBillingExpired(creditsBilling),
              isolatedDaysLeft: resolveIsolatedDaysLeft(creditsBilling),
              // 余额没有只读来源（仓里没有对应调用路径）→ 传 null，面板隐藏该行。
              balance: null,
              // 显式告知"本次查询被 type 过滤过"：此时 Usages 只是被选模块的子集，
              // 配全量配额会得出错误结论（详见 env-credits-payload.ts）。
              modulesFiltered,
              billing,
            });
            // 同一份汇总也给到模型：分模块行是明细、加起来不等于总额（账单侧还有未归到
            // 模块的部分，且配额耗尽时会封顶），所以头部数字直接给，别让调用方自己加。
            if (creditsPayload?.credits) {
              usageResult.Credits = creditsPayload.credits;
            }
            break;
          }

          case "metrics": {
            const metricsEnvId = normalizeOptionalToolString(envId);
            if (!metricsEnvId) {
              throw new Error(t("env.metrics.envIdRequired"));
            }
            const resolvedMetricName = resolveEnvMetricName(metricName);
            const timeRange = resolveEnvMetricTimeRange({ startTime, endTime });
            const resolvedPeriod = resolveEnvMetricPeriod(period);
            const resolvedResourceId = resolveEnvMetricResourceId(
              resolvedMetricName,
              resourceID,
            );
            const resolvedSubresourceId = normalizeOptionalToolString(subresourceID);
            const cloudbaseMetrics = await getManagerForEnvQuery(metricsEnvId);
            if (typeof cloudbaseMetrics?.monitor?.describeCurveData !== "function") {
              throw new Error(t("env.metrics.curveUnsupported"));
            }
            const curveParams: {
              MetricName: EnvMetricName;
              StartTime: string;
              EndTime: string;
              Period?: EnvMetricPeriod;
              ResourceID?: string;
              SubresourceID?: string;
            } = {
              MetricName: resolvedMetricName,
              StartTime: timeRange.startTime,
              EndTime: timeRange.endTime,
            };
            if (resolvedPeriod !== undefined) {
              curveParams.Period = resolvedPeriod;
            }
            if (resolvedResourceId) {
              curveParams.ResourceID = resolvedResourceId;
            }
            if (resolvedSubresourceId) {
              curveParams.SubresourceID = resolvedSubresourceId;
            }
            const curve = await cloudbaseMetrics.monitor.describeCurveData(curveParams);
            logCloudBaseResult(server.logger, curve);
            result = {
              EnvId: metricsEnvId,
              MetricName: resolvedMetricName,
              StartTime: timeRange.startTime,
              EndTime: timeRange.endTime,
              TimeSource: timeRange.timeSource,
              Period: resolvedPeriod ?? curve?.Period,
              ResourceID: resolvedResourceId,
              SubresourceID: resolvedSubresourceId,
              Curve: curve,
              Summary: summarizeEnvMetricCurve(curve ?? {}),
            };

            // 指标卡载荷：与 usage 同样 best-effort 取一次环境信息，只为品牌条的身份行
            // （别名 + 套餐）；失败就按字段缺失降级（面板身份回退站点人话）。
            // 曲线已在 buildEnvMetricsPayload 里按上限均匀抽样——`Curve` 原样不进载荷。
            let metricsEnvInfo: any;
            try {
              metricsEnvInfo = await cloudbaseMetrics.env.describeEnvInfo({
                EnvId: metricsEnvId,
              });
              logCloudBaseResult(server.logger, metricsEnvInfo);
            } catch (envInfoError) {
              debug(
                "queryEnv(metrics) describeEnvInfo 失败，面板按字段缺失降级:",
                envInfoError instanceof Error ? envInfoError : new Error(String(envInfoError)),
              );
            }
            const metricsBaseInfo = metricsEnvInfo?.EnvInfo?.EnvBaseInfo;
            const metricsPlanRaw =
              (typeof metricsBaseInfo?.PackageId === "string" && metricsBaseInfo.PackageId) ||
              (typeof metricsBaseInfo?.PackageName === "string" &&
                metricsBaseInfo.PackageName) ||
              null;
            const metricsPlace = resolveSiteAndRegion({
              site: cloudBaseOptions?.site,
              region:
                (typeof metricsBaseInfo?.Region === "string" && metricsBaseInfo.Region) ||
                region,
            });
            metricsPayload = buildEnvMetricsPayload({
              envId: metricsEnvId,
              envAlias:
                typeof metricsBaseInfo?.Alias === "string" ? metricsBaseInfo.Alias : null,
              metricName: resolvedMetricName,
              site: metricsPlace.site,
              region: metricsPlace.region,
              planRaw: metricsPlanRaw,
              periodSeconds:
                resolvedPeriod ??
                (typeof curve?.Period === "number" ? curve.Period : null),
              summary: result.Summary,
              curve,
            });
            break;
          }

          default:
            throw new Error(t("env.queryError.unsupportedAction", { action }));
        }

        const responseText = JSON.stringify(result, null, 2);

        return {
          content: [
            {
              type: "text",
              text: responseText,
            },
          ],
          // 面板契约（见 resources/env-credits.ts 的 EnvCreditsPayload / EnvMetricsPayload）：
          // usage 带用量载荷、metrics 带指标载荷（同一资源、按 kind 分派）；
          // 文本回执逐字不变，不支持 UI 的客户端拿到的是纯加法。
          //
          // `usage_detail` 是**给模型**的（面板不读，故不进 EnvCreditsPayload）：
          // 结构化载荷只有模块聚合，而文本回执里有四层明细。只读结构化载荷的模型曾据此断言
          // 「工具最多到模块级、只有平台版才有明细」（2026-11-04），这个键把"还能往下钻"说出来。
          ...(creditsPayload || metricsPayload
            ? {
                structuredContent: {
                  ...(creditsPayload ?? metricsPayload),
                  ...(creditsPayload && usageDetailSignal
                    ? { usage_detail: usageDetailSignal }
                    : {}),
                },
              }
            : {}),
        };
      } catch (error) {
        const toolPayloadResult = toolPayloadErrorToResult(error);
        if (toolPayloadResult) {
          return toolPayloadResult;
        }
        const errorMessage = error instanceof Error ? error.message : String(error);
        const serviceInitialized = /user not exist/i.test(errorMessage)
          ? await probeTcbServiceInitialized(region)
          : undefined;
        const enhancedMessage = buildEnvQueryErrorMessage(
          error,
          action,
          serviceInitialized,
          getConsoleDevUrl(undefined, undefined, server.cloudBaseOptions?.site),
        );
        return buildTextErrorResult(enhancedMessage, { code: resolveErrorCode(error) });
      }
    };

  // Register primary tool name (queryEnv)
  const queryEnvToolSchema = {
    title: "env.queryTitle",
    description: "env.queryDescription",
    // MCP Apps：把环境资源用量面板挂到查询工具上（action="usage" 时最有用；其它 action 只是同屏可见）。
    // 不设 visibility——缺省即 model+app；设成只含 "model" 会让宿主 reject 面板发起的 tools/call。
    ...mcpUiMeta("ui://cloudbase/env-credits"),
    inputSchema: {
      action: z
        .enum(["list", "info", "domains", "usage", "metrics"])
        .describe("env.schema.query.action"),
      alias: z.string().optional().describe("env.schema.query.alias"),
      aliasExact: z.boolean().optional().describe("env.schema.query.aliasExact"),
      envId: z
        .string()
        .optional()
        .describe("env.schema.query.envId"),
      region: z
        .enum(TCB_QUERY_REGIONS)
        .optional()
        .describe("env.schema.query.region"),
      limit: z.number().int().positive().optional().describe("env.schema.query.limit"),
      offset: z.number().int().min(0).optional().describe("env.schema.query.offset"),
      fields: z
        .array(z.enum(DEFAULT_ENV_FIELDS)).max(DEFAULT_ENV_FIELDS.length)
        .optional()
        .describe("env.schema.query.fields"),
      type: z
        .array(z.enum(ENV_USAGE_MODULE_VALUES)).max(ENV_USAGE_MODULE_VALUES.length)
        .optional()
        .describe("env.schema.query.type"),
      startDate: z
        .string()
        .optional()
        .describe("env.schema.query.startDate"),
      endDate: z
        .string()
        .optional()
        .describe("env.schema.query.endDate"),
      needUsageDetails: z
        .boolean()
        .optional()
        .describe("env.schema.query.needUsageDetails"),
      metricName: z
        .enum(ENV_METRIC_NAME_VALUES)
        .optional()
        .describe("env.schema.query.metricName"),
      startTime: z
        .string()
        .optional()
        .describe("env.schema.query.startTime"),
      endTime: z
        .string()
        .optional()
        .describe("env.schema.query.endTime"),
      period: z
        .literal(ENV_METRIC_PERIOD_VALUES)
        .optional()
        .describe("env.schema.query.period"),
      resourceID: z
        .string()
        .optional()
        .describe("env.schema.query.resourceID"),
      subresourceID: z
        .string()
        .optional()
        .describe("env.schema.query.subresourceID"),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
      category: "env",
    },
  };
  server.registerTool?.("queryEnv", queryEnvToolSchema, queryEnvHandler);

  // envDomainManagement - 环境域名管理（合并 createEnvDomain + deleteEnvDomain）
  // 微信 IDE 场景不需要域名管理
  if (server.ide !== 'wxide') {
  server.registerTool?.(
    "envDomainManagement",
    {
      title: "env.domainTitle",
      description: "env.domainDescription",
      inputSchema: {
        action: z
          .enum(["create", "delete"])
          .describe("env.schema.domain.action"),
        domains: z.array(z.string()).max(100).describe("env.schema.domain.domains"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
        category: "env",
      },
    },
    async ({
      action,
      domains,
    }: {
      action: "create" | "delete";
      domains: string[];
    }) => {
      try {
        const cloudbase = await getManager();
        let result;

        switch (action) {
          case "create":
            result = await cloudbase.env.createEnvDomain(domains);
            logCloudBaseResult(server.logger, result);
            break;

          case "delete":
            result = await cloudbase.env.deleteEnvDomain(domains);
            logCloudBaseResult(server.logger, result);
            break;

          default:
            throw new Error(t("env.domain.unsupportedActionType", { action }));
        }

        return buildJsonToolResult(
          buildEnvDomainManagementResult({
            action,
            domains,
            result,
          }),
        );
      } catch (error) {
        const toolPayloadResult = toolPayloadErrorToResult(error);
        if (toolPayloadResult) {
          return toolPayloadResult;
        }
        return buildTextErrorResult(
          t("env.domain.operationFailed", {
            message: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    },
  );
  } // end: wxide guard for envDomainManagement

  // manageEnv - 环境管理（创建、销毁、变更套餐、续费、查询套餐）
  server.registerTool?.(
    "manageEnv",
    {
      title: "env.manageTitle",
      description: "env.manageDescription",
      inputSchema: {
        action: z
          .enum(["listPackages", "create", "modifyPlan", "renew", "addSecurityDomain", "removeSecurityDomain"])
          .describe("env.schema.manage.action"),
        domains: z
          .array(z.string()).max(100)
          .optional()
          .describe("env.schema.manage.domains"),
        alias: z
          .string()
          .optional()
          .describe("env.schema.manage.alias"),
        packageId: z
          .string()
          .optional()
          .describe("env.schema.manage.packageId"),
        resources: z
          .array(z.enum(CREATE_ENV_RESOURCE_VALUES)).max(CREATE_ENV_RESOURCE_VALUES.length)
          .optional()
          .describe("env.schema.manage.resources"),
        duration: z
          .number()
          .int()
          .min(1)
          .max(36)
          .optional()
          .describe("env.schema.manage.duration"),
        externalStorage: z
          .object({
            bucketName: z.string().min(1).describe("env.schema.manage.externalStorage.bucketName"),
            region: z.string().min(1).describe("env.schema.manage.externalStorage.region"),
            basePath: z.string().min(1).describe("env.schema.manage.externalStorage.basePath"),
          })
          .optional()
          .describe("env.schema.manage.externalStorage"),
        region: z
          .enum(CREATE_ENV_REGIONS)
          .optional()
          .describe("env.schema.manage.region"),
        envId: z
          .string()
          .optional()
          .describe("env.schema.manage.envId"),
        confirm: z
          .literal("yes")
          .optional()
          .describe("env.schema.manage.confirm"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
        category: "env",
      },
    },
    async (rawArgs: {
      action?: string;
      alias?: string;
      packageId?: string;
      resources?: string[];
      duration?: number;
      region?: string;
      envId?: string;
      confirm?: string;
      domains?: string[];
      externalStorage?: {
        bucketName: string;
        region: string;
        basePath: string;
      };
    }) => {
      const action = rawArgs.action ?? "";
      const alias = normalizeOptionalToolString(rawArgs.alias);
      const packageId = normalizeOptionalToolString(rawArgs.packageId);
      const resolvedResources = resolveCreateEnvResources(rawArgs.resources);
      const duration = rawArgs.duration ?? 1;
      const createRegion = normalizeOptionalToolString(rawArgs.region);
      const envId = normalizeOptionalToolString(rawArgs.envId);
      const confirmed = rawArgs.confirm === "yes";
      const domains = (rawArgs.domains ?? [])
        .map((d) => (typeof d === "string" ? d.trim() : ""))
        .filter(Boolean);

      try {
        const cloudbase = await getManager({ requireEnvId: false });

        switch (action) {
          case "listPackages": {
            // Query packages for new purchase. Source aligns with billing-side Baas package APIs.
            // PackageTypeList 必须显式传：服务端默认按 ["default"] 过滤（见控制台 SDK 类型注释
            // transactioncontract/tcb.d.ts），漏传会把 basic 族（标准版/企业版/企业高级版/集成版）
            // 和 vip 族整族滤掉，导致「列表里查不到、实际却能创建」。
            // 取值对齐控制台新购页 NewCreateEnvDuck：vip 是白名单语义，MCP 侧无白名单能力故不含。
            const result = await cloudbase.env.describeBaasPackageList({
              TargetAction: "new",
              Source: "qcloud",
              PackageTypeList: ["default", "basic", "trial"],
            });
            logCloudBaseResult(server.logger, result);
            // 接口按「类型」返回，结果里混着旧版套餐（入门版 / 团队版 / 企业基础版 …）。
            // 这里按 id 白名单收敛到新购 / 新建菜单真正可选的那几档，理由见 LISTABLE_PACKAGE_IDS。
            const fetched = (result.PackageList || result) as unknown;
            const packages = Array.isArray(fetched)
              ? fetched.filter((item) =>
                  LISTABLE_PACKAGE_ID_SET.has(
                    String((item as { PackageName?: unknown } | null)?.PackageName ?? ""),
                  ),
                )
              : fetched;
            return buildJsonToolResult({
              ok: true,
              code: "PACKAGE_LIST",
              message: t("env.manage.packagesSuccess"),
              packages,
            });
          }

          case "create": {
            // CreateEnv (Manager SDK / Cloud API) 的请求体不接受 Region —— 与官方文档一致。
            // 但「环境地域」本身是可选的：地域由请求层地域上下文（X-TC-Region 头 / 地域 endpoint）决定，
            // 因此显式 region 通过构建「地域作用域的 manager」生效，而不是塞进 createParams。
            // 官方 CLI 同构：tcb env create --region <r> → getRegion() → new Manager({region}) → X-TC-Region。
            // 未显式传 region 时回落当前会话地域链（cloudBaseOptions.region → TCB_REGION → 站点默认）。
            const effectiveRegion = createRegion ?? resolvePricingRegion(cloudBaseOptions);
            // 仅在显式指定地域时另建 manager；否则复用会话 manager，避免无谓重建。
            const createManager = createRegion
              ? await getManagerForEnvQuery(undefined, false, createRegion)
              : cloudbase;
            // 共享桶只在 Resources 含 storage 时生效；不含时 CreateEnv 会静默忽略 ExternalStorage，
            // 建出的环境与调用方预期不符，因此在确认摘要和真正创建之前都直接报错。
            if (rawArgs.externalStorage && !(resolvedResources as string[]).includes("storage")) {
              throw new Error(t("env.manage.createExternalStorageRequiresStorage"));
            }
            if (!confirmed) {
              // 查询套餐名和预计费用（失败降级，不阻塞 confirm 流程）
              const packageTitle = packageId
                ? await fetchPackageTitle(createManager, packageId)
                : undefined;
              const pricingRegion = effectiveRegion;
              const priceProbe = packageId
                ? await calculateCreatePrice(createManager, {
                    packageId,
                    region: pricingRegion,
                    period: duration,
                  })
                : { error: t("env.manage.missingPackageIdForPrice") };
              const priceSection = priceProbe.priceResult
                ? formatPriceSection(priceProbe.priceResult)
                : null;
              const releaseMethod = buildReleaseMethodHint();

              // 组合多段披露文案（对照控制台购买页确认对话框）
              const messageLines: string[] = [];
              messageLines.push(t("env.manage.createHeader"));
              messageLines.push(t("env.manage.createNotice"));
              messageLines.push(t("env.manage.createFreeNote"));
              messageLines.push(t("env.manage.createConfirmPrompt"));
              messageLines.push(
                t("env.manage.createAlias", {
                  alias: alias ?? t("env.manage.notProvided"),
                }),
              );
              messageLines.push(
                t("env.manage.createPackage", {
                  packageId: packageId ?? t("env.manage.notProvided"),
                }) + (packageTitle ? `（${packageTitle}）` : ""),
              );
              messageLines.push(
                t("env.manage.createResources", { resources: resolvedResources.join(", ") }),
              );
              messageLines.push(t("env.manage.createDuration", { duration }));
              messageLines.push(t("env.manage.createRegion", { region: effectiveRegion }));
              if (rawArgs.externalStorage) {
                messageLines.push(
                  t("env.manage.createExternalStorage", {
                    bucketName: rawArgs.externalStorage.bucketName,
                    region: rawArgs.externalStorage.region,
                    basePath: rawArgs.externalStorage.basePath,
                  }),
                );
                // 与 region 同理：二次调用（confirm="yes"）只读本次参数，漏传 externalStorage
                // 会建成独立桶且不报错，因此在摘要里显式提示。
                messageLines.push(t("env.manage.createExternalStorageRepeatHint"));
              }
              if (createRegion) {
                // 二次调用（confirm="yes"）会重新解析 rawArgs，因此必须提示同步带上 region，
                // 否则会回落到会话地域，创建结果与用户确认过的摘要不一致。
                messageLines.push(t("env.manage.createRegionExplicitHint"));
              }
              messageLines.push("");

              // 资源清单 / 计费项 / 计费方式
              messageLines.push(buildResourceListText());
              messageLines.push(buildBillingItemsText());
              messageLines.push(buildBillingModeText(packageId));
              messageLines.push("");

              // 预计费用
              messageLines.push(
                buildPricingDisclosureText(
                  packageId,
                  priceSection,
                  priceProbe.error,
                  duration,
                ),
              );
              messageLines.push("");

              // 资源释放方式
              messageLines.push(buildReleaseMethodDetailText(packageId));
              messageLines.push("");

              // 文档链接
              messageLines.push(
                renderDocLinksBlock([
                  "package",
                  "billingItems",
                  "resourcePointPrice",
                  "prepayExpiry",
                ]),
              );
              messageLines.push("");

              // 已知晓声明
              messageLines.push(t("env.manage.createAck"));
              messageLines.push(t("env.manage.createCancelNote"));

              return buildJsonToolResult({
                ok: false,
                code: "CONFIRM_REQUIRED",
                message: messageLines.join("\n"),
                package_info: packageTitle
                  ? { packageId, packageTitle }
                  : packageId
                    ? { packageId, packageTitle: null }
                    : undefined,
                pricing: priceSection
                  ? {
                      summary: priceSection.summary,
                      currency: priceProbe.priceResult?.Currency,
                      realTotalCost: fenToYuan(priceProbe.priceResult?.RealTotalCost),
                      totalCost: fenToYuan(priceProbe.priceResult?.TotalCost),
                      timeSpan: priceProbe.priceResult?.TimeSpan,
                      timeUnit: priceProbe.priceResult?.TimeUnit,
                      inquiryRegion: pricingRegion,
                    }
                  : priceProbe.error
                    ? { inquiryFailed: true, error: priceProbe.error }
                    : undefined,
                release_method: {
                  ...releaseMethod,
                  detail: buildReleaseMethodDetailText(packageId),
                  docLinks: [
                    MANAGE_ENV_DOC_LINKS.package,
                    MANAGE_ENV_DOC_LINKS.prepayExpiry,
                  ],
                },
                doc_links: MANAGE_ENV_DOC_LINKS,
                confirmation_acknowledgement: {
                  text: t("env.manage.createAckText"),
                  required: true,
                },
                next_step: {
                  tool: "manageEnv",
                  action: "create",
                  requiredParams: [
                    "alias",
                    "packageId",
                    "confirm",
                    // 已显式指定地域时必须一并重复传入，否则二次调用会回落会话地域，
                    // 创建出的环境与用户确认过的摘要不一致。
                    ...(createRegion ? ["region"] : []),
                    // 传了共享桶参数时同理：二次调用漏传会建成独立桶，且不会报错。
                    ...(rawArgs.externalStorage ? ["externalStorage"] : []),
                  ],
                  region: effectiveRegion,
                  regionSource: createRegion ? "explicit" : "session",
                },
              });
            }

            if (!alias) {
              throw new Error(t("env.manage.createAliasRequired"));
            }
            if (!packageId) {
              throw new Error(t("env.manage.createPackageRequired"));
            }

            const createParams: CreateEnvParams = {
              Alias: alias,
              PackageId: packageId,
              Resources: resolvedResources,
              Period: duration,
            };

            // 共享桶：传入 externalStorage 即启用，转换为云 API 的大驼峰结构。
            // 只作用于云存储；映射前缀等逻辑全部落在 SDK，MCP 不拼 BasePath。
            if (rawArgs.externalStorage) {
              createParams.ExternalStorage = {
                Enabled: true,
                BucketName: rawArgs.externalStorage.bucketName,
                Region: rawArgs.externalStorage.region,
                BasePath: rawArgs.externalStorage.basePath,
              };
            }

            // 注意：地域不写进 createParams（CreateEnv 请求体不接受 Region），
            // 而是由 createManager 的地域上下文（X-TC-Region）决定。
            const result = await createManager.env.createEnv(createParams);
            logCloudBaseResult(server.logger, result);

            // CreateEnv 的响应只有 EnvId / RequestId，不含地域。
            // 这里做一次「尽力而为」的核验（DescribeBillingInfo），拿不到就不写这一项，
            // 避免把「请求地域」当成既成事实回报给用户。
            const verifiedBilling = await fetchEnvBillingSummary(
              createManager,
              result.EnvId,
            );
            return buildJsonToolResult({
              ok: true,
              code: "ENV_CREATED",
              message: t("env.manage.createSuccess", { envId: result.EnvId }),
              envId: result.EnvId,
              region: effectiveRegion,
              regionSource: createRegion ? "explicit" : "session",
              ...(verifiedBilling?.region
                ? { verifiedRegion: verifiedBilling.region }
                : {}),
              resources: resolvedResources,
            });
          }

          case "modifyPlan": {
            // 变更套餐需要 confirm
            if (!confirmed) {
              if (!envId || !packageId) {
                throw new Error(t("env.manage.modifyArgsRequired"));
              }
              // 查询当前套餐名 + 新套餐名 + 询价（失败降级）
              const [currentBilling, newPackageTitle] = await Promise.all([
                fetchEnvBillingSummary(cloudbase, envId),
                fetchPackageTitle(cloudbase, packageId),
              ]);
              const priceProbe = await calculateModifyPrice(
                cloudbase,
                envId,
                packageId,
              );
              const priceSection = priceProbe.priceResult
                ? formatPriceSection(priceProbe.priceResult)
                : null;
              const releaseMethod = buildReleaseMethodHint();

              const messageLines: string[] = [];
              messageLines.push(t("env.manage.modifyHeader", { envId }));
              messageLines.push(t("env.manage.confirmPrompt"));
              messageLines.push(
                t("env.manage.currentPackage", {
                  packageName:
                    currentBilling?.packageName ??
                    currentBilling?.packageId ??
                    t("env.manage.unknownValue"),
                }) +
                  (currentBilling?.packageId && currentBilling.packageName
                    ? `（${currentBilling.packageId}）`
                    : ""),
              );
              if (currentBilling?.expireTime) {
                messageLines.push(
                  t("env.manage.currentExpireTime", {
                    expireTime: currentBilling.expireTime,
                  }),
                );
              }
              messageLines.push(
                t("env.manage.newPackage", { packageId }) +
                  (newPackageTitle ? `（${newPackageTitle}）` : ""),
              );
              messageLines.push("");
              if (priceSection) {
                messageLines.push(
                  t("env.manage.modifyPriceChange", { summary: priceSection.summary }),
                );
                if (priceSection.detail) {
                  messageLines.push(priceSection.detail);
                }
              } else if (priceProbe.error) {
                messageLines.push(
                  t("env.manage.modifyPriceFailed", { error: priceProbe.error }),
                );
              } else {
                messageLines.push(t("env.manage.modifyPriceEmpty"));
              }
              messageLines.push("");

              // 资源释放方式（变配不影响存续，但与到期/销毁规则相同）
              messageLines.push(buildReleaseMethodDetailText(packageId));
              messageLines.push("");

              // 文档链接（变配与套餐/计费/到期都相关）
              messageLines.push(
                renderDocLinksBlock(["package", "prepayExpiry"]),
              );
              messageLines.push("");

              messageLines.push(t("env.manage.modifyAck"));
              messageLines.push(t("env.manage.cancelNote"));

              return buildJsonToolResult({
                ok: false,
                code: "CONFIRM_REQUIRED",
                message: messageLines.join("\n"),
                env_id: envId,
                current_package: currentBilling
                  ? {
                      packageId: currentBilling.packageId,
                      packageName: currentBilling.packageName,
                      expireTime: currentBilling.expireTime,
                      payMode: currentBilling.payMode,
                    }
                  : undefined,
                new_package: {
                  packageId,
                  packageTitle: newPackageTitle ?? null,
                },
                pricing: priceSection
                  ? {
                      summary: priceSection.summary,
                      currency: priceProbe.priceResult?.Currency,
                      realTotalCost: fenToYuan(priceProbe.priceResult?.RealTotalCost),
                      totalCost: fenToYuan(priceProbe.priceResult?.TotalCost),
                      refund: priceProbe.priceResult?.Refund,
                    }
                  : priceProbe.error
                    ? { inquiryFailed: true, error: priceProbe.error }
                    : undefined,
                release_method: {
                  ...releaseMethod,
                  detail: buildReleaseMethodDetailText(packageId),
                  docLinks: [MANAGE_ENV_DOC_LINKS.prepayExpiry],
                },
                doc_links: {
                  package: MANAGE_ENV_DOC_LINKS.package,
                  prepayExpiry: MANAGE_ENV_DOC_LINKS.prepayExpiry,
                },
                confirmation_acknowledgement: {
                  text: t("env.manage.modifyAckText"),
                  required: true,
                },
                next_step: {
                  tool: "manageEnv",
                  action: "modifyPlan",
                  requiredParams: ["envId", "packageId", "confirm"],
                },
              });
            }

            if (!envId) {
              throw new Error(t("env.manage.modifyEnvIdRequired"));
            }
            if (!packageId) {
              throw new Error(t("env.manage.modifyPackageIdRequired"));
            }

            const result = await cloudbase.env.modifyEnvPlan({ EnvId: envId, PackageId: packageId });
            logCloudBaseResult(server.logger, result);
            return buildJsonToolResult({
              ok: true,
              code: "PLAN_MODIFIED",
              message: t("env.manage.modifySuccess", { envId, packageId }),
              envId,
              packageId,
            });
          }

          case "renew": {
            // 续费需要 confirm
            if (!confirmed) {
              if (!envId) {
                throw new Error(t("env.manage.renewEnvIdRequired"));
              }
              // 查询当前套餐名 + 到期时间 + 询价（失败降级）
              const [currentBilling, priceProbe] = await Promise.all([
                fetchEnvBillingSummary(cloudbase, envId),
                calculateRenewPrice(cloudbase, envId, duration),
              ]);
              const priceSection = priceProbe.priceResult
                ? formatPriceSection(priceProbe.priceResult)
                : null;
              const releaseMethod = buildReleaseMethodHint();
              const currentPackageId = currentBilling?.packageId;

              const messageLines: string[] = [];
              messageLines.push(t("env.manage.renewHeader", { envId }));
              messageLines.push(t("env.manage.confirmPrompt"));
              messageLines.push(
                t("env.manage.currentPackage", {
                  packageName:
                    currentBilling?.packageName ??
                    currentBilling?.packageId ??
                    t("env.manage.unknownValue"),
                }) +
                  (currentBilling?.packageId && currentBilling.packageName
                    ? `（${currentBilling.packageId}）`
                    : ""),
              );
              if (currentBilling?.expireTime) {
                messageLines.push(
                  t("env.manage.currentExpireTime", {
                    expireTime: currentBilling.expireTime,
                  }),
                );
              }
              messageLines.push(t("env.manage.renewDuration", { duration }));
              messageLines.push("");
              if (priceSection) {
                messageLines.push(
                  t("env.manage.renewPrice", { summary: priceSection.summary }),
                );
                if (priceSection.detail) {
                  messageLines.push(priceSection.detail);
                }
              } else if (priceProbe.error) {
                messageLines.push(
                  t("env.manage.renewPriceFailed", { error: priceProbe.error }),
                );
              } else {
                messageLines.push(t("env.manage.renewPriceEmpty"));
              }
              messageLines.push("");

              // 资源释放方式
              messageLines.push(buildReleaseMethodDetailText(currentPackageId));
              messageLines.push("");

              // 文档链接（续费主要看预付费与到期释放）
              messageLines.push(renderDocLinksBlock(["prepayExpiry"]));
              messageLines.push("");

              messageLines.push(t("env.manage.renewAck"));
              messageLines.push(t("env.manage.cancelNote"));

              return buildJsonToolResult({
                ok: false,
                code: "CONFIRM_REQUIRED",
                message: messageLines.join("\n"),
                env_id: envId,
                current_package: currentBilling
                  ? {
                      packageId: currentBilling.packageId,
                      packageName: currentBilling.packageName,
                      expireTime: currentBilling.expireTime,
                      payMode: currentBilling.payMode,
                      isAutoRenew: currentBilling.isAutoRenew,
                    }
                  : undefined,
                pricing: priceSection
                  ? {
                      summary: priceSection.summary,
                      currency: priceProbe.priceResult?.Currency,
                      realTotalCost: fenToYuan(priceProbe.priceResult?.RealTotalCost),
                      totalCost: fenToYuan(priceProbe.priceResult?.TotalCost),
                      timeSpan: priceProbe.priceResult?.TimeSpan,
                      timeUnit: priceProbe.priceResult?.TimeUnit,
                    }
                  : priceProbe.error
                    ? { inquiryFailed: true, error: priceProbe.error }
                    : undefined,
                release_method: {
                  ...releaseMethod,
                  detail: buildReleaseMethodDetailText(currentPackageId),
                  docLinks: [MANAGE_ENV_DOC_LINKS.prepayExpiry],
                },
                doc_links: {
                  prepayExpiry: MANAGE_ENV_DOC_LINKS.prepayExpiry,
                },
                confirmation_acknowledgement: {
                  text: t("env.manage.renewAckText"),
                  required: true,
                },
                next_step: {
                  tool: "manageEnv",
                  action: "renew",
                  requiredParams: ["envId", "confirm"],
                },
              });
            }

            if (!envId) {
              throw new Error(t("env.manage.renewEnvIdRequired"));
            }

            const result = await cloudbase.env.renewEnv({ EnvId: envId, Period: duration });
            logCloudBaseResult(server.logger, result);
            return buildJsonToolResult({
              ok: true,
              code: "ENV_RENEWED",
              message: t("env.manage.renewSuccess", { envId, duration }),
              envId,
            });
          }

          case "addSecurityDomain":
          case "removeSecurityDomain": {
            // 安全域名（浏览器 CORS 白名单）增删。原 envDomainManagement(create/delete) 的能力收编：
            // 不计费、无需 confirm；微信 IDE 场景不提供域名管理（与原工具的注册 guard 保持一致）。
            if (server.ide === "wxide") {
              return buildJsonToolResult({
                ok: false,
                code: "TOOL_UNAVAILABLE_IN_WXIDE",
                message:
                  t("env.manage.wxideDomainUnsupported"),
              });
            }
            if (!domains.length) {
              return buildJsonToolResult({
                ok: false,
                code: "DOMAINS_REQUIRED",
                message: t("env.manage.domainsRequired", { action }),
                next_step: {
                  tool: "queryEnv",
                  action: "domains",
                },
              });
            }
            // 安全域名是环境级操作，复用与原 envDomainManagement 相同的管理器获取方式（要求环境上下文）。
            const domainManager = await getManager();
            const domainResult =
              action === "addSecurityDomain"
                ? await domainManager.env.createEnvDomain(domains)
                : await domainManager.env.deleteEnvDomain(domains);
            logCloudBaseResult(server.logger, domainResult);
            return buildJsonToolResult(
              buildEnvDomainManagementResult({
                action: action === "addSecurityDomain" ? "create" : "delete",
                domains,
                result: domainResult,
              }),
            );
          }

          default:
            return buildJsonToolResult({
              ok: false,
              code: "INVALID_ACTION",
              message: t("env.manage.unsupportedAction", { action }),
            });
        }
      } catch (error) {
        const toolPayloadResult = toolPayloadErrorToResult(error);
        if (toolPayloadResult) {
          return toolPayloadResult;
        }
        const errorMessage = error instanceof Error ? error.message : String(error);
        if (action === "listPackages" && /billTags/i.test(errorMessage)) {
          return buildJsonToolResult({
            ok: false,
            code: "PACKAGE_LIST_FAILED",
            message: t("env.manage.listPackagesFailed", { message: errorMessage }),
          });
        }
        return buildTextErrorResult(
          t("env.manage.operationFailed", { message: errorMessage }),
        );
      }
    },
  );
}
