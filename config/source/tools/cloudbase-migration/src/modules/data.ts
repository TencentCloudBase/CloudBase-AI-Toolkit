import { pipeline } from 'node:stream/promises';
import { from as copyFrom, to as copyTo } from 'pg-copy-streams';
import type { ResolvedConfig } from '../types.ts';
import type { StateStore } from '../state.ts';
import { connectSourcePg, quoteIdent, qualified } from '../pg.ts';
import type { PgClient } from '../pg.ts';
import { isTableSelected } from '../schema/rules.ts';
import type { SchemaPlan, TableInfo } from '../schema/introspect.ts';
import { isTransientError, withRetry } from '../retry.ts';
import type { Target } from '../target/target.ts';

export interface DataRunOptions {
  failFast?: boolean;
  force?: boolean;
  concurrency?: number;
}

export interface DataRunResult {
  status: 'success' | 'failed' | 'skipped';
  detail?: string;
  failures: Array<{ key: string; error: string }>;
  gaps: Array<{ category: string; name: string; reason: string; detail?: string }>;
}

interface Chunk {
  key: string;
  where: string;
}

function dataColumns(table: TableInfo): string[] {
  const generated = new Set(table.generatedColumns.map((c) => c.toLowerCase()));
  return table.columns.filter((c) => !generated.has(c.toLowerCase()));
}

