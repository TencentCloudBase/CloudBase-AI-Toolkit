import { getCachedEnvId, getCloudBaseManager, getEnvId } from "../cloudbase-manager.js";
import { t, type MessageKey } from "../i18n/index.js";
import { isCloudMode } from "./cloud-mode.js";
import { buildJsonToolResult, isToolPayloadError, type ToolNextStep } from "./tool-result.js";
import {
  resolveEnvCapability,
  type AuthVersionKind,
  type EnvCapabilityKind,
} from "./env-capabilities.js";
import { peekLocalEnvBinding, readRequestedEnvId } from "./env-binding.js";
import { getConsoleDevUrl } from "./site-map.js";
import { resolveLocalEndpoint } from "../local-endpoint.js";

/**
 * Structural view of the server the guard needs.
 *
 * Derived from `getCloudBaseManager` instead of importing `ExtendedMcpServer`:
 * importing the type from `server.ts` closes a type-only cycle
 * (`server.ts → env-capability-guard.ts → tool-wrapper.ts → server.ts`).
 */
type CapabilityGuardServer = {
  cloudBaseOptions?: NonNullable<
    Parameters<typeof getCloudBaseManager>[0]
  >["cloudBaseOptions"];
};

/**
 * Environment capability gate for every MCP tool.
 *
 * The guard runs inside `createWrappedHandler` **before** the credential and
 * destructive-action guards: when the environment cannot execute the tool at
 * all, asking "do you want to delete?" first is noise.
 *
 * Unknown is a first-class state. A readable EnvInfo that does not settle the
 * generation lets read tools pass with a warning and rejects write tools. A
 * probe that could not run at all (no credentials, network) is not a verdict:
 * the gate stays out of the way so the handler can report the real error. The
 * CLI splits unknown by capability direction instead (`RequirePgEnv`
 * fail-closed, `RejectInPgEnv` fail-open); MCP has no such per-command
 * metadata, so the axis here is the risk of a wrong write.
 */

export type EnvRequirementCapability = "postgres" | "non-postgres" | "auth_v4";

export type CapabilityReplacement = {
  tool: string;
  action: string;
  required_params?: string[];
  suggested_args?: Record<string, unknown>;
  /**
   * C4.5: can this replacement finish the original task on its own?
   * `false` means it only returns a plan / a partial view and the payload must
   * say so instead of pretending the task is handled.
   */
  equivalent: boolean;
  /** i18n key resolved at call time (language can change per invocation). */
  noteKey?: MessageKey;
};

export type AuthV4ActionHint = {
  command: string;
  legacyCommand?: string;
};

export type ToolEnvRequirement = {
  capability: EnvRequirementCapability;
  access: "read" | "write";
  /**
   * When set, the guard applies only to these actions. Other actions of the
   * same tool skip the probe. Auth tools mix v4-only actions with actions that
   * work on every auth generation, so a tool-wide gate would be wrong.
   */
  actions?: readonly string[];
  /**
   * `fail-closed` rejects unknown for both reads and writes. Auth_v4-only
   * actions use this: a missing Auth.Version is not a license to call the API.
   * Backend tools keep the default split (reads warn, writes block).
   */
  unknownPolicy?: "split" | "fail-closed";
  replacement?: CapabilityReplacement;
  /**
   * Domain-specific code for "this capability does not exist here", used instead
   * of the generic `CAPABILITY_UNAVAILABLE`. Only applies when the environment
   * type is known — `ENV_TYPE_UNKNOWN` always wins, because the caller has to
   * settle the environment before a narrower code means anything.
   */
  errorCode?: string;
};

/**
 * Only tools whose availability depends on the environment generation are
 * listed here. Everything else skips the guard without an environment probe.
 */
