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
