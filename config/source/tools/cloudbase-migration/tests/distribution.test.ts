import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildFunction } from '../src/modules/functions/build.ts';
import { scanFunctions } from '../src/modules/functions/scan.ts';
import { zipDirectory } from '../src/modules/functions/zip.ts';
import { CloudApi } from '../src/target/cloudApi.ts';

const bundle = fileURLToPath(new URL('../../../skills/cloudbase-migration/scripts/cloudbase-migrate.mjs', import.meta.url));

async function exerciseHttp(file: string) {
  const savedPort = process.env.PORT;
  process.env.PORT = '0';
  const { server } = await import(pathToFileURL(file).href);
  try {
    if (!server.listening) await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    const response = await fetch(`${origin}/binary?q=yes`, { method: 'PATCH', body: new Uint8Array([0, 128, 255]) });
    assert.equal(response.status, 201);
    assert.equal(response.headers.get('x-method'), 'PATCH');
    assert.equal(response.headers.get('x-query'), 'yes');
    assert.equal(response.headers.getSetCookie().length, 2);
    assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [0, 128, 255]);
    const streaming = await fetch(`${origin}/stream`);
    const reader = streaming.body!.getReader();
    const first = await reader.read();
    assert.equal(new TextDecoder().decode(first.value), 'data: first\n\n');
    await fetch(`${origin}/release`);
    assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: second\n\n');
    await reader.cancel();
    assert.equal((await fetch(origin, { method: 'HEAD' })).status, 201);
    const failed = await fetch(`${origin}/error`);
    assert.equal(failed.status, 500);
    assert.doesNotMatch(await failed.text(), /secret-example/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    if (savedPort === undefined) delete process.env.PORT;
    else process.env.PORT = savedPort;
  }
}

const httpSource = `let pending;
export default { async fetch(req) {
  const url = new URL(req.url);
  if (url.pathname === '/error') throw new Error('secret-example');
  if (url.pathname === '/stream') return new Response(new ReadableStream({ start(c) { pending = c; c.enqueue(new TextEncoder().encode('data: first\\n\\n')); } }), { headers: { 'content-type': 'text/event-stream' } });
  if (url.pathname === '/release') { pending.enqueue(new TextEncoder().encode('data: second\\n\\n')); pending.close(); return new Response('ok'); }
  return new Response(req.method === 'HEAD' ? null : await req.arrayBuffer(), { status: 201, headers: [['x-method', req.method], ['x-query', url.searchParams.get('q') || ''], ['set-cookie', 'a=1'], ['set-cookie', 'b=2']] });
} };`;

test('HTTP 默认构建保留二进制、方法、Cookie 与 SSE 增量流，异常不泄露内容', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'migration-http-'));
  try {
    mkdirSync(join(dir, 'functions/hello'), { recursive: true });
    writeFileSync(join(dir, 'functions/hello/index.ts'), httpSource);
    const result = await buildFunction(scanFunctions(join(dir, 'functions'))[0], join(dir, 'functions'), join(dir, 'out'));
    assert.equal(result.built, true, result.error);
    assert.equal(statSync(join(dir, 'out/hello/scf_bootstrap')).mode & 0o777, 0o755);
    await exerciseHttp(result.outputFile!);
    const zip = zipDirectory(join(dir, 'out/hello'));
    assert.equal(zip.readUInt32LE(0), 0x04034b50);
    assert.ok(zip.includes(Buffer.from('scf_bootstrap')));
    let found = false;
    for (let offset = 0; offset + 46 < zip.length; offset++) {
      if (zip.readUInt32LE(offset) !== 0x02014b50) continue;
      const nameLength = zip.readUInt16LE(offset + 28);
      if (zip.subarray(offset + 46, offset + 46 + nameLength).toString() !== 'scf_bootstrap') continue;
      assert.equal(zip.readUInt32LE(offset + 38) >>> 16 & 0o777, 0o755);
      found = true;
    }
    assert.ok(found);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('发布单文件在无 node_modules、无 npm 的目录独立编译 withSupabase 并运行', { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'migration-distribution-'));
  try {
    copyFileSync(bundle, join(dir, 'cloudbase-migrate.mjs'));
    mkdirSync(join(dir, 'bin'));
    symlinkSync(process.execPath, join(dir, 'bin/node'));
    mkdirSync(join(dir, 'functions/hello'), { recursive: true });
    writeFileSync(join(dir, 'functions/hello/index.ts'), `import { withSupabase } from 'npm:@supabase/server@1';\n${httpSource.replace('async fetch(req)', "fetch: withSupabase({ auth: 'none', env: { url: 'http://127.0.0.1:1', publishableKeys: { default: 'test' }, secretKeys: { default: 'test' } } }, async (req) =>").replace(/\} \};$/, '}) };')}`);
    writeFileSync(join(dir, 'migration.json'), JSON.stringify({
      source: { apiUrl: 'http://127.0.0.1:1', serviceRoleKey: 'test-only', functionsDir: './functions' },
      target: { envId: 'test-env', region: 'ap-shanghai' },
      preflight: { checkSourceApi: false },
      modules: { schema: { enabled: false }, data: { enabled: false }, auth: { enabled: false }, storage: { enabled: false }, realtime: { enabled: false }, cron: { enabled: false }, functions: { enabled: true, deploy: false } },
    }));
    const env = { PATH: join(dir, 'bin'), HOME: dir, NODE_OPTIONS: '' };
    assert.match(execFileSync(process.execPath, [join(dir, 'cloudbase-migrate.mjs'), '--help'], { cwd: dir, env, encoding: 'utf8' }), /cloudbase-migrate/);
    try {
      execFileSync(process.execPath, [join(dir, 'cloudbase-migrate.mjs'), 'migrate', '--config', join(dir, 'migration.json'), '--modules', 'functions'], { cwd: dir, env, timeout: 45_000 });
    } catch (error) {
      const manifestPath = join(dir, 'out/functions/functions-manifest.json');
      throw new Error(existsSync(manifestPath) ? readFileSync(manifestPath, 'utf8') : String(error));
    }
    assert.ok(!existsSync(join(dir, 'node_modules')));
    const manifest = JSON.parse(readFileSync(join(dir, 'out/functions/functions-manifest.json'), 'utf8'));
    assert.equal(manifest.functions[0].handler, 'scf_bootstrap');
    assert.equal(manifest.functions[0].built, true, manifest.functions[0].error);
    await exerciseHttp(join(dir, 'out/functions/hello/index.mjs'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('TC3 客户端固定目标 EnvId，识别 DescribeEnvInfo 嵌套返回与云 API 错误', async (t) => {
  const calls: any[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: any) => {
    calls.push({ body: JSON.parse(init.body), action: init.headers['X-TC-Action'] });
    return Response.json({ Response: { EnvInfo: { EnvBaseInfo: { Functions: [{ Backend: 'cbf' }] } } } });
  });
  const api = new CloudApi({ envId: 'target', region: 'ap-shanghai', secretId: 'test', secretKey: 'test' });
  await api.tcb('GetFunction', { EnvId: 'wrong', FunctionName: 'hello' });
  assert.equal(calls[0].body.EnvId, 'target');
  assert.equal((await api.envInfo())?.Functions[0].Backend, 'cbf');
});
