/**
 * Environment capability view shared by the MCP guard and `queryEnv(info)`.
 *
 * The judgement lives in manager-node (`deriveEnvCapabilities` /
 * `postgresProvisionState`, iWiki 4057912034). MCP must not re-implement it:
 * it only asks the SDK for the conclusion and maps it to the three-state answer
 * the guard needs.
 *
 * manager-node returns an **EnvInfo increment** (MR !249): a resource's
 * generation is attached as `Version` on the existing fields
 * (`Databases[].Version`, `Storages[].Version`, `Functions[].Version`,
 * `Auth.Version`). There is no resource-name map and no `ENV_RESOURCES`.
 *
 * Requires `@cloudbase/manager-node` >= 5.10.8, the first release that ships
 * both functions. There is no local re-implementation on purpose: a stale
 * install must degrade to `unknown` (reads pass with a warning, writes are
 * blocked), never to a second copy of the judgement rules.
 */

import CloudBase from "@cloudbase/manager-node";

export type EnvCapabilityKind = "postgres" | "non-postgres" | "unknown";

/** The `Partial<EnvInfo>` returned by manager-node's `deriveEnvCapabilities()`. */
export type DerivedEnvInfo = Record<string, unknown>;

/** Arrays whose entries carry a derived generation in `Version`. */
export type VersionedEnvField = "Databases" | "Storages" | "Functions";

export type ResolvedEnvCapability = {
  kind: EnvCapabilityKind;
  /** EnvInfo increment (only the fields the SDK could derive). */
  derived?: DerivedEnvInfo;
};

type DeriveFn = (envInfo: unknown) => DerivedEnvInfo | undefined;
type ProvisionStateFn = (envInfo: unknown) => boolean | "unknown";

const sdk = CloudBase as unknown as {
  deriveEnvCapabilities?: DeriveFn;
  postgresProvisionState?: ProvisionStateFn;
};

/**
 * Generation stamped on the first entry of a derived array.
 *
 * manager-node assigns one environment-level version to every entry, so the
 * first element is representative. `undefined` means "not derivable" — never
 * assume a generation from an absent field.
 */
export function versionOf(
  derived: DerivedEnvInfo | undefined,
  field: VersionedEnvField,
): string | undefined {
  const list = derived?.[field];
  if (!Array.isArray(list) || list.length === 0) return undefined;
  const version = (list[0] as { Version?: unknown } | undefined)?.Version;
  return typeof version === "string" && version.length > 0 ? version : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function toKind(state: boolean | "unknown"): EnvCapabilityKind {
  return state === true ? "postgres" : state === false ? "non-postgres" : "unknown";
}

/**
 * Resolve the environment generation.
 *
 * `postgresProvisionState()` covers "PG / definitely not PG / could not read",
 * so a missing field is never coerced to `false`.
 */
export function resolveEnvCapability(envInfo: unknown): ResolvedEnvCapability {
  const derive = sdk.deriveEnvCapabilities;
  const provisionState = sdk.postgresProvisionState;

  // A stale install (SDK < 5.10.8) has no verdict. Re-implementing the rules
  // here would fork the judgement this module exists to centralise, so the
  // guard treats it as unknown: reads warn, writes are blocked.
  if (!derive || !provisionState) {
    return { kind: "unknown" };
  }

  try {
    const derived = derive(envInfo);
    return {
      kind: toKind(provisionState(envInfo)),
      ...(isRecord(derived) ? { derived } : {}),
    };
  } catch {
    return { kind: "unknown" };
  }
}
