import { pipeline } from 'node:stream/promises';
import { from as copyFrom, to as copyTo } from 'pg-copy-streams';
import type { ResolvedConfig, VerificationItem } from '../types.ts';
import type { StateStore } from '../state.ts';
import { connectSourcePg, quoteIdent } from '../pg.ts';
import type { PgClient } from '../pg.ts';
import {
  AUTH_TABLES,
  authAudMismatchSql,
  authCopyWhereClause,
  authIdentitiesCountSql,
  authObjectKey,
  authUsersCountSql,
  parseExactCount,
  rewriteAudSelectExpr,
  sanitizeAuthDiagnostic,
  shouldIncludeAnonymous,
  shouldRewriteAud,
  type AuthTableName,
} from './authShared.ts';

export interface AuthRunResult {
  status: 'success' | 'failed' | 'skipped';
  detail: string;
  failures: Array<{ key: string; error: string }>;
  hashResetUsers?: number;
}

async function tableColumns(
  client: PgClient,
  table: string,
  options: { excludeGenerated?: boolean } = {},
): Promise<string[]> {
  const generatedFilter = options.excludeGenerated ? ` AND is_generated <> 'ALWAYS'` : '';
  const res = await client.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = 'auth' AND table_name = $1${generatedFilter} ORDER BY ordinal_position`,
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

async function columnExists(client: PgClient, table: string, column: string): Promise<boolean> {
  const res = await client.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'auth' AND table_name = $1 AND column_name = $2
     ) AS exists`,
    [table, column],
  );
  return Boolean(res.rows[0]?.exists);
}

