import test from 'node:test';
import assert from 'node:assert/strict';
import type { SqlRunner } from '../src/modules/realtime.ts';
import type { PgClient } from '../src/pg.ts';
import type { SchemaPlan } from '../src/schema/introspect.ts';
import type { SqlApiClient } from '../src/target/sqlApi.ts';
import type { ResolvedConfig } from '../src/types.ts';
import {
  evaluateSequenceAlignment,
  verifySequenceAlignment,
  type SequenceTarget,
} from '../src/verify/sequences.ts';
import { verifyAll } from '../src/verify/verify.ts';
import { verifyViaSqlApi } from '../src/verify/verifySqlApi.ts';

function makeTarget(overrides: Partial<SequenceTarget> = {}): SequenceTarget {
  return {
    seqSchema: 'public',
    seqName: 'todos_id_seq',
    tableSchema: 'public',
    tableName: 'todos',
    columnName: 'id',
    isIdentity: false,
    incrementBy: '1',
    startValue: '1',
    ...overrides,
  };
}

test('evaluateSequenceAlignment handles is_called=true and is_called=false accurately', () => {
  // is_called = true, last_value === max -> next = 6 > 5 -> aligned
  const calledAligned = evaluateSequenceAlignment(makeTarget(), {
    lastValue: '5',
    isCalled: true,
    maxValue: '5',
    minValue: '1',
  });
  assert.equal(calledAligned.aligned, true);
  assert.equal(calledAligned.nextValue, '6');

  // is_called = true, last_value < max -> next = 5 <= 5 -> misaligned
  const calledLagging = evaluateSequenceAlignment(makeTarget(), {
    lastValue: '4',
    isCalled: true,
    maxValue: '5',
    minValue: '1',
  });
  assert.equal(calledLagging.aligned, false);
  assert.equal(calledLagging.nextValue, '5');
  assert.match(calledLagging.reason ?? '', /is_called=true/);

  // is_called = false, last_value === max -> next = 5 <= 5 -> misaligned (nextval collides with 5)
  const uncalledCollision = evaluateSequenceAlignment(makeTarget(), {
    lastValue: '5',
    isCalled: false,
    maxValue: '5',
    minValue: '1',
  });
  assert.equal(uncalledCollision.aligned, false);
  assert.equal(uncalledCollision.nextValue, '5');
  assert.match(uncalledCollision.reason ?? '', /is_called=false/);

  // is_called = false, post-DTS untouched sequence (last_value=1, max=5) -> misaligned
  const postDtsUntouched = evaluateSequenceAlignment(makeTarget(), {
    lastValue: '1',
    isCalled: false,
    maxValue: '5',
    minValue: '1',
  });
  assert.equal(postDtsUntouched.aligned, false);
  assert.equal(postDtsUntouched.nextValue, '1');

  // is_called = false, last_value > max (e.g. setval(seq, 6, false)) -> next = 6 > 5 -> aligned
  const uncalledAhead = evaluateSequenceAlignment(makeTarget(), {
    lastValue: '6',
    isCalled: false,
    maxValue: '5',
    minValue: '1',
  });
  assert.equal(uncalledAhead.aligned, true);
  assert.equal(uncalledAhead.nextValue, '6');

  // last_value = null (never called) falls back to start_value=1; table has row id=1 -> misaligned
  const nullLast = evaluateSequenceAlignment(makeTarget({ startValue: '1' }), {
    lastValue: null,
    isCalled: false,
    maxValue: '1',
    minValue: '1',
  });
  assert.equal(nullLast.aligned, false);
  assert.equal(nullLast.nextValue, '1');

  // Empty table is always aligned regardless of is_called
  const emptyTable = evaluateSequenceAlignment(makeTarget(), {
    lastValue: '1',
    isCalled: false,
    maxValue: null,
    minValue: null,
  });
  assert.equal(emptyTable.aligned, true);
});

