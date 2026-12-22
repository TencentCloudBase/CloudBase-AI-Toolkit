import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { scanFunctions } from '../src/modules/functions/scan.ts';
import { runFunctionsModule } from '../src/modules/functions/index.ts';
import type { ResolvedConfig } from '../src/types.ts';

function makeFunctionsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cb-mig-fn-'));
  mkdirSync(join(dir, 'hello'), { recursive: true });
  writeFileSync(
    join(dir, 'hello', 'index.ts'),
    `Deno.serve(async (req) => {
  const url = new URL(req.url);
  const name = Deno.env.get('GREETING') ?? 'cloudbase';
  return new Response(JSON.stringify({ path: url.pathname, name }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
});
`,
  );
  mkdirSync(join(dir, 'worker'), { recursive: true });
  writeFileSync(
    join(dir, 'worker', 'index.ts'),
    `Deno.serve(async () => {
  const text = await Deno.readTextFile('./x.txt');
  return new Response(text);
});
`,
  );
  mkdirSync(join(dir, 'realtime'), { recursive: true });
  writeFileSync(
    join(dir, 'realtime', 'index.ts'),
    `import { createClient } from '@supabase/supabase-js';
Deno.serve(async () => {
  const supabase = createClient('http://x', 'k');
  const ch = supabase.channel('room');
  return new Response(JSON.stringify(ch));
});
`,
  );
  writeFileSync(join(dir, 'config.toml'), `[functions.hello]\nverify_jwt = false\n`);
  return dir;
}

