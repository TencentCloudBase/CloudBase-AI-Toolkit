import type { ExtendedMcpServer } from "../server.js";
import { getCloudBaseManager } from "../cloudbase-manager.js";
import { t, type MessageKey } from "../i18n/index.js";
import { buildJsonToolResult, type ToolNextStep } from "./tool-result.js";
import { resolveEnvCapability, type EnvCapabilityKind } from "./env-profile.js";

/**
 * Environment capability gate for every MCP tool.
 *
 * The guard runs inside `createWrappedHandler` **before** the credential and
 * destructive-action guards: when the environment cannot execute the tool at
 * all, asking "do you want to delete?" first is noise.
 *
 * Unknown is a first-class state. A failed probe is never cached and is never
 * treated as "available": read tools pass with a warning, write tools are
 * rejected (same strictness as the CLI guard).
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
};

const CACHE_TTL_MS = 60_000;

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
};

async function resolveCapabilityForEnv(
  server: ExtendedMcpServer,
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
  } catch {
    return { kind: "unknown", cached: false };
  }
}

/** Shared probe for in-handler defences (storage.ts / permissions.ts). */
export async function getEnvCapabilityKindForServer(
  server: ExtendedMcpServer,
  envId?: string,
): Promise<EnvCapabilityKind> {
  const targetEnvId = envId || server.cloudBaseOptions?.envId;
  if (!targetEnvId) {
    return "unknown";
  }
  const resolved = await resolveCapabilityForEnv(server, targetEnvId);
  return resolved.kind;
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
  return note ? `${base} ${note}` : base;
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
  server: ExtendedMcpServer,
  options: GuardEnvCapabilityOptions,
): Promise<EnvCapabilityDecision> {
  const requirement = TOOL_ENV_REQUIREMENTS[options.toolName];
  if (!requirement) {
    return { intercept: false };
  }

  const envId =
    server.cloudBaseOptions?.envId ||
    (typeof options.args?.envId === "string" ? options.args.envId : undefined);
  if (!envId) {
    // No environment to evaluate. The handler owns the "env required" error.
    return { intercept: false };
  }

  const { kind } = await resolveCapabilityForEnv(server, envId);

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
  const payload: Record<string, unknown> = {
    success: false,
    errorCode: kind === "unknown" ? "ENV_TYPE_UNKNOWN" : "CAPABILITY_UNAVAILABLE",
    message: buildCapabilityMessage(options.toolName, requirement, kind, replacement),
    data: {
      tool: options.toolName,
      envId,
      requiredCapability: requirement.capability,
      detectedCapability: kind,
      replacementCanCompleteTask: replacement?.equivalent ?? false,
    },
  };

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