test('evaluateSequenceAlignment supports IDENTITY columns, 64-bit bigint, and descending sequences', () => {
  const identityLagging = evaluateSequenceAlignment(
    makeTarget({
      seqName: 'identity_items_id_seq',
      tableName: 'identity_items',
      isIdentity: true,
    }),
    {
      lastValue: '10',
      isCalled: false,
      maxValue: '10',
      minValue: '1',
    },
  );
  assert.equal(identityLagging.aligned, false);
  assert.match(identityLagging.reason ?? '', /IDENTITY/);

  const identityAligned = evaluateSequenceAlignment(
    makeTarget({
      seqName: 'identity_items_id_seq',
      tableName: 'identity_items',
      isIdentity: true,
    }),
    {
      lastValue: '10',
      isCalled: true,
      maxValue: '10',
      minValue: '1',
    },
  );
  assert.equal(identityAligned.aligned, true);

  // 64-bit bigint precision beyond Number.MAX_SAFE_INTEGER (9007199254740991)
  const bigAligned = evaluateSequenceAlignment(makeTarget(), {
    lastValue: '9007199254740993',
    isCalled: true,
    maxValue: '9007199254740993',
    minValue: '1',
  });
  assert.equal(bigAligned.aligned, true);
  assert.equal(bigAligned.nextValue, '9007199254740994');

  const bigLagging = evaluateSequenceAlignment(makeTarget(), {
    lastValue: '9007199254740992',
    isCalled: true,
    maxValue: '9007199254740993',
    minValue: '1',
  });
  assert.equal(bigLagging.aligned, false);

  // Descending sequence compares next value against min(col)
  const descLagging = evaluateSequenceAlignment(makeTarget({ incrementBy: '-1', startValue: '-1' }), {
    lastValue: '-5',
    isCalled: false,
    maxValue: '-1',
    minValue: '-5',
  });
  assert.equal(descLagging.aligned, false);

  const descAligned = evaluateSequenceAlignment(makeTarget({ incrementBy: '-1', startValue: '-1' }), {
    lastValue: '-5',
    isCalled: true,
    maxValue: '-1',
    minValue: '-5',
  });
  assert.equal(descAligned.aligned, true);
  assert.equal(descAligned.nextValue, '-6');
});

test('strict CP1 rejects last_value behind max_id even when increment would skip past max', () => {
  const skippedPastMax = evaluateSequenceAlignment(makeTarget({ incrementBy: '10' }), {
    lastValue: '4',
    isCalled: true,
    maxValue: '5',
    minValue: '1',
  });
  assert.equal(skippedPastMax.aligned, false);
  assert.equal(skippedPastMax.nextValue, '14');
  assert.match(skippedPastMax.reason ?? '', /last_value=4/);
});

interface MockDbFixture {
  namespaces: string[];
  ownedSequences: Array<{
    seq_schema: string;
    seq_name: string;
    table_schema: string;
    table_name: string;
    column_name: string;
    att_identity: string;
    increment_by: string;
    start_value: string;
  }>;
  seqState: Record<string, { last_value: string | null; is_called: unknown }>;
  tableBounds: Record<string, { max_val: string | null; min_val: string | null }>;
}

function makeSequenceSqlMock(fixture: MockDbFixture) {
  return async (sql: string): Promise<any[]> => {
    if (sql.includes('FROM pg_namespace ORDER BY nspname')) {
      return fixture.namespaces.map((nspname) => ({ nspname }));
    }
    if (sql.includes("d.deptype IN ('a', 'i')")) {
      const inMatch = /tn\.nspname IN \(([^)]+)\)/.exec(sql);
      if (!inMatch) return fixture.ownedSequences;
      const allowed = [...inMatch[1].matchAll(/'((?:''|[^'])*)'/g)].map((m) => m[1].replace(/''/g, "'"));
      return fixture.ownedSequences.filter((seq) => allowed.includes(seq.table_schema));
    }
    const seqMatch = /SELECT last_value::text AS last_value, is_called FROM "([^"]+)"\."([^"]+)"/.exec(sql);
    if (seqMatch) {
      const key = `${seqMatch[1]}.${seqMatch[2]}`;
      return [fixture.seqState[key]];
    }
    const boundMatch = /SELECT max\("[^"]+"\)::text AS max_val, min\("[^"]+"\)::text AS min_val FROM "([^"]+)"\."([^"]+)"/.exec(sql);
    if (boundMatch) {
      const key = `${boundMatch[1]}.${boundMatch[2]}`;
      return [fixture.tableBounds[key]];
    }
    return [];
  };
}

