import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { parse } from 'yaml';
import type {
  AuthModuleConfig,
  CronModuleConfig,
  DataModuleConfig,
  FunctionsModuleConfig,
  InputOverrides,
  ModuleName,
  RealtimeModuleConfig,
  ResolvedConfig,
  SchemaModuleConfig,
  StorageModuleConfig,
} from './types.ts';
import { DEFAULT_SOURCE_PROVIDER, getSourceProvider } from './providers/registry.ts';
import { DEFAULT_TUS_CHUNK_BYTES, DEFAULT_TUS_THRESHOLD_BYTES } from './modules/storage.ts';

export type { InputOverrides } from './types.ts';

function envValue(name: string | undefined): string | undefined {
  if (!name) return undefined;
  if (process.env[name] !== undefined) return process.env[name];
  // 兼容在 *Env 字段里直接填字面值（例如连接串、AKID 密钥）；纯大写变量名视为未定义的环境变量
  if (/^[A-Z][A-Z0-9_]*$/.test(name)) return undefined;
  return name;
}

function resolvePath(baseDir: string, p: string | undefined): string | undefined {
  if (!p) return undefined;
  return isAbsolute(p) ? p : resolve(baseDir, p);
}

function detectCliLogin(): boolean {
  if (process.env.CLOUDBASE_CLI_LOGGED_IN === '0') return false;
  if (process.env.CLOUDBASE_CLI_LOGGED_IN === '1') return true;
  const candidates = [
    join(homedir(), '.config/cloudbase/credentials.json'),
    join(homedir(), '.cloudbase/credentials.json'),
    join(homedir(), '.tcb/credentials.json'),
  ];
  return candidates.some((p) => existsSync(p));
}

function parseFunctionType(value: unknown): 'http' | 'event' {
  if (value === undefined || value === null || value === '') return 'http';
  const v = String(value).toLowerCase();
  if (v === 'http' || v === 'event') return v;
  throw new Error(`modules.functions.type 只支持 http 或 event，收到 ${String(value)}`);
}

function parseFunctionEntry(value: unknown): 'http-api' | 'gateway-route' | 'both' {
  if (value === undefined || value === null || value === '') return 'http-api';
  const v = String(value).toLowerCase();
  if (v === 'http-api' || v === 'gateway-route' || v === 'both') return v;
  throw new Error(`modules.functions.entry 只支持 http-api / gateway-route / both，收到 ${String(value)}`);
}

function parseOpaMode(value: unknown): 'prompt' | 'auto' | 'off' {
  if (value === undefined || value === null || value === '') return 'prompt';
  const v = String(value).toLowerCase();
  if (v === 'prompt' || v === 'auto' || v === 'off') return v;
  throw new Error(`modules.functions.opa 只支持 prompt / auto / off，收到 ${String(value)}`);
}

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parsePositiveInt(value: unknown, fallback: number, label: string): number {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} 必须是正整数，收到 ${JSON.stringify(value)}`);
  }
  return value;
}

function parseModuleSection(value: unknown, label: string): Record<string, any> {
  if (value === undefined || value === null) return {};
  if (typeof value === 'boolean') return { enabled: value };
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} 必须是配置对象或布尔值，收到 ${JSON.stringify(value)}`);
  }
  return value as Record<string, any>;
}

function parseBoolean(value: unknown, fallback: boolean, label: string): boolean {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return value;
  throw new Error(`${label} 必须是布尔值 true 或 false，收到 ${JSON.stringify(value)}`);
}

function parseAuthUidCast(value: unknown): SchemaModuleConfig['authUidCast'] {
  if (value === undefined || value === null || value === '') return 'auto';
  if (value === 'auto' || value === 'uuid' || value === 'none') return value;
  throw new Error(`modules.schema.authUidCast 只支持 auto / uuid / none，收到 ${JSON.stringify(value)}`);
}

function parseAuthUsersFk(value: unknown): SchemaModuleConfig['authUsersFk'] {
  if (value === undefined || value === null || value === '') return 'auto';
  if (value === 'auto' || value === 'keep' || value === 'skip') return value;
  throw new Error(`modules.schema.authUsersFk 只支持 auto / keep / skip，收到 ${JSON.stringify(value)}`);
}

