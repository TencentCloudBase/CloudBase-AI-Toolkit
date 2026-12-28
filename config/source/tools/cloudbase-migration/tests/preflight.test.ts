import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.ts';
import { deriveCapabilities, resolveTargetAuthMethod, runPreflight } from '../src/preflight.ts';
import type { ResolvedConfig } from '../src/types.ts';

function baseConfig(overrides: Partial<ResolvedConfig['source']> = {}, target: Partial<ResolvedConfig['target']> = {}): ResolvedConfig {
  return {
    id: 'unit-preflight',
    configPath: '/tmp/unit.yaml',
    source: {
      provider: 'supabase',
      apiUrl: 'http://127.0.0.1:54321',
      serviceRoleKey: 'key',
      functionsDir: '/tmp/functions',
      ...overrides,
    },
    target: {
      envId: 'env-1',
      region: 'ap-shanghai',
      cliLoggedIn: false,
      ...target,
    },
    preflight: { checkSourceApi: false },
    modules: {
      schema: { enabled: true },
      data: { enabled: true, transport: 'copy', concurrency: 1, chunkRows: 100, fastLoad: true, snapshot: true },
      auth: { enabled: true, passwordHash: 'auto', includeAnonymous: true },
      storage: { enabled: true, concurrency: 2, tusThresholdBytes: 200_000_000, tusChunkBytes: 6 * 1024 * 1024, upsert: true },
      realtime: { enabled: true },
      cron: { enabled: true },
      functions: { enabled: true, outDir: '/tmp/out', type: 'http', entry: 'http-api', opa: 'prompt', deploy: false },
    },
    statePath: '/tmp/state.sqlite',
    reportPath: '/tmp/report.json',
  };
}

test('入参充足（源和目标都有 databaseUrl）时 schema/data/auth 全走直连', () => {
  const cfg = baseConfig({ databaseUrl: 'postgres://src' }, { databaseUrl: 'postgres://tgt' });
  const caps = deriveCapabilities(cfg, 'none');
  assert.equal(caps.schema.executable, true);
  assert.equal(caps.schema.channel, 'direct');
  assert.equal(caps.data.executable, true);
  assert.equal(caps.data.channel, 'copy');
  assert.equal(caps.auth.executable, true);
  assert.equal(caps.realtime.executable, true);
  assert.equal(caps.realtime.channel, 'direct');
  assert.equal(caps.cron.executable, true);
  assert.equal(caps.cron.channel, 'direct');
  assert.equal(caps.functions.executable, true);
});

test('只有源/目标 API 凭据、缺数据库连接串时按可执行模块降级', () => {
  const cfg = baseConfig({ databaseUrl: undefined }, { databaseUrl: undefined });
  const caps = deriveCapabilities(cfg, 'none');
  assert.equal(caps.schema.executable, false);
  assert.match(caps.schema.reason!, /databaseUrl/);
  assert.equal(caps.data.executable, false);
  assert.equal(caps.auth.executable, false);
  assert.equal(caps.functions.executable, true);
});

test('有源库无目标库且具备 AK/SK 时 schema 走官方 migration API', () => {
  const cfg = baseConfig({ databaseUrl: 'postgres://src' }, { databaseUrl: undefined, secretId: 'id', secretKey: 'key' });
  const authMethod = resolveTargetAuthMethod(cfg);
  assert.equal(authMethod, 'aksk');
  const caps = deriveCapabilities(cfg, authMethod);
  assert.equal(caps.schema.executable, true);
  assert.equal(caps.schema.channel, 'migration-api');
  assert.equal(caps.data.executable, true);
  assert.equal(caps.data.channel, 'sql-api');
  assert.equal(caps.auth.executable, true);
  assert.equal(caps.auth.channel, 'sql-api');
  assert.equal(caps.realtime.executable, true);
  assert.equal(caps.realtime.channel, 'sql-api');
  assert.equal(caps.cron.executable, true);
  assert.equal(caps.cron.channel, 'sql-api');
});

test('只有 API Key 认证且无目标库时 schema 不可执行并给出原因，但 storage 可执行', () => {
  const cfg = baseConfig({ databaseUrl: 'postgres://src' }, { databaseUrl: undefined, apiKey: 'api-key' });
  const caps = deriveCapabilities(cfg, resolveTargetAuthMethod(cfg));
  assert.equal(caps.schema.executable, false);
  assert.match(caps.schema.reason!, /AK\/SK|databaseUrl/);
  assert.equal(caps.storage.executable, true);
  assert.equal(caps.storage.channel, 'storage-api');
});