function makeMultiTableFixture(lagIdentityAfterDts: boolean): MockDbFixture {
  return {
    namespaces: ['public', 'app', 'auth', 'pg_catalog'],
    ownedSequences: [
      {
        seq_schema: 'public',
        seq_name: 'todos_id_seq',
        table_schema: 'public',
        table_name: 'todos',
        column_name: 'id',
        att_identity: '',
        increment_by: '1',
        start_value: '1',
      },
      {
        seq_schema: 'public',
        seq_name: 'identity_items_id_seq',
        table_schema: 'public',
        table_name: 'identity_items',
        column_name: 'id',
        att_identity: 'a',
        increment_by: '1',
        start_value: '1',
      },
      {
        seq_schema: 'app',
        seq_name: 'orders_id_seq',
        table_schema: 'app',
        table_name: 'orders',
        column_name: 'id',
        att_identity: 'd',
        increment_by: '1',
        start_value: '1',
      },
      {
        seq_schema: 'app',
        seq_name: 'empty_logs_id_seq',
        table_schema: 'app',
        table_name: 'empty_logs',
        column_name: 'id',
        att_identity: '',
        increment_by: '1',
        start_value: '1',
      },
    ],
    seqState: {
      'public.todos_id_seq': { last_value: '5', is_called: true },
      // Simulate ExecutePGSql string boolean 'f' / 't' as well as native boolean
      'public.identity_items_id_seq': lagIdentityAfterDts
        ? { last_value: '1', is_called: 'f' }
        : { last_value: '42', is_called: 't' },
      'app.orders_id_seq': { last_value: '101', is_called: false },
      'app.empty_logs_id_seq': { last_value: '1', is_called: false },
    },
    tableBounds: {
      'public.todos': { max_val: '5', min_val: '1' },
      'public.identity_items': { max_val: '42', min_val: '1' },
      'app.orders': { max_val: '100', min_val: '1' },
      'app.empty_logs': { max_val: null, min_val: null },
    },
  };
}

