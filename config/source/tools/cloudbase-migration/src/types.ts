export type ModuleName = 'schema' | 'data' | 'auth' | 'storage' | 'realtime' | 'cron' | 'functions';

export type RoleStrategy = 'strip' | 'map';

export type TargetAuthKind = 'pg-auth' | 'supabase-auth' | 'unknown';

export type TargetProbeStatus = 'verified' | 'unverifiable' | 'skipped';

export interface TargetProbeContext {
  status: TargetProbeStatus;
  channel?: 'direct' | 'sql-api' | 'none';
  targetAuthKind: TargetAuthKind;
  authUidReturnType?: string;
  authUsersIdType?: string;
  /** Reserved target schemas that already contain relations on the target DB. */
  occupiedReservedSchemas?: string[];
  /** Target roles confirmed to exist in pg_roles on the target DB. */
  existingRoles?: string[];
  /** Explanation when target probe was skipped or could not verify target state. */
  reason?: string;
}

export type ObjectKind =
  | 'schema'
  | 'extension'
  | 'type'
  | 'sequence'
  | 'table'
  | 'function'
  | 'view'
  | 'matview'
  | 'constraint'
  | 'index'
  | 'trigger'
  | 'rls'
  | 'policy'
  | 'grant';

export type AuthUidCastMode = 'auto' | 'uuid' | 'none';
export type AuthUsersFkMode = 'auto' | 'keep' | 'skip';

export interface SchemaModuleConfig {
  enabled: boolean;
  includeSchemas?: string[];
  excludeSchemas?: string[];
  includeTables?: string[];
  excludeTables?: string[];
  /**
   * Controls auth.uid() cast rewrites. 'auto' follows the live target probe:
   * rewrite only when the verified target is pg-auth (text). Never guess UUID.
   */
  authUidCast?: AuthUidCastMode;
  /**
   * Controls auth.users(id) foreign keys. 'auto' keeps FKs only when the
   * verified target is supabase-auth with uuid auth.users.id.
   */
  authUsersFk?: AuthUsersFkMode;
}

export interface DataModuleConfig {
  enabled: boolean;
  transport: 'copy' | 'dts';
  concurrency: number;
  chunkRows: number;
  fastLoad: boolean;
  snapshot: boolean;
  includeTables?: string[];
  excludeTables?: string[];
}

export interface AuthModuleConfig {
  enabled: boolean;
  passwordHash: 'auto' | 'compatible' | 'reset';
  includeAnonymous: boolean;
  /** Rewrite auth.users.aud to target.envId during COPY / SQL API insert. Default true. */
  rewriteAud?: boolean;
}

export interface StorageModuleConfig {
  enabled: boolean;
  /** Optional bucket allowlist (bucket id or name). */
  includeBuckets?: string[];
  /** Optional bucket denylist (bucket id or name). */
  excludeBuckets?: string[];
  /** Concurrent object copy workers. */
  concurrency: number;
  /** Byte-size threshold above which TUS resumable upload is used. */
  tusThresholdBytes: number;
  /** Chunk size in bytes for TUS PATCH requests. */
  tusChunkBytes: number;
  /** Target gateway base URL override (e.g. international site). */
  gatewayUrl?: string;
  /** Whether to overwrite existing target objects on upload. */
  upsert: boolean;
}

export interface RealtimeModuleConfig {
  enabled: boolean;
  /** 目标端 PG logical replication publication 名称，默认沿用源端（通常是 supabase_realtime） */
  publication?: string;
}

export interface CronModuleConfig {
  enabled: boolean;
  /** pg_cron 未启用时输出的待执行 SQL 文件 */
  outputPath?: string;
}

export interface FunctionsModuleConfig {
  enabled: boolean;
  sourceDir?: string;
  outDir?: string;
  /** 云函数类型：http（默认，scf_bootstrap + 9000 端口，保留 Request/Response 语义）或 event（JSON 进出） */
  type: 'http' | 'event';
  /** 访问入口：http-api（默认，/v1/functions/<name>）或 gateway-route / both（额外创建 HTTP 网关路由） */
  entry: 'http-api' | 'gateway-route' | 'both';
  /** OPA 策略：prompt（默认，仅生成策略文件）/ auto（自动写入 authz.user.rego）/ off */
  opa: 'prompt' | 'auto' | 'off';
  deploy: boolean;
  deployCommand?: string;
  gatewayUrl?: string;
  env?: Record<string, string>;
  /** 全局按需适配器模块（在 Deno shim 之后、函数入口之前加载，可 patch 平台专有 API） */
  adapters?: string[];
  /** 按函数名追加的适配器模块 */
  functionAdapters?: Record<string, string[]>;
  /** 模块别名映射：import 的模块名或本地路径 -> 适配模块/包 */
  aliases?: Record<string, string>;
}

export interface InputOverrides {
  sourceProvider?: string;
  sourceApiUrl?: string;
  sourceServiceRoleKey?: string;
  sourceDatabaseUrl?: string;
  sourceFunctionsDir?: string;
  targetEnvId?: string;
  targetRegion?: string;
  targetDatabaseUrl?: string;
  targetApiKey?: string;
  secretId?: string;
  secretKey?: string;
}