export const TOOL_ENV_REQUIREMENTS: Record<string, ToolEnvRequirement> = {
  queryPgDatabase: {
    capability: "postgres",
    access: "read",
    replacement: {
      tool: "queryMysqlDatabase",
      action: "runQuery",
      suggested_args: { action: "runQuery" },
      equivalent: true,
    },
  },
  managePgDatabase: {
    capability: "postgres",
    access: "write",
    replacement: {
      tool: "manageMysqlDatabase",
      action: "runStatement",
      suggested_args: { action: "runStatement" },
      equivalent: true,
    },
  },
  queryPgStorage: {
    capability: "postgres",
    access: "read",
    replacement: {
      tool: "queryStorage",
      action: "list",
      required_params: ["cloudPath"],
      suggested_args: { action: "list", cloudPath: "/" },
      equivalent: true,
    },
  },
  queryMysqlDatabase: {
    capability: "non-postgres",
    access: "read",
    replacement: {
      tool: "queryPgDatabase",
      action: "sql",
      required_params: ["sql"],
      suggested_args: { action: "sql" },
      equivalent: true,
    },
  },
  manageMysqlDatabase: {
    capability: "non-postgres",
    access: "write",
    replacement: {
      tool: "managePgDatabase",
      action: "execute",
      suggested_args: { action: "execute" },
      equivalent: true,
    },
  },
  queryStorage: {
    capability: "non-postgres",
    access: "read",
    replacement: {
      tool: "queryPgStorage",
      action: "buckets",
      suggested_args: { action: "buckets" },
      equivalent: false,
      noteKey: "envCapability.pgStorageReadPlanOnly",
    },
  },
  manageStorage: {
    capability: "non-postgres",
    access: "write",
    // PG storage has no write tool (appendix D): this is explicitly a plan
    // handoff, not an equivalent replacement.
    replacement: {
      tool: "queryPgStorage",
      action: "uploadPlan",
      suggested_args: { action: "uploadPlan" },
      equivalent: false,
      noteKey: "envCapability.pgStorageWriteUnsupported",
    },
  },
  // Data models only exist in classic ("traditional") environments. On PG the
  // lowcode data-model API has no backend, so both tools fail with a platform
  // error that never mentions the environment type. Gate them instead: 58 PG
  // environments called them in 30 days.
  manageDataModel: {
    capability: "non-postgres",
    access: "read",
    errorCode: "PG_HAS_NO_DATA_MODEL",
    replacement: {
      tool: "queryPgDatabase",
      action: "sql",
      required_params: ["sql"],
      suggested_args: { action: "sql" },
      equivalent: false,
      noteKey: "envCapability.pgNoDataModel",
    },
  },
  modifyDataModel: {
    capability: "non-postgres",
    access: "write",
    errorCode: "PG_HAS_NO_DATA_MODEL",
    replacement: {
      tool: "queryPgDatabase",
      action: "sql",
      required_params: ["sql"],
      suggested_args: { action: "sql" },
      equivalent: false,
      noteKey: "envCapability.pgNoDataModel",
    },
  },
  queryAppAuth: {
    capability: "auth_v4",
    access: "read",
    actions: ["listEmailTemplates", "getEmailTemplate"],
    unknownPolicy: "fail-closed",
  },
  manageAppAuth: {
    capability: "auth_v4",
    access: "write",
    actions: ["resetEmailTemplate"],
    unknownPolicy: "fail-closed",
  },
  manageAuthUsers: {
    capability: "auth_v4",
    access: "write",
    unknownPolicy: "fail-closed",
  },
};

const AUTH_V4_ACTION_HINTS: Record<string, AuthV4ActionHint> = {
  "queryAppAuth.listEmailTemplates": { command: "tcb auth email-template list" },
  "queryAppAuth.getEmailTemplate": { command: "tcb auth email-template get" },
  "manageAppAuth.resetEmailTemplate": { command: "tcb auth email-template reset" },
  "manageAuthUsers.list": { command: "tcb auth users list", legacyCommand: "tcb user list" },
  "manageAuthUsers.get": {
    command: "tcb auth users get",
    legacyCommand: "tcb user list --uids <id>",
  },
  "manageAuthUsers.create": { command: "tcb auth users create", legacyCommand: "tcb user create" },
  "manageAuthUsers.update": { command: "tcb auth users update", legacyCommand: "tcb user update" },
  "manageAuthUsers.delete": { command: "tcb auth users delete", legacyCommand: "tcb user delete" },
};

const CACHE_TTL_MS = 60_000;

/**
 * 能力不匹配时给「要求那一侧」的文档：用户要切到哪个模式，就看那个模式的说明页。
 * 只说「换个工具」而不给模式差异的依据，调用方仍然判不出自己该改环境还是改写法。
 */
