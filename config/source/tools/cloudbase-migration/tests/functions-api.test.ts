import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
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
        modules: { functions: { enabled: true, deploy: true, entry: 'both', opa: 'off', env: { CB_SUPABASE_ANON_KEY: 'publishable-test-key' } } },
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

async function runDeploy(t: any, opts: {
  config?: Record<string, unknown>;
  configToml?: string;
  actions: (action: string, body: any) => any;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'migration-api-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'functions/hello'), { recursive: true });
  writeFileSync(join(dir, 'functions/hello/index.ts'), 'export default { fetch: () => new Response("ok") };');
  if (opts.configToml) writeFileSync(join(dir, 'functions/config.toml'), opts.configToml);
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    source: { apiUrl: 'http://127.0.0.1:1', serviceRoleKey: 'source-test-key', functionsDir: './functions' },
    target: { envId: 'target-env', region: 'ap-shanghai', auth: { secretId: 'test', secretKey: 'test', apiKey: 'api-test-key' } },
    modules: { functions: { enabled: true, deploy: true, env: { CB_SUPABASE_ANON_KEY: 'publishable-test-key' }, ...(opts.config ?? {}) } },
  }));
  const calls: Array<{ action: string; body: any }> = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: any) => {
    const action = init.headers['X-TC-Action'];
    const body = JSON.parse(init.body);
    calls.push({ action, body });
    const defaults: Record<string, any> = {
      DescribeEnvInfo: { EnvInfo: { EnvBaseInfo: { Functions: [{ Backend: 'cbf' }] } } },
      CreateFunction: {},
      GetFunction: { Status: 'Active', Namespace: 'target-env', Type: 'HTTP', Environment: { Variables: [] } },
    };
    return Response.json({ Response: action in defaults && !opts.actions ? defaults[action] : opts.actions(action, body) });
  });
  const result = await runFunctionsModule(loadConfig(join(dir, 'config.json')));
  return { result, calls, dir };
}

test('默认 http-api：不创建网关路由，URL 指向 /v1/functions/<name>，OPA 默认仅生成策略文件', async (t) => {
  const { result, calls } = await runDeploy(t, {
    actions: (action) => {
      if (action === 'DescribeEnvInfo') return { EnvInfo: { EnvBaseInfo: { Functions: [{ Backend: 'cbf' }] } } };
      if (action === 'CreateFunction') return {};
      if (action === 'GetFunction') return { Status: 'Active', Namespace: 'target-env', Type: 'HTTP', Environment: { Variables: [] } };
      throw new Error(`非预期云 API ${action}`);
    },
  });
  assert.equal(result.status, 'success', result.detail);
  assert.equal(result.functions[0].deployed, true);
  assert.equal(result.functions[0].url, 'https://target-env.api.tcloudbasegateway.com/v1/functions/hello');
  assert.equal(result.functions[0].gatewayUrl, undefined);
  assert.ok(!calls.some((c) => /HTTPServiceRoute/.test(c.action)));
  assert.ok(!calls.some((c) => /EnvConfig/.test(c.action)));
  assert.equal(result.opa?.status, 'pending');
  const rego = readFileSync(join(result.manifestPath!, '..', 'opa-policy.rego'), 'utf8');
  assert.match(rego, /^package authz\.user/);
  assert.match(rego, /input\.cloudbase\.resource_type == "functions"/);
  assert.match(rego, /not input\.subject\.auth_type == "unauthenticated"/);
});

test('gatewayUrl 覆盖：国际站域名用于函数 URL 与兼容端点', async (t) => {
  const { result, calls } = await runDeploy(t, {
    config: { entry: 'http-api', opa: 'off', gatewayUrl: 'https://target-env.api.intl.tcloudbasegateway.com' },
    actions: (action) => {
      if (action === 'DescribeEnvInfo') return { EnvInfo: { EnvBaseInfo: { Functions: [{ Backend: 'cbf' }] } } };
      if (action === 'CreateFunction') return {};
      if (action === 'GetFunction') return { Status: 'Active', Namespace: 'target-env', Type: 'HTTP', Environment: { Variables: [] } };
      throw new Error(`非预期云 API ${action}`);
    },
  });
  assert.equal(result.status, 'success', result.detail);
  assert.equal(result.functions[0].url, 'https://target-env.api.intl.tcloudbasegateway.com/v1/functions/hello');
  const configuration = calls.find((c) => c.action === 'CreateFunction')!.body;
  assert.equal(
    configuration.Environment.Variables.find((v: any) => v.Key === 'CB_SUPABASE_URL').Value,
    'https://target-env.api.intl.tcloudbasegateway.com/supabase',
  );
  assert.match(result.detail ?? '', /https:\/\/target-env\.api\.intl\.tcloudbasegateway\.com\/v1\/functions/);
});

