import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const output = resolve(root, '../../skills/cloudbase-migration/scripts/cloudbase-migrate.mjs');
const vendor = await build({
  absWorkingDir: root,
  entryPoints: ['node_modules/@supabase/supabase-js/dist/index.mjs'],
  bundle: true, platform: 'node', format: 'esm', target: 'node22', minify: true,
  legalComments: 'inline', write: false,
});
const runtimeDir = join(root, 'src/modules/functions/runtime');
const runtime = Object.fromEntries(readdirSync(runtimeDir).sort().map((name) => [name, readFileSync(join(runtimeDir, name), 'utf8')]));
const wasmDir = dirname(require.resolve('esbuild-wasm/package.json'));
function portableGzipBase64(content) {
  const compressed = gzipSync(content, { level: 9 });
  compressed[9] = 255; // Normalize the platform-specific gzip OS header byte.
  return compressed.toString('base64');
}
const compiler = Object.fromEntries([
  'lib/main.js', 'bin/esbuild', 'wasm_exec.js', 'wasm_exec_node.js', 'esbuild.wasm', 'package.json', 'LICENSE.md',
].map((name) => [name, portableGzipBase64(readFileSync(join(wasmDir, name)))]));
const result = await build({
  absWorkingDir: root,
  entryPoints: ['src/cli.ts'],
  outfile: output,
  bundle: true, platform: 'node', format: 'esm', target: 'node22', minify: true,
  legalComments: 'inline', write: false, metafile: true,
  external: ['esbuild'], // 仅源码模式分支；发布物始终使用内嵌 WASM
  banner: { js: 'import { createRequire as __cbRequire } from "node:module"; const require = __cbRequire(import.meta.url);' },
  plugins: [{
    name: 'migration-assets',
    setup(api) {
      api.onResolve({ filter: /^cloudbase-migration:embedded-assets$/ }, () => ({ path: 'assets', namespace: 'migration-assets' }));
      api.onLoad({ filter: /.*/, namespace: 'migration-assets' }, () => ({
        contents: `export const assets = ${JSON.stringify({ runtime, supabaseJs: vendor.outputFiles[0].text, compiler })};`,
        loader: 'js',
      }));
      api.onResolve({ filter: /^pg-native$/ }, () => ({ path: 'pg-native', namespace: 'optional-native' }));
      api.onLoad({ filter: /.*/, namespace: 'optional-native' }, () => ({ contents: 'throw new Error("此工具使用 pg 的 JavaScript 实现，不支持 pg-native");' }));
    },
  }],
});
const bytes = result.outputFiles[0].contents;
if (process.argv.includes('--check')) {
  const normalizeEmbeddedGzipHeaders = (content) =>
    Buffer.from(content).toString('utf8').replace(/"(H4sI[A-Za-z0-9+/=]+)"/g, (match, encoded) => {
      const compressed = Buffer.from(encoded, 'base64');
      if (compressed.length < 10 || compressed[0] !== 0x1f || compressed[1] !== 0x8b) return match;
      compressed[9] = 255;
      return `"${compressed.toString('base64')}"`;
    });
  if (
    !existsSync(output) ||
    normalizeEmbeddedGzipHeaders(bytes) !== normalizeEmbeddedGzipHeaders(readFileSync(output))
  ) {
    throw new Error('迁移工具单文件产物已过期，请运行 npm run build（config/source/tools/cloudbase-migration）');
  }
  console.log('迁移工具单文件产物与源码一致');
} else {
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, bytes);
  chmodSync(output, 0o755);
  console.log(`已生成 ${output}（${(bytes.length / 1024 / 1024).toFixed(2)} MiB）`);
}
