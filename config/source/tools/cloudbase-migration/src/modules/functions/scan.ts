import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import type { FunctionCompatReport } from '../../types.ts';

export interface PlatformApiUsage {
  name: string;
  support: 'builtin' | 'adapter';
  adapted: boolean;
}

export interface FunctionSource {
  name: string;
  dir: string;
  entry: string;
  verifyJwt: boolean;
  files: string[];
  tier: 'rewrite' | 'container';
  reasons: string[];
  adapters: string[];
  platformApis: PlatformApiUsage[];
  /** 不影响可改写判定、但迁移后需关注的事项（如 auth 模式与 verify_jwt 组合） */
  warnings: string[];
}

export interface ScanOptions {
  /** 全局适配器模块 */
  adapters?: string[];
  /** 按函数名追加的适配器模块 */
  functionAdapters?: Record<string, string[]>;
}

/** Deno shim 内置已经支持的成员 */
const BUILTIN_DENO_MEMBERS = new Set(['serve', 'env', 'errors', 'cron', 'version']);

/** 工具内置适配的 @supabase/server 模块路径 */
const BUILTIN_SUPABASE_SERVER = new Set(['@supabase/server', '@supabase/server/core', '@supabase/server/adapters/hono']);
const SUPABASE_SERVER_IMPORT_RE = /['"](?:npm:)?@supabase\/server(?:@[^'"/]*)?(\/[^'"]*)?['"]/g;
const AUTH_OPTION_RE = /\bauth\s*:\s*(\[[^\]]*\]|'[^']*'|"[^"]*")/g;

