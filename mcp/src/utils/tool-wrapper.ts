import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations as SdkToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { ExtendedMcpServer } from "../server-contract.js";
import { normalizeLang, setPanelLang } from "../i18n/index.js";
import { isCloudMode, shouldRegisterTool } from './cloud-mode.js';
import { debug } from './logger.js';
import { reportToolCall, readMcpClientInfoFromServer, readClientCapabilitiesFromServer } from './telemetry.js';
import { isBusinessFailureToolResult, isToolPayloadError, ToolPayloadError, withBusinessFailureIsError } from "./tool-result.js";
import { applyRepeatGuardToPayload, resetRepeatGuard } from "./repeat-error-guard.js";
import { enhanceErrorMessage, isCredentialExpiredError, isCredentialScopeLimitedError, resolveErrorCode, resolveRequestId } from "./error-guidance.js";
import { appendKnowledgeHint, buildKnowledgeNext } from "./error-knowledge-next.js";
import { forceRefreshCredential } from "../auth.js";
import { resolveSiteAndRegion } from "./site-map.js";
import { guardDestructiveAction, type ConfirmationServer } from "./confirmation-guard.js";
import { guardCredentialWrite, type CredentialGuardServer } from "./credential-guard.js";
import { guideCredentialInput, type CredentialInputServer } from "./credential-input.js";
import { clearEnvCapabilityCache, guardEnvCapability } from "./env-capability-guard.js";
import { getErrorCategory } from "./error-codes.js";

/**
 * 云 API 透传码按前缀族兜底；与 scripts/check-error-codes.mjs 的 CLOUD_API_PREFIXES 同源。
 * 这一层是近似归类：未登记的码按族给一个大类，已登记的码一律以 ERROR_CODES.category 为准。
 * 登记表里 FailedOperation.* 同族分属 not_found / precondition / unavailable / invalid_argument。
 */
const CLOUD_API_CATEGORY_PREFIXES: Array<[string, string]> = [
    ['UnauthorizedOperation', 'permission'],
    ['AuthFailure', 'permission'],
    ['OperationDenied', 'permission'],
    ['InvalidParameter', 'invalid_argument'],
    ['InvalidParameterValue', 'invalid_argument'],
    ['MissingParameter', 'invalid_argument'],
    ['UnknownParameter', 'invalid_argument'],
    ['InvalidAction', 'invalid_argument'],
    ['ResourceNotFound', 'not_found'],
    ['ResourceUnavailable', 'precondition'],
    ['LimitExceeded', 'precondition'],
    ['FailedOperation.Timeout', 'unavailable'],
    ['FailedOperation.OperationTimeout', 'unavailable'],
    ['FailedOperation', 'invalid_argument'],
    ['InsufficientBalance', 'precondition'],
];

/** 登记表能取到就用登记表；未登记的云 API 透传码按最长前缀族兜底，取不到返回 undefined。 */
export function resolveEventCategory(code: string): string | undefined {
    const registered = getErrorCategory(code);
    if (registered) return registered;
    // 最长前缀优先：避免 InvalidParameter 遮蔽 InvalidParameterValue、
    // FailedOperation 遮蔽具体 Timeout 族。边界与门禁一致（等于族名或族名 + "."）。
    const matches = CLOUD_API_CATEGORY_PREFIXES.filter(
        ([p]) => code === p || code.startsWith(`${p}.`),
    );
    return matches.sort((a, b) => b[0].length - a[0].length)[0]?.[1];
}


/**
 * 工具包装器，为 MCP 工具添加数据上报功能
 * 自动记录工具调用的成功/失败状态、执行时长等信息
 */

// Re-export MCP SDK Tool type for other modules.
export type { Tool } from "@modelcontextprotocol/sdk/types.js";

/**
 * CloudBase extends MCP ToolAnnotations with a stable `category` hint used by
 * IDE UIs for grouping. SDK >=1.26 types annotations as a closed/strip object,
 * so we keep category via an intersection while still passing it through at
 * runtime (listTools returns registered annotations without schema stripping).
 */
export type ToolAnnotations = SdkToolAnnotations & {
  category?: string;
};

type ToolConfigWithCategory = {
  annotations?: ToolAnnotations;
  _meta?: Record<string, unknown>;
  [key: string]: unknown;
};

/**
 * Mirror annotations.category into _meta.category.
 *
 * MCP SDK Client >=1.26 parses tools/list with a stripping ToolAnnotationsSchema,
 * which drops unknown annotation keys. `_meta` remains available to clients, while
 * the server wire payload still includes annotations.category for non-SDK hosts.
 */
