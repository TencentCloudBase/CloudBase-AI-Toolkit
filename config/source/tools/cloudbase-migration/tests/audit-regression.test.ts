import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.ts';
import { classifyTargetAuthKind, probeTarget } from '../src/preflight.ts';
import {
  containsAuthUidCall,
  findAuthUidCalls,
  literalContainsRewrittenAuthUid,
  parseForeignKeyRef,
  rewriteAuthUidCalls,
  targetAuthUidRewriteIncomplete,
} from '../src/schema/authUidSql.ts';
import {
  isAuthUidRewriteUnresolved,
  rewriteAuthUidCasts,
  shouldRewriteAuthUid,
  shouldSkipAuthUsersUuidFk,
  DEFAULT_INTROSPECT_PROFILE,
} from '../src/schema/rules.ts';
import { SqlApiClient } from '../src/target/sqlApi.ts';
import { sanitizeAuthDiagnostic, parseExactCount, authCopyWhereClause, authObjectKey } from '../src/modules/authShared.ts';
import { runAuthViaSqlApi } from '../src/modules/authSqlApi.ts';
import { StateStore } from '../src/state.ts';
import { introspectSchema } from '../src/schema/introspect.ts';
import type { PgClient } from '../src/pg.ts';
import type { ResolvedConfig, TargetProbeContext } from '../src/types.ts';
import { probeConfiguredTarget, runInventory, runMigrate, runVerify } from '../src/orchestrator.ts';
import {
  dbUrl,
  ensureCloudBaseRoles,
  recreateDatabase,
  SOURCE_SCHEMA_SQL,
  TARGET_SCHEMA_SQL,
  TARGET_SUPABASE_AUTH_SCHEMA_SQL,
  tryAdmin,
} from './pg-helpers.ts';
import { readFileSync } from 'node:fs';

function sqlApiConfig(): ResolvedConfig {
  return {
    id: 'audit',
    configPath: '/tmp/audit.yaml',
    source: { provider: 'supabase', databaseUrl: 'postgres://src' },
    target: {
      envId: 'env-test',
      region: 'ap-shanghai',
      secretId: 'id',
      secretKey: 'key',
      cliLoggedIn: false,
    },
    preflight: { checkSourceApi: false, requireTargetProbe: true },
    modules: {
      schema: { enabled: true },
      data: { enabled: false, transport: 'copy', concurrency: 1, chunkRows: 100, fastLoad: true, snapshot: true },
      auth: { enabled: true, passwordHash: 'auto', includeAnonymous: true, rewriteAud: true },
      storage: { enabled: false, concurrency: 1, tusThresholdBytes: 1, tusChunkBytes: 1, upsert: true },
      realtime: { enabled: false },
      cron: { enabled: false },
      functions: { enabled: false, outDir: '/tmp', type: 'http', entry: 'http-api', opa: 'off', deploy: false },
    },
    statePath: '/tmp/audit-state.sqlite',
    reportPath: '/tmp/audit-report.json',
  };
}

test('classifyTargetAuthKind accepts only exact uuid or text', () => {
  assert.equal(classifyTargetAuthKind('uuid'), 'supabase-auth');
  assert.equal(classifyTargetAuthKind('text'), 'pg-auth');
  assert.equal(classifyTargetAuthKind('character varying'), 'unknown');
  assert.equal(classifyTargetAuthKind('varchar'), 'unknown');
  assert.equal(classifyTargetAuthKind('uuid[]'), 'unknown');
  assert.equal(classifyTargetAuthKind('UUID'), 'supabase-auth');
});

test('probeTarget fail-closes on conflicting uid_type rows and unsupported types stay unknown', async () => {
  const conflicting = await probeTarget({
    channel: 'direct',
    runner: {
      exec: async () => undefined,
      query: async (sql: string) => {
        if (sql.includes('pg_typeof(auth.uid())')) return [{ uid_type: 'uuid' }, { uid_type: 'text' }] as any;
        if (sql.includes('FROM pg_roles')) return [{ rolname: 'authenticated' }] as any;
        return [];
      },
    },
  });
  assert.equal(conflicting.status, 'unverifiable');
  assert.equal(conflicting.targetAuthKind, 'unknown');

  const varchar = await probeTarget({
    channel: 'direct',
    runner: {
      exec: async () => undefined,
      query: async (sql: string) => {
        if (sql.includes('pg_typeof(auth.uid())')) return [{ uid_type: 'character varying' }] as any;
        if (sql.includes('FROM pg_attribute a')) return [{ id_type: 'uuid' }] as any;
        if (sql.includes('FROM pg_roles')) return [{ rolname: 'authenticated' }] as any;
        return [];
      },
    },
  });
  assert.equal(varchar.status, 'verified');
  assert.equal(varchar.targetAuthKind, 'unknown');
});

