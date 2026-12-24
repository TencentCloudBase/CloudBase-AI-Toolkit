import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectPg, connectSourcePg } from '../src/pg.ts';
import { MODULE_PLANES } from '../src/channels.ts';
import { CloudApi } from '../src/target/cloudApi.ts';
import { dbUrl, recreateDatabase, tryAdmin } from './pg-helpers.ts';

test('每个模块都声明源端只读平面和目标写平面', () => {
  for (const [name, p] of Object.entries(MODULE_PLANES)) {
    assert.ok(p.reads.length > 0, `${name} 缺少源端读平面`);
    assert.ok(p.writes.length > 0, `${name} 缺少目标写平面`);
    assert.ok(p.reads.every((r) => r.startsWith('source-') || r === 'source-files'), `${name} 源端平面必须只读`);
  }
});

test('CloudApi.tcb 始终覆盖 EnvId，调用方无法改写目标环境', async () => {
  const requests: Array<Record<string, unknown>> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)));
    return { status: 200, json: async () => ({ Response: { RequestId: 'r' } }) } as Response;
  }) as typeof fetch;
  try {
    const api = new CloudApi({ envId: 'env-a', region: 'ap-shanghai', secretId: 'id', secretKey: 'key' });
    await api.tcb('DescribeEnvInfo', { EnvId: 'env-b' });
    assert.equal(requests[0].EnvId, 'env-a');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('源端只读连接拒绝写语句', async (t) => {
  const admin = await tryAdmin();
  if (!admin) {
    t.skip('连接不到 PG_TEST_URL，跳过');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'cb-channels-'));
  try {
    const url = dbUrl('cb_channels_source');
    await recreateDatabase(admin, 'cb_channels_source');
    const source = await connectSourcePg(url);
    await source.query('CREATE TABLE t (a int)').then(
      () => assert.fail('源端只读连接不应允许 DDL'),
      (err: any) => assert.equal(err.code, '25006'),
    );
    await source.query('SELECT 1');
    await source.end();
    // 目标端连接仍可写
    const target = await connectPg(url);
    await target.query('CREATE TABLE t (a int)');
    await target.end();
    // 写操作被拒绝后连接仍可读
    const rd = await connectSourcePg(url);
    assert.equal((await rd.query('SELECT count(*)::int AS n FROM t')).rows[0].n, 0);
    await rd.end();
  } finally {
    await admin.query('DROP DATABASE IF EXISTS cb_channels_source WITH (FORCE)');
    await admin.end();
    rmSync(dir, { recursive: true, force: true });
  }
});
