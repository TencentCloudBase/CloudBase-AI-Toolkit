import { randomUUID } from "node:crypto";
import type { RequestId } from "@modelcontextprotocol/sdk/types.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { debug } from "./logger.js";
import {
    extractClientCapabilities,
    reportElicitationResult,
    type McpClientCapabilities,
    type McpClientInfo,
} from "./telemetry.js";

/**
 * 表单式 elicitation 的发起 + 结果上报（specs/mcp-adoption-levers 需求 5 / 任务 16）。
 *
 * 协议上两条硬约束，决定了这里的形状：
 *   1. **服务端不能主动发起 elicitation**，只能在**处理某次在途请求时**请求输入
 *      ⇒ 所以必须有 `relatedRequestId`（工具 handler 的 extra.requestId），不能"连上就弹"。
 *   2. **表单模式禁止收密码 / API key / token**（规范的 MUST NOT；凭据走 URL 模式）
 *      ⇒ 本模块只问「选择题」这一类非敏感输入。
 *
 * 上报口径（A4）：`requested` / `accepted` / `declined` / `timeout` / `unsupported` / `error`。
 * `unsupported` 与 `declined` 必须分开 —— 前者是「压根没弹」（客户端没声明能力），
 * 后者是「弹了但用户拒了」，两者处置完全不同。
 *
 * @todo 本模块**尚未接线**：发起方（挂在 `auth` 上，`specs/mcp-adoption-levers` 任务 10）
 *   属另一个改动项，落地前不会产生任何 `toolkit_elicitation` 事件。先落地它是因为
 *   埋点字段与事件形状是验收对象，且这段逻辑（能力判定 / 超时 / 四种终态 / 不抛错）
 *   与接线位置无关 —— 接线时只需要一次调用 + 一个回退分支。
 */

/** 默认超时：规范建议交互 ≤3~5 步且必须有超时，避免把工具调用挂死 */
export const ELICITATION_DEFAULT_TIMEOUT_MS = 60_000;

export type ChoiceOutcome =
    | { status: 'accepted'; value: string; durationMs: number }
    | { status: 'declined' | 'timeout' | 'unsupported' | 'error'; reason: string; durationMs: number };

/**
 * `durationMs` 是调用方区分「人答的」与「客户端自行答的」的唯一判据（实测：客户端自行应答 0~2ms，
 * 人读完文案再点按钮约 1s 以上），所以它必须随结果一起返回，而不只进遥测。
 */

export type ElicitationContext = {
    /** 发起 elicitation 的工具名（如 auth） */
    toolName?: string;
    ide?: string;
    client?: string;
    mcpClientInfo?: McpClientInfo;
    cloudBaseOptions?: any;
    /** 在途请求 id：协议要求 elicitation 与某次请求关联 */
    relatedRequestId?: RequestId;
};

type ElicitationCapableServer = {
    server?: {
        getClientCapabilities?: () => unknown;
        elicitInput?: (params: any, options?: any) => Promise<any>;
    };
};

/**
 * 客户端是否声明了表单式 elicitation。
 * 空 `{}` 在 SDK 里会被预处理成 `{ form: {} }`，所以这里只认 `elicitationForm`。
 */
export function isFormElicitationSupported(server: ElicitationCapableServer): boolean {
    const caps = extractClientCapabilities(server?.server?.getClientCapabilities?.());
    return Boolean(caps?.elicitationForm);
}

/** 只读取能力，不触发调用；供工具在拼返回内容时决定走表单还是走文本 */
export function readCapabilitiesForElicitation(
    server: ElicitationCapableServer,
): McpClientCapabilities | undefined {
    return extractClientCapabilities(server?.server?.getClientCapabilities?.());
}

/**
 * Whether the client declared URL-mode elicitation. Credential / secret input
 * uses this path; form mode must never collect those values.
 */
export function isUrlElicitationSupported(server: ElicitationCapableServer): boolean {
    const caps = extractClientCapabilities(server?.server?.getClientCapabilities?.());
    return Boolean(caps?.elicitationUrl);
}

const CREDENTIAL_FIELD_PATTERN =
    /^(password|passwd|api[_-]?key|secret|secretid|secretkey|token|access[_-]?key|private[_-]?key)$/i;

