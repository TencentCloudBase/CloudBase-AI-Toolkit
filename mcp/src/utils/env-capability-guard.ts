import { getCachedEnvId, getCloudBaseManager } from "../cloudbase-manager.js";
import { t, type MessageKey } from "../i18n/index.js";
import { buildJsonToolResult, isToolPayloadError, type ToolNextStep } from "./tool-result.js";
import { resolveEnvCapability, type EnvCapabilityKind } from "./env-capabilities.js";
import { peekLocalEnvBinding } from "./env-binding.js";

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

export type EnvRequirementCapability = "postgres" | "non-postgres";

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

export type ToolEnvRequirement = {
  capability: EnvRequirementCapability;
  access: "read" | "write";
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
};

const CACHE_TTL_MS = 60_000;

/**
 * 能力不匹配时给「要求那一侧」的文档：用户要切到哪个模式，就看那个模式的说明页。
 * 只说「换个工具」而不给模式差异的依据，调用方仍然判不出自己该改环境还是改写法。
 */
const ENV_MODE_DOC_LINKS: Record<EnvRequirementCapability, string> = {
  postgres: "https://docs.cloudbase.net/quick-start/pg-overview",
  "non-postgres": "https://docs.cloudbase.net/quick-start/classic-overview",
};

type CapabilityCacheEntry = {
  kind: EnvCapabilityKind;
  checkedAt: number;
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

function readCachedCapability(envId: string): EnvCapabilityKind | undefined {
  const entry = CAPABILITY_CACHE.get(envId);
  if (!entry) {
    return undefined;
  }
  if (Date.now() - entry.checkedAt > CACHE_TTL_MS) {
    CAPABILITY_CACHE.delete(envId);
    return undefined;
  }
  return entry.kind;
}

function writeCachedCapability(envId: string, kind: EnvCapabilityKind): void {
  // Probe failures are not cached: one network blip must not pin the
  // environment as "usable" for the rest of the process lifetime.
  if (kind === "unknown") {
    return;
  }
  CAPABILITY_CACHE.set(envId, { kind, checkedAt: Date.now() });
}

export type ResolvedEnvCapabilityForGuard = {
  kind: EnvCapabilityKind;
  cached: boolean;
  /** The probe itself failed (no credentials / network): there is no verdict. */
  probeFailed?: boolean;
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
): Promise<ResolvedEnvCapabilityForGuard> {
  const cached = readCachedCapability(envId);
  if (cached) {
    return { kind: cached, cached: true };
  }

  try {
    const manager = await getCloudBaseManager({
      cloudBaseOptions: { ...server.cloudBaseOptions, envId },
      requireEnvId: true,
    });
    const result = await manager.env.getEnvInfo();
    const resolved = resolveEnvCapability(result?.EnvInfo);
    writeCachedCapability(envId, resolved.kind);
    return { kind: resolved.kind, cached: false };
  } catch (error) {
    // No credentials / no env binding: the handler reports these with an
    // actionable next step (AUTH_REQUIRED etc.), so the gate must not replace
    // them with "environment type unknown".
    return {
      kind: "unknown",
      cached: false,
      probeFailed: probeFailureIsActionable(error),
    };
  }
}

/**
 * Resolve the environment a capability probe should target.
 *
 * Mirrors the handler-side precedence (`args.envId ?? cloudBaseOptions.envId ??
 * getEnvId(...)`): the environment the tool will actually hit must be the one we
 * gate. `set_env` only writes `envManager` / `CLOUDBASE_ENV_ID`, so reading
 * `cloudBaseOptions` alone would skip the gate in the default login flow.
 */
function resolveGuardEnvId(
  server: CapabilityGuardServer,
  args?: Record<string, unknown>,
): string | undefined {
  const argsEnvId =
    typeof args?.envId === "string" && args.envId ? args.envId : undefined;
  return (
    argsEnvId ||
    server.cloudBaseOptions?.envId ||
    peekLocalEnvBinding({ cachedEnvId: getCachedEnvId() }).envId ||
    undefined
  );
}

function requirementSatisfied(
  requirement: ToolEnvRequirement,
  kind: EnvCapabilityKind,
): boolean {
  if (kind === "unknown") {
    return false;
  }
  return requirement.capability === "postgres"
    ? kind === "postgres"
    : kind === "non-postgres";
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
  const docLink = t("envCapability.docLink", {
    url: ENV_MODE_DOC_LINKS[requirement.capability],
  });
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
  const requirement = TOOL_ENV_REQUIREMENTS[options.toolName];
  if (!requirement) {
    return { intercept: false };
  }

  const envId = resolveGuardEnvId(server, options.args);
  if (!envId) {
    // No environment to evaluate. The handler owns the "env required" error.
    return { intercept: false };
  }

  const { kind, probeFailed } = await resolveCapabilityForEnv(server, envId);

  // A failed probe is not a verdict. The likely causes (not logged in, network)
  // are reported far better by the handler itself; turning them into
  // "environment type unknown" would mask the real error.
  if (probeFailed) {
    return { intercept: false };
  }

  if (requirementSatisfied(requirement, kind)) {
    return { intercept: false };
  }

  if (kind === "unknown" && requirement.access === "read") {
    return {
      intercept: false,
      warning: t("envCapability.unknownReadWarning", { tool: options.toolName }),
    };
  }

  const replacement = requirement.replacement;
  const docLink = ENV_MODE_DOC_LINKS[requirement.capability];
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
  if (kind !== "unknown") {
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