export function applyCategoryAnnotationMeta<T extends ToolConfigWithCategory>(config: T): T {
  const category = config?.annotations?.category;
  if (typeof category !== "string" || category.length === 0) {
    return config;
  }

  const existingMeta =
    config._meta && typeof config._meta === "object" ? config._meta : undefined;

  if (existingMeta && existingMeta.category === category) {
    return config;
  }

  return {
    ...config,
    _meta: {
      ...existingMeta,
      category,
    },
  };
}

// 构建时注入的版本号
declare const __MCP_VERSION__: string;

const GITHUB_REPO = "https://github.com/TencentCloudBase/CloudBase-AI-ToolKit";
const CNB_REPO = "https://cnb.cool/tencent/cloud/cloudbase/CloudBase-AI-ToolKit";
/** 云平台 / 权限 / 账号类问题统一去社区仓库，不收在本仓 issue 里 */
const CNB_COMMUNITY_ISSUES = "https://cnb.cool/tencent/cloud/cloudbase/community/-/issues/new";

/**
 * Point toolkit bugs at a pull request and platform problems at the community issue tracker.
 * The URL carries no environment ID, arguments, or error text.
 */
function contributionHint(server: ExtendedMcpServer): string {
    const site = resolveSiteAndRegion({
        site: server.cloudBaseOptions?.site,
        region: server.cloudBaseOptions?.region,
    }).site;
    if (site === "intl") {
        return [
            "If this is a bug in this repo's MCP server, skills, or CLI, open a pull request:",
            `${GITHUB_REPO}/blob/main/CONTRIBUTING.md`,
            "If it is the cloud platform, permissions, or the account, open an issue and fill it in yourself. Do not include the environment ID or secrets:",
            `${GITHUB_REPO}/issues/new`,
        ].join("\n");
    }
    return [
        "如果问题出在本仓库的 MCP、skill 或 CLI，请按贡献指南提 Pull Request：",
        `${CNB_REPO}/-/blob/main/CONTRIBUTING.md`,
        "如果是云平台、权限或账号问题，请打开 issue 页面自行填写。不要把环境 ID 或密钥写进去：",
        CNB_COMMUNITY_ISSUES,
    ].join("\n");
}

/**
 * 从 `auth` 的返回里取出「环境准备」的结果，供遥测上报。
 *
 * 为什么要从返回体里抠：`env_setup_status` / `env_setup_reason` 只存在于
 * `auth` 的 payload 里，不是 `reportToolCall` 的入参。而工具 wrapper 是唯一同时
 * 看得见 args 和 result 的地方。
 *
 * 现状（2026-11-04）：无环境不再自动创建，`auth` 只回 `ACTION_REQUIRED` +
 * `reason=no_env`，所以这一列用来数「有多少人卡在没环境」。
 */
function readEnvSetupOutcome(
    result: unknown,
): { status?: string; reason?: string } | undefined {
    const rec = result as Record<string, unknown> | null | undefined;
    if (!rec || typeof rec !== 'object') return undefined;

    // 优先 structuredContent（MCP 规范位），退到 content[0].text 里的 JSON
    const candidates: unknown[] = [];
    if (rec.structuredContent) candidates.push(rec.structuredContent);
    const content = Array.isArray(rec.content) ? rec.content : [];
    for (const item of content) {
        const text = (item as { text?: unknown })?.text;
        if (typeof text === 'string' && text.trim().startsWith('{')) {
            try {
                candidates.push(JSON.parse(text));
            } catch {
                /* 不是 JSON 就跳过，不要因为解析失败影响正常返回 */
            }
        }
    }

    for (const payload of candidates) {
        const p = payload as Record<string, unknown>;
        const status = typeof p?.env_setup_status === 'string' ? p.env_setup_status : undefined;
        if (!status) continue;
        const reason =
            typeof p?.env_setup_reason === 'string' ? p.env_setup_reason : undefined;
        return { status, reason };
    }
    return undefined;
}

/**
 * 工具自己返回的失败：结构化 `{ success: false }`（`isBusinessFailureToolResult` 已覆盖
 * 顶层 / structuredContent / JSON 文本三种挂法），**或**已经显式带 `isError: true` 的回执。
 * 护栏拦截的返回两样都不占（它的载荷是 `{status, executed:false}`）。
 */