/** Form elicitation must never ask for a credential field (MCP MUST NOT). */
export function isCredentialElicitationField(field: string): boolean {
    return CREDENTIAL_FIELD_PATTERN.test(field);
}

/**
 * 发一次单选表单，并把结果上报。**任何失败都不抛错**（降级由调用方决定），
 * 返回值只描述发生什么，便于调用方回退到文本引导。
 */
export async function requestChoiceElicitation(
    server: ElicitationCapableServer,
    params: {
        message: string;
        /** 字段名（上报用，同时是回传的 key） */
        field: string;
        options: string[];
        defaultOption?: string;
        timeoutMs?: number;
        context?: ElicitationContext;
    },
): Promise<ChoiceOutcome> {
    const { message, field, options, defaultOption, context } = params;
    const timeoutMs = params.timeoutMs ?? ELICITATION_DEFAULT_TIMEOUT_MS;
    const report = (phase: Parameters<typeof reportElicitationResult>[0]['phase'], extra: {
        durationMs?: number;
        value?: string;
        error?: string;
    } = {}) =>
        reportElicitationResult({
            phase,
            field,
            optionCount: options.length,
            toolName: context?.toolName,
            ide: context?.ide,
            client: context?.client,
            mcpClientInfo: context?.mcpClientInfo,
            cloudBaseOptions: context?.cloudBaseOptions,
            mcpClientCapabilities: readCapabilitiesForElicitation(server),
            ...extra,
        }).catch(() => undefined);

    if (isCredentialElicitationField(field)) {
        await report('error', { error: 'form_mode_refuses_credentials' });
        return { status: 'error', reason: 'form_mode_refuses_credentials', durationMs: 0 };
    }

    if (!isFormElicitationSupported(server)) {
        await report('unsupported');
        return { status: 'unsupported', reason: 'client_declares_no_form_elicitation', durationMs: 0 };
    }

    // ⚠️ 必须**保留接收者**调用（`target.elicitInput(...)`）：SDK 的 elicitInput 是原型方法，
    // 内部读 `this._clientCapabilities`。摘成 `const fn = target.elicitInput; fn(...)` 会把 `this`
    // 丢掉，抛 `TypeError: Cannot read properties of undefined (reading '_clientCapabilities')`,
    // 表现为"弹不出确认框、被 fail-closed 拦下"。（2026-10-14 端到端实测）
    const target = server?.server;
    if (!target || typeof target.elicitInput !== 'function') {
        await report('error', { error: 'elicitInput_unavailable' });
        return { status: 'error', reason: 'elicitInput_unavailable', durationMs: 0 };
    }

    await report('requested');
    const startedAt = Date.now();

    try {
        const result = await target.elicitInput(
            {
                mode: 'form',
                message,
                // 单选题：字段类型是 string + enum。**不放 password 类字段**（规范禁止）。
                requestedSchema: {
                    type: 'object',
                    properties: {
                        [field]: {
                            type: 'string',
                            enum: options,
                            ...(defaultOption ? { default: defaultOption } : {}),
                        },
                    },
                    required: [field],
                },
            },
            {
                // 与在途请求关联；同时给 SDK 一个超时，避免悬挂的 elicitation 拖住会话
                ...(context?.relatedRequestId !== undefined
                    ? { relatedRequestId: context.relatedRequestId }
                    : {}),
                timeout: timeoutMs,
            },
        );

        const durationMs = Date.now() - startedAt;
        const action = result?.action;

        if (action === 'accept') {
            const raw = result?.content?.[field];
            const value = typeof raw === 'string' ? raw : '';
            if (!options.includes(value)) {
                // 客户端回了个不在选项里的值：协议用法有误，按 error 上报而不是当成功
                await report('error', { durationMs, error: `unexpected_value:${value.slice(0, 40)}` });
                return { status: 'error', reason: 'unexpected_value', durationMs };
            }
            await report('accepted', { durationMs, value });
            return { status: 'accepted', value, durationMs };
        }

        if (action === 'decline' || action === 'cancel') {
            // cancel 也归到 declined（用户没作答），原始动作放 error 里保留可区分性
            await report('declined', { durationMs, error: action === 'cancel' ? 'cancel' : undefined });
            return { status: 'declined', reason: action, durationMs };
        }

        await report('error', { durationMs, error: `unexpected_action:${String(action).slice(0, 40)}` });
        return { status: 'error', reason: `unexpected_action:${String(action)}`, durationMs };
    } catch (err) {
        const durationMs = Date.now() - startedAt;
        const isTimeout = err instanceof McpError && err.code === ErrorCode.RequestTimeout;
        if (isTimeout) {
            await report('timeout', { durationMs });
            return { status: 'timeout', reason: `no_answer_within_${timeoutMs}ms`, durationMs };
        }
        const reason = err instanceof Error ? err.message : String(err);
        debug('elicitation 失败，调用方应回退到文本引导', { field, error: reason });
        await report('error', { durationMs, error: reason });
        return { status: 'error', reason, durationMs };
    }
}

