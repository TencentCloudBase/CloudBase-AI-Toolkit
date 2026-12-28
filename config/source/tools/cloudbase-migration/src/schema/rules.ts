import type { IntrospectProfile } from '../providers/types.ts';
import type { GapReportItem, TargetProbeContext } from '../types.ts';

export const SUPABASE_PLATFORM_SCHEMAS = new Set([
  'auth',
  'storage',
  'extensions',
  'realtime',
  'supabase_functions',
  'supabase_migrations',
  'graphql',
  'graphql_public',
  'vault',
  'pgsodium',
  'pgsodium_masks',
  'net',
  'cron',
  '_realtime',
  '_analytics',
  'pgbouncer',
]);

/** Backwards-compatible alias for Supabase platform schemas. */
export const PLATFORM_SCHEMAS = SUPABASE_PLATFORM_SCHEMAS;

/** Vendor-internal schemas excluded by generic PostgreSQL introspection profiles. */
export const VENDOR_INTERNAL_SCHEMAS = new Set([
  'rdsadmin',
  'aws_commons',
  'aws_s3',
  'aws_lambda',
  'neon_auth',
  '_neon',
  'repack',
  'pgbouncer',
  'cron',
]);

export function isVendorInternalSchema(name: string): boolean {
  return (
    VENDOR_INTERNAL_SCHEMAS.has(name) ||
    name.startsWith('_timescaledb_') ||
    name.startsWith('timescaledb_')
  );
}

/** Platform-reserved schemas on CloudBase PG that may collide with user schemas. */
export const CLOUDBASE_RESERVED_SCHEMAS = new Set([
  'auth',
  'storage',
  'realtime',
  'extensions',
]);

/** Standard roles available on CloudBase PG without explicit role mapping. */
export const CLOUDBASE_STANDARD_ROLES = new Set([
  'public',
  'anon',
  'authenticated',
  'service_role',
]);

/** Vendor-internal extensions ignored as informational rather than blocking gaps. */
export const VENDOR_IGNORED_EXTENSIONS = new Set([
  'rds_tools',
  'aurora_stat_utils',
  'aws_commons',
  'aws_s3',
  'aws_lambda',
  'neon',
  'neon_rmgr',
  'neon_utils',
  'plpgsql',
]);

/** Supported extensions that require shared_preload_libraries + DEDICATED PG instance. */
export const PRELOAD_REQUIRED_EXTENSIONS = new Set([
  'pg_cron',
  'timescaledb',
  'pgaudit',
  'pg_stat_statements',
  'pg_hint_plan',
  'age',
  'pglogical',
]);

/** Default introspection profile matching legacy Supabase behavior. */
export const DEFAULT_INTROSPECT_PROFILE: IntrospectProfile = {
  ignoredSchemas: SUPABASE_PLATFORM_SCHEMAS,
  reservedTargetSchemas: CLOUDBASE_RESERVED_SCHEMAS,
  rewriteAuthUid: 'auto',
  skipAuthUsersUuidFk: 'auto',
  inspectSupabaseObjects: true,
  roleStrategy: 'strip',
  allowedTargetRoles: CLOUDBASE_STANDARD_ROLES,
};

export function isSystemSchema(name: string): boolean {
  return (
    name === 'pg_catalog' ||
    name === 'information_schema' ||
    name.startsWith('pg_toast') ||
    name.startsWith('pg_temp')
  );
}

