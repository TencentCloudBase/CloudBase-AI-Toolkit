import type { ResolvedConfig } from '../types.ts';
import type { StateStore } from '../state.ts';
import { connectSourcePg, qualified, quoteIdent } from '../pg.ts';
import type { SchemaPlan, TableInfo } from '../schema/introspect.ts';
import { dataTables } from './data.ts';
import type { SqlApiClient } from '../target/sqlApi.ts';

export interface SqlApiRunResult {
  status: 'success' | 'failed' | 'skipped';
  detail: string;
  failures: Array<{ key: string; error: string }>;
}

const MAX_STATEMENT_LENGTH = 400_000;

function buildInsert(table: TableInfo, cols: string[], rows: string[][]): string[] {
  const colList = cols.map((c) => quoteIdent(c)).join(', ');
  const qtable = qualified(table.schema, table.name);
  const statements: string[] = [];
  let current: string[] = [];
  let length = 0;
  const prefix = `INSERT INTO ${qtable} (${colList}) OVERRIDING SYSTEM VALUE VALUES `;
  const flush = () => {
    if (current.length === 0) return;
    statements.push(prefix + current.join(', ') + ';');
    current = [];
    length = 0;
  };
  for (const row of rows) {
    const tuple = `(${row.join(', ')})`;
    if (current.length > 0 && length + tuple.length > MAX_STATEMENT_LENGTH) flush();
    current.push(tuple);
    length += tuple.length + 2;
  }
  flush();
  return statements;
}


/** 按外键依赖做拓扑排序：被引用表先插入，满足目标端已存在的外键约束 */
async function sortTablesByForeignKeys(source: import('../pg.ts').PgClient, tables: TableInfo[]): Promise<TableInfo[]> {
  const key = (schema: string, name: string) => `${schema}.${name}`;
  const byKey = new Map(tables.map((t) => [key(t.schema, t.name), t]));
  const schemas = [...new Set(tables.map((t) => t.schema))];
  const fkRes = await source.query<{
    child_schema: string;
    child_table: string;
    parent_schema: string;
    parent_table: string;
  }>(
    `SELECT cn.nspname AS child_schema, c.relname AS child_table,
            pn.nspname AS parent_schema, p.relname AS parent_table
     FROM pg_constraint con
     JOIN pg_class c ON c.oid = con.conrelid
     JOIN pg_namespace cn ON cn.oid = c.relnamespace
     JOIN pg_class p ON p.oid = con.confrelid
     JOIN pg_namespace pn ON pn.oid = p.relnamespace
     WHERE con.contype = 'f' AND cn.nspname = ANY($1::text[])`,
    [schemas],
  );
  const deps = new Map<string, Set<string>>();
  const rev = new Map<string, Set<string>>();
  for (const t of tables) {
    const k = key(t.schema, t.name);
    deps.set(k, new Set());
    rev.set(k, new Set());
  }
  for (const row of fkRes.rows) {
    const child = key(row.child_schema, row.child_table);
    const parent = key(row.parent_schema, row.parent_table);
    if (child === parent) continue;
    if (!byKey.has(child) || !byKey.has(parent)) continue;
    deps.get(child)!.add(parent);
    rev.get(parent)!.add(child);
  }
  const queue = [...deps.entries()].filter(([, d]) => d.size === 0).map(([k]) => k);
  const ordered: TableInfo[] = [];
  const seen = new Set<string>();
  while (queue.length > 0) {
    const k = queue.shift()!;
    if (seen.has(k)) continue;
    seen.add(k);
    ordered.push(byKey.get(k)!);
    for (const next of rev.get(k) ?? []) {
      deps.get(next)!.delete(k);
      if (deps.get(next)!.size === 0) queue.push(next);
    }
  }
  for (const t of tables) {
    const k = key(t.schema, t.name);
    if (!seen.has(k)) ordered.push(t);
  }
  return ordered;
}