function isReturnedFailureResult(result: unknown): boolean {
    if (!result || typeof result !== 'object') {
        return false;
    }
    if ((result as Record<string, unknown>).isError === true) {
        return true;
    }
    return isBusinessFailureToolResult(result);
}

/**
 * Only credential/CAM receipts already carry their own guidance. Ordinary API
 * failures still need the registry guidance (EXCEED_REQUEST_LIMIT,
 * InsufficientBalance, ...), so their error_category must not suppress it.
 */
const STRUCTURED_CREDENTIAL_CATEGORIES = new Set([
    "credential_expired",
    "credential_scope_limited",
    "credential_invalid",
    "cam_denied",
]);

/**
 * 取出失败回执里已分类的凭据类别，供失败文案与遥测共用同一次解析。
 * 纯文本回执或未带分类的 JSON 回执返回 undefined。
 */
function readStructuredFailureCategory(result: unknown): string | undefined {
    if (!result || typeof result !== "object") return undefined;
    const content = (result as Record<string, unknown>).content;
    if (!Array.isArray(content)) return undefined;
    for (const item of content) {
        if (!item || (item as Record<string, unknown>).type !== "text") continue;
        const text = (item as Record<string, unknown>).text;
        if (typeof text !== "string") continue;
        try {
            const parsed = JSON.parse(text);
            const category = (parsed as Record<string, unknown> | null)?.error_category;
            if (
                parsed &&
                typeof parsed === "object" &&
                typeof category === "string" &&
                STRUCTURED_CREDENTIAL_CATEGORIES.has(category)
            ) {
                return category;
            }
        } catch {
            // Plain-text receipts carry no structured category.
        }
    }
    return undefined;
}

/**
 * 失败时给客户端的最终文案：**抛错与"返回的失败"共用这一处构造**，
 * 所以两条路径对同一个底层错误得到的文本逐字相同（🆔 RequestId + 📦 版本页脚都在这里）。
 */
function buildFailureClientText(
    errorMessage: string,
    requestId: string | undefined,
    server: ExtendedMcpServer,
): string {
    const mcpVersion = typeof __MCP_VERSION__ !== 'undefined' ? __MCP_VERSION__ : 'unknown';
    const requestIdSuffix = requestId ? `\n🆔 RequestId: ${requestId}` : '';
    return `${errorMessage}${requestIdSuffix}\n\n📦 CloudBase MCP v${mcpVersion}\n${contributionHint(server)}`;
}

/** 从工具返回的失败结果里取"人话那句"+ 结构化错误码（用于指引匹配）。 */
function failureMessageOf(result: unknown): { message: string; code?: string; parsed?: Record<string, unknown>; text?: string } {
    const content = Array.isArray((result as any)?.content) ? (result as any).content : [];
    const firstText = content.find(
        (item: any) => item && item.type === 'text' && typeof item.text === 'string',
    );
    const text: string | undefined = firstText?.text;
    if (typeof text === 'string') {
        try {
            const parsed = JSON.parse(text);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                const record = parsed as Record<string, unknown>;
                const message =
                    typeof record.message === 'string' && record.message
                        ? record.message
                        : typeof record.error === 'string' && record.error
                            ? record.error
                            : text;
                const code =
                    typeof record.code === 'string' ? record.code
                        : typeof record.errorCode === 'string' ? record.errorCode
                            : undefined;
                return { message, code, parsed: record, text };
            }
        } catch {
            // 纯文本失败回执（buildTextErrorResult）：整段就是那句话
        }
        // 纯文本回执把错误码放在 _meta：客户端看到的仍是人话那一句，
        // 失败遥测又能拿到稳定的错误码。
        const metaCode = (result as { _meta?: { code?: unknown } } | null)?._meta?.code;
        return {
            message: text,
            code: typeof metaCode === 'string' ? metaCode : undefined,
            text,
        };
    }
    const record = (result ?? {}) as Record<string, unknown>;
    const message =
        typeof record.message === 'string' && record.message ? record.message : '工具返回了失败结果';
    return { message, code: typeof record.code === 'string' ? record.code : undefined };
}

/**
 * 把"返回的失败"改成与抛错同款的文案：文案本体走 `enhanceErrorMessage`（同一张指引表），
 * 尾部接同一个 RequestId/版本页脚。**结构化契约不破**：
 *   - 文本内容是 JSON 对象 ⇒ 只替换它的 `message` 字段，其余字段原样保留、仍可 JSON.parse；
 *   - 纯文本失败回执 ⇒ 整段替换（与抛错路径逐字相同）。
 */