test('opa=auto 且现有策略为空：写入 authz.user.rego，verify 检查通过', async (t) => {
  const { result, calls } = await runDeploy(t, {
    config: { opa: 'auto' },
    actions: (action, body) => {
      if (action === 'DescribeEnvInfo') return { EnvInfo: { EnvBaseInfo: { Functions: [{ Backend: 'cbf' }] } } };
      if (action === 'CreateFunction') return {};
      if (action === 'GetFunction') return { Status: 'Active', Namespace: 'target-env', Type: 'HTTP', Environment: { Variables: [] } };
      if (action === 'DescribeEnvConfig') return { Item: { Key: 'authz.user.rego', Value: '' } };
      if (action === 'ModifyEnvConfig') return {};
      throw new Error(`非预期云 API ${action}`);
    },
  });
  assert.equal(result.opa?.status, 'written');
  const write = calls.find((c) => c.action === 'ModifyEnvConfig')!;
  assert.equal(write.body.Key, 'authz.user.rego');
  assert.equal(write.body.EnvId, 'target-env');
  assert.match(write.body.Value, /package authz\.user/);
});

test('opa=auto 保留已有策略并合并；超限时放弃写入', async (t) => {
  const { calls } = await runDeploy(t, {
    config: { opa: 'auto' },
    actions: (action) => {
      if (action === 'DescribeEnvInfo') return { EnvInfo: { EnvBaseInfo: { Functions: [{ Backend: 'cbf' }] } } };
      if (action === 'CreateFunction') return {};
      if (action === 'GetFunction') return { Status: 'Active', Namespace: 'target-env', Type: 'HTTP', Environment: { Variables: [] } };
      if (action === 'DescribeEnvConfig') return { Item: { Key: 'authz.user.rego', Value: 'package authz.user\n\ndefault allow := false\n\nallow if {\n  input.cloudbase.resource_type == "storages"\n  input.subject.auth_type == "administrator"\n}\n' } };
      if (action === 'ModifyEnvConfig') return {};
      throw new Error(`非预期云 API ${action}`);
    },
  });
  const value = calls.find((c) => c.action === 'ModifyEnvConfig')!.body.Value;
  assert.match(value, /resource_type == "storages"/);
  assert.equal((value.match(/^package /gm) ?? []).length, 1);
  assert.match(value, /resource_type == "functions"/);

  const big = await runDeploy(t, {
    config: { opa: 'auto' },
    actions: (action) => {
      if (action === 'DescribeEnvInfo') return { EnvInfo: { EnvBaseInfo: { Functions: [{ Backend: 'cbf' }] } } };
      if (action === 'CreateFunction') return {};
      if (action === 'GetFunction') return { Status: 'Active', Namespace: 'target-env', Type: 'HTTP', Environment: { Variables: [] } };
      if (action === 'DescribeEnvConfig') return { Item: { Key: 'authz.user.rego', Value: `package authz.user\n\n# ${'x'.repeat(2100)}\n` } };
      throw new Error(`非预期云 API ${action}`);
    },
  });
  assert.equal(big.result.opa?.status, 'pending');
  assert.ok(!big.calls.some((c) => c.action === 'ModifyEnvConfig'));
});

test('verify_jwt=false 的公开函数生成不要求 JWT 的 OPA 规则；混合场景不自动写入', async (t) => {
  const { result, calls } = await runDeploy(t, {
    config: { opa: 'auto' },
    configToml: '[functions.hello]\nverify_jwt = false\n',
    actions: (action) => {
      if (action === 'DescribeEnvInfo') return { EnvInfo: { EnvBaseInfo: { Functions: [{ Backend: 'cbf' }] } } };
      if (action === 'CreateFunction') return {};
      if (action === 'GetFunction') return { Status: 'Active', Namespace: 'target-env', Type: 'HTTP', Environment: { Variables: [] } };
      if (action === 'DescribeEnvConfig') return { Item: { Key: 'authz.user.rego', Value: '' } };
      if (action === 'ModifyEnvConfig') return {};
      throw new Error(`非预期云 API ${action}`);
    },
  });
  assert.equal(result.functions[0].verifyJwt, false);
  assert.equal(result.opa?.status, 'written');
  const rego = calls.find((c) => c.action === 'ModifyEnvConfig')!.body.Value;
  assert.match(rego, /allow if \{\n  input\.cloudbase\.resource_type == "functions"\n\}/);
  assert.ok(!rego.includes('unauthenticated'));
});