export async function runDataViaSqlApi(
  cfg: ResolvedConfig,
  plan: SchemaPlan,
  state: StateStore,
  api: SqlApiClient,
  options: { force?: boolean; failFast?: boolean } = {},
): Promise<SqlApiRunResult> {
  if (cfg.modules.data.transport === 'dts') {
    return {
      status: 'skipped',
      detail:
        'DTS 为可选文档流程：需按 DTS 文档在腾讯云 DTS 控制台/API 创建全量与增量任务，工具不自动编排；完成后运行 verify，或明确不用 DTS 时改用 transport: copy 回退',
      failures: [],
    };
  }
  const failures: Array<{ key: string; error: string }> = [];
  const selectedTables = dataTables(plan, cfg);
  const source = await connectSourcePg(cfg.source.databaseUrl!);
  const tables = await sortTablesByForeignKeys(source, selectedTables);
  try {
    for (const table of tables) {
      const key = `data:${table.schema}.${table.name}`;
      if (!options.force && state.isDone(key)) continue;
      state.beginObject(key, 'table', table.schema, table.name);
      try {
        const generated = new Set(table.generatedColumns.map((c) => c.toLowerCase()));
        const cols = table.columns.filter((c) => !generated.has(c.toLowerCase()));
        const selectList = cols
          .map((c) => `quote_nullable(${quoteIdent(c)}::text) AS ${quoteIdent(c)}`)
          .join(', ');
        const res = await source.query<Record<string, string | null>>(
          `SELECT ${selectList} FROM ${qualified(table.schema, table.name)}`,
        );
        const rows = res.rows.map((r) => cols.map((c) => r[c] ?? 'NULL'));
        const statements = buildInsert(table, cols, rows);
        for (let i = 0; i < statements.length; i += 1) {
          const chunkKey = `sql-batch-${String(i).padStart(4, '0')}`;
          if (!options.force && state.isChunkDone(key, chunkKey)) continue;
          try {
            await api.exec(statements[i]);
            state.markChunk(key, chunkKey, 'done');
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            state.markChunk(key, chunkKey, 'failed', msg);
            throw err;
          }
        }
        state.markObject(key, 'table', table.schema, table.name, 'done');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        state.markObject(key, 'table', table.schema, table.name, 'failed', msg);
        failures.push({ key, error: msg });
        if (options.failFast) break;
      }
    }
  } finally {
    await source.end();
  }

  // 同步序列：普通序列与 identity 列
  for (const table of tables) {
    const qtable = qualified(table.schema, table.name);
    for (const seq of plan.sequences) {
      if (!seq.owner || seq.owner.schema !== table.schema || seq.owner.table !== table.name) continue;
      const seqName = qualified(seq.schema, seq.name);
      const maxRes = await api.query<{ max: string | null }>(`SELECT max(${quoteIdent(seq.owner.column)})::text AS max FROM ${qtable}`);
      const max = maxRes[0]?.max;
      if (max === null || max === undefined) {
        await api.exec(`SELECT setval('${seqName.replace(/'/g, "''")}'::regclass, 1, false)`);
      } else {
        await api.exec(`SELECT setval('${seqName.replace(/'/g, "''")}'::regclass, ${Number(max)}, true)`);
      }
    }
    const lit = (v: string) => `'${v.replace(/'/g, "''")}'`;
    const identityCols = await api.query<{ attname: string }>(
      `SELECT a.attname FROM pg_attribute a
       WHERE a.attrelid = (SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                           WHERE n.nspname = ${lit(table.schema)} AND c.relname = ${lit(table.name)})
         AND a.attidentity <> '' AND NOT a.attisdropped ORDER BY a.attnum`,
    ).catch(() => []);
    for (const col of identityCols) {
      const seqRes = await api.query<{ seq: string | null }>(
        `SELECT pg_get_serial_sequence('${qtable.replace(/'/g, "''")}', '${col.attname.replace(/'/g, "''")}') AS seq`,
      );
      const seq = seqRes[0]?.seq;
      if (!seq) continue;
      const maxRes = await api.query<{ max: string | null }>(`SELECT max(${quoteIdent(col.attname)})::text AS max FROM ${qtable}`);
      const max = maxRes[0]?.max;
      if (max !== null && max !== undefined) {
        await api.exec(`SELECT setval('${seq.replace(/'/g, "''")}'::regclass, ${Number(max)}, true)`);
      }
    }
  }

  return {
    status: failures.length ? 'failed' : 'success',
    detail: failures.length ? `${failures.length} 张表迁移失败（sql-api）` : `已通过 SQL API 迁移 ${tables.length} 张表`,
    failures,
  };
}
