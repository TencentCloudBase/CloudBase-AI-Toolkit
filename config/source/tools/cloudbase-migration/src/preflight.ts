import { runnerFromPg, runnerFromSqlApi, type SqlRunner } from './modules/realtime.ts';
import type { PgClient } from './pg.ts';
import { quoteLiteral } from './pg.ts';
import { getSourceProvider } from './providers/registry.ts';
import type {
  IntrospectProfile,
  ModuleCapability,
  SourceProbeOptions,
  SourceProbeResult,
  TargetAuthMethod,
} from './providers/types.ts';
import {
  CLOUDBASE_RESERVED_SCHEMAS,
  DEFAULT_INTROSPECT_PROFILE,
  evaluateReservedSchemaGaps,
} from './schema/rules.ts';
export { evaluateReservedSchemaGaps } from './schema/rules.ts';
import type { SchemaPlan } from './schema/introspect.ts';
import type { SqlApiClient } from './target/sqlApi.ts';
import type {
  GapReportItem,
  ModuleName,
  ResolvedConfig,
  TargetAuthKind,
  TargetProbeContext,
} from './types.ts';

export type { ModuleCapability, SourceProbeResult, TargetAuthMethod } from './providers/types.ts';

export const BLOCKING_GAP_CATEGORIES: ReadonlySet<string> = new Set([
  'role-policy',
  'schema-collision',
  'target-unverifiable',
  'auth-uid-unknown',
]);

export interface PreflightResult {
  authMethod: TargetAuthMethod;
  sourceApi: SourceProbeResult;
  capabilities: Record<ModuleName, ModuleCapability>;
  targetProbe?: TargetProbeContext;
}

export interface ProbeTargetOptions {
  targetRaw?: PgClient | null;
  sqlApi?: SqlApiClient | null;
  runner?: SqlRunner | null;
  channel?: 'direct' | 'sql-api';
  reservedSchemas?: ReadonlySet<string>;
  allowSqlApiProbe?: boolean;
  authMethod?: TargetAuthMethod;
  hasAkSk?: boolean;
}

export function resolveTargetAuthMethod(cfg: ResolvedConfig): TargetAuthMethod {
  if (cfg.target.apiKey) return 'apiKey';
  if (cfg.target.secretId && cfg.target.secretKey) return 'aksk';
  if (cfg.target.cliLoggedIn) return 'cli';
  return 'none';
}

export function deriveCapabilities(
  cfg: ResolvedConfig,
  authMethod: TargetAuthMethod,
  options: { targetDbUnavailable?: boolean } = {},
): Record<ModuleName, ModuleCapability> {
  return getSourceProvider(cfg.source.provider).deriveCapabilities(cfg, authMethod, options);
}

export async function runPreflight(
  cfg: ResolvedConfig,
  options?: SourceProbeOptions,
): Promise<PreflightResult> {
  const provider = getSourceProvider(cfg.source.provider);
  const authMethod = resolveTargetAuthMethod(cfg);
  const sourceApi = provider.probeSource
    ? await provider.probeSource(cfg, options)
    : { checked: false, ok: true };
  const capabilities = provider.deriveCapabilities(cfg, authMethod);
  return { authMethod, sourceApi, capabilities };
}

export function classifyTargetAuthKind(uidReturnType: string | undefined): TargetAuthKind {
  if (!uidReturnType) return 'unknown';
  const normalized = uidReturnType.trim().toLowerCase();
  if (normalized === 'uuid') return 'supabase-auth';
  if (normalized === 'text') return 'pg-auth';
  return 'unknown';
}

function requireSingleScalarRow<T extends Record<string, unknown>>(
  rows: T[],
  field: string,
  label: string,
): string {
  if (rows.length !== 1) {
    throw new Error(`目标库 ${label} 探测必须恰好返回一行，实际 ${rows.length} 行`);
  }
  const row = rows[0] ?? {};
  const keys = Object.keys(row);
  if (keys.length !== 1 || keys[0] !== field) {
    throw new Error(`目标库 ${label} 探测必须恰好返回字段 ${field}，实际列为 ${keys.join(',') || '(none)'}`);
  }
  const value = row[field];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`目标库 ${label} 探测返回了缺少 ${field} 的行`);
  }
  return value.trim();
}

/** Live target AuthKind probe. Must execute auth.uid(); catalog guesses are not used. */
export const TARGET_AUTH_UID_PROBE_SQL = `SELECT pg_typeof(auth.uid())::text AS uid_type`;

/**
 * Probe target PostgreSQL catalog (read-only) to inspect reserved schema occupancy,
 * auth.uid() / auth.users.id types, and existing roles before any write occurs.
 */