function parseStringArray(value: unknown, label: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new Error(`${label} 必须是非空字符串数组，收到 ${JSON.stringify(value)}`);
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new Error(`${label} 的每一项都必须是非空字符串，收到 ${JSON.stringify(item)}`);
    }
    out.push(item.trim());
  }
  return out;
}

function required(value: string | undefined, label: string, hints: string[]): string {
  if (value !== undefined && value !== '') return value;
  throw new Error(`缺少必填入参 ${label}（可通过 ${hints.join(' / ')} 提供）`);
}

export function loadConfig(configPath?: string, overrides: InputOverrides = {}): ResolvedConfig {
  let absPath: string;
  let baseDir: string;
  let raw: Record<string, any> = {};
  if (configPath) {
    absPath = resolve(configPath);
    baseDir = dirname(absPath);
    raw = (parse(readFileSync(absPath, 'utf8')) ?? {}) as Record<string, any>;
    if (!raw || typeof raw !== 'object') {
      throw new Error(`配置文件不是合法的 YAML 对象：${absPath}`);
    }
  } else {
    baseDir = process.cwd();
    absPath = join(baseDir, '(env-only)');
  }

  const rawSource = (raw.source ?? {}) as Record<string, unknown>;
  const target = raw.target ?? {};
  const targetAuth = target.auth ?? {};
  if (raw.modules !== undefined && raw.modules !== null && (typeof raw.modules !== 'object' || Array.isArray(raw.modules))) {
    throw new Error(`modules 必须是配置对象，收到 ${JSON.stringify(raw.modules)}`);
  }
  const modules = (raw.modules ?? {}) as Record<string, unknown>;

  // 源端入参由源提供商解析：核心只确定 provider，具体字段允许各 provider 自行定义与扩展
  const providerName = String(
    overrides.sourceProvider ??
      (rawSource.provider as string | undefined) ??
      process.env.MIGRATION_SOURCE_PROVIDER ??
      DEFAULT_SOURCE_PROVIDER,
  );
  const provider = getSourceProvider(providerName);
  const source = provider.resolveSource({
    rawSource,
    rawModules: modules as Record<string, any>,
    baseDir,
    overrides,
  });

  const envId =
    overrides.targetEnvId ??
    target.envId ??
    envValue(target.envIdEnv) ??
    process.env.CLOUDBASE_ENV_ID ??
    process.env.TCB_ENV_ID;
  const region =
    overrides.targetRegion ??
    target.region ??
    envValue(target.regionEnv) ??
    process.env.CLOUDBASE_REGION ??
    process.env.TCB_REGION;

  const targetDatabaseUrl =
    overrides.targetDatabaseUrl ??
    envValue(target.databaseUrlEnv) ??
    target.databaseUrl ??
    process.env.CLOUDBASE_DATABASE_URL ??
    process.env.TCB_DATABASE_URL;

  const targetGatewayUrl =
    nonEmpty(target.gatewayUrl) ??
    nonEmpty(envValue(target.gatewayUrlEnv)) ??
    nonEmpty(process.env.CLOUDBASE_GATEWAY_URL);

  const apiKey =
    overrides.targetApiKey ??
    targetAuth.apiKey ??
    envValue(targetAuth.apiKeyEnv) ??
    process.env.CLOUDBASE_API_KEY ??
    envValue(target.apiKeyEnv);

  const secretId =
    overrides.secretId ??
    targetAuth.secretId ??
    envValue(targetAuth.secretIdEnv) ??
    process.env.TENCENTCLOUD_SECRET_ID ??
    envValue(target.secretIdEnv);
  const secretKey =
    overrides.secretKey ??
    targetAuth.secretKey ??
    envValue(targetAuth.secretKeyEnv) ??
    process.env.TENCENTCLOUD_SECRET_KEY ??
    envValue(target.secretKeyEnv);

  const cliLoggedIn =
    targetAuth.cli === false ? false : targetAuth.cli === true ? true : detectCliLogin();

  const defaultDisabled = new Set<ModuleName>(provider.defaultDisabledModules ?? []);
  const defaultEnabled = (mod: ModuleName): boolean => !defaultDisabled.has(mod);

  const schemaRaw = parseModuleSection(modules.schema, 'modules.schema');
  const schema: SchemaModuleConfig = {
    enabled: parseBoolean(schemaRaw.enabled, defaultEnabled('schema'), 'modules.schema.enabled'),
    includeSchemas: schemaRaw.includeSchemas,
    excludeSchemas: schemaRaw.excludeSchemas,
    includeTables: schemaRaw.includeTables,
    excludeTables: schemaRaw.excludeTables,
    authUidCast: parseAuthUidCast(schemaRaw.authUidCast),
    authUsersFk: parseAuthUsersFk(schemaRaw.authUsersFk),
  };

  const dataRaw = parseModuleSection(modules.data, 'modules.data');
  const data: DataModuleConfig = {
    enabled: parseBoolean(dataRaw.enabled, defaultEnabled('data'), 'modules.data.enabled'),
    transport: dataRaw.transport ?? 'copy',
    concurrency: dataRaw.concurrency ?? 4,
    chunkRows: dataRaw.chunkRows ?? 50000,
    fastLoad: dataRaw.fastLoad ?? true,
    snapshot: dataRaw.snapshot ?? true,
    includeTables: dataRaw.includeTables,
    excludeTables: dataRaw.excludeTables,
  };
  if (data.transport !== 'copy' && data.transport !== 'dts') {
    throw new Error(`不支持的 modules.data.transport：${data.transport}`);
  }

  const authRaw = parseModuleSection(modules.auth, 'modules.auth');
  const auth: AuthModuleConfig = {
    enabled: parseBoolean(authRaw.enabled, defaultEnabled('auth'), 'modules.auth.enabled'),
    passwordHash: authRaw.passwordHash ?? 'auto',
    includeAnonymous: parseBoolean(authRaw.includeAnonymous, true, 'modules.auth.includeAnonymous'),
    rewriteAud: parseBoolean(authRaw.rewriteAud, true, 'modules.auth.rewriteAud'),
  };

  const storageRaw = parseModuleSection(modules.storage, 'modules.storage');
  const storage: StorageModuleConfig = {
    enabled: parseBoolean(storageRaw.enabled, defaultEnabled('storage'), 'modules.storage.enabled'),
    includeBuckets: parseStringArray(storageRaw.includeBuckets, 'modules.storage.includeBuckets'),
    excludeBuckets: parseStringArray(storageRaw.excludeBuckets, 'modules.storage.excludeBuckets'),
    concurrency: parsePositiveInt(storageRaw.concurrency, 4, 'modules.storage.concurrency'),
    tusThresholdBytes: parsePositiveInt(
      storageRaw.tusThresholdBytes,
      DEFAULT_TUS_THRESHOLD_BYTES,
      'modules.storage.tusThresholdBytes',
    ),
    tusChunkBytes: parsePositiveInt(
      storageRaw.tusChunkBytes,
      DEFAULT_TUS_CHUNK_BYTES,
      'modules.storage.tusChunkBytes',
    ),
    gatewayUrl: nonEmpty(storageRaw.gatewayUrl) ?? targetGatewayUrl,
    upsert: parseBoolean(storageRaw.upsert, true, 'modules.storage.upsert'),
  };

  const realtimeRaw = parseModuleSection(modules.realtime, 'modules.realtime');
  const realtime: RealtimeModuleConfig = {
    enabled: parseBoolean(realtimeRaw.enabled, defaultEnabled('realtime'), 'modules.realtime.enabled'),
    publication: realtimeRaw.publication,
  };

  const cronRaw = parseModuleSection(modules.cron, 'modules.cron');
  const cron: CronModuleConfig = {
    enabled: parseBoolean(cronRaw.enabled, defaultEnabled('cron'), 'modules.cron.enabled'),
    outputPath: resolvePath(baseDir, cronRaw.outputPath),
  };

  const fnRaw = parseModuleSection(modules.functions, 'modules.functions');
  const resolveModuleSpec = (spec: string): string =>
    spec.startsWith('.') || isAbsolute(spec) ? (isAbsolute(spec) ? spec : resolve(baseDir, spec)) : spec;
  const adapters = ((fnRaw.adapters ?? []) as string[]).map(resolveModuleSpec);
  const functionAdapters: Record<string, string[]> = {};
  for (const [fnName, list] of Object.entries((fnRaw.functionAdapters ?? {}) as Record<string, string[]>)) {
    functionAdapters[fnName] = (list ?? []).map(resolveModuleSpec);
  }
  const aliases: Record<string, string> = {};
  for (const [spec, target] of Object.entries((fnRaw.aliases ?? {}) as Record<string, string>)) {
    aliases[spec] = resolveModuleSpec(target);
  }
  const functions: FunctionsModuleConfig = {
    enabled: parseBoolean(fnRaw.enabled, defaultEnabled('functions'), 'modules.functions.enabled'),
    sourceDir: source.functionsDir,
    outDir: resolvePath(baseDir, fnRaw.outDir ?? './out/functions'),
    type: parseFunctionType(fnRaw.type),
    entry: parseFunctionEntry(fnRaw.entry),
    opa: parseOpaMode(fnRaw.opa),
    deploy: fnRaw.deploy ?? false,
    deployCommand: fnRaw.deployCommand,
    gatewayUrl: nonEmpty(fnRaw.gatewayUrl) ?? targetGatewayUrl,
    env: fnRaw.env,
    adapters,
    functionAdapters,
    aliases,
  };

  const statePath = resolvePath(baseDir, raw.state?.path ?? './.migration-state.sqlite') as string;
  const reportPath = resolvePath(baseDir, raw.report?.path ?? './migration-report.json') as string;
  if (!cron.outputPath) {
    cron.outputPath = join(dirname(reportPath), 'cron-jobs.sql');
  }

  const resolved: ResolvedConfig = {
    id: raw.id ?? (configPath ? absPath : `unit-${envId ?? 'unnamed'}`),
    configPath: absPath,
    source,
    target: {
      envId: required(envId, 'target.envId', ['--target-env-id', 'CLOUDBASE_ENV_ID / TCB_ENV_ID', 'target.envId']),
      region: required(region, 'target.region', ['--target-region', 'CLOUDBASE_REGION / TCB_REGION', 'target.region']),
      databaseUrl: targetDatabaseUrl,
      gatewayUrl: targetGatewayUrl,
      apiKey,
      secretId,
      secretKey,
      cliLoggedIn,
    },
    preflight: {
      checkSourceApi: raw.preflight?.checkSourceApi ?? process.env.MIGRATION_SKIP_SOURCE_API_CHECK !== '1',
      // Fail closed: DB/schema/data writes require a verified target probe unless
      // the operator explicitly sets preflight.requireTargetProbe=false.
      requireTargetProbe: parseBoolean(
        raw.preflight?.requireTargetProbe,
        true,
        'preflight.requireTargetProbe',
      ),
    },
    modules: { schema, data, auth, storage, realtime, cron, functions },
    statePath,
    reportPath,
  };

  if ((resolved.target.secretId && !resolved.target.secretKey) || (!resolved.target.secretId && resolved.target.secretKey)) {
    throw new Error('target 认证的 secretId 与 secretKey 必须成对提供');
  }

  return resolved;
}

export function enabledModules(cfg: ResolvedConfig): ModuleNameList {
  const list: ModuleNameList = [];
  if (cfg.modules.schema.enabled) list.push('schema');
  if (cfg.modules.data.enabled) list.push('data');
  if (cfg.modules.auth.enabled) list.push('auth');
  if (cfg.modules.storage.enabled) list.push('storage');
  if (cfg.modules.realtime.enabled) list.push('realtime');
  if (cfg.modules.cron.enabled) list.push('cron');
  if (cfg.modules.functions.enabled) list.push('functions');
  return list;
}

export type ModuleNameList = ModuleName[];
