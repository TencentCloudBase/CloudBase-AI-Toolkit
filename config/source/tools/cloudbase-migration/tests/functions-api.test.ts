import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.ts';
import { runFunctionsModule } from '../src/modules/functions/index.ts';

for (const wrongNamespace of [false, true]) {
  test(`函数云 API 更新保留 Secret 引用与路由设置（Namespace ${wrongNamespace ? '错误阻断' : '正确'}）`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'migration-api-'));
    try {
      mkdirSync(join(dir, 'functions/hello'), { recursive: true });
      writeFileSync(join(dir, 'functions/hello/index.ts'), 'export default { fetch: () => new Response("ok") };');
      writeFileSync(join(dir, 'config.json'), JSON.stringify({
        source: { apiUrl: 'http://127.0.0.1:1', serviceRoleKey: 'source-test-key', functionsDir: './functions' },
        target: { envId: 'target-env', region: 'ap-shanghai', auth: { secretId: 'test', secretKey: 'test', apiKey: 'api-test-key' } },
        modules: { functions: { enabled: true, deploy: true, env: { CB_SUPABASE_ANON_KEY: 'publishable-test-key' } } },
      }));
      const calls: Array<{ action: string; body: any }> = [];
      const existingRoute = {
        Path: '/functions/v1/hello', UpstreamResourceType: 'WEB_SCF', UpstreamResourceName: 'hello',
        EnableAuth: false, Enable: true, Extension: { retained: true }, QPSPolicy: { QPSTotal: 100 },
      };
      t.mock.method(globalThis, 'fetch', async (_url: string, init: any) => {
        const action = init.headers['X-TC-Action'];
        const body = JSON.parse(init.body);
        assert.equal(body.EnvId, 'target-env');
        calls.push({ action, body });
        let response: any;
        switch (action) {
          case 'DescribeEnvInfo': response = { EnvInfo: { EnvBaseInfo: { Functions: [{ Backend: 'cbf' }] } } }; break;
          case 'DescribeHTTPServiceRoute': response = { Domains: [{ Domain: 'example.test', DomainType: 'HTTPSERVICE', IsDefault: true, Routes: [existingRoute] }] }; break;
          case 'CreateFunction': response = { Error: { Code: 'ResourceInUse.FunctionName', Message: 'already exists' } }; break;
          case 'GetFunction': response = {
            Status: 'Active', Namespace: wrongNamespace ? 'other-env' : 'target-env', Type: 'HTTP',
            Environment: { Variables: [{ Key: 'EXISTING', Value: 'preserved' }, { Key: 'REFERENCE', ValueFrom: { SecretKeyRef: { Name: 'test' } } }] },
          }; break;
          case 'UpdateFunctionCode': response = {}; break;
          case 'UpdateFunctionConfiguration': response = {}; break;
          case 'ModifyHTTPServiceRoute': Object.assign(existingRoute, body.Domain.Routes[0]); response = {}; break;
          default: throw new Error(`非预期云 API ${action}`);
        }
        return Response.json({ Response: response });
      });
      const result = await runFunctionsModule(loadConfig(join(dir, 'config.json')));
      if (wrongNamespace) {
        assert.equal(result.status, 'failed');
        assert.match(result.functions[0].deployError!, /Namespace/);
        assert.ok(!calls.some((c) => c.action.startsWith('Update')));
      } else {
        assert.equal(result.status, 'success', result.detail);
        assert.equal(result.functions[0].deployed, true);
        const configuration = calls.find((c) => c.action === 'UpdateFunctionConfiguration')!.body;
        assert.deepEqual(configuration.Environment.Variables.find((v: any) => v.Key === 'REFERENCE'), { Key: 'REFERENCE', ValueFrom: { SecretKeyRef: { Name: 'test' } } });
        assert.equal(configuration.Environment.Variables.find((v: any) => v.Key === 'EXISTING').Value, 'preserved');
        assert.deepEqual(calls.find((c) => c.action === 'ModifyHTTPServiceRoute')!.body.Domain.Routes[0].QPSPolicy, { QPSTotal: 100 });
        assert.ok(!calls.some((c) => c.action === 'CreateApiKey'));
        assert.equal(calls.find((c) => c.action === 'CreateFunction')!.body.Type, 'HTTP');
        assert.equal(calls.find((c) => c.action === 'CreateFunction')!.body.Handler, 'scf_bootstrap');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
