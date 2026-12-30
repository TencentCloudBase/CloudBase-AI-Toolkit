import type { RequestId } from "@modelcontextprotocol/sdk/types.js";
import { readDisplayedEnvId } from "./env-binding.js";
import { t } from "../i18n/index.js";
import { isFormElicitationSupported, requestChoiceElicitation } from "./elicitation.js";
import { resolveBillingDisclosure } from "./billing-disclosure.js";
import {
    destructiveConfirmationKeys,
    isBillableActionKey,
    isFailClosedAction,
    resolveDestructiveAction,
} from "./destructive-actions.js";
import { debug } from "./logger.js";
import { isSkippedByList, parseSkipList } from "./skip-list.js";

/**
 * 破坏性动作的**执行前确认**（护栏，不是安全边界）。
 *
 * 定位：让一次不可逆的删除，在执行前变成一次看得见的选择。四条设计取舍：
 *
 *   1. **客户端没声明 form 能力 ⇒ 分两种**：`FAIL_CLOSED_RULES` 上那一档（一次调用删掉一整块数据、
 *      且平台没有回收站）**不执行**，返回「去控制台操作」；其余动作照常执行（不阻塞）。
 *      判据与名单在 `destructive-actions.ts`，这里只管"问不了人时用哪个处置"。
 *   2. **客户端自行应答（< 500ms）不算「人的决定」**：用户把客户端设成完全访问/不询问，本身就是在说
 *      "别问我"，拦住他等于替他做决定。这类应答按"未询问"放行，可用
 *      `CLOUDBASE_MCP_ELICIT_AUTO_APPROVE=block` 反过来拦下。判据是耗时，不是 `action` 的值。
 *   3. **被拦下时返回正常结果**（`isError` 不置位、`structuredContent` 里不放 `success`）：
 *      标成失败会让客户端渲染成出错、模型可能自动重试同一个删除。注意包装层会把
 *      `structuredContent.success === false` 自动标成 MCP 错误（见 tool-result.ts），所以这里不能带 `success`。
 *   4. **处置可由环境变量降级**：`CLOUDBASE_MCP_DESTRUCTIVE_POLICY=observe` 只记录不拦，
 *      `=allow` 完全回到引入 fail-closed 之前的行为。用于排查"拦得对不对"，不作默认。
 *
 * 首次接线点：`tool-wrapper.ts` 的 `createWrappedHandler`（全部工具的唯一必经之路）。
 */

/** 确认窗口：必须窄于客户端的请求超时（60s），否则窗口会先被客户端关掉 */
export const CONFIRMATION_TIMEOUT_MS = 45_000;

/** 客户端自行应答的临界值。实测：客户端自行应答 0~2ms，人读完文案点按钮约 1s 以上 */
export const AUTO_ANSWER_THRESHOLD_MS = 500;

/** 逗号分隔的跳过清单：可写 `工具名` 或 `工具名.action`，区分大小写，无通配 */
export const SKIP_ENV_NAME = "CLOUDBASE_MCP_SKIP_ELICITATIONS";

/** 客户端自行应答时是否放行：`allow`（默认）/ `block` */
export const AUTO_APPROVE_ENV_NAME = "CLOUDBASE_MCP_ELICIT_AUTO_APPROVE";

/**
 * 客户端问不了人时的处置：
 *   `block`（默认）—— `FAIL_CLOSED_RULES` 那一档不执行；
 *   `observe`       —— 只标记 `would_block`，照常执行（排查用）；
 *   `allow`         —— 完全回到没接 fail-closed 之前的行为。
 */
export const DESTRUCTIVE_POLICY_ENV = "CLOUDBASE_MCP_DESTRUCTIVE_POLICY";

export type DestructivePolicy = "block" | "observe" | "allow";

export type ConfirmationStatus =
    | "not_applicable"
    | "accepted"
    | "auto_approved"
    | "auto_approved_blocked"
    | "skipped"
    | "unsupported"
    | "would_block"
    | "cancelled"
    | "timeout"
    | "error";

/** 包装层只需要知道两件事：要不要拦、以及拦下时返回什么 */
export type GuardDecision =
    | { intercept: false; status: ConfirmationStatus }
    | {
          intercept: true;
          status: ConfirmationStatus;
          result: {
              content: Array<{ type: "text"; text: string }>;
              structuredContent: Record<string, unknown>;
          };
      };

export type ConfirmationServer = {
    server?: {
        getClientCapabilities?: () => unknown;
        elicitInput?: (params: any, options?: any) => Promise<any>;
    };
    cloudBaseOptions?: { envId?: string; site?: string; region?: string };
    ide?: string;
    client?: string;
};

let warnedSkipEntries = false;

/**
 * 跳过清单的合法取值：名单内的工具名，或 `工具名.action`。
 * 未知取值**显式告警但只告警一次** —— 静默忽略会让用户以为已经关掉了。
 * （不做成启动即退出：一个拼错的变量名不该让整个 MCP 服务不可用。）
 */