test('SQL API decoder rejects nested, duplicate, and mismatched Columns', async () => {
  const originalFetch = globalThis.fetch;
  const cfg = sqlApiConfig();
  const client = new SqlApiClient(cfg);
  try {
    globalThis.fetch = (async () =>
      Response.json({
        Response: { Columns: [['uid_type']], Rows: [JSON.stringify(['uuid'])] },
      })) as typeof fetch;
    await assert.rejects(() => client.query('SELECT 1'), /Columns/);

    globalThis.fetch = (async () =>
      Response.json({
        Response: { Columns: ['uid_type', 'uid_type'], Rows: [JSON.stringify(['uuid', 'text'])] },
      })) as typeof fetch;
    await assert.rejects(() => client.query('SELECT 1'), /重复/);

    globalThis.fetch = (async () =>
      Response.json({
        Response: { Columns: ['uid_type'], Rows: [JSON.stringify(['uuid', 'extra'])] },
      })) as typeof fetch;
    await assert.rejects(() => client.query('SELECT 1'), /Columns/);

    globalThis.fetch = (async () =>
      Response.json({
        Response: { Columns: [['uid_type']], Rows: [JSON.stringify({ uid_type: 'uuid' })] },
      })) as typeof fetch;
    await assert.rejects(() => client.query('SELECT 1'), /Columns/);

    globalThis.fetch = (async () =>
      Response.json({
        Response: { Columns: ['unrelated'], Rows: [JSON.stringify({ uid_type: 'uuid' })] },
      })) as typeof fetch;
    await assert.rejects(() => client.query('SELECT 1'), /Columns|不一致/);

    globalThis.fetch = (async () =>
      Response.json({
        Response: { Columns: ['uid_type', 'other'], Rows: [JSON.stringify(['uuid', 'text'])] },
      })) as typeof fetch;
    const extra = await client.query('SELECT 1');
    assert.deepEqual(Object.keys(extra[0] ?? {}).sort(), ['other', 'uid_type']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('probeTarget rejects extra scalar columns and mismatched SQL API metadata', async () => {
  const extra = await probeTarget({
    channel: 'direct',
    runner: {
      exec: async () => undefined,
      query: async (sql: string) => {
        if (sql.includes('pg_typeof(auth.uid())')) return [{ uid_type: 'uuid', other: 'text' }] as any;
        if (sql.includes('FROM pg_roles')) return [{ rolname: 'authenticated' }] as any;
        return [];
      },
    },
  });
  assert.equal(extra.status, 'unverifiable');
  assert.equal(extra.targetAuthKind, 'unknown');
});

test('manual authUidCast cannot bypass unknown-type blocking or rewrite a UUID target', () => {
  const unknown: TargetProbeContext = { status: 'verified', channel: 'direct', targetAuthKind: 'unknown' };
  const uuid: TargetProbeContext = {
    status: 'verified',
    channel: 'direct',
    targetAuthKind: 'supabase-auth',
    authUidReturnType: 'uuid',
    authUsersIdType: 'uuid',
  };
  const forced = { ...DEFAULT_INTROSPECT_PROFILE, rewriteAuthUid: true };
  const none = { ...DEFAULT_INTROSPECT_PROFILE, rewriteAuthUid: false };
  assert.equal(isAuthUidRewriteUnresolved(forced, unknown), true);
  assert.equal(isAuthUidRewriteUnresolved(none, unknown), true);
  assert.equal(shouldRewriteAuthUid(forced, uuid), false);
  assert.equal(shouldRewriteAuthUid(forced, unknown), false);
});

test('SQL-aware auth.uid() rewrite ignores literals, comments, and other schemas', () => {
  assert.equal(containsAuthUidCall(`DEFAULT 'auth.uid()'`), false);
  assert.equal(containsAuthUidCall('SELECT otherauth.uid()'), false);
  assert.equal(containsAuthUidCall('SELECT uid()'), true);
  assert.equal(containsAuthUidCall('SELECT AUTH . UID ( )'), true);
  assert.equal(rewriteAuthUidCasts(`note text DEFAULT 'auth.uid()'`).sql, `note text DEFAULT 'auth.uid()'`);
  assert.equal(rewriteAuthUidCasts('SELECT otherauth.uid()').sql, 'SELECT otherauth.uid()');
  assert.equal(rewriteAuthUidCasts('SELECT auth.uid() -- auth.uid()\n').sql.includes('auth.uid()::uuid'), true);
  assert.equal(rewriteAuthUidCasts('(auth.uid())::uuid').rewrites.length, 0);
  assert.equal(rewriteAuthUidCasts('auth.uid() /*c*/ ::uuid').rewrites.length, 0);
  assert.equal(rewriteAuthUidCalls('SELECT uid()').sql, 'SELECT auth.uid()::uuid');
  assert.equal(literalContainsRewrittenAuthUid(`DEFAULT 'auth.uid()::uuid'`), true);
  assert.equal(findAuthUidCalls(`CHECK (note <> 'auth.uid()')`).length, 0);
  const fn = `CREATE FUNCTION public.whoami() RETURNS uuid LANGUAGE sql AS $$ SELECT AUTH . UID ( ) $$;`;
  assert.equal(containsAuthUidCall(fn), true);
  assert.equal(rewriteAuthUidCasts(fn).sql.includes('auth.uid()::uuid'), true);
  assert.equal(containsAuthUidCall(`CREATE FUNCTION public.note() RETURNS text LANGUAGE sql AS $$ SELECT 'auth.uid()' $$;`), false);
});

test('FK skip uses verified auth.users.id type rather than AuthKind alone', () => {
  assert.equal(
    shouldSkipAuthUsersUuidFk(DEFAULT_INTROSPECT_PROFILE, {
      status: 'verified',
      targetAuthKind: 'pg-auth',
      authUsersIdType: 'uuid',
    }),
    false,
  );
  assert.equal(
    shouldSkipAuthUsersUuidFk(DEFAULT_INTROSPECT_PROFILE, {
      status: 'verified',
      targetAuthKind: 'supabase-auth',
    }),
    true,
  );
});

test('auth diagnostics redact bcrypt hashes and INSERT payloads', () => {
  const marker = '$2a$10$abcdefghijklmnopqrstuuuuuuuuuuuuuuuuuuuuuuuuuuuuu';
  const sanitized = sanitizeAuthDiagnostic(`duplicate key INSERT INTO auth.users VALUES ('${marker}')`);
  assert.equal(sanitized.includes(marker), false);
  assert.equal(sanitized, 'auth write failed: unique constraint');
});

test('auth diagnostics never persist truncated hashes or long INSERT payloads', () => {
  const prefix = '$2a$10$abcdefghijklmnopqrstuu';
  const truncated = sanitizeAuthDiagnostic(`identity boom ${prefix}`);
  assert.equal(truncated.includes(prefix), false);
  assert.equal(truncated.includes('$2a$'), false);
  assert.equal(truncated, 'auth write failed');

  const marker = 'PAYLOAD_MARKER_AFTER_4000';
  const payload = `${'x'.repeat(4000)}${marker}`;
  const longInsert = sanitizeAuthDiagnostic(`ERROR: INSERT INTO auth.users VALUES ('${payload}')`);
  assert.equal(longInsert.includes(marker), false);
  assert.equal(longInsert.includes('INSERT INTO'), false);
  assert.equal(longInsert, 'auth write failed');
});

test('auth COPY excludes built-in supabase.internal admins', () => {
  const cfg = sqlApiConfig();
  assert.match(authCopyWhereClause('users', cfg, true), /supabase\.internal/);
  assert.match(authCopyWhereClause('identities', cfg, true), /supabase\.internal/);
});

test('parseExactCount rejects empty API mismatch results', () => {
  assert.throws(() => parseExactCount([], 'aud'), /恰好返回一行/);
  assert.throws(() => parseExactCount([{}], 'aud'), /缺少或无法解析的计数/);
  assert.throws(() => parseExactCount([{ n: '' }], 'aud'), /缺少或无法解析的计数/);
  assert.throws(() => parseExactCount([{ n: '   ' }], 'aud'), /缺少或无法解析的计数/);
  assert.equal(parseExactCount([{ n: '0' }], 'aud'), 0);
});

test('quoted auth.uid calls, uid(args), CAST, and nested dollar literals are scanned correctly', () => {
  assert.equal(containsAuthUidCall(`SELECT "auth"."uid"()`), true);
  assert.equal(rewriteAuthUidCasts(`SELECT "auth"."uid"()`).sql, 'SELECT auth.uid()::uuid');
  assert.equal(containsAuthUidCall('SELECT uid(42)'), false);
  assert.equal(rewriteAuthUidCasts('SELECT uid(42)').sql, 'SELECT uid(42)');
  assert.equal(rewriteAuthUidCasts('SELECT CAST(auth.uid() AS text)').sql, 'SELECT CAST(auth.uid() AS text)');
  assert.equal(rewriteAuthUidCasts('SELECT CAST(auth.uid() AS text)').rewrites.length, 0);
  assert.equal(rewriteAuthUidCasts('SELECT auth.uid() AS id').sql, 'SELECT auth.uid()::uuid AS id');
  assert.equal(containsAuthUidCall('SELECT $$ auth.uid() $$'), false);
  const nested = `CREATE FUNCTION public.f() RETURNS text LANGUAGE sql AS $fn$ SELECT $$ auth.uid() $$ $fn$;`;
  assert.equal(containsAuthUidCall(nested), false);
  assert.equal(rewriteAuthUidCasts(nested).sql, nested);
  assert.equal(rewriteAuthUidCasts(`DEFAULT 'auth.uid()::uuid'`).sql, `DEFAULT 'auth.uid()::uuid'`);
});

test('named dollar-quote tags do not hide or rewrite auth.uid() calls', () => {
  const hidden = `SELECT CASE WHEN length($label$it's$label$)>0 THEN auth.uid() END`;
  assert.equal(containsAuthUidCall(hidden), true);
  const literal = `SELECT $label$ auth.uid() $label$`;
  assert.equal(containsAuthUidCall(literal), false);
  assert.equal(rewriteAuthUidCasts(literal).sql, literal);
  const body = `CREATE FUNCTION public.f() RETURNS uuid LANGUAGE sql AS $fn$ SELECT CASE WHEN length($label$it's$label$)>0 THEN auth.uid() END $fn$;`;
  assert.equal(containsAuthUidCall(body), true);
});

test('mixed uuid/text auth.uid() projections do not false-fail rewrite verify', () => {
  assert.equal(
    targetAuthUidRewriteIncomplete(
      'SELECT auth.uid() AS owner, auth.uid()::text AS casted',
      'SELECT auth.uid()::uuid AS owner, auth.uid() AS casted',
    ),
    false,
  );
  assert.equal(
    targetAuthUidRewriteIncomplete(
      'SELECT auth.uid() AS owner, auth.uid()::text AS casted',
      'SELECT auth.uid() AS owner, auth.uid() AS casted',
    ),
    true,
  );
});

test('FK parser distinguishes auth.users references from unrelated tables', () => {
  const expected = parseForeignKeyRef(
    'ALTER TABLE public.todos ADD CONSTRAINT todos_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES auth.users(id);',
  );
  const unrelated = parseForeignKeyRef('FOREIGN KEY (owner_id) REFERENCES public.unrelated(id)');
  assert.equal(expected?.refSchema, 'auth');
  assert.equal(expected?.refTable, 'users');
  assert.equal(unrelated?.refTable, 'unrelated');
});

test('Local Supabase inventory assertion requires targetProbe', () => {
  const script = readFileSync(new URL('../scripts/run-local-supabase-probe.mjs', import.meta.url), 'utf8');
  assert.match(script, /inventory\.preflight\.targetProbe/);
  assert.match(script, /inventory preflight must include targetProbe/);
});

test('introspect blocks unresolved uid() calls even when rewrite is forced', async () => {
  const client = {
    async query(sql: string) {
      if (sql.includes('SET search_path')) return { rows: [] };
      if (sql.includes('FROM pg_namespace ORDER BY nspname')) return { rows: [{ nspname: 'public' }] };
      if (sql.includes('FROM pg_extension')) return { rows: [] };
      if (sql.includes("pubname = 'supabase_realtime'")) return { rows: [] };
      if (sql.includes("to_regclass('cron.job')")) return { rows: [{ exists: false }] };
      if (sql.includes("to_regclass('supabase_functions.hooks')")) return { rows: [{ exists: false }] };
      if (sql.includes('FROM pg_class c JOIN pg_namespace n') && sql.includes('AND NOT c.relispartition')) {
        return {
          rows: [{ oid: 1, nspname: 'public', relname: 'docs', relkind: 'r', relispartition: false, reltuples: 1 }],
        };
      }
      if (sql.includes('FROM pg_attribute a LEFT JOIN pg_attrdef')) {
        return {
          rows: [
            {
              attrelid: 1,
              attname: 'owner_id',
              type: 'uuid',
              attnotnull: false,
              attidentity: '',
              attgenerated: '',
              default_expr: 'uid()',
            },
          ],
        };
      }
      return { rows: [] };
    },
  } as unknown as PgClient;
  const plan = await introspectSchema(client, {
    profile: { ...DEFAULT_INTROSPECT_PROFILE, rewriteAuthUid: true },
    targetProbe: { status: 'verified', channel: 'direct', targetAuthKind: 'unknown', authUidReturnType: 'integer' },
  });
  assert.equal(plan.gaps.some((gap) => gap.category === 'auth-uid-unknown' && gap.blocking), true);
  assert.equal(plan.rewrites.length, 0);
});

test('composite auth.users FK that includes id is skipped unless target id is uuid', async () => {
  const client = {
    async query(sql: string) {
      if (sql.includes('SET search_path')) return { rows: [] };
      if (sql.includes('FROM pg_namespace ORDER BY nspname')) return { rows: [{ nspname: 'public' }] };
      if (sql.includes('FROM pg_extension')) return { rows: [] };
      if (sql.includes("pubname = 'supabase_realtime'")) return { rows: [] };
      if (sql.includes("to_regclass('cron.job')")) return { rows: [{ exists: false }] };
      if (sql.includes("to_regclass('supabase_functions.hooks')")) return { rows: [{ exists: false }] };
      if (sql.includes('FROM pg_class c JOIN pg_namespace n') && sql.includes('AND NOT c.relispartition')) {
        return {
          rows: [{ oid: 1, nspname: 'public', relname: 'docs', relkind: 'r', relispartition: false, reltuples: 1 }],
        };
      }
      if (sql.includes('FROM pg_attribute a LEFT JOIN pg_attrdef')) {
        return {
          rows: [
            {
              attrelid: 1,
              attname: 'owner_id',
              type: 'uuid',
              attnotnull: false,
              attidentity: '',
              attgenerated: '',
              default_expr: null,
            },
          ],
        };
      }
      if (sql.includes('FROM pg_constraint con')) {
        return {
          rows: [
            {
              oid: 9,
              connamespace: 1,
              nspname: 'public',
              relname: 'docs',
              conname: 'docs_owner_fkey',
              contype: 'f',
              def: 'FOREIGN KEY (email, owner_id) REFERENCES auth.users(email, id)',
              ref_schema: 'auth',
              ref_table: 'users',
              ref_columns: ['email', 'id'],
            },
            {
              oid: 10,
              connamespace: 1,
              nspname: 'public',
              relname: 'docs',
              conname: 'docs_other_fkey',
              contype: 'f',
              def: 'FOREIGN KEY (email) REFERENCES auth.users(email)',
              ref_schema: 'auth',
              ref_table: 'users',
              ref_columns: ['email'],
            },
          ],
        };
      }
      return { rows: [] };
    },
  } as unknown as PgClient;
  const plan = await introspectSchema(client, {
    targetProbe: {
      status: 'verified',
      channel: 'direct',
      targetAuthKind: 'pg-auth',
      authUidReturnType: 'text',
      authUsersIdType: 'character varying(64)',
    },
  });
  assert.equal(plan.objects.some((object) => object.name === 'docs.docs_owner_fkey'), false);
  assert.equal(plan.objects.some((object) => object.name === 'docs.docs_other_fkey'), true);
});

test('direct connect fallback probes SQL API instead of reopening PostgreSQL', async (t) => {
  const admin = await tryAdmin();
  if (!admin) {
    t.skip('连接不到 PG_TEST_URL，跳过');
    return;
  }
  const targetDb = `cb_audit_tgt_${Date.now().toString(36)}`;
  const dir = mkdtempSync(join(tmpdir(), 'cb-audit-fallback-'));
  t.after(async () => {
    await admin.query(`DROP DATABASE IF EXISTS ${targetDb} WITH (FORCE)`);
    await admin.end();
    rmSync(dir, { recursive: true, force: true });
  });
  await recreateDatabase(admin, targetDb);
  process.env.TEST_AUDIT_TARGET_DB_URL = dbUrl(targetDb);
  const configPath = join(dir, 'unit.yaml');
  writeFileSync(
    configPath,
    `id: fallback
source:
  provider: supabase
  apiUrl: http://127.0.0.1:54321
  serviceRoleKey: test-service-role-key
  databaseUrl: postgres://src
target:
  envId: env
  region: ap-shanghai
  databaseUrlEnv: TEST_AUDIT_TARGET_DB_URL
  auth:
    secretId: id
    secretKey: key
    cli: false
preflight:
  checkSourceApi: false
modules:
  schema:
    enabled: true
  storage:
    enabled: false
  functions:
    enabled: false
`,
  );
  const cfg = loadConfig(configPath);
  const actions: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const action = (init?.headers as Record<string, string> | undefined)?.['X-TC-Action'] ?? 'unknown';
    actions.push(action);
    if (action === 'ExecutePGSql') {
      const payload = typeof init?.body === 'string' ? (JSON.parse(init.body) as { Sql?: string }) : {};
      const sql = payload.Sql ?? '';
      const rows = sql.includes('pg_typeof(auth.uid())')
        ? [{ uid_type: 'uuid' }]
        : sql.includes('FROM pg_attribute a')
          ? [{ id_type: 'uuid' }]
          : sql.includes('FROM pg_roles')
            ? [{ rolname: 'authenticated' }]
            : [];
      return Response.json({
        Response: {
          Columns: rows[0] ? Object.keys(rows[0]) : [],
          Rows: rows.map((row) => JSON.stringify(row)),
        },
      });
    }
    return Response.json({ Response: {} });
  }) as typeof fetch;
  try {
    const probe = await probeConfiguredTarget(cfg, {
      targetRaw: null,
      writeChannel: 'sql-api',
      allowDirectReconnect: false,
    });
    assert.equal(probe.channel, 'sql-api');
    assert.equal(actions.includes('ExecutePGSql'), true);
    assert.equal(probe.status === 'verified' || probe.status === 'unverifiable', true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

async function withPgPair(
  t: { after: (fn: () => Promise<void> | void) => void; skip: (msg: string) => void },
  targetSql: string,
  extraSourceSql = '',
  sourceSearchPath?: string,
): Promise<{ sourceDb: string; targetDb: string; workDir: string } | null> {
  const admin = await tryAdmin();
  if (!admin) {
    t.skip('连接不到 PG_TEST_URL，跳过');
    return null;
  }
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const sourceDb = `cb_audit_src_${suffix}`;
  const targetDb = `cb_audit_tgt_${suffix}`;
  const workDir = mkdtempSync(join(tmpdir(), 'cb-audit-pg-'));
  t.after(async () => {
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${sourceDb} WITH (FORCE)`);
      await admin.query(`DROP DATABASE IF EXISTS ${targetDb} WITH (FORCE)`);
    } finally {
      await admin.end();
      rmSync(workDir, { recursive: true, force: true });
    }
  });
  await ensureCloudBaseRoles(admin);
  await recreateDatabase(admin, sourceDb);
  await recreateDatabase(admin, targetDb);
  if (sourceSearchPath) {
    await admin.query(`ALTER DATABASE ${sourceDb} SET search_path TO ${sourceSearchPath}`);
  }
  const pg = (await import('pg')).default;
  const source = new pg.Client({ connectionString: dbUrl(sourceDb) });
  await source.connect();
  try {
    await source.query(SOURCE_SCHEMA_SQL);
    if (extraSourceSql) await source.query(extraSourceSql);
  } finally {
    await source.end();
  }
  const target = new pg.Client({ connectionString: dbUrl(targetDb) });
  await target.connect();
  try {
    await target.query(targetSql);
  } finally {
    await target.end();
  }
  return { sourceDb, targetDb, workDir };
}

function writeUnitConfig(workDir: string): string {
  const configPath = join(workDir, 'unit.yaml');
  writeFileSync(
    configPath,
    `id: audit-pg
source:
  apiUrl: http://127.0.0.1:54321
  serviceRoleKey: test-service-role-key
  databaseUrlEnv: TEST_AUDIT_SOURCE_DB_URL
target:
  envId: env-test
  region: ap-shanghai
  databaseUrlEnv: TEST_AUDIT_TARGET_DB_URL
  auth:
    cli: false
preflight:
  checkSourceApi: false
modules:
  schema:
    enabled: true
  data:
    enabled: true
    transport: copy
    fastLoad: true
  auth:
    enabled: true
  functions:
    enabled: false
state:
  path: ./state.sqlite
report:
  path: ./report.json
`,
  );
  return configPath;
}

test('live unsupported auth.uid() types fail closed with zero auth writes', async (t) => {
  for (const ret of ['varchar', 'uuid[]', 'integer'] as const) {
    const pair = await withPgPair(
      t,
      `CREATE SCHEMA auth;
       CREATE FUNCTION auth.uid() RETURNS ${ret} LANGUAGE sql STABLE AS $$ SELECT NULL::${ret} $$;
       CREATE TABLE auth.users (id uuid PRIMARY KEY, aud text, email text, encrypted_password text);
       CREATE TABLE auth.identities (id uuid PRIMARY KEY, user_id uuid, provider text, provider_id text, identity_data jsonb);`,
    );
    if (!pair) return;
    process.env.TEST_AUDIT_SOURCE_DB_URL = dbUrl(pair.sourceDb);
    process.env.TEST_AUDIT_TARGET_DB_URL = dbUrl(pair.targetDb);
    const cfg = loadConfig(writeUnitConfig(pair.workDir));
    const report = await runMigrate(cfg, { modules: ['schema', 'auth'] });
    assert.notEqual(report.status, 'success', `${ret} target must not succeed`);
    const pg = (await import('pg')).default;
    const target = new pg.Client({ connectionString: dbUrl(pair.targetDb) });
    await target.connect();
    try {
      const n = await target.query<{ n: string }>('SELECT count(*)::text AS n FROM auth.users');
      assert.equal(n.rows[0].n, '0', `${ret} probe must not write auth.users`);
    } finally {
      await target.end();
    }
  }
});

test('search_path uid() calls and string literals are handled without corrupting data', async (t) => {
  const pair = await withPgPair(
    t,
    TARGET_SCHEMA_SQL,
    `CREATE TABLE public.notes (id int PRIMARY KEY, body text DEFAULT 'auth.uid()');
     CREATE VIEW public.note_view AS SELECT id, body FROM public.notes WHERE body = 'auth.uid()';`,
    'public, auth',
  );
  if (!pair) return;
  process.env.TEST_AUDIT_SOURCE_DB_URL = dbUrl(pair.sourceDb);
  process.env.TEST_AUDIT_TARGET_DB_URL = dbUrl(pair.targetDb);
  const cfg = loadConfig(writeUnitConfig(pair.workDir));
  const inventory = await runInventory(cfg);
  const notes = inventory.plan.objects.find((object) => object.key === 'table:public.notes');
  assert.ok(notes?.sql.includes(`DEFAULT 'auth.uid()'`), 'string literal default must stay uncast');
  const report = await runMigrate(cfg, { modules: ['schema', 'data', 'auth'] });
  assert.equal(report.status, 'success', JSON.stringify(report.failures, null, 2));
});

test('fastLoad false copies auth users before business tables that reference them', async (t) => {
  const pair = await withPgPair(t, TARGET_SUPABASE_AUTH_SCHEMA_SQL);
  if (!pair) return;
  process.env.TEST_AUDIT_SOURCE_DB_URL = dbUrl(pair.sourceDb);
  process.env.TEST_AUDIT_TARGET_DB_URL = dbUrl(pair.targetDb);
  const configPath = writeUnitConfig(pair.workDir);
  const yaml = readFileSync(configPath, 'utf8').replace('fastLoad: true', 'fastLoad: false');
  writeFileSync(configPath, yaml);
  const cfg = loadConfig(configPath);
  const report = await runMigrate(cfg, { modules: ['schema', 'data', 'auth'] });
  assert.equal(report.status, 'success', JSON.stringify(report.failures, null, 2));
});

test('auth identities failure rolls back users and sanitizes password hashes', async (t) => {
  const pair = await withPgPair(t, TARGET_SUPABASE_AUTH_SCHEMA_SQL);
  if (!pair) return;
  const pg = (await import('pg')).default;
  const target = new pg.Client({ connectionString: dbUrl(pair.targetDb) });
  await target.connect();
  try {
    await target.query(`
      CREATE FUNCTION auth.fail_identities() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'identity boom %', NEW.identity_data;
      END $$;
      CREATE TRIGGER fail_identities BEFORE INSERT ON auth.identities
      FOR EACH ROW EXECUTE FUNCTION auth.fail_identities();
    `);
  } finally {
    await target.end();
  }
  process.env.TEST_AUDIT_SOURCE_DB_URL = dbUrl(pair.sourceDb);
  process.env.TEST_AUDIT_TARGET_DB_URL = dbUrl(pair.targetDb);
  const cfg = loadConfig(writeUnitConfig(pair.workDir));
  const report = await runMigrate(cfg, { modules: ['auth'] });
  assert.equal(report.status === 'failed' || report.status === 'partial', true);
  const leaked = JSON.stringify(report);
  assert.equal(leaked.includes('$2a$10$abcdefghijklmnopqrstuu'), false);
  const check = new pg.Client({ connectionString: dbUrl(pair.targetDb) });
  await check.connect();
  try {
    const users = await check.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM auth.users WHERE email NOT LIKE '%supabase.internal'`,
    );
    assert.equal(users.rows[0].n, '0', 'failed identities copy must roll back users');
  } finally {
    await check.end();
  }
  const state = readFileSync(join(pair.workDir, 'state.sqlite'));
  assert.equal(state.includes(Buffer.from('$2a$10$abcdefghijklmnopqrstuu')), false);
});

test('direct and SQL API auth checkpoints share the same object keys', () => {
  assert.equal(authObjectKey('users'), 'auth:auth.users');
  assert.equal(authObjectKey('identities'), 'auth:auth.identities');
});

test('forced authUidCast uuid still blocks integer targets with zero writes', async (t) => {
  const pair = await withPgPair(
    t,
    `CREATE SCHEMA auth;
     CREATE FUNCTION auth.uid() RETURNS integer LANGUAGE sql STABLE AS $$ SELECT NULL::integer $$;
     CREATE TABLE auth.users (id uuid PRIMARY KEY, aud text, email text, encrypted_password text);
     CREATE TABLE auth.identities (id uuid PRIMARY KEY, user_id uuid, provider text, provider_id text, identity_data jsonb);`,
  );
  if (!pair) return;
  process.env.TEST_AUDIT_SOURCE_DB_URL = dbUrl(pair.sourceDb);
  process.env.TEST_AUDIT_TARGET_DB_URL = dbUrl(pair.targetDb);
  const configPath = writeUnitConfig(pair.workDir);
  writeFileSync(
    configPath,
    readFileSync(configPath, 'utf8').replace(
      'schema:\n    enabled: true',
      'schema:\n    enabled: true\n    authUidCast: uuid',
    ),
  );
  const cfg = loadConfig(configPath);
  const report = await runMigrate(cfg, { modules: ['schema', 'auth'] });
  assert.notEqual(report.status, 'success');
  const pg = (await import('pg')).default;
  const target = new pg.Client({ connectionString: dbUrl(pair.targetDb) });
  await target.connect();
  try {
    const n = await target.query<{ n: string }>('SELECT count(*)::text AS n FROM auth.users');
    assert.equal(n.rows[0].n, '0');
  } finally {
    await target.end();
  }
});

test('function body AUTH.UID() on integer target is detected and blocks writes', async (t) => {
  const pair = await withPgPair(
    t,
    `CREATE SCHEMA auth;
     CREATE FUNCTION auth.uid() RETURNS integer LANGUAGE sql STABLE AS $$ SELECT NULL::integer $$;
     CREATE TABLE auth.users (id uuid PRIMARY KEY, aud text, email text, encrypted_password text);
     CREATE TABLE auth.identities (id uuid PRIMARY KEY, user_id uuid, provider text, provider_id text, identity_data jsonb);`,
    `CREATE FUNCTION public.whoami() RETURNS uuid LANGUAGE sql AS $$ SELECT AUTH . UID ( ) $$;`,
  );
  if (!pair) return;
  process.env.TEST_AUDIT_SOURCE_DB_URL = dbUrl(pair.sourceDb);
  process.env.TEST_AUDIT_TARGET_DB_URL = dbUrl(pair.targetDb);
  const cfg = loadConfig(writeUnitConfig(pair.workDir));
  const report = await runMigrate(cfg, { modules: ['schema', 'auth'] });
  assert.notEqual(report.status, 'success');
  const pg = (await import('pg')).default;
  const target = new pg.Client({ connectionString: dbUrl(pair.targetDb) });
  await target.connect();
  try {
    const n = await target.query<{ n: string }>('SELECT count(*)::text AS n FROM auth.users');
    assert.equal(n.rows[0].n, '0');
  } finally {
    await target.end();
  }
});

test('verify fails when target auth.users is missing aud', async (t) => {
  const pair = await withPgPair(t, `${TARGET_SUPABASE_AUTH_SCHEMA_SQL}\nALTER TABLE auth.users DROP COLUMN aud;`);
  if (!pair) return;
  process.env.TEST_AUDIT_SOURCE_DB_URL = dbUrl(pair.sourceDb);
  process.env.TEST_AUDIT_TARGET_DB_URL = dbUrl(pair.targetDb);
  const cfg = loadConfig(writeUnitConfig(pair.workDir));
  const report = await runMigrate(cfg, { modules: ['schema', 'data', 'auth'] });
  assert.equal(report.status, 'success', JSON.stringify(report.failures, null, 2));
  const verify = await runVerify(cfg, ['auth']);
  assert.equal(verify.passed, false);
  assert.equal(verify.items.some((item) => item.check === 'auth.users aud' && item.passed === false), true);
});

test('verify fails after the V4 auth.users foreign key is dropped', async (t) => {
  const pair = await withPgPair(t, TARGET_SUPABASE_AUTH_SCHEMA_SQL);
  if (!pair) return;
  process.env.TEST_AUDIT_SOURCE_DB_URL = dbUrl(pair.sourceDb);
  process.env.TEST_AUDIT_TARGET_DB_URL = dbUrl(pair.targetDb);
  const cfg = loadConfig(writeUnitConfig(pair.workDir));
  const report = await runMigrate(cfg, { modules: ['schema', 'data', 'auth'] });
  assert.equal(report.status, 'success', JSON.stringify(report.failures, null, 2));
  const pg = (await import('pg')).default;
  const target = new pg.Client({ connectionString: dbUrl(pair.targetDb) });
  await target.connect();
  try {
    const fk = await target.query<{ conname: string }>(
      `SELECT con.conname
         FROM pg_constraint con
         JOIN pg_class c ON c.oid = con.conrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'todos' AND con.contype = 'f'`,
    );
    assert.ok(fk.rows[0]?.conname, 'V4 migrate must install todos FK');
    await target.query(`ALTER TABLE public.todos DROP CONSTRAINT ${fk.rows[0].conname}`);
  } finally {
    await target.end();
  }
  const verify = await runVerify(cfg, ['schema']);
  assert.equal(verify.passed, false);
  assert.equal(
    verify.items.some((item) => item.check.includes('diff') && item.passed === false),
    true,
  );
});

test('successful auth COPY does not drop pre-existing public staging-named tables', async (t) => {
  const pair = await withPgPair(t, TARGET_SUPABASE_AUTH_SCHEMA_SQL);
  if (!pair) return;
  const pg = (await import('pg')).default;
  const target = new pg.Client({ connectionString: dbUrl(pair.targetDb) });
  await target.connect();
  try {
    await target.query(`
      CREATE TABLE public.cb_mig_auth_users (id int PRIMARY KEY, note text);
      INSERT INTO public.cb_mig_auth_users VALUES (1, 'keep-users');
      CREATE TABLE public.cb_mig_auth_identities (id int PRIMARY KEY, note text);
      INSERT INTO public.cb_mig_auth_identities VALUES (1, 'keep-identities');
    `);
  } finally {
    await target.end();
  }
  process.env.TEST_AUDIT_SOURCE_DB_URL = dbUrl(pair.sourceDb);
  process.env.TEST_AUDIT_TARGET_DB_URL = dbUrl(pair.targetDb);
  const cfg = loadConfig(writeUnitConfig(pair.workDir));
  const report = await runMigrate(cfg, { modules: ['auth'] });
  assert.equal(report.status, 'success', JSON.stringify(report.failures, null, 2));
  const check = new pg.Client({ connectionString: dbUrl(pair.targetDb) });
  await check.connect();
  try {
    const users = await check.query<{ n: string; note: string }>(
      `SELECT count(*)::text AS n, min(note) AS note FROM public.cb_mig_auth_users`,
    );
    const identities = await check.query<{ n: string; note: string }>(
      `SELECT count(*)::text AS n, min(note) AS note FROM public.cb_mig_auth_identities`,
    );
    assert.equal(users.rows[0]?.n, '1');
    assert.equal(users.rows[0]?.note, 'keep-users');
    assert.equal(identities.rows[0]?.n, '1');
    assert.equal(identities.rows[0]?.note, 'keep-identities');
    const migrated = await check.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM auth.users WHERE email NOT LIKE '%supabase.internal'`,
    );
    assert.notEqual(migrated.rows[0]?.n, '0');
  } finally {
    await check.end();
  }
});

test('quoted auth.uid() and domain DEFAULT block writes on incompatible targets', async (t) => {
  for (const extra of [
    `CREATE FUNCTION public.quoted_whoami() RETURNS uuid LANGUAGE sql AS $$ SELECT "auth"."uid"() $$;`,
    `CREATE DOMAIN public.current_uid AS uuid DEFAULT auth.uid();`,
  ]) {
    const pair = await withPgPair(
      t,
      `CREATE SCHEMA auth;
       CREATE FUNCTION auth.uid() RETURNS integer LANGUAGE sql STABLE AS $$ SELECT NULL::integer $$;
       CREATE TABLE auth.users (id uuid PRIMARY KEY, aud text, email text, encrypted_password text);
       CREATE TABLE auth.identities (id uuid PRIMARY KEY, user_id uuid, provider text, provider_id text, identity_data jsonb);`,
      extra,
    );
    if (!pair) return;
    process.env.TEST_AUDIT_SOURCE_DB_URL = dbUrl(pair.sourceDb);
    process.env.TEST_AUDIT_TARGET_DB_URL = dbUrl(pair.targetDb);
    const cfg = loadConfig(writeUnitConfig(pair.workDir));
    const report = await runMigrate(cfg, { modules: ['schema', 'auth'] });
    assert.notEqual(report.status, 'success', extra);
    const pg = (await import('pg')).default;
    const target = new pg.Client({ connectionString: dbUrl(pair.targetDb) });
    await target.connect();
    try {
      const n = await target.query<{ n: string }>('SELECT count(*)::text AS n FROM auth.users');
      assert.equal(n.rows[0].n, '0', extra);
    } finally {
      await target.end();
    }
  }
});

test('nested dollar-quoted auth.uid() literals survive pg-auth rewrite', async (t) => {
  const pair = await withPgPair(
    t,
    TARGET_SCHEMA_SQL,
    `CREATE FUNCTION public.literal_uid() RETURNS text LANGUAGE sql AS $fn$ SELECT $$ auth.uid() $$ $fn$;`,
  );
  if (!pair) return;
  process.env.TEST_AUDIT_SOURCE_DB_URL = dbUrl(pair.sourceDb);
  process.env.TEST_AUDIT_TARGET_DB_URL = dbUrl(pair.targetDb);
  const cfg = loadConfig(writeUnitConfig(pair.workDir));
  const report = await runMigrate(cfg, { modules: ['schema', 'auth'] });
  assert.equal(report.status, 'success', JSON.stringify(report.failures, null, 2));
  const pg = (await import('pg')).default;
  const source = new pg.Client({ connectionString: dbUrl(pair.sourceDb) });
  const target = new pg.Client({ connectionString: dbUrl(pair.targetDb) });
  await source.connect();
  await target.connect();
  try {
    const src = await source.query<{ v: string }>('SELECT public.literal_uid() AS v');
    const tgt = await target.query<{ v: string }>('SELECT public.literal_uid() AS v');
    assert.equal(src.rows[0]?.v, ' auth.uid() ');
    assert.equal(tgt.rows[0]?.v, src.rows[0]?.v);
    const def = await target.query<{ d: string }>(`SELECT pg_get_functiondef('public.literal_uid()'::regprocedure) AS d`);
    assert.equal(def.rows[0]?.d.includes('auth.uid()::uuid'), false);
  } finally {
    await source.end();
    await target.end();
  }
  const verify = await runVerify(cfg, ['schema']);
  assert.equal(
    verify.items.some((item) => item.check === 'auth.uid() 表达式校验' && item.passed === false),
    false,
    JSON.stringify(verify.items, null, 2),
  );
});

test('auth trigger echoing a truncated hash is not persisted', async (t) => {
  const pair = await withPgPair(t, TARGET_SUPABASE_AUTH_SCHEMA_SQL);
  if (!pair) return;
  const pg = (await import('pg')).default;
  const target = new pg.Client({ connectionString: dbUrl(pair.targetDb) });
  await target.connect();
  try {
    await target.query(`
      CREATE FUNCTION auth.leak_hash() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'hash %', left(NEW.encrypted_password, 36);
      END $$;
      CREATE TRIGGER leak_hash BEFORE INSERT ON auth.users
      FOR EACH ROW EXECUTE FUNCTION auth.leak_hash();
    `);
  } finally {
    await target.end();
  }
  process.env.TEST_AUDIT_SOURCE_DB_URL = dbUrl(pair.sourceDb);
  process.env.TEST_AUDIT_TARGET_DB_URL = dbUrl(pair.targetDb);
  const cfg = loadConfig(writeUnitConfig(pair.workDir));
  const report = await runMigrate(cfg, { modules: ['auth'] });
  assert.equal(report.status === 'failed' || report.status === 'partial', true);
  const leaked = JSON.stringify(report);
  assert.equal(leaked.includes('$2a$10$abcdefghijklmnopqrstuu'), false);
  const state = readFileSync(join(pair.workDir, 'state.sqlite'));
  assert.equal(state.includes(Buffer.from('$2a$10$abcdefghijklmnopqrstuu')), false);
});

test('verify fails when a dropped FK is replaced by a same-name CHECK', async (t) => {
  const pair = await withPgPair(t, TARGET_SUPABASE_AUTH_SCHEMA_SQL);
  if (!pair) return;
  process.env.TEST_AUDIT_SOURCE_DB_URL = dbUrl(pair.sourceDb);
  process.env.TEST_AUDIT_TARGET_DB_URL = dbUrl(pair.targetDb);
  const cfg = loadConfig(writeUnitConfig(pair.workDir));
  const report = await runMigrate(cfg, { modules: ['schema', 'data', 'auth'] });
  assert.equal(report.status, 'success', JSON.stringify(report.failures, null, 2));
  const pg = (await import('pg')).default;
  const target = new pg.Client({ connectionString: dbUrl(pair.targetDb) });
  await target.connect();
  try {
    const fk = await target.query<{ conname: string }>(
      `SELECT con.conname
         FROM pg_constraint con
         JOIN pg_class c ON c.oid = con.conrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'todos' AND con.contype = 'f'`,
    );
    assert.ok(fk.rows[0]?.conname, 'V4 migrate must install todos FK');
    await target.query(`ALTER TABLE public.todos DROP CONSTRAINT ${fk.rows[0].conname}`);
    await target.query(
      `ALTER TABLE public.todos ADD CONSTRAINT ${fk.rows[0].conname} CHECK (true)`,
    );
  } finally {
    await target.end();
  }
  const verify = await runVerify(cfg, ['schema']);
  assert.equal(verify.passed, false);
  assert.equal(
    verify.items.some((item) => item.check === '外键清单 diff' && item.passed === false),
    true,
  );
});

test('named dollar-quote apostrophes still gate unknown auth.uid() targets', async (t) => {
  const pair = await withPgPair(
    t,
    `CREATE SCHEMA auth;
     CREATE FUNCTION auth.uid() RETURNS integer LANGUAGE sql STABLE AS $$ SELECT NULL::integer $$;
     CREATE TABLE auth.users (id uuid PRIMARY KEY, aud text, email text, encrypted_password text);
     CREATE TABLE auth.identities (id uuid PRIMARY KEY, user_id uuid, provider text, provider_id text, identity_data jsonb);`,
    `CREATE FUNCTION public.hidden_uid() RETURNS uuid LANGUAGE sql AS $fn$
       SELECT CASE WHEN length($label$it's$label$)>0 THEN auth.uid() END
     $fn$;`,
  );
  if (!pair) return;
  process.env.TEST_AUDIT_SOURCE_DB_URL = dbUrl(pair.sourceDb);
  process.env.TEST_AUDIT_TARGET_DB_URL = dbUrl(pair.targetDb);
  const cfg = loadConfig(writeUnitConfig(pair.workDir));
  const report = await runMigrate(cfg, { modules: ['schema', 'auth'] });
  assert.notEqual(report.status, 'success');
  const pg = (await import('pg')).default;
  const target = new pg.Client({ connectionString: dbUrl(pair.targetDb) });
  await target.connect();
  try {
    const n = await target.query<{ n: string }>('SELECT count(*)::text AS n FROM auth.users');
    assert.equal(n.rows[0].n, '0');
  } finally {
    await target.end();
  }
});

test('named dollar-quote literals survive pg-auth rewrite', async (t) => {
  const pair = await withPgPair(
    t,
    TARGET_SCHEMA_SQL,
    `CREATE FUNCTION public.tagged_literal_uid() RETURNS text LANGUAGE sql AS $fn$
       SELECT $label$ auth.uid() $label$
     $fn$;`,
  );
  if (!pair) return;
  process.env.TEST_AUDIT_SOURCE_DB_URL = dbUrl(pair.sourceDb);
  process.env.TEST_AUDIT_TARGET_DB_URL = dbUrl(pair.targetDb);
  const cfg = loadConfig(writeUnitConfig(pair.workDir));
  const report = await runMigrate(cfg, { modules: ['schema', 'auth'] });
  assert.equal(report.status, 'success', JSON.stringify(report.failures, null, 2));
  const pg = (await import('pg')).default;
  const source = new pg.Client({ connectionString: dbUrl(pair.sourceDb) });
  const target = new pg.Client({ connectionString: dbUrl(pair.targetDb) });
  await source.connect();
  await target.connect();
  try {
    const src = await source.query<{ v: string }>('SELECT public.tagged_literal_uid() AS v');
    const tgt = await target.query<{ v: string }>('SELECT public.tagged_literal_uid() AS v');
    assert.equal(src.rows[0]?.v, ' auth.uid() ');
    assert.equal(tgt.rows[0]?.v, src.rows[0]?.v);
  } finally {
    await source.end();
    await target.end();
  }
  const verify = await runVerify(cfg, ['schema']);
  const expr = verify.items.find((item) => item.check === 'auth.uid() 表达式校验');
  assert.equal(expr?.passed, true, JSON.stringify(verify.items, null, 2));
});

test('verify accepts mixed uuid and text auth.uid() projections', async (t) => {
  const pair = await withPgPair(
    t,
    TARGET_SCHEMA_SQL,
    `CREATE VIEW public.uid_mixed AS SELECT auth.uid() AS owner, auth.uid()::text AS casted;`,
  );
  if (!pair) return;
  process.env.TEST_AUDIT_SOURCE_DB_URL = dbUrl(pair.sourceDb);
  process.env.TEST_AUDIT_TARGET_DB_URL = dbUrl(pair.targetDb);
  const cfg = loadConfig(writeUnitConfig(pair.workDir));
  const report = await runMigrate(cfg, { modules: ['schema', 'auth'] });
  assert.equal(report.status, 'success', JSON.stringify(report.failures, null, 2));
  const verify = await runVerify(cfg, ['schema']);
  const expr = verify.items.find((item) => item.check === 'auth.uid() 表达式校验');
  assert.equal(expr?.passed, true, JSON.stringify(verify.items, null, 2));
});

test('verify fails when a same-name FK points at an unrelated table', async (t) => {
  const pair = await withPgPair(t, TARGET_SUPABASE_AUTH_SCHEMA_SQL);
  if (!pair) return;
  process.env.TEST_AUDIT_SOURCE_DB_URL = dbUrl(pair.sourceDb);
  process.env.TEST_AUDIT_TARGET_DB_URL = dbUrl(pair.targetDb);
  const cfg = loadConfig(writeUnitConfig(pair.workDir));
  const report = await runMigrate(cfg, { modules: ['schema', 'data', 'auth'] });
  assert.equal(report.status, 'success', JSON.stringify(report.failures, null, 2));
  const pg = (await import('pg')).default;
  const target = new pg.Client({ connectionString: dbUrl(pair.targetDb) });
  await target.connect();
  try {
    const fk = await target.query<{ conname: string }>(
      `SELECT con.conname
         FROM pg_constraint con
         JOIN pg_class c ON c.oid = con.conrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'todos' AND con.contype = 'f'`,
    );
    assert.ok(fk.rows[0]?.conname, 'V4 migrate must install todos FK');
    await target.query(`ALTER TABLE public.todos DROP CONSTRAINT ${fk.rows[0].conname}`);
    await target.query(`CREATE TABLE public.unrelated (id uuid PRIMARY KEY)`);
    await target.query(`INSERT INTO public.unrelated(id) SELECT DISTINCT owner_id FROM public.todos`);
    await target.query(
      `ALTER TABLE public.todos ADD CONSTRAINT ${fk.rows[0].conname} FOREIGN KEY (owner_id) REFERENCES public.unrelated(id)`,
    );
  } finally {
    await target.end();
  }
  const verify = await runVerify(cfg, ['schema']);
  assert.equal(verify.passed, false);
  assert.equal(
    verify.items.some((item) => item.check === '外键清单 diff' && item.passed === false),
    true,
  );
});

test('verify accepts legitimate auth.uid() literals and text deparse', async (t) => {
  const pair = await withPgPair(
    t,
    TARGET_SCHEMA_SQL,
    `CREATE TABLE public.uid_notes (id int PRIMARY KEY, body text DEFAULT 'auth.uid()::uuid');
     CREATE VIEW public.uid_text AS SELECT auth.uid()::text AS uid;`,
  );
  if (!pair) return;
  process.env.TEST_AUDIT_SOURCE_DB_URL = dbUrl(pair.sourceDb);
  process.env.TEST_AUDIT_TARGET_DB_URL = dbUrl(pair.targetDb);
  const cfg = loadConfig(writeUnitConfig(pair.workDir));
  const report = await runMigrate(cfg, { modules: ['schema', 'auth'] });
  assert.equal(report.status, 'success', JSON.stringify(report.failures, null, 2));
  const verify = await runVerify(cfg, ['schema']);
  const expr = verify.items.find((item) => item.check === 'auth.uid() 表达式校验');
  assert.equal(expr?.passed, true, JSON.stringify(verify.items, null, 2));
});

test('SQL API auth retry migrates every user after a no-op source reorder', async (t) => {
  const pair = await withPgPair(t, TARGET_SUPABASE_AUTH_SCHEMA_SQL);
  if (!pair) return;
  const pg = (await import('pg')).default;
  const source = new pg.Client({ connectionString: dbUrl(pair.sourceDb) });
  await source.connect();
  try {
    await source.query(`DELETE FROM public.todos`);
    await source.query(`DELETE FROM auth.identities`);
    await source.query(`DELETE FROM auth.users WHERE email NOT LIKE '%supabase.internal'`);
    const pad = 'x'.repeat(160_000);
    await source.query(
      `INSERT INTO auth.users (id, aud, email, encrypted_password, is_anonymous) VALUES
        ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'authenticated', $1, '$2a$10$abcdefghijklmnopqrstuuuuuuuuuuuuuuuuuuuuuuuuuuuuu', false),
        ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'authenticated', $2, '$2a$10$abcdefghijklmnopqrstuuuuuuuuuuuuuuuuuuuuuuuuuuuuu', false),
        ('cccccccc-cccc-cccc-cccc-cccccccccccc', 'authenticated', $3, '$2a$10$abcdefghijklmnopqrstuuuuuuuuuuuuuuuuuuuuuuuuuuuuu', false)`,
      [`a-${pad}@example.com`, `b-${pad}@example.com`, `c-${pad}@example.com`],
    );
  } finally {
    await source.end();
  }

  const configPath = join(pair.workDir, 'sqlapi.yaml');
  writeFileSync(
    configPath,
    `id: audit-sqlapi
source:
  apiUrl: http://127.0.0.1:54321
  serviceRoleKey: test-service-role-key
  databaseUrlEnv: TEST_AUDIT_SOURCE_DB_URL
target:
  envId: env-test
  region: ap-shanghai
  auth:
    secretId: id
    secretKey: key
    cli: false
preflight:
  checkSourceApi: false
modules:
  schema:
    enabled: false
  data:
    enabled: false
  auth:
    enabled: true
  functions:
    enabled: false
state:
  path: ./state.sqlite
report:
  path: ./report.json
`,
  );
  process.env.TEST_AUDIT_SOURCE_DB_URL = dbUrl(pair.sourceDb);
  const cfg = loadConfig(configPath);
  const target = new pg.Client({ connectionString: dbUrl(pair.targetDb) });
  await target.connect();
  let userInserts = 0;
  let failNextUserInsert = true;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const action = (init?.headers as Record<string, string> | undefined)?.['X-TC-Action'] ?? 'unknown';
    if (action !== 'ExecutePGSql') {
      return Response.json({ Response: {} });
    }
    const payload = typeof init?.body === 'string' ? (JSON.parse(init.body) as { Sql?: string }) : {};
    const sql = payload.Sql ?? '';
    if (/^\s*INSERT INTO\s+"auth"\."users"/i.test(sql)) {
      userInserts += 1;
      if (failNextUserInsert && userInserts === 2) {
        failNextUserInsert = false;
        return Response.json({
          Response: { Error: { Code: 'FailedOperation', Message: 'synthetic batch failure' } },
        });
      }
    }
    try {
      if (/^\s*(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|SET)\b/i.test(sql)) {
        await target.query(sql);
        return Response.json({ Response: { Rows: [], Columns: [] } });
      }
      const res = await target.query(sql);
      const rows = res.rows.map((row) => JSON.stringify(row));
      const columns = res.fields.map((field) => field.name);
      return Response.json({ Response: { Rows: rows, Columns: columns } });
    } catch (err) {
      return Response.json({
        Response: {
          Error: { Code: 'FailedOperation', Message: err instanceof Error ? err.message : String(err) },
        },
      });
    }
  }) as typeof fetch;

  const state = new StateStore(cfg.statePath, cfg.id);
  try {
    const first = await runAuthViaSqlApi(cfg, state, new SqlApiClient(cfg));
    assert.equal(first.status, 'failed');
    const mid = await target.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM auth.users WHERE email NOT LIKE '%supabase.internal'`,
    );
    assert.equal(mid.rows[0]?.n, '1');
    const reorder = new pg.Client({ connectionString: dbUrl(pair.sourceDb) });
    await reorder.connect();
    try {
      await reorder.query(`UPDATE auth.users SET email = email WHERE email NOT LIKE '%supabase.internal'`);
    } finally {
      await reorder.end();
    }
    const second = await runAuthViaSqlApi(cfg, state, new SqlApiClient(cfg));
    assert.equal(second.status, 'success', JSON.stringify(second.failures, null, 2));
    const done = await target.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM auth.users WHERE email NOT LIKE '%supabase.internal'`,
    );
    assert.equal(done.rows[0]?.n, '3');
  } finally {
    state.close();
    globalThis.fetch = originalFetch;
    await target.end();
  }
});

test('SQL API auth failure does not persist long INSERT payloads', async (t) => {
  const pair = await withPgPair(t, TARGET_SUPABASE_AUTH_SCHEMA_SQL);
  if (!pair) return;
  const marker = 'PAYLOAD_MARKER_AFTER_4000';
  const configPath = join(pair.workDir, 'sqlapi-redact.yaml');
  writeFileSync(
    configPath,
    `id: audit-sqlapi-redact
source:
  apiUrl: http://127.0.0.1:54321
  serviceRoleKey: test-service-role-key
  databaseUrlEnv: TEST_AUDIT_SOURCE_DB_URL
target:
  envId: env-test
  region: ap-shanghai
  auth:
    secretId: id
    secretKey: key
    cli: false
preflight:
  checkSourceApi: false
modules:
  schema:
    enabled: false
  data:
    enabled: false
  auth:
    enabled: true
  functions:
    enabled: false
state:
  path: ./state.sqlite
report:
  path: ./report.json
`,
  );
  process.env.TEST_AUDIT_SOURCE_DB_URL = dbUrl(pair.sourceDb);
  const cfg = loadConfig(configPath);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const action = (init?.headers as Record<string, string> | undefined)?.['X-TC-Action'] ?? 'unknown';
    if (action !== 'ExecutePGSql') return Response.json({ Response: {} });
    const payload = typeof init?.body === 'string' ? (JSON.parse(init.body) as { Sql?: string }) : {};
    const sql = payload.Sql ?? '';
    if (/^\s*INSERT INTO\s+"auth"\."users"/i.test(sql)) {
      return Response.json({
        Response: {
          Error: {
            Code: 'FailedOperation',
            Message: `${'x'.repeat(4000)}${marker} INSERT INTO auth.users VALUES ('secret')`,
          },
        },
      });
    }
    if (sql.includes('to_regclass')) {
      return Response.json({
        Response: { Columns: ['exists'], Rows: [JSON.stringify({ exists: true })] },
      });
    }
    if (sql.includes('information_schema.columns')) {
      const columns = ['id', 'aud', 'email', 'encrypted_password', 'is_anonymous', 'created_at'].map((column_name) =>
        JSON.stringify({ column_name }),
      );
      return Response.json({ Response: { Columns: ['column_name'], Rows: columns } });
    }
    return Response.json({ Response: { Columns: [], Rows: [] } });
  }) as typeof fetch;
  const state = new StateStore(cfg.statePath, cfg.id);
  try {
    const result = await runAuthViaSqlApi(cfg, state, new SqlApiClient(cfg));
    assert.equal(result.status, 'failed');
    assert.equal(JSON.stringify(result).includes(marker), false);
    const sqlite = readFileSync(cfg.statePath);
    assert.equal(sqlite.includes(Buffer.from(marker)), false);
  } finally {
    state.close();
    globalThis.fetch = originalFetch;
  }
});
