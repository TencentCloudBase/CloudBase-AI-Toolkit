import { sqlBool, type SqlRunner } from '../modules/realtime.ts';
import { qualified, quoteIdent, quoteLiteral } from '../pg.ts';
import type { IntrospectProfile } from '../providers/types.ts';
import { selectSchemas } from '../schema/introspect.ts';
import { isSystemSchema, isTableSelected } from '../schema/rules.ts';
import type { VerificationItem } from '../types.ts';

export interface SequenceTarget {
  seqSchema: string;
  seqName: string;
  tableSchema: string;
  tableName: string;
  columnName: string;
  isIdentity: boolean;
  incrementBy: string;
  startValue: string;
}

export interface SequenceState {
  lastValue: string | null;
  isCalled: boolean;
  maxValue: string | null;
  minValue: string | null;
}

export interface SequenceAlignmentResult {
  target: SequenceTarget;
  aligned: boolean;
  lastValue: string | null;
  isCalled: boolean;
  nextValue: string;
  maxValue: string | null;
  minValue: string | null;
  reason?: string;
}

export interface VerifySequenceOptions {
  /** Target schemas to inspect; if empty, discovers all non-system/non-ignored schemas on target. */
  schemas?: string[];
  includeSchemas?: string[];
  excludeSchemas?: string[];
  schemaIncludeTables?: string[];
  schemaExcludeTables?: string[];
  dataIncludeTables?: string[];
  dataExcludeTables?: string[];
  /** When true (e.g. post-DTS full-DB check), ignore table-level data filters and verify all tables in selected schemas. */
  fullDatabase?: boolean;
  profile?: IntrospectProfile;
}

function normalizeNullableNumeric(value: string | number | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed === '' ? null : trimmed;
}

function parseBigInt(value: string | number | bigint | null | undefined, fallback: bigint): bigint {
  if (value === null || value === undefined || value === '') return fallback;
  return BigInt(String(value).trim());
}

/**
 * Pure sequence alignment evaluator supporting serial, IDENTITY, is_called=true/false,
 * ascending/descending increments, empty tables, and 64-bit bigint precision.
 */
export function evaluateSequenceAlignment(
  target: SequenceTarget,
  state: SequenceState,
): SequenceAlignmentResult {
  const inc = parseBigInt(target.incrementBy, 1n);
  const start = parseBigInt(target.startValue, 1n);
  const hasLast = state.lastValue !== null && state.lastValue !== undefined && String(state.lastValue).trim() !== '';
  const effectiveIsCalled = hasLast ? state.isCalled : false;
  const effectiveLast = hasLast ? parseBigInt(state.lastValue, start) : start;
  const nextVal = effectiveIsCalled ? effectiveLast + inc : effectiveLast;

  const kindLabel = target.isIdentity ? 'IDENTITY' : 'serial';
  const base: Omit<SequenceAlignmentResult, 'aligned' | 'reason'> = {
    target,
    lastValue: hasLast ? String(state.lastValue) : null,
    isCalled: effectiveIsCalled,
    nextValue: nextVal.toString(),
    maxValue: state.maxValue,
    minValue: state.minValue,
  };

  if (state.maxValue === null && state.minValue === null) {
    return { ...base, aligned: true };
  }

  if (inc >= 0n) {
    if (state.maxValue === null) {
      return { ...base, aligned: true };
    }
    const maxVal = parseBigInt(state.maxValue, 0n);
    // Strict CP1: called sequences require last_value >= max_id; uncalled require last_value > max_id.
    // Do not treat next = last + step as aligned when last_value itself is still behind max_id.
    const aligned = effectiveIsCalled ? effectiveLast >= maxVal && nextVal > maxVal : effectiveLast > maxVal;
    return {
      ...base,
      aligned,
      ...(aligned
        ? {}
        : {
            reason:
              `${target.seqSchema}.${target.seqName} (${kindLabel}, ${target.tableSchema}.${target.tableName}.${target.columnName}): ` +
              `last_value=${base.lastValue ?? 'NULL'}, is_called=${effectiveIsCalled}, next=${nextVal}, max=${maxVal}`,
          }),
    };
  }

  // Descending sequence: called last_value must be <= min; uncalled last_value must be < min.
  if (state.minValue === null) {
    return { ...base, aligned: true };
  }
  const minVal = parseBigInt(state.minValue, 0n);
  const aligned = effectiveIsCalled ? effectiveLast <= minVal && nextVal < minVal : effectiveLast < minVal;
  return {
    ...base,
    aligned,
    ...(aligned
      ? {}
      : {
          reason:
            `${target.seqSchema}.${target.seqName} (${kindLabel}, ${target.tableSchema}.${target.tableName}.${target.columnName}): ` +
            `last_value=${base.lastValue ?? 'NULL'}, is_called=${effectiveIsCalled}, next=${nextVal}, min=${minVal}`,
        }),
  };
}

/**
 * Discover all owned serial (deptype='a') and IDENTITY (deptype='i') sequences
 * across selected schemas on the target database.
 */