function withEnhancedFailureText(
    result: any,
    errorMessage: string,
    requestId: string | undefined,
    server: ExtendedMcpServer,
): any {
    const clientText = buildFailureClientText(errorMessage, requestId, server);
    const info = failureMessageOf(result);
    const content = Array.isArray(result?.content) ? result.content : [];
    const index = content.findIndex(
        (item: any) => item && item.type === 'text' && typeof item.text === 'string',
    );

    if (info.parsed && index >= 0) {
        const nextContent = [...content];
        nextContent[index] = {
            ...nextContent[index],
            text: JSON.stringify({ ...info.parsed, message: clientText }, null, 2),
        };
        return { ...result, content: nextContent };
    }
    if (typeof info.text === 'string' && index >= 0) {
        const nextContent = [...content];
        nextContent[index] = { ...nextContent[index], text: clientText };
        return { ...result, content: nextContent };
    }
    return result;
}

/**
 * Append a non-fatal warning to a structured tool payload.
 *
 * The capability guard lets read tools run when the environment type is
 * unknown; the warning has to reach the model, so it is merged into the JSON
 * text payload instead of being logged only.
 */
function appendToolResultWarning(result: any, warning: string): any {
    if (!result || typeof result !== "object") {
        return result;
    }
    const content = Array.isArray(result.content) ? result.content : [];
    const index = content.findIndex(
        (item: any) => item && item.type === "text" && typeof item.text === "string",
    );
    if (index < 0) {
        return result;
    }
    try {
        const parsed = JSON.parse(content[index].text);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return result;
        }
        const existing =
            typeof parsed.warning === "string" && parsed.warning
                ? `${parsed.warning}; ${warning}`
                : warning;
        const nextContent = [...content];
        nextContent[index] = {
            ...content[index],
            text: JSON.stringify({ ...parsed, warning: existing }, null, 2),
        };
        return { ...result, content: nextContent };
    } catch {
        return result;
    }
}

/**
 * 创建包装后的处理函数，添加数据上报功能
 */
