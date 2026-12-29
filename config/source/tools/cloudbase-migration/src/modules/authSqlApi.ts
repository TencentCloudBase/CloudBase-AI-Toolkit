import type { ResolvedConfig } from '../types.ts';
import type { StateStore } from '../state.ts';
import { connectSourcePg, quoteIdent } from '../pg.ts';
import type { SqlApiClient } from '../target/sqlApi.ts';
import {
  AUTH_TABLES,
  authCopyWhereClause,
  authObjectKey,
  rewriteAudSelectExpr,
  sanitizeAuthDiagnostic,
  shouldIncludeAnonymous,
} from './authShared.ts';

export interface AuthSqlApiResult {
  status: 'success' | 'failed' | 'skipped';
  detail: string;
  failures: Array<{ key: string; error: string }>;
}

const MAX_STATEMENT_LENGTH = 300_000;

function lit(v: string): string {
  return `'${v.replace(/'/g, "''")}'`;
}

export async function runAuthViaSqlApi(
  cfg: ResolvedConfig,
  state: StateStore,
  api: SqlApiClient,
  options: { force?: boolean } = {},
): Promise<AuthSqlApiResult> {
  const failures: Array<{ key: string; error: string }> = [];
  const source = await connectSourcePg(cfg.source.databaseUrl!);
  try {
    const hasAnonymousColumn = Boolean(
      (
        await source.query<{ exists: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'auth' AND table_name = 'users' AND column_name = 'is_anonymous'
           ) AS exists`,
        )
      ).rows[0]?.exists,
    );
    for (const table of AUTH_TABLES) {
      const exists = await api.query<{ exists: boolean }>(
        `SELECT to_regclass(${lit(`auth.${table}`)}) IS NOT NULL AS exists`,
      );
      if (!exists[0]?.exists) {
        failures.push({ key: authObjectKey(table), error: `目标库缺少 auth.${table}` });
        continue;
      }
      const key = authObjectKey(table);
      if (!options.force && state.isDone(key)) continue;
      state.beginObject(key, 'table', 'auth', table);
      try {
        const srcColsRes = await source.query<{ column_name: string }>(
          `SELECT column_name FROM information_schema.columns WHERE table_schema='auth' AND table_name=$1 ORDER BY ordinal_position`,
          [table],
        );
        const dstColsRes = await api.query<{ column_name: string }>(
          `SELECT column_name FROM information_schema.columns
           WHERE table_schema='auth' AND table_name=${lit(table)} AND is_generated <> 'ALWAYS' ORDER BY ordinal_position`,
        );
        const dstSet = new Set(dstColsRes.map((r) => r.column_name));
        const common = srcColsRes.rows.map((r) => r.column_name).filter((c) => dstSet.has(c));
        if (common.length === 0) throw new Error(`auth.${table} 与目标表没有公共列`);
        if (!common.includes('id')) throw new Error(`auth.${table} 缺少 id 列，无法幂等写入`);

        const literalExprs = common.map((c) => {
          const audExpr = table === 'users' ? rewriteAudSelectExpr(cfg, c, true) : undefined;
          if (audExpr) return audExpr;
          if (table === 'users' && c === 'encrypted_password') {
            if (cfg.modules.auth.passwordHash === 'reset') return `NULL::text AS ${quoteIdent(c)}`;
            return `quote_nullable(CASE WHEN ${quoteIdent(c)} LIKE '$2a$%' OR ${quoteIdent(c)} LIKE '$2b$%' THEN ${quoteIdent(c)} ELSE NULL END) AS ${quoteIdent(c)}`;
          }
          return `quote_nullable(${quoteIdent(c)}::text) AS ${quoteIdent(c)}`;
        });
        const where = authCopyWhereClause(table, cfg, hasAnonymousColumn);
        const res = await source.query<Record<string, string | null>>(
          `SELECT ${literalExprs.join(', ')}, ${quoteIdent('id')}::text AS __row_id
             FROM ${quoteIdent('auth')}.${quoteIdent(table)}${where}
             ORDER BY ${quoteIdent('id')}`,
        );
        const colList = common.map((c) => quoteIdent(c)).join(', ');
        const updates = common
          .filter((c) => c !== 'id')
          .map((c) => `${quoteIdent(c)} = EXCLUDED.${quoteIdent(c)}`)
          .join(', ');
        const conflict = ` ON CONFLICT (${quoteIdent('id')}) DO UPDATE SET ${updates || `${quoteIdent('id')} = EXCLUDED.${quoteIdent('id')}`}`;
        const pendingRows = res.rows.filter((row) => {
          const rowId = row.__row_id;
          if (!rowId) throw new Error(`auth.${table} 缺少 id 列，无法幂等写入`);
          return options.force || !state.isChunkDone(key, `id:${rowId}`);
        });
        let batch: string[] = [];
        let batchIds: string[] = [];
        let length = 0;
        const flush = async () => {
          if (batch.length === 0) return;
          await api.exec(
            `INSERT INTO ${quoteIdent('auth')}.${quoteIdent(table)} (${colList}) VALUES ${batch.join(', ')}${conflict};`,
          );
          for (const rowId of batchIds) state.markChunk(key, `id:${rowId}`, 'done');
          batch = [];
          batchIds = [];
          length = 0;
        };
        for (const row of pendingRows) {
          const tuple = `(${common.map((c) => row[c] ?? 'NULL').join(', ')})`;
          if (batch.length > 0 && length + tuple.length > MAX_STATEMENT_LENGTH) await flush();
          batch.push(tuple);
          batchIds.push(row.__row_id!);
          length += tuple.length + 2;
        }
        await flush();
        state.markObject(key, 'table', 'auth', table, 'done');
      } catch (err) {
        const msg = sanitizeAuthDiagnostic(err instanceof Error ? err.message : String(err));
        state.markObject(key, 'table', 'auth', table, 'failed', msg);
        failures.push({ key, error: msg });
      }
    }
  } finally {
    await source.end();
  }
  const anonymousNote = shouldIncludeAnonymous(cfg) ? '' : '；已按 includeAnonymous=false 排除匿名用户';
  return {
    status: failures.length ? 'failed' : 'success',
    detail: failures.length
      ? `Auth 迁移失败（sql-api）：${failures.map((f) => f.error).join('; ')}`
      : `已通过 SQL API 迁移 auth.users / auth.identities${anonymousNote}`,
    failures,
  };
}
