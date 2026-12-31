import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, enabledModules } from '../src/config.ts';

test('loadConfig 解析标准 source/target 入参并填充默认值', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-mig-cfg-'));
  try {
    process.env.TEST_SRC_DB = 'postgres://user@host/source';
    process.env.TEST_TGT_DB = 'postgres://user@host/target';
    const p = join(dir, 'unit.yaml');
    writeFileSync(
      p,
      `id: unit-1
source:
  apiUrl: https://abc.supabase.co
  serviceRoleKey: sb_secret_demo
  databaseUrlEnv: TEST_SRC_DB
target:
  envId: env-abc
  region: ap-shanghai
  databaseUrlEnv: TEST_TGT_DB
  auth:
    cli: false
`,
    );
    const cfg = loadConfig(p);
    assert.equal(cfg.source.apiUrl, 'https://abc.supabase.co');
    assert.equal(cfg.source.serviceRoleKey, 'sb_secret_demo');
    assert.equal(cfg.source.databaseUrl, 'postgres://user@host/source');
    assert.equal(cfg.target.envId, 'env-abc');
    assert.equal(cfg.target.region, 'ap-shanghai');
    assert.equal(cfg.target.databaseUrl, 'postgres://user@host/target');
    assert.deepEqual(enabledModules(cfg), ['schema', 'data', 'auth', 'storage', 'realtime', 'cron', 'functions']);
    assert.equal(cfg.modules.data.transport, 'copy');
    assert.equal(cfg.modules.data.fastLoad, true);
    assert.equal(cfg.preflight.requireTargetProbe, true, 'target probe must fail closed by default');
    assert.equal(cfg.modules.schema.authUidCast, 'auto');
    assert.equal(cfg.modules.schema.authUsersFk, 'auto');
    assert.equal(cfg.modules.auth.includeAnonymous, true);
    assert.equal(cfg.modules.auth.rewriteAud, true);
    assert.equal(cfg.statePath, join(dir, '.migration-state.sqlite'));
  } finally {
    delete process.env.TEST_SRC_DB;
    delete process.env.TEST_TGT_DB;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadConfig 用标准环境变量与 CLI 参数覆盖，且 CLI 优先', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-mig-cfg-'));
  try {
    process.env.SUPABASE_URL = 'https://env.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'env-key';
    process.env.CLOUDBASE_ENV_ID = 'env-from-env';
    process.env.CLOUDBASE_REGION = 'ap-guangzhou';
    const cfg = loadConfig(undefined, { targetRegion: 'ap-shanghai' });
    assert.equal(cfg.source.apiUrl, 'https://env.supabase.co');
    assert.equal(cfg.source.serviceRoleKey, 'env-key');
    assert.equal(cfg.target.envId, 'env-from-env');
    assert.equal(cfg.target.region, 'ap-shanghai');
  } finally {
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.CLOUDBASE_ENV_ID;
    delete process.env.CLOUDBASE_REGION;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadConfig 缺少核心必填入参时报错', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-mig-cfg-'));
  try {
    const p = join(dir, 'unit.yaml');
    writeFileSync(p, `source:\n  apiUrl: https://x.supabase.co\n  serviceRoleKey: k\n`);
    assert.throws(() => loadConfig(p), /target\.envId/);
    writeFileSync(p, `source:\n  serviceRoleKey: k\ntarget:\n  envId: e\n  region: r\n`);
    assert.throws(() => loadConfig(p), /source\.apiUrl/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('未知 transport 校验，secretId/secretKey 必须成对', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-mig-cfg-'));
  try {
    const p = join(dir, 'unit.yaml');
    writeFileSync(
      p,
      `source:\n  apiUrl: https://x.supabase.co\n  serviceRoleKey: k\ntarget:\n  envId: e\n  region: r\n  auth:\n    secretId: id\nmodules:\n  data:\n    transport: bad\n`,
    );
    assert.throws(() => loadConfig(p), /transport/);
    writeFileSync(
      p,
      `source:\n  apiUrl: https://x.supabase.co\n  serviceRoleKey: k\ntarget:\n  envId: e\n  region: r\n  auth:\n    secretId: id\n`,
    );
    assert.throws(() => loadConfig(p), /成对/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Medium 1: storage YAML 配置严格校验布尔值与字符串数组，拒绝引号 "false" 与标量 includeBuckets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-mig-cfg-m1-'));
  try {
    const p = join(dir, 'unit.yaml');
    const base = `source:\n  apiUrl: https://x.supabase.co\n  serviceRoleKey: k\ntarget:\n  envId: e\n  region: r\n  auth:\n    cli: false\nmodules:\n  storage:\n`;

    writeFileSync(p, `${base}    enabled: "false"\n`);
    assert.throws(() => loadConfig(p), /modules\.storage\.enabled 必须是布尔值/);

    writeFileSync(p, `${base}    upsert: "false"\n`);
    assert.throws(() => loadConfig(p), /modules\.storage\.upsert 必须是布尔值/);

    writeFileSync(p, `${base}    includeBuckets: avatars\n`);
    assert.throws(() => loadConfig(p), /modules\.storage\.includeBuckets 必须是非空字符串数组/);

    writeFileSync(p, `${base}    excludeBuckets:\n      - ""\n`);
    assert.throws(() => loadConfig(p), /modules\.storage\.excludeBuckets 的每一项都必须是非空字符串/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Audit High 4 & Low 10: 非对象 modules.storage 与非数字正整数配置校验', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-mig-cfg-audit-'));
  try {
    const p = join(dir, 'unit.yaml');
    const head = `source:\n  apiUrl: https://x.supabase.co\n  serviceRoleKey: k\ntarget:\n  envId: e\n  region: r\n  auth:\n    cli: false\nmodules:\n`;

    // Boolean false cleanly disables storage.
    writeFileSync(p, `${head}  storage: false\n`);
    assert.equal(loadConfig(p).modules.storage.enabled, false);

    // Non-object / invalid scalar values must throw instead of silently enabling all defaults.
    writeFileSync(p, `${head}  storage: "false"\n`);
    assert.throws(() => loadConfig(p), /modules\.storage 必须是配置对象或布尔值/);

    writeFileSync(p, `${head}  storage: [avatars]\n`);
    assert.throws(() => loadConfig(p), /modules\.storage 必须是配置对象或布尔值/);

    // Low 10: booleans, arrays, and strings must not coerce to positive integers.
    writeFileSync(p, `${head}  storage:\n    tusChunkBytes: true\n`);
    assert.throws(() => loadConfig(p), /modules\.storage\.tusChunkBytes 必须是正整数/);

    writeFileSync(p, `${head}  storage:\n    concurrency: [4]\n`);
    assert.throws(() => loadConfig(p), /modules\.storage\.concurrency 必须是正整数/);

    writeFileSync(p, `${head}  storage:\n    tusThresholdBytes: "100"\n`);
    assert.throws(() => loadConfig(p), /modules\.storage\.tusThresholdBytes 必须是正整数/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('schema AuthKind and auth COPY parity config fields parse and reject invalid enums', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-mig-cfg-authkind-'));
  try {
    const p = join(dir, 'unit.yaml');
    writeFileSync(
      p,
      `source:
  apiUrl: https://x.supabase.co
  serviceRoleKey: k
target:
  envId: e
  region: r
  auth:
    cli: false
modules:
  schema:
    authUidCast: none
    authUsersFk: keep
  auth:
    includeAnonymous: false
    rewriteAud: false
`,
    );
    const cfg = loadConfig(p);
    assert.equal(cfg.modules.schema.authUidCast, 'none');
    assert.equal(cfg.modules.schema.authUsersFk, 'keep');
    assert.equal(cfg.modules.auth.includeAnonymous, false);
    assert.equal(cfg.modules.auth.rewriteAud, false);

    writeFileSync(
      p,
      `source:\n  apiUrl: https://x.supabase.co\n  serviceRoleKey: k\ntarget:\n  envId: e\n  region: r\n  auth:\n    cli: false\nmodules:\n  schema:\n    authUidCast: text\n`,
    );
    assert.throws(() => loadConfig(p), /authUidCast/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
