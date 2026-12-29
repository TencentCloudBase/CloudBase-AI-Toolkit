import { z } from "zod";
import {
  extractRequestId,
  getCloudBaseManager,
  getEnvId,
  logCloudBaseResult,
} from "../cloudbase-manager.js";
import type { ExtendedMcpServer } from "../server-contract.js";
import { isCloudMode } from "../utils/cloud-mode.js";
import { resolveGatewayAccessUrls } from "../utils/gateway-access-urls.js";
import { jsonContent } from "../utils/json-content.js";
import {
  FUNCTION_LOG_SERVICE_NOT_ENABLED_ERROR_CODE,
  isLogServiceNotEnabledMessage,
} from "../utils/log-service.js";
import { debug, warn } from "../utils/logger.js";
import { resolveSiteAndRegion } from "../utils/site-map.js";
import { invokeFunctionV2 } from "./function-v2-invoke.js";
import {
  applyResolvedNetworkToFunc,
  buildNetworkConfigSummary,
  buildNetworkInvalidEnvelope,
  collectNetworkWarnings,
  extractFunctionNetworkState,
  resolveFunctionNetwork,
  resolveHavipQuotaError,
  type FunctionPublicNetConfigInput,
  type FunctionVpcInput,
} from "./function-network.js";
import { isToolPayloadError, throwToolPayloadError } from "../utils/tool-result.js";
import {
  diffTriggerCreation,
  diffTriggerLists,
  planTriggerCreation,
} from "../utils/trigger-diff.js";
import {
  DEPLOY_TASK_NOT_FOUND_ERROR_CODE,
  describeFunctionDeployTask,
  executeFunctionDeployWithProgress,
  getFunctionDeployTask,
  resolveRegistryCredential,
  serializeFunctionDeployTask,
  startFunctionDeployTask,
  type FunctionDeployManager,
} from "./function-deploy.js";
import {
  FUNCTION_DEPLOY_CONFIG_SCHEMA,
  FUNCTION_IMAGE_BUILD_SCHEMA,
  FUNCTION_IMAGE_CONFIG_COMMON_FIELDS,
  FUNCTION_IMAGE_LOCAL_FALLBACKS,
  resolveEffectiveImageType,
} from "./function-deploy-schema.js";
import {
  buildFunctionUploadFileName,
  isTempCosObjectName,
  resolveScfTempCosRegionPrefix,
  SCF_TEMP_COS_APP_ID,
} from "./function-cos-upload.js";
import {
  buildFunctionUpdatingPayload,
  functionUpdatingRuntime,
  getErrorMessage,
  isFunctionBusyStatus,
  isFunctionUpdatingError,
  waitUntilFunctionActive,
} from "./function-updating.js";
import {
  ALL_SUPPORTED_RUNTIMES,
  FUNCTION_V2_ALL_SUPPORTED_RUNTIMES,
  FUNCTION_V2_DEFAULT_MEMORY_SIZE,
  FUNCTION_V2_DEFAULT_RUNTIME,
  FUNCTION_V2_INSTANCE_SPECS,
  FUNCTION_V2_SUPPORTED_MEMORY_SIZES,
  FUNCTION_V2_SUPPORTED_NODEJS_RUNTIMES,
  FUNCTION_V2_SUPPORTED_RUNTIMES,
  DEFAULT_NODEJS_RUNTIME,
  DEFAULT_RUNTIME,
  RECOMMENDED_RUNTIMES,
  SUPPORTED_NODEJS_RUNTIMES,
  SUPPORTED_RUNTIMES,
  detectFunctionBackend,
  extractFunctionBackend,
  formatFunctionV2InstanceSpecList,
  formatRuntimeList,
  getFunctionV2InstanceSpec,
  getDefaultRuntimeForBackend,
  getFunctionRuntimeInfo,
  getSupportedRuntimesForBackend,
  resolveFunctionMemorySize,
  type FunctionV2InstanceSpec,
  type FunctionBackend,
  type FunctionBackendManagerLike,
  type FunctionRuntimeInfo,
} from "./function-runtimes.js";
import { getCredentialScope } from "./env.js";
import { t } from "../i18n/index.js";

import { IEnvVariable } from "@cloudbase/manager-node/types/function/types.js";
import { existsSync } from "fs";
import path from "path";

export const FUNCTION_UPLOAD_TARGET_NOT_FOUND_ERROR_CODE =
  "FUNCTION_UPLOAD_TARGET_NOT_FOUND";

/** 服务端签发的上传地址有效期参考值；过期重新取地址即可。 */
export const FUNCTION_UPLOAD_URL_TTL_SECONDS = 300;

/** SCF 日志配对失败的错误码，两个病因共用这一句。 */
export const CLS_MISMATCH_ERROR_CODE = "InvalidParameter.Cls";

/** SCF 的 AvailableStatus 决定函数是否可调用；Status 只表示部署状态。 */
export type FunctionAvailability =
  | { state: "ok"; availableStatus: string | null }
  | {
      state: "unavailable";
      availableStatus: string;
      status: string | null;
      reasonKey: "functions.availability.insufficientBalance" | "functions.availability.other";
    };

export function analyzeFunctionAvailability(
  detail: unknown,
): FunctionAvailability {
  if (!detail || typeof detail !== "object") {
    return { state: "ok", availableStatus: null };
  }
  const record = detail as Record<string, unknown>;
  const availableStatus =
    typeof record.AvailableStatus === "string" && record.AvailableStatus
      ? record.AvailableStatus
      : null;
  const status =
    typeof record.Status === "string" && record.Status ? record.Status : null;

  if (!availableStatus) {
    return { state: "ok", availableStatus: null };
  }
  if (availableStatus.toLowerCase() === "available") {
    return { state: "ok", availableStatus };
  }
  return {
    state: "unavailable",
    availableStatus,
    status,
    reasonKey:
      availableStatus.toLowerCase() === "insufficientbalance"
        ? "functions.availability.insufficientBalance"
        : "functions.availability.other",
  };
}

/**
 * SDK 的错误文案里常带 `reqId=<uuid>`，但错误对象本身没有这个字段。
 * 取不到结构化 RequestId 时用它兜底，调用方仍能把请求号交给后台。
 */
export function extractRequestIdFromMessage(
  message: string,
): string | undefined {
  const match = message.match(
    /\breq(?:uest)?[_-]?id\s*[=:]\s*([0-9a-fA-F-]{36})/i,
  );
  return match?.[1];
}

/**
 * 阶段 B 校验：回执必须来自服务端签发的上传地址。
 *
 * 校验是无状态的：托管形态每请求新建 transport、可由多副本承载，进程内
 * 登记表会让正常部署随机失败。对象是否属于当前环境由平台在阶段 B 校验。
 * 错误信息不回显被拒的值，避免把 URL 形态的输入带进日志。
 */
function assertFunctionUploadReceipt(input: {
  code: { tempCosObjectName?: string };
  action: string;
}): void {
  const objectName = input.code.tempCosObjectName ?? "";
  if (isTempCosObjectName(objectName)) {
    return;
  }

  throwToolPayloadError({
    success: false,
    errorCode: FUNCTION_UPLOAD_TARGET_NOT_FOUND_ERROR_CODE,
    data: {
      action: input.action,
      reason: "invalid tempCosObjectName",
    },
    message: t("functions.uploadTargetNotFound"),
  });
}

export {
  ALL_SUPPORTED_RUNTIMES,
  FUNCTION_V2_ALL_SUPPORTED_RUNTIMES,
  FUNCTION_V2_DEFAULT_MEMORY_SIZE,
  FUNCTION_V2_DEFAULT_RUNTIME,
  FUNCTION_V2_INSTANCE_SPECS,
  FUNCTION_V2_SUPPORTED_MEMORY_SIZES,
  FUNCTION_V2_SUPPORTED_NODEJS_RUNTIMES,
  FUNCTION_V2_SUPPORTED_RUNTIMES,
  DEFAULT_NODEJS_RUNTIME,
  DEFAULT_RUNTIME,
  RECOMMENDED_RUNTIMES,
  SUPPORTED_NODEJS_RUNTIMES,
  SUPPORTED_RUNTIMES,
  detectFunctionBackend,
  extractFunctionBackend,
  formatFunctionV2InstanceSpecList,
  formatRuntimeList,
  getFunctionV2InstanceSpec,
  getDefaultRuntimeForBackend,
  getFunctionRuntimeInfo,
  getSupportedRuntimesForBackend,
  resolveFunctionMemorySize,
  type FunctionV2InstanceSpec,
  type FunctionBackend,
  type FunctionBackendManagerLike,
  type FunctionRuntimeInfo,
};

export const SUPPORTED_TRIGGER_TYPES = [
  "timer",
] as const;

export type TriggerType = (typeof SUPPORTED_TRIGGER_TYPES)[number];

export const TRIGGER_CONFIG_EXAMPLES = {
  timer: {
    description:
      "Timer trigger configuration using cron expression format: second minute hour day month week year",
    examples: [
      "0 0 2 1 * * *",
      "0 30 9 * * * *",
      "0 0 12 * * * *",
      "0 0 0 1 1 * *",
    ],
  },
};

export const QUERY_FUNCTION_ACTIONS = [
  "listFunctions",
  "getFunctionDetail",
  "listFunctionLogs",
  "getFunctionLogDetail",
  "listFunctionLayers",
  "listLayers",
  "listLayerVersions",
  "getLayerVersionDetail",
  "listFunctionTriggers",
  "getFunctionDownloadUrl",
  "getFunctionDeployStatus",
  "listVersionByFunction",
  "getFunctionAlias",
  "getFunctionUploadUrl",
  "getFunctionRuntimes",
] as const;

export const MANAGE_FUNCTION_ACTIONS = [
  "createFunction",
  "updateFunctionCode",
  "updateFunctionConfig",
  "invokeFunction",
  "deleteFunction",
  "createFunctionTrigger",
  "deleteFunctionTrigger",
  "createLayerVersion",
  "deleteLayerVersion",
  "attachLayer",
  "detachLayer",
  "updateFunctionLayers",
  "publishVersion",
  "updateFunctionAliasConfig",
  "incrementalDeployFunction",  // 增量部署，需通过 pluginOptions.functions 注入实现
] as const;

/** Default SCF traffic alias used by CloudBase CLI `fn get-route` / `fn config-route`. */
export const DEFAULT_FUNCTION_ALIAS = "$DEFAULT";

/**
 * 云函数日志的 CLS 检索底座。
 *
 * 底层 `GetFunctionLogs` / `GetFunctionLogDetail` 已下线（`@cloudbase/manager-node` 5.8.8 起
 * `getFunctionLogsV2` / `getFunctionLogDetail` 直接抛错），云函数日志只能从 CLS 取。CLS 里每条
 * 云函数日志是按请求聚合的 JSON，`function_name` / `request_id` / `qualifier` / `src` 都是扁平
 * 字段，可以直接做检索条件，不需要再扫全量日志。
 */
const FUNCTION_LOG_CLS_SOURCE = "(src:app OR src:system)";
/** SearchClsLog 单次返回上限。 */
const FUNCTION_LOG_MAX_LIMIT = 100;
const FUNCTION_LOG_DEFAULT_LIMIT = 20;
const FUNCTION_LOG_WINDOW_MS = 24 * 60 * 60 * 1000;
/**
 * CLS 的时间入参固定按北京时间理解（与返回的 `Timestamp` 一致），
 * 托管形态的服务进程可能是 UTC，所以这里显式加偏移，不依赖进程时区。
 */
const CLS_TIME_OFFSET_MS = 8 * 60 * 60 * 1000;

/** CLS 检索语法里 `key:"value"` 的值需要转义反斜杠与双引号。 */
function escapeClsValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/** CLS 入参/展示用的时间格式：YYYY-MM-DD HH:mm:ss（北京时间）。 */
export function formatClsTime(time: number): string {
  return new Date(time + CLS_TIME_OFFSET_MS).toISOString().slice(0, 19).replace("T", " ");
}

/**
 * Parse a CLS timestamp into epoch ms.
 *
 * Naive `YYYY-MM-DD HH:mm:ss` values are Beijing time (UTC+8) with no offset
 * suffix, matching `formatClsTime`. `new Date(str)` would interpret that wall
 * clock in the host timezone and open a 32h window on UTC hosts, which CLS
 * rejects (max span is 24h). Strings that already carry a zone are absolute.
 */
function parseClsTimestamp(value: string): number {
  const trimmed = value.trim();
  const naive = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?$/.exec(trimmed);
  if (naive) {
    return Date.UTC(
      Number(naive[1]),
      Number(naive[2]) - 1,
      Number(naive[3]),
      Number(naive[4]),
      Number(naive[5]),
      Number(naive[6]),
    ) - CLS_TIME_OFFSET_MS;
  }
  return new Date(trimmed).getTime();
}

export function buildFunctionLogClsQuery(input: {
  functionName?: string;
  requestId?: string;
  qualifier?: string;
}): string {
  const clauses = [FUNCTION_LOG_CLS_SOURCE];
  if (input.functionName) {
    clauses.push(`function_name:"${escapeClsValue(input.functionName)}"`);
  }
  if (input.qualifier) {
    clauses.push(`qualifier:"${escapeClsValue(input.qualifier)}"`);
  }
  if (input.requestId) {
    clauses.push(`request_id:"${escapeClsValue(input.requestId)}"`);
  }
  return clauses.join(" AND ");
}

/** 只传一端时把窗口收敛到 24 小时以内，CLS 与旧接口都限制单次跨度。 */
export function resolveFunctionLogWindow(
  startTime?: string,
  endTime?: string,
  now: number = Date.now(),
): { StartTime: string; EndTime: string } {
  if (startTime && endTime) {
    return { StartTime: startTime, EndTime: endTime };
  }
  if (startTime) {
    const start = parseClsTimestamp(startTime);
    // A single startTime still needs at least a one-minute window: CLS rejects
    // a range whose end is not strictly after its start.
    const end = Number.isFinite(start)
      ? Math.max(start + 60_000, Math.min(now, start + FUNCTION_LOG_WINDOW_MS))
      : now;
    return { StartTime: startTime, EndTime: formatClsTime(end) };
  }
  if (endTime) {
    const end = parseClsTimestamp(endTime);
    const start = Number.isFinite(end) ? end - FUNCTION_LOG_WINDOW_MS : now - FUNCTION_LOG_WINDOW_MS;
    return { StartTime: formatClsTime(start), EndTime: endTime };
  }
  return { StartTime: formatClsTime(now - FUNCTION_LOG_WINDOW_MS), EndTime: formatClsTime(now) };
}

export type FunctionLogEntry = {
  requestId: string;
  functionName: string;
  qualifier: string;
  source: string;
  log: string;
  statusCode: string;
  retCode: string;
  durationMs: number | null;
  memoryMb: number | null;
  memUsageBytes: number | null;
  requestSource: string;
  timestamp: string;
  raw?: Record<string, unknown>;
};

type ClsLogItem = { Content?: string; Timestamp?: string };

/**
 * 把 CLS 的日志条目还原成调用方关心的字段。
 *
 * 解析失败时（例如用户自己打的纯文本日志）保留原文放进 `log`，不让一条脏数据毁掉整页结果。
 */
export function parseFunctionLogItem(item: ClsLogItem): FunctionLogEntry {
  const content = typeof item.Content === "string" ? item.Content : "";
  let parsed: Record<string, unknown> | null = null;
  try {
    const value: unknown = JSON.parse(content);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      parsed = value as Record<string, unknown>;
    }
  } catch {
    parsed = null;
  }

  const timestamp = item.Timestamp ?? "";
  if (!parsed) {
    return {
      requestId: "",
      functionName: "",
      qualifier: "",
      source: "",
      log: content,
      statusCode: "",
      retCode: "",
      durationMs: null,
      memoryMb: null,
      memUsageBytes: null,
      requestSource: "",
      timestamp,
    };
  }

  const str = (value: unknown): string =>
    value === undefined || value === null ? "" : String(value);
  const num = (value: unknown): number | null => {
    const parsedNumber = Number(value);
    return Number.isFinite(parsedNumber) ? parsedNumber : null;
  };

  return {
    requestId: str(parsed.request_id),
    functionName: str(parsed.function_name),
    qualifier: str(parsed.qualifier || parsed.alias),
    source: str(parsed.src),
    log: str(parsed.log || parsed.tcb_log),
    statusCode: str(parsed.status_code),
    retCode: str(parsed.ret_code),
    durationMs: num(parsed.duration),
    memoryMb: num(parsed.memory),
    memUsageBytes: num(parsed.mem_usage),
    requestSource: str(parsed.request_source),
    timestamp,
  };
}

export const FUNCTION_LOG_QUERY_ERROR_CODE = "FUNCTION_LOG_QUERY_FAILED";
/**
 * 「日志服务未开通」的判定与错误码已收口到 utils/log-service.ts，供 queryLogs 共用
 * （2026-11-02）。这里保持导出，外部引用不用改。
 */
export {
  FUNCTION_LOG_SERVICE_NOT_ENABLED_ERROR_CODE,
  isLogServiceNotEnabledMessage,
} from "../utils/log-service.js";

type QueryFunctionsAction = (typeof QUERY_FUNCTION_ACTIONS)[number];
type ManageFunctionsAction = (typeof MANAGE_FUNCTION_ACTIONS)[number];

type FunctionLayerInput = {
  LayerName: string;
  LayerVersion: number;
};

type FunctionImageConfigInput = z.infer<typeof IMAGE_CONFIG_SCHEMA>;

type FunctionToolEnvelope = {
  success: boolean;
  data: Record<string, unknown>;
  message: string;
  errorCode?: string;
  retryAfterSeconds?: number;
  nextActions?: Array<{
    tool: string;
    action: string;
    reason: string;
    suggested_args?: Record<string, unknown>;
  }>;
  /** Soft advisory messages; never blocks the operation. */
  warnings?: string[];
};

/** Layer soft-warn copy — account-scoped SCF LayerName guidance (no hard fail). */
export const LAYER_SOFT_WARN = {
  createNameFormat: (envId: string) =>
    t("functions.layerWarn.createNameFormat", { envId }),
  get deleteVersion(): string {
    return t("functions.layerWarn.deleteVersion");
  },
  get bindShared(): string {
    return t("functions.layerWarn.bindShared");
  },
  get accountLevelView(): string {
    return t("functions.layerWarn.accountLevelView");
  },
};

export function layerNameIncludesEnvId(
  layerName: string,
  envId: string | undefined,
): boolean {
  if (!envId) return true;
  return layerName.includes(envId);
}

export function buildCreateLayerNameWarning(
  layerName: string,
  envId: string | undefined,
): string | undefined {
  if (!envId || layerNameIncludesEnvId(layerName, envId)) {
    return undefined;
  }
  return LAYER_SOFT_WARN.createNameFormat(envId);
}

type FunctionVersionWeight = {
  Version: string;
  Weight: number;
};

type FunctionVersionMatch = {
  Version: string;
  Key: string;
  Method: string;
  Expression: string;
};

type FunctionRoutingConfig = {
  AdditionalVersionWeights?: FunctionVersionWeight[];
  /** SDK / SCF field name keeps the historical typo `AddtionVersionMatchs`. */
  AddtionVersionMatchs?: FunctionVersionMatch[];
};