/** Extensions whitelist from cloudbase-docs/docs/database/postgresql/supported-extensions.md. */
export const SUPPORTED_EXTENSIONS = new Set(
  (
    'address_standardizer,address_standardizer_data_us,age,amcheck,autoinc,bloom,bool_plperl,btree_gin,btree_gist,' +
    'chkpass,citext,cos_fdw,count_distinct,cube,dblink,decoderbufs,dict_int,dict_xsyn,earthdistance,fuzzystrmatch,' +
    'hll,hstore,hstore_plperl,hypopg,imgsmlr,insert_username,intagg,intarray,isn,jsonb_plperl,lo,ltree,moddatetime,' +
    'uuid-ossp,' +
    'mysql_fdw,pageinspect,pg_bigm,pg_buffercache,pg_cron,pg_freespacemap,pg_hashids,pg_hint_plan,pg_ivm,pg_jieba,' +
    'pg_partman,pg_prewarm,pg_repack,pg_similarity,pg_sphere,pg_squeeze,pg_stat_log,pg_stat_statements,pg_surgery,' +
    'pg_trgm,pg_visibility,pg_walinspect,pgagent,pgaudit,pgcrypto,pglogical,pglogical_origin,pgrouting,pgrowlocks,' +
    'pgstattuple,pldbgapi,plperl,plpgsql,pltcl,plv8,postgis,postgis_raster,postgis_sfcgal,postgis_tiger_geocoder,' +
    'postgis_topology,postgres_fdw,rdkit,rds_server_handler,refint,roaringbitmap,rum,seg,sequential_uuids,smlar,' +
    'sslinfo,starrocks_fdw,tablefunc,tcn,tencentdb_ai,tencentdb_failover_slot,tencentdb_scf,tencentdb_index_advisor,' +
    'tencentdb_serverless,tencentdb_sql_throttling,tencentdb_superuser,tencentdb_system_stat,tencentdb_wal_stat,' +
    'timescaledb,topn,tsm_system_rows,tsm_system_time,unaccent,vector,vectorscale,xml2,zhparser'
  ).split(','),
);

export function matchesTablePattern(
  schema: string,
  table: string,
  patterns: string[] | undefined,
): boolean {
  if (!patterns || patterns.length === 0) return false;
  const full = `${schema}.${table}`;
  return patterns.some((p) => p === full || p === table || p === `${schema}.*` || p === '*');
}

export function isTableSelected(
  schema: string,
  table: string,
  include: string[] | undefined,
  exclude: string[] | undefined,
): boolean {
  if (exclude && matchesTablePattern(schema, table, exclude)) return false;
  if (include && include.length > 0) return matchesTablePattern(schema, table, include);
  return true;
}

export interface RewriteResult {
  sql: string;
  rewrites: string[];
}

/**
 * True when rewriteAuthUid is 'auto' and the target auth.uid() type cannot be
 * classified as pg-auth or supabase-auth. Callers must fail closed instead of
 * guessing UUID.
 */
export function isAuthUidRewriteUnresolved(
  profile: IntrospectProfile,
  targetProbe?: TargetProbeContext,
): boolean {
  if (profile.rewriteAuthUid !== 'auto') return false;
  if (!targetProbe || targetProbe.status !== 'verified') return true;
  return targetProbe.targetAuthKind === 'unknown';
}

/**
 * Resolve whether auth.uid() expressions should be rewritten to auth.uid()::uuid
 * based on the provider profile and optional target probe context.
 * Auto mode rewrites only when the verified target is pg-auth; unknown types
 * never silently force UUID.
 */
export function shouldRewriteAuthUid(
  profile: IntrospectProfile,
  targetProbe?: TargetProbeContext,
): boolean {
  if (typeof profile.rewriteAuthUid === 'boolean') {
    return profile.rewriteAuthUid;
  }
  return targetProbe?.status === 'verified' && targetProbe.targetAuthKind === 'pg-auth';
}

/**
 * Resolve whether foreign keys referencing auth.users(id) (uuid) should be skipped
 * based on the provider profile and optional target probe context.
 */
export function shouldSkipAuthUsersUuidFk(
  profile: IntrospectProfile,
  targetProbe?: TargetProbeContext,
): boolean {
  if (typeof profile.skipAuthUsersUuidFk === 'boolean') {
    return profile.skipAuthUsersUuidFk;
  }
  if (targetProbe?.targetAuthKind === 'supabase-auth') {
    return Boolean(targetProbe.authUsersIdType && !/^uuid\b/i.test(targetProbe.authUsersIdType));
  }
  return true;
}

export type PolicyRoleResolution =
  | { ok: true; roles: string[]; mappedRoles: Array<{ from: string; to: string }> }
  | { ok: false; unmappedRoles: string[]; isRestrictive: boolean };

