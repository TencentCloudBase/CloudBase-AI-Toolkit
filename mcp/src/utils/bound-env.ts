/**
 * The credential-bound environment, in one place.
 *
 * An envId reaches a tool call from several directions: the value the model
 * passed, the project file, the `env use` cache, the login state. Only one of
 * them is a **permission boundary** — the environment an environment-scoped
 * credential (API Key / host-issued federated STS) was issued for. The rest are
 * preferences. When a preference disagrees with the boundary the request dies
 * in the data plane as `AuthFailure.UnauthorizedOperation`, which tells the
 * caller nothing about the cause.
 *
 * `getBoundEnvId()` answers that single question. Callers compare it with the
 * envId they are about to use and fail with an attributable code instead.
 *
 * Deliberately NOT a source: `envManager`'s cached envId. `env use` is how a
 * user changes the *preference*; reading it here would let the boundary follow
 * the thing it is supposed to guard.
 */
import {
    getCloudBaseApiKeyFromEnv,
    getCredentialBinding,
    getCredentialSource,
} from "../auth.js";
import { t } from "../i18n/index.js";
import { resolveLocalEndpoint } from "../local-endpoint.js";
import { normalizeEnvIdValue } from "./env-id.js";
import { buildAuthNextStep, throwToolPayloadError } from "./tool-result.js";

/**
 * How the host describes the credential it signs this request with.
 *
 * `credentialScope` is a declaration ("this token may only reach one
 * environment"); the credential fields are facts ("the host brought its own
 * keys or transport"). Both outrank whatever the local credential file says,
 * because that file may describe a different session entirely.
 */
export type CredentialScopeHint = {
    credentialScope?: string;
    secretId?: string;
    secretKey?: string;
    requestFn?: unknown;
};

/**
 * Where the pin may also live when the host owns the credential.
 *
 * `boundEnvId` is the host's declared environment, snapshotted when the host
 * options enter the server (`createCloudBaseMcpServer`) — never the value a tool
 * call asked for. Deliberately not `envId`: call sites copy the host options and
 * override `envId` to target another environment, so taking the pin from the same
 * object would let a caller move the boundary and the guard would always agree.
 */
export type BoundEnvHint = CredentialScopeHint & { boundEnvId?: string };

/** Same usable-id test as env-binding(): placeholders are not environments. */
function isUsableEnvId(value: unknown): value is string {
    return (
        typeof value === "string" &&
        value.length > 0 &&
        value !== "local" &&
        value !== "unknown"
    );
}

/**
 * True when the host signs the call with credentials it brought itself, so the
 * local credential file describes someone else's session and must be ignored.
 *
 * A host-declared `credentialScope: "env"` is not "account-level creds": hosted
 * OAuth sends a `requestFn` *and* an environment-scoped token. Callers check the
 * declaration first; this test only answers the "is the file irrelevant" part.
 */
function usesHostCredentials(hint?: CredentialScopeHint): boolean {
    if (!hint) return false;
    if (hint.secretId && hint.secretKey) return true;
    if (hint.requestFn) return true;
    return Boolean(resolveLocalEndpoint());
}

/**
 * True when the current credential may only reach one environment.
 *
 * Precedence matters: a host declaration wins, then host-supplied credentials
 * mean account-level, and only then does the local credential file apply. The
 * reverse order let a stale API Key binding block legitimate hosted calls.
 */
export function isSingleEnvCredential(hint?: CredentialScopeHint): boolean {
    if (hint?.credentialScope === "env") return true;
    if (usesHostCredentials(hint)) return false;
    if (getCredentialBinding().scope === "env") return true;
    // A host-injected pair that never reached the credential file.
    return Boolean(
        getCredentialSource() !== null &&
            getCloudBaseApiKeyFromEnv() &&
            process.env.CLOUDBASE_ENV_ID,
    );
}

/**
 * The environment an environment-scoped credential is pinned to, or `null` for
 * account-level credentials (which may switch environments freely).
 *
 * Order, host facts first: the host's declared environment scope, then (host
 * credentials ⇒ no pin), then the credential file's `authSource: api_key`
 * binding, then the host-injected `CLOUDBASE_API_KEY + CLOUDBASE_ENV_ID` pair
 * for installs that never wrote a file.
 *
 * The declared-scope pin reads `boundEnvId`, not `envId`: it is the snapshot the
 * host took when its options entered the server, so a call site that overrides
 * `envId` to target another environment cannot also move the pin. A hint that
 * declares the scope but carries no snapshot is treated as having no pin rather
 * than falling back to `envId` — that fallback is exactly the self-agreeing
 * comparison this guard exists to prevent.
 */
export function getBoundEnvId(hint?: BoundEnvHint): string | null {
    if (hint?.credentialScope === "env") {
        const hosted = normalizeEnvIdValue(hint.boundEnvId);
        return isUsableEnvId(hosted) ? hosted : null;
    }
    if (usesHostCredentials(hint)) return null;

    const binding = getCredentialBinding();
    if (binding.scope === "env") {
        const fromFile = normalizeEnvIdValue(binding.envId);
        if (isUsableEnvId(fromFile)) return fromFile;
        if (getCredentialSource() !== null && getCloudBaseApiKeyFromEnv()) {
            const fromEnv = normalizeEnvIdValue(process.env.CLOUDBASE_ENV_ID);
            if (isUsableEnvId(fromEnv)) return fromEnv;
        }
        return null;
    }
    if (isSingleEnvCredential()) {
        const fromEnv = normalizeEnvIdValue(process.env.CLOUDBASE_ENV_ID);
        if (isUsableEnvId(fromEnv)) return fromEnv;
    }
    return null;
}

/**
 * Fail when `envId` is outside the credential's boundary.
 *
 * Silent when there is no boundary (account-level), no target yet (the caller
 * still has to resolve one), or the two agree. `next_step` points at the
 * binding itself so a retry with `set_env` succeeds instead of looping.
 *
 * Pass `hint` with the host's options wherever they are available, including the
 * construction path: it carries the host's declaration (via `boundEnvId`) and the
 * "host brought its own credential" fact, both of which outrank the local
 * credential file. The declaration pin is independent of the id being checked, so
 * the construction guard can fail — it rejects a resolved envId that drifted to
 * another environment (project file, cache, login state) just as it rejects a
 * tool argument that named one.
 */
export function assertEnvIdAllowed(
    envId?: string | null,
    hint?: BoundEnvHint,
): void {
    const boundEnvId = getBoundEnvId(hint);
    if (!boundEnvId) return;

    const requestedEnvId = normalizeEnvIdValue(envId);
    if (!isUsableEnvId(requestedEnvId) || requestedEnvId === boundEnvId) return;

    throwToolPayloadError({
        ok: false,
        code: "CREDENTIAL_SCOPE_LIMITED",
        message: t("env.auth.credentialScopeLimited", {
            pinnedEnvId: boundEnvId,
            envId: requestedEnvId,
        }),
        bound_env_id: boundEnvId,
        requested_env_id: requestedEnvId,
        // One actionable step only. Neither re-login route works from here:
        // `start_auth` returns AUTH_READY whenever any login state exists (an
        // env-level key counts), and `logout` cannot clear a host-injected
        // CLOUDBASE_API_KEY unless it was adopted into the project file. A
        // suggestion that cannot work is worse than none — the model retries it.
        next_step: buildAuthNextStep("set_env", {
            requiredParams: ["envId"],
            suggestedArgs: { action: "set_env", envId: boundEnvId },
        }),
    });
}
