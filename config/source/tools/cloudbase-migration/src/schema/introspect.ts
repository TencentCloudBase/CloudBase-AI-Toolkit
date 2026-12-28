import type { PgClient } from '../pg.ts';
import { quoteIdent, quoteLiteral, qualified } from '../pg.ts';
import type { IntrospectProfile } from '../providers/types.ts';
import type { GapReportItem, Inventory, MigrationObject, ObjectKind, TargetProbeContext } from '../types.ts';
import {
  DEFAULT_INTROSPECT_PROFILE,
  evaluateReservedSchemaGaps,
  isSystemSchema,
  isAuthUidRewriteUnresolved,
  isCanonicalPublicRole,
  isTableSelected,
  PLATFORM_GRANT_ROLES,
  resolveGrantRole,
  resolvePolicyRoles,
  rewriteAuthUidCasts,
  shouldRewriteAuthUid,
  shouldSkipAuthUsersUuidFk,
  SUPPORTED_EXTENSIONS,
} from './rules.ts';
import { containsAuthUidCall } from './authUidSql.ts';

export interface IntrospectOptions {
  includeSchemas?: string[];
  excludeSchemas?: string[];
  includeTables?: string[];
  excludeTables?: string[];
  /** Data-module table filters; policies on data-selected tables are inspected even when schema DDL excludes them. */
  dataIncludeTables?: string[];
  dataExcludeTables?: string[];
  profile?: IntrospectProfile;
  targetProbe?: TargetProbeContext;
}

export interface TableInfo {
  schema: string;
  name: string;
  relkind: 'r' | 'p';
  isPartition: boolean;
  columns: string[];
  generatedColumns: string[];
  columnTypes: Map<string, string>;
  pkColumns: string[];
  rowCountEstimate: number | null;
  referencedTables: Array<{ schema: string; table: string }>;
}

export interface SequenceInfo {
  schema: string;
  name: string;
  dataType: string;
  owner?: { schema: string; table: string; column: string };
}

export interface RealtimeSource {
  publication: string;
  tables: Array<{ schema: string; name: string }>;
}

export interface CronJobInfo {
  jobname: string;
  schedule: string;
  command: string;
  active: boolean;
}

export interface SchemaPlan {
  schemas: string[];
  objects: MigrationObject[];
  gaps: GapReportItem[];
  tables: TableInfo[];
  sequences: SequenceInfo[];
  inventory: Inventory;
  /** 被改写 auth.uid()::uuid 的策略/表达式记录 */
  rewrites: Array<{ key: string; snippet: string }>;
  /** 源端 Realtime publication 及表清单 */
  realtime?: RealtimeSource;
  /** 源端 pg_cron 任务清单 */
  cronJobs?: CronJobInfo[];
}

const PRIORITY: Record<string, number> = {
  schema: 10,
  extension: 20,
  type: 30,
  sequence: 40,
  table: 50,
  function: 60,
  view: 70,
  matview: 80,
  constraint: 110,
  index: 100,
  rls: 105,
  policy: 107,
  trigger: 120,
  grant: 130,
  'sequence-owner': 135,
};

function sortObjects(objects: MigrationObject[]): MigrationObject[] {
  const rank = (o: MigrationObject): number => {
    if (o.key.startsWith('sequence-owner:')) return PRIORITY['sequence-owner'];
    if (o.kind === 'constraint' && o.phase === 'pre') return 85;
    return PRIORITY[o.kind] ?? 90;
  };
  const phaseRank = (p: MigrationObject['phase']): number => (p === 'pre' ? 0 : 1);
  return [...objects].sort((a, b) => {
    const p = phaseRank(a.phase) - phaseRank(b.phase);
    if (p !== 0) return p;
    const r = rank(a) - rank(b);
    if (r !== 0) return r;
    return a.key.localeCompare(b.key);
  });
}

export function selectSchemas(all: string[], options: IntrospectOptions): string[] {
  const profile = options.profile ?? DEFAULT_INTROSPECT_PROFILE;
  let selected = all.filter(
    (s) => !isSystemSchema(s) && !profile.ignoredSchemas.has(s) && !profile.isIgnoredSchema?.(s),
  );
  if (options.includeSchemas?.length) {
    const allow = new Set(options.includeSchemas);
    selected = selected.filter((s) => allow.has(s));
  }
  if (options.excludeSchemas?.length) {
    const deny = new Set(options.excludeSchemas);
    selected = selected.filter((s) => !deny.has(s));
  }
  return selected.sort();
}

function normalizePgTextArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item));
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      return trimmed
        .slice(1, -1)
        .split(',')
        .map((item) => item.replace(/^"(.*)"$/, '$1').trim())
        .filter(Boolean);
    }
  }
  return [];
}

