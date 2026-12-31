import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.ts';
import { runInventory, runMigrate, runVerify, loadPlan } from '../src/orchestrator.ts';
import {
  ADMIN_URL,
  dbUrl,
  ensureCloudBaseRoles,
  recreateDatabase,
  SOURCE_SCHEMA_SQL,
  TARGET_SCHEMA_SQL,
  TARGET_SUPABASE_AUTH_SCHEMA_SQL,
  tryAdmin,
} from './pg-helpers.ts';

test('没有本地 PostgreSQL 时跳过集成测试', async (t) => {
  const admin = await tryAdmin();
  if (!admin) {
    t.skip('连接不到 PG_TEST_URL，跳过');
    return;
  }
  await admin.end();
});

test('端到端：schema + data + auth 迁移、校验与幂等重跑', async (t) => {
  const admin = await tryAdmin();
  if (!admin) {
    t.skip('连接不到 PG_TEST_URL，跳过');
    return;
  }
  const suffix = Date.now().toString(36);
  const sourceDb = `cb_mig_src_${suffix}`;
  const targetDb = `cb_mig_tgt_${suffix}`;
  const workDir = mkdtempSync(join(tmpdir(), 'cb-mig-it-'));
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

  const pg = (await import('pg')).default;
  const sourceClient = new pg.Client({ connectionString: dbUrl(sourceDb) });
  await sourceClient.connect();
  try {
    await sourceClient.query(SOURCE_SCHEMA_SQL);
  } finally {
    await sourceClient.end();
  }
  const targetClient = new pg.Client({ connectionString: dbUrl(targetDb) });
  await targetClient.connect();
  try {
    await targetClient.query(TARGET_SCHEMA_SQL);
  } finally {
    await targetClient.end();
  }

  process.env.TEST_SOURCE_DB_URL = dbUrl(sourceDb);
  process.env.TEST_TARGET_DB_URL = dbUrl(targetDb);

  const configPath = join(workDir, 'unit.yaml');
  writeFileSync(
    configPath,
    `id: unit-test
source:
  apiUrl: http://127.0.0.1:54321
  serviceRoleKey: test-service-role-key
  databaseUrlEnv: TEST_SOURCE_DB_URL
target:
  envId: env-test
  region: ap-shanghai
  databaseUrlEnv: TEST_TARGET_DB_URL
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
    concurrency: 2
    chunkRows: 2
    fastLoad: true
    snapshot: true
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
  const cfg = loadConfig(configPath);

  // inventory
  const inventory = await runInventory(cfg);
  assert.ok(inventory.plan.tables.some((tb) => tb.schema === 'public' && tb.name === 'todos'));
  assert.ok(inventory.plan.realtime?.tables.some((t) => t.schema === 'public' && t.name === 'todos'));
  assert.equal(inventory.preflight.targetProbe?.status, 'verified');
  assert.equal(inventory.preflight.targetProbe?.targetAuthKind, 'pg-auth');
  assert.equal(inventory.preflight.targetProbe?.authUidReturnType, 'text');
  assert.ok(
    inventory.plan.rewrites.some((r) => r.key.includes('todos_owner_all')),
    'verified pg-auth inventory must rewrite auth.uid() to ::uuid',
  );
  const probedPolicy = inventory.plan.objects.find((o) => o.key === 'policy:public.todos.todos_owner_all');
  assert.ok(probedPolicy);
  assert.equal(probedPolicy!.sql.includes('auth.uid()::uuid'), true);
  const defaultTable = inventory.plan.objects.find((o) => o.key === 'table:public.todos');
  assert.ok(defaultTable?.sql.includes('DEFAULT auth.uid()::uuid'));
  const ownerView = inventory.plan.objects.find((o) => o.key === 'view:public.my_todos');
  assert.ok(ownerView?.sql.includes('auth.uid()::uuid'));
  const ownerMatview = inventory.plan.objects.find((o) => o.key === 'matview:public.todo_owner_snapshot');
  assert.ok(ownerMatview?.sql.includes('auth.uid()::uuid'));

  // migrate
  const report = await runMigrate(cfg, { modules: ['schema', 'data', 'auth'] });
  assert.equal(report.status, 'success', JSON.stringify(report.failures, null, 2));
  assert.equal(report.modules.schema?.status, 'success');
  assert.equal(report.modules.data?.status, 'success');
  assert.equal(report.modules.auth?.status, 'success');

  // 检查目标端结构与改写
  const checkClient = new pg.Client({ connectionString: dbUrl(targetDb) });
  await checkClient.connect();
  let rowCount = 0;
  try {
    const policy = await checkClient.query<{ qual: string }>(
      "SELECT qual FROM pg_policies WHERE schemaname='public' AND tablename='todos' AND policyname='todos_owner_all'",
    );
    assert.match(policy.rows[0].qual, /auth\.uid\(\)\)?::uuid/);

    const rows = await checkClient.query<{ n: string }>('SELECT count(*)::text AS n FROM public.todos');
    rowCount = Number(rows.rows[0].n);
    assert.equal(rowCount, 5);

    const users = await checkClient.query<{ n: string; bad: string; aud_mismatch: string }>(
      "SELECT count(*) FILTER (WHERE email IS NULL OR email NOT LIKE '%@%.supabase.internal')::text AS n, count(*) FILTER (WHERE encrypted_password = 'plaintext-bad-hash')::text AS bad, count(*) FILTER (WHERE (email IS NULL OR email NOT LIKE '%@%.supabase.internal') AND aud IS DISTINCT FROM 'env-test')::text AS aud_mismatch FROM auth.users",
    );
    assert.equal(users.rows[0].n, '3');
    assert.equal(users.rows[0].bad, '0');
    assert.equal(users.rows[0].aud_mismatch, '0');

    const fk = await checkClient.query("SELECT 1 FROM pg_constraint WHERE conname='todos_owner_id_fkey'");
    assert.equal(fk.rows.length, 0);
    assert.ok(report.gaps.some((g) => g.category === 'foreign-key'));

    const noPk = await checkClient.query<{ n: string; d: string }>('SELECT count(*)::text AS n, sum(doubled)::text AS d FROM public.no_pk_log');
    assert.equal(noPk.rows[0].n, '3');
    assert.equal(noPk.rows[0].d, '12');

    const identityInsert = await checkClient.query<{ id: string }>(
      "INSERT INTO public.identity_items (name) VALUES ('three') RETURNING id::text AS id",
    );
    assert.equal(Number(identityInsert.rows[0].id), 3);
    await checkClient.query("DELETE FROM public.identity_items WHERE name = 'three'");

    // 序列在数据导入后同步到源端最大值
    const inserted = await checkClient.query<{ id: string }>(
      "INSERT INTO public.todos (title, owner_id) VALUES ('new', '11111111-1111-1111-1111-111111111111') RETURNING id::text AS id",
    );
    assert.equal(Number(inserted.rows[0].id), 6);
    await checkClient.query("DELETE FROM public.todos WHERE title = 'new'");
  } finally {
    await checkClient.end();
  }

  // verify
  const verified = await runVerify(cfg, ['schema', 'data', 'auth']);
  for (const item of verified.items) {
    assert.equal(item.passed, true, `${item.module}/${item.check}: ${item.detail}`);
  }
  assert.equal(verified.passed, true);

  // 幂等重跑：不重复插入数据
  const second = await runMigrate(cfg, { modules: ['schema', 'data', 'auth'] });
  assert.equal(second.status, 'success');
  assert.ok(second.skipped.length > 0);
  const recheck = new pg.Client({ connectionString: dbUrl(targetDb) });
  await recheck.connect();
  try {
    const rows = await recheck.query<{ n: string }>('SELECT count(*)::text AS n FROM public.todos');
    assert.equal(Number(rows.rows[0].n), rowCount);
  } finally {
    await recheck.end();
  }
});

test('supabase-auth 目标保留 auth.users FK 且不改写 auth.uid()', async (t) => {
  const admin = await tryAdmin();
  if (!admin) {
    t.skip('连接不到 PG_TEST_URL，跳过');
    return;
  }
  const suffix = Date.now().toString(36);
  const sourceDb = `cb_mig_src_sa_${suffix}`;
  const targetDb = `cb_mig_tgt_sa_${suffix}`;
  const workDir = mkdtempSync(join(tmpdir(), 'cb-mig-sa-'));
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

  const pg = (await import('pg')).default;
  const sourceClient = new pg.Client({ connectionString: dbUrl(sourceDb) });
  await sourceClient.connect();
  try {
    await sourceClient.query(SOURCE_SCHEMA_SQL);
  } finally {
    await sourceClient.end();
  }
  const targetClient = new pg.Client({ connectionString: dbUrl(targetDb) });
  await targetClient.connect();
  try {
    await targetClient.query(TARGET_SUPABASE_AUTH_SCHEMA_SQL);
  } finally {
    await targetClient.end();
  }

  process.env.TEST_SOURCE_DB_URL = dbUrl(sourceDb);
  process.env.TEST_TARGET_DB_URL = dbUrl(targetDb);
  const configPath = join(workDir, 'unit.yaml');
  writeFileSync(
    configPath,
    `id: unit-supabase-auth
source:
  apiUrl: http://127.0.0.1:54321
  serviceRoleKey: test-service-role-key
  databaseUrlEnv: TEST_SOURCE_DB_URL
target:
  envId: env-test
  region: ap-shanghai
  databaseUrlEnv: TEST_TARGET_DB_URL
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
  auth:
    enabled: true
    includeAnonymous: false
  functions:
    enabled: false
state:
  path: ./state.sqlite
report:
  path: ./report.json
`,
  );
  const cfg = loadConfig(configPath);
  const inventory = await runInventory(cfg);
  assert.equal(inventory.preflight.targetProbe?.targetAuthKind, 'supabase-auth');
  assert.equal(inventory.plan.rewrites.length, 0, 'supabase-auth must not emit auth.uid()::uuid rewrites');
  const policy = inventory.plan.objects.find((o) => o.key === 'policy:public.todos.todos_owner_all');
  assert.ok(policy);
  assert.equal(policy!.sql.includes('auth.uid()::uuid'), false);
  assert.ok(inventory.plan.objects.some((o) => o.key === 'constraint:public.todos.todos_owner_id_fkey'));
  assert.equal(inventory.plan.gaps.some((g) => g.category === 'foreign-key'), false);

  const report = await runMigrate(cfg, { modules: ['schema', 'data', 'auth'] });
  assert.equal(report.status, 'success', JSON.stringify(report.failures, null, 2));

  const checkClient = new pg.Client({ connectionString: dbUrl(targetDb) });
  await checkClient.connect();
  try {
    const livePolicy = await checkClient.query<{ qual: string }>(
      "SELECT qual FROM pg_policies WHERE schemaname='public' AND tablename='todos' AND policyname='todos_owner_all'",
    );
    assert.equal(/::uuid/.test(livePolicy.rows[0].qual), false);
    const fk = await checkClient.query("SELECT 1 FROM pg_constraint WHERE conname='todos_owner_id_fkey'");
    assert.equal(fk.rows.length, 1);
    const users = await checkClient.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM auth.users WHERE email IS NULL OR email NOT LIKE '%@%.supabase.internal'",
    );
    assert.equal(users.rows[0].n, '2', 'includeAnonymous=false must skip the anonymous source user');
    const defaultExpr = await checkClient.query<{ def: string }>(
      "SELECT pg_get_expr(ad.adbin, ad.adrelid) AS def FROM pg_attrdef ad JOIN pg_attribute a ON a.attrelid = ad.adrelid AND a.attnum = ad.adnum JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname='public' AND c.relname='todos' AND a.attname='created_by'",
    );
    assert.equal(defaultExpr.rows[0].def.includes('::uuid'), false);
  } finally {
    await checkClient.end();
  }

  const verified = await runVerify(cfg, ['schema', 'data', 'auth']);
  for (const item of verified.items) {
    assert.equal(item.passed, true, `${item.module}/${item.check}: ${item.detail}`);
  }
});
