import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConnectionOptions } from 'node:tls';
import { formatTlsVerifyError, sslOption } from '../src/pg.ts';

const BASE_URL = 'postgresql://user:pass@db.example.com:5432/app';

test('sslOption: 未指定 sslmode 或 disable 时关闭 TLS', () => {
  assert.equal(sslOption(BASE_URL, {}), false);
  assert.equal(sslOption(`${BASE_URL}?sslmode=disable`, {}), false);
  assert.equal(sslOption(BASE_URL, { PGSSLMODE: 'disable' }), false);
  assert.equal(sslOption(`${BASE_URL}?sslmode=DISABLE`, {}), false);
});

test('sslOption: prefer 与 require 按 libpq 语义仅加密不校验证书', () => {
  assert.deepEqual(sslOption(`${BASE_URL}?sslmode=prefer`, {}), { rejectUnauthorized: false });
  assert.deepEqual(sslOption(`${BASE_URL}?sslmode=require`, {}), { rejectUnauthorized: false });
  assert.deepEqual(sslOption(BASE_URL, { PGSSLMODE: 'require' }), { rejectUnauthorized: false });
});

test('sslOption: verify-ca 开启 CA 校验并按 libpq 语义跳过主机名校验', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pg-ssl-test-'));
  try {
    const caPath = join(dir, 'ca.pem');
    const fakePem = '-----BEGIN CERTIFICATE-----\nMIIBFAKE\n-----END CERTIFICATE-----\n';
    writeFileSync(caPath, fakePem, 'utf8');

    const withFile = sslOption(
      `${BASE_URL}?sslmode=verify-ca&sslrootcert=${encodeURIComponent(caPath)}`,
      {},
    ) as ConnectionOptions;
    assert.equal(withFile.rejectUnauthorized, true);
    assert.equal(withFile.ca, fakePem);
    assert.equal(typeof withFile.checkServerIdentity, 'function');
    assert.equal(withFile.checkServerIdentity!('any-host', {} as any), undefined);

    // 未提供 sslrootcert 或显式 system 时走 Node 默认受信根证书库，依然开启 rejectUnauthorized
    const systemDefault = sslOption(`${BASE_URL}?sslmode=verify-ca`, {}) as ConnectionOptions;
    assert.equal(systemDefault.rejectUnauthorized, true);
    assert.equal(systemDefault.ca, undefined);
    assert.equal(typeof systemDefault.checkServerIdentity, 'function');

    const explicitSystem = sslOption(
      `${BASE_URL}?sslmode=verify-ca&sslrootcert=system`,
      {},
    ) as ConnectionOptions;
    assert.equal(explicitSystem.rejectUnauthorized, true);
    assert.equal(explicitSystem.ca, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sslOption: verify-full 开启 CA 校验并保留 Node 默认主机名/IP 校验', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pg-ssl-test-'));
  try {
    const caPath = join(dir, 'ca.pem');
    const fakePem = '-----BEGIN CERTIFICATE-----\nMIIBFULL\n-----END CERTIFICATE-----\n';
    writeFileSync(caPath, fakePem, 'utf8');

    // 从环境变量 PGSSLMODE + PGSSLROOTCERT 读取
    const fromEnv = sslOption(BASE_URL, {
      PGSSLMODE: 'verify-full',
      PGSSLROOTCERT: caPath,
    }) as ConnectionOptions;
    assert.equal(fromEnv.rejectUnauthorized, true);
    assert.equal(fromEnv.ca, fakePem);
    assert.equal(fromEnv.checkServerIdentity, undefined);

    // URL 参数优先于环境变量
    const urlWins = sslOption(
      `${BASE_URL}?sslmode=verify-full&sslrootcert=system`,
      { PGSSLMODE: 'disable', PGSSLROOTCERT: '/nonexistent/should-not-read.pem' },
    ) as ConnectionOptions;
    assert.equal(urlWins.rejectUnauthorized, true);
    assert.equal(urlWins.ca, undefined);
    assert.equal(urlWins.checkServerIdentity, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sslOption: verify 档指定的 sslrootcert 不存在或为空时显式抛错，绝不降级', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pg-ssl-test-'));
  try {
    const missing = join(dir, 'missing-ca.pem');
    assert.throws(
      () => sslOption(`${BASE_URL}?sslmode=verify-full&sslrootcert=${encodeURIComponent(missing)}`, {}),
      /无法读取 sslrootcert/,
    );
    assert.throws(
      () => sslOption(BASE_URL, { PGSSLMODE: 'verify-ca', PGSSLROOTCERT: missing }),
      /无法读取 sslrootcert/,
    );

    const empty = join(dir, 'empty-ca.pem');
    writeFileSync(empty, '   \n', 'utf8');
    assert.throws(
      () => sslOption(`${BASE_URL}?sslmode=verify-full&sslrootcert=${encodeURIComponent(empty)}`, {}),
      /为空/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sslOption: 拼写错误或未知 sslmode 显式抛错，绝不静默降级为明文', () => {
  assert.throws(() => sslOption(`${BASE_URL}?sslmode=verify_full`, {}), /不支持的 PostgreSQL sslmode/);
  assert.throws(() => sslOption(BASE_URL, { PGSSLMODE: 'strict' }), /不支持的 PostgreSQL sslmode/);
});

test('sslOption: 支持 libpq key=value 连接串', () => {
  const kv = sslOption('host=10.0.0.2 port=5432 dbname=app sslmode=verify-full', {}) as ConnectionOptions;
  assert.equal(kv.rejectUnauthorized, true);
  assert.equal(kv.checkServerIdentity, undefined);
});

test('formatTlsVerifyError: 严格校验缺私有 CA 时附带 CAUrl / sslrootcert 引导且保留失败', () => {
  const raw = Object.assign(new Error('unable to get local issuer certificate'), {
    code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  });
  const formatted = formatTlsVerifyError(raw, { rejectUnauthorized: true });
  assert.match(formatted.message, /sslrootcert/);
  assert.match(formatted.message, /DescribeDBInstanceSSLConfig\.CAUrl/);

  // 已传入 ca 时的真实证书不匹配不覆盖原始错误
  const withCa = formatTlsVerifyError(raw, { rejectUnauthorized: true, ca: 'PEM' });
  assert.equal(withCa, raw);
});
