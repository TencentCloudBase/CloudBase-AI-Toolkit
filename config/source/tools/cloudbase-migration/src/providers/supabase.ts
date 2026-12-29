import { resolve as resolvePath } from 'node:path';
import { connectSourcePg } from '../pg.ts';
import { introspectSchema } from '../schema/introspect.ts';
import {
  CLOUDBASE_RESERVED_SCHEMAS,
  CLOUDBASE_STANDARD_ROLES,
  SUPABASE_PLATFORM_SCHEMAS,
} from '../schema/rules.ts';
import type { ModuleName, ResolvedConfig, RoleStrategy, SourceConfig } from '../types.ts';
import type {
  IntrospectProfile,
  LoadPlanOptions,
  ModuleCapability,
  SourceProbeResult,
  SourceProvider,
  SourceResolveContext,
  TargetAuthMethod,
} from './types.ts';

function envValue(name: unknown): string | undefined {
  if (typeof name !== 'string' || !name) return undefined;
  if (process.env[name] !== undefined) return process.env[name];
  // 兼容在 *Env 字段里直接填字面值（例如连接串、AKID 密钥）；纯大写变量名视为未定义的环境变量
  if (/^[A-Z][A-Z0-9_]*$/.test(name)) return undefined;
  return name;
}

function resolveLocalPath(baseDir: string, p: string | undefined): string | undefined {
  if (!p) return undefined;
  return p.startsWith('.') || !p.startsWith('/') ? resolvePath(baseDir, p) : p;
}

function required(value: string | undefined, label: string, hints: string[]): string {
  if (value !== undefined && value !== '') return value;
  throw new Error(`缺少必填入参 ${label}（可通过 ${hints.join(' / ')} 提供）`);
}

function parseRoleStrategy(value: unknown): RoleStrategy {
  if (value === undefined || value === null || value === '') return 'strip';
  if (value === 'strip' || value === 'map') return value;
  throw new Error(`source.roleStrategy 只支持 strip 或 map，收到 ${JSON.stringify(value)}`);
}

function parseRoleMap(value: unknown): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`source.roleMap 必须是字符串键值映射对象，收到 ${JSON.stringify(value)}`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v !== 'string' || k === '' || v === '') {
      throw new Error(`source.roleMap 的键值都必须是非空字符串，收到 ${JSON.stringify(k)}: ${JSON.stringify(v)}`);
    }
    out[k] = v;
  }
  return out;
}

function resolveSource(ctx: SourceResolveContext): SourceConfig {
  const { rawSource: source, rawModules: modules, baseDir, overrides } = ctx;

  const apiUrl =
    overrides.sourceApiUrl ??
    (source.apiUrl as string | undefined) ??
    envValue(source.apiUrlEnv) ??
    process.env.SUPABASE_URL;
  if (apiUrl && !/^https?:\/\//i.test(apiUrl)) {
    throw new Error(`source.apiUrl 必须是 http(s) URL：${apiUrl}`);
  }

  const serviceRoleKey =
    overrides.sourceServiceRoleKey ??
    (source.serviceRoleKey as string | undefined) ??
    envValue(source.serviceRoleKeyEnv) ??
    process.env.SUPABASE_SERVICE_ROLE_KEY;

  const databaseUrl =
    overrides.sourceDatabaseUrl ??
    envValue(source.databaseUrlEnv) ??
    (source.databaseUrl as string | undefined) ??
    process.env.SUPABASE_DB_URL;

  const functionsDirRaw =
    overrides.sourceFunctionsDir ??
    (modules.functions?.sourceDir as string | undefined) ??
    (source.functionsDir as string | undefined) ??
    process.env.SUPABASE_FUNCTIONS_DIR;

  const roleStrategy = parseRoleStrategy(source.roleStrategy);
  const roleMap = parseRoleMap(source.roleMap);

  return {
    provider: 'supabase',
    apiUrl: required(apiUrl, 'source.apiUrl', ['--source-api-url', 'SUPABASE_URL', 'source.apiUrl']).replace(/\/+$/, ''),
    serviceRoleKey: required(serviceRoleKey, 'source.serviceRoleKey', [
      '--source-service-role-key',
      'SUPABASE_SERVICE_ROLE_KEY',
      'source.serviceRoleKeyEnv',
    ]),
    databaseUrl,
    functionsDir: resolveLocalPath(baseDir, functionsDirRaw),
    roleStrategy,
    ...(roleMap ? { roleMap } : {}),
  };
}

