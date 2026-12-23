import type { Plugin } from 'esbuild';
import { gunzipSync } from 'node:zlib';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadEmbeddedAssets } from './assets.ts';
import type { FunctionSource } from './scan.ts';

const RUNTIME_DIR = fileURLToPath(new URL('./runtime/', import.meta.url));
let embeddedCompilerPath: string | undefined;
/** @supabase/server 子路径 -> runtime 目录下的文件名 */
const SUPABASE_SERVER_FILES: Record<string, string> = {
  '@supabase/server': 'supabase-server.mjs',
  '@supabase/server/core': 'supabase-server-core.mjs',
  '@supabase/server/adapters/hono': 'supabase-server-hono.mjs',
};

type EsbuildBuild = typeof import('esbuild').build;

/** 发布物使用内嵌 WASM，不访问 npm；源码开发模式使用锁定的 esbuild 依赖。 */
async function loadEsbuild(): Promise<EsbuildBuild> {
  const embedded = await loadEmbeddedAssets();
  if (!embedded) {
    const compiler = createRequire(import.meta.url)('esbuild') as typeof import('esbuild');
    return compiler.build;
  }
  if (!embeddedCompilerPath) {
    const dir = mkdtempSync(join(tmpdir(), 'cloudbase-migrate-compiler-'));
    process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
    for (const [name, data] of Object.entries(embedded.compiler)) {
      const destination = join(dir, name);
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, gunzipSync(Buffer.from(data, 'base64')), { mode: 0o600 });
    }
    embeddedCompilerPath = join(dir, 'lib/main.js');
  }
  const mod = await import(pathToFileURL(embeddedCompilerPath).href);
  return (mod.build ?? mod.default.build) as EsbuildBuild;
}

/** 把内嵌的 runtime 文件与 supabase-js 落到输出缓存目录，返回可直接给 esbuild 解析的路径 */
async function prepareEmbeddedAssets(outDir: string): Promise<{
  supabaseServerPaths: Record<string, string>;
  embeddedSupabaseJs?: string;
}> {
  const embedded = await loadEmbeddedAssets();
  if (!embedded) {
    const supabaseServerPaths: Record<string, string> = {};
    for (const [spec, file] of Object.entries(SUPABASE_SERVER_FILES)) {
      supabaseServerPaths[spec] = join(RUNTIME_DIR, file);
    }
    return { supabaseServerPaths };
  }
  const runtimeDir = join(outDir, '.cache', 'runtime');
  mkdirSync(runtimeDir, { recursive: true });
  const supabaseServerPaths: Record<string, string> = {};
  for (const [spec, file] of Object.entries(SUPABASE_SERVER_FILES)) {
    const code = embedded.runtime[file];
    if (!code) continue;
    const target = join(runtimeDir, file);
    writeFileSync(target, code);
    supabaseServerPaths[spec] = target;
  }
  let embeddedSupabaseJs: string | undefined;
  if (embedded.supabaseJs) {
    const vendorDir = join(outDir, '.cache', 'vendor');
    mkdirSync(vendorDir, { recursive: true });
    embeddedSupabaseJs = join(vendorDir, 'supabase-js.mjs');
    writeFileSync(embeddedSupabaseJs, embedded.supabaseJs);
  }
  return { supabaseServerPaths, embeddedSupabaseJs };
}

const DENO_SHIM_MODULE = 'cloudbase-deno-shim';
const SUPABASE_SHIM_MODULE = 'cloudbase-supabase-shim';

