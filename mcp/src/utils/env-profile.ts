/**
 * Env profile view shared by the MCP guard and `queryEnv(info)`.
 *
 * The manager-node SDK is expected to expose `getEnvInfo().EnvInfo.profile`
 * (`schemaVersion` + `postgres.enabled` + `unknown[]`). The installed SDK
 * (5.9.4 at the time of writing) does not ship that field yet, so this module
 * keeps one compatibility shim: when `profile` is absent it derives the same
 * three-state answer from the raw `PostgreSQL[]` / `Meta[]` signals. Remove
 * the legacy branch once the SDK with `profile` is published.
 *
 * TODO(sdk): upgrade @cloudbase/manager-node to the release that ships
 * `EnvInfo.profile` (declared 5.10.0 / installed 5.9.4 here), then delete the
 * legacy branch below. Do not pin a non-existent version before that release.
 */

export type EnvCapabilityKind = "postgres" | "non-postgres" | "unknown";

export type EnvProfileLike = {
  schemaVersion?: number;
  postgres?: { enabled?: boolean };
  storage?: { kind?: string };
  flexdb?: { enabled?: boolean };
  unknown?: string[];
  [key: string]: unknown;
};

export type ResolvedEnvCapability = {
  kind: EnvCapabilityKind;
  /** `profile` = read from the SDK contract; `legacy` = pre-profile fallback. */
  source: "profile" | "legacy";
  profile?: EnvProfileLike;
  /** Profile paths the contract itself flagged as unknown. */
  unknownPaths: string[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function readEnvProfile(envInfo: unknown): EnvProfileLike | undefined {
  if (!isRecord(envInfo)) {
    return undefined;
  }
  const profile = envInfo.profile;
  return isRecord(profile) ? (profile as EnvProfileLike) : undefined;
}

function readUnknownPaths(profile: EnvProfileLike | undefined): string[] {
  if (!profile || !Array.isArray(profile.unknown)) {
    return [];
  }
  return profile.unknown.filter((path): path is string => typeof path === "string");
}

function metaEnablesPostgres(envInfo: Record<string, unknown>): boolean {
  const meta = envInfo.Meta;
  if (!Array.isArray(meta)) {
    return false;
  }
  return meta.some((item) => {
    if (!isRecord(item)) {
      return false;
    }
    return (
      typeof item.Key === "string" &&
      /^postgre[_]?sql$/i.test(item.Key) &&
      String(item.Value).toLowerCase() === "enable"
    );
  });
}

/**
 * Resolve the environment generation.
 *
 * Contract order:
 * 1. `profile.postgres.enabled` wins when it is a real boolean and the path is
 *    not listed in `profile.unknown[]`.
 * 2. Otherwise fall back to raw `PostgreSQL[]` / `Meta[]` (pre-profile SDK).
 * 3. Anything else is `unknown` — never coerced to `false`.
 */
export function resolveEnvCapability(envInfo: unknown): ResolvedEnvCapability {
  const profile = readEnvProfile(envInfo);
  const unknownPaths = readUnknownPaths(profile);

  if (profile && !unknownPaths.includes("postgres.enabled")) {
    const enabled = profile.postgres?.enabled;
    if (enabled === true) {
      return { kind: "postgres", source: "profile", profile, unknownPaths };
    }
    if (enabled === false) {
      return { kind: "non-postgres", source: "profile", profile, unknownPaths };
    }
  }

  if (isRecord(envInfo)) {
    const postgres = envInfo.PostgreSQL;
    if (Array.isArray(postgres) && postgres.length > 0) {
      return { kind: "postgres", source: "legacy", profile, unknownPaths };
    }
    if (metaEnablesPostgres(envInfo)) {
      return { kind: "postgres", source: "legacy", profile, unknownPaths };
    }
    // A concrete (possibly empty) PostgreSQL array is a confirmation that PG
    // is not provisioned. Missing field keeps the environment unknown.
    if (Array.isArray(postgres)) {
      return { kind: "non-postgres", source: "legacy", profile, unknownPaths };
    }
  }

  return { kind: "unknown", source: "legacy", profile, unknownPaths };
}