async function probeSource(cfg: ResolvedConfig): Promise<SourceProbeResult> {
  if (!cfg.preflight.checkSourceApi) return { checked: false, ok: true };
  const url = `${cfg.source.apiUrl}/auth/v1/admin/users?per_page=1`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        apikey: cfg.source.serviceRoleKey ?? '',
        Authorization: `Bearer ${cfg.source.serviceRoleKey ?? ''}`,
      } as Record<string, string>,
      signal: controller.signal,
    });
    if (res.status === 200) return { checked: true, ok: true };
    if (res.status === 401 || res.status === 403) {
      return { checked: true, ok: false, error: `serviceRoleKey 无效或权限不足（HTTP ${res.status}）` };
    }
    return { checked: true, ok: false, error: `源端 API 探测失败（HTTP ${res.status}）` };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { checked: true, ok: false, error: `无法访问源端 API ${cfg.source.apiUrl}：${message}` };
  } finally {
    clearTimeout(timer);
  }
}

function deriveCapabilities(
  cfg: ResolvedConfig,
  authMethod: TargetAuthMethod,
  options: { targetDbUnavailable?: boolean } = {},
): Record<ModuleName, ModuleCapability> {
  const hasSourceDb = Boolean(cfg.source.databaseUrl);
  const hasTargetDb = Boolean(cfg.target.databaseUrl) && !options.targetDbUnavailable;
  // Allow AK/SK cloud-API fallback even when target.apiKey is also provided for storage.
  const hasAkSk = authMethod === 'aksk' || Boolean(cfg.target.secretId && cfg.target.secretKey);

  const schema: ModuleCapability = !hasSourceDb
    ? { executable: false, reason: '缺少 source.databaseUrl，无法读取源端结构' }
    : hasTargetDb
      ? { executable: true, channel: 'direct' }
      : hasAkSk
        ? { executable: true, channel: 'migration-api' }
        : authMethod === 'none'
          ? { executable: false, reason: '缺少 target.databaseUrl 与目标端认证（CLI/API Key/AK/SK）' }
          : {
              executable: false,
              reason: `官方 PG migration API 通道当前需要腾讯云 AK/SK（当前认证方式：${authMethod}），或提供 target.databaseUrl 走直连`,
            };

  const data: ModuleCapability =
    cfg.modules.data.transport === 'dts'
      ? {
          executable: false,
          channel: 'dts',
          reason:
            'DTS 为可选文档流程：需按 DTS 文档在腾讯云 DTS 控制台/API 创建全量与增量任务，工具不自动编排；完成后运行 verify，或明确不用 DTS 时改用 transport: copy 回退',
        }
      : !hasSourceDb
        ? { executable: false, reason: '数据搬运需要 source.databaseUrl' }
        : hasTargetDb
          ? { executable: true, channel: cfg.modules.data.transport }
          : hasAkSk
            ? { executable: true, channel: 'sql-api' }
            : { executable: false, reason: '数据搬运需要 target.databaseUrl，或腾讯云 AK/SK 走 ExecutePGSQL 小数据量兜底' };

  const auth: ModuleCapability = !hasSourceDb
    ? { executable: false, reason: 'Auth 账号迁移需要 source.databaseUrl' }
    : hasTargetDb
      ? { executable: true, channel: 'direct' }
      : hasAkSk
        ? { executable: true, channel: 'sql-api' }
        : { executable: false, reason: 'Auth 账号迁移需要 target.databaseUrl，或腾讯云 AK/SK 走 ExecutePGSQL 兜底' };

  const realtime: ModuleCapability = !hasSourceDb
    ? { executable: false, reason: 'Realtime 迁移需要 source.databaseUrl 读取 publication' }
    : hasTargetDb
      ? { executable: true, channel: 'direct' }
      : hasAkSk
        ? { executable: true, channel: 'sql-api' }
        : { executable: false, reason: 'Realtime 迁移需要 target.databaseUrl，或腾讯云 AK/SK 走云 API（含 enablePGRealtime）' };

  const cron: ModuleCapability = !hasSourceDb
    ? { executable: false, reason: 'pg_cron 任务迁移需要 source.databaseUrl 读取 cron.job' }
    : hasTargetDb
      ? { executable: true, channel: 'direct' }
      : hasAkSk
        ? { executable: true, channel: 'sql-api' }
        : { executable: false, reason: 'pg_cron 任务迁移需要 target.databaseUrl，或腾讯云 AK/SK 走云 API' };

  const hasSourceApi = Boolean(cfg.source.apiUrl && cfg.source.serviceRoleKey);
  const hasTargetApiKey = Boolean(cfg.target.apiKey);
  const storage: ModuleCapability = !hasSourceApi
    ? { executable: false, reason: 'Storage 迁移需要 source.apiUrl 与 source.serviceRoleKey' }
    : hasTargetApiKey
      ? { executable: true, channel: 'storage-api' }
      : {
          executable: false,
          reason:
            'Storage 迁移需要目标端 API Key（target.auth.apiKeyEnv / CLOUDBASE_API_KEY / --target-api-key）调用 PG Storage HTTP API',
        };

  const hasFunctionsDir = Boolean(cfg.source.functionsDir);
  const functions: ModuleCapability = hasFunctionsDir
    ? { executable: true, channel: 'adapter' }
    : { executable: false, reason: '启用 functions 模块需要 source.functionsDir（supabase/functions 目录）' };

  return { schema, data, auth, storage, realtime, cron, functions };
}