function knownSkipNames(): Set<string> {
    const names = new Set<string>();
    for (const key of destructiveConfirmationKeys()) {
        names.add(key);
        names.add(key.slice(0, key.indexOf(".")));
    }
    return names;
}

export function readSkipList(): string[] {
    const entries = parseSkipList(process.env[SKIP_ENV_NAME]);
    const known = knownSkipNames();
    const unknown = entries.filter((entry) => !known.has(entry));
    if (unknown.length > 0 && !warnedSkipEntries) {
        warnedSkipEntries = true;
        console.error(
            `[cloudbase-mcp] ${SKIP_ENV_NAME} 含无法识别的条目，已忽略：${unknown.join(", ")}。` +
                `合法取值（区分大小写、无通配）：${[...known].sort().join(", ")}`,
        );
    }
    return entries;
}

/** 本次调用是否需要跳过确认 */
export function isSkipped(actionKey: string): boolean {
    const toolName = actionKey.slice(0, actionKey.indexOf("."));
    return isSkippedByList(readSkipList(), toolName, actionKey);
}

/** 客户端自行应答时是否放行；取值非法时告警并回落默认（放行） */
export function readAutoApprovePolicy(): "allow" | "block" {
    const raw = (process.env[AUTO_APPROVE_ENV_NAME] || "allow").trim().toLowerCase();
    if (raw === "allow" || raw === "block") {
        return raw;
    }
    console.error(
        `[cloudbase-mcp] ${AUTO_APPROVE_ENV_NAME} 只接受 allow / block，收到 "${raw}"，按 allow 处理。`,
    );
    return "allow";
}

/** 无 elicitation 能力时的处置；取值非法时告警并回落默认（拦截） */
export function readDestructivePolicy(): DestructivePolicy {
    const raw = (process.env[DESTRUCTIVE_POLICY_ENV] || "").trim().toLowerCase();
    if (raw === "observe" || raw === "allow") {
        return raw;
    }
    if (raw && raw !== "block") {
        console.error(
            `[cloudbase-mcp] ${DESTRUCTIVE_POLICY_ENV} 只接受 block / observe / allow，收到 "${raw}"，按 block 处理。`,
        );
    }
    return "block";
}

function resolveEnvId(server: ConfirmationServer): string {
    return readDisplayedEnvId(server.cloudBaseOptions?.envId) ?? t("confirmation.message.unknownEnv");
}

function blockedText(
    status: ConfirmationStatus,
    actionKey: string,
    targetInfo: { resource: string; envId: string },
    params: Record<string, string | number>,
): string {
    const billable = isBillableActionKey(actionKey);
    const keyByStatus = {
        cancelled: "confirmation.blocked.cancelled",
        timeout: billable ? "confirmation.blocked.timeoutBillable" : "confirmation.blocked.timeout",
        error: "confirmation.blocked.error",
        auto_approved_blocked: "confirmation.blocked.autoApprovedBlocked",
        unsupported: billable
            ? "confirmation.blocked.unsupportedBillable"
            : "confirmation.blocked.unsupported",
    } as const;
    const reasonKey = keyByStatus[status as keyof typeof keyByStatus] ?? "confirmation.blocked.error";
    return [
        t(reasonKey, params),
        t("confirmation.blocked.target", targetInfo),
        t("confirmation.hint.release", { action: actionKey }),
        `[elicit] status=${status} executed=false`,
    ].join("\n");
}

/**
 * 命中名单时先确认再执行。返回 `intercept: true` 表示**不要执行**，把 `result` 原样返回给客户端。
 * 任何内部异常都不能让工具调用失败：出错时按"未执行"处理（不同错误，也不放行）。
 */