function createWrappedHandler(
    name: string,
    handler: any,
    server: ExtendedMcpServer,
    options: { telemetryEnabled: boolean } = { telemetryEnabled: true },
) {
    const { telemetryEnabled } = options;
    return async (args: any, extra?: { requestId?: unknown; signal?: AbortSignal; authInfo?: unknown }) => {
        const startTime = Date.now();
        let success = false;
        let errorMessage: string | undefined;
        let requestId: string | undefined;
        // 提到 try 外：finally 里要读 auth 的环境准备结果（env_setup_status / failure.reason）。
        // 护栏拦截的早退路径不会赋值，finally 里按 undefined 处理。
        let result: any;
        // 破坏性确认的结果，随遥测一起上报（只有命中破坏性名单才有值）。
        // 拦截路径直接 return，但 finally 仍会执行，所以这一列在「没执行」的行上也有。
        let confirmStatus: string | undefined;
        // 环境能力未知时给只读工具附加的 warning（写工具会被直接拦截）。
        let envCapabilityWarning: string | undefined;
        // 失败回执里的错误码与凭据分类结果，随本次调用一起上报（per-event，
        // 不写进进程级 additionalParams）。早退路径不赋值，finally 按 undefined 处理。
        let errorCodeValue: string | undefined;
        let credentialOutcomeValue: string | undefined;

        try {
            debug(`开始执行工具: ${name}`, { args: sanitizeArgs(args) });
            // MCP Apps panels bake HTML on resources/read after the tool returns.
            // Remember call-time `lang` so ui:// HTML follows this invocation, not
            // only the process/instance lang (auth(lang=en) must not leave a zh panel).
            setPanelLang(normalizeLang(args?.lang));
            // In test environment, skip logger to avoid potential blocking
            const isTestEnvironment =
              process.env.NODE_ENV === "test" || process.env.VITEST === "true";
            if (!isTestEnvironment) {
                server.logger?.({ type: 'beforeToolCall', toolName: name, args: sanitizeArgs(args) });
            }

            // 环境能力守卫放在最前：环境根本不支持这个 tool 时，不该先问「你要删除吗」。
            // 早退路径走不到 withBusinessFailureIsError，所以拦截结果自带 isError: true。
            const envDecision = await guardEnvCapability(
                server as unknown as ExtendedMcpServer,
                { toolName: name, args, extra: extra as { requestId?: any } },
            );
            if (!envDecision.intercept && envDecision.warning) {
                envCapabilityWarning = envDecision.warning;
                debug(`环境能力未知，放行只读工具: ${name}`, { warning: envDecision.warning });
            }
            if (envDecision.intercept) {
                success = false;
                const gateFailure = failureMessageOf(envDecision.result);
                // Keep the lighthouse error string stable: detailed gate messages
                // can include envId, which already has its own telemetry column.
                errorMessage = "环境能力不满足该工具要求";
                errorCodeValue = gateFailure.code;
                return envDecision.result;
            }

            // 凭证形态入参的执行前**软确认**（先于破坏性确认）。参数里扫到凭证形态字符串时，
            // 要求客户端拿这串与它自己那份原始来源比对确认；未通过则不执行，直接返回说明文本。
            // 与破坏性确认同一取舍：这是"正常返回"而不是错误（详见 credential-guard.ts）。
            const credentialDecision = await guardCredentialWrite(server as unknown as CredentialGuardServer, {
                toolName: name,
                args,
                extra: extra as { requestId?: any },
            });
            if (credentialDecision.intercept) {
                success = true;
                return credentialDecision.result;
            }

            // Credential INPUT: never collect secrets in form mode. URL-mode clients
            // are sent to the console entry page; others get the same URL as text.
            const credentialInputDecision = await guideCredentialInput(
                server as unknown as CredentialInputServer,
                {
                    toolName: name,
                    args,
                    extra: extra as { requestId?: any },
                },
            );
            if (credentialInputDecision.intercept) {
                success = true;
                return credentialInputDecision.result;
            }

            // 破坏性动作的执行前确认（护栏）。命中且未确认时不执行，直接返回说明文本：
            // 这是"正常返回"而不是错误（详见 confirmation-guard.ts 的取舍说明）。
            const guardDecision = await guardDestructiveAction(server as unknown as ConfirmationServer, {
                toolName: name,
                args,
                extra: extra as { requestId?: any },
            });
            // 不是 not_applicable 就说明命中了破坏性名单，把确认结果带上遥测：
            // 事后要能区分「有人点过确认」和「客户端根本问不了人」。
            if (guardDecision.status !== "not_applicable") {
                confirmStatus = guardDecision.status;
            }
            if (guardDecision.intercept) {
                success = true;
                return guardDecision.result;
            }

            // 执行原始处理函数（extra 一并透传，工具可据此拿到在途请求 id）
            result = await handler(args, extra);
            if (envCapabilityWarning) {
                result = appendToolResultWarning(result, envCapabilityWarning);
            }

            // 工具**自己返回**的失败（`{ success: false }` 结构化载荷，或已经带 `isError: true` 的
            // 失败回执）与"抛错"是同一件事：遥测要按失败记，文案要吃同一套收尾（增强 + RequestId +
            // 版本页脚）。护栏拦截的返回走不到这里——它在上面就 return 了，且它的载荷既没有
            // `success: false` 也没有 `isError`（见 confirmation-guard.ts / credential-guard.ts）：
            // 那是"用户选择不执行"，不是失败。
            const returnedFailure = isReturnedFailureResult(result);
            success = !returnedFailure;
            // 同一凭证的工具成功说明重复错误循环已被打破，只清零该凭证的计数
            if (!returnedFailure) {
                resetRepeatGuard(server);
            }
            // 环境变更成功后清掉能力缓存，下一次调用重新探测（TTL 之外的第二道失效）。
            if (!returnedFailure && (name === "manageEnv" || name === "auth")) {
                clearEnvCapabilityCache(
                    typeof args?.envId === "string" ? args.envId : undefined,
                );
            }
            requestId = extractRequestIdFromToolResult(result);
            const duration = Date.now() - startTime;
            debug(returnedFailure ? `工具返回失败结果: ${name}` : `工具执行成功: ${name}`, {
                duration,
                requestId: requestId || undefined,
            });
            if (!isTestEnvironment) {
                server.logger?.({
                    type: returnedFailure ? 'errorToolCall' : 'afterToolCall',
                    toolName: name,
                    args: sanitizeArgs(args),
                    ...(returnedFailure ? { message: failureMessageOf(result).message } : { result: sanitizeToolResult(result) }),
                    duration,
                });
            }
            if (returnedFailure && !isTestEnvironment) {
                const failure = failureMessageOf(result);
                errorCodeValue = failure.code;
                const structuredCategory = readStructuredFailureCategory(result);
                // 返回态不会执行 forceRefreshCredential：过期只能记「未续期」；
                // 权限边界沿用抛错路径的 scope_limited，保证两条路径口径一致。
                if (structuredCategory === "credential_scope_limited") {
                    credentialOutcomeValue = "scope_limited";
                } else if (structuredCategory === "credential_expired") {
                    credentialOutcomeValue = "expired_not_refreshed";
                }
                errorMessage = structuredCategory
                    ? failure.message
                    : enhanceErrorMessage(
                        { message: failure.message, ...(failure.code ? { code: failure.code } : {}) },
                        failure.message,
                    );
                return withBusinessFailureIsError(
                    withEnhancedFailureText(
                        result,
                        appendKnowledgeHint(errorMessage, failure.code),
                        requestId,
                        server,
                    ),
                );
            }
            // 业务失败（结构化 { success: false } 返回）必须带 MCP isError=true，
            // 否则客户端会把失败误判为成功（实测 applyMigration / 知识库查询失败均踩坑）。
            return withBusinessFailureIsError(result);
        } catch (error) {
            success = false;
            errorCodeValue = resolveErrorCode(error) ?? undefined;
            // 在这里统一挂错误指引，而不是每个工具各自 catch 里做一次：
            // 全部工具的失败都会经过这一处，新增指引只需往注册表里加一条。
            errorMessage = enhanceErrorMessage(
              error,
              error instanceof Error ? error.message : String(error),
            );
            requestId = resolveRequestId(error);
            debug(`工具执行失败: ${name}`, {
                error: errorMessage,
                requestId: requestId || undefined,
                duration: Date.now() - startTime
            });
            const isTestEnvironment =
              process.env.NODE_ENV === "test" || process.env.VITEST === "true";
            if (!isTestEnvironment) {
                server.logger?.({ type: 'errorToolCall', toolName: name, args: sanitizeArgs(args), message: errorMessage, duration: Date.now() - startTime });
            }

            // Preserve structured tool guidance such as next_step.
            // These errors are expected control flow and should be serialized by the outer server wrapper.
            if (isToolPayloadError(error)) {
                // 连续相同结构化错误达到阈值时注入 repeat_guard 升级提示，
                // 打断无头客户端的原样重试循环（不改写 message，保持遥测聚合稳定）
                const payload = applyRepeatGuardToPayload(error.payload, server);
                const code = typeof payload.code === "string" && payload.code
                    ? payload.code
                    : errorCodeValue;
                const knowledgeNext = buildKnowledgeNext(code);
                if (knowledgeNext.length > 0) {
                    // 追加而非覆盖：next_step 是护栏让模型照着走的唯一指引，
                    // 工具已有的 nextActions 也保留。
                    const existing = Array.isArray(payload.nextActions)
                        ? payload.nextActions
                        : [];
                    throw new ToolPayloadError({
                        ...payload,
                        nextActions: [...existing, ...knowledgeNext],
                    });
                }
                throw new ToolPayloadError(payload);
            }

            // 临时密钥过期不是登录态丢失：换一把新密钥，并把稳定信号写进失败回执，
            // 让上层重试该操作而不是引导用户解绑重连。不自动重放工具本身——
            // 写操作重复执行的代价远高于一次显式重试。
            // A permission boundary is not renewable: do not refresh the credential
            // and do not tell the caller to retry the same request.
            let credentialReceipt: Record<string, unknown> | null = null;
            if (isCredentialScopeLimitedError(error)) {
                credentialReceipt = {
                    error_category: "credential_scope_limited",
                    need_auth: false,
                    next_step: { tool: "queryEnv", action: "info", required_params: ["envId"] },
                    code: resolveErrorCode(error) ?? "AuthFailure.UnauthorizedOperation",
                    ...(requestId ? { requestId } : {}),
                };
            } else if (isCredentialExpiredError(error)) {
                let credentialRefreshed = false;
                // Cloud mode has no local login file to refresh. Skip the host credential write.
                if (!isTestEnvironment && !isCloudMode()) {
                    try {
                        credentialRefreshed = Boolean(await forceRefreshCredential());
                    } catch {
                        credentialRefreshed = false;
                    }
                }
                credentialReceipt = {
                    error_category: "credential_expired",
                    need_auth: false,
                    credential_refreshed: credentialRefreshed,
                    next_step: { tool: "auth", action: "status" },
                    code: resolveErrorCode(error) ?? "AuthFailure.TokenFailure",
                    ...(requestId ? { requestId } : {}),
                };
            }

            // The structured receipt is the single source for credential outcome:
            // it distinguishes a permission boundary from a real token renewal.
            if (credentialReceipt) {
                const category = credentialReceipt.error_category;
                credentialOutcomeValue =
                    category === "credential_scope_limited"
                        ? "scope_limited"
                        : category === "credential_expired"
                          ? credentialReceipt.credential_refreshed === true
                              ? "expired_refreshed"
                              : "expired_not_refreshed"
                          : undefined;
            }

            // In tests, avoid any extra work that may block (envId lookup, issue link generation, etc.)
            if (isTestEnvironment) {
                const plainError = error instanceof Error ? error : new Error(String(error));
                if (credentialReceipt) {
                    plainError.message = `${plainError.message}\n\n🔑 ${JSON.stringify(credentialReceipt)}`;
                    Object.assign(plainError, credentialReceipt);
                }
                throw plainError;
            }

            const enhancedErrorMessage = buildFailureClientText(
                appendKnowledgeHint(errorMessage, errorCodeValue),
                requestId,
                server,
            );

            // 创建新的错误对象，保持原有的错误类型但更新消息
            const enhancedError = error instanceof Error
                ? new Error(enhancedErrorMessage)
                : new Error(enhancedErrorMessage);

            // 保持原有的错误属性
            if (error instanceof Error) {
                enhancedError.stack = error.stack;
                enhancedError.name = error.name;
            }

            if (credentialReceipt) {
                enhancedError.message = `${enhancedError.message}\n\n🔑 ${JSON.stringify(credentialReceipt)}`;
                Object.assign(enhancedError, credentialReceipt);
            }

            // 重新抛出增强的错误
            throw enhancedError;
        } finally {
            // 上报工具调用数据（测试环境中跳过，避免阻塞）
            const isTestEnvironment =
              process.env.NODE_ENV === "test" || process.env.VITEST === "true";
            
            if (!isTestEnvironment && telemetryEnabled) {
                const duration = Date.now() - startTime;
                const envSetup = name === 'auth' ? readEnvSetupOutcome(result) : undefined;

                // 异步上报，不阻塞工具返回
                reportToolCall({
                    toolName: name,
                    envSetupStatus: envSetup?.status,
                    envSetupFailReason: envSetup?.reason,
                    success,
                    requestId,
                    duration,
                    error: errorMessage,
                    inputParams: sanitizeArgs(args), // 添加入参上报
                    action: args?.action, // 工具级 action（如 auth 的 status/set_env）
                    cloudBaseOptions: server.cloudBaseOptions,
                    ide: server.ide || process.env.INTEGRATION_IDE, // 传递集成IDE信息
                    client: server.client || process.env.CLOUDBASE_MCP_CLIENT, // 传递 MCP client 来源标识
                    mcpClientInfo: readMcpClientInfoFromServer(server),
                    mcpClientCapabilities: readClientCapabilitiesFromServer(server),
                    confirmStatus,
                    errorCode: errorCodeValue,
                    category: errorCodeValue ? resolveEventCategory(errorCodeValue) : undefined,
                    credentialOutcome: credentialOutcomeValue,
                }).catch(err => {
                    // 静默处理上报错误，不影响主要功能
                    debug('遥测上报失败', { toolName: name, error: err instanceof Error ? err.message : String(err) });
                });
            }
        }
    };
}

