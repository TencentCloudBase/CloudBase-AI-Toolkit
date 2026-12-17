import { z } from "zod";
import { t } from "../i18n/index.js";
import {
  getCloudBaseManager,
  getEnvId,
  logCloudBaseResult,
} from "../cloudbase-manager.js";
import type { ExtendedMcpServer } from "../server-contract.js";
import {
  rankGatewayAccessUrls,
  toAccessUrlEnvelope,
  type GatewayRouteUrlCandidate,
} from "../utils/gateway-access-urls.js";
import { jsonContent } from "../utils/json-content.js";
import type {
  HTTPServiceDomain,
  HTTPServiceDomainParam,
  VerifyHttpServiceRouteCheckItem,
  VerifyHttpServiceRouteRes,
} from "@cloudbase/manager-node/types/env/type.js";

const QUERY_GATEWAY_ACTIONS = [
  "listRoutes",
  "getRoute",
  "listCustomDomains",
  "getPrivilege",
  "cachePurgeTask",
  "getSecurity",
] as const;

const MANAGE_GATEWAY_ACTIONS = [
  "createRoute",
  "updateRoute",
  "deleteRoute",
  "enableRoute",
  "disableRoute",
  "bindCustomDomain",
  "deleteCustomDomain",
  "enableService",
  "authSwitch",
  "purgeCache",
  "setSecurity",
] as const;

/** DomainType of the environment default HTTP service (gateway) domain. */
const HTTP_SERVICE_DOMAIN_TYPE = "HTTPSERVICE";

const UPSTREAM_RESOURCE_TYPES = [
  "SCF",
  "WEB_SCF",
  "CBR",
  "STATIC_STORE",
  "LH",
  "STORAGE",
] as const;

/** Domain-level protocol accepted by HTTPServiceDomainParam. */
const DOMAIN_PROTOCOLS = [
  "HTTP",
  "HTTPS",
  "HTTP_AND_HTTPS",
  "HTTP_TO_HTTPS",
  "HTTPS_TO_HTTP",
] as const;

/** Cache layer that owns the purged objects (CDN vs EdgeOne). */
const CACHE_TYPES = ["CDN", "EO"] as const;

const PURGE_TYPES = ["PURGE_URL", "PURGE_PREFIX", "PURGE_HOST"] as const;

const SECURITY_RULE_TYPES = ["BASIC", "PRECISE"] as const;

const SECURITY_RULE_ACTIONS = ["DENY", "OBSERVE", "ALLOW"] as const;

/**
 * Targets accepted by the gateway security API (aligned with CLI 3.10.1).
 * HEADER exists in the SDK type but is not open in this release.
 */
const SECURITY_RULE_TARGETS = [
  "URL_PATH",
  "FULL_URI",
  "METHOD",
  "HOST",
  "CLIENT_IP",
  "REFERER",
  "UA",
] as const;

const SECURITY_RULE_MATCH_TYPES = [
  "EQ",
  "NE",
  "WILDCARD_MATCH",
  "WILDCARD_NOT_MATCH",
  "EMPTY",
  "NOT_EMPTY",
  "EXISTS",
  "NOT_EXISTS",
] as const;

/** Match types that require a non-empty `values` array. */
const SECURITY_VALUE_MATCH_TYPES: readonly SecurityRuleMatchType[] = [
  "EQ",
  "NE",
  "WILDCARD_MATCH",
  "WILDCARD_NOT_MATCH",
];

const SECURITY_METHOD_VALUES = [
  "GET",
  "POST",
  "HEAD",
  "PUT",
  "DELETE",
  "TRACE",
  "OPTIONS",
  "CONNECT",
] as const;

const HEADER_ADD_ACTIONS = [
  "APPEND_IF_EXISTS_OR_ADD",
  "ADD_IF_ABSENT",
  "OVERWRITE_IF_EXISTS_OR_ADD",
  "OVERWRITE_IF_EXISTS",
] as const;

type QueryGatewayAction = (typeof QUERY_GATEWAY_ACTIONS)[number];
type ManageGatewayAction = (typeof MANAGE_GATEWAY_ACTIONS)[number];
type UpstreamResourceType = (typeof UPSTREAM_RESOURCE_TYPES)[number];
type DomainProtocol = (typeof DOMAIN_PROTOCOLS)[number];
type CacheType = (typeof CACHE_TYPES)[number];
type PurgeType = (typeof PURGE_TYPES)[number];
type HeaderAddAction = (typeof HEADER_ADD_ACTIONS)[number];
type SecurityRuleType = (typeof SECURITY_RULE_TYPES)[number];
type SecurityRuleAction = (typeof SECURITY_RULE_ACTIONS)[number];
type SecurityRuleTarget = (typeof SECURITY_RULE_TARGETS)[number];
type SecurityRuleMatchType = (typeof SECURITY_RULE_MATCH_TYPES)[number];

type GatewayToolEnvelope = {
  success: boolean;
  data: Record<string, unknown>;
  message: string;
  nextActions?: Array<{
    tool: string;
    action: string;
    reason: string;
  }>;
};

type QueryGatewayInput = {
  action: QueryGatewayAction;
  targetName?: string;
  routeId?: string;
  path?: string;
  domain?: string;
  /** cachePurgeTask only */
  cacheType?: CacheType;
  taskId?: string;
  purgeType?: PurgeType;
  startTime?: string;
  endTime?: string;
  offset?: number;
  limit?: number;
  /** getSecurity only */
  ruleType?: SecurityRuleType;
};

type HeaderToAddInput = {
  key: string;
  value: string;
  action?: HeaderAddAction;
};

type HeadersHandlerInput = {
  requestHeadersToAdd?: HeaderToAddInput[];
  requestHeadersToRemove?: string[];
  responseHeadersToAdd?: HeaderToAddInput[];
  responseHeadersToRemove?: string[];
};

type CacheRuleInput = {
  description?: string;
  enable?: boolean;
  condition?: {
    target?: "url_path" | "file_extension" | "full_uri";
    matchType?: "prefix" | "suffix" | "contains" | "exact";
    values?: string[];
  };
  actions?: Array<{
    type?: "Cache" | "CacheKey";
    cache?: {
      followOrigin?: boolean;
      noCache?: boolean;
      cacheTime?: number;
      maxAgeTime?: number;
    };
    cacheKey?: {
      fullUrlCache?: "on" | "off";
      queryStringSwitch?: "on" | "off";
      queryStringAction?: "includeCustom" | "excludeCustom";
      queryStringValues?: string[];
    };
  }>;
};

type SecurityConditionInput = {
  target?: SecurityRuleTarget;
  matchType?: SecurityRuleMatchType;
  values?: string[];
};

type SecurityRuleInput = {
  description?: string;
  enable?: boolean;
  ruleType?: SecurityRuleType;
  action?: SecurityRuleAction;
  priority?: number;
  conditions?: SecurityConditionInput[];
};

type ExtensionInput = {
  headersHandler?: HeadersHandlerInput;
  cache?: { rules?: CacheRuleInput[] };
};

type DomainExtensionInput = ExtensionInput & {
  security?: {
    /** Scoped replace: only replace this rule type and keep the other type. Omit to replace all rules. */
    ruleType?: SecurityRuleType;
    rules?: SecurityRuleInput[];
  };
};

type PathRewriteInput = {
  prefix?: string;
  staticStorePrefix?: string;
};

type QpsPolicyInput = {
  total?: number;
  perClient?: { limitBy?: "ClientIP" | "UserID"; limitValue?: number };
};

type ManageGatewayInput = {
  action: ManageGatewayAction;
  targetName?: string;
  path?: string;
  upstreamResourceType?: UpstreamResourceType;
  auth?: boolean;
  enablePathTransmission?: boolean;
  enableSafeDomain?: boolean;
  pathRewrite?: PathRewriteInput;
  qpsPolicy?: QpsPolicyInput;
  extension?: ExtensionInput;
  /** Domain-level Extension (HeadersHandler / Cache), applies to createRoute/updateRoute. */
  domainExtension?: ExtensionInput;
  /** Domain-level Protocol, applies to createRoute/updateRoute/bindCustomDomain. */
  protocol?: DomainProtocol;
  route?: {
    path?: string;
    serviceName?: string;
    upstreamResourceType?: UpstreamResourceType;
    auth?: boolean;
    enablePathTransmission?: boolean;
    enableSafeDomain?: boolean;
    pathRewrite?: PathRewriteInput;
    qpsPolicy?: QpsPolicyInput;
    extension?: ExtensionInput;
    /** Route-level Enable (createRoute / updateRoute). */
    enable?: boolean;
  };
  domain?: string;
  certificateId?: string;
  accessType?: "DIRECT" | "CDN" | "CUSTOM" | "EO" | "NONE";
  customCname?: string;
  enable?: boolean;
  /** purgeCache only */
  cacheType?: CacheType;
  purgeType?: PurgeType;
  targets?: string[];
  /** setSecurity only */
  ruleType?: SecurityRuleType;
  rules?: SecurityRuleInput[];
};

/** HTTP 网关总开关与访问鉴权状态（DescribeCloudBaseGWPrivilege）。 */
type GatewayPrivilege = {
  EnableService?: boolean;
  EnableAuth?: boolean;
  [key: string]: unknown;
};

type FlatRoute = {
  Domain: string;
  DomainType?: string;
  AccessType?: string;
  IsDefault?: boolean;
  Enable?: boolean;
  Path?: string;
  UpstreamResourceType?: string;
  UpstreamResourceName?: string;
  EnableAuth?: boolean;
  RouteId?: string;
  [key: string]: unknown;
};

function normalizeAccessPath(path: string | undefined): string {
  if (!path) {
    return "/";
  }

  return path.startsWith("/") ? path : `/${path}`;
}

// ---------------------------------------------------------------------------
// Route/Domain extension schemas (aligned with manager-node HTTPServiceRouteParam)
// ---------------------------------------------------------------------------

const headerToAddSchema = z.object({
  key: z.string().describe("gateway.schema.manage.extension.header.key"),
  value: z.string().describe("gateway.schema.manage.extension.header.value"),
  action: z
    .enum(HEADER_ADD_ACTIONS)
    .optional()
    .describe("gateway.schema.manage.extension.header.action"),
});

const headersHandlerSchema = z.object({
  requestHeadersToAdd: z.array(headerToAddSchema).max(100).optional(),
  requestHeadersToRemove: z.array(z.string()).max(100).optional(),
  responseHeadersToAdd: z.array(headerToAddSchema).max(100).optional(),
  responseHeadersToRemove: z.array(z.string()).max(100).optional(),
});

const cacheRuleSchema = z.object({
  description: z.string().optional(),
  enable: z.boolean().optional(),
  condition: z
    .object({
      target: z.enum(["url_path", "file_extension", "full_uri"]).optional(),
      matchType: z.enum(["prefix", "suffix", "contains", "exact"]).optional(),
      values: z.array(z.string()).max(50).optional(),
    })
    .describe("gateway.schema.manage.extension.cacheCondition"),
  actions: z
    .array(
      z.object({
        type: z.enum(["Cache", "CacheKey"]).optional(),
        cache: z
          .object({
            followOrigin: z.boolean().optional(),
            noCache: z.boolean().optional(),
            cacheTime: z.number().int().min(0).optional(),
            maxAgeTime: z.number().int().min(0).optional(),
          })
          .optional(),
        cacheKey: z
          .object({
            fullUrlCache: z.enum(["on", "off"]).optional(),
            queryStringSwitch: z.enum(["on", "off"]).optional(),
            queryStringAction: z.enum(["includeCustom", "excludeCustom"]).optional(),
            queryStringValues: z.array(z.string()).max(50).optional(),
          })
          .optional(),
      }),
    ).max(20)
    .describe("gateway.schema.manage.extension.cacheActions"),
});

const securityConditionSchema = z.object({
  target: z.enum(SECURITY_RULE_TARGETS).optional(),
  matchType: z.enum(SECURITY_RULE_MATCH_TYPES).optional(),
  values: z.array(z.string()).optional(),
});

const securityRuleSchema = z.object({
  description: z.string().optional(),
  enable: z.boolean().optional(),
  ruleType: z.enum(SECURITY_RULE_TYPES).optional(),
  action: z.enum(SECURITY_RULE_ACTIONS).optional(),
  priority: z.number().int().min(0).max(100).optional(),
  conditions: z.array(securityConditionSchema).optional(),
});