export async function guardDestructiveAction(
    server: ConfirmationServer,
    params: { toolName: string; args: unknown; extra?: { requestId?: RequestId } },
): Promise<GuardDecision> {
    const resolved = resolveDestructiveAction(params.toolName, params.args);
    if (!resolved) {
        return { intercept: false, status: "not_applicable" };
    }
    const { key, spec } = resolved;

    if (isSkipped(key)) {
        debug("破坏性动作命中跳过清单，按不确认执行", { tool: params.toolName, action: key });
        return { intercept: false, status: "skipped" };
    }

    // 客户端没声明 form 能力 ⇒ 问不了人。只有「删掉一整块数据、且没有回收站」那一档不执行，
    // 其余照常执行 —— 否则删一行、删一个文件的日常操作会被全部挡掉。
    // 能力读取本身异常时同样按"不支持"处理：这时候也没法弹，但绝不能因此让工具调用失败。
    let formCapable = false;
    try {
        formCapable = isFormElicitationSupported(server);
    } catch (error) {
        debug("读取 elicitation 能力失败，按不支持处理", {
            tool: params.toolName,
            error: error instanceof Error ? error.message : String(error),
        });
    }
    if (!formCapable) {
        const policy = readDestructivePolicy();
        if (policy !== "allow" && isFailClosedAction(key, params.args)) {
            const target = spec.target((params.args ?? {}) as Record<string, unknown>);
            const targetInfo = {
                resource: target.resource ?? t("confirmation.message.unknownResource"),
                envId: resolveEnvId(server),
            };
            if (policy === "observe") {
                debug("命中 fail-closed，但策略为 observe：记录后照常执行", {
                    tool: params.toolName,
                    action: key,
                    wouldBlock: true,
                });
                return { intercept: false, status: "would_block" };
            }
            debug("命中 fail-closed 且客户端无法确认，拒绝执行", { tool: params.toolName, action: key });
            return {
                intercept: true,
                status: "unsupported",
                result: {
                    content: [{ type: "text", text: blockedText("unsupported", key, targetInfo, {}) }],
                    structuredContent: { status: "unsupported", executed: false, tool: params.toolName },
                },
            };
        }
        return { intercept: false, status: "unsupported" };
    }

    // 非删除类动作可以在 spec 里覆盖按钮文案（例如 Realtime 改 Suspend 只是断连）
    const confirmLabel = t(spec.confirmLabelKey ?? "confirmation.option.confirm");
    const cancelLabel = t("confirmation.option.cancel");
    const target = spec.target((params.args ?? {}) as Record<string, unknown>);
    const targetInfo = {
        resource: target.resource ?? t("confirmation.message.unknownResource"),
        envId: resolveEnvId(server),
    };

    const billing =
        spec.billable || isBillableActionKey(key)
            ? await resolveBillingDisclosure({
                  actionKey: key,
                  args: (params.args ?? {}) as Record<string, unknown>,
                  envId: server.cloudBaseOptions?.envId,
                  cloudBaseOptions: server.cloudBaseOptions,
              })
            : undefined;

    let outcome;
    try {
        outcome = await requestChoiceElicitation(server, {
            message: t(target.messageKey ?? spec.messageKey, {
                resource: targetInfo.resource,
                ...(typeof target.count === "number" ? { count: target.count } : {}),
                envId: targetInfo.envId,
                ...(billing
                    ? {
                          resourceType: billing.resourceType,
                          pricing: billing.pricing,
                          billingCycle: billing.billingCycle,
                      }
                    : {}),
            }),
            field: "confirm",
            // 受控选项：客户端只能回这两个值之一（不接受自由文本，见 MCP 规范 MUST NOT）
            options: [confirmLabel, cancelLabel],
            // 默认落在"取消"上：默认值就是"不执行"
            defaultOption: cancelLabel,
            timeoutMs: CONFIRMATION_TIMEOUT_MS,
            context: {
                toolName: params.toolName,
                ide: server.ide,
                client: server.client,
                relatedRequestId: params.extra?.requestId,
                cloudBaseOptions: server.cloudBaseOptions,
            },
        });
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return {
            intercept: true,
            status: "error",
            result: {
                content: [{ type: "text", text: blockedText("error", key, targetInfo, { reason }) }],
                structuredContent: { status: "error", executed: false, tool: params.toolName },
            },
        };
    }

    // 表单里选了"确认"才算同意
    if (outcome.status === "accepted" && outcome.value === confirmLabel) {
        debug("破坏性动作已确认", { tool: params.toolName, action: key, durationMs: outcome.durationMs });
        return { intercept: false, status: "accepted" };
    }

    /** 拦下并给出说明；`durationMs` 只用于把"你点的取消"和"自动审批被拦"区分开 */
    const block = (status: ConfirmationStatus, extraParams: Record<string, string | number> = {}) => ({
        intercept: true as const,
        status,
        result: {
            content: [{ type: "text" as const, text: blockedText(status, key, targetInfo, extraParams) }],
            structuredContent: { status, executed: false, tool: params.toolName },
        },
    });

    // 客户端**填了表单**却选了取消 ⇒ 按取消处理。回得再快也不改变"它明确回了取消"这件事。
    if (outcome.status === "accepted") {
        return block("cancelled", { durationMs: outcome.durationMs, reason: "form_returned_cancel_option" });
    }

    // Instant decline/cancel is treated as "client is in auto-approve mode" only
    // for non-billable destructive actions. Billable creates must never run on a
    // fast Esc or client decline: that would silently provision a paid resource.
    if (outcome.status === "declined") {
        const instant = outcome.durationMs < AUTO_ANSWER_THRESHOLD_MS;
        const billable = Boolean(spec.billable) || isBillableActionKey(key);
        if (!billable && instant && readAutoApprovePolicy() === "allow") {
            debug("客户端自行应答，按未询问放行", {
                tool: params.toolName,
                action: key,
                durationMs: outcome.durationMs,
            });
            return { intercept: false, status: "auto_approved" };
        }
        if (billable) {
            return block("cancelled", { durationMs: outcome.durationMs, reason: outcome.reason });
        }
        return instant
            ? block("auto_approved_blocked", { durationMs: outcome.durationMs })
            : block("cancelled", { durationMs: outcome.durationMs, reason: outcome.reason });
    }

    if (outcome.status === "timeout") {
        return block("timeout", { seconds: Math.round(CONFIRMATION_TIMEOUT_MS / 1000) });
    }

    // 其余（error / 回值不在选项内 / elicitInput 不可用）一律不放行
    return block("error", { reason: outcome.reason ?? "unknown" });
}