function literal(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function dataTables(plan: SchemaPlan, cfg: ResolvedConfig): TableInfo[] {
  return plan.tables.filter(
    (t) =>
      !t.isPartition &&
      isTableSelected(t.schema, t.name, cfg.modules.data.includeTables, cfg.modules.data.excludeTables),
  );
}

/** Topologically sort tables so referenced parents are copied before children. */
export async function sortTablesByForeignKeys(source: PgClient, tables: TableInfo[]): Promise<TableInfo[]> {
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

async function computeChunks(
  source: PgClient,
  table: TableInfo,
  chunkRows: number,
): Promise<Chunk[]> {
  if (table.pkColumns.length !== 1) {
    return [{ key: 'all', where: '' }];
  }
  const pk = quoteIdent(table.pkColumns[0]);
  const qtable = qualified(table.schema, table.name);
  const boundariesRes = await source.query<{ pk: string }>(
    `SELECT pk::text AS pk FROM (
       SELECT ${pk} AS pk, row_number() OVER (ORDER BY ${pk}) AS rn FROM ${qtable}
     ) s WHERE rn > 1 AND (rn - 1) % $1::bigint = 0 ORDER BY rn`,
    [chunkRows],
  );
  const boundaries = boundariesRes.rows.map((r) => r.pk);
  if (boundaries.length === 0) {
    return [{ key: 'chunk-0000', where: '' }];
  }
  const chunks: Chunk[] = [];
  let lower: string | null = null;
  boundaries.forEach((upper, i) => {
    const conds: string[] = [];
    if (lower !== null) conds.push(`${pk} > ${literal(lower)}`);
    conds.push(`${pk} <= ${literal(upper)}`);
    chunks.push({ key: `chunk-${String(i).padStart(4, '0')}`, where: `WHERE ${conds.join(' AND ')}` });
    lower = upper;
  });
  chunks.push({
    key: `chunk-${String(boundaries.length).padStart(4, '0')}`,
    where: `WHERE ${pk} > ${literal(boundaries[boundaries.length - 1])}`,
  });
  return chunks;
}

async function copyChunk(
  source: PgClient,
  target: PgClient,
  table: TableInfo,
  cols: string[],
  where: string,
): Promise<void> {
  const colList = cols.map((c) => quoteIdent(c)).join(', ');
  const qtable = qualified(table.schema, table.name);
  const src = source.query(copyTo(`COPY (SELECT ${colList} FROM ${qtable} ${where}) TO STDOUT`));
  const dst = target.query(copyFrom(`COPY ${qtable} (${colList}) FROM STDIN`));
  await pipeline(src, dst);
}

async function openWorkerSource(url: string, snapshotId: string | null): Promise<PgClient> {
  const client = await connectSourcePg(url);
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  if (snapshotId) {
    await client.query(`SET TRANSACTION SNAPSHOT ${literal(snapshotId)}`);
  }
  return client;
}

export async function runDataModule(
  cfg: ResolvedConfig,
  plan: SchemaPlan,
  state: StateStore,
  target: Target,
  options: DataRunOptions = {},
): Promise<DataRunResult> {
  const failures: Array<{ key: string; error: string }> = [];
  if (cfg.modules.data.transport === 'dts') {
    return {
      status: 'skipped',
      detail: 'DTS 为可选文档流程：需按 DTS 文档在腾讯云 DTS 控制台/API 创建全量与增量任务，工具不自动编排；完成后运行 verify，或明确不用 DTS 时改用 transport: copy 回退',
      failures: [],
      gaps: [
        {
          category: 'data-transport',
          name: 'dts',
          reason: 'DTS 为可选文档流程，需人工或平台侧创建任务；明确不用 DTS 时可用内置 copy 通道回退',
        },
      ],
    };
  }
  if (target.mode !== 'direct') {
    throw new Error('内置 copy 数据通道需要目标端 PG 协议直连（target.mode=direct）');
  }
  const targetClient = (target as unknown as { raw: PgClient }).raw;
  const selected = dataTables(plan, cfg).filter((t) => dataColumns(t).length > 0);
  const orderSource = await connectSourcePg(cfg.source.databaseUrl!);
  let tables: TableInfo[];
  try {
    tables = cfg.modules.data.fastLoad ? selected : await sortTablesByForeignKeys(orderSource, selected);
  } finally {
    await orderSource.end();
  }
  const concurrency = cfg.modules.data.fastLoad
    ? Math.max(1, options.concurrency ?? cfg.modules.data.concurrency)
    : 1;

  let snapshotId: string | null = null;
  let coordinator: PgClient | null = null;
  if (cfg.modules.data.snapshot) {
    coordinator = await connectSourcePg(cfg.source.databaseUrl!);
    await coordinator.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const res = await coordinator.query<{ id: string }>('SELECT pg_export_snapshot() AS id');
    snapshotId = res.rows[0].id;
  }

  const queue = [...tables];
  const failedTables = new Set<string>();
  let stop = false;

  const workerCount = Math.min(concurrency, Math.max(1, queue.length));
  const workers = Array.from({ length: workerCount }, async () => {
    const source = await openWorkerSource(cfg.source.databaseUrl!, snapshotId);
    while (!stop) {
      const table = queue.shift();
      if (!table) break;
      const tableKey = `data:${table.schema}.${table.name}`;
      if (!options.force && state.isDone(tableKey)) continue;
      state.beginObject(tableKey, 'table', table.schema, table.name);
      try {
        await source.query('SAVEPOINT cb_mig_table');
        const cols = dataColumns(table);
        const chunks = await withRetry(() => computeChunks(source, table, cfg.modules.data.chunkRows), {
          retries: 2,
        });
        for (const chunk of chunks) {
          if (!options.force && state.isChunkDone(tableKey, chunk.key)) continue;
          try {
            await withRetry(
              () => copyChunk(source, targetClient, table, cols, chunk.where),
              { retries: 2, onRetry: (err) => { if (!isTransientError(err)) throw err; } },
            );
            state.markChunk(tableKey, chunk.key, 'done');
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            state.markChunk(tableKey, chunk.key, 'failed', message);
            throw err;
          }
        }
        await source.query('RELEASE SAVEPOINT cb_mig_table');
        state.markObject(tableKey, 'table', table.schema, table.name, 'done');
      } catch (err) {
        await source.query('ROLLBACK TO SAVEPOINT cb_mig_table').catch(() => undefined);
        const message = err instanceof Error ? err.message : String(err);
        state.markObject(tableKey, 'table', table.schema, table.name, 'failed', message);
        failures.push({ key: tableKey, error: message });
        failedTables.add(tableKey);
        if (options.failFast) {
          stop = true;
        }
      }
    }
    await source.query('COMMIT').catch(() => undefined);
    await source.end();
  });

  try {
    await Promise.all(workers);
  } finally {
    if (coordinator) {
      await coordinator.query('ROLLBACK').catch(() => undefined);
      await coordinator.end();
    }
  }

  await syncSequences(targetClient, plan, cfg);

  const selectedFailed = failures.length > 0;
  return {
    status: selectedFailed ? 'failed' : 'success',
    detail: selectedFailed ? `${failedTables.size} 张表迁移失败` : `已迁移 ${tables.length} 张表`,
    failures,
    gaps: [],
  };
}

export async function syncSequences(target: PgClient, plan: SchemaPlan, cfg: ResolvedConfig): Promise<void> {
  const selected = dataTables(plan, cfg);
  for (const table of selected) {
    const qtable = qualified(table.schema, table.name);
    // serial 类型序列（已由 introspect 解析出 owners）
    for (const seq of plan.sequences) {
      if (!seq.owner) continue;
      if (seq.owner.schema !== table.schema || seq.owner.table !== table.name) continue;
      await syncOneSequence(target, qualified(seq.schema, seq.name), qtable, quoteIdent(seq.owner.column));
    }
    // identity 列自带序列
    const identityCols = await target.query<{ attname: string }>(
      `SELECT a.attname FROM pg_attribute a
       WHERE a.attrelid = (SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                           WHERE n.nspname = $1 AND c.relname = $2)
         AND a.attidentity <> '' AND NOT a.attisdropped ORDER BY a.attnum`,
      [table.schema, table.name],
    );
    for (const col of identityCols.rows) {
      const seqRes = await target.query<{ seq: string | null }>(
        'SELECT pg_get_serial_sequence($1, $2) AS seq',
        [qualified(table.schema, table.name), col.attname],
      );
      const seq = seqRes.rows[0]?.seq;
      if (seq) await syncOneSequence(target, seq, qtable, quoteIdent(col.attname));
    }
  }
}

async function syncOneSequence(target: PgClient, seq: string, qtable: string, col: string): Promise<void> {
  const res = await target.query<{ max: string | null }>(`SELECT max(${col})::text AS max FROM ${qtable}`);
  const max = res.rows[0]?.max;
  if (max === null || max === undefined) {
    const seqStart = await target.query<{ start: string }>(
      `SELECT start_value::text AS start FROM pg_sequences WHERE quote_ident(schemaname) || '.' || quote_ident(sequencename) = $1`,
      [seq],
    );
    await target.query('SELECT setval($1::regclass, $2::bigint, false)', [seq, seqStart.rows[0]?.start ?? '1']);
  } else {
    await target.query('SELECT setval($1::regclass, $2::bigint, true)', [seq, max]);
  }
}

export interface TableHash {
  count: string;
  hash: string;
}

export async function computeTableHash(client: PgClient, schema: string, table: string): Promise<TableHash> {
  await client.query("SET TIME ZONE 'UTC'");
  await client.query("SET datestyle = 'ISO, MDY'");
  await client.query("SET intervalstyle = 'postgres'");
  const res = await client.query<TableHash>(
    `SELECT count(*)::text AS count,
            COALESCE(sum(('x' || substr(md5(t::text), 1, 15))::bit(60)::bigint)::text, '0') AS hash
     FROM ${qualified(schema, table)} t`,
  );
  return res.rows[0];
}