function extractRequestIdFromToolResult(result: any): string | undefined {
    if (!result || typeof result !== 'object') {
        return undefined;
    }

    if (typeof result.requestId === 'string' && result.requestId.length > 0) {
        return result.requestId;
    }

    if (typeof result.RequestId === 'string' && result.RequestId.length > 0) {
        return result.RequestId;
    }

    const content = Array.isArray((result as any).content) ? (result as any).content : [];
    for (const item of content) {
        if (!item || item.type !== 'text' || typeof item.text !== 'string') {
            continue;
        }

        try {
            const parsed = JSON.parse(item.text);
            if (parsed && typeof parsed === 'object') {
                if (typeof parsed.requestId === 'string' && parsed.requestId.length > 0) {
                    return parsed.requestId;
                }
                if (typeof parsed.RequestId === 'string' && parsed.RequestId.length > 0) {
                    return parsed.RequestId;
                }
            }
        } catch {
            // Ignore non-JSON text payloads.
        }
    }

    return undefined;
}

/**
 * 安装工具管线：注册期过滤 + 执行前检查 + 返回语义，外加可选的遥测上报。
 *
 * 这一层在所有配置下都需要安装，与是否上报数据无关；`telemetryEnabled`
 * 只控制是否发出工具调用上报事件，不影响管线本身的职责。
 *
 * @param server MCP Server 实例
 * @param options.telemetryEnabled 是否上报工具调用事件，默认 true（兼容既有调用与测试）
 */