const DENO_SHIM_CODE = `
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
const g = globalThis;
if (!g.Deno) {
  class DenoError extends Error {}
  g.Deno = {
    serve(handler) {
      g.__cloudbaseFunctionHandler = handler;
      return { finished: new Promise(() => {}), shutdown: async () => {}, ref() {}, unref() {} };
    },
    env: {
      get(key, fallback) {
        const v = process.env[key];
        if (v !== undefined) return v;
        // CloudBase 平台保留 SUPABASE_/CLOUDBASE_ 前缀变量名，部署时用 CB_ 前缀传入
        const cb = process.env['CB_' + key];
        if (cb !== undefined) return cb;
        if (key === 'CLOUDBASE_GATEWAY_URL') return process.env.CB_GATEWAY_URL;
        if (key === 'CLOUDBASE_API_KEY') return process.env.CB_API_KEY;
        return fallback;
      },
      set(key, value) { process.env[key] = value; },
      delete(key) { delete process.env[key]; },
      toObject() { return { ...process.env }; },
    },
    errors: { NotFound: DenoError, PermissionDenied: DenoError, BadResource: DenoError, NotCapable: DenoError, AddrInUse: DenoError, Interrupted: DenoError, AlreadyExists: DenoError, TimedOut: DenoError },
    version: { deno: '1.x-compat', v8: process.version, typescript: 'compat' },
    cron(name, schedule, handler) {
      // CloudBase 云函数环境不做进程内定时，调度由 pg_cron / 定时触发器接管
      g.__cloudbaseCronHandlers = g.__cloudbaseCronHandlers || [];
      g.__cloudbaseCronHandlers.push({ name, schedule, handler });
      return { name, schedule };
    },
  };
}
function resolveModuleHandler(mod) {
  // 兼容 Supabase 新模板：export default { fetch }，以及 export default (req) => Response
  const d = mod && mod.default;
  if (!d) return undefined;
  if (typeof d === 'function') return d;
  if (typeof d.fetch === 'function') return (req) => d.fetch(req);
  return undefined;
}
// HTTP 云函数：在 9000 端口起 Node HTTP 服务，原样保留 Request/Response（状态码、头、流式响应）
export function serveHttp(mod, port) {
  const server = createServer(async (req, res) => {
    try {
      const handler = resolveModuleHandler(mod) || g.__cloudbaseFunctionHandler;
      if (!handler) throw new Error('未找到函数入口：需要 Deno.serve(handler) 或 export default { fetch }');
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) v.forEach((x) => headers.append(k, x));
        else if (v !== undefined) headers.set(k, v);
      }
      const method = req.method || 'GET';
      const hasBody = method !== 'GET' && method !== 'HEAD';
      const request = new Request('http://' + (req.headers.host || 'localhost') + (req.url || '/'), {
        method,
        headers,
        body: hasBody ? Readable.toWeb(req) : undefined,
        duplex: hasBody ? 'half' : undefined,
      });
      const response = await handler(request, { remoteAddr: { transport: 'tcp', hostname: req.socket.remoteAddress || '', port: req.socket.remotePort || 0 } });
      const outHeaders = {};
      response.headers.forEach((v, k) => {
        if (k === 'set-cookie') return;
        outHeaders[k] = v;
      });
      const cookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
      if (cookies.length) outHeaders['set-cookie'] = cookies;
      res.writeHead(response.status, response.statusText || undefined, outHeaders);
      if (!response.body || method === 'HEAD') return res.end();
      await pipeline(Readable.fromWeb(response.body), res);
    } catch {
      if (res.headersSent) return res.destroy();
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Internal Server Error' }));
    }
  });
  server.listen(port);
  return server;
}
export function dispatchHttp(event, context, mod) {
  // 模块自身的默认导出优先（每个产物独立），其次是 Deno.serve 注册的处理器
  const handler = resolveModuleHandler(mod) || g.__cloudbaseFunctionHandler;
  if (!handler) return Promise.reject(new Error('未找到函数入口：需要 Deno.serve(handler) 或 export default { fetch }'));
  const http = event.httpMethod ? event : (context && context.httpContext) || null;
  const method = (http && (http.httpMethod || (http.http && http.http.method))) || event.httpMethod || event.requestContext?.http?.method || 'GET';
  const rawHeaders = (http && http.headers) || event.headers || {};
  const headers = new Headers(rawHeaders);
  const urlStr = http && http.url;
  let pathname = event.path || '/';
  let search = '';
  if (urlStr) {
    try { const u = new URL(urlStr); pathname = u.pathname || '/'; search = u.search || ''; } catch {}
  }
  const qs = search || (event.queryStringParameters ? '?' + new URLSearchParams(event.queryStringParameters).toString() : '');
  let body;
  if (method !== 'GET' && method !== 'HEAD') {
    if (event && typeof event === 'object' && !('body' in event) && !('httpMethod' in event)) {
      // CloudBase 云接入会直接把请求体 JSON 解析后作为 event 传入
      body = JSON.stringify(event);
    } else if (event && event.body != null) {
      body = event.isBase64Encoded ? Buffer.from(event.body, 'base64') : event.body;
    }
  }
  const request = new Request('http://localhost' + pathname + qs, { method, headers, body });
  return Promise.resolve(handler(request)).then(async (response) => {
    const outHeaders = {};
    response.headers.forEach((v, k) => { outHeaders[k] = v; });
    const buf = Buffer.from(await response.arrayBuffer());
    const wantBase64 = Boolean(event.isBase64Encoded);
    return {
      statusCode: response.status,
      headers: outHeaders,
      body: wantBase64 ? buf.toString('base64') : buf.toString('utf8'),
      isBase64Encoded: wantBase64,
    };
  });
}
`;