test('同时提供 API Key 与 AK/SK 且无目标库时，storage 走 storage-api，数据库模块仍可走 AK/SK 云 API', () => {
  const cfg = baseConfig(
    { databaseUrl: 'postgres://src' },
    { databaseUrl: undefined, apiKey: 'api-key', secretId: 'id', secretKey: 'key' },
  );
  const authMethod = resolveTargetAuthMethod(cfg);
  assert.equal(authMethod, 'apiKey');
  const caps = deriveCapabilities(cfg, authMethod);
  assert.equal(caps.storage.executable, true);
  assert.equal(caps.storage.channel, 'storage-api');
  assert.equal(caps.schema.executable, true);
  assert.equal(caps.schema.channel, 'migration-api');
  assert.equal(caps.data.executable, true);
  assert.equal(caps.data.channel, 'sql-api');
});

test('High 2: 混合 API Key + AK/SK 且 transport=dts 时不回退 sql-api，零 SQL 写入并记跳过与 gap', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { runMigrate } = await import('../src/orchestrator.ts');
  const { runDataViaSqlApi } = await import('../src/modules/dataSqlApi.ts');
  const { StateStore } = await import('../src/state.ts');
  const dir = mkdtempSync(join(tmpdir(), 'cb-dts-guard-'));
  const originalFetch = globalThis.fetch;
  const fetchCalls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    fetchCalls.push(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    throw new Error('unexpected SQL API call during transport: dts');
  }) as typeof fetch;

  try {
    const cfg = baseConfig(
      { databaseUrl: 'postgres://src' },
      { databaseUrl: undefined, apiKey: 'api-key', secretId: 'id', secretKey: 'key' },
    );
    cfg.modules.data.transport = 'dts';
    cfg.statePath = join(dir, 'state.sqlite');
    cfg.reportPath = join(dir, 'report.json');

    const caps = deriveCapabilities(cfg, resolveTargetAuthMethod(cfg));
    assert.equal(caps.data.executable, false);
    assert.equal(caps.data.channel, 'dts');

    const report = await runMigrate(cfg, { modules: ['data'] });
    assert.equal(report.status, 'success');
    assert.equal(report.modules.data?.status, 'skipped');
    assert.ok(report.gaps.some((g) => g.category === 'data-transport' && g.name === 'dts'));
    assert.equal(fetchCalls.length, 0, 'transport=dts must execute zero SQL API calls');

    // Defensive check on runDataViaSqlApi directly as well.
    const state = new StateStore(cfg.statePath, cfg.id);
    const directRes = await runDataViaSqlApi(cfg, { schemas: [], objects: [], gaps: [], tables: [], sequences: [], inventory: { schemas: [], extensions: [], objects: [], tables: [], gaps: [] }, rewrites: [] }, state, {} as any);
    state.close();
    assert.equal(directRes.status, 'skipped');
    assert.equal(fetchCalls.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Audit Medium 9: --fail-fast 在 schema 失败后立即停止，不执行 auth SQL 与 schema-post 写入', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { runMigrate } = await import('../src/orchestrator.ts');
  const { registerSourceProvider } = await import('../src/providers/registry.ts');
  const dir = mkdtempSync(join(tmpdir(), 'cb-failfast-schema-'));

  registerSourceProvider({
    name: 'failfast-test-provider',
    resolveSource: () => ({ provider: 'failfast-test-provider', databaseUrl: 'postgres://unused' }),
    deriveCapabilities: () => ({
      schema: { executable: true, channel: 'migration-api' },
      data: { executable: true, channel: 'sql-api' },
      auth: { executable: true, channel: 'sql-api' },
      storage: { executable: false, reason: 'disabled' },
      realtime: { executable: false, reason: 'disabled' },
      cron: { executable: false, reason: 'disabled' },
      functions: { executable: false, reason: 'disabled' },
    }),
    loadPlan: async () => ({
      schemas: ['public'],
      objects: [
        { key: 'table:public.t', kind: 'table', schema: 'public', name: 't', sql: 'CREATE TABLE public.t (id int);', phase: 'pre' },
        { key: 'index:public.t_idx', kind: 'index', schema: 'public', name: 't_idx', sql: 'CREATE INDEX t_idx ON public.t (id);', phase: 'post' },
      ],
      gaps: [],
      tables: [],
      sequences: [],
      inventory: { schemas: ['public'], extensions: [], objects: [], tables: [], gaps: [] },
      rewrites: [],
    }),
  });

  const actions: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const action = (init?.headers as Record<string, string> | undefined)?.['X-TC-Action'] ?? 'unknown';
    actions.push(action);
    if (action === 'ExecutePGSql') {
      const payload = typeof init?.body === 'string' ? (JSON.parse(init.body) as { Sql?: string }) : {};
      const sql = payload.Sql ?? '';
      const rows =
        sql.includes('pg_get_function_result')
          ? [{ uid_type: 'text' }]
          : sql.includes('FROM pg_attribute a')
            ? [{ id_type: 'character varying(64)' }]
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
    if (action === 'ListPGUserMigrations') {
      return Response.json({ Response: { Migrations: [] } });
    }
    if (action === 'PreviewPGUserMigrations') {
      return Response.json({ Response: { Error: { Code: 'FailedOperation', Message: 'simulated schema pre failure' } } });
    }
    throw new Error(`unexpected cloud API action after --fail-fast: ${action}`);
  }) as typeof fetch;

  try {
    const cfg = baseConfig(
      { provider: 'failfast-test-provider', databaseUrl: 'postgres://unused' },
      { databaseUrl: undefined, secretId: 'akid', secretKey: 'akkey' },
    );
    cfg.modules.data.fastLoad = true;
    cfg.statePath = join(dir, 'state.sqlite');
    cfg.reportPath = join(dir, 'report.json');

    const report = await runMigrate(cfg, { modules: ['schema', 'data', 'auth'], failFast: true });
    assert.equal(report.status, 'partial');
    assert.equal(report.modules.schema?.status, 'failed');
    assert.equal(report.modules.data, undefined, 'data must not run after schema failure under --fail-fast');
    assert.equal(report.modules.auth, undefined, 'auth must not run after schema failure under --fail-fast');
    assert.equal(
      actions.filter((a) => a === 'PreviewPGUserMigrations').length,
      1,
      'schema-post must not invoke PreviewPGUserMigrations after schema-pre failure under --fail-fast',
    );
    const previewIndex = actions.indexOf('PreviewPGUserMigrations');
    assert.ok(previewIndex >= 0);
    assert.equal(
      actions.slice(previewIndex + 1).includes('ExecutePGSql'),
      false,
      'auth/data must not invoke ExecutePGSql after schema failure under --fail-fast',
    );
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('缺少目标 API Key 时 storage 不可执行并给出原因', () => {
  const cfg = baseConfig({ databaseUrl: 'postgres://src' }, { databaseUrl: 'postgres://tgt' });
  const caps = deriveCapabilities(cfg, resolveTargetAuthMethod(cfg));
  assert.equal(caps.storage.executable, false);
  assert.match(caps.storage.reason!, /API Key/);
});

test('认证方式优先级：apiKey > aksk > cli > none', () => {
  assert.equal(resolveTargetAuthMethod(baseConfig({}, { apiKey: 'k', secretId: 'i', secretKey: 's', cliLoggedIn: true })), 'apiKey');
  assert.equal(resolveTargetAuthMethod(baseConfig({}, { secretId: 'i', secretKey: 's', cliLoggedIn: true })), 'aksk');
  assert.equal(resolveTargetAuthMethod(baseConfig({}, { cliLoggedIn: true })), 'cli');
  assert.equal(resolveTargetAuthMethod(baseConfig({}, {})), 'none');
});

test('源端 API 预检：200 通过，401 报 serviceRoleKey 无效，500 报探测失败', async () => {
  const originalFetch = globalThis.fetch;
  const cfg = baseConfig();
  cfg.preflight.checkSourceApi = true;
  try {
    globalThis.fetch = (async () => ({ status: 200 })) as unknown as typeof fetch;
    assert.equal((await runPreflight(cfg)).sourceApi.ok, true);

    globalThis.fetch = (async () => ({ status: 401 })) as unknown as typeof fetch;
    const r401 = await runPreflight(cfg);
    assert.equal(r401.sourceApi.ok, false);
    assert.match(r401.sourceApi.error!, /serviceRoleKey 无效/);

    globalThis.fetch = (async () => ({ status: 500 })) as unknown as typeof fetch;
    assert.match((await runPreflight(cfg)).sourceApi.error!, /HTTP 500/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('仅在 env/参数下也能构造默认模块配置', () => {
  process.env.SUPABASE_URL = 'https://demo.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb_secret_x';
  process.env.SUPABASE_DB_URL = 'postgres://src';
  process.env.CLOUDBASE_ENV_ID = 'env-x';
  process.env.CLOUDBASE_REGION = 'ap-shanghai';
  try {
    const cfg = loadConfig();
    assert.equal(cfg.source.apiUrl, 'https://demo.supabase.co');
    assert.equal(cfg.source.databaseUrl, 'postgres://src');
    assert.equal(cfg.source.functionsDir, undefined);
    const caps = deriveCapabilities(cfg, resolveTargetAuthMethod(cfg));
    assert.equal(caps.functions.executable, false);
  } finally {
    for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_DB_URL', 'CLOUDBASE_ENV_ID', 'CLOUDBASE_REGION']) delete process.env[k];
  }
});