export async function discoverOwnedSequences(
  runner: SqlRunner,
  options: VerifySequenceOptions = {},
): Promise<SequenceTarget[]> {
  let schemas = options.schemas && options.schemas.length > 0 ? [...options.schemas] : [];
  if (options.fullDatabase || schemas.length === 0) {
    const nsRows = await runner.query<{ nspname: string }>(
      'SELECT nspname FROM pg_namespace ORDER BY nspname',
    );
    const discovered = nsRows.map((r) => String(r.nspname));
    if (options.fullDatabase) {
      // Post-DTS full-DB audit: every non-system user schema, not plan.schemas / public-only.
      schemas = discovered.filter((name) => !isSystemSchema(name)).sort();
    } else {
      schemas = selectSchemas(discovered, {
        includeSchemas: options.includeSchemas,
        excludeSchemas: options.excludeSchemas,
        profile: options.profile,
      });
    }
  }
  if (schemas.length === 0) return [];

  const schemaList = schemas.map(quoteLiteral).join(', ');
  const rows = await runner.query<{
    seq_schema: string;
    seq_name: string;
    table_schema: string;
    table_name: string;
    column_name: string;
    att_identity: string | null;
    increment_by: string | number | null;
    start_value: string | number | null;
  }>(
    `SELECT
       sn.nspname AS seq_schema,
       sc.relname AS seq_name,
       tn.nspname AS table_schema,
       tc.relname AS table_name,
       a.attname AS column_name,
       a.attidentity AS att_identity,
       COALESCE(ps.increment_by::text, '1') AS increment_by,
       COALESCE(ps.start_value::text, '1') AS start_value
     FROM pg_class sc
     JOIN pg_namespace sn ON sn.oid = sc.relnamespace
     JOIN pg_depend d ON d.classid = 'pg_class'::regclass
       AND d.objid = sc.oid
       AND d.refclassid = 'pg_class'::regclass
       AND d.deptype IN ('a', 'i')
     JOIN pg_class tc ON tc.oid = d.refobjid
     JOIN pg_namespace tn ON tn.oid = tc.relnamespace
     JOIN pg_attribute a ON a.attrelid = d.refobjid
       AND a.attnum = d.refobjsubid
       AND NOT a.attisdropped
     LEFT JOIN pg_sequences ps ON ps.schemaname = sn.nspname AND ps.sequencename = sc.relname
     WHERE sc.relkind = 'S'
       AND tc.relkind IN ('r', 'p')
       AND NOT tc.relispartition
       AND tn.nspname IN (${schemaList})
     ORDER BY tn.nspname, tc.relname, a.attnum, sn.nspname, sc.relname`,
  );

  const out: SequenceTarget[] = [];
  for (const row of rows) {
    const tableSchema = String(row.table_schema);
    const tableName = String(row.table_name);
    if (!options.fullDatabase) {
      if (!isTableSelected(tableSchema, tableName, options.schemaIncludeTables, options.schemaExcludeTables)) {
        continue;
      }
      if (!isTableSelected(tableSchema, tableName, options.dataIncludeTables, options.dataExcludeTables)) {
        continue;
      }
    }
    const attIdentity = String(row.att_identity ?? '').trim();
    out.push({
      seqSchema: String(row.seq_schema),
      seqName: String(row.seq_name),
      tableSchema,
      tableName,
      columnName: String(row.column_name),
      isIdentity: attIdentity === 'a' || attIdentity === 'd',
      incrementBy: String(row.increment_by ?? '1'),
      startValue: String(row.start_value ?? '1'),
    });
  }
  return out;
}

/**
 * Unified sequence alignment verification shared by direct PG and SQL API verify channels.
 */
export async function verifySequenceAlignment(
  runner: SqlRunner,
  options: VerifySequenceOptions = {},
): Promise<{ item: VerificationItem; results: SequenceAlignmentResult[] }> {
  const targets = await discoverOwnedSequences(runner, options);
  if (targets.length === 0) {
    return {
      item: {
        module: 'data',
        check: '全库序列对齐',
        passed: true,
        detail: '目标库所选表无需要对齐的序列（serial / IDENTITY）',
      },
      results: [],
    };
  }

  const results: SequenceAlignmentResult[] = [];
  for (const target of targets) {
    const qseq = qualified(target.seqSchema, target.seqName);
    const qtable = qualified(target.tableSchema, target.tableName);
    const qcol = quoteIdent(target.columnName);

    const [seqRows, boundRows] = await Promise.all([
      runner.query<{ last_value: string | number | null; is_called: unknown }>(
        `SELECT last_value::text AS last_value, is_called FROM ${qseq}`,
      ),
      runner.query<{ max_val: string | number | null; min_val: string | number | null }>(
        `SELECT max(${qcol})::text AS max_val, min(${qcol})::text AS min_val FROM ${qtable}`,
      ),
    ]);

    const seqRow = seqRows[0];
    const boundRow = boundRows[0];
    const lastValue = normalizeNullableNumeric(seqRow?.last_value);
    const isCalled = seqRow ? sqlBool(seqRow.is_called) : false;
    const maxValue = normalizeNullableNumeric(boundRow?.max_val);
    const minValue = normalizeNullableNumeric(boundRow?.min_val);

    results.push(
      evaluateSequenceAlignment(target, {
        lastValue,
        isCalled,
        maxValue,
        minValue,
      }),
    );
  }

  const misaligned = results.filter((r) => !r.aligned);
  const identityCount = results.filter((r) => r.target.isIdentity).length;
  const item: VerificationItem = {
    module: 'data',
    check: '全库序列对齐',
    passed: misaligned.length === 0,
    detail:
      misaligned.length === 0
        ? `已核查 ${results.length} 个序列（含 ${identityCount} 个 IDENTITY），全部对齐`
        : `${misaligned.length}/${results.length} 个序列落后：${misaligned
            .slice(0, 10)
            .map((r) => r.reason)
            .join('; ')}${misaligned.length > 10 ? ' ...' : ''}`,
  };

  return { item, results };
}