export function buildAuthCopySelectSql(
  cfg: ResolvedConfig,
  table: AuthTableName,
  common: string[],
  hasAnonymousColumn: boolean,
): { selectSql: string; copyToSql: string; copyFromSql: string } {
  const qualifiedName = `${quoteIdent('auth')}.${quoteIdent(table)}`;
  const selectExprs = common.map((c) => {
    const audExpr = table === 'users' ? rewriteAudSelectExpr(cfg, c, false) : undefined;
    if (audExpr) return audExpr;
    if (table === 'users' && c === 'encrypted_password') {
      const reset = cfg.modules.auth.passwordHash === 'reset';
      if (reset) {
        return `NULL::text AS ${quoteIdent(c)}`;
      }
      // auto / compatible: copy bcrypt hashes only; other hashes become NULL and require reset.
      return `CASE WHEN ${quoteIdent(c)} LIKE '$2a$%' OR ${quoteIdent(c)} LIKE '$2b$%' THEN ${quoteIdent(c)} ELSE NULL END AS ${quoteIdent(c)}`;
    }
    return quoteIdent(c);
  });
  const where = authCopyWhereClause(table, cfg, hasAnonymousColumn);
  const colList = common.map((c) => quoteIdent(c)).join(', ');
  const selectSql = `SELECT ${selectExprs.join(', ')} FROM ${qualifiedName}${where}`;
  return {
    selectSql,
    copyToSql: `COPY (${selectSql}) TO STDOUT`,
    copyFromSql: `COPY ${qualifiedName} (${colList}) FROM STDIN`,
  };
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
    const hasAnonymousColumn = await columnExists(source, 'users', 'is_anonymous');
    const pending: AuthTableName[] = [];
    for (const table of AUTH_TABLES) {
      const key = authObjectKey(table);
      if (!(await tableExists(source, 'auth', table))) continue;
      if (!(await tableExists(targetRaw, 'auth', table))) {
        failures.push({ key, error: `目标库缺少 auth.${table}，无法迁移` });
        if (options.failFast) break;
        continue;
      }
      pending.push(table);
    }
    const needsCopy = pending.filter((table) => options.force || !state.isDone(authObjectKey(table)));

    if (needsCopy.length > 0 && failures.length === 0) {
      await targetRaw.query('BEGIN');
      try {
        for (const table of pending) {
          const key = authObjectKey(table);
          if (!options.force && state.isDone(key) && !needsCopy.includes(table)) continue;
          state.beginObject(key, 'table', 'auth', table);
          const srcCols = await tableColumns(source, table);
          const dstCols = await tableColumns(targetRaw, table, { excludeGenerated: true });
          const dstSet = new Set(dstCols);
          const common = srcCols.filter((c) => dstSet.has(c));
          if (common.length === 0) throw new Error(`auth.${table} 与目标表没有公共列`);
          if (!common.includes('id')) throw new Error(`auth.${table} 缺少 id 列，无法幂等写入`);

          if (
            table === 'users' &&
            common.includes('encrypted_password') &&
            cfg.modules.auth.passwordHash !== 'reset'
          ) {
            const where = authCopyWhereClause(table, cfg, hasAnonymousColumn);
            const resetRes = await source.query<{ n: string }>(
              `SELECT count(*)::text AS n FROM auth.users
               WHERE encrypted_password IS NOT NULL AND encrypted_password <> ''
                 AND NOT (encrypted_password LIKE '$2a$%' OR encrypted_password LIKE '$2b$%')
                 ${where.replace(/^ WHERE /, ' AND ')}`,
            );
            hashResetUsers += Number(resetRes.rows[0]?.n ?? 0);
          }

          const copySql = buildAuthCopySelectSql(cfg, table, common, hasAnonymousColumn);
          const tempName = `cb_mig_auth_${table}`;
          const tempQualified = `pg_temp.${quoteIdent(tempName)}`;
          const colList = common.map((c) => quoteIdent(c)).join(', ');
          const updates = common
            .filter((c) => c !== 'id')
            .map((c) => `${quoteIdent(c)} = EXCLUDED.${quoteIdent(c)}`)
            .join(', ');
          await targetRaw.query(`DROP TABLE IF EXISTS ${tempQualified}`);
          await targetRaw.query(
            `CREATE TEMP TABLE ${quoteIdent(tempName)} ON COMMIT DROP AS SELECT ${colList} FROM ${quoteIdent('auth')}.${quoteIdent(table)} WHERE false`,
          );
          const srcStream = source.query(copyTo(copySql.copyToSql));
          const dstStream = targetRaw.query(copyFrom(`COPY ${tempQualified} (${colList}) FROM STDIN`));
          await pipeline(srcStream, dstStream);
          await targetRaw.query(
            `INSERT INTO ${quoteIdent('auth')}.${quoteIdent(table)} (${colList})
             SELECT ${colList} FROM ${tempQualified}
             ON CONFLICT (${quoteIdent('id')}) DO UPDATE SET ${updates || `${quoteIdent('id')} = EXCLUDED.${quoteIdent('id')}`}`,
          );
        }
        await targetRaw.query('COMMIT');
        for (const table of pending) {
          state.markObject(authObjectKey(table), 'table', 'auth', table, 'done');
        }
      } catch (err) {
        await targetRaw.query('ROLLBACK').catch(() => undefined);
        const message = sanitizeAuthDiagnostic(err instanceof Error ? err.message : String(err));
        for (const table of needsCopy) {
          const key = authObjectKey(table);
          state.markObject(key, 'table', 'auth', table, 'failed', message);
          failures.push({ key, error: message });
        }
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
  const items = await verifyAuthModule(cfg, targetRaw);
  return items
    .filter((item) => item.check.startsWith('auth.') && item.check.endsWith(' 行数'))
    .map((item) => {
      const table = item.check.slice('auth.'.length, -' 行数'.length);
      const match = /源端 (-?\d+)，目标端 (-?\d+)/.exec(item.detail ?? '');
      return {
        table,
        source: match ? Number(match[1]) : -1,
        target: match ? Number(match[2]) : -1,
        passed: item.passed,
      };
    });
}

export async function verifyAuthModule(cfg: ResolvedConfig, targetRaw: PgClient): Promise<VerificationItem[]> {
  const source = await connectSourcePg(cfg.source.databaseUrl!);
  const out: VerificationItem[] = [];
  try {
    const sourceHasAnonymous = await columnExists(source, 'users', 'is_anonymous');
    const targetHasAnonymous = await columnExists(targetRaw, 'users', 'is_anonymous');
    const excludeAnonymous = !shouldIncludeAnonymous(cfg);
    for (const table of AUTH_TABLES) {
      if (!(await tableExists(source, 'auth', table))) continue;
      if (!(await tableExists(targetRaw, 'auth', table))) {
        out.push({
          module: 'auth',
          check: `auth.${table} 行数`,
          passed: false,
          detail: `源端 -1，目标端 0`,
        });
        continue;
      }
      const countSql =
        table === 'users'
          ? {
              source: authUsersCountSql({
                excludeBuiltinAdmin: true,
                excludeAnonymous,
                hasAnonymousColumn: sourceHasAnonymous,
              }),
              target: authUsersCountSql({
                excludeBuiltinAdmin: true,
                excludeAnonymous,
                hasAnonymousColumn: targetHasAnonymous,
              }),
            }
          : {
              source: authIdentitiesCountSql({
                excludeBuiltinAdmin: true,
                excludeAnonymous,
                hasAnonymousColumn: sourceHasAnonymous,
              }),
              target: authIdentitiesCountSql({
                excludeBuiltinAdmin: true,
                excludeAnonymous,
                hasAnonymousColumn: targetHasAnonymous,
              }),
            };
      const s = await source.query<{ n: string }>(countSql.source);
      const t = await targetRaw.query<{ n: string }>(countSql.target);
      const sc = parseExactCount(s.rows, `源端 auth.${table} 行数`);
      const tc = parseExactCount(t.rows, `目标端 auth.${table} 行数`);
      out.push({
        module: 'auth',
        check: `auth.${table} 行数`,
        passed: sc === tc,
        detail: `源端 ${sc}，目标端 ${tc}（已排除平台管理员${excludeAnonymous ? '与匿名用户' : ''}）`,
      });
    }

    if (shouldRewriteAud(cfg) && (await tableExists(targetRaw, 'auth', 'users'))) {
      if (!(await columnExists(targetRaw, 'users', 'aud'))) {
        out.push({
          module: 'auth',
          check: 'auth.users aud',
          passed: false,
          detail: '目标 auth.users 缺少 aud 列，无法确认 rewriteAud 结果',
        });
      } else {
        const mismatch = await targetRaw.query<{ n: string }>(
          authAudMismatchSql(cfg.target.envId, {
            excludeAnonymous,
            hasAnonymousColumn: targetHasAnonymous,
          }),
        );
        const n = parseExactCount(mismatch.rows, 'auth.users aud mismatch');
        out.push({
          module: 'auth',
          check: 'auth.users aud',
          passed: n === 0,
          detail: n === 0 ? `迁移用户 aud 均为 ${cfg.target.envId}` : `${n} 个用户 aud 不等于目标 envId`,
        });
      }
    }
  } finally {
    await source.end();
  }
  return out;
}
