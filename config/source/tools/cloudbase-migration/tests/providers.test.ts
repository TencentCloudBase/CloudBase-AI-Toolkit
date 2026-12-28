import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.ts';
import { registerSourceProvider, getSourceProvider } from '../src/providers/registry.ts';
import type { SourceProvider } from '../src/providers/types.ts';
import { resolvePolicyRoles } from '../src/schema/rules.ts';

test('source.provider 缺省为 supabase，显式指定也可解析', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-mig-provider-'));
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
`,
    );
    assert.equal(loadConfig(p).source.provider, 'supabase');
    writeFileSync(
      p,
      `source:
  provider: supabase
  apiUrl: https://x.supabase.co
  serviceRoleKey: k
target:
  envId: e
  region: r
  auth:
    cli: false
`,
    );
    assert.equal(loadConfig(p).source.provider, 'supabase');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('未知源提供商给出可用列表', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-mig-provider-'));
  try {
    const p = join(dir, 'unit.yaml');
    writeFileSync(
      p,
      `source:
  provider: unknown-vendor
target:
  envId: e
  region: r
`,
    );
    assert.throws(() => loadConfig(p), /不支持的源提供商 source\.provider=unknown-vendor.*supabase/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('源提供商扩展：自定义入参字段与能力声明可注册生效', () => {
  const custom: SourceProvider = {
    name: 'custom-test-provider',
    resolveSource(ctx) {
      return {
        provider: 'custom-test-provider',
        databaseUrl: String(ctx.rawSource.dsn ?? ''),
        customFlag: Boolean(ctx.rawSource.flag),
      };
    },
    deriveCapabilities() {
      return {
        schema: { executable: true, channel: 'direct' },
        data: { executable: true, channel: 'copy' },
        auth: { executable: false, reason: '不适用' },
        storage: { executable: false, reason: '不适用' },
        realtime: { executable: false, reason: '不适用' },
        cron: { executable: false, reason: '不适用' },
        functions: { executable: false, reason: '不适用' },
      };
    },
  };
  registerSourceProvider(custom);
  assert.equal(getSourceProvider('custom-test-provider').name, 'custom-test-provider');

  const dir = mkdtempSync(join(tmpdir(), 'cb-mig-provider-'));
  try {
    const p = join(dir, 'unit.yaml');
    writeFileSync(
      p,
      `source:
  provider: custom-test-provider
  dsn: postgres://custom
  flag: true
target:
  envId: e
  region: r
  auth:
    cli: false
`,
    );
    const cfg = loadConfig(p);
    assert.equal(cfg.source.provider, 'custom-test-provider');
    assert.equal(cfg.source.databaseUrl, 'postgres://custom');
    assert.equal(cfg.source.customFlag, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('source.roleMap preserves exact keys and values without trimming', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-mig-rolemap-'));
  try {
    const p = join(dir, 'unit.yaml');
    writeFileSync(
      p,
      `source:
  apiUrl: https://x.supabase.co
  serviceRoleKey: k
  roleStrategy: map
  roleMap:
    " reader ": " authenticated "
target:
  envId: e
  region: r
  auth:
    cli: false
`,
    );
    const cfg = loadConfig(p);
    assert.deepEqual(cfg.source.roleMap, { ' reader ': ' authenticated ' });
    const profile = getSourceProvider('supabase').getIntrospectProfile!(cfg);
    const unmatched = resolvePolicyRoles(['reader'], 'PERMISSIVE', profile);
    assert.equal(unmatched.ok, false, '" reader " in roleMap must not match reader');
    const exact = resolvePolicyRoles([' reader '], 'PERMISSIVE', profile);
    assert.equal(exact.ok, false, 'mapped target " authenticated " is not the canonical authenticated role');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