function supabaseShimCode(realPath: string): string {
  return `
import * as real from ${JSON.stringify(realPath)};
export * from ${JSON.stringify(realPath)};

// CloudBase 运行态提供 Supabase 兼容端点（/supabase），@supabase/supabase-js 直接替换 URL + Key 即可，
// 不需要改写请求路径；无标准 Supabase 环境变量时回退到运行时注入的兼容端点配置。
export function createClient(url, key, options = {}) {
  const resolvedUrl = url || process.env.SUPABASE_URL || process.env.CB_SUPABASE_URL || process.env.CB_GATEWAY_URL || '';
  const resolvedKey = key || process.env.SUPABASE_ANON_KEY || process.env.CB_SUPABASE_ANON_KEY ||
    process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.CB_SUPABASE_SERVICE_ROLE_KEY || process.env.CB_API_KEY || '';
  return real.createClient(resolvedUrl, resolvedKey, options);
}
`;
}

/** HTTP 云函数启动脚本：按运行时目录查找 node，兜底 PATH 中的 node */
export const SCF_BOOTSTRAP = `#!/bin/bash
for n in /var/lang/node24/bin/node /var/lang/node22/bin/node /var/lang/node20/bin/node /var/lang/node18/bin/node; do
  if [ -x "$n" ]; then exec "$n" index.mjs; fi
done
exec node index.mjs
`;

/** npm:pkg@range/sub、npm:@scope/pkg@range/sub -> pkg/sub（去掉版本范围，保留子路径） */
export function stripNpmSpecifier(specifier: string): string {
  const spec = specifier.replace(/^npm:/, '');
  const m = /^(@[^/@]+\/[^/@]+|[^/@]+)(?:@[^/]*)?(\/.*)?$/.exec(spec);
  return m ? m[1] + (m[2] ?? '') : spec;
}