const extensionSchema = z.object({
  headersHandler: headersHandlerSchema.optional(),
  cache: z.object({ rules: z.array(cacheRuleSchema).max(50).optional() }).optional(),
});

const pathRewriteSchema = z.object({
  prefix: z.string().optional(),
  staticStorePrefix: z.string().optional(),
});

const qpsPolicySchema = z.object({
  total: z.number().int().min(0).optional(),
  perClient: z
    .object({
      limitBy: z.enum(["ClientIP", "UserID"]).optional(),
      limitValue: z.number().int().min(1).optional(),
    })
    .optional(),
});

function toHeadersHandler(input?: HeadersHandlerInput) {
  if (!input) {
    return undefined;
  }
  const output: {
    RequestHeadersToAdd?: Array<{ Key: string; Value: string; Action?: HeaderAddAction }>;
    RequestHeadersToRemove?: string[];
    ResponseHeadersToAdd?: Array<{ Key: string; Value: string; Action?: HeaderAddAction }>;
    ResponseHeadersToRemove?: string[];
  } = {};
  const toHeader = (item: HeaderToAddInput) =>
    item.action
      ? { Key: item.key, Value: item.value, Action: item.action }
      : { Key: item.key, Value: item.value };
  if (input.requestHeadersToAdd?.length) {
    output.RequestHeadersToAdd = input.requestHeadersToAdd.map(toHeader);
  }
  if (input.requestHeadersToRemove?.length) {
    output.RequestHeadersToRemove = input.requestHeadersToRemove;
  }
  if (input.responseHeadersToAdd?.length) {
    output.ResponseHeadersToAdd = input.responseHeadersToAdd.map(toHeader);
  }
  if (input.responseHeadersToRemove?.length) {
    output.ResponseHeadersToRemove = input.responseHeadersToRemove;
  }
  return Object.keys(output).length ? output : undefined;
}

function toCacheSet(input?: { rules?: CacheRuleInput[] }) {
  if (!input?.rules?.length) {
    return undefined;
  }
  return {
    Rules: input.rules.map((rule) => ({
      ...(rule.description !== undefined ? { Description: rule.description } : {}),
      ...(rule.enable !== undefined ? { Enable: rule.enable } : {}),
      Condition: {
        ...(rule.condition?.target ? { Target: rule.condition.target } : {}),
        ...(rule.condition?.matchType ? { MatchType: rule.condition.matchType } : {}),
        ...(rule.condition?.values ? { Values: rule.condition.values } : {}),
      },
      Actions: (rule.actions ?? []).map((action) => ({
        ...(action.type ? { Type: action.type } : {}),
        ...(action.cache
          ? {
              Cache: {
                ...(action.cache.followOrigin !== undefined
                  ? { FollowOrigin: action.cache.followOrigin }
                  : {}),
                ...(action.cache.noCache !== undefined
                  ? { NoCache: action.cache.noCache }
                  : {}),
                ...(action.cache.cacheTime !== undefined
                  ? { CacheTime: action.cache.cacheTime }
                  : {}),
                ...(action.cache.maxAgeTime !== undefined
                  ? { MaxAgeTime: action.cache.maxAgeTime }
                  : {}),
              },
            }
          : {}),
        ...(action.cacheKey
          ? {
              CacheKey: {
                ...(action.cacheKey.fullUrlCache
                  ? { FullURLCache: action.cacheKey.fullUrlCache }
                  : {}),
                ...(action.cacheKey.queryStringSwitch
                  ? { QueryStringSwitch: action.cacheKey.queryStringSwitch }
                  : {}),
                ...(action.cacheKey.queryStringAction
                  ? { QueryStringAction: action.cacheKey.queryStringAction }
                  : {}),
                ...(action.cacheKey.queryStringValues
                  ? { QueryStringValues: action.cacheKey.queryStringValues }
                  : {}),
              },
            }
          : {}),
      })),
    })),
  };
}