const ENV_MODE_DOC_LINKS: Record<"postgres" | "non-postgres", string> = {
  postgres: "https://docs.cloudbase.net/quick-start/pg-overview",
  "non-postgres": "https://docs.cloudbase.net/quick-start/classic-overview",
};

type CachedDimension<T extends string> = {
  value: T;
  checkedAt: number;
};

type CapabilityCacheEntry = {
  backend?: CachedDimension<Exclude<EnvCapabilityKind, "unknown">>;
  auth?: CachedDimension<Exclude<AuthVersionKind, "unknown">>;
};

const CAPABILITY_CACHE = new Map<string, CapabilityCacheEntry>();

export function __resetEnvCapabilityCacheForTests(): void {
  CAPABILITY_CACHE.clear();
}

/** Drop one env (or all) after a successful environment-changing call. */
export function clearEnvCapabilityCache(envId?: string): void {
  if (envId) {
    CAPABILITY_CACHE.delete(envId);
    return;
  }
  CAPABILITY_CACHE.clear();
}

function readCachedDimension<T extends string>(
  slot: CachedDimension<T> | undefined,
): T | undefined {
  if (!slot) {
    return undefined;
  }
  if (Date.now() - slot.checkedAt > CACHE_TTL_MS) {
    return undefined;
  }
  return slot.value;
}

function writeCachedDimension<T extends string>(
  value: T | "unknown",
): CachedDimension<Exclude<T, "unknown">> | undefined {
  // Unknown is not cached: one incomplete EnvInfo must not pin the
  // environment as settled for the rest of the TTL window.
  if (value === "unknown") {
    return undefined;
  }
  return { value: value as Exclude<T, "unknown">, checkedAt: Date.now() };
}

export type ResolvedEnvCapabilityForGuard = {
  kind: EnvCapabilityKind;
  authVersion: AuthVersionKind;
  cached: boolean;
  /** The probe itself failed (no credentials / network): there is no verdict. */
  probeFailed?: boolean;
  /** `getEnvInfo` threw, so unknown is not a successful Auth.Version miss. */
  probeUnavailable?: boolean;
  probeError?: unknown;
};

/**
 * Probe failures the tool handler will report better than the gate can: login,
 * pending auth, missing env binding, unreachable local endpoint.
 */
const ACTIONABLE_PROBE_FAILURES = new Set([
  "AUTH_REQUIRED",
  "AUTH_PENDING",
  "ENV_REQUIRED",
  "LOCAL_ENDPOINT_UNAVAILABLE",
]);

function probeFailureIsActionable(error: unknown): boolean {
  if (!isToolPayloadError(error)) {
    return false;
  }
  const code = error.payload.code;
  return typeof code === "string" && ACTIONABLE_PROBE_FAILURES.has(code);
}

async function resolveCapabilityForEnv(
  server: CapabilityGuardServer,
  envId: string,
  needed: "backend" | "auth",
): Promise<ResolvedEnvCapabilityForGuard> {
  const entry = CAPABILITY_CACHE.get(envId) ?? {};
  const cachedBackend = readCachedDimension(entry.backend);
  const cachedAuth = readCachedDimension(entry.auth);
  if (needed === "backend" && cachedBackend) {
    return {
      kind: cachedBackend,
      authVersion: cachedAuth ?? "unknown",
      cached: true,
    };
  }
  if (needed === "auth" && cachedAuth) {
    return {
      kind: cachedBackend ?? "unknown",
      authVersion: cachedAuth,
      cached: true,
    };
  }

  try {
    const manager = await getCloudBaseManager({
      cloudBaseOptions: { ...server.cloudBaseOptions, envId },
      requireEnvId: true,
    });
    const result = await manager.env.getEnvInfo();
    const resolved = resolveEnvCapability(result?.EnvInfo);
    const next: CapabilityCacheEntry = { ...entry };
    const backendSlot = writeCachedDimension(resolved.kind);
    const authSlot = writeCachedDimension(resolved.authVersion);
    if (backendSlot) next.backend = backendSlot;
    else delete next.backend;
    if (authSlot) next.auth = authSlot;
    else delete next.auth;
    if (next.backend || next.auth) {
      CAPABILITY_CACHE.set(envId, next);
    } else {
      CAPABILITY_CACHE.delete(envId);
    }
    return {
      kind: resolved.kind,
      authVersion: resolved.authVersion,
      cached: false,
    };
  } catch (error) {
    // Probe exceptions are not cached. Backend tools still leave AUTH_REQUIRED
    // to the handler; auth_v4-only actions intercept and surface this error.
    return {
      kind: "unknown",
      authVersion: "unknown",
      cached: false,
      probeFailed: probeFailureIsActionable(error),
      probeUnavailable: true,
      probeError: error,
    };
  }
}