/**
 * URL-mode elicitation for out-of-band credential / secret input.
 * Returns the same four terminal outcomes as form elicitation and uses the
 * existing telemetry contract (no new fields). Never returns a secret.
 */
export async function requestUrlElicitation(
    server: ElicitationCapableServer,
    params: {
        message: string;
        url: string;
        timeoutMs?: number;
        context?: ElicitationContext;
    },
): Promise<ChoiceOutcome> {
    const { message, url, context } = params;
    const timeoutMs = params.timeoutMs ?? ELICITATION_DEFAULT_TIMEOUT_MS;
    const field = "url";
    const report = (phase: Parameters<typeof reportElicitationResult>[0]["phase"], extra: {
        durationMs?: number;
        value?: string;
        error?: string;
    } = {}) =>
        reportElicitationResult({
            phase,
            field,
            optionCount: 0,
            toolName: context?.toolName,
            ide: context?.ide,
            client: context?.client,
            mcpClientInfo: context?.mcpClientInfo,
            cloudBaseOptions: context?.cloudBaseOptions,
            mcpClientCapabilities: readCapabilitiesForElicitation(server),
            ...extra,
        }).catch(() => undefined);

    if (!isUrlElicitationSupported(server)) {
        await report("unsupported");
        return { status: "unsupported", reason: "client_declares_no_url_elicitation", durationMs: 0 };
    }

    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        await report("error", { error: "invalid_url" });
        return { status: "error", reason: "invalid_url", durationMs: 0 };
    }
    if (parsed.protocol !== "https:") {
        await report("error", { error: "url_must_be_https" });
        return { status: "error", reason: "url_must_be_https", durationMs: 0 };
    }

    const target = server?.server;
    if (!target || typeof target.elicitInput !== "function") {
        await report("error", { error: "elicitInput_unavailable" });
        return { status: "error", reason: "elicitInput_unavailable", durationMs: 0 };
    }

    await report("requested");
    const startedAt = Date.now();

    try {
        const result = await target.elicitInput(
            {
                mode: "url",
                message,
                elicitationId: randomUUID(),
                url: parsed.toString(),
            },
            {
                ...(context?.relatedRequestId !== undefined
                    ? { relatedRequestId: context.relatedRequestId }
                    : {}),
                timeout: timeoutMs,
            },
        );

        const durationMs = Date.now() - startedAt;
        const action = result?.action;

        if (action === "accept") {
            // URL mode does not return the secret. The only accepted value is a marker.
            await report("accepted", { durationMs, value: "opened" });
            return { status: "accepted", value: "opened", durationMs };
        }

        if (action === "decline" || action === "cancel") {
            await report("declined", { durationMs, error: action === "cancel" ? "cancel" : undefined });
            return { status: "declined", reason: action, durationMs };
        }

        await report("error", { durationMs, error: `unexpected_action:${String(action).slice(0, 40)}` });
        return { status: "error", reason: `unexpected_action:${String(action)}`, durationMs };
    } catch (err) {
        const durationMs = Date.now() - startedAt;
        const isTimeout = err instanceof McpError && err.code === ErrorCode.RequestTimeout;
        if (isTimeout) {
            await report("timeout", { durationMs });
            return { status: "timeout", reason: `no_answer_within_${timeoutMs}ms`, durationMs };
        }
        const reason = err instanceof Error ? err.message : String(err);
        debug("URL elicitation failed; caller should fall back to console text", { error: reason });
        await report("error", { durationMs, error: reason });
        return { status: "error", reason, durationMs };
    }
}
