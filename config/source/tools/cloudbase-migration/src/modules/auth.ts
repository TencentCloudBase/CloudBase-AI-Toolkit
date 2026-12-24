import { pipeline } from 'node:stream/promises';
import { from as copyFrom, to as copyTo } from 'pg-copy-streams';
import type { ResolvedConfig } from '../types.ts';
import type { StateStore } from '../state.ts';
import { connectSourcePg, quoteIdent } from '../pg.ts';
import type { PgClient } from '../pg.ts';
import { withRetry } from '../retry.ts';

export interface AuthRunResult {
  status: 'success' | 'failed' | 'skipped';
  detail: string;
  failures: Array<{ key: string; error: string }>;
  hashResetUsers?: number;
}

const AUTH_TABLES = ['users', 'identities'];

async function tableColumns(client: PgClient, table: string): Promise<string[]> {
  const res = await client.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = 'auth' AND table_name = $1 ORDER BY ordinal_position`,
    [table],
  );
  return res.rows.map((r) => r.column_name);
}

async function tableExists(client: PgClient, schema: string, table: string): Promise<boolean> {
  const res = await client.query<{ exists: boolean }>('SELECT to_regclass($1) IS NOT NULL AS exists', [
    `${quoteIdent(schema)}.${quoteIdent(table)}`,
  ]);
  return Boolean(res.rows[0]?.exists);
}

export async function runAuthModule(
  cfg: ResolvedConfig,
  state: StateStore,
  targetRaw: PgClient | null,
  options: { failFast?: boolean; force?: boolean } = {},
): Promise<AuthRunResult> {
  const failures: Array<{ key: string; error: string }> = [];
  if (!targetRaw) {
    return {
      status: 'failed',
      detail: 'Auth 迁移需要目标端 PG 协议直连（target.mode=direct）',
      failures: [{ key: 'auth', error: '目标端没有直连连接' }],
    };
  }
  const source = await connectSourcePg(cfg.source.databaseUrl!);
  let hashResetUsers = 0;
  try {
    const hasUsers = await tableExists(source, 'auth', 'users');
    if (!hasUsers) {
      return { status: 'skipped', detail: '源库没有 auth.users', failures: [] };
    }
    for (const table of AUTH_TABLES) {
      const qualifiedName = `${quoteIdent('auth')}.${quoteIdent(table)}`;
      const key = `auth:${qualifiedName}`;
      if (!(await tableExists(source, 'auth', table))) continue;
      if (!(await tableExists(targetRaw, 'auth', table))) {
        failures.push({ key, error: `目标库缺少 auth.${table}，无法迁移` });
        if (options.failFast) break;
        continue;
      }
      if (!options.force && state.isDone(key)) continue;
      state.beginObject(key, 'table', 'auth', table);
      try {
        const srcCols = await tableColumns(source, table);
        const dstCols = await tableColumns(targetRaw, table);
        const dstSet = new Set(dstCols);
        const common = srcCols.filter((c) => dstSet.has(c));
        if (common.length === 0) throw new Error(`auth.${table} 与目标表没有公共列`);

        const selectExprs = common.map((c) => {
          if (table === 'users' && c === 'encrypted_password') {
            const reset = cfg.modules.auth.passwordHash === 'reset';
            if (reset) {
              return `NULL::text AS ${quoteIdent(c)}`;
            }
            // auto / compatible：只迁 bcrypt 哈希，其余置 NULL 交由重置
            return `CASE WHEN ${quoteIdent(c)} LIKE '$2a$%' OR ${quoteIdent(c)} LIKE '$2b$%' THEN ${quoteIdent(c)} ELSE NULL END AS ${quoteIdent(c)}`;
          }
          return quoteIdent(c);
        });
        if (
          table === 'users' &&
          common.includes('encrypted_password') &&
          cfg.modules.auth.passwordHash !== 'reset'
        ) {
          const resetRes = await source.query<{ n: string }>(
            `SELECT count(*)::text AS n FROM auth.users
             WHERE encrypted_password IS NOT NULL AND encrypted_password <> ''
               AND NOT (encrypted_password LIKE '$2a$%' OR encrypted_password LIKE '$2b$%')`,
          );
          hashResetUsers += Number(resetRes.rows[0]?.n ?? 0);
        }

        const colList = common.map((c) => quoteIdent(c)).join(', ');
        const sqlFrom = `COPY (SELECT ${selectExprs.join(', ')} FROM ${qualifiedName}) TO STDOUT`;
        const sqlTo = `COPY ${qualifiedName} (${colList}) FROM STDIN`;

        await withRetry(
          async () => {
            const srcStream = source.query(copyTo(sqlFrom));
            const dstStream = targetRaw.query(copyFrom(sqlTo));
            await pipeline(srcStream, dstStream);
          },
          { retries: 2 },
        );
        state.markObject(key, 'table', 'auth', table, 'done');
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        state.markObject(key, 'table', 'auth', table, 'failed', message);
        failures.push({ key, error: message });
        if (options.failFast) break;
      }
    }
  } finally {
    await source.end();
  }

  const detail =
    `已迁移 auth.users / auth.identities；会话与 refresh token 不迁移，用户需重新登录` +
    (hashResetUsers > 0 ? `；${hashResetUsers} 个非 bcrypt 密码已置空，需重置密码` : '');
  return {
    status: failures.length ? 'failed' : 'success',
    detail,
    failures,
    hashResetUsers,
  };
}

export async function verifyAuthCounts(
  cfg: ResolvedConfig,
  targetRaw: PgClient,
): Promise<Array<{ table: string; source: number; target: number; passed: boolean }>> {
  const source = await connectSourcePg(cfg.source.databaseUrl!);
  const out: Array<{ table: string; source: number; target: number; passed: boolean }> = [];
  try {
    for (const table of AUTH_TABLES) {
      if (!(await tableExists(source, 'auth', table))) continue;
      if (!(await tableExists(targetRaw, 'auth', table))) {
        out.push({ table, source: -1, target: 0, passed: false });
        continue;
      }
      const q = `SELECT count(*)::bigint AS n FROM ${quoteIdent('auth')}.${quoteIdent(table)}`;
      const s = await source.query<{ n: string }>(q);
      const t = await targetRaw.query<{ n: string }>(q);
      const sc = Number(s.rows[0].n);
      const tc = Number(t.rows[0].n);
      out.push({ table, source: sc, target: tc, passed: sc === tc });
    }
  } finally {
    await source.end();
  }
  return out;
}