export async function probeTarget(options: ProbeTargetOptions): Promise<TargetProbeContext> {
  const reserved = [...(options.reservedSchemas ?? CLOUDBASE_RESERVED_SCHEMAS)];
  let runner: SqlRunner | null = options.runner ?? null;
  let channel: 'direct' | 'sql-api' | 'none' = options.channel ?? 'none';

  if (!runner && options.targetRaw) {
    runner = runnerFromPg(options.targetRaw);
    channel = 'direct';
  } else if (!runner && options.allowSqlApiProbe && options.sqlApi) {
    runner = runnerFromSqlApi(options.sqlApi);
    channel = 'sql-api';
  }

  if (!runner) {
    const isAkSk = options.authMethod === 'aksk' || Boolean(options.hasAkSk);
    const reason = isAkSk
      ? '目标端当前为仅 AK/SK 认证（无 target.databaseUrl 直连），无法核实目标库状态'
      : '缺少目标端数据库连接，无法核实目标库状态';
    return {
      status: 'unverifiable',
      channel: 'none',
      targetAuthKind: 'unknown',
      reason,
    };
  }

  try {
    let occupiedReservedSchemas: string[] = [];
    if (reserved.length > 0) {
      const reservedList = reserved.map(quoteLiteral).join(', ');
      const occRows = await runner.query<{ nspname: string }>(
        `SELECT DISTINCT n.nspname
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname IN (${reservedList})
           AND c.relkind IN ('r','p','v','m','S','f')
         ORDER BY n.nspname`,
      );
      occupiedReservedSchemas = occRows.map((r) => {
        if (typeof r.nspname !== 'string' || r.nspname.length === 0) {
          throw new Error('目标库保留 schema 探测返回了缺少 nspname 的行');
        }
        return r.nspname;
      });
    }

    const uidRows = await runner.query<{ uid_type: string }>(TARGET_AUTH_UID_PROBE_SQL);
    if (uidRows.length === 0) {
      return {
        status: 'unverifiable',
        channel,
        targetAuthKind: 'unknown',
        reason: '目标库 auth.uid() 实时探测未返回结果，无法核实 AuthKind',
      };
    }
    const authUidReturnType = requireSingleScalarRow(uidRows, 'uid_type', 'auth.uid()');

    const usersIdRows = await runner.query<{ id_type: string }>(
      `SELECT format_type(a.atttypid, a.atttypmod) AS id_type
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'auth' AND c.relname = 'users' AND a.attname = 'id'
         AND a.attnum > 0 AND NOT a.attisdropped`,
    );
    let authUsersIdType: string | undefined;
    if (usersIdRows.length > 1) {
      throw new Error(`目标库 auth.users.id 探测必须至多返回一行，实际 ${usersIdRows.length} 行`);
    }
    if (usersIdRows.length === 1) {
      authUsersIdType = requireSingleScalarRow(usersIdRows, 'id_type', 'auth.users.id');
    }

    const roleRows = await runner.query<{ rolname: string }>(
      'SELECT rolname FROM pg_roles ORDER BY rolname',
    );
    const existingRoles = roleRows.map((r) => {
      if (typeof r.rolname !== 'string' || r.rolname.length === 0) {
        throw new Error('目标库 pg_roles 探测返回了缺少 rolname 的行');
      }
      return r.rolname;
    });
    // A real PostgreSQL instance always has roles; an empty pg_roles result means the probe did not actually read the catalog.
    if (existingRoles.length === 0) {
      return {
        status: 'unverifiable',
        channel,
        targetAuthKind: 'unknown',
        reason: '目标库 pg_roles 探测结果为空，无法核实目标库状态',
      };
    }

    return {
      status: 'verified',
      channel,
      targetAuthKind: classifyTargetAuthKind(authUidReturnType),
      authUidReturnType,
      authUsersIdType,
      occupiedReservedSchemas,
      existingRoles,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      status: 'unverifiable',
      channel,
      targetAuthKind: 'unknown',
      reason: `目标库只读探测失败：${message}`,
    };
  }
}

export function isBlockingGap(gap: GapReportItem): boolean {
  return gap.blocking === true || BLOCKING_GAP_CATEGORIES.has(gap.category);
}

export interface PreWriteCheckInput {
  cfg: ResolvedConfig;
  modules: ModuleName[];
  capabilities: Record<ModuleName, ModuleCapability>;
  plan: SchemaPlan;
  profile?: IntrospectProfile;
  targetProbe?: TargetProbeContext;
}

/**
 * Evaluate all pre-write blocking conditions before any target mutation executes.
 * Returns deduplicated blocking gaps; a non-empty list MUST abort migrate with zero writes.
 */
export function evaluatePreWriteBlocks(input: PreWriteCheckInput): GapReportItem[] {
  const { cfg, modules, plan, targetProbe } = input;
  const profile = input.profile ?? DEFAULT_INTROSPECT_PROFILE;

  // Gate on selected DB modules, not on whether those modules are currently executable.
  // Otherwise schema,storage + API-key-only could skip schema blockers and still write Storage.
  const dbModulesSelected = modules.some(
    (m) =>
      m === 'schema' ||
      m === 'auth' ||
      m === 'realtime' ||
      m === 'cron' ||
      (m === 'data' && cfg.modules.data.transport !== 'dts'),
  );

  const blockers: GapReportItem[] = [];
  const seen = new Set<string>();
  const addBlocker = (gap: GapReportItem): void => {
    const key = `${gap.category}:${gap.name}`;
    if (seen.has(key)) return;
    seen.add(key);
    blockers.push({ ...gap, blocking: true });
  };

  if (dbModulesSelected) {
    for (const gap of plan.gaps) {
      if (isBlockingGap(gap)) {
        addBlocker(gap);
      }
    }

    for (const gap of evaluateReservedSchemaGaps(plan.schemas, profile, targetProbe)) {
      addBlocker(gap);
    }

    // Default fail-closed: unverifiable target blocks writes unless the operator
    // explicitly sets preflight.requireTargetProbe=false.
    if (cfg.preflight.requireTargetProbe !== false && (!targetProbe || targetProbe.status !== 'verified')) {
      addBlocker({
        category: 'target-unverifiable',
        name: 'targetProbe',
        reason: `写前目标探测未能核实目标库状态（${targetProbe?.reason ?? '未执行目标探测'}），已阻断写入。仅当显式设置 preflight.requireTargetProbe=false 时才允许跳过该门禁`,
        detail: targetProbe?.reason,
        blocking: true,
      });
    }
  }

  return blockers;
}

export function describeAuthMethod(method: TargetAuthMethod): string {
  switch (method) {
    case 'apiKey':
      return 'API Key';
    case 'aksk':
      return '腾讯云 AK/SK';
    case 'cli':
      return 'CloudBase CLI 登录态';
    default:
      return '无';
  }
}