function isProbeableEnvId(envId: string | undefined): envId is string {
  return !!envId && envId !== "local" && envId !== "unknown";
}

/**
 * Fall back to the same resolver the handler uses (`getEnvId`).
 *
 * Login-state env, cloud-mode single-env auto-bind, and local auto-discovery
 * are invisible to the cheap local peek. Skipping them lets an auth_v4-gated
 * call reach the handler (and destructive confirmation) before the generation
 * check. Resolution failures stay with the handler: AUTH_REQUIRED / ENV_REQUIRED
 * are more actionable than a capability verdict.
 */
async function resolveHandlerEnvId(
  server: CapabilityGuardServer,
): Promise<string | undefined> {
  try {
    const envId = await getEnvId(server.cloudBaseOptions);
    return isProbeableEnvId(envId) ? envId : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve the environment a capability probe should target.
 *
 * Mirrors the handler-side precedence (`args.envId ?? cloudBaseOptions.envId ??
 * getEnvId(...)`): the environment the tool will actually hit must be the one we
 * gate. `set_env` only writes `envManager` / `CLOUDBASE_ENV_ID`, so reading
 * `cloudBaseOptions` alone would skip the gate in the default login flow.
 * When those cheap sources are empty, fall through to `getEnvId` so login
 * state, cloud-mode auto-bind, and single-env discovery still run the guard.
 */
async function resolveGuardEnvId(
  server: CapabilityGuardServer,
  args?: Record<string, unknown>,
): Promise<string | undefined> {
  const requestedEnvId = readRequestedEnvId();
  if (isProbeableEnvId(requestedEnvId)) {
    return requestedEnvId;
  }
  const argsEnvId =
    typeof args?.envId === "string" && args.envId ? args.envId : undefined;
  if (isProbeableEnvId(argsEnvId)) {
    return argsEnvId;
  }
  if (isProbeableEnvId(server.cloudBaseOptions?.envId)) {
    return server.cloudBaseOptions.envId;
  }
  // Cloud mode must not fall back to process env or project files. `getEnvId`
  // already applies that boundary and auto-binds a single request-scoped env.
  if (!isCloudMode()) {
    // Match `pickEnvIdForCall`: a local endpoint short-circuits before cached
    // bindings, and `local` is not a probeable environment.
    try {
      if (resolveLocalEndpoint()) {
        return undefined;
      }
    } catch {
      return undefined;
    }
    const localEnvId = peekLocalEnvBinding({ cachedEnvId: getCachedEnvId() }).envId ?? undefined;
    if (isProbeableEnvId(localEnvId)) {
      return localEnvId;
    }
  }
  return resolveHandlerEnvId(server);
}

function lookupRequirement(
  toolName: string,
  args?: Record<string, unknown>,
): ToolEnvRequirement | undefined {
  const requirement = TOOL_ENV_REQUIREMENTS[toolName];
  if (!requirement) {
    return undefined;
  }
  if (requirement.actions?.length) {
    const action = typeof args?.action === "string" ? args.action : "";
    if (!requirement.actions.includes(action)) {
      return undefined;
    }
  }
  return requirement;
}

function requirementSatisfied(
  requirement: ToolEnvRequirement,
  kind: EnvCapabilityKind,
  authVersion: AuthVersionKind,
): boolean {
  if (requirement.capability === "auth_v4") {
    return authVersion === "auth_v4";
  }
  if (kind === "unknown") {
    return false;
  }
  return requirement.capability === "postgres"
    ? kind === "postgres"
    : kind === "non-postgres";
}

function authHintFor(toolName: string, args?: Record<string, unknown>): AuthV4ActionHint {
  const action = typeof args?.action === "string" ? args.action : "";
  return (
    AUTH_V4_ACTION_HINTS[`${toolName}.${action}`] ?? {
      command: `tcb auth (${toolName}${action ? ` ${action}` : ""})`,
    }
  );
}

function formatAuthVersionLabel(version: AuthVersionKind): string {
  if (version === "auth_v2") return t("appAuth.authVersionLabelV2");
  if (version === "auth_v3") return t("appAuth.authVersionLabelV3");
  if (version === "auth_v4") return t("appAuth.authVersionLabelV4");
  return t("appAuth.authVersionLabelUnknown");
}

function buildNextAction(replacement: CapabilityReplacement): ToolNextStep {
  const action: ToolNextStep = {
    tool: replacement.tool,
    action: replacement.action,
  };
  if (replacement.required_params?.length) {
    action.required_params = replacement.required_params;
  }
  if (replacement.suggested_args) {
    action.suggested_args = replacement.suggested_args;
  }
  return action;
}

function buildCapabilityMessage(
  toolName: string,
  requirement: ToolEnvRequirement,
  kind: EnvCapabilityKind,
  replacement?: CapabilityReplacement,
): string {
  const note = replacement?.noteKey ? t(replacement.noteKey) : "";
  if (kind === "unknown") {
    const base = t("envCapability.unknownWriteBlocked", { tool: toolName });
    return note ? `${base} ${note}` : base;
  }
  // auth_v4 requirements return earlier via buildAuthV4GuardPayload.
  const capabilityKey: MessageKey =
    requirement.capability === "postgres"
      ? "envCapability.capability.postgres"
      : "envCapability.capability.non-postgres";
  const actualKey: MessageKey =
    kind === "postgres"
      ? "envCapability.capability.postgres"
      : "envCapability.capability.non-postgres";
  const base = t("envCapability.unavailable", {
    tool: toolName,
    capability: t(capabilityKey),
    actual: t(actualKey),
  });
  const docLink =
    requirement.capability === "postgres" || requirement.capability === "non-postgres"
      ? t("envCapability.docLink", {
          url: ENV_MODE_DOC_LINKS[requirement.capability],
        })
      : "";
  return [base, note, docLink].filter(Boolean).join(" ");
}

export type EnvCapabilityDecision =
  | { intercept: false; warning?: string }
  | { intercept: true; result: any };

export type GuardEnvCapabilityOptions = {
  toolName: string;
  args?: Record<string, unknown>;
  extra?: { requestId?: unknown };
};

/**
 * Returns an early-exit result when the environment cannot execute the tool.
 *
 * The result is a **failure** (`success: false`) and must carry `isError: true`
 * itself: `withBusinessFailureIsError` only runs after the handler, so the
 * early return would otherwise look successful to the client.
 */
export async function guardEnvCapability(
  server: CapabilityGuardServer,
  options: GuardEnvCapabilityOptions,
): Promise<EnvCapabilityDecision> {
  const requirement = lookupRequirement(options.toolName, options.args);
  if (!requirement) {
    return { intercept: false };
  }

  const envId = await resolveGuardEnvId(server, options.args);
  if (!envId) {
    // No environment to evaluate. The handler owns the "env required" error.
    return { intercept: false };
  }

  const needed = requirement.capability === "auth_v4" ? "auth" : "backend";
  const { kind, authVersion, probeFailed, probeUnavailable, probeError } =
    await resolveCapabilityForEnv(server, envId, needed);

  // auth_v4-only actions must not fall through to delete confirmation or the
  // handler when the probe itself failed. Surface the original error instead.
  if (requirement.capability === "auth_v4" && (probeFailed || probeUnavailable)) {
    return {
      intercept: true,
      result: {
        ...buildJsonToolResult(buildAuthProbeFailurePayload(probeError, envId)),
        isError: true,
      },
    };
  }

  // A failed probe is not a verdict. The likely causes (not logged in, network)
  // are reported far better by the handler itself; turning them into
  // "environment type unknown" would mask the real error.
  if (probeFailed) {
    return { intercept: false };
  }

  if (requirementSatisfied(requirement, kind, authVersion)) {
    return { intercept: false };
  }

  const unknown =
    requirement.capability === "auth_v4" ? authVersion === "unknown" : kind === "unknown";
  const failClosedUnknown = requirement.unknownPolicy === "fail-closed";

  if (unknown && requirement.access === "read" && !failClosedUnknown) {
    return {
      intercept: false,
      warning: t("envCapability.unknownReadWarning", { tool: options.toolName }),
    };
  }

  if (requirement.capability === "auth_v4") {
    return {
      intercept: true,
      result: {
        ...buildJsonToolResult(
          buildAuthV4GuardPayload(options.toolName, options.args, envId, authVersion),
        ),
        isError: true,
      },
    };
  }

  const replacement = requirement.replacement;
  const docLink =
    requirement.capability === "postgres" || requirement.capability === "non-postgres"
      ? ENV_MODE_DOC_LINKS[requirement.capability]
      : undefined;
  const payload: Record<string, unknown> = {
    success: false,
    errorCode:
      kind === "unknown"
        ? "ENV_TYPE_UNKNOWN"
        : requirement.errorCode ?? "CAPABILITY_UNAVAILABLE",
    message: buildCapabilityMessage(options.toolName, requirement, kind, replacement),
    data: {
      tool: options.toolName,
      envId,
      requiredCapability: requirement.capability,
      detectedCapability: kind,
      replacementCanCompleteTask: replacement?.equivalent ?? false,
    },
  };
  // unknown 态没有「切换到哪个模式」这回事，文档只在能力不匹配时给。
  if (kind !== "unknown" && docLink) {
    payload.doc_links = [docLink];
  }

  if (replacement) {
    payload.nextActions = [buildNextAction(replacement)];
  }

  return {
    intercept: true,
    result: {
      ...buildJsonToolResult(payload),
      isError: true,
    },
  };
}

function buildAuthProbeFailurePayload(
  error: unknown,
  envId: string,
): Record<string, unknown> {
  if (isToolPayloadError(error)) {
    // Explicit fields win over the payload so a stray success/retryable can
    // never make an intercepted probe failure look like a success.
    return {
      ...error.payload,
      success: false,
      retryable: true,
    };
  }
  const message =
    error instanceof Error && error.message
      ? error.message
      : t("envCapability.authV4ProbeFailed", { envId });
  const code =
    error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : undefined;
  return {
    success: false,
    retryable: true,
    message,
    ...(code ? { errorCode: code, code } : {}),
    data: { envId },
  };
}

function buildAuthV4GuardPayload(
  toolName: string,
  args: Record<string, unknown> | undefined,
  envId: string,
  authVersion: AuthVersionKind,
): Record<string, unknown> {
  const hint = authHintFor(toolName, args);
  const consoleUrl = getConsoleDevUrl(envId);
  const retryNotice = t("envCapability.authV4DoNotRetry");
  if (authVersion === "unknown") {
    const solution = [
      t("appAuth.authV4UnknownSolutionConfirmEnv", { envId }),
      t("appAuth.authV4UnknownSolutionCheckConfig"),
      t("envCapability.authV4UnknownRetryHint"),
    ];
    return {
      success: false,
      errorCode: "ENV_TYPE_UNKNOWN",
      retryable: true,
      message: t("appAuth.authV4UnknownMessage", {
        envId,
        reason: t("appAuth.authVersionUnknownMissingReason"),
        command: hint.command,
      }),
      next_step: solution.join(" / "),
      solution,
      consoleUrl,
      data: {
        envId,
        authVersion,
        command: hint.command,
        tool: toolName,
      },
    };
  }

  const versionLabel = formatAuthVersionLabel(authVersion);
  const solution = hint.legacyCommand
    ? [
        t("appAuth.authV4LegacySolution", {
          version: versionLabel,
          command: hint.legacyCommand,
        }),
        t("envCapability.authV4ConsoleHint", { url: consoleUrl }),
        retryNotice,
      ]
    : [
        t("appAuth.authV4ConsoleSolution", { version: versionLabel }),
        t("envCapability.authV4ConsoleHint", { url: consoleUrl }),
        retryNotice,
      ];

  return {
    success: false,
    errorCode: "CAPABILITY_UNAVAILABLE",
    retryable: false,
    message: t("appAuth.authV4UnsupportedMessage", {
      version: versionLabel,
      command: hint.command,
    }),
    next_step: solution.join(" / "),
    solution,
    consoleUrl,
    data: {
      envId,
      authVersion,
      command: hint.command,
      tool: toolName,
      ...(hint.legacyCommand ? { legacyCommand: hint.legacyCommand } : {}),
    },
  };
}