function rewriteAuthUidFromConfig(cfg: ResolvedConfig): IntrospectProfile['rewriteAuthUid'] {
  const mode = cfg.modules.schema.authUidCast ?? 'auto';
  if (mode === 'none') return false;
  if (mode === 'uuid') return true;
  return 'auto';
}

function skipAuthUsersUuidFkFromConfig(cfg: ResolvedConfig): IntrospectProfile['skipAuthUsersUuidFk'] {
  const mode = cfg.modules.schema.authUsersFk ?? 'auto';
  if (mode === 'keep') return false;
  if (mode === 'skip') return true;
  return 'auto';
}

function getIntrospectProfile(cfg: ResolvedConfig): IntrospectProfile {
  return {
    ignoredSchemas: SUPABASE_PLATFORM_SCHEMAS,
    reservedTargetSchemas: CLOUDBASE_RESERVED_SCHEMAS,
    rewriteAuthUid: rewriteAuthUidFromConfig(cfg),
    skipAuthUsersUuidFk: skipAuthUsersUuidFkFromConfig(cfg),
    inspectSupabaseObjects: true,
    roleStrategy: cfg.source.roleStrategy ?? 'strip',
    roleMap: cfg.source.roleMap,
    allowedTargetRoles: CLOUDBASE_STANDARD_ROLES,
  };
}

async function loadPlan(cfg: ResolvedConfig, options: LoadPlanOptions = {}) {
  if (!cfg.source.databaseUrl) {
    throw new Error('需要 source.databaseUrl 才能读取源端结构');
  }
  const source = await connectSourcePg(cfg.source.databaseUrl);
  try {
    return await introspectSchema(source, {
      includeSchemas: cfg.modules.schema.includeSchemas,
      excludeSchemas: cfg.modules.schema.excludeSchemas,
      includeTables: cfg.modules.schema.includeTables,
      excludeTables: cfg.modules.schema.excludeTables,
      dataIncludeTables: cfg.modules.data.includeTables,
      dataExcludeTables: cfg.modules.data.excludeTables,
      profile: options.profile ?? getIntrospectProfile(cfg),
      targetProbe: options.targetProbe,
    });
  } finally {
    await source.end();
  }
}

export const supabaseProvider: SourceProvider = {
  name: 'supabase',
  description: '标准 Supabase project（PostgreSQL + Auth/Realtime/pg_cron/Edge Functions）',
  resolveSource,
  probeSource,
  deriveCapabilities,
  getIntrospectProfile,
  loadPlan,
};