function findSupabaseJs(startDir: string): string | undefined {
  // 从函数项目向上查找它自己的 @supabase/supabase-js 依赖
  let dir = startDir;
  for (;;) {
    try {
      return createRequire(join(dir, 'noop.js')).resolve('@supabase/supabase-js');
    } catch {
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return undefined;
}

function remoteLoader(url: string): 'js' | 'ts' | 'tsx' | 'jsx' | 'json' {
  const path = url.split('?')[0];
  if (path.endsWith('.ts')) return 'ts';
  if (path.endsWith('.tsx')) return 'tsx';
  if (path.endsWith('.jsx')) return 'jsx';
  if (path.endsWith('.json')) return 'json';
  return 'js';
}

function createAliasPlugin(aliases: Record<string, string> | undefined): Plugin {
  const entries = Object.entries(aliases ?? {});
  return {
    name: 'cloudbase-aliases',
    setup(buildApi) {
      if (entries.length === 0) return;
      const aliasMap = new Map(entries);
      buildApi.onResolve({ filter: /.*/ }, async (args) => {
        const target = aliasMap.get(args.path);
        if (!target) return null;
        if (target.startsWith('.') || target.startsWith('/')) return { path: target };
        return buildApi.resolve(target, { resolveDir: args.resolveDir, kind: args.kind });
      });
    },
  };
}

function createPlugin(options: {
  functionsDir: string;
  cacheDir: string;
  supabaseJsPath?: string;
  supabaseServerPaths: Record<string, string>;
}): Plugin {
  return {
    name: 'cloudbase-edge-compat',
    setup(buildApi) {
      buildApi.onResolve({ filter: new RegExp(`^${DENO_SHIM_MODULE}$`) }, () => ({
        path: DENO_SHIM_MODULE,
        namespace: 'cloudbase-shim',
      }));
      buildApi.onLoad({ filter: new RegExp(`^${DENO_SHIM_MODULE}$`), namespace: 'cloudbase-shim' }, () => ({
        contents: DENO_SHIM_CODE,
        loader: 'js',
      }));

      buildApi.onResolve({ filter: /^@supabase\/server(\/.*)?$/ }, (args) => {
        const target = options.supabaseServerPaths[args.path];
        if (!target) {
          return { errors: [{ text: `暂不支持 ${args.path}，可通过 modules.functions.aliases 指向自定义适配模块` }] };
        }
        return { path: target };
      });

      buildApi.onResolve({ filter: /^@supabase\/supabase-js$/ }, (args) => {
        if (args.importer === SUPABASE_SHIM_MODULE) return undefined;
        if (!options.supabaseJsPath) {
          return { errors: [{ text: '找不到 @supabase/supabase-js 依赖，无法生成兼容适配层' }] };
        }
        return { path: SUPABASE_SHIM_MODULE, namespace: 'cloudbase-shim' };
      });
      buildApi.onLoad({ filter: new RegExp(`^${SUPABASE_SHIM_MODULE}$`), namespace: 'cloudbase-shim' }, () => ({
        contents: supabaseShimCode(options.supabaseJsPath as string),
        loader: 'js',
        resolveDir: dirname(options.supabaseJsPath as string),
      }));

      buildApi.onResolve({ filter: /^npm:/ }, async (args) => {
        return buildApi.resolve(stripNpmSpecifier(args.path), { resolveDir: args.resolveDir, kind: args.kind });
      });

      buildApi.onResolve({ filter: /^(https?:\/\/|jsr:)/ }, (args) => {
        const url = args.path.startsWith('jsr:')
          ? `https://esm.sh/jsr/${args.path.slice(4)}`
          : args.path;
        return { path: url, namespace: 'cloudbase-remote' };
      });
      buildApi.onLoad({ filter: /.*/, namespace: 'cloudbase-remote' }, async (args) => {
        mkdirSync(options.cacheDir, { recursive: true });
        const cacheKey = createHash('sha256').update(args.path).digest('hex');
        const cacheFile = join(options.cacheDir, `${cacheKey}.txt`);
        let contents: string;
        if (existsSync(cacheFile)) {
          contents = readFileSync(cacheFile, 'utf8');
        } else {
          const res = await fetch(args.path);
          if (!res.ok) {
            return { errors: [{ text: `拉取远程依赖失败 ${args.path}: HTTP ${res.status}` }] };
          }
          contents = await res.text();
          writeFileSync(cacheFile, contents);
        }
        return { contents, loader: remoteLoader(args.path) };
      });
    },
  };
}

export interface BuildFunctionResult {
  built: boolean;
  outputFile?: string;
  error?: string;
}

export interface BuildFunctionOptions {
  /** 云函数类型：http（默认）生成 scf_bootstrap + 9000 端口服务；event 生成 exports.main */
  type?: 'http' | 'event';
  /** 按需适配器：在 Deno shim 之后、函数入口之前执行 */
  adapters?: string[];
  /** import 模块别名：平台专有模块 -> 本地适配模块/包 */
  aliases?: Record<string, string>;
}

export async function buildFunction(
  fn: FunctionSource,
  functionsDir: string,
  outDir: string,
  options: BuildFunctionOptions = {},
): Promise<BuildFunctionResult> {
  const fnOutDir = join(outDir, fn.name);
  const outfile = join(fnOutDir, 'index.mjs');
  mkdirSync(fnOutDir, { recursive: true });
  const adapterImports = (options.adapters ?? []).map((a) => `import ${JSON.stringify(a)};`).join('\n');
  const type = options.type ?? 'http';
  const entryCode = type === 'http'
    ? `
import ${JSON.stringify(DENO_SHIM_MODULE)};
${adapterImports}
import * as __cloudbaseFunctionModule from ${JSON.stringify(fn.entry)};
import { serveHttp } from ${JSON.stringify(DENO_SHIM_MODULE)};
export const server = serveHttp(__cloudbaseFunctionModule, Number(process.env.PORT ?? 9000));
`
    : `
import ${JSON.stringify(DENO_SHIM_MODULE)};
${adapterImports}
import * as __cloudbaseFunctionModule from ${JSON.stringify(fn.entry)};
import { dispatchHttp } from ${JSON.stringify(DENO_SHIM_MODULE)};
export async function main(event, context) {
  return dispatchHttp(event, context, __cloudbaseFunctionModule);
}
`;
  const { supabaseServerPaths, embeddedSupabaseJs } = await prepareEmbeddedAssets(outDir);
  const supabaseJsPath =
    findSupabaseJs(fn.dir) ??
    embeddedSupabaseJs ??
    // 源码模式下回退到迁移工具自带的依赖
    findSupabaseJs(dirname(fileURLToPath(import.meta.url)));
  let build: EsbuildBuild;
  try {
    build = await loadEsbuild();
  } catch (err) {
    return { built: false, error: err instanceof Error ? err.message : String(err) };
  }
  try {
    await build({
      stdin: { contents: entryCode, resolveDir: fn.dir, sourcefile: 'cloudbase-entry.ts', loader: 'ts' },
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node18',
      outfile,
      absWorkingDir: functionsDir,
      plugins: [
        createAliasPlugin(options.aliases),
        createPlugin({ functionsDir, cacheDir: join(outDir, '.cache'), supabaseJsPath, supabaseServerPaths }),
      ],
      logLevel: 'silent',
      minify: true,
      legalComments: 'none',
      banner: { js: '// 由 cloudbase-migration 兼容适配层生成\nimport { createRequire as __cbCreateRequire } from "node:module"; const require = __cbCreateRequire(import.meta.url);' },
    });
    writeFileSync(
      join(fnOutDir, 'package.json'),
      JSON.stringify({ name: fn.name, version: '1.0.0', type: 'module', main: 'index.mjs' }, null, 2) + '\n',
    );
    const bootstrap = join(fnOutDir, 'scf_bootstrap');
    if (type === 'http') {
      writeFileSync(bootstrap, SCF_BOOTSTRAP, { mode: 0o755 });
      chmodSync(bootstrap, 0o755);
    } else if (existsSync(bootstrap)) {
      rmSync(bootstrap);
    }
    return { built: true, outputFile: outfile };
  } catch (err) {
    const e = err as { errors?: Array<{ text: string }>; message?: string };
    const msg = e.errors?.map((x) => x.text).join('; ') ?? e.message ?? String(err);
    return { built: false, error: msg };
  }
}