type QueryFunctionsInput = {
  action: QueryFunctionsAction;
  functionName?: string;
  limit?: number;
  offset?: number;
  codeSecret?: string;
  revealEnvValues?: boolean;
  startTime?: string;
  endTime?: string;
  requestId?: string;
  qualifier?: string;
  context?: string;
  runtime?: string;
  searchKey?: string;
  layerName?: string;
  layerVersion?: number;
  taskId?: string;
  order?: "ASC" | "DESC";
  orderBy?: "AddTime" | "ModTime";
  aliasName?: string;
};

type ManageFunctionsInput = {
  action: ManageFunctionsAction;
  func?: Record<string, unknown>;
  functionRootPath?: string;
  force?: boolean;
  functionName?: string;
  zipFile?: string;
  handler?: string;
  timeout?: number;
  memorySize?: number;
  envVariables?: Record<string, string>;
  vpc?: FunctionVpcInput;
  publicNetConfig?: FunctionPublicNetConfigInput;
  noVpc?: boolean;
  params?: Record<string, unknown>;
  triggers?: Array<{
    name: string;
    type: TriggerType;
    config: string;
  }>;
  triggerName?: string;
  replaceAll?: boolean;
  layerName?: string;
  layerVersion?: number;
  contentPath?: string;
  base64Content?: string;
  runtimes?: string[];
  description?: string;
  licenseInfo?: string;
  layers?: Array<{
    layerName?: string;
    layerVersion?: number;
    LayerName?: string;
    LayerVersion?: number;
  }>;
  codeSecret?: string;
  confirm?: boolean;
  incrementalFile?: string;
  imageConfig?: FunctionImageConfigInput;
  dryRun?: boolean;
  wait?: boolean;
  autoGrant?: boolean;
  aliasName?: string;
  functionVersion?: string;
  routingConfig?: FunctionRoutingConfig;
  /**
   * ZIP 两段式部署阶段 B：代码包已通过 queryFunctions getFunctionUploadUrl
   * 上传。传入后 createFunction/updateFunctionCode 不再读取本地目录
   *（functionRootPath / zipFile 均不需要）。
   */
  code?: {
    tempCosObjectName: string;
    cosBucketRegion?: string;
  };
};

/** 环境变量脱敏后的占位值（不保留任何明文片段）。 */
export const MASKED_ENV_VALUE = "***";

/**
 * 对 getFunctionDetail 返回的 Environment.Variables 做脱敏：
 * 保留 Key 与原始值长度（ValueLength），Value 置为占位符。
 * 用于默认工具返回与日志落盘，避免明文进入模型上下文 / 持久化日志。
 */
export function maskFunctionDetailEnvValues<
  T extends { Environment?: { Variables?: IEnvVariable[] } | null },
>(detail: T): T {
  const variables = detail?.Environment?.Variables;
  if (!Array.isArray(variables) || variables.length === 0) {
    return detail;
  }
  return {
    ...detail,
    Environment: {
      ...detail.Environment,
      Variables: variables.map((item) => ({
        ...item,
        Value: MASKED_ENV_VALUE,
        ...(typeof item.Value === "string"
          ? { ValueLength: item.Value.length }
          : {}),
      })),
    },
  } as T;
}

const VPC_SCHEMA = z.object({  vpcId: z
    .string()
    .describe("functions.schema.vpcId"),
  subnetId: z
    .string()
    .describe("functions.schema.subnetId"),
  securityGroupId: z
    .string()
    .optional()
    .describe("functions.schema.vpcSecurityGroupId"),
});

const UPDATE_VPC_SCHEMA = z.object({
  vpcId: z.string().optional().describe("functions.schema.vpcId"),
  subnetId: z.string().optional().describe("functions.schema.subnetId"),
  securityGroupId: z
    .string()
    .optional()
    .describe("functions.schema.vpcSecurityGroupId"),
});

const PUBLIC_NET_CONFIG_SCHEMA = z
  .object({
    publicNetStatus: z
      .enum(["ENABLE", "DISABLE"])
      .optional()
      .describe("functions.schema.publicNetStatus"),
    eipConfig: z
      .object({
        eipStatus: z
          .enum(["ENABLE", "DISABLE"])
          .optional()
          .describe("functions.schema.eipStatus"),
      })
      .strict()
      .optional()
      .describe("functions.schema.eipConfig"),
  })
  .strict();

// 镜像部署值，对应 SCF Runtime=CustomImage
export const CUSTOM_IMAGE_RUNTIME = "CustomImage";

// HTTP 函数镜像部署配置，对应 Manager SDK 的 IFunctionImageConfig（camelCase）。
// 用于 zip→COS→CloudApp custom 构建→TCR→SCF 镜像部署链路的「阶段 B」：基于已推送到 TCR 的镜像创建/更新函数。
/**
 * manageFunctions 对外暴露的 imageConfig 入参 schema。
 *
 * 公共字段直接展开 FUNCTION_IMAGE_CONFIG_COMMON_FIELDS（唯一定义处），这里只补三个
 * 按 buildStrategy 分叉的字段。曾经这里维护过一份独立的扁平副本，结果与部署侧的
 * strict 联合漂移：commandList/argsList 只存在于部署侧，工具入参收到后被 z.object
 * 默认的 strip 静默丢弃；imagePort 这边写成任意 number 且描述称 Job 型填 -1，部署侧
 * 却是 z.literal(9000)（SDK 契约同样注明「仅允许 9000」），照描述填就会撞上难懂的
 * 校验错误。共用同一份字段定义即可从根上消除这类漂移。
 *
 * strict：未知字段直接报错，而不是被静默丢弃后一路沉默到部署行为与预期不符。
 */
const IMAGE_CONFIG_SCHEMA = z
  .object({
    ...FUNCTION_IMAGE_CONFIG_COMMON_FIELDS,
    imageUri: z
      .string()
      .optional()
      .describe("functions.schema.image.imageUri"),
    buildStrategy: z.enum(["local", "cloud"]).optional().describe("functions.schema.image.buildStrategy"),
    build: FUNCTION_IMAGE_BUILD_SCHEMA.optional().describe("functions.schema.image.build"),
    localFallback: z
      .enum(FUNCTION_IMAGE_LOCAL_FALLBACKS)
      .optional()
      .describe("functions.schema.image.localFallback"),
  })
  .strict();

const SEVEN_FIELD_CRON_REGEX = /^\s*\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s*$/;

function timerCronFieldCount(config: string): number {
  return config.trim().split(/\s+/).filter((field) => field.length > 0).length;
}

/**
 * CloudBase timer triggers use a 7-field cron (second minute hour day month
 * weekday year). Exactly 5 fields keep the dedicated correction. Every other
 * width, including 8 or more, is rejected. Valid 7-field expressions pass through.
 */
export function validateTimerCron(config: string): string {
  const trimmed = config.trim();
  const fieldCount = timerCronFieldCount(trimmed);
  if (fieldCount === 5) {
    throw new Error(t("functions.timerCron.5Fields", { cron: trimmed }));
  }
  if (fieldCount !== 7) {
    throw new Error(
      t("functions.timerCron.fewFields", { fieldCount }),
    );
  }
  return trimmed;
}

const TRIGGER_SCHEMA = z.object({
  name: z.string().describe("functions.schema.trigger.name"),
  type: z.enum(SUPPORTED_TRIGGER_TYPES).describe("functions.schema.trigger.type"),
  config: z
    .string()
    .describe("functions.schema.trigger.config")
    .refine((val) => SEVEN_FIELD_CRON_REGEX.test(val), { error: () => { return t("functions.timerCron.refine"); } }),
});

const CREATE_FUNCTION_SCHEMA = z.object({
  name: z.string().describe("functions.schema.create.name"),
  type: z.enum(["Event", "HTTP"]).optional().describe("functions.schema.create.type"),
  protocolType: z.enum(["WS"]).optional().describe("functions.schema.create.protocolType"),
  protocolParams: z
    .object({
      wsParams: z
        .object({
          idleTimeOut: z.number().optional().describe("functions.schema.create.wsIdleTimeout"),
        })
        .optional(),
    })
    .optional(),
  instanceConcurrencyConfig: z
    .object({
      dynamicEnabled: z.boolean().optional(),
      maxConcurrency: z.number().optional(),
    })
    .optional(),
  timeout: z.number().optional().describe("functions.schema.create.timeout"),
  memorySize: z
    .number()
    .int()
    .min(64)
    .max(3072)
    .optional()
    .describe("functions.schema.create.memorySize"),
  envVariables: z
    .record(z.string(), z.string())
    .optional()
    .describe("functions.schema.create.envVariables"),
  vpc: VPC_SCHEMA.optional().describe("functions.schema.create.vpc"),
  publicNetConfig: PUBLIC_NET_CONFIG_SCHEMA.optional().describe(
    "functions.schema.create.publicNetConfig",
  ),
  runtime: z
    .string()
    .optional()
    .describe("functions.schema.create.runtime"),
  buildStrategy: z
    .enum(["zip", "cloud", "local", "image"])
    .optional()
    .describe("functions.schema.create.buildStrategy"),
  imageConfig: IMAGE_CONFIG_SCHEMA.optional().describe("functions.schema.create.imageConfig"),
  role: z.string().optional().describe("functions.schema.create.role"),
  clsLogsetId: z.string().optional().describe("functions.schema.create.clsLogsetId"),
  clsTopicId: z.string().optional().describe("functions.schema.create.clsTopicId"),
  triggers: z.array(TRIGGER_SCHEMA).max(20).optional().describe("functions.schema.create.triggers"),
  handler: z.string().optional().describe("functions.schema.create.handler"),
  ignore: z.union([z.string(), z.array(z.string()).max(200)]).optional().describe("functions.schema.create.ignore"),
  installDependency: z
    .boolean()
    .optional()
    .describe("functions.schema.create.installDependency"),
  isWaitInstall: z.boolean().optional().describe("functions.schema.create.isWaitInstall"),
  layers: z
    .array(
      z.object({
        name: z.string(),
        version: z.number(),
      }),
    ).max(10)
    .optional()
    .describe("functions.schema.create.layers"),
});

/**
 * SCF-only function identity fields. The SDK injects defaults for the SCF backend
 * (TCB_QcsRole and the environment's CLS pair); explicit tool arguments and these
 * env vars override them via configToParams' field whitelist. CBF (function_v2)
 * does not inject or accept these fields.
 */
const FUNCTION_IDENTITY_ENV_KEYS = {
  role: "CLOUDBASE_FUNCTION_ROLE",
  clsLogsetId: "CLOUDBASE_CLS_LOGSET_ID",
  clsTopicId: "CLOUDBASE_CLS_TOPIC_ID",
} as const;

