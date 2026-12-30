import type { RequestId } from "@modelcontextprotocol/sdk/types.js";
import { t } from "../i18n/index.js";
import { CONFIRMATION_TIMEOUT_MS } from "./confirmation-guard.js";
import {
    isFormElicitationSupported,
    isUrlElicitationSupported,
    requestUrlElicitation,
} from "./elicitation.js";
import { debug } from "./logger.js";
import { getConsoleDevUrl } from "./site-map.js";

/**
 * Credential / secret INPUT guidance.
 *
 * MCP form elicitation MUST NOT collect passwords, API keys, or tokens. When a
 * call is trying to obtain a credential, this guard points the user at the
 * CloudBase console entry page:
 *   - URL-mode clients get an elicitation/create with mode=url
 *   - clients without URL mode get the same console URL as text
 *   - form mode is never used to collect the secret
 *
 * The last-resort `auth(login_by_api_key)` path that already carries a key in
 * arguments is left to the existing credential-write confirmation; this guard
 * only covers the "please provide a credential" input case.
 */

export type CredentialInputServer = {
    server?: {
        getClientCapabilities?: () => unknown;
        elicitInput?: (params: any, options?: any) => Promise<any>;
    };
    cloudBaseOptions?: { envId?: string; site?: string };
    ide?: string;
    client?: string;
};

export type CredentialInputDecision =
    | { intercept: false; status: "not_applicable" | "accepted" }
    | {
          intercept: true;
          status: "guided" | "cancelled" | "timeout" | "error" | "unsupported";
          result: {
              content: Array<{ type: "text"; text: string }>;
              structuredContent: Record<string, unknown>;
          };
      };

const CREDENTIAL_FIELD_PATTERN =
    /^(password|passwd|api[_-]?key|secret|secretid|secretkey|token|access[_-]?key|private[_-]?key)$/i;

function asText(value: unknown): string | undefined {
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function consoleEntryUrl(server: CredentialInputServer, envId?: string): string {
    return getConsoleDevUrl(envId, undefined, server.cloudBaseOptions?.site);
}

/** True when a form schema (or field name) would collect a credential. */
export function formSchemaCollectsCredentials(schema: unknown): boolean {
    if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
        return false;
    }
    const properties = (schema as { properties?: unknown }).properties;
    if (!properties || typeof properties !== "object" || Array.isArray(properties)) {
        return false;
    }
    return Object.keys(properties as Record<string, unknown>).some((name) =>
        CREDENTIAL_FIELD_PATTERN.test(name),
    );
}

export function isCredentialFieldName(field: string): boolean {
    return CREDENTIAL_FIELD_PATTERN.test(field);
}

/**
 * Calls that are asking the user to supply a credential, rather than already
 * carrying one. Today that is `auth(login_by_api_key)` with a missing key.
 */
export function isCredentialInputCall(toolName: string, args: unknown): boolean {
    if (toolName !== "auth") {
        return false;
    }
    const record = (args ?? {}) as Record<string, unknown>;
    if (record.action !== "login_by_api_key") {
        return false;
    }
    return !asText(record.apiKey);
}

function guidedResult(
    status: "guided" | "cancelled" | "timeout" | "error" | "unsupported",
    text: string,
    toolName: string,
): CredentialInputDecision {
    return {
        intercept: true,
        status,
        result: {
            content: [{ type: "text", text }],
            structuredContent: { status, executed: false, tool: toolName },
        },
    };
}

function fallbackText(consoleUrl: string): string {
    return [
        t("credential.input.consoleFallback", { url: consoleUrl }),
        t("credential.input.neverPaste"),
        "[credential-input] status=guided executed=false",
    ].join("\n");
}

/**
 * Guide credential input through URL-mode elicitation or console text.
 * Never opens a form, and never echoes a secret.
 */
export async function guideCredentialInput(
    server: CredentialInputServer,
    params: { toolName: string; args: unknown; extra?: { requestId?: RequestId } },
): Promise<CredentialInputDecision> {
    if (!isCredentialInputCall(params.toolName, params.args)) {
        return { intercept: false, status: "not_applicable" };
    }

    const record = (params.args ?? {}) as Record<string, unknown>;
    const envId = asText(record.apiKeyEnvId) ?? asText(record.envId) ?? server.cloudBaseOptions?.envId;
    const consoleUrl = consoleEntryUrl(server, envId);

    // Form mode must never collect credentials, even if the client supports form.
    let formCapable = false;
    try {
        formCapable = isFormElicitationSupported(server);
    } catch (error) {
        debug("failed to read form elicitation capability during credential input", {
            tool: params.toolName,
            error: error instanceof Error ? error.message : String(error),
        });
    }
    if (formCapable) {
        debug("form elicitation is available but credential input refuses form mode", {
            tool: params.toolName,
        });
    }

    let urlCapable = false;
    try {
        urlCapable = isUrlElicitationSupported(server);
    } catch (error) {
        debug("failed to read URL elicitation capability during credential input", {
            tool: params.toolName,
            error: error instanceof Error ? error.message : String(error),
        });
    }

    if (!urlCapable) {
        return guidedResult("unsupported", fallbackText(consoleUrl), params.toolName);
    }

    let outcome;
    try {
        outcome = await requestUrlElicitation(server, {
            message: t("credential.input.urlMessage", { url: consoleUrl }),
            url: consoleUrl,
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
        return guidedResult(
            "error",
            [t("credential.input.error", { reason }), fallbackText(consoleUrl)].join("\n"),
            params.toolName,
        );
    }

    if (outcome.status === "accepted") {
        return guidedResult(
            "guided",
            [
                t("credential.input.afterUrl", { url: consoleUrl }),
                t("credential.input.neverPaste"),
                "[credential-input] status=guided executed=false",
            ].join("\n"),
            params.toolName,
        );
    }

    if (outcome.status === "timeout") {
        return guidedResult(
            "timeout",
            [
                t("credential.input.timeout", { seconds: Math.round(CONFIRMATION_TIMEOUT_MS / 1000) }),
                fallbackText(consoleUrl),
            ].join("\n"),
            params.toolName,
        );
    }

    if (outcome.status === "declined") {
        return guidedResult(
            "cancelled",
            [t("credential.input.cancelled"), fallbackText(consoleUrl)].join("\n"),
            params.toolName,
        );
    }

    if (outcome.status === "unsupported") {
        return guidedResult("unsupported", fallbackText(consoleUrl), params.toolName);
    }

    return guidedResult(
        "error",
        [t("credential.input.error", { reason: outcome.reason ?? "unknown" }), fallbackText(consoleUrl)].join(
            "\n",
        ),
        params.toolName,
    );
}