/**
 * PostgreSQL stores unquoted identifiers folded to lowercase. Quoted roles keep
 * exact spelling, so "Authenticated" and " public " are distinct from authenticated
 * and public. Never trim or case-fold role names when matching standard roles.
 */
export function isCanonicalPublicRole(role: string): boolean {
  return role === 'public';
}

function isAllowedTargetRole(
  role: string,
  allowed: ReadonlySet<string>,
  verifiedTargetRoles: ReadonlySet<string> | null,
): boolean {
  if (isCanonicalPublicRole(role)) return true;
  if (allowed.has(role)) return true;
  if (verifiedTargetRoles && verifiedTargetRoles.has(role)) return true;
  return false;
}

/**
 * Resolve RLS policy target roles against allowed CloudBase roles and explicit roleMap.
 * Never widens unmapped custom roles to PUBLIC; any unmapped role on a PERMISSIVE or
 * RESTRICTIVE policy returns { ok: false } so the caller emits a blocking pre-write gap.
 */
export function resolvePolicyRoles(
  roles: string[] | null | undefined,
  permissive: string,
  profile: IntrospectProfile,
  targetProbe?: TargetProbeContext,
): PolicyRoleResolution {
  const isRestrictive = permissive.trim().toUpperCase() === 'RESTRICTIVE';
  const allowed = profile.allowedTargetRoles ?? CLOUDBASE_STANDARD_ROLES;
  const verifiedTargetRoles =
    targetProbe?.status === 'verified' && targetProbe.existingRoles
      ? new Set(targetProbe.existingRoles)
      : null;
  const inputRoles = roles && roles.length > 0 ? roles : ['public'];

  const resolved: string[] = [];
  const seen = new Set<string>();
  const mappedRoles: Array<{ from: string; to: string }> = [];
  const unmappedRoles: string[] = [];

  for (const rawRole of inputRoles) {
    const role = rawRole;
    if (!role) continue;
    if (isCanonicalPublicRole(role)) {
      if (!seen.has('public')) {
        seen.add('public');
        resolved.push('public');
      }
      continue;
    }
    if (allowed.has(role)) {
      if (!seen.has(role)) {
        seen.add(role);
        resolved.push(role);
      }
      continue;
    }
    if (
      profile.roleStrategy === 'map' &&
      profile.roleMap &&
      Object.prototype.hasOwnProperty.call(profile.roleMap, role)
    ) {
      const targetRole = profile.roleMap[role];
      if (targetRole && isAllowedTargetRole(targetRole, allowed, verifiedTargetRoles)) {
        const normalized = isCanonicalPublicRole(targetRole) ? 'public' : targetRole;
        mappedRoles.push({ from: role, to: normalized });
        if (!seen.has(normalized)) {
          seen.add(normalized);
          resolved.push(normalized);
        }
        continue;
      }
    }
    unmappedRoles.push(role);
  }

  if (unmappedRoles.length > 0) {
    return { ok: false, unmappedRoles, isRestrictive };
  }
  return { ok: true, roles: resolved.length > 0 ? resolved : ['public'], mappedRoles };
}

/**
 * Resolve a single GRANT grantee role using allowed roles and optional roleMap.
 * Returns null if the role cannot be safely mapped to a target role.
 */
export function resolveGrantRole(
  role: string,
  profile: IntrospectProfile,
  targetProbe?: TargetProbeContext,
): string | null {
  const allowed = profile.allowedTargetRoles ?? CLOUDBASE_STANDARD_ROLES;
  const verifiedTargetRoles =
    targetProbe?.status === 'verified' && targetProbe.existingRoles
      ? new Set(targetProbe.existingRoles)
      : null;
  if (!isCanonicalPublicRole(role) && allowed.has(role)) {
    return role;
  }
  if (
    profile.roleStrategy === 'map' &&
    profile.roleMap &&
    Object.prototype.hasOwnProperty.call(profile.roleMap, role)
  ) {
    const mapped = profile.roleMap[role];
    if (mapped && !isCanonicalPublicRole(mapped) && isAllowedTargetRole(mapped, allowed, verifiedTargetRoles)) {
      return mapped;
    }
  }
  return null;
}