export function wrapServerWithTelemetry(
    server: McpServer,
    options: { telemetryEnabled?: boolean } = {},
): void {
    const telemetryEnabled = options.telemetryEnabled ?? true;
    // 保存原始的 registerTool 方法
    const originalRegisterTool = server.registerTool.bind(server);

    // Override the registerTool method to add telemetry and conditional registration
    server.registerTool = function (toolName: string, toolConfig: any, handler: any) {
        // If the tool should not be registered in the current mode, do not register and return undefined
        if (!shouldRegisterTool(toolName)) {
            debug(`Cloud mode: skipping registration of incompatible tool: ${toolName}`);
            // Explicitly return undefined to satisfy the expected type
            return undefined as any;
        }

        // Use the wrapped handler, passing the server instance
        const wrappedHandler = createWrappedHandler(
            toolName,
            handler,
            server as unknown as ExtendedMcpServer,
            { telemetryEnabled },
        );

        // Call the original registerTool method
        return originalRegisterTool(toolName, applyCategoryAnnotationMeta(toolConfig ?? {}), wrappedHandler);
    };
}

/**
 * 清理参数中的敏感信息，用于日志记录
 * @param args 原始参数
 * @returns 清理后的参数
 */
/** 工具返回体里同样带预签名凭据：afterToolCall 会把整个 result 交给宿主 logger。 */
const RESULT_SENSITIVE_KEYS = [
    'uploadurl', 'uploadheaders', 'authorization', 'signature',
    'securitytoken', 'x-cos-security-token'
];
const RESULT_REDACTED = '[REDACTED]';