/** 从源码中提取 withSupabase / createSupabaseContext / verifyAuth 声明的 auth 模式 */
export function extractAuthModes(text: string): string[] {
  const modes = new Set<string>();
  for (const m of text.matchAll(AUTH_OPTION_RE)) {
    for (const lit of m[1].matchAll(/['"]([^'"]+)['"]/g)) modes.add(lit[1]);
  }
  return [...modes];
}

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listTsFiles(full));
    } else if (/\.(ts|tsx|js|mjs|jsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function readFunctionConfig(functionsDir: string): Record<string, { verify_jwt?: boolean }> {
  const configPath = join(functionsDir, 'config.toml');
  if (!existsSync(configPath)) return {};
  try {
    const raw = parseToml(readFileSync(configPath, 'utf8')) as Record<string, any>;
    return (raw?.functions ?? {}) as Record<string, { verify_jwt?: boolean }>;
  } catch {
    return {};
  }
}

function findEntry(dir: string, name: string): string | undefined {
  for (const candidate of ['index.ts', 'index.tsx', 'index.js', 'index.mjs', `${name}.ts`, `${name}.js`]) {
    const p = join(dir, candidate);
    if (existsSync(p) && statSync(p).isFile()) return p;
  }
  return undefined;
}

function relFile(file: string): string {
  return file.split('/').slice(-2).join('/');
}

export function scanFunctions(functionsDir: string, options: ScanOptions = {}): FunctionSource[] {
  if (!existsSync(functionsDir)) return [];
  const cfg = readFunctionConfig(functionsDir);
  const sharedFiles = existsSync(join(functionsDir, '_shared')) ? listTsFiles(join(functionsDir, '_shared')) : [];
  const sources: FunctionSource[] = [];

  for (const entry of readdirSync(functionsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name === '_shared' || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const dir = join(functionsDir, entry.name);
    const entryFile = findEntry(dir, entry.name);
    if (!entryFile) continue;
    const files = [...listTsFiles(dir), ...sharedFiles];
    const reasons: string[] = [];
    const warnings: string[] = [];
    const fnAdapters = [...(options.adapters ?? []), ...(options.functionAdapters?.[entry.name] ?? [])];
    const hasAdapters = fnAdapters.length > 0;
    const platformMap = new Map<string, PlatformApiUsage>();
    const authModes = new Set<string>();

    const recordApi = (name: string, support: 'builtin' | 'adapter', file: string) => {
      if (platformMap.has(name)) return;
      const adapted = support === 'adapter' && hasAdapters;
      platformMap.set(name, { name, support, adapted });
      if (support === 'adapter' && !adapted) {
        reasons.push(`平台专有 API：${name}（${relFile(file)}），可通过 modules.functions.adapters 按需适配`);
      }
    };

    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(/\bDeno\.([A-Za-z_]\w*)/g)) {
        const member = m[1];
        const builtin = BUILTIN_DENO_MEMBERS.has(member);
        recordApi(`Deno.${member}`, builtin ? 'builtin' : 'adapter', file);
      }
      for (const m of text.matchAll(/\bEdgeRuntime\.([A-Za-z_]\w*)/g)) {
        recordApi(`EdgeRuntime.${m[1]}`, 'adapter', file);
      }
      for (const m of text.matchAll(/\bSupabase\.([A-Za-z_]\w*)/g)) {
        recordApi(`Supabase.${m[1]}`, 'adapter', file);
      }
      if (/\.channel\s*\(/.test(text)) {
        recordApi('Realtime.channel', 'adapter', file);
      }
      let usesSupabaseServer = false;
      for (const m of text.matchAll(SUPABASE_SERVER_IMPORT_RE)) {
        usesSupabaseServer = true;
        const mod = `@supabase/server${m[1] ?? ''}`;
        recordApi(mod, BUILTIN_SUPABASE_SERVER.has(mod) ? 'builtin' : 'adapter', file);
      }
      if (usesSupabaseServer) {
        for (const mode of extractAuthModes(text)) authModes.add(mode);
      }
    }

    // 入口形态：Deno.serve(handler) 或 Supabase 新模板 export default { fetch }
    const entryText = readFileSync(entryFile, 'utf8');
    const hasDenoServe = files.some((f) => /\bDeno\.serve\s*\(/.test(readFileSync(f, 'utf8')));
    if (!hasDenoServe && !/\bexport\s+default\b/.test(entryText)) {
      reasons.push(`未找到函数入口（${relFile(entryFile)} 既没有 Deno.serve 也没有 export default）`);
    }

    const verifyJwt = cfg[entry.name]?.verify_jwt ?? true;
    if (authModes.size > 0) {
      const modes = [...authModes];
      if (verifyJwt && !modes.includes('user')) {
        warnings.push(
          `withSupabase 使用 ${modes.join('/')} 模式但 verify_jwt=true：CloudBase 访问路径会开启登录鉴权拦截 apikey 调用，建议在 config.toml 设 verify_jwt = false`,
        );
      }
      for (const mode of modes) {
        const [kind, name] = mode.split(':');
        if ((kind === 'secret' || kind === 'publishable') && name && name !== 'default' && name !== '*') {
          warnings.push(
            `auth: '${mode}' 需要具名 key：在 modules.functions.env 提供 ${kind === 'secret' ? 'SUPABASE_SECRET_KEYS' : 'SUPABASE_PUBLISHABLE_KEYS'}（JSON，含 "${name}"）`,
          );
        }
        if (!['user', 'none', 'secret', 'publishable'].includes(kind)) {
          reasons.push(`withSupabase 使用了未支持的 auth 模式：${mode}`);
        }
      }
    }

    const dedupReasons = [...new Set(reasons)];
    const tier: 'rewrite' | 'container' = dedupReasons.length > 0 ? 'container' : 'rewrite';
    sources.push({
      name: entry.name,
      dir,
      entry: entryFile,
      verifyJwt,
      files,
      tier,
      reasons: dedupReasons,
      adapters: fnAdapters,
      platformApis: [...platformMap.values()],
      warnings: [...new Set(warnings)],
    });
  }
  return sources.sort((a, b) => a.name.localeCompare(b.name));
}

export function toCompatReport(src: FunctionSource): FunctionCompatReport {
  return {
    name: src.name,
    tier: src.tier,
    reasons: src.reasons,
    verifyJwt: src.verifyJwt,
    entry: src.entry,
    platformApis: src.platformApis,
    adapters: src.adapters,
    warnings: src.warnings,
  };
}