/** Platform/system grantees that are never migrated as application GRANTs. */
export const PLATFORM_GRANT_ROLES = new Set([
  'postgres',
  'supabase_admin',
  'supabase_auth_admin',
  'supabase_storage_admin',
  'supabase_replication_admin',
  'supabase_realtime_admin',
  'authenticator',
  'pgbouncer',
  'dashboard_user',
  'supabase_read_only_user',
]);

export function evaluateReservedSchemaGaps(
  selectedSchemas: string[],
  profile: IntrospectProfile,
  targetProbe?: TargetProbeContext,
): GapReportItem[] {
  const reserved = profile.reservedTargetSchemas ?? CLOUDBASE_RESERVED_SCHEMAS;
  const collidingSourceSchemas = selectedSchemas.filter((s) => reserved.has(s));
  if (collidingSourceSchemas.length === 0) return [];

  const out: GapReportItem[] = [];
  if (!targetProbe || targetProbe.status !== 'verified') {
    for (const schema of collidingSourceSchemas) {
      out.push({
        category: 'target-unverifiable',
        name: schema,
        reason: `源端包含保留 schema "${schema}"，但当前无法核实目标库状态（${targetProbe?.reason ?? '缺少目标端只读探测'}），已阻断写入。建议使用目标 PG 实例上的独立应用库并通过 target.databaseUrl 直连核实，或通过 modules.schema.excludeSchemas 排除`,
        detail: targetProbe?.reason,
        blocking: true,
      });
    }
    return out;
  }

  const occupied = new Set(targetProbe.occupiedReservedSchemas ?? []);
  for (const schema of collidingSourceSchemas) {
    if (occupied.has(schema)) {
      out.push({
        category: 'schema-collision',
        name: schema,
        reason: `源端包含保留 schema "${schema}"，且目标库该 schema 已存在对象，已阻断写入以避免覆盖平台结构。建议在目标 PG 实例上新建独立应用库迁移，或通过 modules.schema.excludeSchemas 排除`,
        detail: `occupied target schema: ${schema}`,
        blocking: true,
      });
    }
  }
  return out;
}

function isTextLikeColumnType(type: string | undefined): boolean {
  if (!type) return false;
  return /^(text|character varying|varchar|character|citext)\b/i.test(type.trim());
}

function comparedColumnName(expression: string, uidIndex: number): string | undefined {
  const before = expression.slice(0, uidIndex);
  const after = expression.slice(uidIndex + 'auth.uid()'.length);
  const left = /(?:^|[^\w."])((?:"[^"]+"|[A-Za-z_][\w$]*)(?:\.(?:"[^"]+"|[A-Za-z_][\w$]*))?)\s*=\s*$/.exec(
    before,
  );
  if (left) {
    const raw = left[1].includes('.') ? left[1].slice(left[1].lastIndexOf('.') + 1) : left[1];
    return raw.replace(/"/g, '').toLowerCase();
  }
  const right = /^\s*=\s*((?:"[^"]+"|[A-Za-z_][\w$]*)(?:\.(?:"[^"]+"|[A-Za-z_][\w$]*))?)/.exec(after);
  if (right) {
    const raw = right[1].includes('.') ? right[1].slice(right[1].lastIndexOf('.') + 1) : right[1];
    return raw.replace(/"/g, '').toLowerCase();
  }
  return undefined;
}

/**
 * Rewrite auth.uid() to auth.uid()::uuid for verified pg-auth targets.
 * Skip expressions that already cast auth.uid(), and skip comparisons against
 * text-like columns so `text_col = auth.uid()` stays valid on pg-auth.
 */
export function rewriteAuthUidCasts(expression: string, columnTypes?: Map<string, string>): RewriteResult {
  const rewrites: string[] = [];
  const sql = expression.replace(/auth\.uid\(\)(?!\s*::)/g, (match, offset: number) => {
    if (columnTypes) {
      const column = comparedColumnName(expression, offset);
      if (column && isTextLikeColumnType(columnTypes.get(column))) {
        return match;
      }
    }
    rewrites.push(match);
    return 'auth.uid()::uuid';
  });
  return { sql, rewrites };
}