/**
 * 源端配置的统一抽象：只固定 provider，实际字段由对应源提供商解析并允许扩展。
 * apiUrl/serviceRoleKey 为 supabase provider 的字段，保留在类型中便于既有代码与配置兼容。
 */
export interface SourceConfig {
  provider: string;
  /** Database connection string (required for PG introspection, direct copy, verify, and DTS). */
  databaseUrl?: string;
  /** Edge Functions source directory (required when functions module is enabled for supabase provider). */
  functionsDir?: string;
  /** Supabase Project API URL. */
  apiUrl?: string;
  /** Supabase service_role JWT or sb_secret_ key. */
  serviceRoleKey?: string;
  /** Strategy for non-standard roles in RLS policies and GRANTs ('strip' | 'map'). */
  roleStrategy?: RoleStrategy;
  /** Explicit source-role to target-role mapping when roleStrategy is 'map'. */
  roleMap?: Record<string, string>;
  [key: string]: unknown;
}

export interface ResolvedConfig {
  id: string;
  configPath: string;
  source: SourceConfig;
  target: {
    envId: string;
    region: string;
    /** Optional target PG connection string for direct copy and verification. */
    databaseUrl?: string;
    gatewayUrl?: string;
    apiKey?: string;
    secretId?: string;
    secretKey?: string;
    cliLoggedIn?: boolean;
  };
  preflight: {
    checkSourceApi: boolean;
    /**
     * When true (the default), require a verified target probe before allowing DB writes.
     * Set false only as an explicit opt-in bypass of the fail-closed probe gate.
     */
    requireTargetProbe?: boolean;
  };
  modules: {
    schema: SchemaModuleConfig;
    data: DataModuleConfig;
    auth: AuthModuleConfig;
    storage: StorageModuleConfig;
    realtime: RealtimeModuleConfig;
    cron: CronModuleConfig;
    functions: FunctionsModuleConfig;
  };
  statePath: string;
  reportPath: string;
}

export interface MigrationObject {
  key: string;
  kind: ObjectKind;
  schema: string;
  name: string;
  sql: string;
  /** pre: 结构与基础对象；post: 约束、索引、触发器、策略、授权；both: 普通对象 */
  phase: 'pre' | 'post' | 'both';
  table?: string;
  tableSchema?: string;
}

export interface GapReportItem {
  category: string;
  name: string;
  reason: string;
  detail?: string;
  /** When true, this gap blocks migration writes before any target mutation occurs. */
  blocking?: boolean;
}

export interface Inventory {
  schemas: string[];
  extensions: Array<{ name: string; version: string; schema: string }>;
  objects: Array<{ kind: ObjectKind; schema: string; name: string; key: string }>;
  tables: Array<{
    schema: string;
    name: string;
    columns: Array<{ name: string; type: string }>;
    rowCountEstimate: number | null;
  }>;
  gaps: GapReportItem[];
}

export interface FunctionCompatReport {
  name: string;
  tier: 'rewrite' | 'container';
  reasons: string[];
  verifyJwt: boolean;
  entry?: string;
  built?: boolean;
  outputFile?: string;
  error?: string;
  deployed?: boolean;
  /** HTTP API 调用地址（默认入口） */
  url?: string;
  /** 仅 entry=gateway-route/both 时存在 */
  gatewayUrl?: string;
  deployError?: string;
  platformApis?: Array<{ name: string; support: 'builtin' | 'adapter'; adapted: boolean }>;
  adapters?: string[];
  warnings?: string[];
}

export interface ObjectResult {
  key: string;
  kind: string;
  schema: string;
  name: string;
  status: 'done' | 'failed' | 'skipped';
  attempts: number;
  error?: string;
}

export interface StorageBucketInfo {
  id: string;
  name: string;
  public: boolean;
  fileSizeLimit: number | null;
  allowedMimeTypes: string[] | null;
  createdAt?: string;
}

export interface StorageObjectInfo {
  bucketId: string;
  name: string;
  size: number | null;
  contentType?: string;
  cacheControl?: string;
  etag?: string;
  updatedAt?: string;
}

export interface StorageInventorySummary {
  ok: boolean;
  error?: string;
  buckets: Array<{
    id: string;
    name: string;
    public: boolean;
    objectCount: number;
    totalBytes: number;
    unknownSizeCount: number;
  }>;
  totalObjects: number;
  totalBytes: number;
}

export interface VerificationItem {
  module: ModuleName;
  check: string;
  passed: boolean;
  detail?: string;
}

export interface MigrationReport {
  unitId: string;
  startedAt: string;
  finishedAt?: string;
  status: 'success' | 'failed' | 'partial';
  modules: Partial<Record<ModuleName, { status: string; detail?: string }>>;
  failures: ObjectResult[];
  skipped: ObjectResult[];
  gaps: GapReportItem[];
  functions?: FunctionCompatReport[];
  verifications?: VerificationItem[];
  preflight?: {
    authMethod: string;
    sourceApi: { checked: boolean; ok: boolean; error?: string };
    capabilities: Record<ModuleName, { executable: boolean; channel?: string; reason?: string }>;
    targetProbe?: TargetProbeContext;
  };
}