export async function introspectSchema(client: PgClient, options: IntrospectOptions = {}): Promise<SchemaPlan> {
  const profile = options.profile ?? DEFAULT_INTROSPECT_PROFILE;
  const targetProbe = options.targetProbe;
  const rewriteUid = shouldRewriteAuthUid(profile, targetProbe);
  const authUidUnresolved = isAuthUidRewriteUnresolved(profile, targetProbe);
  const skipAuthFk = shouldSkipAuthUsersUuidFk(profile, targetProbe);
  let sawAuthUidExpression = false;
  const noteAuthUid = (expression: string | null | undefined): void => {
    if (containsAuthUidCall(expression)) sawAuthUidExpression = true;
  };

  // Force schema-qualified deparse so auth.uid() is not emitted as uid().
  await client.query(`SET search_path TO pg_catalog`);
  const objects: MigrationObject[] = [];
  const gaps: GapReportItem[] = [];
  const rewrites: Array<{ key: string; snippet: string }> = [];

  const schemaRows = await client.query<{ nspname: string }>(
    'SELECT nspname FROM pg_namespace ORDER BY nspname',
  );
  const schemas = selectSchemas(schemaRows.rows.map((r) => r.nspname), options);
  const schemaParam = schemas;
  if (targetProbe) {
    gaps.push(...evaluateReservedSchemaGaps(schemas, profile, targetProbe));
  }

  // ---------- schema 对象 ----------
  for (const s of schemas) {
    if (s === 'public') continue;
    objects.push({
      key: `schema:${s}`,
      kind: 'schema',
      schema: s,
      name: s,
      sql: `CREATE SCHEMA IF NOT EXISTS ${quoteIdent(s)};`,
      phase: 'pre',
    });
  }

  // ---------- 扩展 ----------
  const extRows = await client.query<{ extname: string; extversion: string; nspname: string }>(
    `SELECT e.extname, e.extversion, n.nspname
     FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
     WHERE e.extname <> 'plpgsql' ORDER BY e.extname`,
  );
  const extensions: Inventory['extensions'] = [];
  for (const ext of extRows.rows) {
    extensions.push({ name: ext.extname, version: ext.extversion, schema: ext.nspname });
    if (profile.ignoredVendorExtensions?.has(ext.extname)) {
      continue;
    }
    if (!SUPPORTED_EXTENSIONS.has(ext.extname)) {
      gaps.push({
        category: 'extension',
        name: ext.extname,
        reason: 'CloudBase PG 不支持该扩展',
        detail: `源端版本 ${ext.extversion}，schema ${ext.nspname}`,
      });
      continue;
    }
    // pg_cron is provisioned by the cron module (may require parameter update and restart).
    if (ext.extname === 'pg_cron') {
      continue;
    }
    const inNamedSchema = schemas.includes(ext.nspname) || ext.nspname === 'extensions';
    const sql = inNamedSchema
      ? `CREATE EXTENSION IF NOT EXISTS ${quoteIdent(ext.extname)} WITH SCHEMA ${quoteIdent(ext.nspname)};`
      : `CREATE EXTENSION IF NOT EXISTS ${quoteIdent(ext.extname)};`;
    objects.push({
      key: `extension:${ext.extname}`,
      kind: 'extension',
      schema: ext.nspname,
      name: ext.extname,
      sql,
      phase: 'pre',
    });
  }

  // Realtime publication (Supabase-only) and pg_cron jobs (shared across PG providers).
  let realtime: RealtimeSource | undefined;
  if (profile.inspectSupabaseObjects) {
    const pub = await client.query<{ pubname: string }>(
      "SELECT pubname FROM pg_publication WHERE pubname = 'supabase_realtime'",
    );
    if (pub.rows.length > 0) {
      const pubTables = await client.query<{ schemaname: string; tablename: string }>(
        "SELECT schemaname, tablename FROM pg_publication_tables WHERE pubname = 'supabase_realtime' ORDER BY 1, 2",
      );
      realtime = {
        publication: 'supabase_realtime',
        tables: pubTables.rows.map((r) => ({ schema: r.schemaname, name: r.tablename })),
      };
    }
  }

  let cronJobs: CronJobInfo[] | undefined;
  const cronTable = await client.query<{ exists: boolean }>(
    "SELECT to_regclass('cron.job') IS NOT NULL AS exists",
  );
  if (cronTable.rows[0]?.exists) {
    const jobs = await client.query<{ jobname: string; schedule: string; command: string; active: boolean }>(
      'SELECT jobname, schedule, command, active FROM cron.job ORDER BY jobid',
    );
    if (jobs.rows.length > 0) {
      cronJobs = jobs.rows.map((r) => ({
        jobname: r.jobname,
        schedule: r.schedule,
        command: r.command,
        active: Boolean(r.active),
      }));
    }
  }
  if (profile.inspectSupabaseObjects) {
    gaps.push(...(await collectAuthIdentityGaps(client)));
    const hooksTable = await client.query<{ exists: boolean }>(
      "SELECT to_regclass('supabase_functions.hooks') IS NOT NULL AS exists",
    );
    if (hooksTable.rows[0]?.exists) {
      const count = await client.query<{ n: string }>('SELECT count(*)::text AS n FROM supabase_functions.hooks');
      if (Number(count.rows[0]?.n ?? 0) > 0) {
        gaps.push({
          category: 'webhook',
          name: 'supabase_functions.hooks',
          reason: 'Database Webhooks 不迁移',
          detail: `源端有 ${count.rows[0].n} 个 webhook`,
        });
      }
    }
    if (extensions.some((e) => e.name === 'graphql' || e.name === 'pg_graphql')) {
      gaps.push({ category: 'graphql', name: 'pg_graphql', reason: 'CloudBase PG 不支持 GraphQL API' });
    }
  }

  // ---------- 类型 ----------
  const enumRows = await client.query<{ oid: number; nspname: string; typname: string; labels: string[] | null }>(
    `SELECT t.oid, n.nspname, t.typname,
            (SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = t.oid) AS labels
     FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
     WHERE t.typtype = 'e' AND n.nspname = ANY($1::text[])
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
     ORDER BY n.nspname, t.typname`,
    [schemaParam],
  );
  for (const row of enumRows.rows) {
    const labels = (row.labels ?? []).map((l) => quoteLiteral(l)).join(', ');
    objects.push({
      key: `type:${row.nspname}.${row.typname}`,
      kind: 'type',
      schema: row.nspname,
      name: row.typname,
      sql: `CREATE TYPE ${qualified(row.nspname, row.typname)} AS ENUM (${labels});`,
      phase: 'pre',
    });
  }

  const domainRows = await client.query<{
    oid: number;
    nspname: string;
    typname: string;
    base_type: string;
    typnotnull: boolean;
    default_expr: string | null;
  }>(
    `SELECT t.oid, n.nspname, t.typname, format_type(t.typbasetype, t.typtypmod) AS base_type,
            t.typnotnull, pg_get_expr(t.typdefaultbin, 0) AS default_expr
     FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
     WHERE t.typtype = 'd' AND n.nspname = ANY($1::text[])
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
     ORDER BY n.nspname, t.typname`,
    [schemaParam],
  );
  for (const row of domainRows.rows) {
    const constraints = await client.query<{ conname: string; def: string }>(
      `SELECT conname, pg_get_constraintdef(oid, true) AS def FROM pg_constraint WHERE contypid = $1 ORDER BY conname`,
      [row.oid],
    );
    const parts = [`CREATE DOMAIN ${qualified(row.nspname, row.typname)} AS ${row.base_type}`];
    noteAuthUid(row.default_expr);
    let defaultExpr = row.default_expr;
    if (rewriteUid && defaultExpr) {
      const rewritten = rewriteAuthUidCasts(defaultExpr);
      if (rewritten.rewrites.length > 0) {
        defaultExpr = rewritten.sql;
        for (const snippet of rewritten.rewrites) {
          rewrites.push({ key: `type:${row.nspname}.${row.typname}`, snippet });
        }
      }
    }
    if (defaultExpr) parts.push(`DEFAULT ${defaultExpr}`);
    if (row.typnotnull) parts.push('NOT NULL');
    for (const c of constraints.rows) {
      noteAuthUid(c.def);
      let def = c.def;
      if (rewriteUid) {
        const rewritten = rewriteAuthUidCasts(def);
        if (rewritten.rewrites.length > 0) {
          def = rewritten.sql;
          for (const snippet of rewritten.rewrites) {
            rewrites.push({ key: `type:${row.nspname}.${row.typname}.${c.conname}`, snippet });
          }
        }
      }
      parts.push(`CONSTRAINT ${quoteIdent(c.conname)} ${def}`);
    }
    objects.push({
      key: `type:${row.nspname}.${row.typname}`,
      kind: 'type',
      schema: row.nspname,
      name: row.typname,
      sql: `${parts.join(' ')};`,
      phase: 'pre',
    });
  }

  const compositeRows = await client.query<{ oid: number; relid: number; nspname: string; typname: string }>(
    `SELECT t.oid, t.typrelid AS relid, n.nspname, t.typname
     FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
     JOIN pg_class c ON c.oid = t.typrelid AND c.relkind = 'c'
     WHERE t.typtype = 'c' AND n.nspname = ANY($1::text[])
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
     ORDER BY n.nspname, t.typname`,
    [schemaParam],
  );
  for (const row of compositeRows.rows) {
    const cols = await client.query<{ attname: string; type: string }>(
      `SELECT a.attname, format_type(a.atttypid, a.atttypmod) AS type
       FROM pg_attribute a WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
      [row.relid],
    );
    const body = cols.rows.map((c) => `${quoteIdent(c.attname)} ${c.type}`).join(', ');
    objects.push({
      key: `type:${row.nspname}.${row.typname}`,
      kind: 'type',
      schema: row.nspname,
      name: row.typname,
      sql: `CREATE TYPE ${qualified(row.nspname, row.typname)} AS (${body});`,
      phase: 'pre',
    });
  }

  // ---------- 序列（排除 identity 的内部序列） ----------
  const seqRows = await client.query<{
    oid: number;
    nspname: string;
    relname: string;
    data_type: string;
    start_value: string;
    min_value: string;
    max_value: string;
    increment_by: string;
    cycle: boolean;
    cache_size: string;
  }>(
    `SELECT c.oid, n.nspname, c.relname, s.data_type, s.start_value, s.min_value, s.max_value,
            s.increment_by, s.cycle, s.cache_size
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     JOIN pg_sequences s ON s.schemaname = n.nspname AND s.sequencename = c.relname
     WHERE c.relkind = 'S' AND n.nspname = ANY($1::text[])
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype IN ('e','i'))
     ORDER BY n.nspname, c.relname`,
    [schemaParam],
  );
  const sequences: SequenceInfo[] = [];
  for (const row of seqRows.rows) {
    const ownerRow = await client.query<{ schema: string; table: string; column: string }>(
      `SELECT tn.nspname AS schema, tc.relname AS table, a.attname AS column
       FROM pg_depend d
       JOIN pg_class tc ON tc.oid = d.refobjid
       JOIN pg_namespace tn ON tn.oid = tc.relnamespace
       JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
       WHERE d.classid = 'pg_class'::regclass AND d.objid = $1 AND d.refclassid = 'pg_class'::regclass
         AND d.deptype = 'a'
       LIMIT 1`,
      [row.oid],
    );
    const owner = ownerRow.rows[0]
      ? { schema: ownerRow.rows[0].schema, table: ownerRow.rows[0].table, column: ownerRow.rows[0].column }
      : undefined;
    const info: SequenceInfo = { schema: row.nspname, name: row.relname, dataType: row.data_type, owner };
    sequences.push(info);
    objects.push({
      key: `sequence:${row.nspname}.${row.relname}`,
      kind: 'sequence',
      schema: row.nspname,
      name: row.relname,
      sql:
        `CREATE SEQUENCE IF NOT EXISTS ${qualified(row.nspname, row.relname)} AS ${row.data_type} ` +
        `INCREMENT BY ${row.increment_by} MINVALUE ${row.min_value} MAXVALUE ${row.max_value} ` +
        `START WITH ${row.start_value} CACHE ${row.cache_size}${row.cycle ? ' CYCLE' : ''};`,
      phase: 'pre',
    });
    if (owner) {
      objects.push({
        key: `sequence-owner:${row.nspname}.${row.relname}`,
        kind: 'sequence',
        schema: row.nspname,
        name: `${row.relname} OWNED BY`,
        sql: `ALTER SEQUENCE ${qualified(row.nspname, row.relname)} OWNED BY ${qualified(owner.schema, owner.table)}.${quoteIdent(owner.column)};`,
        phase: 'post',
      });
    }
  }

  // ---------- 表与分区表 ----------
  const tableRows = await client.query<{
    oid: number;
    nspname: string;
    relname: string;
    relkind: 'r' | 'p';
    relispartition: boolean;
    reltuples: number;
    partkey: string | null;
    partbound: string | null;
    parent: string | null;
  }>(
    `SELECT c.oid, n.nspname, c.relname, c.relkind, c.relispartition, c.reltuples,
            CASE WHEN c.relkind = 'p' THEN pg_get_partkeydef(c.oid) END AS partkey,
            CASE WHEN c.relispartition THEN pg_get_expr(c.relpartbound, c.oid) END AS partbound,
            (SELECT pn.nspname || '.' || pc.relname
               FROM pg_inherits i JOIN pg_class pc ON pc.oid = i.inhparent JOIN pg_namespace pn ON pn.oid = pc.relnamespace
              WHERE i.inhrelid = c.oid LIMIT 1) AS parent
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r','p') AND n.nspname = ANY($1::text[])
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
       AND NOT c.relispartition
     ORDER BY c.relkind = 'p', n.nspname, c.relname`,
    [schemaParam],
  );
  // 分区子表（relispartition）单独查一次，父表优先
  const partChildRows = await client.query<{
    oid: number;
    nspname: string;
    relname: string;
    relkind: 'r' | 'p';
    relispartition: boolean;
    reltuples: number;
    partkey: string | null;
    partbound: string | null;
    parent: string | null;
  }>(
    `SELECT c.oid, n.nspname, c.relname, c.relkind, c.relispartition, c.reltuples,
            CASE WHEN c.relkind = 'p' THEN pg_get_partkeydef(c.oid) END AS partkey,
            pg_get_expr(c.relpartbound, c.oid) AS partbound,
            (SELECT pn.nspname || '.' || pc.relname
               FROM pg_inherits i JOIN pg_class pc ON pc.oid = i.inhparent JOIN pg_namespace pn ON pn.oid = pc.relnamespace
              WHERE i.inhrelid = c.oid LIMIT 1) AS parent
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r','p') AND c.relispartition AND n.nspname = ANY($1::text[])
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
     ORDER BY n.nspname, c.relname`,
    [schemaParam],
  );
  const allTableRows = [...tableRows.rows, ...partChildRows.rows];
  const tableOids = allTableRows.map((r) => r.oid);

  const columnRows = await client.query<{
    attrelid: number;
    attname: string;
    type: string;
    attnotnull: boolean;
    attidentity: string;
    attgenerated: string;
    default_expr: string | null;
  }>(
    `SELECT a.attrelid, a.attname, format_type(a.atttypid, a.atttypmod) AS type,
            a.attnotnull, a.attidentity, a.attgenerated,
            pg_get_expr(ad.adbin, ad.adrelid) AS default_expr
     FROM pg_attribute a LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
     WHERE a.attrelid = ANY($1::oid[]) AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY a.attrelid, a.attnum`,
    [tableOids],
  );
  const columnsByTable = new Map<number, typeof columnRows.rows>();
  for (const col of columnRows.rows) {
    const list = columnsByTable.get(col.attrelid) ?? [];
    list.push(col);
    columnsByTable.set(col.attrelid, list);
  }

  const pkRows = await client.query<{ conrelid: number; conname: string; def: string; columns: string[] }>(
    `SELECT con.conrelid, con.conname, pg_get_constraintdef(con.oid, true) AS def,
            (SELECT array_agg(a.attname ORDER BY k.ord)
               FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
               JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum) AS columns
     FROM pg_constraint con WHERE con.contype = 'p' AND con.conrelid = ANY($1::oid[])`,
    [tableOids],
  );
  const pkByTable = new Map<number, { conname: string; columns: string[] }>();
  for (const pk of pkRows.rows) pkByTable.set(pk.conrelid, pk);

  const tables: TableInfo[] = [];
  for (const row of allTableRows) {
    const cols = columnsByTable.get(row.oid) ?? [];
    const columnTypes = new Map(cols.map((c) => [c.attname.toLowerCase(), c.type]));
    const pk = pkByTable.get(row.oid);
    const info: TableInfo = {
      schema: row.nspname,
      name: row.relname,
      relkind: row.relkind,
      isPartition: row.relispartition,
      columns: cols.map((c) => c.attname),
      generatedColumns: cols.filter((c) => c.attgenerated === 's').map((c) => c.attname),
      columnTypes,
      pkColumns: pk?.columns ?? [],
      rowCountEstimate: row.reltuples >= 0 ? Math.round(row.reltuples) : null,
      referencedTables: [],
    };
    tables.push(info);
  }

  // 表 DDL
  for (const row of allTableRows) {
    const info = tables.find((t) => t.schema === row.nspname && t.name === row.relname)!;
    if (!isTableSelected(row.nspname, row.relname, options.includeTables, options.excludeTables)) continue;
    for (const col of columnsByTable.get(row.oid) ?? []) {
      noteAuthUid(col.default_expr);
    }
    if (row.relispartition) {
      objects.push({
        key: `table:${row.nspname}.${row.relname}`,
        kind: 'table',
        schema: row.nspname,
        name: row.relname,
        sql: `CREATE TABLE ${qualified(row.nspname, row.relname)} PARTITION OF ${row.parent} ${row.partbound};`,
        phase: 'pre',
        table: row.relname,
        tableSchema: row.nspname,
      });
    } else {
      const cols = columnsByTable.get(row.oid) ?? [];
      const colDefs = cols.map((c) => {
        let def = `${quoteIdent(c.attname)} ${c.type}`;
        let expr = c.default_expr;
        if (rewriteUid && expr) {
          const rewritten = rewriteAuthUidCasts(expr, info.columnTypes);
          if (rewritten.rewrites.length > 0) {
            expr = rewritten.sql;
            for (const snippet of rewritten.rewrites) {
              rewrites.push({ key: `table:${row.nspname}.${row.relname}.${c.attname}`, snippet });
            }
          }
        }
        if (c.attgenerated === 's' && expr) {
          def += ` GENERATED ALWAYS AS (${expr}) STORED`;
        } else if (c.attidentity === 'a') {
          def += ' GENERATED ALWAYS AS IDENTITY';
        } else if (c.attidentity === 'd') {
          def += ' GENERATED BY DEFAULT AS IDENTITY';
        } else if (expr) {
          def += ` DEFAULT ${expr}`;
        }
        if (c.attnotnull) def += ' NOT NULL';
        return def;
      });
      let sql = `CREATE TABLE ${qualified(row.nspname, row.relname)} (\n  ${colDefs.join(',\n  ')}\n)`;
      if (row.partkey) sql += ` PARTITION BY ${row.partkey}`;
      sql += ';';
      objects.push({
        key: `table:${row.nspname}.${row.relname}`,
        kind: 'table',
        schema: row.nspname,
        name: row.relname,
        sql,
        phase: 'pre',
        table: row.relname,
        tableSchema: row.nspname,
      });
    }
    void info;
  }

  // ---------- 主键约束（pre）与其他约束（post） ----------
  const constraintRows = await client.query<{
    oid: number;
    connamespace: number;
    nspname: string;
    relname: string;
    conname: string;
    contype: string;
    def: string;
    ref_schema: string | null;
    ref_table: string | null;
    ref_columns: string[] | null;
  }>(
    `SELECT con.oid, con.connamespace, n.nspname, c.relname, con.conname, con.contype,
            pg_get_constraintdef(con.oid, true) AS def,
            fn.nspname AS ref_schema, fc.relname AS ref_table,
            (SELECT array_agg(a.attname::text ORDER BY k.ord)
               FROM pg_attribute a
               JOIN unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord) ON a.attnum = k.attnum
              WHERE a.attrelid = con.confrelid AND con.contype = 'f') AS ref_columns
     FROM pg_constraint con
     JOIN pg_class c ON c.oid = con.conrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     LEFT JOIN pg_class fc ON fc.oid = con.confrelid
     LEFT JOIN pg_namespace fn ON fn.oid = fc.relnamespace
     WHERE con.conrelid = ANY($1::oid[]) AND con.contype IN ('p','u','f','c','x')
     ORDER BY n.nspname, c.relname, con.contype, con.conname`,
    [tableOids],
  );
  for (const row of constraintRows.rows) {
    if (!isTableSelected(row.nspname, row.relname, options.includeTables, options.excludeTables)) continue;
    if (row.contype === 'f' && row.ref_schema && row.ref_table) {
      const info = tables.find((t) => t.schema === row.nspname && t.name === row.relname);
      if (info && !info.referencedTables.some((ref) => ref.schema === row.ref_schema && ref.table === row.ref_table)) {
        info.referencedTables.push({ schema: row.ref_schema, table: row.ref_table });
      }
    }
    const refColumns = normalizePgTextArray(row.ref_columns);
    // Skip FKs that reference auth.users(id) unless the live probe verified auth.users.id as uuid.
    if (
      skipAuthFk &&
      row.contype === 'f' &&
      row.ref_schema === 'auth' &&
      row.ref_table === 'users' &&
      refColumns.includes('id')
    ) {
      gaps.push({
        category: 'foreign-key',
        name: `${row.nspname}.${row.relname}.${row.conname}`,
        reason:
          targetProbe?.status === 'verified' && targetProbe.authUsersIdType
            ? `外键引用 auth.users(id)：目标 auth.users.id 为 ${targetProbe.authUsersIdType}，不是已核实的 uuid，已跳过该外键`
            : '外键引用 auth.users(id)：目标 auth.users.id 类型尚未核实为 uuid，已跳过该外键，避免按 pg-auth 或 supabase-auth 猜测',
        detail: row.def,
      });
      continue;
    }
    let def = row.def;
    if (row.contype === 'c') noteAuthUid(def);
    if (rewriteUid && row.contype === 'c') {
      const info = tables.find((t) => t.schema === row.nspname && t.name === row.relname);
      if (info) {
        const r = rewriteAuthUidCasts(def, info.columnTypes);
        if (r.rewrites.length) {
          def = r.sql;
          for (const snippet of r.rewrites) {
            rewrites.push({ key: `constraint:${row.nspname}.${row.relname}.${row.conname}`, snippet });
          }
        }
      }
    }
    objects.push({
      key: `constraint:${row.nspname}.${row.relname}.${row.conname}`,
      kind: 'constraint',
      schema: row.nspname,
      name: `${row.relname}.${row.conname}`,
      sql: `ALTER TABLE ${qualified(row.nspname, row.relname)} ADD CONSTRAINT ${quoteIdent(row.conname)} ${def};`,
      phase: row.contype === 'p' ? 'pre' : 'post',
      table: row.relname,
      tableSchema: row.nspname,
    });
  }

  // ---------- 索引 ----------
  const indexRows = await client.query<{ nspname: string; relname: string; idxname: string; def: string }>(
    `SELECT n.nspname, c.relname, ic.relname AS idxname, pg_get_indexdef(i.indexrelid) AS def
     FROM pg_index i
     JOIN pg_class ic ON ic.oid = i.indexrelid
     JOIN pg_class c ON c.oid = i.indrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.oid = ANY($1::oid[])
       AND NOT EXISTS (SELECT 1 FROM pg_constraint con WHERE con.conindid = i.indexrelid)
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = ic.oid AND d.deptype = 'e')
     ORDER BY n.nspname, c.relname, ic.relname`,
    [tableOids],
  );
  for (const row of indexRows.rows) {
    if (!isTableSelected(row.nspname, row.relname, options.includeTables, options.excludeTables)) continue;
    objects.push({
      key: `index:${row.nspname}.${row.idxname}`,
      kind: 'index',
      schema: row.nspname,
      name: row.idxname,
      sql: `${row.def};`,
      phase: 'post',
      table: row.relname,
      tableSchema: row.nspname,
    });
  }

  // ---------- 函数 ----------
  const fnRows = await client.query<{ nspname: string; proname: string; identity_args: string; def: string }>(
    `SELECT n.nspname, p.proname, pg_get_function_identity_arguments(p.oid) AS identity_args,
            pg_get_functiondef(p.oid) AS def
     FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = ANY($1::text[]) AND p.prokind IN ('f','p')
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
     ORDER BY n.nspname, p.proname`,
    [schemaParam],
  );
  for (const row of fnRows.rows) {
    const name = `${row.proname}(${row.identity_args})`;
    let sql = row.def.trim();
    noteAuthUid(sql);
    if (rewriteUid) {
      const fnRewrite = rewriteAuthUidCasts(sql);
      if (fnRewrite.rewrites.length > 0) {
        sql = fnRewrite.sql;
        for (const snippet of fnRewrite.rewrites) {
          rewrites.push({ key: `function:${row.nspname}.${name}`, snippet });
        }
      }
    }
    if (!sql.endsWith(';')) sql += ';';
    objects.push({
      key: `function:${row.nspname}.${row.proname}(${row.identity_args})`,
      kind: 'function',
      schema: row.nspname,
      name,
      sql,
      phase: 'pre',
    });
  }

  // ---------- 视图与物化视图 ----------
  const viewRows = await client.query<{
    nspname: string;
    relname: string;
    def: string;
    reloptions: string[] | null;
    relkind: 'v' | 'm';
  }>(
    `SELECT n.nspname, c.relname, pg_get_viewdef(c.oid, true) AS def, c.reloptions, c.relkind
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('v','m') AND n.nspname = ANY($1::text[])
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
     ORDER BY c.relkind, n.nspname, c.relname`,
    [schemaParam],
  );
  for (const row of viewRows.rows) {
    let def = row.def.trim().replace(/;\s*$/, '');
    noteAuthUid(def);
    if (rewriteUid) {
      const rewritten = rewriteAuthUidCasts(def);
      if (rewritten.rewrites.length > 0) {
        def = rewritten.sql;
        const key = `${row.relkind === 'v' ? 'view' : 'matview'}:${row.nspname}.${row.relname}`;
        for (const snippet of rewritten.rewrites) rewrites.push({ key, snippet });
      }
    }
    if (row.relkind === 'v') {
      const opts = (row.reloptions ?? []).filter((o) => o.startsWith('security_invoker') || o.startsWith('security_barrier'));
      const withClause = opts.length ? ` WITH (${opts.join(', ')})` : '';
      objects.push({
        key: `view:${row.nspname}.${row.relname}`,
        kind: 'view',
        schema: row.nspname,
        name: row.relname,
        sql: `CREATE OR REPLACE VIEW ${qualified(row.nspname, row.relname)}${withClause} AS\n${def};`,
        phase: 'pre',
      });
    } else {
      objects.push({
        key: `matview:${row.nspname}.${row.relname}`,
        kind: 'matview',
        schema: row.nspname,
        name: row.relname,
        sql: `CREATE MATERIALIZED VIEW ${qualified(row.nspname, row.relname)} AS\n${def};`,
        phase: 'pre',
      });
    }
  }

  // ---------- 触发器 ----------
  const triggerRows = await client.query<{ nspname: string; relname: string; tgname: string; def: string }>(
    `SELECT n.nspname, c.relname, t.tgname, pg_get_triggerdef(t.oid, true) AS def
     FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE NOT t.tgisinternal AND n.nspname = ANY($1::text[]) AND c.oid = ANY($2::oid[])
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_trigger'::regclass AND d.objid = t.oid AND d.deptype = 'e')
     ORDER BY n.nspname, c.relname, t.tgname`,
    [schemaParam, tableOids],
  );
  for (const row of triggerRows.rows) {
    if (!isTableSelected(row.nspname, row.relname, options.includeTables, options.excludeTables)) continue;
    objects.push({
      key: `trigger:${row.nspname}.${row.relname}.${row.tgname}`,
      kind: 'trigger',
      schema: row.nspname,
      name: `${row.relname}.${row.tgname}`,
      sql: `${row.def};`,
      phase: 'post',
      table: row.relname,
      tableSchema: row.nspname,
    });
  }

  // ---------- RLS 与策略 ----------
  const rlsRows = await client.query<{ nspname: string; relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
    `SELECT n.nspname, c.relname, c.relrowsecurity, c.relforcerowsecurity
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r','p') AND c.oid = ANY($1::oid[]) AND c.relrowsecurity
     ORDER BY n.nspname, c.relname`,
    [tableOids],
  );
  for (const row of rlsRows.rows) {
    if (!isTableSelected(row.nspname, row.relname, options.includeTables, options.excludeTables)) continue;
    objects.push({
      key: `rls:${row.nspname}.${row.relname}`,
      kind: 'rls',
      schema: row.nspname,
      name: row.relname,
      sql:
        `ALTER TABLE ${qualified(row.nspname, row.relname)} ENABLE ROW LEVEL SECURITY;` +
        (row.relforcerowsecurity ? ` ALTER TABLE ${qualified(row.nspname, row.relname)} FORCE ROW LEVEL SECURITY;` : ''),
      phase: 'post',
      table: row.relname,
      tableSchema: row.nspname,
    });
  }

  const policyRows = await client.query<{
    schemaname: string;
    tablename: string;
    policyname: string;
    permissive: string;
    roles: string[] | null;
    cmd: string;
    qual: string | null;
    with_check: string | null;
  }>(
    `SELECT schemaname, tablename, policyname, permissive, roles::text[] AS roles, cmd, qual, with_check
     FROM pg_policies WHERE schemaname = ANY($1::text[]) ORDER BY schemaname, tablename, policyname`,
    [schemaParam],
  );
  for (const row of policyRows.rows) {
    const schemaSelected = isTableSelected(row.schemaname, row.tablename, options.includeTables, options.excludeTables);
    const dataSelected = isTableSelected(
      row.schemaname,
      row.tablename,
      options.dataIncludeTables,
      options.dataExcludeTables,
    );
    // Inspect RLS on any table selected for schema DDL or data migration.
    if (!schemaSelected && !dataSelected) continue;
    const roleResolution = resolvePolicyRoles(row.roles, row.permissive, profile, targetProbe);
    if (!roleResolution.ok) {
      gaps.push({
        category: 'role-policy',
        name: `${row.schemaname}.${row.tablename}.${row.policyname}`,
        reason: roleResolution.isRestrictive
          ? `RESTRICTIVE RLS 策略包含未映射的自定义角色（${roleResolution.unmappedRoles.join(', ')}），跳过该限制型策略可能扩大数据访问范围，已阻断写入；请在 source.roleStrategy=map 与 source.roleMap 中显式映射`
          : `RLS 策略包含未映射的自定义角色（${roleResolution.unmappedRoles.join(', ')}），禁止静默放宽为 PUBLIC 或跳过放行，已阻断写入；请在 source.roleStrategy=map 与 source.roleMap 中显式映射`,
        detail: `permissive=${row.permissive}, cmd=${row.cmd}, unmappedRoles=${roleResolution.unmappedRoles.join(',')}`,
        blocking: true,
      });
      continue;
    }
    if (!schemaSelected) continue;
    const info = tables.find((t) => t.schema === row.schemaname && t.name === row.tablename);
    let qual = row.qual;
    let withCheck = row.with_check;
    const key = `policy:${row.schemaname}.${row.tablename}.${row.policyname}`;
    noteAuthUid(qual);
    noteAuthUid(withCheck);
    if (rewriteUid && info) {
      if (qual) {
        const r = rewriteAuthUidCasts(qual, info.columnTypes);
        qual = r.sql;
        for (const s of r.rewrites) rewrites.push({ key, snippet: s });
      }
      if (withCheck) {
        const r = rewriteAuthUidCasts(withCheck, info.columnTypes);
        withCheck = r.sql;
        for (const s of r.rewrites) rewrites.push({ key, snippet: s });
      }
    }
    const roles = roleResolution.roles.map((r) => (r === 'public' ? 'PUBLIC' : quoteIdent(r))).join(', ');
    let sql = `CREATE POLICY ${quoteIdent(row.policyname)} ON ${qualified(row.schemaname, row.tablename)}`;
    if (row.permissive === 'RESTRICTIVE') sql += ' AS RESTRICTIVE';
    sql += ` FOR ${row.cmd} TO ${roles}`;
    if (qual) sql += ` USING (${qual})`;
    if (withCheck) sql += ` WITH CHECK (${withCheck})`;
    sql += ';';
    objects.push({
      key,
      kind: 'policy',
      schema: row.schemaname,
      name: `${row.tablename}.${row.policyname}`,
      sql,
      phase: 'post',
      table: row.tablename,
      tableSchema: row.schemaname,
    });
  }

  // Grants: inspect every grantee so unmapped custom roles can be reported instead of dropped.
  const tableGrantRows = await client.query<{
    nspname: string;
    relname: string;
    relkind: string;
    role: string;
    privilege: string;
  }>(
    `SELECT n.nspname, c.relname, c.relkind, r.rolname AS role, a.privilege_type AS privilege
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     CROSS JOIN LATERAL aclexplode(c.relacl) a
     JOIN pg_roles r ON r.oid = a.grantee
     WHERE n.nspname = ANY($1::text[]) AND c.relkind IN ('r','p','v','m','S') AND c.relacl IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
     ORDER BY n.nspname, c.relname, r.rolname, a.privilege_type`,
    [schemaParam],
  );
  const grantGroups = new Map<
    string,
    { schema: string; relname: string; relkind: string; role: string; privileges: Set<string> }
  >();
  const reportUnmappedGrant = (schema: string, objectName: string, role: string): void => {
    if (isCanonicalPublicRole(role) || PLATFORM_GRANT_ROLES.has(role)) return;
    gaps.push({
      category: 'role-grant',
      name: `${schema}.${objectName}.${role}`,
      reason: `GRANT 授予未映射的自定义角色 "${role}"，已跳过该授权并记入缺口；请在 source.roleStrategy=map 与 source.roleMap 中显式映射`,
      detail: `unmappedGrantRole=${role}`,
    });
  };
  for (const row of tableGrantRows.rows) {
    const isTableKind = row.relkind !== 'S';
    if (isTableKind && !isTableSelected(row.nspname, row.relname, options.includeTables, options.excludeTables)) continue;
    const targetRole = resolveGrantRole(row.role, profile, targetProbe);
    if (!targetRole) {
      reportUnmappedGrant(row.nspname, row.relname, row.role);
      continue;
    }
    const gkey = `${row.nspname}|${row.relname}|${targetRole}`;
    const g = grantGroups.get(gkey) ?? {
      schema: row.nspname,
      relname: row.relname,
      relkind: row.relkind,
      role: targetRole,
      privileges: new Set<string>(),
    };
    g.privileges.add(row.privilege);
    grantGroups.set(gkey, g);
  }
  for (const g of grantGroups.values()) {
    const objectType = g.relkind === 'S' ? 'SEQUENCE' : 'TABLE';
    objects.push({
      key: `grant:${g.schema}.${g.relname}.${g.role}`,
      kind: 'grant',
      schema: g.schema,
      name: `${g.relname}.${g.role}`,
      sql: `GRANT ${[...g.privileges].sort().join(', ')} ON ${objectType} ${qualified(g.schema, g.relname)} TO ${quoteIdent(g.role)};`,
      phase: 'post',
    });
  }

  const schemaGrantRows = await client.query<{ nspname: string; role: string; privilege: string }>(
    `SELECT n.nspname, r.rolname AS role, a.privilege_type AS privilege
     FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) a JOIN pg_roles r ON r.oid = a.grantee
     WHERE n.nspname = ANY($1::text[]) AND n.nspacl IS NOT NULL
     ORDER BY n.nspname, r.rolname, a.privilege_type`,
    [schemaParam],
  );
  const schemaGrants = new Map<string, { schema: string; role: string; privileges: Set<string> }>();
  for (const row of schemaGrantRows.rows) {
    const targetRole = resolveGrantRole(row.role, profile, targetProbe);
    if (!targetRole) {
      reportUnmappedGrant(row.nspname, `SCHEMA ${row.nspname}`, row.role);
      continue;
    }
    const gkey = `${row.nspname}|${targetRole}`;
    const g = schemaGrants.get(gkey) ?? { schema: row.nspname, role: targetRole, privileges: new Set<string>() };
    g.privileges.add(row.privilege);
    schemaGrants.set(gkey, g);
  }
  for (const g of schemaGrants.values()) {
    objects.push({
      key: `grant-schema:${g.schema}.${g.role}`,
      kind: 'grant',
      schema: g.schema,
      name: `SCHEMA ${g.schema}.${g.role}`,
      sql: `GRANT ${[...g.privileges].sort().join(', ')} ON SCHEMA ${quoteIdent(g.schema)} TO ${quoteIdent(g.role)};`,
      phase: 'post',
    });
  }

  if (authUidUnresolved && sawAuthUidExpression) {
    gaps.push({
      category: 'auth-uid-unknown',
      name: 'auth.uid',
      reason:
        '目标端 auth.uid() 返回类型无法核实为 pg-auth（text）或 supabase-auth（uuid），禁止猜测并强制改写为 UUID，已阻断写入',
      detail: targetProbe?.authUidReturnType ?? targetProbe?.reason ?? 'target auth.uid() type unknown',
      blocking: true,
    });
  }

  const inventory: Inventory = {
    schemas,
    extensions,
    objects: objects.map((o) => ({ kind: o.kind as ObjectKind, schema: o.schema, name: o.name, key: o.key })),
    tables: tables
      .filter((t) => isTableSelected(t.schema, t.name, options.includeTables, options.excludeTables))
      .map((t) => ({
        schema: t.schema,
        name: t.name,
        columns: t.columns.map((c) => ({ name: c, type: t.columnTypes.get(c.toLowerCase()) ?? '' })),
        rowCountEstimate: t.rowCountEstimate,
      })),
    gaps,
  };

  return { schemas, objects: sortObjects(objects), gaps, tables, sequences, inventory, rewrites, realtime, cronJobs };
}

async function relationExists(client: PgClient, qualifiedName: string): Promise<boolean> {
  const res = await client.query<{ exists: boolean }>('SELECT to_regclass($1) IS NOT NULL AS exists', [qualifiedName]);
  return Boolean(res.rows[0]?.exists);
}

async function collectAuthIdentityGaps(client: PgClient): Promise<GapReportItem[]> {
  const gaps: GapReportItem[] = [];
  if (await relationExists(client, 'auth.identities')) {
    const providers = await client.query<{ provider: string; n: string }>(
      `SELECT provider, count(*)::text AS n
       FROM auth.identities
       WHERE provider IS NOT NULL AND provider NOT IN ('email', 'phone')
       GROUP BY provider
       ORDER BY provider`,
    );
    if (providers.rows.length > 0) {
      gaps.push({
        category: 'auth-provider',
        name: 'auth.identities',
        reason: '源端存在非 email/phone 身份提供商，CloudBase 不会自动迁移第三方 IdP / SSO 配置，需人工核对',
        detail: providers.rows.map((r) => `${r.provider}:${r.n}`).join(', '),
      });
    }
  }
  if (await relationExists(client, 'auth.sso_providers')) {
    const count = await client.query<{ n: string }>('SELECT count(*)::text AS n FROM auth.sso_providers');
    if (Number(count.rows[0]?.n ?? 0) > 0) {
      gaps.push({
        category: 'auth-provider',
        name: 'auth.sso_providers',
        reason: '源端存在 SSO provider 配置，不会随 auth.users COPY 迁移',
        detail: `源端有 ${count.rows[0].n} 条 SSO provider`,
      });
    }
  }
  if (await relationExists(client, 'auth.mfa_factors')) {
    const count = await client.query<{ n: string }>('SELECT count(*)::text AS n FROM auth.mfa_factors');
    if (Number(count.rows[0]?.n ?? 0) > 0) {
      gaps.push({
        category: 'auth-mfa',
        name: 'auth.mfa_factors',
        reason: '源端存在 MFA factor，不会随 auth.users COPY 迁移，用户需在目标端重新绑定',
        detail: `源端有 ${count.rows[0].n} 条 MFA factor`,
      });
    }
  }
  if (await relationExists(client, 'auth.oauth_clients')) {
    const count = await client.query<{ n: string }>('SELECT count(*)::text AS n FROM auth.oauth_clients');
    if (Number(count.rows[0]?.n ?? 0) > 0) {
      gaps.push({
        category: 'auth-oauth-idp',
        name: 'auth.oauth_clients',
        reason: '源端存在 Outbound OAuth/OIDC client；CloudBase 无托管 consent UI 与应用自助注册，且网关会全局拦截 /.well-known/openid-configuration',
        detail: `源端有 ${count.rows[0].n} 条 oauth client`,
      });
    }
  }
  return gaps;
}