test('verifySequenceAlignment discovers multi-schema serial + IDENTITY sequences for full-DB post-DTS verification', async () => {
  const executedSql: string[] = [];
  const runner: SqlRunner = {
    exec: async () => undefined,
    query: async (sql: string) => {
      executedSql.push(sql);
      return makeSequenceSqlMock(makeMultiTableFixture(true))(sql);
    },
  };

  // fullDatabase=true must ignore plan.schemas=['public'] and inspect every non-system user schema.
  const failed = await verifySequenceAlignment(runner, {
    schemas: ['public'],
    dataIncludeTables: ['public.todos'],
    fullDatabase: true,
  });
  const discoverySql = executedSql.find((sql) => sql.includes("d.deptype IN ('a', 'i')"));
  assert.ok(discoverySql, 'full-DB verification must emit owned-sequence discovery SQL');
  assert.equal(discoverySql!.includes("IN ('public')"), false, 'fullDatabase SQL must not restrict to plan.schemas');
  assert.match(discoverySql!, /'app'/);
  assert.equal(failed.results.length, 4);
  assert.ok(failed.results.some((r) => r.target.tableSchema === 'app' && r.target.tableName === 'orders'));
  assert.equal(failed.item.passed, false);
  assert.equal(failed.item.check, '全库序列对齐');
  assert.match(failed.item.detail ?? '', /1\/4 个序列落后/);
  assert.match(failed.item.detail ?? '', /public\.identity_items_id_seq \(IDENTITY/);

  const alignedRunner: SqlRunner = {
    exec: async () => undefined,
    query: makeSequenceSqlMock(makeMultiTableFixture(false)),
  };
  const passed = await verifySequenceAlignment(alignedRunner, {
    schemas: [],
    fullDatabase: true,
  });
  assert.equal(passed.results.length, 4);
  assert.equal(passed.item.passed, true);
  assert.match(passed.item.detail ?? '', /已核查 4 个序列（含 2 个 IDENTITY），全部对齐/);
});

test('Direct PG verifyAll and SQL API verifyViaSqlApi share identical sequence alignment judgment', async () => {
  const makeCfg = (transport: 'copy' | 'dts'): ResolvedConfig => ({
    id: 'unit-seq-verify',
    configPath: '/tmp/unit.yaml',
    source: {
      provider: 'supabase',
      apiUrl: 'http://127.0.0.1:54321',
      serviceRoleKey: 'k',
      databaseUrl: 'postgres://unused',
    },
    target: { envId: 'env-1', region: 'ap-shanghai', cliLoggedIn: false },
    preflight: { checkSourceApi: false },
    modules: {
      schema: { enabled: true },
      data: {
        enabled: true,
        transport,
        concurrency: 1,
        chunkRows: 100,
        fastLoad: true,
        snapshot: true,
        // Narrow table filter must be ignored for full-DB sequence audit when transport=dts
        includeTables: ['public.todos'],
      },
      auth: { enabled: false, passwordHash: 'auto', includeAnonymous: true },
      storage: {
        enabled: false,
        concurrency: 2,
        tusThresholdBytes: 200_000_000,
        tusChunkBytes: 6 * 1024 * 1024,
        upsert: true,
      },
      realtime: { enabled: false },
      cron: { enabled: false },
      functions: {
        enabled: false,
        outDir: '/tmp/out',
        type: 'http',
        entry: 'http-api',
        opa: 'prompt',
        deploy: false,
      },
    },
    statePath: '/tmp/state.sqlite',
    reportPath: '/tmp/report.json',
  });

  const emptyTablesPlan: SchemaPlan = {
    schemas: ['public'],
    objects: [],
    gaps: [],
    tables: [],
    sequences: [],
    inventory: { schemas: ['public', 'app'], extensions: [], objects: [], tables: [], gaps: [] },
    rewrites: [],
  };

  for (const lag of [true, false]) {
    const mockQuery = makeSequenceSqlMock(makeMultiTableFixture(lag));
    const mockSource = {
      query: async () => ({ rows: [] }),
      end: async () => undefined,
    } as unknown as PgClient;
    const mockTarget = {
      query: async (sql: string) => ({ rows: await mockQuery(sql) }),
    } as unknown as PgClient;
    const mockSqlApi = {
      query: mockQuery,
      exec: async () => undefined,
      scalar: async () => undefined,
    } as unknown as SqlApiClient;

    const cfg = makeCfg('dts');
    const directItems = await verifyAll(cfg, mockSource, mockTarget, emptyTablesPlan, { modules: ['data'] });
    const sqlApiItems = await verifyViaSqlApi(cfg, emptyTablesPlan, mockSqlApi, ['data']);

    const directSeq = directItems.find((i) => i.check === '全库序列对齐');
    const sqlApiSeq = sqlApiItems.find((i) => i.check === '全库序列对齐');
    assert.ok(directSeq, 'direct verifyAll must include 全库序列对齐');
    assert.ok(sqlApiSeq, 'SQL API verifyViaSqlApi must include 全库序列对齐');
    assert.equal(directSeq.passed, !lag);
    assert.deepEqual(directSeq, sqlApiSeq, 'direct PG and SQL API sequence checks must match identically');
  }
});
