import { CloudApi } from '../target/cloudApi.ts';
import type { GapReportItem, ResolvedConfig } from '../types.ts';
import type { SchemaPlan } from '../schema/introspect.ts';
import type { PgClient } from '../pg.ts';
import { SqlApiClient } from '../target/sqlApi.ts';

export function sqlBool(value: unknown): boolean {
  return value === true || value === 'true' || value === 't' || value === 'TRUE' || value === 1 || value === '1';
}

export interface SqlRunner {
  exec(sql: string): Promise<void>;
  query<Row = Record<string, unknown>>(sql: string): Promise<Row[]>;
}

export function runnerFromPg(client: PgClient): SqlRunner {
  return {
    exec: async (sql) => {
      await client.query(sql);
    },
    query: async <Row>(sql: string) => {
      const res = await client.query(sql);
      return res.rows as Row[];
    },
  };
}

export function runnerFromSqlApi(api: SqlApiClient): SqlRunner {
  return {
    exec: (sql) => api.exec(sql),
    query: <Row>(sql: string) => api.query<Row>(sql),
  };
}

export function makeRunner(cfg: ResolvedConfig, targetRaw?: PgClient | null): SqlRunner {
  if (targetRaw) return runnerFromPg(targetRaw);
  return runnerFromSqlApi(new SqlApiClient(cfg));
}

export interface ModuleRunOutcome {
  status: 'success' | 'skipped' | 'failed';
  detail: string;
  failures?: Array<{ key: string; error: string }>;
  gaps?: GapReportItem[];
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

async function hasRealtimeSchema(runner: SqlRunner): Promise<boolean> {
  const rows = await runner.query<{ has: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'realtime') AS has",
  );
  return sqlBool(rows[0]?.has);
}

async function enableRealtime(cfg: ResolvedConfig): Promise<void> {
  if (!cfg.target.secretId || !cfg.target.secretKey) {
    throw new Error('目标环境尚未开通 PG Realtime，且缺少腾讯云 AK/SK 调用 enablePGRealtime');
  }
  // 开通 = ModifyPGRealtimeSettings(Suspend=false)，幂等
  await CloudApi.fromConfig(cfg).tcb('ModifyPGRealtimeSettings', { Suspend: false });
}

export async function runRealtimeModule(
  cfg: ResolvedConfig,
  plan: SchemaPlan,
  targetRaw?: PgClient | null,
): Promise<ModuleRunOutcome> {
  const source = plan.realtime;
  if (!source || source.tables.length === 0) {
    return { status: 'success', detail: '源端没有 Realtime publication，无需迁移' };
  }
  const gaps: GapReportItem[] = [];
  const failures: Array<{ key: string; error: string }> = [];
  const runner = makeRunner(cfg, targetRaw);
  const publication = cfg.modules.realtime.publication ?? source.publication ?? 'supabase_realtime';

  try {
    if (!(await hasRealtimeSchema(runner))) {
      await enableRealtime(cfg);
      const enabled = await hasRealtimeSchema(runner);
      if (!enabled) throw new Error('enablePGRealtime 执行后目标库仍未出现 realtime schema');
    }

    await runner.exec(
      `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = ${quoteLiteral(publication)}) ` +
        `THEN EXECUTE ${quoteLiteral(`CREATE PUBLICATION ${quoteIdent(publication)}`)}; END IF; END $$;`,
    );

    let migratedTables = 0;
    for (const table of source.tables) {
      const qualified = `${quoteIdent(table.schema)}.${quoteIdent(table.name)}`;
      await runner.exec(
        `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_publication_tables ` +
          `WHERE pubname = ${quoteLiteral(publication)} AND schemaname = ${quoteLiteral(table.schema)} AND tablename = ${quoteLiteral(table.name)}) ` +
          `THEN EXECUTE ${quoteLiteral(`ALTER PUBLICATION ${quoteIdent(publication)} ADD TABLE ${qualified}`)}; END IF; END $$;`,
      );
      migratedTables += 1;
    }

    // CloudBase Postgres Changes 默认监听 cloudbase_realtime 发布（见官方文档），
    // 与 Supabase 的 supabase_realtime 并存，保证兼容端点订阅能真正收到变更。
    const cbPublication = 'cloudbase_realtime';
    await runner.exec(
      `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = ${quoteLiteral(cbPublication)}) ` +
        `THEN EXECUTE ${quoteLiteral(`CREATE PUBLICATION ${quoteIdent(cbPublication)}`)}; END IF; END $$;`,
    );
    for (const table of source.tables) {
      const qualified = `${quoteIdent(table.schema)}.${quoteIdent(table.name)}`;
      await runner.exec(
        `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_publication_tables ` +
          `WHERE pubname = ${quoteLiteral(cbPublication)} AND schemaname = ${quoteLiteral(table.schema)} AND tablename = ${quoteLiteral(table.name)}) ` +
          `THEN EXECUTE ${quoteLiteral(`ALTER PUBLICATION ${quoteIdent(cbPublication)} ADD TABLE ${qualified}`)}; END IF; END $$;`,
      );
    }

    // CloudBase Realtime connector 角色负责读取 WAL / poller，需要表的 SELECT 权限
    const roles = await runner.query<{ rolname: string }>(
      "SELECT rolname FROM pg_roles WHERE rolname LIKE 'cloudbase_realtime_admin%'",
    );
    for (const role of roles) {
      for (const table of source.tables) {
        const qualified = `${quoteIdent(table.schema)}.${quoteIdent(table.name)}`;
        await runner.exec(`GRANT SELECT ON ${qualified} TO ${quoteIdent(role.rolname)};`);
      }
    }

    const targetTables = await runner.query<{ schemaname: string; tablename: string }>(
      `SELECT schemaname, tablename FROM pg_publication_tables WHERE pubname = ${quoteLiteral(publication)}`,
    );
    const targetSet = new Set(targetTables.map((r) => `${r.schemaname}.${r.tablename}`));
    const missing = source.tables.filter((t) => !targetSet.has(`${t.schema}.${t.name}`));
    for (const t of missing) {
      failures.push({ key: `realtime:${t.schema}.${t.name}`, error: '目标 publication 中缺少该表' });
    }

    return {
      status: failures.length ? 'failed' : 'success',
      detail:
        failures.length === 0
          ? `Realtime publication ${publication} 已迁移，包含 ${migratedTables} 张表` +
            (roles.length ? `，已授权给 ${roles.map((r) => r.rolname).join(', ')}` : '')
          : `Realtime publication 迁移后仍缺少 ${missing.length} 张表`,
      failures,
      gaps,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    gaps.push({
      category: 'realtime',
      name: publication,
      reason: `Realtime publication 迁移失败：${message.slice(0, 200)}`,
    });
    return {
      status: 'skipped',
      detail: `Realtime 迁移未完成：${message}`,
      failures: source.tables.map((t) => ({
        key: `realtime:${t.schema}.${t.name}`,
        error: message,
      })),
      gaps,
    };
  }
}