const SECURITY_IPV4_REG =
  /^((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

const SECURITY_IPV6_REG = new RegExp(
  `^(${[
    "(?:[0-9A-Fa-f]{1,4}:){7}[0-9A-Fa-f]{1,4}",
    "(?:[0-9A-Fa-f]{1,4}:){1,7}:",
    "(?:[0-9A-Fa-f]{1,4}:){1,6}:[0-9A-Fa-f]{1,4}",
    "(?:[0-9A-Fa-f]{1,4}:){1,5}(?::[0-9A-Fa-f]{1,4}){1,2}",
    "(?:[0-9A-Fa-f]{1,4}:){1,4}(?::[0-9A-Fa-f]{1,4}){1,3}",
    "(?:[0-9A-Fa-f]{1,4}:){1,3}(?::[0-9A-Fa-f]{1,4}){1,4}",
    "(?:[0-9A-Fa-f]{1,4}:){1,2}(?::[0-9A-Fa-f]{1,4}){1,5}",
    "[0-9A-Fa-f]{1,4}:(?:(?::[0-9A-Fa-f]{1,4}){1,6})",
    ":(?:(?::[0-9A-Fa-f]{1,4}){1,7}|:)",
  ].join("|")})$`,
);

/** IPv4 / IPv6 / CIDR; all-zero with `/0` is rejected (aligned with CLI). */
function isValidSecurityClientIp(value: string): boolean {
  const [ip, mask] = value.split("/");
  const isV4 = SECURITY_IPV4_REG.test(ip);
  const isV6 = SECURITY_IPV6_REG.test(ip);
  if (!isV4 && !isV6) {
    return false;
  }
  if (mask === undefined) {
    return true;
  }
  if (!/^\d+$/.test(mask)) {
    return false;
  }
  const bits = Number(mask);
  if (bits > (isV4 ? 32 : 128)) {
    return false;
  }
  if (bits === 0) {
    const allZero = isV4 ? ip === "0.0.0.0" : /^0*$/.test(ip.replace(/:/g, ""));
    if (allZero) {
      return false;
    }
  }
  return true;
}

/** Absolute path starting with `/` and without `//`; FULL_URI may add ?query / #anchor. */
function isValidSecurityUrlPath(value: string, allowQuery: boolean): boolean {
  const pathPart = value.split("?")[0];
  if (pathPart.includes("//")) {
    return false;
  }
  return allowQuery
    ? /^\/(?:[^?]*(?:\/[^?]*)*)?(?:\?[^#]*)?(?:#.*)?$/.test(value)
    : /^\/(?:(?!\/\/)[^?#]*(?:\/[^?#]*)*)?$/.test(value);
}

const SECURITY_TARGET_MATCH_TYPES: Record<
  SecurityRuleType,
  Partial<Record<SecurityRuleTarget, readonly SecurityRuleMatchType[]>>
> = {
  BASIC: {
    CLIENT_IP: ["EQ", "NE"],
    REFERER: SECURITY_RULE_MATCH_TYPES,
    UA: SECURITY_RULE_MATCH_TYPES,
  },
  PRECISE: {
    HOST: ["EQ", "NE", "WILDCARD_MATCH", "WILDCARD_NOT_MATCH"],
    CLIENT_IP: ["EQ", "NE"],
    METHOD: ["EQ", "NE"],
    UA: ["EQ", "NE", "WILDCARD_MATCH", "WILDCARD_NOT_MATCH"],
    URL_PATH: ["EQ", "NE", "WILDCARD_MATCH", "WILDCARD_NOT_MATCH"],
    FULL_URI: [
      "EQ",
      "NE",
      "WILDCARD_MATCH",
      "WILDCARD_NOT_MATCH",
      "EMPTY",
      "NOT_EXISTS",
    ],
    REFERER: [
      "EQ",
      "NE",
      "WILDCARD_MATCH",
      "WILDCARD_NOT_MATCH",
      "EMPTY",
      "NOT_EXISTS",
    ],
  },
};

/** Validate the whole security rule set (aligned with CLI 3.10.1) and collect all errors. */
function validateSecurityRules(rules: SecurityRuleInput[]): void {
  const errors: string[] = [];

  rules.forEach((rule, index) => {
    const path = `rules[${index}]`;

    if (
      !rule.description ||
      Buffer.byteLength(rule.description, "utf-8") > 128
    ) {
      errors.push(t("gateway.security.error.description", { path }));
    }
    if (!rule.ruleType) {
      errors.push(t("gateway.security.error.ruleType", { path }));
      return;
    }
    const ruleType = rule.ruleType;

    if (ruleType === "BASIC" && rule.priority !== undefined) {
      errors.push(t("gateway.security.error.priorityBasic", { path }));
    }

    const conditions = rule.conditions ?? [];
    if (conditions.length === 0) {
      errors.push(t("gateway.security.error.conditionsEmpty", { path }));
      return;
    }
    if (ruleType === "BASIC" && conditions.length !== 1) {
      errors.push(t("gateway.security.error.basicConditionCount", { path }));
    }
    if (ruleType === "PRECISE" && conditions.length > 20) {
      errors.push(t("gateway.security.error.preciseConditionCount", { path }));
    }

    conditions.forEach((condition, conditionIndex) => {
      const conditionPath = `${path}.conditions[${conditionIndex}]`;
      const { target, matchType } = condition;
      if (!target || !matchType) {
        errors.push(
          t("gateway.security.error.conditionIncomplete", { path: conditionPath }),
        );
        return;
      }
      const allowed = SECURITY_TARGET_MATCH_TYPES[ruleType][target];
      if (!allowed) {
        errors.push(
          t("gateway.security.error.targetUnsupported", {
            path: conditionPath,
            ruleType,
            target,
          }),
        );
        return;
      }
      if (!allowed.includes(matchType)) {
        errors.push(
          t("gateway.security.error.matchTypeUnsupported", {
            path: conditionPath,
            ruleType,
            target,
            matchType,
          }),
        );
      }

      const values = condition.values ?? [];
      if (!SECURITY_VALUE_MATCH_TYPES.includes(matchType)) {
        if (values.length > 0) {
          errors.push(
            t("gateway.security.error.valuesForbidden", {
              path: conditionPath,
              matchType,
            }),
          );
        }
        return;
      }
      if (values.length === 0) {
        errors.push(
          t("gateway.security.error.valuesRequired", {
            path: conditionPath,
            matchType,
          }),
        );
        return;
      }
      if (values.length > 30) {
        errors.push(t("gateway.security.error.valuesTooMany", { path: conditionPath }));
      }

      values.forEach((value, valueIndex) => {
        const valuePath = `${conditionPath}.values[${valueIndex}]`;
        const length = Buffer.byteLength(value, "utf-8");
        if (length < 1 || length > 1024) {
          errors.push(t("gateway.security.error.valueLength", { path: valuePath }));
          return;
        }
        if (target === "CLIENT_IP" && !isValidSecurityClientIp(value)) {
          errors.push(t("gateway.security.error.invalidClientIp", { path: valuePath }));
        }
        if (
          target === "METHOD" &&
          !SECURITY_METHOD_VALUES.includes(
            value.toUpperCase() as (typeof SECURITY_METHOD_VALUES)[number],
          )
        ) {
          errors.push(
            t("gateway.security.error.invalidMethod", { path: valuePath, value }),
          );
        }
        if (target === "URL_PATH" && !isValidSecurityUrlPath(value, false)) {
          errors.push(t("gateway.security.error.invalidUrlPath", { path: valuePath }));
        }
        if (target === "FULL_URI" && !isValidSecurityUrlPath(value, true)) {
          errors.push(t("gateway.security.error.invalidFullUri", { path: valuePath }));
        }
      });
    });
  });

  const basicCount = rules.filter((rule) => rule.ruleType === "BASIC").length;
  const preciseCount = rules.filter((rule) => rule.ruleType === "PRECISE").length;
  if (basicCount > 50) {
    errors.push(
      t("gateway.security.error.basicTooMany", { count: String(basicCount) }),
    );
  }
  if (preciseCount > 5) {
    errors.push(
      t("gateway.security.error.preciseTooMany", { count: String(preciseCount) }),
    );
  }

  if (errors.length > 0) {
    throw new Error(
      t("gateway.security.error.summary", { errors: errors.join("\n") }),
    );
  }
}

/**
 * Domain-level security rules; `rules: []` explicitly clears all rules.
 * Aligned with CLI `mapRuleToApi` (explicit Enable / Action / Conditions defaults).
 */
function toSecuritySet(
  input?: { ruleType?: SecurityRuleType; rules?: SecurityRuleInput[] },
  existingRules?: Array<Record<string, unknown>>,
) {
  if (!input || input.rules === undefined) {
    return undefined;
  }
  const scopeType = input.ruleType;
  if (scopeType) {
    // Same as CLI --rule-type: an explicit ruleType must match the scoped type.
    const mismatchIndex = input.rules.findIndex(
      (rule) => rule.ruleType && rule.ruleType !== scopeType,
    );
    if (mismatchIndex >= 0) {
      throw new Error(
        t("gateway.security.error.ruleTypeMismatch", {
          path: `rules[${mismatchIndex}]`,
          actual: input.rules[mismatchIndex]?.ruleType ?? "",
          expected: scopeType,
        }),
      );
    }
  }
  const normalizedRules: SecurityRuleInput[] = scopeType
    ? input.rules.map((rule) => ({ ...rule, ruleType: scopeType }))
    : input.rules;
  validateSecurityRules(normalizedRules);
  // Same storage order as CLI `toStorageOrder`: BASIC first, PRECISE second.
  const orderedRules = [
    ...normalizedRules.filter((rule) => rule.ruleType !== "PRECISE"),
    ...normalizedRules.filter((rule) => rule.ruleType === "PRECISE"),
  ];
  const targetRules = orderedRules.map((rule) => ({
    RuleType: rule.ruleType,
    Description: rule.description ?? "",
    Enable: rule.enable !== false,
    Action: rule.action ?? "DENY",
    ...(rule.ruleType === "PRECISE" && rule.priority !== undefined
      ? { Priority: rule.priority }
      : {}),
    Conditions: (rule.conditions ?? []).map((condition) => ({
      Target: condition.target,
      MatchType: condition.matchType,
      Values: (condition.values ?? []).map((value) =>
        condition.target === "METHOD" ? value.toUpperCase() : value,
      ),
    })),
  }));
  if (!scopeType) {
    return { Rules: targetRules };
  }
  // Same as CLI scoped merge: keep the other type's raw rules untouched.
  const current = existingRules ?? [];
  const currentBasic = current.filter(
    (rule) => (rule.RuleType ?? "BASIC") !== "PRECISE",
  );
  const currentPrecise = current.filter((rule) => rule.RuleType === "PRECISE");
  return {
    Rules:
      scopeType === "BASIC"
        ? [...targetRules, ...currentPrecise]
        : [...currentBasic, ...targetRules],
  };
}

/** API rule (PascalCase) → MCP input rule (camelCase), aligned with CLI `mapRuleFromApi`. */
function fromSecurityRuleApi(rule: Record<string, unknown>): SecurityRuleInput {
  const ruleType: SecurityRuleType = rule.RuleType === "PRECISE" ? "PRECISE" : "BASIC";
  const conditions = Array.isArray(rule.Conditions) ? rule.Conditions : [];
  return {
    description: typeof rule.Description === "string" ? rule.Description : "",
    enable: rule.Enable !== false,
    ruleType,
    action: (rule.Action as SecurityRuleAction | undefined) ?? "DENY",
    ...(ruleType === "PRECISE" && rule.Priority !== undefined
      ? { priority: rule.Priority as number }
      : {}),
    conditions: conditions.map((condition) => {
      const item = condition as Record<string, unknown>;
      return {
        target: item.Target as SecurityRuleTarget,
        matchType: item.MatchType as SecurityRuleMatchType,
        values: Array.isArray(item.Values) ? (item.Values as string[]) : [],
      };
    }),
  };
}

function getSecurityRulesFromExtension(extension: unknown): SecurityRuleInput[] {
  const rules = (extension as { Security?: { Rules?: unknown[] } } | undefined)
    ?.Security?.Rules;
  if (!Array.isArray(rules)) {
    return [];
  }
  return rules.map((rule) => fromSecurityRuleApi(rule as Record<string, unknown>));
}

/** Route-level extension: custom headers and cache rules only. */
function toExtension(input?: ExtensionInput) {
  if (!input) {
    return undefined;
  }
  const output: Record<string, unknown> = {};
  const headersHandler = toHeadersHandler(input.headersHandler);
  if (headersHandler) {
    output.HeadersHandler = headersHandler;
  }
  const cache = toCacheSet(input.cache);
  if (cache) {
    output.Cache = cache;
  }
  return Object.keys(output).length ? output : undefined;
}

/**
 * Domain-level extension: start from the existing domain Extension (same as
 * CLI `submitRules` merging `record.Extension`) so partial updates such as
 * setting security rules do not wipe cache / headers already configured.
 */
function resolveDomainExtension(
  input?: DomainExtensionInput,
  existing?: Record<string, unknown>,
) {
  const output: Record<string, unknown> = { ...(existing ?? {}) };
  if (!input) {
    return Object.keys(output).length ? output : undefined;
  }
  if (input.headersHandler) {
    const headersHandler = toHeadersHandler(input.headersHandler);
    if (headersHandler) {
      output.HeadersHandler = headersHandler;
    }
  }
  if (input.cache) {
    const cache = toCacheSet(input.cache);
    if (cache) {
      output.Cache = cache;
    }
  }
  if (input.security) {
    const existingSecurity = existing?.Security as
      | { Rules?: Array<Record<string, unknown>> }
      | undefined;
    const security = toSecuritySet(input.security, existingSecurity?.Rules);
    if (security) {
      output.Security = security;
    }
  }
  return Object.keys(output).length ? output : undefined;
}

function toPathRewrite(input?: PathRewriteInput) {
  if (!input) {
    return undefined;
  }
  const output: { Prefix?: string; StaticStorePrefix?: string } = {};
  if (typeof input.prefix === "string") {
    output.Prefix = input.prefix;
  }
  if (typeof input.staticStorePrefix === "string") {
    output.StaticStorePrefix = input.staticStorePrefix;
  }
  return Object.keys(output).length ? output : undefined;
}

function toQpsPolicy(input?: QpsPolicyInput) {
  if (!input) {
    return undefined;
  }
  const output: {
    QPSTotal?: number;
    QPSPerClient?: { LimitBy?: "ClientIP" | "UserID"; LimitValue?: number };
  } = {};
  if (typeof input.total === "number") {
    output.QPSTotal = input.total;
  }
  if (input.perClient) {
    const perClient: { LimitBy?: "ClientIP" | "UserID"; LimitValue?: number } = {};
    if (input.perClient.limitBy) {
      perClient.LimitBy = input.perClient.limitBy;
    }
    if (typeof input.perClient.limitValue === "number") {
      perClient.LimitValue = input.perClient.limitValue;
    }
    if (Object.keys(perClient).length) {
      output.QPSPerClient = perClient;
    }
  }
  return Object.keys(output).length ? output : undefined;
}

/**
 * Route fields that ModifyHTTPServiceRoute replaces wholesale. When an update
 * omits one of them, the existing value must be carried over — otherwise a
 * partial update (e.g. only bumping QPS) would silently wipe CORS / rewrite /
 * headers / cache rules.
 */
const PRESERVED_ROUTE_FIELDS = [
  "EnableAuth",
  "EnableSafeDomain",
  "EnablePathTransmission",
  "PathRewrite",
  "QPSPolicy",
  "Extension",
  "Enable",
] as const;

function carryOverRouteFields(
  route: Record<string, unknown>,
  existing: Record<string, unknown> | undefined,
) {
  if (!existing) {
    return route;
  }
  for (const field of PRESERVED_ROUTE_FIELDS) {
    if (route[field] === undefined && existing[field] !== undefined) {
      route[field] = existing[field];
    }
  }
  return route;
}

/** Single check item from VerifyHTTPServiceRoute. */
type VerifyHttpServiceRouteCheck = VerifyHttpServiceRouteCheckItem;

/** Response shape of env.verifyHttpServiceRoute (manager-node >= 5.8.1). */
type VerifyHttpServiceRouteResult = VerifyHttpServiceRouteRes;

type VerifyDnsRecord = {
  subdomain?: string;
  recordType?: string;
  recordValue?: string;
};

type FailedVerifyCheck = {
  name: string;
  status: string;
  code?: string;
  message?: string;
  dnsRecords?: VerifyDnsRecord[];
};

/**
 * Collect FAIL items from VerifyHTTPServiceRoute, mapping DNS records to
 * lowercase field names for MCP structured output (aligned with CLI 3.8.1).
 */
function collectFailedVerifyChecks(
  result: VerifyHttpServiceRouteResult,
): FailedVerifyCheck[] {
  const checkItems: Record<string, VerifyHttpServiceRouteCheck | undefined> = {
    ownership: result.Ownership,
    cert: result.Cert,
    quota: result.Quota,
    routeConflict: result.RouteConflict,
    domainConflict: result.DomainConflict,
    internalAccount: result.InternalAccount,
    blacklist: result.Blacklist,
    cdnResource: result.CDNResource,
    eo: result.EO,
  };

  return Object.entries(checkItems)
    .filter(([, item]) => item?.Status === "FAIL")
    .map(([name, item]) => {
      const dnsRecords = item?.OwnershipVerification?.DnsVerification?.map(
        ({ Subdomain, RecordType, RecordValue }) => ({
          subdomain: Subdomain,
          recordType: RecordType,
          recordValue: RecordValue,
        }),
      );
      return {
        name,
        status: item!.Status!,
        ...(item?.Code ? { code: item.Code } : {}),
        ...(item?.Message ? { message: item.Message } : {}),
        ...(dnsRecords?.length ? { dnsRecords } : {}),
      };
    });
}

function isDefaultHttpServiceDomain(domain: string): boolean {
  return /(^|\.)app\.tcloudbase\.com$/i.test(domain);
}

export function registerGatewayTools(server: ExtendedMcpServer) {
  const cloudBaseOptions = server.cloudBaseOptions;
  const getManager = () => getCloudBaseManager({ cloudBaseOptions });
  const resolveEnvId = () => getEnvId(cloudBaseOptions);

  const buildEnvelope = (
    data: Record<string, unknown>,
    message: string,
    nextActions?: GatewayToolEnvelope["nextActions"],
  ): GatewayToolEnvelope => ({
    success: true,
    data,
    message,
    ...(nextActions?.length ? { nextActions } : {}),
  });

  const buildErrorEnvelope = (error: unknown) => ({
    success: false,
    data: {},
    message: error instanceof Error ? error.message : String(error),
  });

  /**
   * 上游目标存在性校验（F1）。
   *
   * 背景：`createHttpServiceRoute` 不校验 `UpstreamResourceName` 是否存在，预检
   * （VerifyHTTPServiceRoute）也只查域名归属/证书/配额，因此**不存在的上游也能真实落库并
   * 返回 success**，形成悬空路由（path 被占用、指向不存在的目标）。实测两站复现。
   *
   * 设计原则：**只在能证明「不存在」时拒绝**。
   * - 列表接口报错、分页未扫全、类型不支持 → `unknown`，放行并记日志（fail-open）。
   *   校验失败绝不该阻塞用户创建合法路由。
   * - 只有扫完全量且确实没有该名称时，才返回 `missing`。
   *
   * 覆盖范围：SCF / WEB_SCF（函数列表）、CBR（云托管服务列表）。
   * NOT covered：STATIC_STORE 的 UpstreamResourceName 是静态托管**实例名/固定别名
   * staticstore**（不是 CloudApp 应用名），可靠列举要额外走 DescribeStaticStore，且该资源
   * 随托管启用必然存在、悬空风险低；LH（轻量应用服务器）无列举接口。两者一律 fail-open。
   */
  const UPSTREAM_PROBE_PAGE_SIZE = 100;
  const UPSTREAM_PROBE_MAX_PAGES = 5;
  const UPSTREAM_PROBE_CANDIDATE_LIMIT = 10;

  type UpstreamProbeResult =
    | { status: "exists" }
    | { status: "missing"; candidates: string[] }
    | { status: "unknown"; reason: string };

  const probeUpstreamResource = async (
    cloudbase: any,
    params: {
      upstreamResourceType: UpstreamResourceType;
      upstreamResourceName: string;
    },
  ): Promise<UpstreamProbeResult> => {
    const wanted = params.upstreamResourceName.trim();
    const upstreamResourceType = params.upstreamResourceType;
    try {
      if (upstreamResourceType === "SCF" || upstreamResourceType === "WEB_SCF") {
        // fail-open：老 SDK / mock 没有该 API 时不校验，绝不让「拿不到列表」变成「判定不存在」。
        if (typeof cloudbase.functions?.getFunctionList !== "function") {
          return { status: "unknown", reason: "function-list-api-unavailable" };
        }
        const names = new Set<string>();
        let scanned = 0;
        let total = Number.POSITIVE_INFINITY;
        for (let page = 0; page < UPSTREAM_PROBE_MAX_PAGES; page += 1) {
          const res = await cloudbase.functions.getFunctionList(
            UPSTREAM_PROBE_PAGE_SIZE,
            scanned,
          );
          const list: unknown[] = Array.isArray(res?.Functions) ? res.Functions : [];
          for (const item of list) {
            const name = (item as { FunctionName?: unknown } | null)?.FunctionName;
            if (typeof name === "string" && name) {
              names.add(name);
            }
          }
          scanned += list.length;
          total = typeof res?.TotalCount === "number" ? res.TotalCount : scanned;
          if (names.has(wanted) || list.length === 0 || scanned >= total) {
            break;
          }
        }
        if (names.has(wanted)) {
          return { status: "exists" };
        }
        if (scanned >= total) {
          return {
            status: "missing",
            candidates: [...names].slice(0, UPSTREAM_PROBE_CANDIDATE_LIMIT),
          };
        }
        return { status: "unknown", reason: "function-list-partially-scanned" };
      }

      if (upstreamResourceType === "CBR") {
        // fail-open：同上，`cloudrun?.list` 缺失时会短路成 undefined，若不显式拦截会被
        // 误判成「列表为空 = 目标不存在」，从而错误拒绝合法路由。
        if (typeof cloudbase.cloudrun?.list !== "function") {
          return { status: "unknown", reason: "cloudrun-list-api-unavailable" };
        }
        const names = new Set<string>();
        for (let page = 1; page <= UPSTREAM_PROBE_MAX_PAGES; page += 1) {
          const res = await cloudbase.cloudrun.list({
            pageSize: UPSTREAM_PROBE_PAGE_SIZE,
            pageNum: page,
          });
          const list: unknown[] = Array.isArray(res?.ServerList) ? res.ServerList : [];
          for (const item of list) {
            const record = item as { ServerName?: unknown; Name?: unknown } | null;
            const name = record?.ServerName ?? record?.Name;
            if (typeof name === "string" && name) {
              names.add(name);
            }
          }
          const total = typeof res?.Total === "number" ? res.Total : names.size;
          if (names.has(wanted) || list.length === 0 || names.size >= total) {
            break;
          }
        }
        if (names.has(wanted)) {
          return { status: "exists" };
        }
        return {
          status: "missing",
          candidates: [...names].slice(0, UPSTREAM_PROBE_CANDIDATE_LIMIT),
        };
      }

      // STATIC_STORE / LH：无可靠的实例列举通路，不校验（见上方说明）。
      return { status: "unknown", reason: `unsupported-upstream-type:${upstreamResourceType}` };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { status: "unknown", reason: message };
    }
  };

  /** 上游缺失时的候选列举工具，按类型给出下一步可用的只读入口。 */
  const upstreamProbeNextAction = (
    upstreamResourceType: UpstreamResourceType,
  ): { tool: string; action: string; reason: string } | null => {
    if (upstreamResourceType === "SCF" || upstreamResourceType === "WEB_SCF") {
      return {
        tool: "queryFunctions",
        action: "listFunctions",
        reason: t("gateway.create.upstreamNotFoundReason"),
      };
    }
    if (upstreamResourceType === "CBR") {
      return {
        tool: "queryCloudRun",
        action: "list",
        reason: t("gateway.create.upstreamNotFoundReason"),
      };
    }
    return null;
  };

  const verifyHttpServiceRouteOrFail = async (params: {
    envId: string;
    domainParam: HTTPServiceDomainParam;
    action: string;
    /** When true, API exceptions degrade to warn for default HTTPSERVICE domains. */
    allowDefaultDomainApiFallback?: boolean;
  }): Promise<GatewayToolEnvelope | null> => {
    const cloudbase = await getManager();
    let result: VerifyHttpServiceRouteResult;
    try {
      result = await cloudbase.env.verifyHttpServiceRoute({
        EnvId: params.envId,
        Domain: params.domainParam,
      });
    } catch (err: unknown) {
      const domain = params.domainParam.Domain;
      if (
        params.allowDefaultDomainApiFallback &&
        domain &&
        isDefaultHttpServiceDomain(domain)
      ) {
        const message = err instanceof Error ? err.message : String(err);
        server.logger?.({
          type: "errorToolCall",
          toolName: "manageGateway",
          message: `verifyHttpServiceRoute skipped for default domain ${domain}: ${message}`,
        });
        return null;
      }
      throw err;
    }

    logCloudBaseResult(server.logger, result);

    if (result.Passed !== false) {
      return null;
    }

    const checks = collectFailedVerifyChecks(result);
    const ownershipDns = checks.find((c) => c.name === "ownership")?.dnsRecords;
    const hasDns = Boolean(ownershipDns?.length);

    return {
      success: false,
      data: {
        action: params.action,
        domain: params.domainParam.Domain,
        checks,
        ...(result.RequestId ? { requestId: result.RequestId } : {}),
      },
      message: hasDns
        ? t("gateway.verify.failWithDns")
        : t("gateway.verify.fail"),
      nextActions: [
        {
          tool: "manageGateway",
          action: params.action,
          reason: hasDns
            ? t("gateway.verify.failWithDnsReason")
            : t("gateway.verify.failReason"),
        },
      ],
    };
  };

  /**
   * Resolve SSL certificate ID for bindCustomDomain.
   * Explicit certificateId wins; otherwise search by domain (single → auto, multi → guidance).
   */
  const resolveCertificateIdForBind = async (
    domain: string,
    certificateId: string | undefined,
  ): Promise<
    | { ok: true; certificateId: string }
    | { ok: false; envelope: GatewayToolEnvelope }
  > => {
    if (certificateId) {
      return { ok: true, certificateId };
    }

    const cloudbase = await getManager();
    let certificates: Array<{
      CertificateId?: string;
      Domain?: string;
      Alias?: string;
      CertEndTime?: string;
    }> = [];
    try {
      const res = await cloudbase.env.describeCertificates({
        SearchKey: domain,
      });
      certificates = res?.Certificates ?? [];
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(
        t("gateway.cert.listFailed", { message }),
      );
    }

    if (certificates.length === 0) {
      return {
        ok: false,
        envelope: {
          success: false,
          data: { action: "bindCustomDomain", domain, certificates: [] },
          message: t("gateway.cert.noneFound", { domain }),
          nextActions: [
            {
              tool: "manageGateway",
              action: "bindCustomDomain",
              reason: t("gateway.cert.noneFoundReason"),
            },
          ],
        },
      };
    }

    if (certificates.length === 1) {
      const only = certificates[0]?.CertificateId;
      if (!only) {
        throw new Error(
          t("gateway.cert.missingId", { domain }),
        );
      }
      return { ok: true, certificateId: only };
    }

    const options = certificates.map((cert) => ({
      certificateId: cert.CertificateId,
      domain: cert.Domain,
      alias: cert.Alias,
      certEndTime: cert.CertEndTime,
    }));

    return {
      ok: false,
      envelope: {
        success: false,
        data: {
          action: "bindCustomDomain",
          domain,
          certificates: options,
        },
        message: t("gateway.cert.multiSelect", { count: certificates.length }),
        nextActions: options
          .filter((c) => c.certificateId)
          .map((c) => ({
            tool: "manageGateway",
            action: "bindCustomDomain",
            reason: t("gateway.cert.multiReason", {
              certificateId: c.certificateId ?? "-",
              domain: c.domain ?? "-",
              certEndTime: c.certEndTime ?? "-",
            }),
          })),
      },
    };
  };

  const withEnvelope = async (handler: () => Promise<GatewayToolEnvelope>) => {
    try {
      return jsonContent(await handler());
    } catch (error) {
      return jsonContent(buildErrorEnvelope(error));
    }
  };

  const listHttpServiceRoutes = async (options?: {
    domain?: string;
    domainType?: string;
    offset?: number;
    limit?: number;
  }) => {
    const filters: Array<{
      Name: "Domain" | "Path" | "DomainType" | "UpstreamResourceType";
      Values: string[];
    }> = [];
    if (options?.domain) {
      filters.push({ Name: "Domain", Values: [options.domain] });
    }
    if (options?.domainType) {
      filters.push({ Name: "DomainType", Values: [options.domainType] });
    }

    const cloudbase = await getManager();
    const result = await cloudbase.env.describeHttpServiceRoute({
      EnvId: await resolveEnvId(),
      Limit: options?.limit ?? 1000,
      ...(options?.offset !== undefined ? { Offset: options.offset } : {}),
      ...(filters.length ? { Filters: filters } : {}),
    });
    logCloudBaseResult(server.logger, result);
    return result;
  };

  /**
   * Find a domain record (custom or default) by exact Domain match.
   * Re-filters client-side because some SDKs/mocks ignore Filters.
   */
  const findHttpServiceDomainRecord = async (
    domain: string,
  ): Promise<HTTPServiceDomain | undefined> => {
    const find = (result: { Domains?: HTTPServiceDomain[] }) =>
      (result.Domains ?? []).find(
        (item) =>
          typeof item.Domain === "string" &&
          item.Domain.toLowerCase() === domain.toLowerCase(),
      );
    let record = find(await listHttpServiceRoutes({ domain }));
    if (!record) {
      // 域名下暂时没有路由时筛 Domain 可能查不到，退回全量再找一次。
      record = find(await listHttpServiceRoutes());
    }
    return record;
  };

  /** Paginate all DomainType=HTTPSERVICE records for custom domain overviews. */
  const listAllCustomHttpDomains = async (): Promise<HTTPServiceDomain[]> => {
    const pageSize = 1000;
    const maxPages = 10;
    const domains: HTTPServiceDomain[] = [];
    let offset = 0;
    for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
      const result = await listHttpServiceRoutes({
        domainType: HTTP_SERVICE_DOMAIN_TYPE,
        offset,
        limit: pageSize,
      });
      const rawPage = result.Domains ?? [];
      domains.push(...rawPage);
      offset += rawPage.length;
      const totalCount =
        typeof result.TotalCount === "number" ? result.TotalCount : offset;
      if (rawPage.length === 0 || offset >= totalCount) {
        break;
      }
    }
    return domains.filter((item) => item.IsDefault !== true);
  };

  /** Existing domain-level Extension (incl. Security rules) for merge-on-write. */
  const resolveExistingDomainExtension = async (
    domain: string,
  ): Promise<Record<string, unknown> | undefined> => {
    const result = await listHttpServiceRoutes({ domain });
    const record = (result.Domains ?? []).find(
      (item) => item.Domain === domain,
    ) as { Extension?: Record<string, unknown> } | undefined;
    return record?.Extension;
  };

  const flattenRoutes = (result: {
    Domains?: Array<{
      Domain?: string;
      DomainType?: string;
      AccessType?: string;
      IsDefault?: boolean;
      Routes?: Array<object>;
    }>;
  }): FlatRoute[] =>
    (result.Domains ?? []).flatMap((domainItem) =>
      (domainItem.Routes ?? []).map((route) => ({
        Domain: domainItem.Domain ?? "",
        DomainType: domainItem.DomainType,
        AccessType: domainItem.AccessType,
        IsDefault: domainItem.IsDefault,
        ...(route as Record<string, unknown>),
      })),
    );

  const buildRouteUrls = (routes: FlatRoute[]) => {
    const candidates: GatewayRouteUrlCandidate[] = routes.map((route) => ({
      Domain: route.Domain,
      Path: route.Path,
      IsDefault: route.IsDefault,
      Enable:
        typeof route.Enable === "boolean" ? route.Enable : undefined,
      UpstreamResourceType: route.UpstreamResourceType,
      UpstreamResourceName: route.UpstreamResourceName,
    }));
    return rankGatewayAccessUrls(candidates).map((item) => item.url);
  };

  const buildAccessUrlFields = (routes: FlatRoute[]) => {
    const candidates: GatewayRouteUrlCandidate[] = routes.map((route) => ({
      Domain: route.Domain,
      Path: route.Path,
      IsDefault: route.IsDefault,
      Enable:
        typeof route.Enable === "boolean" ? route.Enable : undefined,
      UpstreamResourceType: route.UpstreamResourceType,
      UpstreamResourceName: route.UpstreamResourceName,
    }));
    const disabledAccessUrls = rankGatewayAccessUrls(candidates, {
      includeDisabled: true,
    })
      .filter((item) => !item.enabled)
      .map((item) => item.url);
    const envelope = toAccessUrlEnvelope(
      rankGatewayAccessUrls(candidates),
      disabledAccessUrls,
    );
    return {
      ...(envelope.accessUrl ? { accessUrl: envelope.accessUrl } : {}),
      accessUrls: envelope.accessUrls,
      ...(envelope.accessUrlSource
        ? { accessUrlSource: envelope.accessUrlSource }
        : {}),
      accessUrlReachable: Boolean(envelope.accessUrl),
      ...(disabledAccessUrls.length > 0
        ? { disabledAccessUrls, routeDisabled: true }
        : {}),
    };
  };

  const pickUsableDefaultDomain = (
    domains: Array<{
      Domain?: string;
      DomainType?: string;
      IsDefault?: boolean;
      Enable?: boolean;
      Status?: string;
    }>,
  ) => {
    const candidates = domains.filter(
      (item) => item.IsDefault === true && item.Domain,
    );
    return (
      candidates.find(
        (item) =>
          item.Enable !== false &&
          // Platform may return Success/success; normalize before matching.
          typeof item.Status === "string" &&
          item.Status.toLowerCase() === "success",
      ) ??
      candidates.find((item) => item.Enable !== false) ??
      candidates[0]
    );
  };

  const getGatewayPrivilege = async (): Promise<GatewayPrivilege> => {
    const cloudbase = await getManager();
    const result = await cloudbase
      .commonService("tcb", "2018-06-08")
      .call({
        Action: "DescribeCloudBaseGWPrivilege",
        Param: {
          ServiceId: await resolveEnvId(),
        },
      });
    logCloudBaseResult(server.logger, result);
    return result ?? {};
  };

  const buildPrivilegeDescription = (privilege: GatewayPrivilege) => {
    const serviceStatus =
      privilege.EnableService === undefined
        ? t("gateway.privilege.unknown")
        : privilege.EnableService === true
          ? t("gateway.privilege.on")
          : t("gateway.privilege.off");
    const authStatus =
      privilege.EnableAuth === undefined
        ? t("gateway.privilege.unknown")
        : privilege.EnableAuth === true
          ? t("gateway.privilege.on")
          : t("gateway.privilege.off");
    return t("gateway.privilege.description", { serviceStatus, authStatus });
  };

  const resolveDefaultHttpDomain = async () => {
    // Match console DescribeHTTPServiceRoute usage: filter DomainType=HTTPSERVICE.
    // Envs often also expose an IsDefault STATIC_STORE domain (*.tcloudbaseapp.com);
    // that is NOT the default HTTP access entry (*.{region}.app.tcloudbase.com).
    const httpServiceRoutes = await listHttpServiceRoutes({
      domainType: HTTP_SERVICE_DOMAIN_TYPE,
    });
    // Always re-filter client-side: some SDKs/mocks may ignore Filters.
    let preferred = pickUsableDefaultDomain(
      (httpServiceRoutes.Domains ?? []).filter(
        (item) => item.DomainType === HTTP_SERVICE_DOMAIN_TYPE,
      ),
    );

    if (!preferred?.Domain) {
      const allRoutes = await listHttpServiceRoutes();
      preferred = pickUsableDefaultDomain(
        (allRoutes.Domains ?? []).filter(
          (item) => item.DomainType === HTTP_SERVICE_DOMAIN_TYPE,
        ),
      );
    }

    if (!preferred?.Domain) {
      throw new Error(
        t("gateway.defaultDomain.notReady"),
      );
    }

    return preferred.Domain;
  };

  const resolveRouteDomain = async (preferredDomain?: string) => {
    if (preferredDomain) {
      return preferredDomain;
    }
    return resolveDefaultHttpDomain();
  };

  const resolveUpstreamResourceType = (input: {
    upstreamResourceType?: UpstreamResourceType;
    routeUpstreamResourceType?: UpstreamResourceType;
  }): UpstreamResourceType => {
    const resolved =
      input.routeUpstreamResourceType ?? input.upstreamResourceType;
    if (resolved) {
      return resolved;
    }

    throw new Error(
      t("gateway.upstreamTypeRequired"),
    );
  };

  const normalizeRoutePayload = async (
    input: ManageGatewayInput,
  ): Promise<{
    EnvId: string;
    Domain: {
      Domain: string;
      Protocol?: DomainProtocol;
      Extension?: Record<string, unknown>;
      Routes: Array<{
        Path: string;
        UpstreamResourceType: UpstreamResourceType;
        UpstreamResourceName: string;
        EnableAuth?: boolean;
        EnableSafeDomain?: boolean;
        EnablePathTransmission?: boolean;
        PathRewrite?: { Prefix?: string; StaticStorePrefix?: string };
        QPSPolicy?: {
          QPSTotal?: number;
          QPSPerClient?: { LimitBy?: "ClientIP" | "UserID"; LimitValue?: number };
        };
        Extension?: Record<string, unknown>;
        Enable?: boolean;
      }>;
    };
    resolved: {
      domain: string;
      path: string;
      upstreamResourceType: UpstreamResourceType;
      upstreamResourceName: string;
      enableAuth?: boolean;
      enableSafeDomain?: boolean;
      enablePathTransmission?: boolean;
      enable?: boolean;
    };
  }> => {
    const upstreamResourceName =
      input.route?.serviceName ?? input.targetName;
    if (!upstreamResourceName) {
      throw new Error(
        t("gateway.upstreamNameRequired"),
      );
    }

    const upstreamResourceType = resolveUpstreamResourceType({
      upstreamResourceType: input.upstreamResourceType,
      routeUpstreamResourceType: input.route?.upstreamResourceType,
    });

    const path = normalizeAccessPath(
      input.route?.path ?? input.path ?? `/${upstreamResourceName}`,
    );
    const domain = await resolveRouteDomain(input.domain);
    const pick = <T,>(routeValue: T | undefined, topValue: T | undefined) =>
      routeValue !== undefined ? routeValue : topValue;
    const enableAuth = pick(input.route?.auth, input.auth);
    const enableSafeDomain = pick(
      input.route?.enableSafeDomain,
      input.enableSafeDomain,
    );
    const enablePathTransmission = pick(
      input.route?.enablePathTransmission,
      input.enablePathTransmission,
    );
    const routePathRewrite = toPathRewrite(
      pick(input.route?.pathRewrite, input.pathRewrite),
    );
    const routeQpsPolicy = toQpsPolicy(
      pick(input.route?.qpsPolicy, input.qpsPolicy),
    );
    const routeExtension = toExtension(pick(input.route?.extension, input.extension));
    // Route enable: prefer route.enable. For updateRoute only, top-level
    // enable also maps to Route.Enable (enableService/authSwitch use the
    // same field name but different actions).
    const routeEnable =
      input.route?.enable !== undefined
        ? input.route.enable
        : input.action === "updateRoute" &&
            typeof input.enable === "boolean"
          ? input.enable
          : undefined;

    const route: {
      Path: string;
      UpstreamResourceType: UpstreamResourceType;
      UpstreamResourceName: string;
      EnableAuth?: boolean;
      EnableSafeDomain?: boolean;
      EnablePathTransmission?: boolean;
      PathRewrite?: { Prefix?: string; StaticStorePrefix?: string };
      QPSPolicy?: {
        QPSTotal?: number;
        QPSPerClient?: { LimitBy?: "ClientIP" | "UserID"; LimitValue?: number };
      };
      Extension?: Record<string, unknown>;
      Enable?: boolean;
    } = {
      Path: path,
      UpstreamResourceType: upstreamResourceType,
      UpstreamResourceName: upstreamResourceName,
    };
    if (enableAuth !== undefined) {
      route.EnableAuth = enableAuth;
    }
    if (enableSafeDomain !== undefined) {
      route.EnableSafeDomain = enableSafeDomain;
    }
    if (enablePathTransmission !== undefined) {
      route.EnablePathTransmission = enablePathTransmission;
    }
    if (routePathRewrite) {
      route.PathRewrite = routePathRewrite;
    }
    if (routeQpsPolicy) {
      route.QPSPolicy = routeQpsPolicy;
    }
    if (routeExtension) {
      route.Extension = routeExtension;
    }
    if (routeEnable !== undefined) {
      route.Enable = routeEnable;
    }

    return {
      EnvId: await resolveEnvId(),
      Domain: {
        Domain: domain,
        ...(input.protocol ? { Protocol: input.protocol } : {}),
        Routes: [route],
      },
      resolved: {
        domain,
        path,
        upstreamResourceType,
        upstreamResourceName,
        enableAuth,
        enableSafeDomain,
        enablePathTransmission,
        enable: routeEnable,
      },
    };
  };

  const resolveExistingRouteForToggle = async (input: {
    path?: string;
    routePath?: string;
    domain?: string;
    targetName?: string;
    routeServiceName?: string;
  }): Promise<FlatRoute> => {
    const routePath = input.routePath ?? input.path;
    if (!routePath) {
      throw new Error(
        t("gateway.toggle.pathRequired"),
      );
    }

    const normalizedPath = normalizeAccessPath(routePath);
    const preferredDomain = input.domain;
    const result = await listHttpServiceRoutes(
      preferredDomain ? { domain: preferredDomain } : undefined,
    );
    const upstreamName = input.routeServiceName ?? input.targetName;
    const matches = flattenRoutes(result).filter((item) => {
      if (
        preferredDomain &&
        item.Domain !== preferredDomain
      ) {
        return false;
      }
      if (normalizeAccessPath(String(item.Path ?? "")) !== normalizedPath) {
        return false;
      }
      if (upstreamName && item.UpstreamResourceName !== upstreamName) {
        return false;
      }
      return true;
    });

    if (matches.length === 0) {
      throw new Error(
        t("gateway.toggle.notFound", {
          path: normalizedPath,
          domainSuffix: preferredDomain
            ? t("gateway.toggle.notFoundDomainSuffix", { domain: preferredDomain })
            : "",
          upstreamSuffix: upstreamName
            ? t("gateway.toggle.notFoundUpstreamSuffix", { upstreamName })
            : "",
        }),
      );
    }

    if (matches.length > 1) {
      const domains = [...new Set(matches.map((item) => item.Domain))];
      throw new Error(
        t("gateway.toggle.ambiguous", {
          path: normalizedPath,
          count: matches.length,
          domains: domains.join(", "),
        }),
      );
    }

    return matches[0]!;
  };

  /**
   * Locate the live record (domain + route) so partial updates can carry over
   * fields the caller did not touch.
   */
  const findExistingRouteRecord = async (domain: string, path: string) => {
    const result = await listHttpServiceRoutes({ domain });
    const domainRecord = (result.Domains ?? []).find(
      (item) => item.Domain === domain,
    );
    const route = (domainRecord?.Routes ?? []).find(
      (item) =>
        normalizeAccessPath(String((item as { Path?: string }).Path ?? "")) ===
        path,
    );
    return {
      domainRecord,
      route: route as unknown as Record<string, unknown> | undefined,
    };
  };

  /** CDN vs EO is decided by the domain's access type; default to CDN. */
  /**
   * 缓存层由域名的接入方式决定，不能猜。
   *
   * - EO / CDN → 对应缓存层
   * - DIRECT / CUSTOM / NONE → CloudBase 侧没有托管缓存，刷新不适用。
   *   实测（2026-10-21）对 DIRECT 域发 CDN 刷新，PurgeHTTPServiceCache 会「成功」登记
   *   一个任务，而 DescribeHTTPServiceCachePurgeTask 随后抛 Third Service Error ——
   *   即后端对 DIRECT 域缺校验、返回不可读错误。这里提前拦住并说明原因。
   */
  const resolveDomainCacheType = async (
    domain: string,
    preferred?: CacheType,
  ): Promise<CacheType> => {
    const findDomain = (result: { Domains?: Array<{ Domain?: string }> }) =>
      (result.Domains ?? []).find((item) => item.Domain === domain);
    let record = findDomain(await listHttpServiceRoutes({ domain }));
    if (!record) {
      // 域名下暂时没有路由时，筛 Domain 可能查不到，退回全量再找一次。
      record = findDomain(await listHttpServiceRoutes());
    }
    if (!record) {
      throw new Error(t("gateway.cache.domainNotFound", { domain }));
    }

    const accessType = String(
      (record as { AccessType?: string }).AccessType ?? "",
    );
    const boundCacheType: CacheType | undefined =
      accessType === "EO" ? "EO" : accessType === "CDN" ? "CDN" : undefined;
    if (!boundCacheType) {
      throw new Error(
        t("gateway.cache.notManaged", {
          domain,
          accessType: accessType || "UNKNOWN",
        }),
      );
    }
    if (preferred && preferred !== boundCacheType) {
      throw new Error(
        t("gateway.cache.typeMismatch", {
          domain,
          accessType: boundCacheType,
          requested: preferred,
        }),
      );
    }
    return boundCacheType;
  };

  const routeMutationNextActions = (
    targetName: string,
  ): GatewayToolEnvelope["nextActions"] => [
    {
      tool: "queryGateway",
      action: "getRoute",
      reason: t("gateway.mutation.pollGetRoute"),
    },
    {
      tool: "queryPermissions",
      action: "getResourcePermission",
      reason: t("gateway.mutation.checkPermission"),
    },
    {
      tool: "managePermissions",
      action: "updateResourcePermission",
      reason: t("gateway.mutation.updatePermission"),
    },
  ];

  const handleQueryGateway = async (
    input: QueryGatewayInput,
  ): Promise<GatewayToolEnvelope> => {
    switch (input.action) {
      case "listCustomDomains": {
        const result = await listHttpServiceRoutes();
        const customDomains = (result.Domains ?? []).filter(
          (item) => item.IsDefault !== true,
        );

        return buildEnvelope(
          {
            action: input.action,
            domains: customDomains,
            total: customDomains.length,
            raw: result,
          },
          t("gateway.query.listCustomDomains", { count: customDomains.length }),
        );
      }
      case "listRoutes": {
        const result = await listHttpServiceRoutes({ domain: input.domain });
        const routes = flattenRoutes(result);

        return buildEnvelope(
          {
            action: input.action,
            routes,
            urls: buildRouteUrls(routes),
            ...buildAccessUrlFields(routes),
            total: result.TotalCount ?? routes.length,
            raw: result,
          },
          t("gateway.query.listRoutes", { count: result.TotalCount ?? routes.length }),
        );
      }
      case "getRoute": {
        if (!input.routeId && !input.targetName && !input.path) {
          throw new Error(
            t("gateway.query.getRouteRequired"),
          );
        }

        const result = await listHttpServiceRoutes({ domain: input.domain });
        const normalizedPath = input.path
          ? normalizeAccessPath(input.path)
          : undefined;
        const matches = flattenRoutes(result).filter((item) => {
          if (input.routeId && item.RouteId !== input.routeId) {
            return false;
          }
          if (input.domain && item.Domain !== input.domain) {
            return false;
          }
          if (
            normalizedPath &&
            normalizeAccessPath(String(item.Path ?? "")) !== normalizedPath
          ) {
            return false;
          }
          if (
            input.targetName &&
            item.UpstreamResourceName !== input.targetName
          ) {
            return false;
          }
          return Boolean(input.routeId || input.targetName || normalizedPath);
        });

        const route = matches.length === 1 ? matches[0] : null;
        const urls = buildRouteUrls(matches);

        return buildEnvelope(
          {
            action: input.action,
            routeId: input.routeId ?? null,
            targetName: input.targetName ?? null,
            path: normalizedPath ?? null,
            domain: input.domain ?? null,
            route,
            routes: matches,
            total: matches.length,
            urls,
            ...buildAccessUrlFields(matches),
            raw: result,
          },
          matches.length === 0
            ? t("gateway.query.getRouteNotFound")
            : matches.length === 1
              ? t("gateway.query.getRouteSingle")
              : t("gateway.query.getRouteMulti", { count: matches.length }),
          [
            {
              tool: "manageGateway",
              action: "createRoute",
              reason: t("gateway.query.getRouteCreateReason"),
            },
          ],
        );
      }
      case "getPrivilege": {
        const privilege = await getGatewayPrivilege();
        const enableService = privilege.EnableService === true;
        const enableAuth = privilege.EnableAuth === true;

        return buildEnvelope(
          {
            action: input.action,
            enableService,
            enableAuth,
            raw: privilege,
          },
          buildPrivilegeDescription(privilege) +
            (enableService ? "" : t("gateway.privilege.nonActivatedHint")),
          enableService
            ? undefined
            : [
                {
                  tool: "manageGateway",
                  action: "enableService",
                  reason: t("gateway.privilege.enableServiceReason"),
                },
              ],
        );
      }
      case "cachePurgeTask": {
        if (!input.domain) {
          throw new Error(t("gateway.query.cachePurgeTaskDomainRequired"));
        }
        const cacheType = await resolveDomainCacheType(
          input.domain,
          input.cacheType,
        );
        const cloudbase = await getManager();
        const result = await cloudbase.env.describeHttpServiceCachePurgeTask({
          EnvId: await resolveEnvId(),
          Domain: input.domain,
          CacheType: cacheType,
          ...(input.taskId ? { TaskId: input.taskId } : {}),
          ...(input.purgeType ? { PurgeType: input.purgeType } : {}),
          ...(input.startTime ? { StartTime: input.startTime } : {}),
          ...(input.endTime ? { EndTime: input.endTime } : {}),
          ...(input.offset !== undefined ? { Offset: input.offset } : {}),
          ...(input.limit !== undefined ? { Limit: input.limit } : {}),
        } as any);
        logCloudBaseResult(server.logger, result);
        const tasks = Array.isArray(result?.Tasks) ? result.Tasks : [];

        return buildEnvelope(
          {
            action: input.action,
            domain: input.domain,
            cacheType,
            tasks,
            total: result?.TotalCount ?? tasks.length,
            raw: result,
          },
          t("gateway.query.cachePurgeTask", { count: tasks.length }),
        );
      }
      case "getSecurity": {
        if (input.ruleType && !input.domain) {
          throw new Error(t("gateway.security.queryRuleTypeRequiresDomain"));
        }
        if (!input.domain) {
          const domains = await listAllCustomHttpDomains();
          const overview = domains.map((item) => {
            const rules = getSecurityRulesFromExtension(item.Extension);
            const basic = rules.filter((rule) => rule.ruleType !== "PRECISE");
            const precise = rules.filter((rule) => rule.ruleType === "PRECISE");

            return {
              domain: item.Domain,
              status: item.Status,
              accessType: item.AccessType,
              updateTime: item.UpdateTime,
              basic: {
                total: basic.length,
                enabled: basic.filter((rule) => rule.enable !== false).length,
              },
              precise: {
                total: precise.length,
                enabled: precise.filter((rule) => rule.enable !== false).length,
              },
            };
          });

          return buildEnvelope(
            {
              action: input.action,
              domains: overview,
              total: overview.length,
            },
            t("gateway.security.queryOverview", { count: overview.length }),
          );
        }

        const record = await findHttpServiceDomainRecord(input.domain);
        if (!record) {
          throw new Error(
            t("gateway.security.error.domainNotFound", { domain: input.domain }),
          );
        }
        const allRules = getSecurityRulesFromExtension(record.Extension);
        const rules = input.ruleType
          ? allRules.filter((rule) => rule.ruleType === input.ruleType)
          : allRules;
        const basic = allRules.filter((rule) => rule.ruleType !== "PRECISE");
        const precise = allRules.filter((rule) => rule.ruleType === "PRECISE");
        const domain = record.Domain ?? input.domain;

        return buildEnvelope(
          {
            action: input.action,
            domain,
            ...(input.ruleType ? { ruleType: input.ruleType } : {}),
            rules,
            total: rules.length,
            basic: { total: basic.length },
            precise: { total: precise.length },
            raw:
              (record.Extension as { Security?: unknown } | undefined)?.Security ??
              null,
          },
          t("gateway.security.queryDomain", { domain, count: rules.length }),
        );
      }
      default:
        throw new Error(t("gateway.error.unsupportedAction", { action: input.action }));
    }
  };

  const handleManageGateway = async (
    input: ManageGatewayInput,
  ): Promise<GatewayToolEnvelope> => {
    switch (input.action) {
      case "createRoute": {
        const cloudbase = await getManager();
        const payload = await normalizeRoutePayload(input);
        if (input.domainExtension) {
          const domainExtension = resolveDomainExtension(
            input.domainExtension,
            await resolveExistingDomainExtension(payload.resolved.domain),
          );
          if (domainExtension) {
            payload.Domain.Extension = domainExtension;
          }
        }

        // 上游目标存在性校验（F1）：平台侧不校验 UpstreamResourceName，不存在的目标也会
        // 真实落库形成悬空路由并返回 success。能证明不存在就拒绝，校验不了就放行（fail-open）。
        const upstreamProbe = await probeUpstreamResource(cloudbase, {
          upstreamResourceType: payload.resolved.upstreamResourceType,
          upstreamResourceName: payload.resolved.upstreamResourceName,
        });
        if (upstreamProbe.status === "missing") {
          const nextAction = upstreamProbeNextAction(payload.resolved.upstreamResourceType);
          return {
            success: false,
            data: {
              action: "createRoute",
              upstreamResourceType: payload.resolved.upstreamResourceType,
              targetName: payload.resolved.upstreamResourceName,
              path: payload.resolved.path,
              candidates: upstreamProbe.candidates,
              ...(upstreamProbe.candidates.length
                ? {
                    candidateHint: t("gateway.create.upstreamCandidates", {
                      type: payload.resolved.upstreamResourceType,
                      candidates: upstreamProbe.candidates.join("、"),
                    }),
                  }
                : {}),
            },
            message: t("gateway.create.upstreamNotFound", {
              type: payload.resolved.upstreamResourceType,
              name: payload.resolved.upstreamResourceName,
            }),
            ...(nextAction ? { nextActions: [nextAction] } : {}),
          };
        }
        if (upstreamProbe.status === "unknown") {
          // 校验不了不阻塞创建，但要留痕，便于排查「为什么这次没拦住」。
          server.logger?.({
            type: "errorToolCall",
            toolName: "manageGateway",
            message: `createRoute upstream probe skipped (${payload.resolved.upstreamResourceType}/${payload.resolved.upstreamResourceName}): ${upstreamProbe.reason}`,
          });
        }

        // Probe → create: ownership / cert / quota / conflict checks before create.
        const verifyFailure = await verifyHttpServiceRouteOrFail({
          envId: payload.EnvId,
          domainParam: payload.Domain,
          action: "createRoute",
          allowDefaultDomainApiFallback: true,
        });
        if (verifyFailure) {
          return verifyFailure;
        }

        let result;
        try {
          result = await cloudbase.env.createHttpServiceRoute({
            EnvId: payload.EnvId,
            Domain: payload.Domain,
          } as any);
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          if (message.includes("An error has occurred")) {
            let hint = t("gateway.create.backendError");
            if (
              payload.resolved.upstreamResourceType === "WEB_SCF" ||
              payload.resolved.upstreamResourceType === "SCF"
            ) {
              hint += t("gateway.create.backendErrorScfHint");
            }
            throw new Error(`${hint}${t("gateway.create.backendErrorSuffix", { message })}`);
          }
          throw err;
        }
        logCloudBaseResult(server.logger, result);

        // 探测 HTTP 网关总开关：未开启时提示 HTTPSERVICE_NONACTIVATED 风险并引导开启。
        // 探测失败不阻断路由创建结果，仅追加弱提示。
        let privilegeHint = "";
        let privilegeNextActions: NonNullable<
          GatewayToolEnvelope["nextActions"]
        > = [];
        try {
          const privilege = await getGatewayPrivilege();
          if (privilege.EnableService !== true) {
            privilegeHint = t("gateway.create.privilegeOffHint");
            privilegeNextActions = [
              {
                tool: "manageGateway",
                action: "enableService",
                reason: t("gateway.create.privilegeOffReason"),
              },
            ];
          }
        } catch {
          privilegeHint = t("gateway.create.privilegeUnknownHint");
        }

        return buildEnvelope(
          {
            action: input.action,
            model: "httpServiceRoute",
            targetName: payload.resolved.upstreamResourceName,
            domain: payload.resolved.domain,
            path: payload.resolved.path,
            upstreamResourceType: payload.resolved.upstreamResourceType,
            upstreamResourceName: payload.resolved.upstreamResourceName,
            auth: payload.resolved.enableAuth ?? null,
            enableSafeDomain: payload.resolved.enableSafeDomain ?? null,
            enablePathTransmission:
              payload.resolved.enablePathTransmission ?? null,
            accessUrl: `https://${payload.resolved.domain}${payload.resolved.path}`,
            accessUrls: [`https://${payload.resolved.domain}${payload.resolved.path}`],
            accessUrlSource:
              input.domain && input.domain === payload.resolved.domain
                ? "gateway.custom"
                : "gateway.default",
            raw: result,
          },
          t("gateway.create.message", {
            upstreamResourceName: payload.resolved.upstreamResourceName,
            domain: payload.resolved.domain,
            path: payload.resolved.path,
            upstreamResourceType: payload.resolved.upstreamResourceType,
          }) +
            (payload.resolved.enablePathTransmission === true
              ? t("gateway.create.pathTransmissionOn")
              : payload.resolved.enablePathTransmission === false
                ? t("gateway.create.pathTransmissionOff")
                : t("gateway.create.pathTransmissionUnset")) +
            t("gateway.create.messageTail") +
            (privilegeHint ? ` ${privilegeHint}` : ""),
          [
            ...privilegeNextActions,
            ...(routeMutationNextActions(payload.resolved.upstreamResourceName) ??
              []),
          ],
        );
      }
      case "updateRoute": {
        const cloudbase = await getManager();
        const payload = await normalizeRoutePayload(input);
        // Preserve untouched route/domain fields from the live record: the
        // backend replaces the whole route entry, so a partial update would
        // otherwise wipe CORS / rewrite / QPS / headers / cache settings.
        const existing = await findExistingRouteRecord(
          payload.resolved.domain,
          payload.resolved.path,
        );
        carryOverRouteFields(
          payload.Domain.Routes[0] as unknown as Record<string, unknown>,
          existing.route,
        );
        if (!payload.Domain.Protocol && existing.domainRecord?.Protocol) {
          payload.Domain.Protocol = existing.domainRecord.Protocol as DomainProtocol;
        }
        const domainExtension = resolveDomainExtension(
          input.domainExtension,
          (
            existing.domainRecord as
              | { Extension?: Record<string, unknown> }
              | undefined
          )?.Extension,
        );
        if (domainExtension) {
          payload.Domain.Extension = domainExtension;
        }
        const result = await cloudbase.env.modifyHttpServiceRoute({
          EnvId: payload.EnvId,
          Domain: payload.Domain,
        } as any);
        logCloudBaseResult(server.logger, result);
        const routeEnabled = payload.resolved.enable !== false;
        const accessUrl = routeEnabled
          ? `https://${payload.resolved.domain}${payload.resolved.path}`
          : undefined;

        return buildEnvelope(
          {
            action: input.action,
            model: "httpServiceRoute",
            domain: payload.resolved.domain,
            path: payload.resolved.path,
            upstreamResourceType: payload.resolved.upstreamResourceType,
            upstreamResourceName: payload.resolved.upstreamResourceName,
            auth: payload.resolved.enableAuth ?? null,
            enableSafeDomain: payload.resolved.enableSafeDomain ?? null,
            enablePathTransmission:
              payload.resolved.enablePathTransmission ?? null,
            enable: payload.resolved.enable ?? null,
            ...(accessUrl
              ? {
                  accessUrl,
                  accessUrls: [accessUrl],
                  accessUrlReachable: true,
                }
              : {
                  accessUrls: [],
                  accessUrlReachable: false,
                  routeDisabled: true,
                  disabledAccessUrls: [
                    `https://${payload.resolved.domain}${payload.resolved.path}`,
                  ],
                }),
            accessUrlSource:
              input.domain && input.domain === payload.resolved.domain
                ? "gateway.custom"
                : "gateway.default",
            raw: result,
          },
          t("gateway.update.message", {
            domain: payload.resolved.domain,
            path: payload.resolved.path,
          }) +
            (payload.resolved.enable === false
              ? t("gateway.update.enableOff")
              : payload.resolved.enable === true
                ? t("gateway.update.enableOn")
                : "") +
            (payload.resolved.enablePathTransmission === true
              ? t("gateway.update.transmissionOn")
              : payload.resolved.enablePathTransmission === false
                ? t("gateway.update.transmissionOff")
                : "") +
            t("gateway.update.messageEnd"),
          routeMutationNextActions(payload.resolved.upstreamResourceName),
        );
      }
      case "enableRoute":
      case "disableRoute": {
        const enable = input.action === "enableRoute";
        const existing = await resolveExistingRouteForToggle({
          path: input.path,
          routePath: input.route?.path,
          domain: input.domain,
          targetName: input.targetName,
          routeServiceName: input.route?.serviceName,
        });

        const upstreamResourceType = resolveUpstreamResourceType({
          upstreamResourceType:
            input.upstreamResourceType ??
            (existing.UpstreamResourceType as UpstreamResourceType | undefined),
          routeUpstreamResourceType: input.route?.upstreamResourceType,
        });
        const upstreamResourceName =
          input.route?.serviceName ??
          input.targetName ??
          String(existing.UpstreamResourceName ?? "");
        if (!upstreamResourceName) {
          throw new Error(
            t("gateway.toggle.upstreamNameRequired", { action: input.action }),
          );
        }

        const normalizedPath = normalizeAccessPath(
          String(existing.Path ?? input.route?.path ?? input.path ?? "/"),
        );
        const domain = existing.Domain;
        const enableAuth =
          input.route?.auth !== undefined
            ? input.route.auth
            : input.auth !== undefined
              ? input.auth
              : (existing.EnableAuth as boolean | undefined);
        const enablePathTransmission =
          input.route?.enablePathTransmission !== undefined
            ? input.route.enablePathTransmission
            : input.enablePathTransmission !== undefined
              ? input.enablePathTransmission
              : (existing.EnablePathTransmission as boolean | undefined);

        const route: Record<string, unknown> = {
          Path: normalizedPath,
          UpstreamResourceType: upstreamResourceType,
          UpstreamResourceName: upstreamResourceName,
          Enable: enable,
        };
        if (enableAuth !== undefined) {
          route.EnableAuth = enableAuth;
        }
        if (enablePathTransmission !== undefined) {
          route.EnablePathTransmission = enablePathTransmission;
        }
        if (input.enableSafeDomain !== undefined) {
          route.EnableSafeDomain = input.enableSafeDomain;
        }
        // Toggling Enable must not drop CORS / rewrite / QPS / headers / cache.
        carryOverRouteFields(route, existing as unknown as Record<string, unknown>);

        const cloudbase = await getManager();
        const result = await cloudbase.env.modifyHttpServiceRoute({
          EnvId: await resolveEnvId(),
          Domain: {
            Domain: domain,
            Routes: [route],
          },
        } as any);
        logCloudBaseResult(server.logger, result);

        const verb = enable
          ? t("gateway.toggle.verbEnable")
          : t("gateway.toggle.verbDisable");
        const accessUrl = enable
          ? `https://${domain}${normalizedPath}`
          : undefined;
        return buildEnvelope(
          {
            action: input.action,
            model: "httpServiceRoute",
            domain,
            path: normalizedPath,
            upstreamResourceType,
            upstreamResourceName,
            enable,
            auth: enableAuth ?? null,
            enablePathTransmission: enablePathTransmission ?? null,
            ...(accessUrl
              ? {
                  accessUrl,
                  accessUrls: [accessUrl],
                  accessUrlReachable: true,
                }
              : {
                  accessUrls: [],
                  accessUrlReachable: false,
                  routeDisabled: true,
                  disabledAccessUrls: [`https://${domain}${normalizedPath}`],
                }),
            accessUrlSource: existing.IsDefault
              ? "gateway.default"
              : "gateway.custom",
            raw: result,
          },
          t("gateway.toggle.title", { verb, domain, path: normalizedPath, enable: String(enable) }) +
            (enable
              ? t("gateway.toggle.enabledTail")
              : t("gateway.toggle.disabledTail")) +
            t("gateway.toggle.messageEnd"),
          [
            {
              tool: "queryGateway",
              action: "getRoute",
              reason: t("gateway.toggle.verifyReason", { enable: String(enable) }),
            },
          ],
        );
      }
      case "deleteRoute": {
        const routePath = input.route?.path ?? input.path;
        if (!routePath) {
          throw new Error(t("gateway.deleteRoute.pathRequired"));
        }
        const cloudbase = await getManager();
        const domain = await resolveRouteDomain(input.domain);
        const normalizedPath = normalizeAccessPath(routePath);
        const result = await cloudbase.env.deleteHttpServiceRoute({
          EnvId: await resolveEnvId(),
          Domain: domain,
          Paths: [normalizedPath],
        } as any);
        logCloudBaseResult(server.logger, result);

        return buildEnvelope(
          {
            action: input.action,
            model: "httpServiceRoute",
            domain,
            path: normalizedPath,
            raw: result,
          },
          t("gateway.deleteRoute.message"),
        );
      }
      case "bindCustomDomain": {
        if (!input.domain) {
          throw new Error(t("gateway.bind.domainRequired"));
        }
        const accessType = input.accessType ?? "DIRECT";
        // AccessType=NONE inherits the certificate/protocol/CNAME of an already
        // connected wildcard domain; no local certificate lookup is involved.
        const inheritWildcard = accessType === "NONE";
        if (accessType === "CUSTOM" && !input.customCname) {
          throw new Error(
            t("gateway.bind.customCnameRequired"),
          );
        }
        if (accessType !== "CUSTOM" && input.customCname) {
          throw new Error(
            t("gateway.bind.customCnameNotAllowed"),
          );
        }

        const envId = await resolveEnvId();
        const cloudbase = await getManager();

        // Align CLI 3.8.1: verify before certificate resolution / bind.
        const verifyDomainParam: HTTPServiceDomainParam = {
          Domain: input.domain,
          CertId: inheritWildcard ? "" : input.certificateId || "",
          AccessType: accessType,
          Enable: input.enable !== undefined ? input.enable : true,
          // NONE inherits the parent wildcard's protocol; the backend rejects
          // VerifyHTTPServiceRoute / CreateHTTPServiceRoute when Protocol is set.
          ...(!inheritWildcard && input.protocol
            ? { Protocol: input.protocol }
            : {}),
          ...(input.customCname ? { CustomCname: input.customCname } : {}),
        };
        const verifyFailure = await verifyHttpServiceRouteOrFail({
          envId,
          domainParam: verifyDomainParam,
          action: "bindCustomDomain",
        });
        if (verifyFailure) {
          return verifyFailure;
        }

        let certificateId = "";
        if (!inheritWildcard) {
          const certResolved = await resolveCertificateIdForBind(
            input.domain,
            input.certificateId,
          );
          if (!certResolved.ok) {
            return certResolved.envelope;
          }
          certificateId = certResolved.certificateId;
        }

        const domainParam: HTTPServiceDomainParam = {
          Domain: input.domain,
          CertId: certificateId,
          AccessType: accessType,
          ...(!inheritWildcard && input.protocol
            ? { Protocol: input.protocol }
            : {}),
          ...(input.enable !== undefined
            ? { Enable: input.enable }
            : {}),
          ...(input.customCname
            ? { CustomCname: input.customCname }
            : {}),
        };
        // env.bindCustomDomain() injects a default Protocol, which the backend
        // rejects for AccessType=NONE. createHttpServiceRoute() passes params
        // through untouched, so the inherited protocol stays untouched too.
        const result = inheritWildcard
          ? await cloudbase.env.createHttpServiceRoute({
              EnvId: envId,
              Domain: domainParam,
            })
          : await cloudbase.env.bindCustomDomain({
              EnvId: envId,
              Domain: domainParam,
            } as any);
        logCloudBaseResult(server.logger, result);

        return buildEnvelope(
          {
            action: input.action,
            domain: input.domain,
            certificateId,
            accessType,
            ...(input.customCname
              ? { customCname: input.customCname }
              : {}),
            ...(input.enable !== undefined
              ? { enable: input.enable }
              : {}),
            raw: result,
          },
          t("gateway.bind.message", { accessType }),
          [
            {
              tool: "manageGateway",
              action: "createRoute",
              reason: t("gateway.bind.createRouteReason"),
            },
          ],
        );
      }
      case "deleteCustomDomain": {
        if (!input.domain) {
          throw new Error(t("gateway.deleteCustomDomain.domainRequired"));
        }
        const cloudbase = await getManager();
        try {
          const result = await cloudbase.env.deleteCustomDomain({
            EnvId: await resolveEnvId(),
            Domain: input.domain,
          });
          logCloudBaseResult(server.logger, result);

          return buildEnvelope(
            {
              action: input.action,
              domain: input.domain,
              raw: result,
            },
            t("gateway.deleteCustomDomain.message"),
          );
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          // SDK 在域名下仍有路由绑定时抛错，需先删路由再删域名
          if (/route binding/i.test(message)) {
            return {
              success: false,
              data: { action: input.action, domain: input.domain },
              message: t("gateway.deleteCustomDomain.routeBinding", {
                domain: input.domain,
                message,
              }),
              nextActions: [
                {
                  tool: "queryGateway",
                  action: "listRoutes",
                  reason: t("gateway.deleteCustomDomain.listRoutesReason"),
                },
                {
                  tool: "manageGateway",
                  action: "deleteRoute",
                  reason: t("gateway.deleteCustomDomain.deleteRoutesReason"),
                },
              ],
            };
          }
          throw error;
        }
      }
      case "enableService": {
        if (typeof input.enable !== "boolean") {
          throw new Error(t("gateway.enableService.enableRequired"));
        }
        const cloudbase = await getManager();
        const result = await cloudbase.access.switchAuth(input.enable);
        logCloudBaseResult(server.logger, result);

        return buildEnvelope(
          {
            action: input.action,
            enable: input.enable,
            raw: result,
          },
          input.enable
            ? t("gateway.enableService.onMessage")
            : t("gateway.enableService.offMessage"),
          [
            {
              tool: "queryGateway",
              action: "getPrivilege",
              reason: t("gateway.enableService.verifyReason"),
            },
          ],
        );
      }
      case "authSwitch": {
        if (typeof input.enable !== "boolean") {
          throw new Error(t("gateway.authSwitch.enableRequired"));
        }
        const cloudbase = await getManager();
        const result = await cloudbase
          .commonService("tcb", "2018-06-08")
          .call({
            Action: "ModifyCloudBaseGWPrivilege",
            Param: {
              ServiceId: await resolveEnvId(),
              // authswitch only toggles request authentication. EnableService
              // is the HTTP gateway itself; sending it here would shut the
              // whole service down when the caller disables auth.
              Options: [
                {
                  Key: "authswitch",
                  Value: input.enable ? "true" : "false",
                },
              ],
            },
          });
        logCloudBaseResult(server.logger, result);

        return buildEnvelope(
          {
            action: input.action,
            enable: input.enable,
            raw: result,
          },
          input.enable
            ? t("gateway.authSwitch.onMessage")
            : t("gateway.authSwitch.offMessage"),
          [
            {
              tool: "queryGateway",
              action: "getPrivilege",
              reason: t("gateway.authSwitch.verifyReason"),
            },
          ],
        );
      }
      case "purgeCache": {
        if (!input.domain) {
          throw new Error(t("gateway.purgeCache.domainRequired"));
        }
        const targets = (input.targets ?? [])
          .map((item) => (typeof item === "string" ? item.trim() : ""))
          .filter(Boolean);
        if (!targets.length) {
          throw new Error(t("gateway.purgeCache.targetsRequired"));
        }
        const purgeType = input.purgeType ?? "PURGE_URL";
        const cacheType = await resolveDomainCacheType(
          input.domain,
          input.cacheType,
        );
        const cloudbase = await getManager();
        const result = await cloudbase.env.purgeHttpServiceCache({
          EnvId: await resolveEnvId(),
          Domain: input.domain,
          CacheType: cacheType,
          PurgeType: purgeType,
          Targets: targets,
        } as any);
        logCloudBaseResult(server.logger, result);

        return buildEnvelope(
          {
            action: input.action,
            domain: input.domain,
            cacheType,
            purgeType,
            targets,
            taskId: (result as { TaskId?: string } | undefined)?.TaskId ?? null,
            raw: result,
          },
          t("gateway.purgeCache.message", { count: targets.length }),
          [
            {
              tool: "queryGateway",
              action: "cachePurgeTask",
              reason: t("gateway.purgeCache.verifyReason"),
            },
          ],
        );
      }
      case "setSecurity": {
        if (!input.domain) {
          throw new Error(t("gateway.security.error.domainRequired"));
        }
        if (input.rules === undefined) {
          throw new Error(t("gateway.security.error.rulesRequired"));
        }
        if (isDefaultHttpServiceDomain(input.domain)) {
          throw new Error(
            t("gateway.security.error.defaultDomain", { domain: input.domain }),
          );
        }

        const record = await findHttpServiceDomainRecord(input.domain);
        if (!record) {
          throw new Error(
            t("gateway.security.error.domainNotFound", { domain: input.domain }),
          );
        }
        if (record.IsDefault === true) {
          throw new Error(
            t("gateway.security.error.defaultDomain", { domain: input.domain }),
          );
        }

        const extension = resolveDomainExtension(
          { security: { ruleType: input.ruleType, rules: input.rules } },
          record.Extension as unknown as Record<string, unknown> | undefined,
        );
        const writtenRules =
          (
            extension?.Security as
              | { Rules?: Array<{ RuleType?: string }> }
              | undefined
          )?.Rules ?? [];
        const basicCount = writtenRules.filter(
          (rule) => rule.RuleType !== "PRECISE",
        ).length;
        const preciseCount = writtenRules.filter(
          (rule) => rule.RuleType === "PRECISE",
        ).length;

        const domainParam: HTTPServiceDomainParam = {
          Domain: record.Domain ?? input.domain,
          ...(record.AccessType ? { AccessType: record.AccessType } : {}),
          ...(record.CertId ? { CertId: record.CertId } : {}),
          ...(record.Enable !== undefined ? { Enable: record.Enable } : {}),
          ...(record.Protocol ? { Protocol: record.Protocol } : {}),
          Extension: (extension ?? {}) as HTTPServiceDomainParam["Extension"],
        };
        const cloudbase = await getManager();
        const result = await cloudbase.env.modifyHttpServiceRoute({
          EnvId: await resolveEnvId(),
          Domain: domainParam,
        } as any);
        logCloudBaseResult(server.logger, result);

        return buildEnvelope(
          {
            action: input.action,
            domain: domainParam.Domain,
            mode: input.ruleType ? "scoped" : "full",
            ...(input.ruleType ? { ruleType: input.ruleType } : {}),
            basic: { total: basicCount },
            precise: { total: preciseCount },
            raw: result,
          },
          t("gateway.security.setMessage", {
            domain: domainParam.Domain,
            basic: basicCount,
            precise: preciseCount,
          }),
          [
            {
              tool: "queryGateway",
              action: "getSecurity",
              reason: t("gateway.security.verifyReason"),
            },
          ],
        );
      }
      default:
        throw new Error(t("gateway.error.unsupportedAction", { action: input.action }));
    }
  };

  server.registerTool?.(
    "queryGateway",
    {
      title: "gateway.query.title",
      description: "gateway.query.description",
      inputSchema: {
        action: z
          .enum(QUERY_GATEWAY_ACTIONS)
          .describe("gateway.schema.query.action"),
        targetName: z
          .string()
          .optional()
          .describe("gateway.schema.query.targetName"),
        routeId: z.string().optional().describe("gateway.schema.query.routeId"),
        path: z.string().optional().describe("gateway.schema.query.path"),
        domain: z.string().optional().describe("gateway.schema.query.domain"),
        cacheType: z
          .enum(CACHE_TYPES)
          .optional()
          .describe("gateway.schema.query.cacheType"),
        taskId: z.string().optional().describe("gateway.schema.query.taskId"),
        purgeType: z
          .enum(PURGE_TYPES)
          .optional()
          .describe("gateway.schema.query.purgeType"),
        ruleType: z
          .enum(SECURITY_RULE_TYPES)
          .optional()
          .describe("gateway.schema.query.ruleType"),
        startTime: z.string().optional().describe("gateway.schema.query.startTime"),
        endTime: z.string().optional().describe("gateway.schema.query.endTime"),
        offset: z.number().int().min(0).optional().describe("gateway.schema.query.offset"),
        limit: z.number().int().min(1).optional().describe("gateway.schema.query.limit"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
        category: "gateway",
      },
    },
    async (input: QueryGatewayInput) =>
      withEnvelope(() => handleQueryGateway(input)),
  );

  server.registerTool?.(
    "manageGateway",
    {
      title: "gateway.manage.title",
      description: "gateway.manage.description",
      inputSchema: {
        action: z
          .enum(MANAGE_GATEWAY_ACTIONS)
          .describe("gateway.schema.manage.action"),
        targetName: z
          .string()
          .optional()
          .describe("gateway.schema.manage.targetName"),
        path: z.string().optional().describe("gateway.schema.manage.path"),
        upstreamResourceType: z
          .enum(UPSTREAM_RESOURCE_TYPES)
          .optional()
          .describe("gateway.schema.manage.upstreamResourceType"),
        auth: z.boolean().optional().describe("gateway.schema.manage.auth"),
        enablePathTransmission: z
          .boolean()
          .optional()
          .describe("gateway.schema.manage.enablePathTransmission"),
        enableSafeDomain: z
          .boolean()
          .optional()
          .describe("gateway.schema.manage.enableSafeDomain"),
        pathRewrite: pathRewriteSchema
          .optional()
          .describe("gateway.schema.manage.pathRewrite"),
        qpsPolicy: qpsPolicySchema
          .optional()
          .describe("gateway.schema.manage.qpsPolicy"),
        extension: extensionSchema
          .optional()
          .describe("gateway.schema.manage.extension"),
        domainExtension: extensionSchema
          .optional()
          .describe("gateway.schema.manage.domainExtension"),
        protocol: z
          .enum(DOMAIN_PROTOCOLS)
          .optional()
          .describe("gateway.schema.manage.protocol"),
        route: z
          .object({
            path: z.string().optional(),
            serviceName: z
              .string()
              .optional()
              .describe("gateway.schema.manage.route.serviceName"),
            upstreamResourceType: z
              .enum(UPSTREAM_RESOURCE_TYPES)
              .optional()
              .describe("gateway.schema.manage.route.upstreamResourceType"),
            auth: z.boolean().optional(),
            enablePathTransmission: z
              .boolean()
              .optional()
              .describe("gateway.schema.manage.route.enablePathTransmission"),
            enableSafeDomain: z
              .boolean()
              .optional()
              .describe("gateway.schema.manage.route.enableSafeDomain"),
            pathRewrite: pathRewriteSchema
              .optional()
              .describe("gateway.schema.manage.route.pathRewrite"),
            qpsPolicy: qpsPolicySchema
              .optional()
              .describe("gateway.schema.manage.route.qpsPolicy"),
            extension: extensionSchema
              .optional()
              .describe("gateway.schema.manage.route.extension"),
            enable: z
              .boolean()
              .optional()
              .describe("gateway.schema.manage.route.enable"),
          })
          .optional()
          .describe("gateway.schema.manage.route"),
        domain: z.string().optional().describe("gateway.schema.manage.domain"),
        certificateId: z
          .string()
          .optional()
          .describe("gateway.schema.manage.certificateId"),
        accessType: z
          .enum(["DIRECT", "CDN", "CUSTOM", "EO", "NONE"])
          .optional()
          .describe("gateway.schema.manage.accessType"),
        customCname: z
          .string()
          .optional()
          .describe("gateway.schema.manage.customCname"),
        enable: z.boolean().optional().describe("gateway.schema.manage.enable"),
        cacheType: z
          .enum(CACHE_TYPES)
          .optional()
          .describe("gateway.schema.manage.cacheType"),
        purgeType: z
          .enum(PURGE_TYPES)
          .optional()
          .describe("gateway.schema.manage.purgeType"),
        targets: z
          .array(z.string()).max(200)
          .optional()
          .describe("gateway.schema.manage.targets"),
        ruleType: z
          .enum(SECURITY_RULE_TYPES)
          .optional()
          .describe("gateway.schema.manage.ruleType"),
        rules: z
          .array(securityRuleSchema)
          .optional()
          .describe("gateway.schema.manage.rules"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
        category: "gateway",
      },
    },
    async (input: ManageGatewayInput) =>
      withEnvelope(() => handleManageGateway(input)),
  );
}