test('scanFunctions 区分可改写与需容器保真运行的函数', () => {
  const dir = makeFunctionsDir();
  try {
    const sources = scanFunctions(dir);
    const byName = Object.fromEntries(sources.map((s) => [s.name, s]));
    assert.equal(byName.hello.tier, 'rewrite');
    assert.equal(byName.hello.verifyJwt, false);
    assert.equal(byName.worker.tier, 'container');
    assert.match(byName.worker.reasons.join(';'), /Deno\.readTextFile|Deno\.serve/);
    assert.equal(byName.realtime.tier, 'container');
    assert.match(byName.realtime.reasons.join(';'), /Realtime|\.channel/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runFunctionsModule 构建可改写的函数并产出兼容性清单，main 可响应 HTTP 事件', async () => {
  const dir = makeFunctionsDir();
  const outDir = mkdtempSync(join(tmpdir(), 'cb-mig-fn-out-'));
  try {
    const cfg = {
      id: 'unit-fn',
      configPath: join(dir, 'config.yaml'),
      source: { provider: 'supabase', databaseUrl: '', functionsDir: dir },
      target: { mode: 'direct' },
      modules: {
        schema: { enabled: false },
        data: { enabled: false, transport: 'copy', concurrency: 1, chunkRows: 100, fastLoad: true, snapshot: true },
        auth: { enabled: false, passwordHash: 'auto', includeAnonymous: true },
        functions: { enabled: true, sourceDir: dir, outDir, type: 'event', deploy: false },
      },
      statePath: join(outDir, 'state.sqlite'),
      reportPath: join(outDir, 'report.json'),
    } as unknown as ResolvedConfig;
    const result = await runFunctionsModule(cfg);
    assert.equal(result.status, 'success');
    assert.equal(result.functions.length, 3);
    const hello = result.functions.find((f) => f.name === 'hello')!;
    assert.equal(hello.built, true);
    assert.ok(hello.outputFile && existsSync(hello.outputFile));
    assert.equal(result.manifestPath !== undefined && existsSync(result.manifestPath), true);

    process.env.GREETING = 'hi';
    const mod = await import(pathToFileURL(hello.outputFile!).href + `?t=${Date.now()}`);
    const response = await mod.main({ path: '/hello', httpMethod: 'GET', headers: {} }, {});
    assert.equal(response.statusCode, 200);
    const body = JSON.parse(response.body);
    assert.equal(body.path, '/hello');
    assert.equal(body.name, 'hi');
  } finally {
    delete process.env.GREETING;
    rmSync(dir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('按需适配器：平台专有 API 默认判容器，配置 adapters 后可改写并执行', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-mig-fn-adapter-'));
  const outDir = mkdtempSync(join(tmpdir(), 'cb-mig-fn-adapt-out-'));
  try {
    mkdirSync(join(dir, 'platform'), { recursive: true });
    writeFileSync(
      join(dir, 'platform', 'index.ts'),
      `EdgeRuntime.waitUntil(Promise.resolve());
Deno.serve(async () => {
  const g = globalThis as any;
  return new Response(JSON.stringify({ edge: g.EdgeRuntime != null, ai: g.Supabase?.ai ?? null }));
});
`,
    );
    const adapterPath = join(dir, 'adapter-edge.ts');
    writeFileSync(
      adapterPath,
      `const g = globalThis as any;
g.EdgeRuntime = { waitUntil: (p: any) => { Promise.resolve(p).catch(() => {}); } };
g.Supabase = { ai: { session: 'stub' } };
`,
    );

    const without = scanFunctions(dir);
    const noAdapter = without.find((s) => s.name === 'platform')!;
    assert.equal(noAdapter.tier, 'container');
    assert.ok(noAdapter.reasons.some((r) => r.includes('EdgeRuntime.waitUntil')));
    assert.equal(
      noAdapter.platformApis.find((a) => a.name === 'EdgeRuntime.waitUntil')?.adapted,
      false,
    );

    const withAdapters = scanFunctions(dir, { adapters: [adapterPath] });
    const adapted = withAdapters.find((s) => s.name === 'platform')!;
    assert.equal(adapted.tier, 'rewrite');
    assert.equal(adapted.platformApis.find((a) => a.name === 'EdgeRuntime.waitUntil')?.adapted, true);

    const cfg = {
      id: 'unit-fn-adapter',
      configPath: join(dir, 'config.yaml'),
      source: { provider: 'supabase', databaseUrl: '', functionsDir: dir },
      target: {},
      modules: {
        schema: { enabled: false },
        data: { enabled: false, transport: 'copy', concurrency: 1, chunkRows: 100, fastLoad: true, snapshot: true },
        auth: { enabled: false, passwordHash: 'auto', includeAnonymous: true },
        realtime: { enabled: false },
        cron: { enabled: false },
        functions: { enabled: true, sourceDir: dir, outDir, type: 'event', deploy: false, adapters: [adapterPath] },
      },
      statePath: join(outDir, 'state.sqlite'),
      reportPath: join(outDir, 'report.json'),
    } as unknown as ResolvedConfig;
    const result = await runFunctionsModule(cfg);
    const report = result.functions.find((f) => f.name === 'platform')!;
    assert.equal(report.built, true);
    assert.equal(report.platformApis?.find((a) => a.name === 'EdgeRuntime.waitUntil')?.adapted, true);
    assert.deepEqual(report.adapters, [adapterPath]);

    const mod = await import(pathToFileURL(report.outputFile!).href + `?t=${Date.now()}`);
    const response = await mod.main({ path: '/', httpMethod: 'GET', headers: {} }, {});
    assert.equal(response.statusCode, 200);
    const body = JSON.parse(response.body);
    assert.equal(body.edge, true);
    assert.equal(body.ai?.session, 'stub');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('函数模块别名：平台专有模块 alias 到本地适配模块', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-mig-fn-alias-'));
  const outDir = mkdtempSync(join(tmpdir(), 'cb-mig-fn-alias-out-'));
  try {
    mkdirSync(join(dir, 'aliased'), { recursive: true });
    writeFileSync(
      join(dir, 'aliased', 'index.ts'),
      `import { platformValue } from '@platform/sdk';
Deno.serve(async () => new Response(JSON.stringify({ value: platformValue() })));
`,
    );
    const adapterPath = join(dir, 'platform-sdk-adapter.ts');
    writeFileSync(adapterPath, `export function platformValue(): string { return 'adapted'; }\n`);

    const cfg = {
      id: 'unit-fn-alias',
      configPath: join(dir, 'config.yaml'),
      source: { provider: 'supabase', databaseUrl: '', functionsDir: dir },
      target: {},
      modules: {
        schema: { enabled: false },
        data: { enabled: false, transport: 'copy', concurrency: 1, chunkRows: 100, fastLoad: true, snapshot: true },
        auth: { enabled: false, passwordHash: 'auto', includeAnonymous: true },
        realtime: { enabled: false },
        cron: { enabled: false },
        functions: {
          type: 'event',
          enabled: true,
          sourceDir: dir,
          outDir,
          deploy: false,
          aliases: { '@platform/sdk': adapterPath },
        },
      },
      statePath: join(outDir, 'state.sqlite'),
      reportPath: join(outDir, 'report.json'),
    } as unknown as ResolvedConfig;
    const result = await runFunctionsModule(cfg);
    const report = result.functions.find((f) => f.name === 'aliased')!;
    assert.equal(report.built, true);
    const mod = await import(pathToFileURL(report.outputFile!).href + `?t=${Date.now()}`);
    const response = await mod.main({ path: '/', httpMethod: 'GET', headers: {} }, {});
    assert.equal(response.statusCode, 200);
    assert.equal(JSON.parse(response.body).value, 'adapted');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('stripNpmSpecifier 去掉版本范围并保留子路径', async () => {
  const { stripNpmSpecifier } = await import('../src/modules/functions/build.ts');
  assert.equal(stripNpmSpecifier('npm:@supabase/server@1'), '@supabase/server');
  assert.equal(stripNpmSpecifier('npm:@supabase/server@^1.2/core'), '@supabase/server/core');
  assert.equal(stripNpmSpecifier('npm:hono@4/cors'), 'hono/cors');
  assert.equal(stripNpmSpecifier('npm:zod'), 'zod');
});

test('withSupabase / export default { fetch }：扫描识别 auth 模式并给出 verify_jwt 提示', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-mig-fn-ws-scan-'));
  try {
    mkdirSync(join(dir, 'job'), { recursive: true });
    writeFileSync(
      join(dir, 'job', 'index.ts'),
      `import { withSupabase } from 'npm:@supabase/server@1';
export default { fetch: withSupabase({ auth: ['secret', 'secret:automations'] }, async () => Response.json({ ok: true })) };
`,
    );
    mkdirSync(join(dir, 'noentry'), { recursive: true });
    writeFileSync(join(dir, 'noentry', 'index.ts'), `export const x = 1;\n`);
    const byName = Object.fromEntries(scanFunctions(dir).map((s) => [s.name, s]));
    assert.equal(byName.job.tier, 'rewrite');
    assert.equal(byName.job.platformApis.find((a) => a.name === '@supabase/server')?.support, 'builtin');
    assert.ok(byName.job.warnings.some((w) => w.includes('verify_jwt')));
    assert.ok(byName.job.warnings.some((w) => w.includes('SUPABASE_SECRET_KEYS')));
    assert.equal(byName.noentry.tier, 'container');
    assert.match(byName.noentry.reasons.join(';'), /未找到函数入口/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('withSupabase 在 CloudBase 云函数中按 auth 模式鉴权，ctx 客户端走兼容端点', async () => {
  const { createServer } = await import('node:http');
  const seen: Array<{ path: string; auth?: string; apikey?: string }> = [];
  const server = createServer((req, res) => {
    seen.push({ path: req.url ?? '', auth: req.headers.authorization, apikey: req.headers.apikey as string });
    res.setHeader('content-type', 'application/json');
    if (req.url?.startsWith('/auth/v1/user')) {
      if (req.headers.authorization === 'Bearer good-user-token') {
        res.end(JSON.stringify({ id: 'user-1', email: 'alice@example.com', role: 'authenticated', aud: 'env' }));
      } else {
        res.statusCode = 401;
        res.end(JSON.stringify({ code: 401, msg: 'invalid token', message: 'invalid token' }));
      }
      return;
    }
    if (req.url?.startsWith('/rest/v1/todos')) {
      res.end(JSON.stringify([{ auth: req.headers.authorization ?? null, apikey: req.headers.apikey ?? null }]));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;

  const dir = mkdtempSync(join(tmpdir(), 'cb-mig-fn-ws-'));
  const outDir = mkdtempSync(join(tmpdir(), 'cb-mig-fn-ws-out-'));
  const saved = { ...process.env };
  try {
    mkdirSync(join(dir, 'todos'), { recursive: true });
    writeFileSync(
      join(dir, 'todos', 'index.ts'),
      `import { withSupabase } from 'npm:@supabase/server@1';
export default {
  fetch: withSupabase({ auth: 'user' }, async (_req, ctx) => {
    const { data, error } = await ctx.supabase.from('todos').select('*');
    return Response.json({ user: ctx.userClaims?.id, email: ctx.userClaims?.email, mode: ctx.authMode, rows: data, error: error?.message ?? null });
  }),
};
`,
    );
    mkdirSync(join(dir, 'job'), { recursive: true });
    writeFileSync(
      join(dir, 'job', 'index.ts'),
      `import { withSupabase } from 'npm:@supabase/server@1';
export default {
  fetch: withSupabase({ auth: ['secret', 'publishable'] }, async (_req, ctx) => {
    const { data } = await ctx.supabaseAdmin.from('todos').select('*');
    return Response.json({ mode: ctx.authMode, rows: data });
  }),
};
`,
    );
    mkdirSync(join(dir, 'plain'), { recursive: true });
    writeFileSync(join(dir, 'plain', 'index.ts'), `export default { fetch: async (req: Request) => Response.json({ path: new URL(req.url).pathname }) };\n`);
    writeFileSync(join(dir, 'config.toml'), `[functions.job]\nverify_jwt = false\n`);

    // 部署时注入的 CloudBase 兼容端点配置（CB_ 前缀规避平台保留变量名）
    process.env.CB_SUPABASE_URL = `http://127.0.0.1:${port}`;
    process.env.CB_SUPABASE_ANON_KEY = 'pub-key';
    process.env.CB_SUPABASE_SERVICE_ROLE_KEY = 'secret-key';

    const cfg = {
      id: 'unit-fn-ws',
      configPath: join(dir, 'config.yaml'),
      source: { provider: 'supabase', databaseUrl: '', functionsDir: dir },
      target: {},
      modules: {
        schema: { enabled: false },
        data: { enabled: false, transport: 'copy', concurrency: 1, chunkRows: 100, fastLoad: true, snapshot: true },
        auth: { enabled: false, passwordHash: 'auto', includeAnonymous: true },
        realtime: { enabled: false },
        cron: { enabled: false },
        functions: { enabled: true, sourceDir: dir, outDir, type: 'event', deploy: false },
      },
      statePath: join(outDir, 'state.sqlite'),
      reportPath: join(outDir, 'report.json'),
    } as unknown as ResolvedConfig;
    const result = await runFunctionsModule(cfg);
    assert.equal(result.status, 'success', JSON.stringify(result.functions.map((f) => [f.name, f.error])));
    const load = async (name: string) => {
      const fn = result.functions.find((f) => f.name === name)!;
      assert.equal(fn.built, true, fn.error);
      return import(pathToFileURL(fn.outputFile!).href + `?t=${Date.now()}`);
    };
    const call = (mod: any, headers: Record<string, string>, httpMethod = 'GET') =>
      mod.main({ path: '/', httpMethod, headers }, {});

    const plain = await load('plain');
    const plainRes = await call(plain, {});
    assert.equal(plainRes.statusCode, 200);
    assert.equal(JSON.parse(plainRes.body).path, '/');

    const todos = await load('todos');
    const denied = await call(todos, {});
    assert.equal(denied.statusCode, 401);
    assert.equal(JSON.parse(denied.body).code, 'MISSING_CREDENTIAL');
    assert.equal(JSON.parse((await call(todos, { apikey: 'pub-key' })).body).code, 'UNUSABLE_CREDENTIAL');
    const bad = await call(todos, { authorization: 'Bearer bad-token' });
    assert.equal(bad.statusCode, 401);
    const ok = await call(todos, { authorization: 'Bearer good-user-token' });
    assert.equal(ok.statusCode, 200, ok.body);
    const okBody = JSON.parse(ok.body);
    assert.equal(okBody.user, 'user-1');
    assert.equal(okBody.email, 'alice@example.com');
    assert.equal(okBody.mode, 'user');
    assert.equal(okBody.rows[0].auth, 'Bearer good-user-token');
    assert.equal(okBody.rows[0].apikey, 'pub-key');
    assert.equal(ok.headers['access-control-allow-origin'], '*');
    const preflight = await call(todos, {}, 'OPTIONS');
    assert.equal(preflight.statusCode, 200);

    const job = await load('job');
    const wrong = await call(job, { apikey: 'wrong' });
    assert.equal(wrong.statusCode, 401);
    assert.equal(JSON.parse(wrong.body).code, 'INVALID_API_KEY');
    const secretRes = await call(job, { apikey: 'secret-key' });
    assert.equal(secretRes.statusCode, 200);
    const secretBody = JSON.parse(secretRes.body);
    assert.equal(secretBody.mode, 'secret');
    assert.equal(secretBody.rows[0].apikey, 'secret-key');
    const pubRes = await call(job, { apikey: 'pub-key' });
    assert.equal(JSON.parse(pubRes.body).mode, 'publishable');
  } finally {
    process.env = saved;
    server.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});