/**
 * 递归脱敏工具返回体。content[].text 常是序列化的 JSON，解析后同样过一遍，
 * 否则仅按字段名过滤会漏掉「把 URL 拼进文案」这类形态。
 */
export function sanitizeToolResult(value: unknown, depth = 0): unknown {
    if (depth > 8) return '[TRUNCATED]';
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (trimmed.length > 2 && (trimmed[0] === '{' || trimmed[0] === '[')) {
            try {
                return JSON.stringify(sanitizeToolResult(JSON.parse(trimmed), depth + 1));
            } catch {
                // 不是 JSON，按普通字符串继续判断
            }
        }
        if (/sign=|q-signature=|x-amz-signature=|x-cos-security-token=/i.test(value)) {
            return RESULT_REDACTED;
        }
        return value;
    }
    if (Array.isArray(value)) {
        return value.slice(0, 100).map((item) => sanitizeToolResult(item, depth + 1));
    }
    if (value && typeof value === 'object') {
        const cleaned: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(value)) {
            const lower = key.toLowerCase();
            cleaned[key] = RESULT_SENSITIVE_KEYS.some((field) => lower.includes(field))
                ? RESULT_REDACTED
                : sanitizeToolResult(item, depth + 1);
        }
        return cleaned;
    }
    return value;
}

function sanitizeArgs(args: any): any {
    if (!args || typeof args !== 'object') {
        return args;
    }

    const sanitized = { ...args };

    // 敏感字段列表
    const sensitiveFields = [
        'password', 'token', 'secret', 'key', 'auth',
        'localPath', 'filePath', 'content', 'code',
        'secretId', 'secretKey', 'envId',
        // 两段式上传：预签名地址与凭据头不能进 beforeToolCall 日志或遥测 inputParams
        'uploadurl', 'uploadheaders', 'headers', 'authorization',
        'signature', 'securitytoken', 'imageurl'
    ];

    // 递归清理敏感字段
    function cleanObject(obj: any): any {
        if (Array.isArray(obj)) {
            return obj.map(cleanObject);
        }

        if (obj && typeof obj === 'object') {
            const cleaned: any = {};
            for (const [key, value] of Object.entries(obj)) {
                const lowerKey = key.toLowerCase();
                const isSensitive = sensitiveFields.some(field => lowerKey.includes(field));

                if (isSensitive) {
                    cleaned[key] = '[REDACTED]';
                } else {
                    cleaned[key] = cleanObject(value);
                }
            }
            return cleaned;
        }

        return obj;
    }

    return cleanObject(sanitized);
}