function normalizeOptionalIdentityValue(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function applyFunctionIdentityOverrides<T extends object>(
  func: T,
  options: { allowEnv: boolean },
): T {
  const resolved = { ...func } as Record<string, unknown>;
  for (const [key, envKey] of Object.entries(FUNCTION_IDENTITY_ENV_KEYS)) {
    const explicit = normalizeOptionalIdentityValue(resolved[key]);
    const fromEnv = options.allowEnv
      ? normalizeOptionalIdentityValue(process.env[envKey])
      : undefined;
    const finalValue = explicit ?? fromEnv;
    if (finalValue !== undefined) {
      resolved[key] = finalValue;
    } else {
      delete resolved[key];
    }
  }
  return resolved as T;
}

/** Fail before the API call: function_v2 rejects SCF-only params, and CLS IDs must be paired. */
function assertScfOnlyIdentityFields(func: object, backend: string): void {
  const record = func as Record<string, unknown>;
  const used = Object.keys(FUNCTION_IDENTITY_ENV_KEYS).filter(
    (key) => record[key] !== undefined,
  );
  if (backend === "function_v2" && used.length > 0) {
    throw new Error(
      t("functions.identityFieldsNotSupportedOnV2", { fields: used.join(", ") }),
    );
  }
  const hasLogset = record.clsLogsetId !== undefined;
  const hasTopic = record.clsTopicId !== undefined;
  if (hasLogset !== hasTopic) {
    throw new Error(t("functions.clsPairRequired"));
  }
}

const MANAGE_LAYER_SCHEMA = z.object({
  layerName: z.string().describe("functions.schema.manageLayer.name"),
  layerVersion: z.number().describe("functions.schema.manageLayer.version"),
});

/**
 * ZIP 两段式部署阶段 B 的 code 入参（camelCase，映射为 SDK 的 PascalCase code 参数）。
 * 两个值都来自 queryFunctions getFunctionUploadUrl 的返回体，原样透传即可。
 * strict：拼错字段名直接报错，而不是被静默丢弃后按本地目录语义执行。
 */
const FUNCTION_CODE_SCHEMA = z
  .object({
    tempCosObjectName: z
      .string()
      .describe("functions.schema.code.tempCosObjectName"),
    cosBucketRegion: z
      .string()
      .optional()
      .describe("functions.schema.code.cosBucketRegion"),
  })
  .strict();

const FUNCTION_VERSION_WEIGHT_SCHEMA = z.object({
  Version: z.string().describe("functions.schema.routing.version"),
  Weight: z.number().describe("functions.schema.routing.weight"),
});

const FUNCTION_VERSION_MATCH_SCHEMA = z.object({
  Version: z.string().describe("functions.schema.routing.matchVersion"),
  Key: z.string().describe("functions.schema.routing.matchKey"),
  Method: z.string().describe("functions.schema.routing.matchMethod"),
  Expression: z.string().describe("functions.schema.routing.matchExpression"),
});

const FUNCTION_ROUTING_CONFIG_SCHEMA = z.object({
  AdditionalVersionWeights: z
    .array(FUNCTION_VERSION_WEIGHT_SCHEMA).max(20)
    .optional()
    .describe("functions.schema.routing.additionalWeights"),
  // Keep SCF/SDK historical field name (typo included) as the public contract.
  AddtionVersionMatchs: z
    .array(FUNCTION_VERSION_MATCH_SCHEMA).max(20)
    .optional()
    .describe("functions.schema.routing.additionalMatches"),
});

/**
 * Prefer top-level functionName; fall back to func.name for the common
 * mistake of nesting the target name under func (createFunction shape).
 */
export function pickManageFunctionName(input: {
  functionName?: string;
  func?: { name?: unknown } | null;
}): string | undefined {
  if (typeof input.functionName === "string" && input.functionName.trim()) {
    return input.functionName.trim();
  }
  if (typeof input.func?.name === "string" && input.func.name.trim()) {
    return input.func.name.trim();
  }
  return undefined;
}

function normalizeFunctionLayers(layers: unknown): FunctionLayerInput[] {
  if (!Array.isArray(layers)) {
    return [];
  }

  return layers
    .filter((layer): layer is Record<string, unknown> => Boolean(layer))
    .map((layer) => ({
      LayerName: String(layer.LayerName ?? ""),
      LayerVersion: Number(layer.LayerVersion ?? 0),
    }))
    .filter((layer) => Boolean(layer.LayerName) && Number.isFinite(layer.LayerVersion));
}

function processFunctionRootPath(
  functionRootPath: string | undefined,
  functionName: string,
): string | undefined {
  if (!functionRootPath) return functionRootPath;

  const normalizedPath = path.normalize(functionRootPath);
  const lastDir = path.basename(normalizedPath);
  if (lastDir === functionName) {
    const parentPath = path.dirname(normalizedPath);
    console.warn(
      t("functions.rootPathAdjustedWarn", { fnName: functionName, parentPath }),
    );
    return parentPath;
  }

  return functionRootPath;
}

function getExpectedFunctionPath(
  functionRootPath: string | undefined,
  functionName: string,
): string | undefined {
  if (!functionRootPath) return undefined;
  return path.join(path.normalize(functionRootPath), functionName);
}

export function shouldInstallDependencyForFunction(
  functionType: string | undefined,
  hasPackageJson: boolean,
): boolean {
  if (functionType === "HTTP") {
    return hasPackageJson;
  }

  return true;
}

export function resolveEventFunctionRuntime(
  runtime: unknown,
  backend: FunctionBackend = "scf",
): string {
  if (typeof runtime !== "string" || !runtime.trim()) {
    return getDefaultRuntimeForBackend(backend);
  }

  const normalizedRuntime = runtime.replace(/\s+/g, "");
  const allowedRuntimes = getFunctionRuntimeInfo(backend).all;
  if (allowedRuntimes.includes(normalizedRuntime)) {
    return normalizedRuntime;
  }

  if (backend === "function_v2") {
    throw new Error(
      t("functions.unsupportedRuntimeForFunctionV2", {
        runtime: String(runtime),
        runtimes: formatRuntimeList("function_v2"),
      }),
    );
  }

  throw new Error(
    t("functions.unsupportedRuntime", {
      runtime: String(runtime),
      runtimes: formatRuntimeList("scf"),
    }),
  );
}

export function buildFunctionOperationErrorMessage(
  operation: "createFunction" | "updateFunctionCode",
  functionName: string,
  functionRootPath: string | undefined,
  error: unknown,
): string {
  const baseMessage = error instanceof Error ? error.message : String(error);
  const suggestions: string[] = [];
  const expectedFunctionPath = getExpectedFunctionPath(functionRootPath, functionName);

  if (/GetFunction.*未找到指定的Function|未找到指定的Function/i.test(baseMessage)) {
    suggestions.push(
      t("functions.opErr.missingFn", { fnName: functionName }),
    );
  }

  if (/路径不存在/i.test(baseMessage) && expectedFunctionPath) {
    suggestions.push(
      t("functions.opErr.expectedPath", { expectedPath: expectedFunctionPath }),
    );
    suggestions.push(t("functions.opErr.passParentDir"));
    if (functionRootPath) {
      const lastDir = path.basename(path.normalize(functionRootPath));
      if (lastDir !== "cloudfunctions" && lastDir !== "functions") {
        suggestions.push(
          t("functions.opErr.rootPathFormat", {
            cloudPath: path.join(path.normalize(functionRootPath), "cloudfunctions"),
            functionsPath: path.join(path.normalize(functionRootPath), "functions"),
          }),
        );
      }
    }
  }

  if (/paths\[0\].*undefined/i.test(baseMessage)) {
    suggestions.push(t("functions.opErr.missingRootPath"));
  }

  if (/依赖安装失败|package\.json/i.test(baseMessage)) {
    suggestions.push(t("functions.opErr.nativeHttpHint"));
    suggestions.push(t("functions.opErr.addPackageJson"));
  }

  if (isFunctionUpdatingError(error)) {
    suggestions.push(t("functions.opErr.updatingBusy", { operation }));
  }

  // Handle invalid parameter value errors from CloudBase API
  if (/invalid parameter value/i.test(baseMessage)) {
    suggestions.push(t("functions.opErr.invalidParamHeader"));
    suggestions.push(t("functions.opErr.invalidParamRuntime"));
    suggestions.push(t("functions.opErr.invalidParamHandler"));
    suggestions.push(t("functions.opErr.invalidParamFunctionName"));
    suggestions.push(t("functions.opErr.invalidParamTimeout"));
    suggestions.push(t("functions.opErr.invalidParamEnvVariables"));
    suggestions.push(t("functions.opErr.invalidParamType"));
  }

  if (suggestions.length === 0) {
    suggestions.push(t("functions.opErr.default"));
  }

  return t("functions.opErr.prefix", {
    operation,
    message: baseMessage,
  }) + suggestions.join(" ");
}

function wrapFunctionOperationError(
  operation: "createFunction" | "updateFunctionCode",
  functionName: string,
  functionRootPath: string | undefined,
  error: unknown,
): Error {
  const wrappedError = new Error(
    buildFunctionOperationErrorMessage(
      operation,
      functionName,
      functionRootPath,
      error,
    ),
  );

  if (error && typeof error === "object") {
    Object.assign(wrappedError, error);
  }

  if (error instanceof Error) {
    wrappedError.name = error.name;
    wrappedError.stack = error.stack;
    (wrappedError as Error & { cause?: unknown }).cause = error;
  }

  return wrappedError;
}

function readFuncNetwork(func: Record<string, unknown> | undefined): {
  vpc?: FunctionVpcInput;
  publicNetConfig?: FunctionPublicNetConfigInput;
} {
  return {
    vpc: func?.vpc as FunctionVpcInput | undefined,
    publicNetConfig: func?.publicNetConfig as FunctionPublicNetConfigInput | undefined,
  };
}

function hasCreateNetworkInput(func: Record<string, unknown> | undefined): boolean {
  return func?.vpc !== undefined || func?.publicNetConfig !== undefined;
}

function throwNetworkOrHavip(error: unknown, functionName?: string): void {
  const havip = resolveHavipQuotaError(error, functionName);
  if (havip) {
    throwToolPayloadError(havip);
  }
}

async function prepareCreateFunctionNetwork(options: {
  cloudbase: unknown;
  envId?: string;
  func: Record<string, unknown>;
  functionName: string;
}): Promise<{ func: Record<string, unknown>; warnings: string[] }> {
  if (!hasCreateNetworkInput(options.func)) {
    return { func: options.func, warnings: [] };
  }
  const backend = await detectFunctionBackend(
    options.cloudbase as any,
    options.envId,
  );
  const network = readFuncNetwork(options.func);
  const resolved = resolveFunctionNetwork({
    backend,
    mode: "create",
    vpc: network.vpc,
    publicNetConfig: network.publicNetConfig,
  });
  if (resolved.errors.length > 0) {
    throwToolPayloadError(
      buildNetworkInvalidEnvelope(options.functionName, resolved.errors),
    );
  }
  return {
    func: applyResolvedNetworkToFunc(options.func, resolved),
    warnings: collectNetworkWarnings(resolved, { backend }),
  };
}

async function waitForManageWriteOrGuide(
  action: "updateFunctionCode" | "updateFunctionConfig",
  functionName: string,
  getFunctionDetail: (
    name: string,
  ) => Promise<{ Status?: string } | null | undefined>,
  initialDetail?: { Status?: string } | null,
): Promise<ReturnType<typeof buildFunctionUpdatingPayload> | undefined> {
  const waitResult = await waitUntilFunctionActive(
    async () => {
      const latest = await getFunctionDetail(functionName);
      return typeof latest?.Status === "string" ? latest.Status : undefined;
    },
    {
      initialStatus:
        typeof initialDetail?.Status === "string" ? initialDetail.Status : undefined,
    },
  );

  if (waitResult.ready) {
    return undefined;
  }

  return buildFunctionUpdatingPayload({
    action,
    functionName,
    status: waitResult.status,
    waitedAttempts: waitResult.attempts,
    timedOut: waitResult.timedOut,
  });
}

/** SCF `StatusReasons` 单项。 */
export type FunctionStatusReason = {
  ErrorCode?: string;
  ErrorMessage?: string;
};

export type FunctionConfigUpdateInput = {
  envId: string;
  functionName: string;
  /** Full merged variable table: SCF Environment is a full replace, not a patch. */
  envVariables: Record<string, string | number | boolean>;
  timeout?: number;
  memorySize?: number;
  vpc?: { vpcId?: string; subnetId?: string; securityGroupId?: string };
  /** function_v2 uses the already resolved VpcConfig; SCF keeps the legacy vpc merge. */
  vpcConfig?: { VpcId: string; SubnetId: string; SecurityGroupId?: string };
  publicNetConfig?: { PublicNetStatus: "ENABLE" | "DISABLE" };
  backend?: FunctionBackend;
};

/**
 * 构造「只改配置、不碰日志绑定」的 `UpdateFunctionConfiguration` 请求体。
 *
 * 刻意不写 `ClsLogsetId` / `ClsTopicId` / `Role`：SCF 对未传字段保留原值，
 * 日志绑定与运行角色因此原样不动。
 *
 * 为什么不用 SDK 的 `updateFunctionConfig`：@cloudbase/manager-node 5.8.8 会在
 * 那里无条件注入环境级的 CLS 对（`lib/function/index.js:761-768`，值取自
 * `getClsServiceConfig()`）。当函数当前的运行角色无权使用那个日志目的地时，
 * 即使调用方只想改一个环境变量，也会收到
 * `InvalidParameter.Cls: ClsLogSetId & ClsTopicId not matched`。
 */
export function buildFunctionConfigUpdateParams(
  input: FunctionConfigUpdateInput,
): Record<string, unknown> {
  // 只带 EnvId，不带 Namespace：两个端点的参数 schema 不同 —— TCB 端点
  // （tcbService）只认 EnvId，传 Namespace 会报 `The parameter Namespace is not
  // recognized`；SCF 端点反过来只认 Namespace。这里的目标端点是 TCB，与 SDK 的
  // updateFunctionConfig 保持一致（`lib/function/index.ts` 的 params 只有 EnvId）。
  const params: Record<string, unknown> = {
    EnvId: input.envId,
    FunctionName: input.functionName,
  };

  const keys = Object.keys(input.envVariables ?? {});
  if (keys.length > 0) {
    params.Environment = {
      Variables: keys.map((key) => ({ Key: key, Value: input.envVariables[key] })),
    };
  }

  if (typeof input.timeout === "number") {
    params.Timeout = input.timeout;
  }

  if (typeof input.memorySize === "number") {
    params.MemorySize = input.memorySize;
  }

  if (input.backend === "function_v2") {
    if (input.vpcConfig) {
      params.VpcConfig = {
        VpcId: input.vpcConfig.VpcId,
        SubnetId: input.vpcConfig.SubnetId,
        SecurityGroupId: input.vpcConfig.SecurityGroupId ?? "",
      };
    }
    if (input.publicNetConfig?.PublicNetStatus) {
      params.PublicNetConfig = {
        PublicNetStatus: input.publicNetConfig.PublicNetStatus,
      };
    }
    return params;
  }

  const vpcId = input.vpc?.vpcId;
  const subnetId = input.vpc?.subnetId;
  if (vpcId && subnetId) {
    params.VpcConfig = { VpcId: vpcId, SubnetId: subnetId };
  }

  return params;
}

type CloudApiRequestCapable = {
  /** TCB 定制端点（tcb.tencentcloudapi.com）。`UpdateFunctionConfiguration` 在这里。 */
  tcbService?: {
    request?: (action: string, params: Record<string, unknown>) => Promise<unknown>;
  };
};

/**
 * 发送 `UpdateFunctionConfiguration`，请求体不含 CLS。
 *
 * 走 `tcbService` 不走 `scfService`：manager-node 自己的 `updateFunctionConfig`
 * 末尾就是 `this.tcbService.request('UpdateFunctionConfiguration', params)`
 * （`lib/function/index.js`）。SCF 原生端点上是另一套同名 API，TCB 建的函数在那边
 * 按 `Namespace` 查不到 —— 2.37.0 起走 scfService，现网 287 次调用 282 次失败。
 *
 * 拿不到 `tcbService` 时退回 manager SDK —— 那条路会重新带上环境级 CLS 对，
 * 属于降级路径，会打 debug 日志。
 */
export async function applyFunctionConfigUpdate(
  manager: unknown,
  params: Record<string, unknown>,
): Promise<unknown> {
  const fnService = (manager as {
    functions?: CloudApiRequestCapable & Record<string, unknown>;
  })?.functions;
  const tcbService = fnService?.tcbService;
  if (typeof tcbService?.request === "function") {
    return tcbService.request("UpdateFunctionConfiguration", params);
  }

  // 走到这里说明 manager 不是标准 SDK 实例，或 manager-node 改了内部形态。
  // 用 warn 不用 debug：这条路会重新带上环境级 CLS 对，等于悄悄退回 #1274 之前
  // 的失败面（函数角色无权用该日志目的地时，改环境变量会报 InvalidParameter.Cls）。
  warn(
    "[updateFunctionConfig] tcbService 不可用，退回 manager SDK（会带上环境级 CLS 对）",
  );

  const environment = params.Environment as { Variables?: IEnvVariable[] } | undefined;
  const envVariables = (environment?.Variables ?? []).reduce(
    (acc, curr) => {
      acc[curr.Key] = curr.Value;
      return acc;
    },
    {} as Record<string, string | number | boolean>,
  );
  const vpcConfig = params.VpcConfig as
    | { VpcId?: string; SubnetId?: string; SecurityGroupId?: string }
    | undefined;
  const publicNetConfig = params.PublicNetConfig as
    | { PublicNetStatus?: "ENABLE" | "DISABLE" }
    | undefined;

  return (
    fnService as unknown as {
      updateFunctionConfig: (arg: Record<string, unknown>) => Promise<unknown>;
    }
  ).updateFunctionConfig({
    name: params.FunctionName,
    envVariables,
    timeout: params.Timeout,
    ...(typeof params.MemorySize === "number"
      ? { memorySize: params.MemorySize }
      : {}),
    vpc: vpcConfig
      ? {
          vpcId: vpcConfig.VpcId,
          subnetId: vpcConfig.SubnetId,
          ...(vpcConfig.SecurityGroupId !== undefined
            ? { securityGroupId: vpcConfig.SecurityGroupId }
            : {}),
        }
      : undefined,
    ...(publicNetConfig?.PublicNetStatus
      ? { publicNetConfig: { publicNetStatus: publicNetConfig.PublicNetStatus } }
      : {}),
  });
}

export const FUNCTION_UPDATE_OUTCOME_WAIT = {
  initialDelayMs: 1500,
  intervalMs: 1500,
  maxAttempts: 5,
} as const;

export type FunctionUpdateOutcome =
  | { state: "ok"; status?: string }
  | { state: "failed"; status: string; reasons: FunctionStatusReason[] }
  | { state: "pending"; status?: string };

/**
 * 更新配置后的状态复核。
 *
 * SCF 的 `UpdateFunctionConfiguration` 只同步受理，真实结果写在异步的
 * `Status` / `StatusReasons` 里。SDK 的 `waitFunctionActive` 只认 `CreateFailed`，
 * `UpdateFailed` 会落到它的 `resolve()` 分支，所以不补这一步的话，工具永远报成功。
 */
export async function inspectFunctionUpdateOutcome(
  getDetail: () => Promise<
    { Status?: string; StatusReasons?: FunctionStatusReason[] } | null | undefined
  >,
  options: {
    initialDelayMs?: number;
    intervalMs?: number;
    maxAttempts?: number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<FunctionUpdateOutcome> {
  const initialDelayMs =
    options.initialDelayMs ?? FUNCTION_UPDATE_OUTCOME_WAIT.initialDelayMs;
  const intervalMs = options.intervalMs ?? FUNCTION_UPDATE_OUTCOME_WAIT.intervalMs;
  const maxAttempts = options.maxAttempts ?? FUNCTION_UPDATE_OUTCOME_WAIT.maxAttempts;
  const sleep = options.sleep ?? ((ms: number) => functionUpdatingRuntime.sleep(ms));

  if (initialDelayMs > 0) {
    await sleep(initialDelayMs);
  }

  let status: string | undefined;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const detail = await getDetail();
    status = typeof detail?.Status === "string" ? detail.Status : undefined;

    if (status === "UpdateFailed" || status === "CreateFailed") {
      return {
        state: "failed",
        status,
        reasons: Array.isArray(detail?.StatusReasons) ? detail.StatusReasons : [],
      };
    }
    if (!isFunctionBusyStatus(status)) {
      return { state: "ok", status };
    }
    if (attempt < maxAttempts - 1) {
      await sleep(intervalMs);
    }
  }

  return { state: "pending", status };
}

/**
 * 把 `inspectFunctionUpdateOutcome` 的失败结果转成可读错误。
 * `kind` 只影响文案（配置更新 / 代码更新），两种动作的失败形态是一样的。
 */
export function buildFunctionUpdateFailure(options: {
  kind: "config" | "code";
  functionName: string;
  status: string;
  reasons: FunctionStatusReason[];
}): Error {
  const details = options.reasons
    .map((item) => `[${item.ErrorCode ?? "Unknown"}] ${item.ErrorMessage ?? ""}`.trim())
    .join("；");
  const params = {
    fnName: options.functionName,
    status: options.status,
    details,
  };

  if (options.kind === "code") {
    return new Error(
      details
        ? t("functions.codeUpdateFailed", params)
        : t("functions.codeUpdateFailedNoReason", params),
    );
  }

  return new Error(
    details
      ? t("functions.updateFailed", params)
      : t("functions.updateFailedNoReason", params),
  );
}

/** Seconds spent in inspectFunctionUpdateOutcome with the default schedule. */
export function functionUpdateWaitedSeconds(): number {
  return (
    FUNCTION_UPDATE_OUTCOME_WAIT.initialDelayMs +
    FUNCTION_UPDATE_OUTCOME_WAIT.intervalMs *
      (FUNCTION_UPDATE_OUTCOME_WAIT.maxAttempts - 1)
  ) / 1000;
}

/**
 * dryRun and wait apply to image build deployment and to trigger create/delete.
 * For other actions the caller gets a warning instead of a silent ignore.
 */
export function functionUpdateMisuseWarnings(input: {
  dryRun?: boolean;
  wait?: boolean;
}): string[] {
  const warnings: string[] = [];
  if (input.dryRun === true) {
    warnings.push(t("functions.dryRunNotApplicable"));
  }
  if (input.wait !== undefined) {
    warnings.push(t("functions.waitNotApplicable"));
  }
  return warnings;
}

/**
 * A code update that is still Updating is not done. Keep the settled copy only
 * when the outcome is ok; pending uses the shared still-running message.
 */
function codeUpdateProgressMessage(
  functionName: string,
  outcome: FunctionUpdateOutcome,
  settledMessage: string,
): string {
  if (outcome.state !== "pending") {
    return settledMessage;
  }
  return t("functions.codeUpdateStillRunning", {
    fnName: functionName,
    seconds: functionUpdateWaitedSeconds(),
    status: outcome.status ?? "Updating",
  });
}

export function registerFunctionTools(server: ExtendedMcpServer) {
  const cloudBaseOptions = server.cloudBaseOptions;
  const deployOverrides = server.pluginOptions?.functions;
  const getManager = () => getCloudBaseManager({ cloudBaseOptions });

  const buildEnvelope = (
    data: Record<string, unknown>,
    message: string,
    nextActions?: FunctionToolEnvelope["nextActions"],
    warnings?: string[],
  ): FunctionToolEnvelope => ({
    success: true,
    data,
    message,
    ...(nextActions?.length ? { nextActions } : {}),
    ...(warnings?.length ? { warnings } : {}),
  });

  /**
   * `InvalidParameter.Cls: ClsLogSetId & ClsTopicId not matched` 有两个病因：
   * 传入的日志对不配对，或函数运行角色无权使用该日志目的地。两种都报同一句话，
   * 所以给两条并列的自查路径，而不是让人按字面意思先去改 ID。
   */
  const buildClsDiagnosis = (
    message: string,
  ): FunctionToolEnvelope["nextActions"] => {
    if (!message.includes(CLS_MISMATCH_ERROR_CODE)) {
      return undefined;
    }
    return [
      {
        tool: "queryFunctions",
        action: "getFunctionDetail",
        reason: t("functions.reason.clsCheckFunction"),
      },
      {
        tool: "queryEnv",
        action: "info",
        reason: t("functions.reason.clsCheckEnv"),
      },
    ];
  };

  const buildErrorEnvelope = (
    error: unknown,
    errorCode?: string,
  ): Record<string, unknown> => {
    const message = error instanceof Error ? error.message : String(error);
    const requestId =
      extractRequestId(error) ?? extractRequestIdFromMessage(message);
    const nextActions = buildClsDiagnosis(message);
    return {
      success: false,
      data: {},
      message,
      ...(errorCode ? { errorCode } : {}),
      ...(requestId ? { requestId } : {}),
      ...(nextActions?.length ? { nextActions } : {}),
    };
  };

  const withEnvelope = async (handler: () => Promise<FunctionToolEnvelope>) => {
    try {
      return jsonContent(await handler());
    } catch (error) {
      if (isToolPayloadError(error)) {
        return jsonContent(error.payload);
      }
      if (isFunctionUpdatingError(error)) {
        return jsonContent(
          buildFunctionUpdatingPayload({
            action: "manageFunctions",
            rawMessage: getErrorMessage(error),
          }),
        );
      }
      return jsonContent(buildErrorEnvelope(error));
    }
  };

  const requireConfirm = (action: string, confirm?: boolean) => {
    if (!confirm) {
      throw new Error(t("functions.confirmRequired", { action }));
    }
  };

  /** DescribeEnvs 里函数代码上传需要的存储桶信息。 */
  type EnvStorageInfo = { Bucket?: string; Region?: string };
  type DescribeEnvsStorageResult = {
    EnvList?: Array<{ Storages?: EnvStorageInfo[] }>;
    EnvInfo?: { Storages?: EnvStorageInfo[] };
  };
  type DescribeEnvInfoStorageResult = {
    EnvInfo?: { EnvBaseInfo?: { Storages?: EnvStorageInfo[] } };
  };

  /**
   * 解析当前环境的自有存储桶（DescribeEnvs → Storages[0]）。
   * 两段式部署的上传桶必须用环境自己的桶：共享 build 桶会被 SCF 拉
   * 代码时的 -appid 拼接判死（R1 探针实测）。无存储的环境直接报错引导。
   *
   * DescribeEnvs 是账号级动作，环境级凭据（如 API Key 换取的 STS，
   * remote MCP 临时 API Key 即此类）调用会被网关拒绝（invalid token），
   * 此时回退到环境级的 DescribeEnvInfo —— 其 EnvBaseInfo.Storages 与
   * DescribeEnvs 的 Storages 同构（实测两者均含 Bucket/Region/Status）。
   */
  const resolveEnvFunctionCosStorage = async (): Promise<{
    bucket: string;
    region: string;
    envId: string;
  }> => {
    const cloudbase = await getManager();
    const envId = cloudBaseOptions?.envId ?? (await getEnvId(cloudBaseOptions));
    const tcbService = cloudbase.commonService("tcb", "2018-06-08");
    const fetchStorages = async (): Promise<EnvStorageInfo[]> => {
      try {
        const envsResult = (await tcbService.call({
          Action: "DescribeEnvs",
          Param: { EnvId: envId },
        })) as DescribeEnvsStorageResult;
        const storages: EnvStorageInfo[] =
          envsResult?.EnvList?.[0]?.Storages ?? envsResult?.EnvInfo?.Storages ?? [];
        if (storages.length > 0) {
          return storages;
        }
      } catch (e) {
        debug(
          "resolveEnvFunctionCosStorage: DescribeEnvs failed, falling back to DescribeEnvInfo",
          { envId, error: e instanceof Error ? e.message : String(e) },
        );
      }
      const infoResult = (await tcbService.call({
        Action: "DescribeEnvInfo",
        Param: { EnvId: envId },
      })) as DescribeEnvInfoStorageResult;
      return infoResult?.EnvInfo?.EnvBaseInfo?.Storages ?? [];
    };
    const storages: EnvStorageInfo[] = await fetchStorages();
    const bucket = storages[0]?.Bucket ?? "";
    const region = storages[0]?.Region ?? "";
    if (!bucket || !region) {
      throw new Error(t("functions.storageMissing"));
    }
    // envId 一并返回：阶段 A 的签发请求与阶段 B 的地域解析都按环境隔离
    return { bucket, region, envId };
  };

  const getImageConfig = (input: ManageFunctionsInput) =>
    input.imageConfig ?? (input.func?.imageConfig as FunctionImageConfigInput | undefined);

  const getImageDeployStrategy = (input: ManageFunctionsInput) => {
    const imageConfig = getImageConfig(input);
    if (imageConfig?.imageUri !== undefined) return "image";
    return imageConfig?.buildStrategy ?? input.func?.buildStrategy;
  };

  const getExistingImageConfig = (input: ManageFunctionsInput) => {
    const config = getImageConfig(input);
    if (!config) return undefined;
    const { buildStrategy: _strategy, build: _build, localFallback: _fallback, ...image } = config;
    return { ...image, imageType: resolveEffectiveImageType(image) };
  };

  const ensureActionAllowedInCloudMode = (input: ManageFunctionsInput) => {
    if (!isCloudMode()) {
      return;
    }

    if (input.action === "createFunction" || input.action === "updateFunctionCode") {
      const strategy = getImageDeployStrategy(input);
      const hasImageDeploy = getImageConfig(input) || (strategy && strategy !== "zip");
      if (hasImageDeploy) {
        return;
      }
      // 两段式部署阶段 B：代码包已由服务端签发地址上传，全程不依赖本地目录，
      // 与镜像部署同属可在 cloud mode 下真实执行的路径。
      if (Boolean(input.code)) {
        return;
      }
      throw new Error(
        t("functions.cloudMode.localOnly", { action: input.action }),
      );
    }

    if (input.action === "createLayerVersion" && input.contentPath) {
      throw new Error(
        t("functions.cloudMode.contentPathUnsupported"),
      );
    }
  };

  const TIME_FORMAT_REGEX = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}$/;

  const validateLogRange = (
    startTime?: string,
    endTime?: string,
    offset?: number,
    limit?: number,
  ) => {
    if ((offset || 0) + (limit || 0) > 10000) {
      throw new Error(t("functions.offsetLimitTooLarge"));
    }

    if (startTime && !TIME_FORMAT_REGEX.test(startTime)) {
      throw new Error(t("functions.startTimeInvalid", { value: startTime }));
    }
    if (endTime && !TIME_FORMAT_REGEX.test(endTime)) {
      throw new Error(t("functions.endTimeInvalid", { value: endTime }));
    }

    if (startTime && endTime) {
      const start = new Date(startTime).getTime();
      const end = new Date(endTime).getTime();
      if (!Number.isFinite(start) || !Number.isFinite(end)) {
        throw new Error(t("functions.logRangeInvalidDatetime"));
      }
      if (end - start > 24 * 60 * 60 * 1000) {
        throw new Error(t("functions.logRangeTooLong"));
      }
    }
  };

  /**
   * 云函数日志统一走 CLS。查询失败时分两类给出可执行的下一步：
   * 日志服务没开通 ⇒ 引导开通；其它失败 ⇒ 引导到 queryLogs 用同一条检索语句重试。
   */
  const throwLogQueryError = (
    error: unknown,
    scope: {
      functionName?: string;
      requestId?: string;
      window: { StartTime: string; EndTime: string };
    },
  ): never => {
    const message = error instanceof Error ? error.message : String(error);
    if (isLogServiceNotEnabledMessage(message)) {
      throwToolPayloadError({
        success: false,
        errorCode: FUNCTION_LOG_SERVICE_NOT_ENABLED_ERROR_CODE,
        data: { ...scope },
        message: t("functions.logs.serviceNotEnabled"),
        nextActions: [
          {
            tool: "manageLogs",
            action: "createLogService",
            reason: t("functions.reason.createLogService"),
            suggested_args: { action: "createLogService", confirm: true },
          },
        ],
      });
    }
    throwToolPayloadError({
      success: false,
      errorCode: FUNCTION_LOG_QUERY_ERROR_CODE,
      data: { ...scope, rawError: message },
      message: t("functions.logs.queryFailed", { message }),
      nextActions: [
        {
          tool: "queryLogs",
          action: "searchLogs",
          reason: t("functions.reason.searchClsFallback"),
          suggested_args: {
            action: "searchLogs",
            service: "tcb",
            queryString: buildFunctionLogClsQuery({
              functionName: scope.functionName,
              requestId: scope.requestId,
            }),
            startTime: scope.window.StartTime,
            endTime: scope.window.EndTime,
          },
        },
      ],
    });
  };

  /**
   * 空结果不等于「函数没被调用」：日志服务没开通时 CLS 同样返回空。
   * 这里只在真的查到空结果时多做一次开销很小的探活，避免把「没开通」误报成「没日志」。
   */
  const assertLogServiceEnabled = async (
    logService: { checkLogServiceEnabled: () => Promise<boolean> },
  ): Promise<void> => {
    try {
      if (await logService.checkLogServiceEnabled()) {
        return;
      }
    } catch {
      // 探活失败不制造新的错误源：保持「该时间段没有日志」的原始结论。
      return;
    }
    throwToolPayloadError({
      success: false,
      errorCode: FUNCTION_LOG_SERVICE_NOT_ENABLED_ERROR_CODE,
      data: { enabled: false },
      message: t("functions.logs.serviceNotEnabled"),
      nextActions: [
        {
          tool: "manageLogs",
          action: "createLogService",
          reason: t("functions.reason.createLogService"),
          suggested_args: { action: "createLogService", confirm: true },
        },
      ],
    });
  };

  const normalizeManageLayers = (
    layers: ManageFunctionsInput["layers"],
  ): FunctionLayerInput[] =>
    normalizeFunctionLayers(
      (layers ?? []).map((layer) => ({
        LayerName: layer.layerName ?? layer.LayerName,
        LayerVersion: layer.layerVersion ?? layer.LayerVersion,
      })),
    );

  const handleQueryFunctions = async (
    input: QueryFunctionsInput,
  ): Promise<FunctionToolEnvelope> => {
    switch (input.action) {
    case "getFunctionDeployStatus": {
      if (!input.taskId) {
        throw new Error(t("functions.paramRequired", { action: "getFunctionDeployStatus", param: "taskId" }));
      }
      // cloud mode 下这个 action 不可能命中任何任务：异步任务只由 buildStrategy=cloud
      // 的真实部署创建，而这两条路径在 cloud mode 下都被拦（image 策略走同步的
      // createFunction(deployMode="image")，根本不产生 taskId）。给出明确原因，
      // 而不是让 hosted 用户对着通用的「任务不存在」反复重试。
      if (isCloudMode()) {
        throwToolPayloadError({
          success: false,
          errorCode: DEPLOY_TASK_NOT_FOUND_ERROR_CODE,
          data: { action: input.action, taskId: input.taskId, cloudMode: true },
          message:
            t("functions.deployStatus.cloudMode", { action: input.action }),
        });
      }
      // 任务按 envId 隔离：同一进程可能先后服务多个环境，仅凭 taskId 不足以授权
      const taskEnvId =
        cloudBaseOptions?.envId ?? (await getEnvId(cloudBaseOptions));
      const task = getFunctionDeployTask(input.taskId, taskEnvId);
      if (!task) {
        // 任务只保存在 MCP 进程内存中：过期、清理或 MCP Server 重启后都会丢失
        throwToolPayloadError({
          success: false,
          errorCode: DEPLOY_TASK_NOT_FOUND_ERROR_CODE,
          data: { action: input.action, taskId: input.taskId, expired: true },
          message: t("functions.deployTaskNotFound", { taskId: input.taskId, envId: taskEnvId }),
        });
      }
      return {
        success: task.status !== "failed" && task.status !== "expired",
        data: {
          action: input.action,
          ...serializeFunctionDeployTask(task),
        },
        message: describeFunctionDeployTask(task),
        ...(task.status === "running"
          ? {
              nextActions: [
                {
                  tool: "queryFunctions",
                  action: "getFunctionDeployStatus",
                  reason: t("functions.reason.continuePolling"),
                  suggested_args: { taskId: task.taskId },
                },
              ],
            }
          : {}),
      };
    }
    case "getFunctionRuntimes": {
      const cloudbase = await getManager();
      const envId =
        cloudBaseOptions?.envId ??
        (await getEnvId(cloudBaseOptions).catch(() => undefined));
      const backend = await detectFunctionBackend(cloudbase as any, envId);
      const runtimeInfo = getFunctionRuntimeInfo(backend);
      return buildEnvelope(
        {
          action: input.action,
          envId,
          backend: runtimeInfo.backend,
          defaultRuntime: runtimeInfo.defaultRuntime,
          recommendedRuntime: runtimeInfo.recommendedRuntime,
          nodejsRuntimes: runtimeInfo.nodejs,
          supportedRuntimes: runtimeInfo.runtimes,
          allSupportedRuntimes: runtimeInfo.all,
          ...(runtimeInfo.defaultMemorySize !== undefined
            ? { defaultMemorySize: runtimeInfo.defaultMemorySize }
            : {}),
          ...(runtimeInfo.instanceSpecs
            ? { instanceSpecs: runtimeInfo.instanceSpecs }
            : {}),
        },
        t(
          backend === "function_v2"
            ? "functions.gotFunctionRuntimesFunctionV2"
            : "functions.gotFunctionRuntimesScf",
          {
            defaultRuntime: runtimeInfo.defaultRuntime,
            nodejsRuntimes: runtimeInfo.nodejs.join(", "),
          },
        ),
        [
          {
            tool: "manageFunctions",
            action: "createFunction",
            reason: t("functions.reason.createFn"),
          },
        ],
      );
    }
    case "listFunctions": {
      const cloudbase = await getManager();
      const result = await cloudbase.functions.getFunctionList(
        input.limit,
        input.offset,
      );
      logCloudBaseResult(server.logger, result);
      const functions = result.Functions || [];
      const unavailable = functions
        .map((fn) => ({ fn, availability: analyzeFunctionAvailability(fn) }))
        .filter(
          (
            entry,
          ): entry is {
            fn: (typeof functions)[number];
            availability: Extract<FunctionAvailability, { state: "unavailable" }>;
          } => entry.availability.state === "unavailable",
        );
      const availabilityWarnings = unavailable.map(({ fn, availability }) => {
        const rawName = (fn as Record<string, unknown> | null)?.FunctionName;
        const functionName = typeof rawName === "string" ? rawName : "";
        return t(availability.reasonKey, {
          functionName,
          availableStatus: availability.availableStatus,
        });
      });
      return buildEnvelope(
        {
          action: input.action,
          functions,
          totalCount: result.TotalCount || 0,
          requestId: result.RequestId,
          raw: result,
        },
        t("functions.listedFunctions", { count: functions.length }),
        [
          {
            tool: "queryFunctions",
            action: "getFunctionDetail",
            reason: t("functions.reason.getDetail"),
          },
          {
            tool: "manageFunctions",
            action: "createFunction",
            reason: t("functions.reason.createFn"),
          },
        ],
        availabilityWarnings.length ? availabilityWarnings : undefined,
      );
    }
    case "getFunctionDetail": {
      if (!input.functionName) {
        throw new Error(t("functions.paramRequired", { action: input.action, param: "functionName" }));
      }
      const cloudbase = await getManager();
      const result = await cloudbase.functions.getFunctionDetail(
        input.functionName,
        input.codeSecret,
      );
      // 日志侧一律脱敏（持久化，不提供明文口子）；工具返回侧按 revealEnvValues 决定
      logCloudBaseResult(server.logger, maskFunctionDetailEnvValues(result));
      const functionDetail =
        input.revealEnvValues === true
          ? result
          : maskFunctionDetailEnvValues(result);
      const envIdForDetail =
        cloudBaseOptions?.envId ??
        (await getEnvId(cloudBaseOptions).catch(() => undefined));
      const detailBackend =
        typeof result?.MemorySize === "number" &&
        typeof (cloudbase as { env?: { getEnvInfo?: unknown } })?.env?.getEnvInfo ===
          "function"
          ? await detectFunctionBackend(cloudbase as any, envIdForDetail)
          : undefined;
      const instanceSpec =
        detailBackend === "function_v2"
          ? getFunctionV2InstanceSpec(result.MemorySize)
          : undefined;
      const availability = analyzeFunctionAvailability(result);
      const availabilityWarning =
        availability.state === "unavailable"
          ? t(availability.reasonKey, {
              functionName: input.functionName,
              availableStatus: availability.availableStatus,
            })
          : undefined;
      const networkBackend =
        detailBackend ??
        (typeof (cloudbase as { env?: { getEnvInfo?: unknown } })?.env?.getEnvInfo ===
        "function"
          ? await detectFunctionBackend(cloudbase as any, envIdForDetail)
          : "scf");
      const networkConfig = buildNetworkConfigSummary(result, networkBackend);
      return buildEnvelope(
        {
          action: input.action,
          functionName: input.functionName,
          functionDetail,
          networkConfig,
          ...(instanceSpec ? { instanceSpec } : {}),
          availability,
          layers: normalizeFunctionLayers(result.Layers),
          triggers: result.Triggers || [],
          requestId: result.RequestId,
          raw: functionDetail,
        },
        t("functions.gotFunctionDetail", { fnName: input.functionName }),
        [
          {
            tool: "queryFunctions",
            action: "listFunctionLogs",
            reason: t("functions.reason.viewLogs"),
          },
          {
            tool: "manageFunctions",
            action: "updateFunctionConfig",
            reason: t("functions.reason.updateConfig"),
          },
          {
            tool: "queryGateway",
            action: "getRoute",
            reason: t("functions.reason.checkGateway"),
          },
          ...(networkBackend === "function_v2" && !networkConfig.vpcId
            ? [
                {
                  tool: "manageFunctions",
                  action: "updateFunctionConfig",
                  reason: t("functions.reason.adjustNetwork"),
                },
              ]
            : []),
        ],
        availabilityWarning ? [availabilityWarning] : undefined,
      );
    }
    case "listFunctionLogs": {
      if (!input.functionName) {
        throw new Error(t("functions.paramRequired", { action: "listFunctionLogs", param: "functionName" }));
      }
      validateLogRange(
        input.startTime,
        input.endTime,
        input.offset,
        input.limit,
      );
      const cloudbase = await getManager();
      const window = resolveFunctionLogWindow(input.startTime, input.endTime);
      const limit = Math.min(
        Math.max(input.limit ?? FUNCTION_LOG_DEFAULT_LIMIT, 1),
        FUNCTION_LOG_MAX_LIMIT,
      );
      const offset = Math.max(input.offset ?? 0, 0);
      // SearchClsLog 单次最多 100 条且没有 offset 入参：不带游标时多取 offset+limit 再本地
      // 切片，带游标（context）时游标本身已经记录了偏移，直接返回当页。
      const fetchLimit = Math.min(offset + limit, FUNCTION_LOG_MAX_LIMIT);
      const queryString = buildFunctionLogClsQuery({
        functionName: input.functionName,
        requestId: input.requestId,
        qualifier: input.qualifier,
      });

      let logResults: { Results?: ClsLogItem[]; Context?: string; ListOver?: boolean } = {};
      try {
        const result = await cloudbase.log.searchClsLog({
          queryString,
          StartTime: window.StartTime,
          EndTime: window.EndTime,
          Limit: fetchLimit,
          Context: input.context,
          Sort: "desc",
          service: "tcb",
        });
        logCloudBaseResult(server.logger, result);
        logResults = (result as { LogResults?: typeof logResults }).LogResults ?? {};
      } catch (error) {
        throwLogQueryError(error, { functionName: input.functionName, window });
      }

      const entries = (logResults.Results ?? []).map(parseFunctionLogItem);
      const logs = input.context ? entries : entries.slice(offset, offset + limit);

      if (logs.length === 0) {
        await assertLogServiceEnabled(cloudbase.log);
      }

      const hasMore = !logResults.ListOver && Boolean(logResults.Context);
      return buildEnvelope(
        {
          action: input.action,
          functionName: input.functionName,
          service: "tcb",
          queryString,
          startTime: window.StartTime,
          endTime: window.EndTime,
          logs,
          count: logs.length,
          context: logResults.Context ?? null,
          hasMore,
        },
        logs.length > 0
          ? t("functions.gotFunctionLogs", { fnName: input.functionName })
          : t("functions.logs.emptyByFunction", {
              fnName: input.functionName,
              start: window.StartTime,
              end: window.EndTime,
            }),
        hasMore
          ? [
              {
                tool: "queryFunctions",
                action: "listFunctionLogs",
                reason: t("functions.reason.nextLogPage"),
                suggested_args: {
                  action: "listFunctionLogs",
                  functionName: input.functionName,
                  context: logResults.Context,
                  startTime: window.StartTime,
                  endTime: window.EndTime,
                  limit,
                },
              },
            ]
          : [
              {
                tool: "queryFunctions",
                action: "getFunctionLogDetail",
                reason: t("functions.reason.logDetail"),
                suggested_args: {
                  action: "getFunctionLogDetail",
                  requestId: logs[0]?.requestId || "<日志里的 requestId>",
                  startTime: window.StartTime,
                  endTime: window.EndTime,
                },
              },
            ],
      );
    }
    case "getFunctionLogDetail": {
      if (!input.requestId) {
        throw new Error(t("functions.paramRequired", { action: input.action, param: "requestId" }));
      }
      validateLogRange(input.startTime, input.endTime);
      const cloudbase = await getManager();
      const window = resolveFunctionLogWindow(input.startTime, input.endTime);
      const queryString = buildFunctionLogClsQuery({
        functionName: input.functionName,
        requestId: input.requestId,
        qualifier: input.qualifier,
      });

      let logResults: { Results?: ClsLogItem[]; Context?: string; ListOver?: boolean } = {};
      try {
        const result = await cloudbase.log.searchClsLog({
          queryString,
          StartTime: window.StartTime,
          EndTime: window.EndTime,
          Limit: FUNCTION_LOG_MAX_LIMIT,
          Sort: "asc",
          service: "tcb",
        });
        logCloudBaseResult(server.logger, result);
        logResults = (result as { LogResults?: typeof logResults }).LogResults ?? {};
      } catch (error) {
        throwLogQueryError(error, { requestId: input.requestId, window });
      }

      // 一次调用在 CLS 里是多条记录（START / 业务日志 / REPORT），按时间升序拼回完整过程。
      const entries = (logResults.Results ?? []).map(parseFunctionLogItem);
      if (entries.length === 0) {
        await assertLogServiceEnabled(cloudbase.log);
        return buildEnvelope(
          {
            action: input.action,
            requestId: input.requestId,
            queryString,
            startTime: window.StartTime,
            endTime: window.EndTime,
            logs: [],
            count: 0,
          },
          t("functions.logs.emptyByRequest", {
            requestId: input.requestId,
            start: window.StartTime,
            end: window.EndTime,
          }),
          [
            {
              tool: "queryFunctions",
              action: "listFunctionLogs",
              reason: t("functions.reason.widenLogRange"),
              suggested_args: {
                action: "listFunctionLogs",
                functionName: input.functionName || "<函数名>",
                startTime: window.StartTime,
                endTime: window.EndTime,
              },
            },
          ],
        );
      }

      return buildEnvelope(
        {
          action: input.action,
          requestId: input.requestId,
          functionName: entries[0]?.functionName || input.functionName || null,
          queryString,
          startTime: window.StartTime,
          endTime: window.EndTime,
          logs: entries,
          count: entries.length,
        },
        t("functions.gotLogDetail", { requestId: input.requestId }),
      );
    }
    case "listFunctionLayers": {
      if (!input.functionName) {
        throw new Error(t("functions.paramRequired", { action: "listFunctionLayers", param: "functionName" }));
      }
      const cloudbase = await getManager();
      const result = await cloudbase.functions.getFunctionDetail(
        input.functionName,
        input.codeSecret,
      );
      // 与 getFunctionDetail / listFunctionTriggers 一致：本 action 只想取 Layers，
      // 但 getFunctionDetail 的返回里带着环境变量明文，日志与 raw 都必须脱敏 ——
      // 否则一个只读的「看层」动作会把明文环境变量带进模型上下文与持久化日志。
      logCloudBaseResult(server.logger, maskFunctionDetailEnvValues(result));
      const detail =
        input.revealEnvValues === true
          ? result
          : maskFunctionDetailEnvValues(result);
      const layers = normalizeFunctionLayers(result.Layers);
      return buildEnvelope(
        {
          action: input.action,
          functionName: input.functionName,
          layers,
          count: layers.length,
          requestId: result.RequestId,
          raw: detail,
        },
        t("functions.gotFunctionLayers", { fnName: input.functionName }),
        [
          {
            tool: "manageFunctions",
            action: "attachLayer",
            reason: t("functions.reason.attachLayer"),
          },
          {
            tool: "manageFunctions",
            action: "updateFunctionLayers",
            reason: t("functions.reason.reorderLayers"),
          },
        ],
      );
    }
    case "listLayers": {
      const cloudbase = await getManager();
      const result = await cloudbase.functions.listLayers({
        offset: input.offset,
        limit: input.limit,
        runtime: input.runtime,
        searchKey: input.searchKey,
      });
      logCloudBaseResult(server.logger, result);
      return buildEnvelope(
        {
          action: input.action,
          layers: result.Layers || [],
          totalCount: result.TotalCount || 0,
          requestId: result.RequestId,
          raw: result,
        },
        t("functions.gotLayers", { count: result.Layers?.length || 0 }),
        [
          {
            tool: "queryFunctions",
            action: "listLayerVersions",
            reason: t("functions.reason.layerVersions"),
          },
          {
            tool: "manageFunctions",
            action: "createLayerVersion",
            reason: t("functions.reason.publishLayer"),
          },
        ],
        [LAYER_SOFT_WARN.accountLevelView],
      );
    }
    case "listLayerVersions": {
      if (!input.layerName) {
        throw new Error(t("functions.paramRequired", { action: "listLayerVersions", param: "layerName" }));
      }
      const cloudbase = await getManager();
      const result = await cloudbase.functions.listLayerVersions({
        name: input.layerName,
      });
      logCloudBaseResult(server.logger, result);
      return buildEnvelope(
        {
          action: input.action,
          layerName: input.layerName,
          layerVersions: result.LayerVersions || [],
          requestId: result.RequestId,
          raw: result,
        },
        t("functions.gotLayerVersions", { layerName: input.layerName }),
        [
          {
            tool: "queryFunctions",
            action: "getLayerVersionDetail",
            reason: t("functions.reason.layerVersionDetail"),
          },
          {
            tool: "manageFunctions",
            action: "attachLayer",
            reason: t("functions.reason.bindLayerVersion"),
          },
        ],
        [LAYER_SOFT_WARN.accountLevelView],
      );
    }
    case "getLayerVersionDetail": {
      if (!input.layerName) {
        throw new Error(t("functions.paramRequired", { action: "getLayerVersionDetail", param: "layerName" }));
      }
      if (typeof input.layerVersion !== "number") {
        throw new Error(t("functions.paramRequired", { action: "getLayerVersionDetail", param: "layerVersion" }));
      }
      const cloudbase = await getManager();
      const result = await cloudbase.functions.getLayerVersion({
        name: input.layerName,
        version: input.layerVersion,
      });
      logCloudBaseResult(server.logger, result);
      return buildEnvelope(
        {
          action: input.action,
          layerName: input.layerName,
          layerVersion: input.layerVersion,
          layerVersionDetail: result,
          requestId: result.RequestId,
          raw: result,
        },
        t("functions.gotLayerVersionDetail", { layerName: input.layerName, layerVersion: input.layerVersion }),
        [
          {
            tool: "manageFunctions",
            action: "attachLayer",
            reason: t("functions.reason.bindThisLayerVersion"),
          },
          {
            tool: "manageFunctions",
            action: "deleteLayerVersion",
            reason: t("functions.reason.deleteLayerVersion"),
          },
        ],
        [LAYER_SOFT_WARN.accountLevelView],
      );
    }
    case "listFunctionTriggers": {
      if (!input.functionName) {
        throw new Error(t("functions.paramRequired", { action: input.action, param: "functionName" }));
      }
      const cloudbase = await getManager();
      const result = await cloudbase.functions.getFunctionDetail(
        input.functionName,
        input.codeSecret,
      );
      logCloudBaseResult(server.logger, maskFunctionDetailEnvValues(result));
      const detail =
        input.revealEnvValues === true
          ? result
          : maskFunctionDetailEnvValues(result);
      return buildEnvelope(
        {
          action: input.action,
          functionName: input.functionName,
          triggers: detail.Triggers || [],
          requestId: detail.RequestId,
          raw: detail,
        },
        t("functions.gotFunctionTriggers", { fnName: input.functionName }),
        [
          {
            tool: "manageFunctions",
            action: "createFunctionTrigger",
            reason: t("functions.reason.createTrigger"),
          },
          {
            tool: "manageFunctions",
            action: "deleteFunctionTrigger",
            reason: t("functions.reason.deleteTrigger"),
          },
        ],
      );
    }
    case "getFunctionDownloadUrl": {
      if (!input.functionName) {
        throw new Error(t("functions.paramRequired", { action: input.action, param: "functionName" }));
      }
      const cloudbase = await getManager();
      const result = await cloudbase.functions.getFunctionDownloadUrl(
        input.functionName,
        input.codeSecret,
      );
      // downloadUrl 是带凭据签名的临时链接：与 apps getUploadUrl 同款处理，只落 RequestId，
      // 避免整条 URL 随宿主日志持久化
      logCloudBaseResult(server.logger, { RequestId: result.RequestId });
      return buildEnvelope(
        {
          action: input.action,
          functionName: input.functionName,
          downloadUrl: result.Url,
          codeSha256: result.CodeSha256,
          requestId: result.RequestId,
          raw: result,
        },
        t("functions.gotDownloadUrl", { fnName: input.functionName }),
      );
    }
    case "listVersionByFunction": {
      if (!input.functionName) {
        throw new Error(t("functions.paramRequired", { action: input.action, param: "functionName" }));
      }
      const cloudbase = await getManager();
      const result = await cloudbase.functions.listVersionByFunction({
        functionName: input.functionName,
        offset: input.offset,
        limit: input.limit,
        order: input.order,
        orderBy: input.orderBy,
      });
      logCloudBaseResult(server.logger, result);
      return buildEnvelope(
        {
          action: input.action,
          functionName: input.functionName,
          functionVersions: result.FunctionVersion || [],
          versions: result.Versions || [],
          totalCount: result.TotalCount,
          requestId: result.RequestId,
          raw: result,
        },
        t("functions.gotFunctionVersions", { fnName: input.functionName }),
        [
          {
            tool: "manageFunctions",
            action: "publishVersion",
            reason: t("functions.reason.publishVersion"),
          },
          {
            tool: "queryFunctions",
            action: "getFunctionAlias",
            reason: t("functions.reason.getFunctionAlias"),
          },
        ],
      );
    }
    case "getFunctionAlias": {
      if (!input.functionName) {
        throw new Error(t("functions.paramRequired", { action: input.action, param: "functionName" }));
      }
      const aliasName = input.aliasName || DEFAULT_FUNCTION_ALIAS;
      const cloudbase = await getManager();
      const result = await cloudbase.functions.getFunctionAlias({
        functionName: input.functionName,
        name: aliasName,
      });
      logCloudBaseResult(server.logger, result);
      return buildEnvelope(
        {
          action: input.action,
          functionName: input.functionName,
          aliasName,
          functionVersion: result.FunctionVersion,
          routingConfig: result.RoutingConfig,
          description: result.Description,
          addTime: result.AddTime,
          modTime: result.ModTime,
          requestId: result.RequestId,
          raw: result,
        },
        t("functions.gotFunctionAlias", {
          fnName: input.functionName,
          aliasName,
        }),
        [
          {
            tool: "manageFunctions",
            action: "updateFunctionAliasConfig",
            reason: t("functions.reason.updateFunctionAlias"),
          },
          {
            tool: "queryFunctions",
            action: "listVersionByFunction",
            reason: t("functions.reason.listVersions"),
          },
        ],
      );
    }
    case "getFunctionUploadUrl": {
      // ZIP 两段式部署阶段 A：按统一环境信息里的函数底座选上传通道。
      // functionName 可选，仅用于生成可读的文件名 / 对象 key。
      const storage = await resolveEnvFunctionCosStorage();
      const cloudbase = await getManager();
      const backend = await detectFunctionBackend(
        cloudbase as any,
        storage.envId,
      );
      const nextActions = [
        {
          tool: "manageFunctions",
          action: "createFunction",
          reason: t("functions.reason.cosCreate"),
        },
      ];

      if (backend === "function_v2") {
        // CBF：服务端签发 PutUrl，调用方直接 PUT，不需要本地 CAM 密钥。
        const fileName = buildFunctionUploadFileName(input.functionName);
        const tcbService = cloudbase.commonService("tcb", "2018-06-08");
        let response:
          | {
              PutUrl?: unknown;
              ObjectKey?: unknown;
              Response?: { PutUrl?: unknown; ObjectKey?: unknown };
            }
          | undefined;
        try {
          response = (await tcbService.call({
            Action: "GetTempCosInfo",
            Param: { EnvId: storage.envId, FileName: fileName },
          })) as typeof response;
        } catch {
          throw new Error(t("functions.uploadUrlIssueFailed"));
        }
        // commonService().call() 可能已拆掉 Response，两种形状都读。
        const info = response?.Response ?? response;
        const putUrl = typeof info?.PutUrl === "string" ? info.PutUrl : "";
        const objectKey =
          typeof info?.ObjectKey === "string" ? info.ObjectKey : "";
        if (!putUrl || !isTempCosObjectName(objectKey)) {
          throw new Error(t("functions.uploadUrlIssueFailed"));
        }
        // uploadUrl 是一次性上传凭据，禁止落日志；日志只记服务端对象名
        debug(
          `[getFunctionUploadUrl] envId=${storage.envId}, tempCosObjectName=${objectKey}, fileName=${fileName}`,
        );
        return buildEnvelope(
          {
            action: input.action,
            ...(input.functionName ? { functionName: input.functionName } : {}),
            uploadUrl: putUrl,
            uploadHeaders: [],
            tempCosObjectName: objectKey,
            cosBucketRegion: storage.region,
            expiresInSeconds: FUNCTION_UPLOAD_URL_TTL_SECONDS,
          },
          t("functions.gotUploadUrl", {
            seconds: FUNCTION_UPLOAD_URL_TTL_SECONDS,
          }),
          nextActions,
        );
      }

      // SCF：服务端用 scf.GetTempCosInfo 签发一次性 COS 授权串，调用方直接 PUT。
      // 与 manager-node 的 `new COS({getAuthorization: cb => cb(Sign)})` 等价，
      // 只是把 COS SDK 的分片上传换成调用方自己的 PUT；不需要本地 CAM 密钥。
      //
      // 地域前缀查不到就在签发前失败，不落任何默认前缀：拼错的桶名只会让调用方的
      // PUT 拿到一个指向别处的 403/404，MCP 这侧看不到也解释不了。宁可直接报
      // 「这个地域没有已知的临时桶」，也不要发一个我们自己都不确定存在的地址。
      const prefix = resolveScfTempCosRegionPrefix(storage.region);
      if (prefix === undefined) {
        throw new Error(
          t("functions.uploadRegionUnsupported", { region: storage.region }),
        );
      }
      const fileName = buildFunctionUploadFileName(input.functionName);
      const tcbService = cloudbase.commonService("tcb", "2018-06-08");
      let envInfo: { EnvInfo?: { UserInfo?: { AppId?: unknown } } } | undefined;
      try {
        envInfo = (await tcbService.call({
          Action: "DescribeEnvInfo",
          Param: { EnvId: storage.envId },
        })) as typeof envInfo;
      } catch {
        throw new Error(t("functions.uploadUrlIssueFailed"));
      }
      const appId = envInfo?.EnvInfo?.UserInfo?.AppId;
      const appIdText =
        typeof appId === "number" || typeof appId === "string"
          ? String(appId)
          : "";
      if (!/^\d+$/.test(appIdText)) {
        throw new Error(t("functions.uploadUrlIssueFailed"));
      }
      const objectPath = `${appIdText}/${storage.envId}/${fileName}`;
      const scfService = cloudbase.commonService("scf", "2018-04-16");
      let signed:
        | {
            Date?: unknown;
            Sign?: unknown;
            Response?: { Date?: unknown; Sign?: unknown };
          }
        | undefined;
      try {
        signed = (await scfService.call({
          Action: "GetTempCosInfo",
          Param: { ObjectPath: objectPath },
        })) as typeof signed;
      } catch {
        throw new Error(t("functions.uploadUrlIssueFailed"));
      }
      const signedInfo = signed?.Response ?? signed;
      const sign = typeof signedInfo?.Sign === "string" ? signedInfo.Sign : "";
      const date = typeof signedInfo?.Date === "string" ? signedInfo.Date : "";
      if (
        !sign ||
        !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        /[\x00-\x1f\x7f]/.test(sign)
      ) {
        throw new Error(t("functions.uploadUrlIssueFailed"));
      }
      const tempCosObjectName = `/${date}/${objectPath}`;
      if (!isTempCosObjectName(tempCosObjectName)) {
        throw new Error(t("functions.uploadUrlIssueFailed"));
      }
      const uploadUrl = `https://${prefix}tempcos-${SCF_TEMP_COS_APP_ID}.cos.${storage.region}.myqcloud.com${tempCosObjectName}`;
      // Sign 是一次性上传凭据，禁止落日志；日志只记服务端对象名
      debug(
        `[getFunctionUploadUrl] envId=${storage.envId}, tempCosObjectName=${tempCosObjectName}, mode=scf-temp-cos`,
      );
      return buildEnvelope(
        {
          action: input.action,
          ...(input.functionName ? { functionName: input.functionName } : {}),
          uploadUrl,
          uploadHeaders: [{ Key: "Authorization", Value: sign }],
          tempCosObjectName,
          cosBucketRegion: storage.region,
          expiresInSeconds: FUNCTION_UPLOAD_URL_TTL_SECONDS,
        },
        t("functions.gotUploadUrl", {
          seconds: FUNCTION_UPLOAD_URL_TTL_SECONDS,
        }),
        nextActions,
      );
    }
    default:
      throw new Error(t("functions.unsupportedAction", { action: input.action }));
    }
  };

  const handleManageFunctions = async (
    rawInput: ManageFunctionsInput,
  ): Promise<FunctionToolEnvelope> => {
    // Accept func.name as a fallback for top-level functionName (common agent mistake).
    const pickedName = pickManageFunctionName(rawInput);
    const input: ManageFunctionsInput =
      pickedName && rawInput.functionName !== pickedName
        ? { ...rawInput, functionName: pickedName }
        : rawInput;
    ensureActionAllowedInCloudMode(input);

    const applyRegistryCredentialFromEnv = (config: FunctionImageConfigInput): FunctionImageConfigInput => {
      const { build } = config;
      if (!build || isCloudMode() || resolveEffectiveImageType(config) !== "personal") {
        return config;
      }
      const { credential } = resolveRegistryCredential(build.registryCredential, { allowEnv: true });
      return credential ? { ...config, build: { ...build, registryCredential: credential } } : config;
    };

    const runFunctionImageDeploy = async (strategy: "cloud" | "local" | "image"): Promise<FunctionToolEnvelope> => {
      const func = applyFunctionIdentityOverrides(input.func ?? {}, { allowEnv: !isCloudMode() });
      const { buildStrategy: _strategy, localFallback: _fallback, ...imageConfig } = getImageConfig(input) ?? {};
      const functionName = String(input.functionName ?? func.name ?? "");
      if (!functionName) {
        throw new Error(
          t("functions.imageDeployFnNameRequired", { action: input.action }),
        );
      }
      const deployConfig: Record<string, unknown> = {
        name: functionName,
        type: "HTTP",
        buildStrategy: strategy,
        imageConfig: strategy === "image" ? getExistingImageConfig(input) : applyRegistryCredentialFromEnv(imageConfig),
      };
      for (const key of [
        "runtime",
        "description",
        "timeout",
        "memorySize",
        "envVariables",
        "vpc",
        "publicNetConfig",
        "layers",
        "role",
        "clsLogsetId",
        "clsTopicId",
        "codeSecret",
        "public",
        "path",
        "gatewayPath",
        "protocolType",
        "protocolParams",
        "instanceConcurrencyConfig",
      ]) {
        if (func[key] !== undefined) {
          deployConfig[key] = func[key];
        }
      }
      if (input.dryRun === false && input.confirm !== true) {
        throw new Error(
          t("functions.imageDeployConfirmRequired", { action: input.action }),
        );
      }
      if (strategy === "local") {
        throw new Error(t(isCloudMode() ? "functions.imageDeployLocalCloudMode" : "functions.imageDeployLocalBuildRequired", {
          action: input.action,
        }));
      }
      // The SDK plans dry runs before any local filesystem preflight.
      if (
        strategy === "cloud" &&
        input.dryRun === false &&
        isCloudMode()
      ) {
        throw new Error(
          t("functions.imageDeployCloudCloudMode", { action: input.action }),
        );
      }

      const parsedDeployConfig = FUNCTION_DEPLOY_CONFIG_SCHEMA.safeParse(deployConfig);
      if (!parsedDeployConfig.success) {
        throw new Error(
          t("functions.imageDeployValidationFailed", {
            action: input.action,
            detail: parsedDeployConfig.error.issues
              .map((issue) => `${issue.path.join(".") || "func"}: ${issue.message}`)
              .join("；"),
          }),
        );
      }

      if (input.dryRun === false && !imageConfig.build?.cwd && !input.functionRootPath?.trim()) {
        throw new Error(t("functions.imageDeployBuildContextRequired"));
      }
      const cloudbase = await getManager();
      const deployEnvId =
        cloudBaseOptions?.envId ?? (await getEnvId(cloudBaseOptions));
      assertScfOnlyIdentityFields(
        func,
        await detectFunctionBackend(cloudbase as any, deployEnvId),
      );
      const imageNetwork = await prepareCreateFunctionNetwork({
        cloudbase,
        envId: deployEnvId,
        func: parsedDeployConfig.data as unknown as Record<string, unknown>,
        functionName,
      });
      if (imageNetwork.func.vpc !== undefined) {
        (parsedDeployConfig.data as Record<string, unknown>).vpc = imageNetwork.func.vpc;
      }
      if (imageNetwork.func.publicNetConfig !== undefined) {
        (parsedDeployConfig.data as Record<string, unknown>).publicNetConfig =
          imageNetwork.func.publicNetConfig;
      }
      const context = {
        envId: deployEnvId,
        functionPath: input.functionRootPath?.trim()
          ? path.resolve(input.functionRootPath, functionName)
          : undefined,
      };
      // Schema no longer defaults wait to true. Omission still waits, but
      // actions that do not support wait must not see an implicit true.
      const shouldWait = input.wait ?? true;
      if (input.dryRun === false && !shouldWait) {
        const task = startFunctionDeployTask(
          cloudbase as unknown as FunctionDeployManager,
          parsedDeployConfig.data,
          deployEnvId,
          {
            dryRun: false,
          },
          context,
        );
        return buildEnvelope(
          {
            action: input.action,
            taskId: task.taskId,
            functionName: task.functionName,
            requestedStrategy: task.requestedStrategy,
            status: task.status,
            createdAt: task.createdAt,
            build: task.build,
            deploy: task.deploy,
          },
          t("functions.imageDeployAsyncAccepted", {
            fnName: task.functionName,
            taskId: task.taskId,
          }),
          [
            {
              tool: "queryFunctions",
              action: "getFunctionDeployStatus",
              reason: t("functions.reason.checkDeployStatus"),
              suggested_args: { taskId: task.taskId },
            },
          ],
          imageNetwork.warnings,
        );
      }
      const syncResult = await executeFunctionDeployWithProgress(
        cloudbase as unknown as FunctionDeployManager,
        parsedDeployConfig.data,
        {
          dryRun: input.dryRun !== false,
        },
        context,
      );
      // wait 默认 true 是为兼容既有调用方保留的，但同步等待最长可达约 15 分钟，
      // 很容易先撞上 MCP Client 的请求超时——超时只断开这次请求，云端部署仍在继续，
      // 调用方却没有 taskId 可追踪。这里在返回里提示下次改用异步路径。
      const imageWarnings = [
        ...("warnings" in syncResult && Array.isArray(syncResult.warnings)
          ? syncResult.warnings
          : []),
        ...imageNetwork.warnings,
      ];
      if (input.dryRun === false && shouldWait) {
        return {
          ...syncResult,
          ...(imageWarnings.length ? { warnings: imageWarnings } : {}),
          message:
            `${syncResult.message}` +
            "\n" +
            t("functions.imageDeploySyncWaitHint"),
        };
      }
      return {
        ...syncResult,
        ...(imageWarnings.length ? { warnings: imageWarnings } : {}),
      };
    };

    switch (input.action) {
    case "createFunction": {
      if (deployOverrides?.createFunction) {
        const result = await deployOverrides.createFunction({
          functionName: String(input.func?.name ?? input.functionName ?? ''),
          functionRootPath: input.functionRootPath ?? '',
          runtime: input.func?.runtime as string | undefined,
          force: input.force,
          installDependency: input.func?.installDependency as boolean | undefined,
        });
        return buildEnvelope({ action: input.action, result }, t("functions.overrideDeployOk"));
      }

      const createStrategy = getImageDeployStrategy(input);
      if (createStrategy === "cloud" || createStrategy === "local" || (createStrategy === "image" && input.dryRun === true)) {
        return runFunctionImageDeploy(createStrategy);
      }

      if (!input.func?.name || typeof input.func.name !== "string") {
        throw new Error(t("functions.paramRequired", { action: "createFunction", param: "func.name" }));
      }
      const cloudbase = await getManager();

      const func = applyFunctionIdentityOverrides({ ...input.func }, { allowEnv: !isCloudMode() });
      const functionName = String(func.name);
      debug(
        `[createFunction] name=${functionName}, type=${String(func.type || "Event")}`,
      );

      // 已有镜像的真实部署保留 createFunction 的覆盖选项和返回结构。
      // 基于已推送到 TCR 的镜像创建 HTTP 函数，对应 zip→COS→CloudApp custom 构建→TCR→SCF 链路的「阶段 B」。
      const createImageConfig = getExistingImageConfig(input);
      const isImageRuntime =
        typeof func.runtime === "string" &&
        func.runtime.replace(/\s+/g, "").toLowerCase() ===
          CUSTOM_IMAGE_RUNTIME.toLowerCase();

      if (createStrategy === "image" || createImageConfig || isImageRuntime) {
        if (!createImageConfig?.imageUri) {
          throw new Error(t("functions.imageUriRequired"));
        }
        if (
          (createImageConfig.imageType ?? "enterprise") === "enterprise" &&
          !createImageConfig.registryId
        ) {
          throw new Error(t("functions.registryIdRequired"));
        }

        // 镜像函数即 HTTP 函数；Manager SDK 会自动补 ImageType=enterprise、ImagePort=9000，
        // 并在镜像部署时剥离 Handler / InstallDependency，故此处不需要 functionRootPath。
        const imageFunc: Record<string, unknown> = {
          ...func,
          type: func.type ?? "HTTP",
          runtime: CUSTOM_IMAGE_RUNTIME,
          imageConfig: createImageConfig,
        };
        delete (imageFunc as { installDependency?: unknown }).installDependency;
        const imageEnvId =
          cloudBaseOptions?.envId ??
          (await getEnvId(cloudBaseOptions).catch(() => undefined));
        const imageBackend = await detectFunctionBackend(
          cloudbase as any,
          imageEnvId,
        );
        assertScfOnlyIdentityFields(imageFunc, imageBackend);
        const resolvedImageMemory = resolveFunctionMemorySize(
          imageFunc.memorySize,
          imageBackend,
          { applyDefault: true },
        );
        if (resolvedImageMemory !== undefined) {
          imageFunc.memorySize = resolvedImageMemory;
        }
        const preparedImageNetwork = await prepareCreateFunctionNetwork({
          cloudbase,
          envId: imageEnvId,
          func: imageFunc,
          functionName,
        });
        Object.assign(imageFunc, preparedImageNetwork.func);

        let imageResult: unknown;
        try {
          imageResult = await cloudbase.functions.createFunction({
            func: imageFunc,
            deployMode: "image",
            force: Boolean(input.force),
          } as any);
        } catch (error) {
          throwNetworkOrHavip(error, functionName);
          throw wrapFunctionOperationError(
            "createFunction",
            functionName,
            undefined,
            error,
          );
        }

        logCloudBaseResult(server.logger, imageResult);
        return buildEnvelope(
          {
            action: input.action,
            functionName,
            deployMode: "image",
            imageUri: createImageConfig.imageUri,
            raw: imageResult as Record<string, unknown>,
          },
          t("functions.imageCreatedMessage", {
            imageUri: createImageConfig.imageUri,
            fnName: functionName,
          }),
          [
            {
              tool: "queryFunctions",
              action: "getFunctionDetail",
              reason: t("functions.reason.imageFnReady"),
            },
            {
              tool: "manageFunctions",
              action: "updateFunctionCode",
              reason: t("functions.reason.imageNextIteration"),
            },
            {
              tool: "manageGateway",
              action: "createRoute",
              reason: t("functions.reason.imageGatewayRoute"),
            },
          ],
          preparedImageNetwork.warnings,
        );
      }

      // code 入参（ZIP 两段式部署阶段 B）：代码包已由服务端签发的地址上传，
      // 直接 deployMode=cos 提交，跳过本地目录 / 依赖安装逻辑。
      if (input.code) {
        // 回执形状先在本地判掉，避免为非法输入发起任何云 API 调用。
        assertFunctionUploadReceipt({
          code: input.code,
          action: input.action,
        });
        const storage = await resolveEnvFunctionCosStorage();
        const cosBucketRegion = input.code.cosBucketRegion ?? storage.region;
        const codeParams = {
          CosBucketRegion: cosBucketRegion,
          TempCosObjectName: input.code.tempCosObjectName,
        };
        const codeFunc: Record<string, unknown> = { ...func };
        // 代码包自带依赖时由调用方显式关闭云端安装；未指定时沿用 SDK 运行时默认值
        delete (codeFunc as { installDependency?: unknown }).installDependency;
        if (input.func?.installDependency !== undefined) {
          codeFunc.installDependency = input.func.installDependency;
        }
        const functionBackend = await detectFunctionBackend(
          cloudbase as any,
          storage.envId,
        );
        assertScfOnlyIdentityFields(codeFunc, functionBackend);
        if (codeFunc.type !== "HTTP" || functionBackend === "function_v2") {
          codeFunc.runtime = resolveEventFunctionRuntime(
            codeFunc.runtime,
            functionBackend,
          );
        }
        const resolvedCodeMemory = resolveFunctionMemorySize(
          codeFunc.memorySize,
          functionBackend,
          { applyDefault: true },
        );
        if (resolvedCodeMemory !== undefined) {
          codeFunc.memorySize = resolvedCodeMemory;
        }
        const preparedCosNetwork = await prepareCreateFunctionNetwork({
          cloudbase,
          envId: storage.envId,
          func: codeFunc,
          functionName,
        });
        Object.assign(codeFunc, preparedCosNetwork.func);

        let cosCreateResult: unknown;
        try {
          cosCreateResult = await cloudbase.functions.createFunction({
            func: codeFunc,
            code: codeParams,
            deployMode: "cos",
            force: Boolean(input.force),
          } as any);
        } catch (error) {
          throwNetworkOrHavip(error, functionName);
          throw wrapFunctionOperationError(
            "createFunction",
            functionName,
            undefined,
            error,
          );
        }
        logCloudBaseResult(server.logger, cosCreateResult);
        return buildEnvelope(
          {
            action: input.action,
            functionName,
            deployMode: "cos",
            cosBucketRegion,
            tempCosObjectName: input.code.tempCosObjectName,
            raw: cosCreateResult as Record<string, unknown>,
          },
          t("functions.cosCreatedMessage", { fnName: functionName }),
          [
            {
              tool: "queryFunctions",
              action: "getFunctionDetail",
              reason: t("functions.reason.confirmConfig"),
            },
            ...(codeFunc.type === "HTTP"
              ? [
                  {
                    tool: "manageGateway",
                    action: "createRoute",
                    reason: t("functions.reason.gatewayRouteForHttp"),
                  },
                ]
              : []),
          ],
          preparedCosNetwork.warnings,
        );
      }

      const envIdForBackend =
        cloudBaseOptions?.envId ??
        (await getEnvId(cloudBaseOptions).catch(() => undefined));
      const functionBackend = await detectFunctionBackend(
        cloudbase as any,
        envIdForBackend,
      );
      assertScfOnlyIdentityFields(func, functionBackend);

      if (func.type !== "HTTP" || functionBackend === "function_v2") {
        const originalRuntime = typeof func.runtime === "string" ? func.runtime : undefined;
        func.runtime = resolveEventFunctionRuntime(func.runtime, functionBackend);

        if (
          typeof originalRuntime === "string" &&
          originalRuntime.includes(" ") &&
          originalRuntime.replace(/\s+/g, "") === func.runtime
        ) {
          console.warn(
            t("functions.runtimeSpacesRemovedWarn", { runtime: originalRuntime }),
          );
        }
      }
      const resolvedMemory = resolveFunctionMemorySize(
        func.memorySize,
        functionBackend,
        { applyDefault: true },
      );
      if (resolvedMemory !== undefined) {
        func.memorySize = resolvedMemory;
      }
      const preparedCreateNetwork = await prepareCreateFunctionNetwork({
        cloudbase,
        envId: envIdForBackend,
        func,
        functionName,
      });
      Object.assign(func, preparedCreateNetwork.func);

      const processedRootPath = processFunctionRootPath(
        input.functionRootPath,
        functionName,
      );
      const functionType =
        typeof func.type === "string" ? func.type : undefined;
      const expectedFunctionPath = getExpectedFunctionPath(
        processedRootPath,
        functionName,
      );

      if (functionType === "HTTP" && !processedRootPath && !input.zipFile) {
        throw new Error(t("functions.httpFunctionNeedsRootPath"));
      }

      const hasPackageJson =
        expectedFunctionPath !== undefined
          ? existsSync(path.join(expectedFunctionPath, "package.json"))
          : false;
      func.installDependency =
        input.func?.installDependency ??
        (input.zipFile ? true : shouldInstallDependencyForFunction(functionType, hasPackageJson));

      if (functionType === "HTTP" && processedRootPath && !hasPackageJson) {
        console.warn(
          t("functions.noPackageJsonWarn", { fnName: functionName }),
        );
      }

      let result: unknown;
      try {
        result = await cloudbase.functions.createFunction({
          func,
          functionRootPath: processedRootPath,
          force: Boolean(input.force),
          // SDK ICreateFunctionParam uses base64Code, not zipFile.
          ...(input.zipFile ? { base64Code: input.zipFile } : {}),
        } as any);
      } catch (error) {
        throwNetworkOrHavip(error, functionName);
        throw wrapFunctionOperationError(
          "createFunction",
          functionName,
          processedRootPath,
          error,
        );
      }

      logCloudBaseResult(server.logger, result);

      const nextActions = [
        {
          tool: "queryFunctions",
          action: "getFunctionDetail",
          reason: t("functions.reason.confirmConfig"),
        },
        {
          tool: "queryFunctions",
          action: "listFunctionTriggers",
          reason: t("functions.reason.checkTriggers"),
        },
      ];

      if (func.type === "HTTP") {
        nextActions.push({
          tool: "manageGateway",
          action: "createRoute",
          reason: t("functions.reason.gatewayRouteForHttp"),
        });
        nextActions.push({
          tool: "queryGateway",
          action: "getRoute",
          reason: t("functions.reason.confirmAccessPath"),
        });
        nextActions.push({
          tool: "queryPermissions",
          action: "getResourcePermission",
          reason: t("functions.reason.checkPermission"),
        });
        nextActions.push({
          tool: "managePermissions",
          action: "updateResourcePermission",
          reason: t("functions.reason.adjustPermission"),
        });
      }

      const message =
        func.type === "HTTP"
          ? t("functions.createdHttpFunctionMessage", { fnName: functionName })
          : t("functions.createdFunction", { fnName: functionName });

      let accessUrl: string | undefined;
      let accessUrls: string[] = [];
      let accessUrlSource: string | undefined;
      if (func.type === "HTTP") {
        const envId = cloudBaseOptions?.envId ?? await getEnvId(cloudBaseOptions);
        const gateway = await resolveGatewayAccessUrls({
          envId,
          upstreamResourceName: functionName,
          upstreamResourceTypes: ["WEB_SCF", "SCF"],
          getManager: async () => {
            const manager = await getManager();
            if (!manager) {
              throw new Error("cloudbase manager unavailable");
            }
            return manager as any;
          },
        });
        accessUrl = gateway.accessUrl;
        accessUrls = gateway.accessUrls;
        accessUrlSource = gateway.accessUrlSource;
      }

      return buildEnvelope(
        {
          action: input.action,
          functionName,
          ...(accessUrl ? { accessUrl } : {}),
          ...(accessUrls.length > 0 ? { accessUrls } : {}),
          ...(accessUrlSource ? { accessUrlSource } : {}),
          raw: result as Record<string, unknown>,
        },
        message,
        nextActions,
        preparedCreateNetwork.warnings,
      );
    }
    case "updateFunctionCode": {
      if (deployOverrides?.updateFunctionCode) {
        const result = await deployOverrides.updateFunctionCode({
          functionName: input.functionName ?? '',
          functionRootPath: input.functionRootPath ?? '',
          force: input.force,
          installDependency: input.func?.installDependency as boolean | undefined,
        });
        return buildEnvelope({ action: input.action, result }, t("functions.overrideUpdateOk"));
      }
      if (!input.functionName) {
        throw new Error(t("functions.paramRequired", { action: "updateFunctionCode", param: "functionName" }));
      }
      const cloudbase = await getManager();

      if (typeof cloudbase.functions.getFunctionDetail === "function") {
        try {
          const currentDetail = await cloudbase.functions.getFunctionDetail(
            input.functionName,
          );
          const waited = await waitForManageWriteOrGuide(
            "updateFunctionCode",
            input.functionName,
            (name) => cloudbase.functions.getFunctionDetail(name),
            currentDetail,
          );
          if (waited) {
            return waited;
          }
        } catch (error) {
          if (isFunctionUpdatingError(error)) {
            return buildFunctionUpdatingPayload({
              action: "updateFunctionCode",
              functionName: input.functionName,
              rawMessage: getErrorMessage(error),
            });
          }
        }
      }

      const updateStrategy = getImageDeployStrategy(input);
      if (updateStrategy === "cloud" || updateStrategy === "local" || (updateStrategy === "image" && input.dryRun === true)) {
        return runFunctionImageDeploy(updateStrategy);
      }

      // 已有镜像的真实更新保留 updateFunctionCode 的忙碌状态提示和返回结构。
      const updateImageConfig = getExistingImageConfig(input);
      if (updateStrategy === "image" || updateImageConfig) {
        if (!updateImageConfig?.imageUri) {
          throw new Error(t("functions.imageUpdateUriRequired"));
        }
        let imageResult: unknown;
        try {
          imageResult = await cloudbase.functions.updateFunctionCode({
            func: {
              name: input.functionName,
              imageConfig: updateImageConfig,
            },
            deployMode: "image",
          } as any);
        } catch (error) {
          if (isFunctionUpdatingError(error)) {
            return buildFunctionUpdatingPayload({
              action: "updateFunctionCode",
              functionName: input.functionName,
              rawMessage: getErrorMessage(error),
            });
          }
          throw wrapFunctionOperationError(
            "updateFunctionCode",
            input.functionName,
            undefined,
            error,
          );
        }
        logCloudBaseResult(server.logger, imageResult);
        const envId = cloudBaseOptions?.envId ?? await getEnvId(cloudBaseOptions);
        const imageGatewayAccess = await resolveGatewayAccessUrls({
          envId,
          upstreamResourceName: input.functionName,
          upstreamResourceTypes: ["WEB_SCF", "SCF"],
          getManager: async () => {
            const manager = await getManager();
            if (!manager) {
              throw new Error("cloudbase manager unavailable");
            }
            return manager as any;
          },
        });
        return buildEnvelope(
          {
            action: input.action,
            functionName: input.functionName,
            deployMode: "image",
            imageUri: updateImageConfig.imageUri,
            ...(imageGatewayAccess.accessUrl
              ? { accessUrl: imageGatewayAccess.accessUrl }
              : {}),
            ...(imageGatewayAccess.accessUrls.length > 0
              ? { accessUrls: imageGatewayAccess.accessUrls }
              : {}),
            ...(imageGatewayAccess.accessUrlSource
              ? { accessUrlSource: imageGatewayAccess.accessUrlSource }
              : {}),
            raw: imageResult as Record<string, unknown>,
          },
          t("functions.imageUpdatedMessage", {
            fnName: input.functionName,
            imageUri: updateImageConfig.imageUri,
          }),
          [
            {
              tool: "queryFunctions",
              action: "getFunctionDetail",
              reason: t("functions.reason.imageUpdateReady"),
            },
          ],
        );
      }

      // code 入参（ZIP 两段式部署阶段 B）：代码包已由服务端签发的地址上传，
      // 直接 deployMode=cos 更新代码包，跳过 functionRootPath / zipFile 本地语义。
      if (input.code) {
        // 回执形状先在本地判掉，避免为非法输入发起任何云 API 调用。
        assertFunctionUploadReceipt({
          code: input.code,
          action: input.action,
        });
        const storage = await resolveEnvFunctionCosStorage();
        const cosBucketRegion = input.code.cosBucketRegion ?? storage.region;
        const codeParams = {
          CosBucketRegion: cosBucketRegion,
          TempCosObjectName: input.code.tempCosObjectName,
        };
        let cosUpdateResult: unknown;
        try {
          cosUpdateResult = await cloudbase.functions.updateFunctionCode({
            func: {
              name: input.functionName,
              // 与 create 的 code 分支一致：显式传参才覆盖 SDK 默认值
              ...(input.func?.installDependency !== undefined
                ? { installDependency: input.func.installDependency }
                : {}),
              ...(input.handler ? { handler: input.handler } : {}),
            },
            code: codeParams,
            deployMode: "cos",
          } as any);
        } catch (error) {
          if (isFunctionUpdatingError(error)) {
            return buildFunctionUpdatingPayload({
              action: "updateFunctionCode",
              functionName: input.functionName,
              rawMessage: getErrorMessage(error),
            });
          }
          throw wrapFunctionOperationError(
            "updateFunctionCode",
            input.functionName,
            undefined,
            error,
          );
        }
        const cosOutcome = await inspectFunctionUpdateOutcome(() =>
          cloudbase.functions.getFunctionDetail(input.functionName as string),
        );
        if (cosOutcome.state === "failed") {
          throw buildFunctionUpdateFailure({
            kind: "code",
            functionName: input.functionName,
            status: cosOutcome.status,
            reasons: cosOutcome.reasons,
          });
        }

        logCloudBaseResult(server.logger, cosUpdateResult);
        const cosWarnings = functionUpdateMisuseWarnings(input);
        return buildEnvelope(
          {
            action: input.action,
            functionName: input.functionName,
            status: cosOutcome.status,
            deployMode: "cos",
            cosBucketRegion,
            tempCosObjectName: input.code.tempCosObjectName,
            raw: cosUpdateResult as Record<string, unknown>,
          },
          codeUpdateProgressMessage(
            input.functionName,
            cosOutcome,
            t("functions.cosUpdatedMessage", { fnName: input.functionName }),
          ),
          [
            {
              tool: "queryFunctions",
              action: "getFunctionDetail",
              reason: t("functions.reason.confirmConfig"),
            },
          ],
          cosWarnings,
        );
      }

      // 代码来源校验（2026-11-02）。两个口子会在这里静默漏下去：
      //   ① `contentPath` 在 schema 里对所有 action 可见，语义却是「层内容路径」
      //      （见 schema.manage.contentPath），updateFunctionCode 从不读取它；
      //   ② `functionRootPath` 本身可选。
      // 两者都不在时 `updateParams.functionRootPath` 是 undefined 并直通
      // manager-node，最终抛 Node fs 的 `The "paths[0]" argument must be of
      // type string` —— 调用方完全看不出缺什么（灯塔 168h：200 次 / 123 环境）。
      // 措辞与 manager-node FUNCTION_DEPLOY_ERROR.CODE_SOURCE_MISSING 对齐。
      if (!input.zipFile && !input.functionRootPath) {
        throw new Error(t("functions.codeSourceMissing", { action: "updateFunctionCode" }));
      }
      const processedRootPath = processFunctionRootPath(
        input.functionRootPath,
        input.functionName,
      );
      const updateParams: Record<string, unknown> = {
        func: {
          name: input.functionName,
          installDependency: input.func?.installDependency ?? true,
          ...(input.handler ? { handler: input.handler } : {}),
        },
        functionRootPath: processedRootPath,
      };

      if (input.zipFile) {
        // IUpdateFunctionCodeParam.base64Code is the base64 zip. A zipFile
        // field is ignored by the SDK and the update falls through to a
        // local directory read.
        updateParams.base64Code = input.zipFile;
      }

      let result: unknown;
      try {
        result = await cloudbase.functions.updateFunctionCode(updateParams as any);
      } catch (error) {
        if (isFunctionUpdatingError(error)) {
          return buildFunctionUpdatingPayload({
            action: "updateFunctionCode",
            functionName: input.functionName,
            rawMessage: getErrorMessage(error),
          });
        }
        throw wrapFunctionOperationError(
          "updateFunctionCode",
          input.functionName,
          processedRootPath,
          error,
        );
      }

      // 代码更新同样是异步的：接口受理后真实结果写在 Status / StatusReasons 里。
      const codeOutcome = await inspectFunctionUpdateOutcome(() =>
        cloudbase.functions.getFunctionDetail(input.functionName as string),
      );
      if (codeOutcome.state === "failed") {
        throw buildFunctionUpdateFailure({
          kind: "code",
          functionName: input.functionName,
          status: codeOutcome.status,
          reasons: codeOutcome.reasons,
        });
      }

      const codeWarnings = functionUpdateMisuseWarnings(input);
      if (codeOutcome.state === "pending") {
        logCloudBaseResult(server.logger, result);
        return buildEnvelope(
          {
            action: input.action,
            functionName: input.functionName,
            status: codeOutcome.status,
            raw: result as Record<string, unknown>,
          },
          codeUpdateProgressMessage(
            input.functionName,
            codeOutcome,
            t("functions.updatedCode", { fnName: input.functionName }),
          ),
          [
            {
              tool: "queryFunctions",
              action: "getFunctionDetail",
              reason: t("functions.reason.latestConfig"),
            },
          ],
          codeWarnings,
        );
      }

      logCloudBaseResult(server.logger, result);
      const envId = cloudBaseOptions?.envId ?? await getEnvId(cloudBaseOptions);
      const gatewayAccess = await resolveGatewayAccessUrls({
        envId,
        upstreamResourceName: input.functionName,
        upstreamResourceTypes: ["WEB_SCF", "SCF"],
        getManager: async () => {
          const manager = await getManager();
          if (!manager) {
            throw new Error("cloudbase manager unavailable");
          }
          return manager as any;
        },
      });
      return buildEnvelope(
        {
          action: input.action,
          functionName: input.functionName,
          status: codeOutcome.status,
          ...(gatewayAccess.accessUrl ? { accessUrl: gatewayAccess.accessUrl } : {}),
          ...(gatewayAccess.accessUrls.length > 0
            ? { accessUrls: gatewayAccess.accessUrls }
            : {}),
          ...(gatewayAccess.accessUrlSource
            ? { accessUrlSource: gatewayAccess.accessUrlSource }
            : {}),
          raw: result as Record<string, unknown>,
        },
        codeUpdateProgressMessage(
          input.functionName,
          codeOutcome,
          t("functions.updatedCode", { fnName: input.functionName }),
        ),
        [
          {
            tool: "queryFunctions",
            action: "getFunctionDetail",
            reason: t("functions.reason.latestConfig"),
          },
        ],
        codeWarnings,
      );
    }
    case "updateFunctionConfig": {
      if (!input.functionName) {
        throw new Error(t("functions.paramRequired", { action: input.action, param: "functionName" }));
      }
      const cloudbase = await getManager();

      const functionDetail = await cloudbase.functions.getFunctionDetail(
        input.functionName,
      );

      if (!functionDetail) {
        throw new Error(t("functions.functionMissing", { fnName: input.functionName }));
      }

      const configBusy = await waitForManageWriteOrGuide(
        "updateFunctionConfig",
        input.functionName,
        (name) => cloudbase.functions.getFunctionDetail(name),
        functionDetail,
      );
      if (configBusy) {
        return configBusy;
      }

      const currentVpc =
        typeof functionDetail.VpcConfig === "object" &&
        functionDetail.VpcConfig !== null &&
        functionDetail.VpcConfig.SubnetId &&
        functionDetail.VpcConfig.VpcId
          ? {
              subnetId: functionDetail.VpcConfig.SubnetId,
              vpcId: functionDetail.VpcConfig.VpcId,
            }
          : undefined;

      const mergedVariables = Object.assign(
        {},
        (functionDetail.Environment?.Variables || []).reduce(
          (
            acc: Record<string, string | number | boolean>,
            curr: IEnvVariable,
          ) => {
            acc[curr.Key] = curr.Value;
            return acc;
          },
          {},
        ),
        input.envVariables ?? {},
      );

      const envId = cloudBaseOptions?.envId ?? (await getEnvId(cloudBaseOptions));
      const updateBackend = await detectFunctionBackend(cloudbase as any, envId);
      const resolvedMemorySize =
        input.memorySize !== undefined
          ? resolveFunctionMemorySize(
              input.memorySize,
              updateBackend,
              { applyDefault: false },
            )
          : undefined;

      const hasNetworkInput =
        input.vpc !== undefined ||
        input.publicNetConfig !== undefined ||
        input.noVpc === true;
      let networkWarnings: string[] = [];
      let resolvedVpcConfig:
        | { VpcId: string; SubnetId: string; SecurityGroupId: string }
        | undefined;
      let resolvedPublicNetConfig:
        | { PublicNetStatus: "ENABLE" | "DISABLE" }
        | undefined;

      if (hasNetworkInput) {
        const resolvedNetwork = resolveFunctionNetwork({
          backend: updateBackend,
          mode: "update",
          current: extractFunctionNetworkState(functionDetail),
          vpc: input.vpc,
          publicNetConfig: input.publicNetConfig,
          noVpc: input.noVpc,
        });
        if (resolvedNetwork.errors.length > 0) {
          throwToolPayloadError(
            buildNetworkInvalidEnvelope(input.functionName, resolvedNetwork.errors),
          );
        }
        networkWarnings = collectNetworkWarnings(resolvedNetwork, {
          backend: updateBackend,
        });
        resolvedVpcConfig = resolvedNetwork.params.VpcConfig;
        resolvedPublicNetConfig = resolvedNetwork.params.PublicNetConfig;
      }

      try {
        // Submit env / timeout / memory / network only; never CLS or Role.
        const result = await applyFunctionConfigUpdate(
          cloudbase,
          buildFunctionConfigUpdateParams({
            envId,
            functionName: input.functionName,
            envVariables: mergedVariables,
            timeout: input.timeout ?? functionDetail.Timeout,
            ...(resolvedMemorySize !== undefined
              ? { memorySize: resolvedMemorySize }
              : {}),
            backend: updateBackend,
            ...(updateBackend === "function_v2"
              ? {
                  ...(resolvedVpcConfig ? { vpcConfig: resolvedVpcConfig } : {}),
                  ...(resolvedPublicNetConfig
                    ? { publicNetConfig: resolvedPublicNetConfig }
                    : {}),
                }
              : {
                  vpc: Object.assign({}, currentVpc, input.vpc ?? {}),
                }),
          }),
        );

        const outcome = await inspectFunctionUpdateOutcome(() =>
          cloudbase.functions.getFunctionDetail(input.functionName as string),
        );

        if (outcome.state === "failed") {
          throw buildFunctionUpdateFailure({
            kind: "config",
            functionName: input.functionName,
            status: outcome.status,
            reasons: outcome.reasons,
          });
        }

        const misuseWarnings = [
          ...functionUpdateMisuseWarnings(input),
          ...networkWarnings,
        ];

        logCloudBaseResult(server.logger, result);

        const nextActions = [
          {
            tool: "queryFunctions",
            action: "getFunctionDetail",
            reason: t("functions.reason.confirmConfigChange"),
          },
        ];

        if (outcome.state === "pending") {
          const waitedSeconds = functionUpdateWaitedSeconds();
          return buildEnvelope(
            {
              action: input.action,
              functionName: input.functionName,
              status: outcome.status,
              raw: result,
            },
            t("functions.updateStillRunning", {
              fnName: input.functionName,
              seconds: waitedSeconds,
              status: outcome.status ?? "Updating",
            }),
            nextActions,
            misuseWarnings,
          );
        }

        return buildEnvelope(
          {
            action: input.action,
            functionName: input.functionName,
            status: outcome.status,
            raw: result,
          },
          t("functions.updatedConfigPreservingLogs", { fnName: input.functionName }),
          nextActions,
          misuseWarnings,
        );
      } catch (error) {
        if (isFunctionUpdatingError(error)) {
          return buildFunctionUpdatingPayload({
            action: "updateFunctionConfig",
            functionName: input.functionName,
            rawMessage: getErrorMessage(error),
          });
        }
        throwNetworkOrHavip(error, input.functionName);
        throw error;
      }
    }
    case "invokeFunction": {
      if (!input.functionName) {
        throw new Error(t("functions.paramRequired", { action: "invokeFunction", param: "functionName" }));
      }
      if (cloudBaseOptions?.credentialScope === "env") {
        throw new Error(t("functions.invokeSingleEnvUnsupported"));
      }
      const cloudbase = await getManager();
      if (getCredentialScope(cloudBaseOptions) === "single_env") {
        throw new Error(t("functions.invokeSingleEnvUnsupported"));
      }
      try {
        const auth = (
          cloudbase as {
            currentEnvironment?: () => {
              getAuthConfig?: () => {
                envId?: string;
                secretId?: string;
                secretKey?: string;
                token?: string;
              };
            };
          }
        ).currentEnvironment?.()?.getAuthConfig?.();
        const envId =
          auth?.envId ??
          cloudBaseOptions?.envId ??
          (await getEnvId(cloudBaseOptions).catch(() => undefined));
        const backend = await detectFunctionBackend(cloudbase, envId);
        let result;
        if (backend === "function_v2") {
          if (!auth?.secretId || !auth.secretKey) {
            throw new Error(t("functions.functionV2InvokeCredentialMissing"));
          }
          if (!envId) throw new Error(t("functions.functionV2InvokeInvalidEnv"));
          const detail = await cloudbase.functions.getFunctionDetail(input.functionName);
          if (String(detail?.Type ?? "").toUpperCase() === "HTTP") {
            throw new Error(t("functions.functionV2InvokeHttpUnsupported"));
          }
          result = await invokeFunctionV2({
            envId,
            site: resolveSiteAndRegion(cloudBaseOptions).site,
            functionName: input.functionName,
            params: input.params,
            credential: { secretId: auth.secretId, secretKey: auth.secretKey, token: auth.token },
          });
        } else {
          result = await cloudbase.functions.invokeFunction(input.functionName, input.params);
        }
        logCloudBaseResult(server.logger, result);
        return buildEnvelope(
          {
            action: input.action,
            functionName: input.functionName,
            invokeResult: result,
            raw: result,
          },
          t("functions.invokedFunction", { fnName: input.functionName }),
          [
            {
              tool: "queryFunctions",
              action: "listFunctionLogs",
              reason: t("functions.reason.viewCallLogs"),
            },
          ],
        );
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        if (
          errorMessage.includes("Function not found") ||
          errorMessage.includes("函数不存在")
        ) {
          throw new Error(
            t("functions.invokeNotFoundTip", { message: errorMessage }),
          );
        }
        throw error;
      }
    }
    case "deleteFunction": {
      if (!input.functionName) {
        throw new Error(t("functions.paramRequired", { action: input.action, param: "functionName" }));
      }
      requireConfirm(input.action, input.confirm);
      const cloudbase = await getManager();
      const result = await cloudbase.functions.deleteFunction(input.functionName);
      logCloudBaseResult(server.logger, result);
      return buildEnvelope(
        {
          action: input.action,
          functionName: input.functionName,
          raw: result,
        },
        t("functions.deletedFunction", { fnName: input.functionName }),
        [
          {
            tool: "queryFunctions",
            action: "listFunctions",
            reason: t("functions.reason.confirmDeleted"),
          },
        ],
      );
    }
    case "createFunctionTrigger": {
      if (!input.functionName) {
        throw new Error(t("functions.paramRequired", { action: "createFunctionTrigger", param: "functionName" }));
      }
      if (!input.triggers?.length) {
        throw new Error(t("functions.paramRequired", { action: "createFunctionTrigger", param: "triggers" }));
      }
      for (const trigger of input.triggers) {
        if (trigger.type === "timer") {
          validateTimerCron(trigger.config);
        }
      }

      const cloudbase = await getManager();
      const plannedNames = input.triggers.map((trigger) => trigger.name);

      // The backend replaces every timer trigger on the function with the
      // submitted array. Read the current list first so a partial submission
      // cannot silently delete the triggers that were left out.
      const readTriggerNames = async (): Promise<string[] | null> => {
        try {
          const detail = await cloudbase.functions.getFunctionDetail(
            input.functionName as string,
          );
          const triggers =
            (detail as {
              Triggers?: Array<{ TriggerName?: string; Name?: string; Type?: string }>;
            } | undefined)?.Triggers ?? [];
          return triggers
            .filter((item) => !item?.Type || item.Type === "timer")
            .map((item) => String(item?.TriggerName ?? item?.Name ?? ""))
            .filter(Boolean);
        } catch {
          return null;
        }
      };

      const before = await readTriggerNames();
      const plan = planTriggerCreation(
        before ?? [],
        plannedNames,
        input.replaceAll === true,
      );

      if (input.dryRun === true) {
        return buildEnvelope(
          {
            action: input.action,
            functionName: input.functionName,
            executed: false,
            plannedTriggers: plannedNames,
            triggersBefore: before,
            willRemove: before === null ? [] : plan.willRemove,
            ...(before === null ? { triggerListUnavailable: true } : {}),
          },
          before === null
            ? t("credential.trigger.listUnavailable")
            : plan.willRemove.length > 0
              ? t("credential.trigger.dryRunCreateWithRemoval", {
                  triggers: plannedNames.join(", "),
                  names: plan.willRemove.join(", "),
                })
              : t("credential.trigger.dryRunCreate", {
                  triggers: plannedNames.join(", "),
                }),
          [],
        );
      }

      if (before === null) {
        throwToolPayloadError({
          success: false,
          errorCode: "TRIGGER_LIST_UNAVAILABLE",
          data: {
            action: input.action,
            functionName: input.functionName,
            next_step: { tool: "queryFunctions", action: "listFunctionTriggers" },
          },
          message: t("credential.trigger.listUnavailable"),
        });
      }

      if (plan.action === "blocked") {
        throwToolPayloadError({
          success: false,
          errorCode: "TRIGGER_REPLACE_BLOCKED",
          data: {
            action: input.action,
            functionName: input.functionName,
            triggersBefore: before,
            plannedTriggers: plannedNames,
            willRemove: plan.willRemove,
            next_step: { tool: "queryFunctions", action: "listFunctionTriggers" },
          },
          message: t("credential.trigger.wouldReplace", {
            names: plan.willRemove.join(", "),
          }),
        });
      }

      const result = await cloudbase.functions.createFunctionTriggers(
        input.functionName,
        input.triggers,
      );
      logCloudBaseResult(server.logger, result);

      const after = await readTriggerNames();
      const diff = after === null
        ? { added: [], removed: [] }
        : diffTriggerCreation(before, after);
      const unexpected =
        after !== null && plan.action === "create" ? diff.removed : [];
      return buildEnvelope(
        {
          action: input.action,
          functionName: input.functionName,
          executed: true,
          raw: result,
          triggersBefore: before,
          triggersAfter: after,
          added: diff.added,
          removed: diff.removed,
          unexpected,
          replaceAll: input.replaceAll === true,
          ...(after === null ? { triggerListUnavailable: true } : {}),
        },
        unexpected.length > 0
          ? t("credential.trigger.createdUnexpected", {
              names: unexpected.join(", "),
            })
          : t("functions.createdTriggers", { fnName: input.functionName }),
        [
          {
            tool: "queryFunctions",
            action: "listFunctionTriggers",
            reason: t("functions.reason.confirmTriggers"),
          },
        ],
        after === null ? [t("credential.trigger.listUnavailableAfter")] : [],
      );
    }
    case "deleteFunctionTrigger": {
      if (!input.functionName) {
        throw new Error(t("functions.paramRequired", { action: "deleteFunctionTrigger", param: "functionName" }));
      }
      if (!input.triggerName) {
        throw new Error(t("functions.paramRequired", { action: "deleteFunctionTrigger", param: "triggerName" }));
      }
      const cloudbase = await getManager();

      // Read the list before and after deleting. Deleting by name must not be
      // able to silently take other triggers with it: report every name that
      // actually disappeared, not just the requested one.
      const triggerNames = async (): Promise<string[] | null> => {
        try {
          const detail = await cloudbase.functions.getFunctionDetail(
            input.functionName as string,
          );
          const triggers =
            (detail as { Triggers?: Array<{ TriggerName?: string; Name?: string }> } | undefined)
              ?.Triggers ?? [];
          return triggers
            .map((item) => String(item?.TriggerName ?? item?.Name ?? ""))
            .filter(Boolean);
        } catch {
          return null;
        }
      };

      const before = await triggerNames();
      if (input.dryRun === true) {
        return buildEnvelope(
          {
            action: input.action,
            functionName: input.functionName,
            triggerName: input.triggerName,
            executed: false,
            triggersBefore: before,
            plannedRemoval: [input.triggerName],
            ...(before === null ? { triggerListUnavailable: true } : {}),
          },
          before === null
            ? t("credential.trigger.listUnavailable")
            : t("credential.trigger.dryRunDelete", {
                triggers: before.length ? before.join(", ") : "()",
                triggerName: input.triggerName,
              }),
          [],
        );
      }

      // A failed read must not turn into "nothing disappeared". Stop before
      // the write so the caller never gets a false success.
      if (before === null) {
        throwToolPayloadError({
          success: false,
          errorCode: "TRIGGER_LIST_UNAVAILABLE",
          data: {
            action: input.action,
            functionName: input.functionName,
            next_step: { tool: "queryFunctions", action: "listFunctionTriggers" },
          },
          message: t("credential.trigger.listUnavailable"),
        });
      }

      requireConfirm(input.action, input.confirm);
      await cloudbase.functions.deleteFunctionTrigger(
        input.functionName,
        input.triggerName,
      );
      const after = await triggerNames();
      const { removed, unexpected } = after === null
        ? { removed: [], unexpected: [] }
        : diffTriggerLists(before, after, input.triggerName);
      const message = after === null
        ? t("credential.trigger.listUnavailable")
        : unexpected.length
          ? t("credential.trigger.unexpected", {
              fnName: input.functionName,
              triggerName: input.triggerName,
              names: unexpected.join(", "),
            })
          : t("functions.deletedTrigger", {
              fnName: input.functionName,
              triggerName: input.triggerName,
            });
      return buildEnvelope(
        {
          action: input.action,
          functionName: input.functionName,
          triggerName: input.triggerName,
          executed: true,
          triggersBefore: before,
          triggersAfter: after,
          removed,
          unexpected,
          raw: {},
          ...(after === null ? { triggerListUnavailable: true } : {}),
        },
        message,
        [
          {
            tool: "queryFunctions",
            action: "listFunctionTriggers",
            reason: t("functions.reason.remainingTriggers"),
          },
        ],
        after === null ? [t("credential.trigger.listUnavailableAfter")] : [],
      );
    }
    case "createLayerVersion": {
      if (!input.layerName) {
        throw new Error(t("functions.paramRequired", { action: input.action, param: "layerName" }));
      }
      if (!input.runtimes?.length) {
        throw new Error(t("functions.paramRequired", { action: input.action, param: "runtimes" }));
      }
      if (!input.contentPath && !input.base64Content) {
        throw new Error(t("functions.contentPathRequired"));
      }
      const envId = await getEnvId(cloudBaseOptions);
      const nameWarning = buildCreateLayerNameWarning(input.layerName, envId);
      const cloudbase = await getManager();
      const result = await cloudbase.functions.createLayer({
        name: input.layerName,
        contentPath: input.contentPath,
        base64Content: input.base64Content,
        runtimes: input.runtimes,
        description: input.description,
        licenseInfo: input.licenseInfo,
      });
      logCloudBaseResult(server.logger, result);
      return buildEnvelope(
        {
          action: input.action,
          layerName: input.layerName,
          layerVersion: result.LayerVersion,
          requestId: result.RequestId,
          raw: result,
        },
        t("functions.createdLayerVersion", { layerName: input.layerName }),
        [
          {
            tool: "queryFunctions",
            action: "listLayerVersions",
            reason: t("functions.reason.allLayerVersions"),
          },
        ],
        nameWarning ? [nameWarning] : undefined,
      );
    }
    case "deleteLayerVersion": {
      if (!input.layerName) {
        throw new Error(t("functions.paramRequired", { action: "deleteLayerVersion", param: "layerName" }));
      }
      if (typeof input.layerVersion !== "number") {
        throw new Error(t("functions.paramRequired", { action: "deleteLayerVersion", param: "layerVersion" }));
      }
      requireConfirm(input.action, input.confirm);
      const cloudbase = await getManager();
      const result = await cloudbase.functions.deleteLayerVersion({
        name: input.layerName,
        version: input.layerVersion,
      });
      logCloudBaseResult(server.logger, result);
      return buildEnvelope(
        {
          action: input.action,
          layerName: input.layerName,
          layerVersion: input.layerVersion,
          raw: result,
        },
        t("functions.deletedLayerVersion", { layerName: input.layerName, layerVersion: input.layerVersion }),
        [
          {
            tool: "queryFunctions",
            action: "listLayerVersions",
            reason: t("functions.reason.remainingLayerVersions"),
          },
        ],
        [LAYER_SOFT_WARN.deleteVersion],
      );
    }
    case "attachLayer":
    case "detachLayer":
    case "updateFunctionLayers": {
      if (!input.functionName) {
        throw new Error(t("functions.paramRequired", { action: input.action, param: "functionName" }));
      }
      const cloudbase = await getManager();
      const envId = await getEnvId(cloudBaseOptions);
      const bindWarnings = [LAYER_SOFT_WARN.bindShared];

      if (input.action === "attachLayer") {
        if (!input.layerName) {
          throw new Error(t("functions.paramRequired", { action: input.action, param: "layerName" }));
        }
        if (typeof input.layerVersion !== "number") {
          throw new Error(t("functions.paramRequired", { action: input.action, param: "layerVersion" }));
        }
        const result = await cloudbase.functions.attachLayer({
          envId,
          functionName: input.functionName,
          layerName: input.layerName,
          layerVersion: input.layerVersion,
          codeSecret: input.codeSecret,
        });
        logCloudBaseResult(server.logger, result);
        const detail = await cloudbase.functions.getFunctionDetail(
          input.functionName,
          input.codeSecret,
        );
        return buildEnvelope(
          {
            action: input.action,
            functionName: input.functionName,
            layers: normalizeFunctionLayers(detail.Layers),
            requestId: result.RequestId,
            raw: result,
          },
          t("functions.attachedLayer", { layerName: input.layerName, layerVersion: input.layerVersion, fnName: input.functionName }),
          [
            {
              tool: "queryFunctions",
              action: "listFunctionLayers",
              reason: t("functions.reason.currentLayers"),
            },
          ],
          bindWarnings,
        );
      }

      if (input.action === "detachLayer") {
        if (!input.layerName) {
          throw new Error(t("functions.paramRequired", { action: "detachLayer", param: "layerName" }));
        }
        if (typeof input.layerVersion !== "number") {
          throw new Error(t("functions.paramRequired", { action: "detachLayer", param: "layerVersion" }));
        }
        requireConfirm(input.action, input.confirm);
        const result = await cloudbase.functions.unAttachLayer({
          envId,
          functionName: input.functionName,
          layerName: input.layerName,
          layerVersion: input.layerVersion,
          codeSecret: input.codeSecret,
        });
        logCloudBaseResult(server.logger, result);
        const detail = await cloudbase.functions.getFunctionDetail(
          input.functionName,
          input.codeSecret,
        );
        return buildEnvelope(
          {
            action: input.action,
            functionName: input.functionName,
            layers: normalizeFunctionLayers(detail.Layers),
            requestId: result.RequestId,
            raw: result,
          },
          t("functions.detachedLayer", { layerName: input.layerName, layerVersion: input.layerVersion, fnName: input.functionName }),
          [
            {
              tool: "queryFunctions",
              action: "listFunctionLayers",
              reason: t("functions.reason.detachedLayers"),
            },
          ],
          bindWarnings,
        );
      }

      const normalizedLayers = normalizeManageLayers(input.layers);
      if (!normalizedLayers.length) {
        throw new Error(t("functions.layersInvalid"));
      }
      const result = await cloudbase.functions.updateFunctionLayer({
        envId,
        functionName: input.functionName,
        layers: normalizedLayers,
      });
      logCloudBaseResult(server.logger, result);
      const detail = await cloudbase.functions.getFunctionDetail(
        input.functionName,
      );
      return buildEnvelope(
        {
          action: input.action,
          functionName: input.functionName,
          layers: normalizeFunctionLayers(detail.Layers),
          requestId: result.RequestId,
          raw: result,
        },
        t("functions.updatedLayers", { fnName: input.functionName }),
        [
          {
            tool: "queryFunctions",
            action: "listFunctionLayers",
            reason: t("functions.reason.latestLayerOrder"),
          },
        ],
        bindWarnings,
      );
    }
    case "publishVersion": {
      if (!input.functionName) {
        throw new Error(t("functions.paramRequired", { action: input.action, param: "functionName" }));
      }
      const cloudbase = await getManager();
      const result = await cloudbase.functions.publishVersion({
        functionName: input.functionName,
        description: input.description,
      });
      logCloudBaseResult(server.logger, result);
      return buildEnvelope(
        {
          action: input.action,
          functionName: input.functionName,
          functionVersion: result.FunctionVersion,
          description: result.Description,
          codeSize: result.CodeSize,
          memorySize: result.MemorySize,
          handler: result.Handler,
          timeout: result.Timeout,
          runtime: result.Runtime,
          namespace: result.Namespace,
          requestId: result.RequestId,
          raw: result,
        },
        t("functions.publishedVersion", {
          fnName: input.functionName,
          version: result.FunctionVersion,
        }),
        [
          {
            tool: "queryFunctions",
            action: "listVersionByFunction",
            reason: t("functions.reason.listVersions"),
          },
          {
            tool: "manageFunctions",
            action: "updateFunctionAliasConfig",
            reason: t("functions.reason.routeTraffic"),
            suggested_args: {
              functionName: input.functionName,
              functionVersion: result.FunctionVersion,
              aliasName: DEFAULT_FUNCTION_ALIAS,
            },
          },
        ],
      );
    }
    case "updateFunctionAliasConfig": {
      if (!input.functionName) {
        throw new Error(t("functions.paramRequired", { action: input.action, param: "functionName" }));
      }
      if (!input.functionVersion) {
        throw new Error(
          t("functions.paramRequired", {
            action: input.action,
            param: "functionVersion",
          }),
        );
      }
      const aliasName = input.aliasName || DEFAULT_FUNCTION_ALIAS;
      const cloudbase = await getManager();
      const result = await cloudbase.functions.updateFunctionAliasConfig({
        functionName: input.functionName,
        name: aliasName,
        functionVersion: input.functionVersion,
        description: input.description,
        routingConfig: input.routingConfig,
      });
      logCloudBaseResult(server.logger, result);
      return buildEnvelope(
        {
          action: input.action,
          functionName: input.functionName,
          aliasName,
          functionVersion: input.functionVersion,
          routingConfig: input.routingConfig,
          requestId: result.RequestId,
          raw: result,
        },
        t("functions.updatedFunctionAlias", {
          fnName: input.functionName,
          aliasName,
          version: input.functionVersion,
        }),
        [
          {
            tool: "queryFunctions",
            action: "getFunctionAlias",
            reason: t("functions.reason.confirmAlias"),
            suggested_args: {
              functionName: input.functionName,
              aliasName,
            },
          },
        ],
      );
    }
    default:
      // incrementalDeployFunction：无默认实现，必须通过 pluginOptions 注入
      if (input.action === 'incrementalDeployFunction') {
        const fn = deployOverrides?.incrementalDeployFunction;
        if (!fn) {
          throw new Error(
            t("functions.incrementalNotInjected")
          );
        }
        const result = await fn({
          functionName: input.functionName ?? '',
          functionRootPath: input.functionRootPath ?? '',
          incrementalFile: input.incrementalFile ?? '',
        });
        return buildEnvelope({ action: input.action, result }, t("functions.incrementalDeployOk"));
      }
      throw new Error(t("functions.unsupportedAction", { action: input.action }));
    }
  };

  server.registerTool?.(
    "queryFunctions",
    {
      title: "functions.queryTitle",
      description: "functions.queryDescription",
      inputSchema: {
        action: z
          .enum(QUERY_FUNCTION_ACTIONS)
          .describe("functions.schema.query.action"),
        functionName: z
          .string()
          .optional()
          .describe("functions.schema.query.functionName"),
        limit: z.number().optional().describe("functions.schema.query.limit"),
        offset: z.number().optional().describe("functions.schema.query.offset"),
        codeSecret: z.string().optional().describe("functions.schema.query.codeSecret"),
        revealEnvValues: z
          .boolean()
          .optional()
          .describe("functions.schema.query.revealEnvValues"),
        startTime: z
          .string()
          .optional()
          .describe("functions.schema.query.startTime"),
        endTime: z
          .string()
          .optional()
          .describe("functions.schema.query.endTime"),
        requestId: z
          .string()
          .optional()
          .describe("functions.schema.query.requestId"),
        qualifier: z.string().optional().describe("functions.schema.query.qualifier"),
        context: z.string().optional().describe("functions.schema.query.context"),
        runtime: z.string().optional().describe("functions.schema.query.runtime"),
        searchKey: z.string().optional().describe("functions.schema.query.searchKey"),
        layerName: z
          .string()
          .optional()
          .describe("functions.schema.query.layerName"),
        layerVersion: z.number().optional().describe("functions.schema.query.layerVersion"),
        taskId: z
          .string()
          .optional()
          .describe("functions.schema.query.taskId"),
        order: z.enum(["ASC", "DESC"]).optional().describe("functions.schema.query.order"),
        orderBy: z.enum(["AddTime", "ModTime"]).optional().describe("functions.schema.query.orderBy"),
        aliasName: z
          .string()
          .optional()
          .describe("functions.schema.query.aliasName"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
        category: "functions",
      },
    },
    async (input: QueryFunctionsInput) => withEnvelope(() => handleQueryFunctions(input)),
  );

  server.registerTool?.(
    "manageFunctions",
    {
      title: "functions.manageTitle",
      description: "functions.manageDescription",
      inputSchema: {
        action: z
          .enum(MANAGE_FUNCTION_ACTIONS)
          .describe("functions.schema.manage.action"),
        func: CREATE_FUNCTION_SCHEMA.optional().describe("functions.schema.manage.func"),
        imageConfig: IMAGE_CONFIG_SCHEMA.optional().describe("functions.schema.manage.legacyImageConfig"),
        functionRootPath: z.string().optional().describe("functions.schema.manage.functionRootPath"),
        force: z.boolean().optional().describe("functions.schema.manage.force"),
        functionName: z
          .string()
          .optional()
          .describe("functions.schema.manage.functionName"),
        zipFile: z.string().optional().describe("functions.schema.manage.zipFile"),
        code: FUNCTION_CODE_SCHEMA.optional().describe("functions.schema.manage.code"),
        handler: z.string().optional().describe("functions.schema.manage.handler"),
        timeout: z.number().optional().describe("functions.schema.manage.timeout"),
        memorySize: z
          .number()
          .int()
          .min(64)
          .max(3072)
          .optional()
          .describe("functions.schema.manage.memorySize"),
        envVariables: z
          .record(z.string(), z.string())
          .optional()
          .describe("functions.schema.manage.envVariables"),
        vpc: UPDATE_VPC_SCHEMA.optional().describe("functions.schema.manage.vpc"),
        publicNetConfig: PUBLIC_NET_CONFIG_SCHEMA.optional().describe(
          "functions.schema.manage.publicNetConfig",
        ),
        noVpc: z.boolean().optional().describe("functions.schema.manage.noVpc"),
        params: z.record(z.string(), z.any()).optional().describe("functions.schema.manage.params"),
        triggers: z
          .array(TRIGGER_SCHEMA).max(20)
          .optional()
          .describe("functions.schema.manage.triggers"),
        triggerName: z.string().optional().describe("functions.schema.manage.triggerName"),
        replaceAll: z.boolean().optional().describe("credential.trigger.replaceAll"),
        layerName: z
          .string()
          .optional()
          .describe("functions.schema.manage.layerName"),
        layerVersion: z.number().optional().describe("functions.schema.manage.layerVersion"),
        contentPath: z.string().optional().describe("functions.schema.manage.contentPath"),
        base64Content: z.string().optional().describe("functions.schema.manage.base64Content"),
        runtimes: z.array(z.string()).max(50).optional().describe("functions.schema.manage.runtimes"),
        description: z.string().optional().describe("functions.schema.manage.description"),
        licenseInfo: z.string().optional().describe("functions.schema.manage.licenseInfo"),
        layers: z
          .array(MANAGE_LAYER_SCHEMA).max(10)
          .optional()
          .describe("functions.schema.manage.layers"),
        codeSecret: z.string().optional().describe("functions.schema.manage.codeSecret"),
        dryRun: z
          .boolean()
          .optional()
          .describe("functions.schema.manage.dryRun"),
        wait: z
          .boolean()
          .optional()
          .describe("functions.schema.manage.wait"),
        autoGrant: z
          .boolean()
          .optional()
          .describe("functions.schema.manage.autoGrant"),
        confirm: z.boolean().optional().describe("functions.schema.manage.confirm"),
        incrementalFile: z.string().optional().describe("functions.schema.manage.incrementalFile"),
        aliasName: z
          .string()
          .optional()
          .describe("functions.schema.manage.aliasName"),
        functionVersion: z
          .string()
          .optional()
          .describe("functions.schema.manage.functionVersion"),
        routingConfig: FUNCTION_ROUTING_CONFIG_SCHEMA.optional().describe(
          "functions.schema.manage.routingConfig",
        ),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
        category: "functions",
      },
    },
    async (input: ManageFunctionsInput) => withEnvelope(() => handleManageFunctions(input)),
  );
}
