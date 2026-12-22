import test from 'node:test';
import assert from 'node:assert/strict';
import { ExecutePgsqlTarget } from '../src/target/target.ts';
import { signTc3Request } from '../src/target/tencent.ts';

test('signTc3Request 生成 TC3-HMAC-SHA256 授权头', () => {
  const headers = signTc3Request({
    secretId: 'AKIDtest',
    secretKey: 'secret',
    service: 'tcb',
    host: 'tcb.tencentcloudapi.com',
    action: 'ExecutePGSql',
    version: '2018-06-08',
    region: 'ap-shanghai',
    payload: '{"EnvId":"env"}',
    timestamp: 1700000000,
  });
  assert.match(headers.Authorization, /^TC3-HMAC-SHA256 Credential=AKIDtest\/2023-11-14\/tcb\/tc3_request, SignedHeaders=content-type;host, Signature=[0-9a-f]{64}$/);
  assert.equal(headers['X-TC-Action'], 'ExecutePGSql');
  assert.equal(headers['X-TC-Region'], 'ap-shanghai');
});

test('ExecutePgsqlTarget 对 DDL 的 InternalError 自动包装 DO 块重试，非 DDL 不重试', async () => {
  const requests: Array<Record<string, unknown>> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    requests.push(body);
    const first = requests.length === 1;
    return {
      status: 200,
      json: async () =>
        first
          ? { Response: { Error: { Code: 'InternalError', Message: 'ddl failed' } } }
          : { Response: { RequestId: 'req-1' } },
    } as Response;
  }) as typeof fetch;
  try {
    const target = new ExecutePgsqlTarget({
      envId: 'env-1',
      region: 'ap-shanghai',
      secretId: 'id',
      secretKey: 'key',
    });
    await target.exec("CREATE TABLE public.t (a int);");
    assert.equal(requests.length, 2);
    assert.match(String(requests[1].Sql), /^DO LANGUAGE plpgsql \$\$ BEGIN EXECUTE 'CREATE TABLE public\.t \(a int\)'; END \$\$$/);

    requests.length = 0;
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      requests.push(JSON.parse(String(init.body)));
      return {
        status: 200,
        json: async () => ({ Response: { Error: { Code: 'InternalError', Message: 'boom' } } }),
      } as Response;
    }) as typeof fetch;
    await assert.rejects(() => target.exec('SELECT 1'));
    assert.equal(requests.length, 1);

    await assert.rejects(() => target.query('SELECT 1'), /不支持结构化查询校验/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
