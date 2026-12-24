import { quotePgTable } from "../shared/sql-ident.js";
import { mapSchemaColumns } from "../shared/column-form.js";
import { createHash, createHmac } from "node:crypto";
import type {
  AppAuthConfig,
  AppUser,
  AccessEndpoint,
  AuthStatus,
  CloudBaseData,
  DeploymentRecord,
  EnvInfoView,
  EnvItem,
  GatewayPrivilege,
  GatewayRoute,
  GatewayRouteInput,
  LogEntry,
  LogSearchFilters,
  LogSearchResult,
  MetricSeries,
  PgExtensionRow,
  PgFunctionRow,
  PgMigrationRow,
  PgRoleRow,
  PolicyInput,
  PolicySummary,
  RowPage,
  SecretItem,
  StorageObject,
  TableSchemaDetail,
  TableSummary,
  UsageItem,
} from "../shared/types.js";
import { CloudBaseMcpBridge } from "./mcp-client.js";
import { pgStorageGatewayBaseUrl } from "./pg-gateway-url.js";
import { SessionEnvCache, writeEnvHint } from "./mcp-bridge.js";
import { formatBytes, formatUsageItem, mapRegion, scrubInternalCodes } from "./term-map.js";
import {
  mapAppToEndpoint,
  mapVersionToDeployment,
  normalizeUrl,
  sortDeploymentsNewestFirst,
} from "../shared/apps-access.js";
import {
  sqlListSchemaPolicies,
  sqlListFunctions,
  sqlListExtensions,
  sqlListRoles,
  sqlListTables,
  sqlListSchemas,
  sqlListTriggers,
  sqlListTypes,
  sqlListColumnPrivileges,
  sqlListMigrations,
  sqlToggleRLS,
  sqlDropPolicy,
  sqlCreatePolicy,
  sqlAlterPolicy,
  sqlTableColumns,
  sqlListIndexes,
  sqlTableForeignKeys,
  sqlTableRlsStatus,
  sqlWrapDdl,
} from "../../../platform-kit/src/pg/sql.js";
import {
  FN_LOGS_CLS_FALLBACK,
  BUILD_LOG_CODING,
  mapCdnCacheItem,
  mapCloudRunDeploy,
  mapCloudRunLogLine,
  mapCloudRunService,
  mapCloudRunVersion,
  mapFunctionDetail,
  mapFunctionLog,
  mapFunctionSummary,
  mapFunctionTrigger,
  mapHostingDomain,
  mapHostingVersion,
  mapStorageBucket,
} from "../../../platform-kit/src/services/resource-map.js";

type LooseRecord = Record<string, unknown>;
type LoginMethod = "device-code" | "apikey" | "host-injected";
type AuthStateListener = (status: AuthStatus) => void;

function rec(value: unknown): LooseRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as LooseRecord)
    : {};
}

function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** PG signal is PostgreSQL[] and/or Meta postgresql=enable. */
function hasPostgresqlSignal(env: LooseRecord): boolean {
  const pgList = arr(env.PostgreSQL ?? env.postgresql);
  if (pgList.length > 0) return true;
  const metaList = arr(env.Meta ?? env.meta);
  return metaList.some((item) => {
    const row = rec(item);
    const key = str(row.Key ?? row.key) ?? "";
    const value = String(row.Value ?? row.value ?? "").toLowerCase();
    return /^postgre[_]?sql$/i.test(key) && value === "enable";
  });
}

/**
 * Derive runtimeMode when DescribeEnvs omits RuntimeMode (common on live PG envs).
 * Returns "postgresql" | "nosql" | explicit lowercase mode | undefined.
 */
function deriveRuntimeMode(env: LooseRecord): string | undefined {
  const explicit = str(env.RuntimeMode ?? env.runtimeMode)?.toLowerCase();
  if (explicit) {
    if (explicit.includes("postgres") || explicit === "pg") return "postgresql";
    return explicit;
  }
  if (hasPostgresqlSignal(env)) return "postgresql";
  const databases = arr(env.Databases ?? env.databases);
  if (databases.length > 0) return "nosql";
  return undefined;
}

function envIsPostgres(env: LooseRecord): boolean {
  const mode = (deriveRuntimeMode(env) ?? "").toLowerCase();
  return mode.includes("postgres") || mode === "pg" || hasPostgresqlSignal(env);
}

function unwrapData(payload: unknown): LooseRecord {
  const root = rec(payload);
  const nested = rec(root.data);
  return Object.keys(nested).length > 0 ? nested : root;
}

function looksLikeWriteSql(sql: string): boolean {
  return /^\s*(insert|update|delete|alter|drop|create|truncate|grant|revoke|replace|merge|call|do)\b/i.test(
    sql,
  );
}

const CLS_TIME_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const CLS_UNAVAILABLE_MESSAGE = "当前环境未开通日志服务";

function formatClsTime(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function toClsTime(value: string | undefined, fallback: Date): string {
  if (value && CLS_TIME_RE.test(value)) return value;
  if (value) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return formatClsTime(parsed);
  }
  return formatClsTime(fallback);
}

function isClsUnavailableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /topic not exist|未接入日志|日志服务未开通|HTTP 404|ResourceNotFound|FailedOperation\.TopicNotExist|TopicNotExist/i.test(
    message,
  );
}

function mapTableKind(kindRaw: string): TableSummary["kind"] {
  const kind = kindRaw.toLowerCase();
  if (kind.includes("view") || kindRaw === "v") return "view";
  if (kind.includes("func")) return "function";
  return "table";
}

function mapTable(item: unknown): TableSummary {
  const row = rec(item);
  const schemaTable = str(row.schemaTable);
  const dotted = schemaTable?.split(".") ?? [];
  return {
    name: str(row.name ?? row.table ?? row.relname) ?? dotted[1] ?? "unknown",
    schema: str(row.schema ?? row.nspname) ?? dotted[0] ?? "public",
    kind: mapTableKind(str(row.kind ?? row.type ?? row.relkind) ?? "table"),
    columnCount: num(row.columnCount ?? row.columns ?? row.column_count),
    rowCount: num(
      row.rowCount ?? row.rows ?? row.estimatedRows ?? row.estimated_rows ?? row.n_live_tup,
    ),
    owner: str(row.owner),
    size: str(row.size) ?? formatBytes(num(row.sizeBytes)),
  };
}

function defaultLoginOptions(): AuthStatus["loginOptions"] {
  return [
    { method: "device-code", title: "Device code", description: "OAuth device authorization flow" },
    { method: "apikey", title: "API Key", description: "Environment API Key login" },
  ];
}

function mapAuthPayload(payload: LooseRecord, signedIn: boolean): AuthStatus {
  return {
    signedIn,
    envId: str(payload.current_env_id ?? payload.currentEnvId ?? payload.envId ?? payload.EnvId),
    authMode: str(payload.authMode ?? payload.mode) as LoginMethod | undefined,
    persisted: Boolean(payload.persisted ?? signedIn),
    tempCredentialsAvailable: Boolean(payload.tempCredentials ?? payload.hasTempCredentials),
    verificationUrl: str(payload.verification_uri_complete ?? payload.verificationUrl ?? payload.url),
    userCode: str(payload.user_code ?? payload.userCode),
    loginOptions: signedIn ? undefined : defaultLoginOptions(),
    message: scrubInternalCodes(
      str(payload.message) ??
        (signedIn ? "已登录" : "未登录，请选择登录方式"),
    ),
  };
}

export function createCloudBaseDataService(
  bridge: CloudBaseMcpBridge,
  appendUserMessage?: (text: string) => Promise<void>,
  getSession?: (sessionId?: string) => unknown,
  sessionEnvCache?: SessionEnvCache,
  getCurrentSessionId?: () => string,
): CloudBaseData {
  const authListeners = new Set<AuthStateListener>();
  let authPollTimer: ReturnType<typeof setInterval> | undefined;

  // ── 事件驱动改造（消灭 5s 云端探测轮询）──────────────────────────────
  // 轮询只做兜底（60s、纯本地 token 读），登录态/环境态更新走事件广播；
  // probeCredentials 结果缓存 60s，登录/登出/切环境事件主动失效。
  const PROBE_CACHE_TTL_MS = 60_000;
  const RESULT_CACHE_TTL_MS = 30_000;
  const AUTH_FALLBACK_INTERVAL_MS = 60_000;
  const ENV_BINDING_BREAK_MS = 60_000;
  const ENV_BINDING_ERROR = /ENV_REQUIRED|AUTH_REQUIRED/i;

  let probeCache: { value: boolean; at: number } | null = null;
  let envBindingBreakAt = 0;

  function createTtlCache<T>(ttlMs: number) {
    const store = new Map<string, { value: T; at: number }>();
    return {
      get(key: string): T | undefined {
        const hit = store.get(key);
        if (!hit) return undefined;
        if (Date.now() - hit.at > ttlMs) {
          store.delete(key);
          return undefined;
        }
        return hit.value;
      },
      set(key: string, value: T): void {
        store.set(key, { value, at: Date.now() });
      },
      clear(): void {
        store.clear();
      },
    };
  }

  const resultCache = createTtlCache<unknown>(RESULT_CACHE_TTL_MS);

  function invalidateAuthCaches(): void {
    probeCache = null;
    resultCache.clear();
    envBindingBreakAt = 0;
  }

  async function callCapi(
    service: string,
    action: string,
    params: Record<string, unknown> = {},
    version?: string,
  ): Promise<LooseRecord> {
    // 客户端熔断：ENV_REQUIRED/AUTH_REQUIRED 触发后短时间内本地快速失败，
    // 不再打云端（与 mcp 侧 repeat-error-guard 双保险），用户操作事件重置。
    if (envBindingBreakAt && Date.now() - envBindingBreakAt < ENV_BINDING_BREAK_MS) {
      throw new Error("环境绑定校验已暂停重试，请重新登录或切换环境后再试");
    }
    const args: Record<string, unknown> = { service, action, params };
    if (version) args.version = version;
    else if (service === "tcbr") args.version = "2022-02-17";
    try {
      return unwrapData(await bridge.callTool("callCloudApi", args));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (ENV_BINDING_ERROR.test(message)) {
        envBindingBreakAt = Date.now();
      }
      throw error;
    }
  }

  async function rawAuthCall(args: Record<string, unknown>): Promise<LooseRecord> {
    return unwrapData(await bridge.callTool("auth", args));
  }

  async function probeCredentials(): Promise<boolean> {
    if (probeCache && Date.now() - probeCache.at < PROBE_CACHE_TTL_MS) {
      return probeCache.value;
    }
    try {
      const payload = await callCapi("tcb", "DescribeEnvs", {});
      const envList = arr(payload.EnvList ?? payload.env_candidates ?? payload.envCandidates);
      probeCache = { value: envList.length > 0, at: Date.now() };
      return probeCache.value;
    } catch {
      // 失败也入缓存：多环境未绑定场景下避免观察者每轮询周期都真探一次
      probeCache = { value: false, at: Date.now() };
      return false;
    }
  }

  async function resolveActiveEnvId(): Promise<string | undefined> {
    const sessionId = getCurrentSessionId?.();
    const cached = sessionId && sessionEnvCache ? sessionEnvCache.get(sessionId)?.envId : undefined;
    if (cached) return cached;
    try {
      const auth = await rawAuthCall({ action: "status" });
      return str(auth.current_env_id ?? auth.currentEnvId ?? auth.envId ?? auth.EnvId) ?? cached;
    } catch {
      return cached;
    }
  }

  async function requireEnvId(): Promise<string> {
    const envId = await resolveActiveEnvId();
    if (!envId) {
      throw new Error("未绑定环境，请先登录并选择环境");
    }
    return envId;
  }

  async function describeEnvRecord(envId: string): Promise<LooseRecord> {
    const envPayload = await callCapi("tcb", "DescribeEnvs", { EnvId: envId });
    return rec(arr(envPayload.EnvList)[0]);
  }

  async function resolveDefaultBucket(envId: string, preferred?: string): Promise<string | undefined> {
    if (preferred) return preferred;
    const env = await describeEnvRecord(envId);
    return str(rec(arr(env.Storages ?? env.storages)[0]).Bucket ?? env.storageBucket);
  }

  function escapeSqlLiteral(value: string): string {
    return value.replace(/'/g, "''");
  }

  async function isPostgresEnv(): Promise<boolean> {
    const envId = await requireEnvId();
    const env = await describeEnvRecord(envId);
    return envIsPostgres(env);
  }

  async function resolveAccessToken(): Promise<string | undefined> {
    const raw = await rawAuthCall({ action: "status" }).catch(() => ({} as LooseRecord));
    return str(
      raw.access_token ??
        raw.accessToken ??
        raw.token ??
        raw.TempSecretId ??
        raw.apiKey,
    );
  }

  async function executePgSql(sql: string): Promise<LooseRecord> {
    const envId = await requireEnvId();
    return callCapi("tcb", "ExecutePGSql", { EnvId: envId, Sql: sql });
  }

  async function executePgSqlWithDdlRetry(sql: string): Promise<LooseRecord> {
    try {
      return await executePgSql(sql);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/InternalError|internal error/i.test(message)) {
        throw error;
      }
      return executePgSql(sqlWrapDdl(sql));
    }
  }

  function notifyAuthListeners(status: AuthStatus): void {
    for (const listener of authListeners) {
      listener(status);
    }
  }

  async function buildAuthStatus(probe = true): Promise<AuthStatus> {
    const raw = await rawAuthCall({ action: "status" }).catch(() => ({} as LooseRecord));
    const rawSigned =
      Boolean(raw.signedIn) ||
      Boolean(raw.AUTH_READY) ||
      str(raw.auth_status) === "READY" ||
      str(raw.status) === "AUTH_READY" ||
      str(raw.code) === "AUTH_READY" ||
      str(raw.code) === "ENV_READY";
    const valid = rawSigned && (!probe || (await probeCredentials()));
    const status = mapAuthPayload(raw, valid);
    if (!valid) {
      status.signedIn = false;
      status.loginOptions = defaultLoginOptions();
    }
    return status;
  }

  const service: CloudBaseData = {
    async listTables() {
      let pgError: string | undefined;
      try {
        const payload = await executePgSql(sqlListTables());
        const rows = parseSqlRows(payload);
        if (rows.length > 0) {
          return rows.map((row): TableSummary => ({
            name: str(row.name) ?? "unknown",
            schema: str(row.schema) ?? "public",
            kind: mapTableKind(str(row.kind) ?? "r"),
            rowCount: num(row.estimated_rows),
          }));
        }
      } catch (error) {
        pgError = error instanceof Error ? error.message : String(error);
      }

      let nosqlError: string | undefined;
      try {
        const nosql = unwrapData(
          await bridge.callTool("readNoSqlDatabaseStructure", {
            action: "listCollections",
          }),
        );
        const collections = arr(nosql.collections ?? nosql.Collections);
        if (collections.length > 0) {
          return collections.map((item): TableSummary => {
            const row = rec(item);
            return {
              name: str(row.CollectionName ?? row.name) ?? "unknown",
              schema: "document",
              kind: "table",
              rowCount: num(row.Count ?? row.count),
            };
          });
        }
      } catch (error) {
        nosqlError = error instanceof Error ? error.message : String(error);
      }

      if (pgError) throw new Error(pgError);
      if (nosqlError) throw new Error(nosqlError);
      return [];
    },

    async listTableColumns(table) {
      const payload = await executePgSql(
        sqlTableColumns(table.includes(".") ? table : `public.${table}`),
      );
      const rows = parseSqlRows(payload);
      const columns = rows.map((row) => ({
        name: str(row.column_name) ?? "unknown",
        type: str(row.data_type) ?? "unknown",
        dataType: str(row.data_type) ?? "unknown",
        nullable: str(row.is_nullable)?.toUpperCase() === "YES",
        isUpdatable: true,
        primaryKey: Boolean(row.is_pk),
      }));
      return mapSchemaColumns({
        columns,
        primaryKey: columns.filter((c) => c.primaryKey).map((c) => c.name),
        kind: "table",
      });
    },

    async listAppUsers(opts) {
      const result = await service.searchAppUsers({
        pageSize: opts?.limit ?? 50,
        pageNo: Math.floor((opts?.offset ?? 0) / (opts?.limit ?? 20)) + 1,
      });
      return result.users;
    },

    async searchAppUsers(opts) {
      const envId = await requireEnvId();
      const keyword = opts?.keyword?.trim();
      // keyword 搜索时不传服务端模糊过滤字段（Name/Email 同时传为 AND 语义，
      // 实测会把只匹配单个字段的用户过滤掉，例如用户有 Phone 无 Name/Email），
      // 改为拉取本页上限后客户端过滤；无 keyword 时正常服务端分页。
      let payload: LooseRecord;
      try {
        payload = await callCapi("tcb", "DescribeUserList", {
          EnvId: envId,
          PageNo: opts?.pageNo ?? 1,
          PageSize: keyword ? 100 : (opts?.pageSize ?? 50),
        });
      } catch (err) {
        // 身份认证后端未开通的环境 DescribeUserList 报
        // error.operation.failedenv_not_exist —— 降级为空态而非面板吃原始报错。
        if (/env_not_exist|backend not found|operation[._ ]?failed/i.test(err instanceof Error ? err.message : String(err))) {
          return { users: [], total: 0 };
        }
        throw err;
      }
      const data = rec(payload.Data ?? payload);
      const users = arr(data.UserList ?? data.users ?? payload.UserList);
      const mapped = users.map((item): AppUser => {
        const row = rec(item);
        const statusRaw = str(row.UserStatus ?? row.userStatus ?? row.Status)?.toUpperCase();
        return {
          uid: str(row.Uid ?? row.uid ?? row.uuid ?? row.id) ?? "unknown",
          name: str(row.Username ?? row.Name ?? row.name ?? row.NickName),
          email: str(row.Email ?? row.email),
          phone: str(row.Phone ?? row.phone),
          createdAt: str(row.CreateTime ?? row.createdAt ?? row.CreatedAt),
          lastLoginAt: str(row.LastLoginTime ?? row.lastLoginAt ?? row.UpdateTime),
          status: statusRaw === "BLOCKED" || statusRaw === "DISABLE" ? "disabled" : "normal",
        };
      });
      const keywordLower = keyword?.toLowerCase();
      const filtered = keywordLower
        ? mapped.filter(
            (user) =>
              user.uid.toLowerCase().includes(keywordLower) ||
              user.name?.toLowerCase().includes(keywordLower) ||
              user.email?.toLowerCase().includes(keywordLower) ||
              user.phone?.toLowerCase().includes(keywordLower),
          )
        : mapped;
      return {
        users: filtered,
        total: keywordLower ? filtered.length : (num(data.Total ?? payload.Total ?? data.total) ?? filtered.length),
      };
    },

    async setAppUserStatus(uid, enabled) {
      const envId = await requireEnvId();
      await callCapi("tcb", "ModifyUser", {
        EnvId: envId,
        Uid: uid,
        UserStatus: enabled ? "ACTIVE" : "BLOCKED",
      });
    },

    async listSecrets() {
      const envId = await requireEnvId();
      const secrets: SecretItem[] = [];
      try {
        const listed = await callCapi("tcb", "ListFunctions", { EnvId: envId, Limit: 20 });
        const functions = arr(listed.Functions ?? listed.functions);
        for (const item of functions.slice(0, 20)) {
          const row = rec(item);
          const name = str(row.FunctionName ?? row.Name);
          if (!name) continue;
          try {
            const detail = await callCapi("tcb", "GetFunction", {
              EnvId: envId,
              FunctionName: name,
            });
            const env = rec(detail.Environment ?? rec(detail.Function).Environment);
            for (const variable of arr(env.Variables ?? env.variables)) {
              const entry = rec(variable);
              const key = str(entry.Key ?? entry.key ?? entry.Name);
              if (!key) continue;
              const value = str(entry.Value ?? entry.value) ?? "";
              secrets.push({
                source: name,
                sourceKind: "function",
                key,
                valueMasked: value.length > 4 ? `${value.slice(0, 2)}***` : "***",
              });
            }
          } catch {
            // skip function without env vars
          }
        }
      } catch {
        // best-effort
      }
      return secrets;
    },

    async readRows(table, opts) {
      const limit = opts?.limit ?? 50;
      const offset = opts?.offset ?? 0;
      const sql = `SELECT * FROM ${quotePgTable(table)} LIMIT ${limit} OFFSET ${offset}`;
      return service.runReadSql(sql);
    },

    async runReadSql(sql) {
      if (looksLikeWriteSql(sql)) {
        throw new Error("写 SQL 必须经会话确认后由 runPgDDL 执行");
      }
      const started = Date.now();
      const payload = await executePgSql(sql);
      return toRowPage(payload, Date.now() - started);
    },

    async listStorage(path = "", opts?: { bucket?: string }) {
      if (!(await isPostgresEnv())) {
        return [] satisfies StorageObject[];
      }
      const bucket = opts?.bucket?.trim();
      if (!bucket) return [];
      const prefix = path.replace(/^\//, "").replace(/\/$/, "");
      const bucketEsc = escapeSqlLiteral(bucket);
      const prefixFilter = prefix
        ? `AND name LIKE '${escapeSqlLiteral(prefix)}/%'`
        : "";
      const payload = await executePgSql(
        `SELECT name, metadata, created_at, updated_at FROM storage.objects WHERE bucket_id = '${bucketEsc}' ${prefixFilter} ORDER BY name LIMIT 500;`,
      );
      const seenDirs = new Set<string>();
      const objects: StorageObject[] = [];
      for (const row of parseSqlRows(payload)) {
        const fullName = str(row.name) ?? "";
        if (!fullName) continue;
        const relative = prefix ? fullName.slice(prefix.length + (prefix ? 1 : 0)) : fullName;
        const slashIdx = relative.indexOf("/");
        if (slashIdx >= 0) {
          const dirName = relative.slice(0, slashIdx);
          const dirPath = prefix ? `${prefix}/${dirName}/` : `${dirName}/`;
          if (!seenDirs.has(dirPath)) {
            seenDirs.add(dirPath);
            objects.push({
              cloudPath: dirPath,
              name: dirName,
              isDirectory: true,
              size: 0,
              sizeLabel: "—",
            });
          }
          continue;
        }
        const meta = rec(row.metadata);
        const size = num(meta.size ?? meta.Size) ?? 0;
        objects.push({
          cloudPath: fullName,
          name: relative || fullName.split("/").pop() || fullName,
          isDirectory: false,
          size,
          sizeLabel: formatBytes(size),
          updatedAt: str(row.updated_at ?? row.created_at),
        });
      }
      return objects;
    },

    async uploadStorage(
      cloudPath: string,
      opts?: { bucket?: string; fileBase64?: string; fileName?: string; contentType?: string },
    ) {
      if (!(await isPostgresEnv())) {
        throw new Error("Non-PG upload requires host COS provider");
      }
      const envId = await requireEnvId();
      const bucket = opts?.bucket?.trim();
      if (!bucket) throw new Error("bucket required for upload");
      if (!opts?.fileBase64) throw new Error("fileBase64 required for upload");
      const fileName = opts.fileName?.trim() || cloudPath.split("/").filter(Boolean).pop() || "upload.bin";
      const basePath = cloudPath.endsWith("/")
        ? cloudPath
        : cloudPath.includes("/")
          ? `${cloudPath.replace(/\/?$/, "/")}`
          : "";
      const objectName = `${basePath}${fileName}`.replace(/^\//, "");
      const token = await resolveAccessToken();
      if (!token) throw new Error("No access token available for PG storage upload");
      const body = Buffer.from(opts.fileBase64, "base64");
      const url = `${pgStorageGatewayBaseUrl(envId)}/v1/storages/object/${encodeURIComponent(bucket)}/${objectName.split("/").map(encodeURIComponent).join("/")}`;
      const response = await fetch(url, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": opts.contentType ?? "application/octet-stream",
          "Content-Length": String(body.length),
        },
        body,
      });
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(`Upload failed (${response.status}): ${text.slice(0, 240)}`);
      }
    },

    async storageUrl(cloudPath, opts) {
      if (!(await isPostgresEnv())) {
        throw new Error("storageUrl requires host COS provider for non-PG environments");
      }
      const envId = await requireEnvId();
      const bucket = opts?.bucket?.trim();
      if (!bucket) throw new Error("bucket required");
      const token = await resolveAccessToken();
      if (!token) throw new Error("No access token for signed download URL");
      const objectName = cloudPath.replace(/^\//, "");
      const signUrl = `${pgStorageGatewayBaseUrl(envId)}/v1/storages/object/sign/${encodeURIComponent(bucket)}/${objectName.split("/").map(encodeURIComponent).join("/")}`;
      const response = await fetch(signUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ expiresIn: 3600 }),
      });
      if (!response.ok) {
        throw new Error(`Sign download URL failed (${response.status})`);
      }
      const payload = rec(await response.json().catch(() => ({})));
      const url = str(payload.url ?? payload.signedUrl ?? payload.downloadUrl);
      if (!url) throw new Error("Signed URL missing from gateway response");
      return { url, expiresInSec: 3600 };
    },

    async authStatus() {
      // 纯本地读 token 存在性（IPC 到 cloudbase-mcp，不打云 API）。
      // 真实云端探测只发生在用户主动操作（登录/切环境），面板轮询走本路径零开销。
      return buildAuthStatus(false);
    },

    async startLogin(method: LoginMethod = "device-code", params?: { envId?: string; apiKey?: string }) {
      if (method === "host-injected") {
        return buildAuthStatus(true);
      }
      if (method === "apikey") {
        const envId = params?.envId;
        const apiKey = params?.apiKey;
        if (!envId || !apiKey) {
          return {
            signedIn: false,
            persisted: false,
            tempCredentialsAvailable: false,
            loginOptions: defaultLoginOptions(),
            message: "API Key 登录需要 envId 与 apiKey",
          } satisfies AuthStatus;
        }
        invalidateAuthCaches();
        const payload = await rawAuthCall({
          action: "login_by_api_key",
          envId,
          apiKey,
        });
        const status = mapAuthPayload(payload, await probeCredentials());
        notifyAuthListeners(status);
        return status;
      }
      const payload = await rawAuthCall({ action: "start_auth", authMode: "device" });
      const status = mapAuthPayload(payload, false);
      status.signedIn = false;
      if (payload.verification_uri_complete || payload.verificationUrl) {
        status.verificationUrl =
          str(payload.verification_uri_complete ?? payload.verificationUrl ?? payload.url) ?? "";
        status.userCode = str(payload.user_code ?? payload.userCode) ?? "";
        status.message = scrubInternalCodes(
          str(payload.message) ?? "请在浏览器完成 device-code 授权",
        );
      }
      notifyAuthListeners(status);
      return status;
    },

    async startAuth() {
      return service.startLogin!("device-code");
    },

    authStateChange(listener: AuthStateListener): () => void {
      authListeners.add(listener);
      // 事件驱动：登录态/环境态变更由 notifyAuthListeners 广播（本地操作、
      // bridge onEnvChanged），定时器只做 60s 兜底且纯本地读 token（不碰网络）。
      if (!authPollTimer) {
        authPollTimer = setInterval(() => {
          void buildAuthStatus(false).then(notifyAuthListeners);
        }, AUTH_FALLBACK_INTERVAL_MS);
      }
      void buildAuthStatus(false).then(listener);
      return () => {
        authListeners.delete(listener);
        if (authListeners.size === 0 && authPollTimer) {
          clearInterval(authPollTimer);
          authPollTimer = undefined;
        }
      };
    },

    async logout() {
      await rawAuthCall({ action: "logout", confirm: "yes" });
      invalidateAuthCaches();
      const status: AuthStatus = {
        signedIn: false,
        persisted: false,
        tempCredentialsAvailable: false,
        loginOptions: defaultLoginOptions(),
        message: "已退出登录",
      };
      notifyAuthListeners(status);
      return status;
    },

    async listEnvironments() {
      const payload = await callCapi("tcb", "DescribeEnvs", {});
      const candidates = arr(
        payload.env_candidates ?? payload.envCandidates ?? payload.EnvList ?? payload.Envs,
      );
      return candidates
        .map((item): EnvItem => {
          const row = rec(item);
          return {
            envId: str(row.envId ?? row.EnvId ?? row.env_id) ?? "unknown",
            alias: str(row.alias ?? row.Alias),
            region: str(row.region ?? row.Region),
            status: str(row.status ?? row.Status),
            envType: str(row.env_type ?? row.envType ?? row.EnvType),
          };
        })
        .filter((item) => item.status === "NORMAL" || item.status === undefined);
    },

    async setEnvironment(envId) {
      const payload = await rawAuthCall({ action: "set_env", envId });
      const sessionId = getCurrentSessionId?.();
      const resolvedEnvId = str(payload.envId ?? payload.EnvId) ?? envId;
      if (sessionEnvCache && sessionId) {
        sessionEnvCache.set(sessionId, resolvedEnvId);
        writeEnvHint(sessionEnvCache, sessionId, resolvedEnvId);
      }
      // 面板自己就是环境变更当事人：本地直接更新状态并广播，零云端调用
      invalidateAuthCaches();
      const status = await buildAuthStatus(false);
      status.envId = resolvedEnvId;
      notifyAuthListeners(status);
      return status;
    },

    async appAuthConfig() {
      return service.getAuthLoginConfig!();
    },

    async getAuthLoginConfig() {
      const envId = await requireEnvId();
      const payload = await callCapi("tcb", "DescribeAppAuth", { EnvId: envId }).catch(() => ({} as LooseRecord));
      const providers = arr(payload.Providers ?? payload.providers).map(
        (item): AppAuthConfig["providers"][number] => {
          const row = rec(item);
          const rawName = str(row.ProviderType ?? row.type ?? row.name) ?? "unknown";
          return {
            name: providerLabel(rawName),
            enabled: Boolean(row.Status === "ENABLED" || row.enabled || row.Enable),
          };
        },
      );
      return { providers } satisfies AppAuthConfig;
    },

    async metrics() {
      const names = [
        { metricName: "FunctionInvocation", label: "函数调用" },
        { metricName: "DbRead", label: "DB 读" },
        { metricName: "DbWrite", label: "DB 写" },
        { metricName: "FunctionError", label: "错误率", danger: true },
      ] as const;
      const envId = await resolveActiveEnvId();
      if (!envId) {
        return names.map((item) => ({
          name: item.metricName,
          label: item.label,
          valueLabel: "—",
          points: [],
          danger: "danger" in item ? item.danger : false,
        }));
      }
      // TTL 缓存：React 重渲染会短时间重复拉取（每次串行 4 次 DescribeCurveData）
      const cached = resultCache.get(`metrics:${envId}`);
      if (cached) return cached as MetricSeries[];
      const end = new Date();
      const start = new Date(end.getTime() - 24 * 3600 * 1000);
      const fmt = (d: Date) =>
        `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
      const series: MetricSeries[] = [];
      for (const item of names) {
        try {
          const payload = await callCapi("tcb", "DescribeCurveData", {
            EnvId: envId,
            MetricName: item.metricName,
            StartTime: fmt(start),
            EndTime: fmt(end),
            Period: 3600,
          });
          const points = extractPoints(payload);
          const latest = points[points.length - 1] ?? 0;
          series.push({
            name: item.metricName,
            label: item.label,
            valueLabel: formatMetricValue(latest, item.metricName),
            points,
            danger: "danger" in item ? item.danger : false,
          });
        } catch {
          series.push({
            name: item.metricName,
            label: item.label,
            valueLabel: "—",
            points: [],
            danger: "danger" in item ? item.danger : false,
          });
        }
      }
      resultCache.set(`metrics:${envId}`, series);
      return series;
    },

    async usage() {
      const envId = await requireEnvId();
      const cached = resultCache.get(`usage:${envId}`);
      if (cached) return cached as UsageItem[];
      const end = new Date();
      const start = new Date(end.getFullYear(), end.getMonth(), 1);
      const fmtDate = (d: Date) =>
        `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      const payload = await callCapi("tcb", "DescribeUsage", {
        EnvId: envId,
        StartDate: fmtDate(start),
        EndDate: fmtDate(end),
      });
      const usages = arr(payload.Usages ?? payload.modules ?? payload.usage ?? payload.items);
      if (usages.length > 0) {
        const items = usages.map((item): UsageItem => {
          const row = rec(item);
          const code = str(row.Module ?? row.type ?? row.module ?? row.name) ?? "Other";
          const credits = num(row.CreditsValue);
          const used =
            str(row.used ?? row.usedLabel) ??
            (credits !== undefined ? `${credits} 资源点` : stringifyUsage(row.usedValue ?? row.value));
          const quota = str(row.quota ?? row.limit);
          return formatUsageItem(code, used, quota);
        });
        resultCache.set(`usage:${envId}`, items);
        return items;
      }
      const entries: UsageItem[] = Object.entries(rec(payload))
        .filter(([key]) =>
          [
            "FLEXDB",
            "TDSQL",
            "PostgreSQL",
            "SCF",
            "CBF",
            "EKS",
            "COS",
            "CI",
            "AI",
            "Token",
            "HOSTING",
            "Auth",
            "Gateway",
            "Workflow",
            "CLS",
            "EO",
            "STORAGE_EO",
            "StableIP",
            "VM",
            "Other",
          ].includes(key),
        )
        .map(([key, value]) => formatUsageItem(key, stringifyUsage(value)));
      resultCache.set(`usage:${envId}`, entries);
      return entries;
    },

    async recentErrors() {
      try {
        const result = await service.searchLogs({ queryString: "log:ERROR", limit: 20, sort: "desc" });
        return result.entries.slice(0, 20);
      } catch (error) {
        return [
          {
            message: scrubInternalCodes(
              error instanceof Error ? error.message : String(error),
            ),
            level: "warn" as const,
          },
        ];
      }
    },

    async checkLogService() {
      try {
        const envId = await requireEnvId();
        const end = new Date();
        await callCapi("tcb", "SearchClsLog", {
          EnvId: envId,
          QueryString: "*",
          Limit: 1,
          StartTime: formatClsTime(new Date(end.getTime() - 3600000)),
          EndTime: formatClsTime(end),
          Sort: "desc",
        });
        return true;
      } catch (error) {
        if (isClsUnavailableError(error)) return false;
        return false;
      }
    },

    async searchLogs(opts: LogSearchFilters): Promise<LogSearchResult> {
      const envId = await requireEnvId();
      const end = new Date();
      const start = new Date(end.getTime() - 4 * 3600000);
      try {
        const payload = await callCapi("tcb", "SearchClsLog", {
          EnvId: envId,
          QueryString: opts.queryString || "*",
          StartTime: toClsTime(opts.startTime, start),
          EndTime: toClsTime(opts.endTime, end),
          Limit: Math.min(opts.limit ?? 50, 100),
          Context: opts.context,
          Sort: opts.sort ?? "desc",
        });
        const envelope = `${str(payload.message) ?? ""} ${JSON.stringify(payload)}`;
        if (payload.success === false || isClsUnavailableError(envelope)) {
          throw new Error(str(payload.message) ?? CLS_UNAVAILABLE_MESSAGE);
        }
        // SearchClsLog 真实返回结构为 { LogResults: { Results: [...], Context } }，
        // 兼容顶层字段的历史形态
        const logResults = rec(payload.LogResults ?? payload.logResults);
        const logs = arr(
          logResults.Results ?? logResults.results ?? payload.Results ?? payload.logs ?? payload.items,
        );
        const contextOut = str(logResults.Context ?? logResults.context ?? payload.Context ?? payload.context);
        return {
          entries: logs.map((item, index): LogEntry => mapLogEntry(item, index)),
          context: contextOut,
        };
      } catch (error) {
        if (isClsUnavailableError(error)) {
          throw new Error(CLS_UNAVAILABLE_MESSAGE);
        }
        throw error;
      }
    },

    async getTableSchema(schemaTable): Promise<TableSchemaDetail> {
      const qualified = schemaTable.includes(".") ? schemaTable : `public.${schemaTable}`;
      const [colPayload, idxPayload, fkPayload, rlsPayload, policyPayload] = await Promise.all([
        executePgSql(sqlTableColumns(qualified)),
        executePgSql(sqlListIndexes(qualified)),
        executePgSql(sqlTableForeignKeys(qualified)),
        executePgSql(sqlTableRlsStatus(qualified)),
        executePgSql(sqlListSchemaPolicies(qualified.split(".")[0] ?? "public")),
      ]);
      const colRows = parseSqlRows(colPayload);
      const columns = colRows.map((row) => ({
        name: str(row.column_name) ?? "unknown",
        type: str(row.data_type) ?? "unknown",
        dataType: str(row.data_type) ?? "unknown",
        nullable: str(row.is_nullable)?.toUpperCase() === "YES",
        isUpdatable: true,
        primaryKey: Boolean(row.is_pk),
      }));
      const mapped = mapSchemaColumns({
        columns,
        primaryKey: columns.filter((c) => c.primaryKey).map((c) => c.name),
        kind: "table",
      });
      const rlsRow = parseSqlRows(rlsPayload)[0] ?? {};
      const tableName = qualified.split(".")[1] ?? qualified;
      const schemaName = qualified.split(".")[0] ?? "public";
      const policiesRaw = parseSqlRows(policyPayload).filter(
        (p) => str(p.tablename) === tableName && str(p.schemaname) === schemaName,
      );
      return {
        schemaTable: qualified,
        kind: "table",
        rowCount: null,
        columns: mapped,
        primaryKey: mapped.filter((c) => c.primaryKey).map((c) => c.name),
        indexes: parseSqlRows(idxPayload).map((row) => ({
          name: str(row.indexname) ?? "index",
          definition: str(row.indexdef) ?? "",
        })),
        foreignKeys: parseSqlRows(fkPayload).map((row) => ({
          constraintName: str(row.constraint_name) ?? "",
          columnName: str(row.column_name) ?? "",
          references: str(row.references) ?? "",
          referencedColumn: str(row.referenced_column) ?? "",
        })),
        security: {
          rowLevelSecurityEnabled: Boolean(rlsRow.rls_enabled),
          forceRowLevelSecurity: Boolean(rlsRow.force_rls),
          policies: policiesRaw.map(mapPolicyRow),
        },
      };
    },

    async listSchemaPolicies(schema = "public") {
      const payload = await executePgSql(sqlListSchemaPolicies(schema));
      return parsePolicyRows(payload);
    },

    async listSchemas() {
      const payload = await executePgSql(sqlListSchemas());
      return parseSqlRows(payload).map((row) => ({
        name: str(row.name) ?? "unknown",
        owner: str(row.owner),
      }));
    },

    async listTriggers(schema = "public") {
      const payload = await executePgSql(sqlListTriggers(schema));
      return parseSqlRows(payload).map((row) => ({
        schema: str(row.schema) ?? schema,
        table: str(row.table_name) ?? "",
        name: str(row.name) ?? "unknown",
        definition: str(row.definition),
      }));
    },

    async listTypes(schema = "public") {
      const payload = await executePgSql(sqlListTypes(schema));
      return parseSqlRows(payload).map((row) => ({
        schema: str(row.schema) ?? schema,
        name: str(row.name) ?? "unknown",
        definition: str(row.definition),
      }));
    },

    async listColumnPrivileges(schemaTable: string) {
      const payload = await executePgSql(
        sqlListColumnPrivileges(schemaTable.includes(".") ? schemaTable : `public.${schemaTable}`),
      );
      return parseSqlRows(payload).map((row) => ({
        grantee: str(row.grantee) ?? "",
        columnName: str(row.column_name) ?? "",
        privilegeType: str(row.privilege_type) ?? "",
      }));
    },

    async runPgDDL(sql, confirm) {
      if (!confirm) {
        throw new Error("runPgDDL 需要 confirm=true");
      }
      const payload = await executePgSqlWithDdlRetry(sql);
      return {
        ok: payload.error === undefined && payload.Error === undefined,
        message: str(payload.message) ?? "OK",
      };
    },

    async upsertPolicy(input: PolicyInput & { previousName?: string }, confirm: boolean) {
      const sql = input.previousName ? sqlAlterPolicy(input) : sqlCreatePolicy(input);
      await service.runPgDDL(sql, confirm);
    },

    async dropPolicy(schemaTable: string, policyName: string, confirm: boolean) {
      await service.runPgDDL(sqlDropPolicy(schemaTable, policyName), confirm);
    },

    async toggleTableRls(schemaTable: string, enable: boolean, confirm: boolean) {
      await service.runPgDDL(sqlToggleRLS(schemaTable, enable), confirm);
    },

    async listPgFunctions(schema = "public") {
      const payload = await executePgSql(sqlListFunctions(schema));
      return parseSqlRows(payload).map((row): PgFunctionRow => ({
        schema: str(row.schema) ?? schema,
        name: str(row.name) ?? "unknown",
        returnType: str(row.return_type),
        language: str(row.language),
      }));
    },

    async listPgExtensions() {
      const payload = await executePgSql(sqlListExtensions());
      return parseSqlRows(payload).map((row): PgExtensionRow => ({
        name: str(row.name) ?? "unknown",
        schema: str(row.schema),
        version: str(row.version),
      }));
    },

    async listPgRoles() {
      const payload = await executePgSql(sqlListRoles());
      return parseSqlRows(payload).map((row): PgRoleRow => ({
        name: str(row.name) ?? "unknown",
        superuser: Boolean(row.superuser),
        canLogin: Boolean(row.can_login),
      }));
    },

    async listMigrations() {
      try {
        const payload = await executePgSql(sqlListMigrations());
        return parseSqlRows(payload).map((row): PgMigrationRow => ({
          version: str(row.version) ?? "unknown",
          name: str(row.name),
          appliedAt: str(row.applied_at),
        }));
      } catch {
        return [];
      }
    },

    async listPgMigrations() {
      return service.listMigrations!();
    },

    async listGatewayRoutes(): Promise<GatewayRoute[]> {
      const envId = await requireEnvId();
      const payload = await callCapi("tcb", "DescribeHTTPServiceRoute", {
        EnvId: envId,
        Filters: [{ Name: "DomainType", Values: ["HTTPSERVICE"] }],
        Offset: 0,
        Limit: 100,
      });
      const domains = arr(payload.Domains ?? payload.domains);
      const routes: GatewayRoute[] = [];
      for (const domainEntry of domains) {
        const domainRow = rec(domainEntry);
        const domain = str(domainRow.Domain ?? domainRow.domain) ?? "";
        for (const route of arr(domainRow.Routes ?? domainRow.routes)) {
          routes.push(mapGatewayRoute(route, domain));
        }
      }
      return routes;
    },

    async upsertGatewayRoute(input: GatewayRouteInput) {
      const envId = await requireEnvId();
      if (input.routeId) {
        await callCapi("tcb", "ModifyHTTPServiceRoute", {
          EnvId: envId,
          Domain: input.domain,
          Routes: [
            {
              Path: input.path,
              UpstreamResourceType: input.upstreamResourceType,
              UpstreamResourceName: input.upstreamResourceName,
              EnableAuth: input.enableAuth,
              EnablePathTransmission: input.enablePathTransmission,
              Enable: input.enable ?? true,
            },
          ],
        });
        return;
      }
      await callCapi("tcb", "CreateHTTPServiceRoute", {
        EnvId: envId,
        Domain: {
          Domain: input.domain,
          Routes: [
            {
              Path: input.path,
              UpstreamResourceType: input.upstreamResourceType,
              UpstreamResourceName: input.upstreamResourceName,
              EnableAuth: input.enableAuth,
              EnablePathTransmission: input.enablePathTransmission,
              Enable: input.enable ?? true,
            },
          ],
        },
      });
    },

    async deleteGatewayRoute(routeId, confirm) {
      if (!confirm) throw new Error("deleteGatewayRoute 需要 confirm=true");
      const envId = await requireEnvId();
      const routes = await service.listGatewayRoutes();
      // DescribeHTTPServiceRoute often omits RouteId; mapGatewayRoute synthesizes
      // `${domain}::${path}` so UI + host can still address a row.
      const target =
        routes.find((r) => r.routeId === routeId) ??
        routes.find((r) => gatewayRouteKey(r.domain, r.path) === routeId);
      if (!target) throw new Error(`Route ${routeId} not found`);
      // 876/129799：DeleteHTTPServiceRoute 参数为 Paths.N（String 数组）；
      // Paths 为空则删除域名及全部路由——此处仅删单条 path 路由
      await callCapi("tcb", "DeleteHTTPServiceRoute", {
        EnvId: envId,
        Domain: target.domain,
        Paths: [target.path],
      });
    },

    async getGatewayPrivilege(): Promise<GatewayPrivilege> {
      const envId = await requireEnvId();
      const payload = await callCapi("tcb", "DescribeCloudBaseGWService", {
        ServiceId: envId,
        EnableRegion: true,
        EnableUnion: true,
      });
      return {
        enableService: Boolean(payload.EnableService ?? payload.enableService),
        enableAuth: Boolean(payload.EnableAuth ?? payload.enableAuth),
      };
    },

    async listCustomDomains() {
      const envId = await requireEnvId();
      const payload = await callCapi("tcb", "DescribePublicGwDomains", { EnvId: envId });
      return arr(payload.Domains ?? payload.domains).map((item) => {
        const row = rec(item);
        return {
          domain: str(row.Domain ?? row.domain) ?? "",
          status: (str(row.Status ?? row.status)?.toLowerCase() === "ok" ? "ok" : "binding") as
            | "binding"
            | "ok"
            | "fail",
          accessType: str(row.AccessType ?? row.accessType) as "DIRECT" | "CDN" | "CUSTOM" | undefined,
          certificateId: str(row.CertId ?? row.certificateId),
          cnameTarget: str(row.CNAMEDomain ?? row.cnameTarget),
          createdAt: str(row.CreateTime ?? row.createdAt),
        };
      });
    },

    async listGatewayDomains() {
      const domains = await service.listCustomDomains!();
      return domains.map((d) => d.domain).filter(Boolean);
    },

    async bindCustomDomain(input: {
      domain: string;
      certId?: string;
      cnameDomain?: string;
      accessType?: string;
      description?: string;
    }) {
      const envId = await requireEnvId();
      await callCapi("tcb", "CreatePublicGwCustomDomain", {
        EnvId: envId,
        CustomDomain: input.domain,
        CertId: input.certId,
        CNAMEDomain: input.cnameDomain,
        Desc: input.description,
      }).catch(async () =>
        callCapi("tcb", "BindPublicGwCustomDomain", {
          EnvId: envId,
          CustomDomain: input.domain,
          CertId: input.certId,
          CNAMEDomain: input.cnameDomain,
        }),
      );
    },

    async deleteCustomDomain(domain: string, confirm: boolean) {
      if (!confirm) throw new Error("deleteCustomDomain 需要 confirm=true");
      const envId = await requireEnvId();
      await callCapi("tcb", "UnbindPublicGwCustomDomain", {
        EnvId: envId,
        CustomDomain: domain,
      });
    },

    async listSafetyDomains() {
      const envId = await requireEnvId();
      const payload = await callCapi("tcb", "DescribeSafetySource", {
        EnvId: envId,
        Offset: 0,
        Limit: 100,
      });
      return arr(payload.Sources ?? payload.sources ?? payload.items).map((item) => {
        const row = rec(item);
        return {
          id: str(row.ItemId ?? row.id) ?? "",
          appName: str(row.AppName ?? row.appName) ?? "",
        };
      });
    },

    async getStorageSecurityRules(bucketName?: string) {
      const envId = await requireEnvId();
      const bucket = bucketName ?? (await resolveDefaultBucket(envId));
      if (!bucket) return { aclTag: "PRIVATE" as const, rule: undefined };
      const payload = await callCapi("tcb", "DescribeStorageSafeRule", {
        EnvId: envId,
        Bucket: bucket,
      });
      return {
        aclTag: (str(payload.AclTag ?? payload.aclTag) ?? "PRIVATE") as
          | "READONLY"
          | "PRIVATE"
          | "ADMINWRITE"
          | "ADMINONLY"
          | "CUSTOM",
        rule: str(payload.Rule ?? payload.rule),
      };
    },

    async setStorageSecurityRules(rules: { aclTag: string; rule?: string; bucket?: string }) {
      const envId = await requireEnvId();
      const bucket = rules.bucket ?? (await resolveDefaultBucket(envId));
      if (!bucket) throw new Error("无法解析存储 Bucket");
      await callCapi("tcb", "ModifyStorageSafeRule", {
        EnvId: envId,
        Bucket: bucket,
        AclTag: rules.aclTag,
        Rule: rules.rule,
      });
    },

    async listCdnCacheConfig(bucketName?: string) {
      const envId = await requireEnvId();
      const bucket = bucketName ?? (await resolveDefaultBucket(envId));
      if (!bucket) return { status: "unknown" as const };
      const payload = await callCapi("tcb", "DescribeCDNChainTask", {
        EnvId: envId,
        Bucket: bucket,
      }).catch(() => ({} as LooseRecord));
      return {
        status: (str(payload.Status ?? payload.status) ?? "unknown") as string,
      };
    },

    async getStorageCustomDomains() {
      const envId = await requireEnvId();
      const payload = await callCapi("tcb", "DescribeHostingDomain", {
        EnvId: envId,
      }).catch(() => ({} as LooseRecord));
      return arr(payload.DomainSet ?? payload.Domains ?? payload.domains).map((item) => {
        const row = rec(item);
        return {
          domain: str(row.Domain ?? row.domain) ?? "",
          status: str(row.Status ?? row.status),
        };
      });
    },

    async listFunctionNames() {
      const envId = await requireEnvId();
      const payload = await callCapi("tcb", "ListFunctions", { EnvId: envId, Limit: 100, Offset: 0 });
      return arr(payload.Functions ?? payload.functions)
        .map((item) => str(rec(item).FunctionName ?? rec(item).Name))
        .filter((value): value is string => Boolean(value));
    },

    async listFunctions(opts) {
      const envId = await requireEnvId();
      try {
        const payload = await callCapi("tcb", "ListFunctions", {
          EnvId: envId,
          Limit: opts?.limit ?? 100,
          Offset: opts?.offset ?? 0,
          ...(opts?.searchKey ? { SearchKey: opts.searchKey } : {}),
        });
        return arr(payload.Functions ?? payload.functions)
          .map(mapFunctionSummary)
          .filter((item): item is NonNullable<typeof item> => Boolean(item));
      } catch (err) {
        // 部分环境（如未开通函数后端的 PG 环境）ListFunctions 会报
        // function backend not found —— 降级为空态而非面板吃原始报错。
        if (/backend not found/i.test(err instanceof Error ? err.message : String(err))) {
          return [];
        }
        throw err;
      }
    },

    async getFunction(name) {
      const envId = await requireEnvId();
      try {
        const payload = await callCapi("tcb", "GetFunction", {
          EnvId: envId,
          FunctionName: name,
          Namespace: envId,
        });
        return mapFunctionDetail(payload, name);
      } catch {
        const payload = await callCapi("tcb", "GetFunction", {
          EnvId: envId,
          FunctionName: name,
        });
        return mapFunctionDetail(payload, name);
      }
    },

    async listFunctionTriggers(name) {
      const envId = await requireEnvId();
      const detail = await service.getFunction!(name);
      if (detail.triggers.length > 0) return detail.triggers;
      try {
        const payload = await callCapi("scf", "ListTriggers", {
          FunctionName: name,
          Namespace: envId,
        });
        return arr(payload.Triggers ?? payload.triggers)
          .map(mapFunctionTrigger)
          .filter((item): item is NonNullable<typeof item> => Boolean(item));
      } catch {
        return [];
      }
    },

    async listFunctionLogs(name, opts) {
      const envId = await requireEnvId();
      try {
        const payload = await callCapi("tcb", "GetFunctionLogs", {
          EnvId: envId,
          FunctionName: name,
          Limit: opts?.limit ?? 20,
          Offset: 0,
        });
        return arr(payload.Data ?? payload.Logs ?? payload.logs)
          .map(mapFunctionLog)
          .filter((item): item is NonNullable<typeof item> => Boolean(item));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!FN_LOGS_CLS_FALLBACK.test(message)) throw error;
        const cls = await service.searchLogs({
          queryString: `functionName:${name}`,
          service: "tcb",
          limit: opts?.limit ?? 20,
        });
        return cls.entries.map((entry) => ({
          requestId: entry.id,
          time: entry.time,
          message: entry.message,
        }));
      }
    },

    async invokeFunction(name, payload) {
      const envId = await requireEnvId();
      const eventPayload = payload?.trim() || "{}";
      try {
        JSON.parse(eventPayload);
      } catch {
        throw new Error("Payload must be valid JSON");
      }
      const result = await callCapi("scf", "Invoke", {
        FunctionName: name,
        Namespace: envId,
        ClientContext: "",
        LogType: "Tail",
        Qualifier: "$LATEST",
        Event: eventPayload,
      });
      const ret = rec(result.Result ?? result);
      const msg = str(ret.RetMsg ?? ret.retMsg) ?? JSON.stringify(result);
      const log = str(result.LogResult ?? result.Log ?? ret.Log);
      return { result: log ? `${msg}\n\n--- Log ---\n${log}` : msg };
    },

    async listCloudRunServices() {
      const envId = await requireEnvId();
      const payload = await callCapi("tcbr", "DescribeCloudRunServers", { EnvId: envId });
      return arr(payload.ServerList ?? payload.serverList)
        .map(mapCloudRunService)
        .filter((item): item is NonNullable<typeof item> => Boolean(item));
    },

    async getCloudRunService(name) {
      const envId = await requireEnvId();
      const payload = await callCapi("tcbr", "DescribeCloudRunServerDetail", {
        EnvId: envId,
        ServerName: name,
      });
      const service =
        mapCloudRunService(payload.ServerBaseInfo ?? payload.Server ?? payload) ?? {
          name,
        };
      const versions = arr(
        payload.VersionItems ?? payload.Versions ?? rec(payload.ServerBaseInfo).VersionItems,
      )
        .map(mapCloudRunVersion)
        .filter((item): item is NonNullable<typeof item> => Boolean(item));
      return { service, versions };
    },

    async listCloudRunDeployRecords(name) {
      const envId = await requireEnvId();
      const payload = await callCapi("tcbr", "DescribeCloudRunDeployRecord", {
        EnvId: envId,
        ServerName: name,
      });
      return arr(payload.DeployRecord ?? payload.Records ?? payload.DeployRecords)
        .map(mapCloudRunDeploy)
        .filter((item): item is NonNullable<typeof item> => Boolean(item));
    },

    async getCloudRunProcessLog(name, runId) {
      const envId = await requireEnvId();
      let resolvedRunId = runId;
      if (!resolvedRunId) {
        const records = await service.listCloudRunDeployRecords!(name);
        resolvedRunId = records[0]?.runId;
      }
      if (!resolvedRunId) return [];
      const payload = await callCapi("tcbr", "DescribeCloudRunProcessLog", {
        EnvId: envId,
        ServerName: name,
        RunId: resolvedRunId,
      });
      return arr(payload.Logs ?? payload.logs ?? payload.Log).map(mapCloudRunLogLine);
    },

    async getCloudRunBuildLog(name, buildId) {
      const envId = await requireEnvId();
      try {
        const payload = await callCapi("tcbr", "DescribeCloudRunBuildLog", {
          EnvId: envId,
          ServerName: name,
          ...(buildId ? { BuildId: buildId } : {}),
        });
        const text = str(rec(payload.Log).Text) ?? str(payload.Text) ?? JSON.stringify(payload);
        return { text };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { text: "", unsupportedReason: /CODING|qcloud user/i.test(message) ? BUILD_LOG_CODING : message };
      }
    },

    async listHostingDomains() {
      const envId = await requireEnvId();
      const domains: ReturnType<typeof mapHostingDomain>[] = [];
      try {
        const hosting = await callCapi("tcb", "DescribeHostingDomain", { EnvId: envId });
        for (const item of arr(hosting.DomainSet ?? hosting.Domains)) {
          domains.push(mapHostingDomain(item, "custom"));
        }
        if (str(hosting.DefaultDomain)) {
          domains.push({ domain: str(hosting.DefaultDomain)!, kind: "default", status: "online" });
        }
      } catch {
        // continue
      }
      try {
        const env = await describeEnvRecord(envId);
        for (const item of arr(env.StaticStorages ?? env.staticStorages)) {
          domains.push(mapHostingDomain(item, "default"));
        }
      } catch {
        // continue
      }
      try {
        const apps = await callCapi("tcb", "DescribeCloudAppList", {
          EnvId: envId,
          DeployType: "static-hosting",
          PageNo: 1,
          PageSize: 50,
        });
        for (const item of arr(apps.ServiceList ?? apps.apps)) {
          domains.push(mapHostingDomain(item, "app"));
        }
      } catch {
        // continue
      }
      const seen = new Set<string>();
      return domains.filter((item): item is NonNullable<typeof item> => {
        if (!item?.domain || seen.has(item.domain)) return false;
        seen.add(item.domain);
        return true;
      });
    },

    async listHostingVersions() {
      const envId = await requireEnvId();
      const records: ReturnType<typeof mapHostingVersion>[] = [];
      const apps = await callCapi("tcb", "DescribeCloudAppList", {
        EnvId: envId,
        DeployType: "static-hosting",
        PageNo: 1,
        PageSize: 50,
      }).catch(() => ({}) as LooseRecord);
      for (const app of arr(apps.ServiceList ?? apps.apps)) {
        const serviceName = str(rec(app).ServiceName ?? rec(app).serviceName);
        if (!serviceName) continue;
        try {
          const versions = await callCapi("tcb", "DescribeCloudAppVersionList", {
            EnvId: envId,
            DeployType: "static-hosting",
            ServiceName: serviceName,
            PageNo: 1,
            PageSize: 20,
          });
          for (const version of arr(versions.VersionList ?? versions.versions)) {
            records.push(mapHostingVersion(serviceName, version));
          }
        } catch {
          // skip
        }
      }
      return records.filter((item): item is NonNullable<typeof item> => Boolean(item));
    },

    async listStorageBuckets() {
      if (await isPostgresEnv()) {
        const payload = await executePgSql(
          "SELECT id, name, public, created_at FROM storage.buckets ORDER BY created_at DESC NULLS LAST;",
        );
        return parseSqlRows(payload)
          .map((row) =>
            mapStorageBucket(
              {
                Name: str(row.id ?? row.name),
                CreateTime: str(row.created_at),
              },
              "storage",
            ),
          )
          .filter((item): item is NonNullable<typeof item> => Boolean(item));
      }
      const envId = await requireEnvId();
      const env = await describeEnvRecord(envId);
      return arr(env.Storages ?? env.storages)
        .map((item) => mapStorageBucket(item, "storage"))
        .filter((item): item is NonNullable<typeof item> => Boolean(item));
    },

    async listHostingObjects(prefix) {
      const envId = await requireEnvId();
      const store = await callCapi("tcb", "DescribeStaticStore", { EnvId: envId }).catch(
        () => ({} as LooseRecord),
      );
      const stores = arr(store.Data ?? store.data ?? store.StaticStoreInfo ?? store.staticStoreInfo);
      const first = rec(stores[0] ?? {});
      const bucket = str(first.Bucket ?? first.bucket);
      const region = str(first.Region ?? first.region);
      if (!bucket || !region) return [];
      // 仅用于插件服务端进程内签名一次 COS GET Bucket 请求；临时凭据绝不记录日志，
      // 也不返回给前端或模型上下文（data-service 受 capi-only 约束不直接依赖 hosting 工具）。
      const credPayload = await rawAuthCall({
        action: "get_temp_credentials",
        confirm: "yes",
        reveal: true,
      });
      const cred = rec(credPayload.credentials ?? credPayload);
      const secretId = str(cred.secretId ?? cred.SecretId);
      const secretKey = str(cred.secretKey ?? cred.SecretKey);
      const token = str(cred.token ?? cred.Token ?? cred.sessionToken ?? cred.SessionToken);
      if (!secretId || !secretKey || !token) {
        throw new Error("当前登录态不支持导出临时密钥，无法列出托管文件");
      }
      const cleanPrefix = (prefix ?? "").replace(/^\//, "");
      const xml = await cosListObjects({
        bucket,
        region,
        params: {
          "delimiter": "/",
          "encoding-type": "url",
          "max-keys": "1000",
          "prefix": cleanPrefix,
        },
        secretId,
        secretKey,
        token,
      });
      return parseCosListObjectsXml(xml, cleanPrefix);
    },

    async listCdnCacheItems(bucketName?: string) {
      const envId = await requireEnvId();
      const bucket = await resolveDefaultBucket(envId, bucketName);
      if (!bucket) return [];
      const payload = await callCapi("tcb", "DescribeCDNChainTask", {
        EnvId: envId,
        Bucket: bucket,
      }).catch(() => ({} as LooseRecord));
      return [mapCdnCacheItem(payload, bucket)];
    },

    async createStorageBucket(name: string, opts?: { public?: boolean }) {
      const trimmed = name.trim();
      if (!trimmed || !/^[a-z0-9][a-z0-9_-]*$/i.test(trimmed)) {
        throw new Error("Invalid bucket name");
      }
      if (await isPostgresEnv()) {
        const escaped = escapeSqlLiteral(trimmed);
        const publicFlag = opts?.public ? "true" : "false";
        await executePgSqlWithDdlRetry(
          `INSERT INTO storage.buckets (id, name, public) VALUES ('${escaped}', '${escaped}', ${publicFlag});`,
        );
        return;
      }
      throw new Error("该环境不支持创建存储桶");
    },

    async deleteStorageBucket(name: string, confirm: boolean) {
      if (!confirm) throw new Error("deleteStorageBucket requires confirm=true");
      if (await isPostgresEnv()) {
        const escaped = escapeSqlLiteral(name.trim());
        await executePgSqlWithDdlRetry(`DELETE FROM storage.buckets WHERE id = '${escaped}';`);
        return;
      }
      throw new Error("该环境不支持删除存储桶");
    },

    async listSslCertificates() {
      try {
        const payload = await callCapi("ssl", "DescribeCertificates", { Offset: 0, Limit: 100 });
        return arr(payload.Certificates ?? payload.certificates).map((item) => {
          const row = rec(item);
          return {
            id: str(row.CertificateId ?? row.certificateId ?? row.Id) ?? "",
            name: str(row.Alias ?? row.Domain ?? row.domain) ?? "",
            status: str(row.Status ?? row.status),
          };
        });
      } catch {
        return [];
      }
    },

    async listAuthDomains() {
      const envId = await requireEnvId();
      const payload = await callCapi("tcb", "DescribeAuthDomains", { EnvId: envId }).catch(
        () => ({} as LooseRecord),
      );
      return arr(payload.Domains ?? payload.AuthDomains ?? payload.domains).map((item) => {
        const row = rec(item);
        return {
          domain: str(row.Domain ?? row.domain) ?? "",
          id: str(row.Id ?? row.id),
          status: str(row.Status ?? row.status),
        };
      });
    },

    async deleteAuthDomain(domainId: string, confirm: boolean) {
      if (!confirm) throw new Error("deleteAuthDomain 需要 confirm=true");
      const envId = await requireEnvId();
      await callCapi("tcb", "DeleteAuthDomain", {
        EnvId: envId,
        DomainIds: [domainId],
      });
    },

    async setGatewayServiceEnabled(enable) {
      const envId = await requireEnvId();
      await callCapi("tcb", "ModifyCloudBaseGWPrivilege", {
        ServiceId: envId,
        EnableService: enable,
      });
    },

    async setGatewayAuthEnabled(enable) {
      const envId = await requireEnvId();
      // 对照 cloudbase-mcp authSwitch 实现：Options Key 必须为 "authswitch"，
      // 且 EnableService 必填（与鉴权开关同值透传）
      await callCapi("tcb", "ModifyCloudBaseGWPrivilege", {
        ServiceId: envId,
        EnableService: enable,
        Options: [{ Key: "authswitch", Value: enable ? "true" : "false" }],
      });
    },

    async fetchMetricSeries(metricName, opts) {
      const labels: Record<string, string> = {
        FunctionInvocation: "函数调用",
        DbRead: "DB 读",
        DbWrite: "DB 写",
        FunctionError: "错误率",
      };
      const envId = await resolveActiveEnvId();
      if (!envId) {
        return {
          name: metricName,
          label: labels[metricName] ?? metricName,
          valueLabel: "—",
          points: [],
          danger: metricName === "FunctionError",
        } satisfies MetricSeries;
      }
      try {
        const payload = await callCapi("tcb", "DescribeCurveData", {
          EnvId: envId,
          MetricName: metricName,
          StartTime: opts?.startTime,
          EndTime: opts?.endTime,
          Period: opts?.period ?? 3600,
        });
        const points = extractPoints(payload);
        const latest = points[points.length - 1] ?? 0;
        return {
          name: metricName,
          label: labels[metricName] ?? metricName,
          valueLabel: formatMetricValue(latest, metricName),
          points,
          danger: metricName === "FunctionError",
        } satisfies MetricSeries;
      } catch {
        return {
          name: metricName,
          label: labels[metricName] ?? metricName,
          valueLabel: "—",
          points: [],
          danger: metricName === "FunctionError",
        };
      }
    },

    async envInfo() {
      const auth = await rawAuthCall({ action: "status" }).catch(() => ({} as LooseRecord));
      const activeEnvId = str(auth.current_env_id ?? auth.currentEnvId) ?? "";
      // TTL 缓存：React 重渲染会短时间重复拉取（每次约 5 次 capi 调用）
      const cached = resultCache.get(`envInfo:${activeEnvId}`);
      if (cached) return cached as EnvInfoView;
      let env: LooseRecord = {};
      if (activeEnvId) {
        const info = await callCapi("tcb", "DescribeEnvs", { EnvId: activeEnvId });
        env = rec(arr(info.EnvList)[0]);
      }
      const envId = str(env.EnvId ?? env.envId) ?? activeEnvId;
      let functionCount = 0;
      if (envId) {
        try {
          const fn = await callCapi("tcb", "ListFunctions", { EnvId: envId, Limit: 100, Offset: 0 });
          functionCount = arr(fn.Functions ?? fn.functions).length;
        } catch {
          functionCount = 0;
        }
      }
      let hostingDomainCount = 0;
      if (envId) {
        try {
          const hosting = await callCapi("tcb", "DescribeHostingDomain", { EnvId: envId });
          const domains = arr(hosting.DomainSet ?? hosting.Domains ?? hosting.domains);
          const staticCount = arr(env.StaticStorages ?? env.staticStorages).length;
          hostingDomainCount =
            domains.length || staticCount || (str(hosting.DefaultDomain) ? 1 : 0);
        } catch {
          hostingDomainCount = 0;
        }
      }
      let runtimeMode = deriveRuntimeMode(env);
      let isPg = envIsPostgres(env);
      // PG 探活兜底：DescribeEnvs 查不到环境记录或记录里没有 PG 信号时
      // （平台授权 / API Key 环境，管控面不可见但数据面可用），用 ExecutePGSql
      // 确认是否 PostgreSQL 环境，避免数据库页误判为 PostgreSQL-only 占位。
      if (!isPg && envId) {
        try {
          await callCapi("tcb", "ExecutePGSql", { EnvId: envId, Sql: "SELECT 1 AS probe" });
          isPg = true;
          runtimeMode = "postgresql";
        } catch {
          // nosql 环境或数据面不可达，保持原判定
        }
      }
      const info: EnvInfoView = {
        envId,
        regionLabel: mapRegion(str(env.Region ?? env.region)),
        regionCode: str(env.Region ?? env.region),
        functionCount,
        hostingDomainCount,
        timezone: str(env.Timezone) ?? "Asia/Shanghai",
        alias: str(env.Alias ?? env.alias),
        runtimeMode,
        isPostgresEnv: isPg,
      };
      resultCache.set(`envInfo:${activeEnvId}`, info);
      return info;
    },

    async appendToSession(text) {
      if (!appendUserMessage) {
        throw new Error("当前会话未暴露 append 通道，请直接在对话框发送该指令");
      }
      await appendUserMessage(text);
    },

    async capi(service, action, params = {}) {
      return callCapi(service, action, params);
    },

    async listAccessEndpoints() {
      const endpoints: AccessEndpoint[] = [];
      let envId: string | undefined;
      try {
        envId = await requireEnvId();
      } catch {
        // 未绑定环境时返回空列表而不是抛错，避免 RPC 层把错误包装成
        // "Failed to fetch" 导致概览页访问入口整块红字。
        return endpoints;
      }
      const seen = new Set<string>();
      const pushEndpoint = (endpoint: AccessEndpoint) => {
        if (seen.has(endpoint.url)) return;
        seen.add(endpoint.url);
        endpoints.push(endpoint);
      };
      try {
        const listPayload = await callCapi("tcb", "DescribeCloudAppList", {
          EnvId: envId,
          DeployType: "static-hosting",
          PageNo: 1,
          PageSize: 100,
        });
        const apps = arr(listPayload.ServiceList ?? listPayload.apps);
        for (const app of apps) {
          const row = rec(app);
          const serviceName = str(row.ServiceName ?? row.serviceName);
          const domain = str(row.Domain ?? row.domain);
          if (serviceName && domain) {
            pushEndpoint({
              id: `app:${serviceName}`,
              label: serviceName,
              url: normalizeUrl(domain),
              resourceType: "app",
              serviceName,
            });
          }
        }
      } catch {
        // best-effort
      }
      try {
        const hosting = await callCapi("tcb", "DescribeHostingDomain", { EnvId: envId });
        const defaultDomain = str(hosting.DefaultDomain ?? hosting.defaultDomain);
        if (defaultDomain) {
          pushEndpoint({
            id: "hosting:default",
            label: "静态托管",
            url: normalizeUrl(defaultDomain),
            resourceType: "hosting",
          });
        }
      } catch {
        // optional
      }
      // DescribeEnvs 的 StaticStorages.StaticDomain 是静态托管真实访问域名，
      // 对 DescribeCloudAppList 不可见的环境（平台 / weda 环境）也能兜底返回。
      try {
        const envPayload = await callCapi("tcb", "DescribeEnvs", { EnvId: envId });
        const env = rec(arr(envPayload.EnvList)[0]);
        for (const store of arr(env.StaticStorages ?? env.staticStorages)) {
          const row = rec(store);
          const domain = str(row.StaticDomain ?? row.staticDomain ?? row.Domain ?? row.domain);
          if (domain) {
            pushEndpoint({
              id: `hosting:${domain}`,
              label: "静态托管",
              url: normalizeUrl(domain),
              resourceType: "hosting",
            });
          }
        }
      } catch {
        // optional
      }
      return endpoints;
    },

    async listDeployments() {
      const records: DeploymentRecord[] = [];
      let envId: string | undefined;
      try {
        envId = await requireEnvId();
      } catch {
        // 同 listAccessEndpoints：未绑定环境时返回空列表而不是抛错
        return records;
      }
      try {
        const listPayload = await callCapi("tcb", "DescribeCloudAppList", {
          EnvId: envId,
          DeployType: "static-hosting",
          PageNo: 1,
          PageSize: 50,
        });
        const apps = arr(listPayload.ServiceList ?? listPayload.apps);
        for (const app of apps) {
          const row = rec(app);
          const serviceName = str(row.ServiceName ?? row.serviceName);
          if (!serviceName) continue;
          const previewUrl = str(row.Domain ?? row.domain)
            ? normalizeUrl(str(row.Domain ?? row.domain)!)
            : undefined;
          try {
            const versionsPayload = await callCapi("tcb", "DescribeCloudAppVersionList", {
              EnvId: envId,
              DeployType: "static-hosting",
              ServiceName: serviceName,
              PageNo: 1,
              PageSize: 10,
            });
            const versions = arr(versionsPayload.VersionList ?? versionsPayload.versions);
            for (const version of versions) {
              const mapped = mapVersionToDeployment(serviceName, version, previewUrl);
              if (mapped) records.push(mapped);
            }
          } catch {
            // skip
          }
        }
      } catch {
        // partial
      }
      return sortDeploymentsNewestFirst(records);
    },

    async rollbackDeployment(_record) {
      return false;
    },

    async sessionBoundEnv(sessionId?: string) {
      const session = getSession?.(sessionId) as { events?: readonly unknown[] } | undefined;
      const events = session?.events;
      if (!events) return undefined;
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index] as
          | { type?: string; data?: { name?: string; arguments?: string } }
          | undefined;
        if (!event || event.type !== "tool/call") continue;
        const data = event.data ?? {};
        if (!str(data.name)?.includes("auth")) continue;
        try {
          const args = JSON.parse(data.arguments ?? "{}") as Record<string, unknown>;
          if (args.action === "set_env" && typeof args.envId === "string") {
            return args.envId;
          }
        } catch {
          // skip
        }
      }
      return undefined;
    },
  };

  // 会话 AI set_env（显式或 ensureSessionEnv 隐式重绑）→ 事件驱动同步面板状态，
  // 不依赖任何云端轮询。bridge mock 场景可能没有该方法，做能力探测。
  if (typeof bridge.onEnvChanged === "function") {
    bridge.onEnvChanged((envId) => {
      invalidateAuthCaches();
      void buildAuthStatus(false)
        .then((status) => {
          status.envId = envId;
          notifyAuthListeners(status);
        })
        .catch(() => {
          // 本地状态读失败时保持静默，等下一次事件或兜底轮询
        });
    });
  }

  return service;
}

function parseLogContentFields(row: LooseRecord): LooseRecord {
  // SearchClsLog Results[].Content is often a JSON string (accesslog payload).
  const contentRaw = row.Content ?? row.content ?? row.Logs ?? row.logs;
  if (typeof contentRaw === "string") {
    const trimmed = contentRaw.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          return rec(parsed);
        }
      } catch {
        // keep raw Content as message source below
      }
    }
    return {};
  }
  if (contentRaw !== null && typeof contentRaw === "object" && !Array.isArray(contentRaw)) {
    return rec(contentRaw);
  }
  return {};
}

function mapLogEntry(item: unknown, index: number): LogEntry {
  const row = rec(item);
  const contentFields = parseLogContentFields(row);
  // Prefer explicit top-level fields; fall back to parsed Content JSON.
  const merged: LooseRecord = { ...contentFields, ...row };
  const message = scrubInternalCodes(
    str(
      merged.log ??
        merged.message ??
        merged.Msg ??
        merged.topic ??
        (typeof merged.Content === "string" && !merged.Content.trim().startsWith("{")
          ? merged.Content
          : undefined) ??
        (typeof merged.content === "string" && !merged.content.trim().startsWith("{")
          ? merged.content
          : undefined) ??
        contentFields.path ??
        contentFields.logType ??
        (typeof row.Content === "string" ? row.Content : undefined) ??
        (typeof row.content === "string" ? row.content : undefined),
    ) ?? "",
  );
  const levelRaw = str(merged.level ?? merged.Level ?? merged.loglevel)?.toLowerCase() ?? "info";
  const level =
    levelRaw.includes("error") ? "error" :
    levelRaw.includes("warn") ? "warn" :
    levelRaw.includes("debug") ? "debug" : "info";
  return {
    id: str(merged.id ?? merged.RequestId ?? merged.PkgLogId) ?? String(index),
    time: str(merged.time ?? merged.timestamp ?? merged.Time ?? merged.Timestamp),
    service: str(merged.service ?? merged.src ?? merged.module ?? contentFields.logType),
    message: message || "—",
    title: message,
    level,
    raw: merged,
  };
}

function mapPolicyRow(item: unknown): PolicySummary {
  const row = rec(item);
  return {
    name: str(row.name ?? row.policyname) ?? "policy",
    schema: str(row.schema ?? row.schemaname),
    table: str(row.table ?? row.tablename),
    permissive: str(row.permissive),
    roles: arr(row.roles).map(String),
    command: str(row.command ?? row.cmd) ?? "ALL",
    using: str(row.using ?? row.qual),
    withCheck: str(row.withCheck ?? row.with_check),
  };
}

function parsePolicyRows(payload: LooseRecord): PolicySummary[] {
  return parseSqlRows(payload).map(mapPolicyRow);
}

function parseSqlRows(payload: LooseRecord): LooseRecord[] {
  const columns = arr(payload.columns ?? payload.Columns)
    .map((item) => (typeof item === "string" ? item : str(rec(item).name)))
    .filter((name): name is string => Boolean(name));
  const zip = (values: unknown[]): LooseRecord => {
    const row: LooseRecord = {};
    columns.forEach((col, index) => {
      row[col] = values[index];
    });
    return row;
  };
  // ExecutePGSql 的 Rows 每项可能是：对象、值数组，或 JSON 编码的值数组字符串
  // （实测 `Rows: ["[\"3\"]"]`）。字符串必须先 JSON.parse 再按列压缩，
  // 否则 rec() 会把整行吞成空对象，下游全部过滤成空列表。
  const rowsRaw = arr(payload.rows ?? payload.records ?? payload.data ?? payload.items ?? payload.Rows);
  return rowsRaw.map((item) => {
    if (typeof item === "string") {
      try {
        const parsed = JSON.parse(item) as unknown;
        if (Array.isArray(parsed)) return zip(parsed);
        if (parsed !== null && typeof parsed === "object") return rec(parsed);
      } catch {
        // 非 JSON 字符串，按单列值兜底
      }
      return zip([item]);
    }
    if (Array.isArray(item)) return zip(item);
    return rec(item);
  });
}

function gatewayRouteKey(domain: string, path: string): string {
  return `${domain}::${path}`;
}

function mapGatewayRoute(item: unknown, domainOverride?: string): GatewayRoute {
  const row = rec(item);
  const domain = domainOverride ?? str(row.Domain ?? row.domain) ?? "";
  const path = str(row.Path ?? row.path) ?? "/";
  // API often omits RouteId; synthesize a stable key so delete UI is not a no-op.
  const routeId = str(row.RouteId ?? row.routeId ?? row.id) ?? (domain ? gatewayRouteKey(domain, path) : undefined);
  return {
    routeId,
    domain,
    path,
    upstreamResourceType: str(row.UpstreamResourceType ?? row.upstreamResourceType) ?? "",
    upstreamResourceName: str(
      row.UpstreamResourceName ?? row.upstreamResourceName ?? row.targetName,
    ) ?? "",
    enableAuth: Boolean(row.EnableAuth ?? row.enableAuth),
    enable: row.Enable === undefined ? undefined : Boolean(row.Enable ?? row.enable),
    domainType: str(row.DomainType ?? row.domainType),
  };
}

function normalizeSqlRow(item: unknown): LooseRecord {
  // 与 parseSqlRows 同一契约：ExecutePGSql 的 Rows 项可能是对象、值数组或
  // JSON 编码的值数组字符串；字符串必须先解析，否则整行被吞成空对象。
  if (typeof item === "string") {
    try {
      const parsed = JSON.parse(item) as unknown;
      if (Array.isArray(parsed)) return { __values: parsed };
      if (parsed !== null && typeof parsed === "object") return rec(parsed);
    } catch {
      // 非 JSON 字符串，按单值行兜底
    }
    return { __values: [item] };
  }
  if (Array.isArray(item)) return { __values: item };
  return rec(item);
}

function materializeSqlRow(row: LooseRecord, columns: string[]): LooseRecord {
  const values = arr(row.__values);
  if (values.length === 0) return row;
  const out: LooseRecord = {};
  columns.forEach((col, index) => {
    out[col] = values[index];
  });
  return out;
}

function toRowPage(payload: LooseRecord, elapsedMs: number): RowPage {
  const rowsRaw = arr(
    payload.rows ?? payload.records ?? payload.data ?? payload.items ?? payload.Rows ?? payload.values,
  );
  const columns =
    arr(payload.columns ?? payload.Columns)
      .map((item) => (typeof item === "string" ? item : str(rec(item).name)))
      .filter((name): name is string => Boolean(name)) ?? [];
  const rows = rowsRaw
    .map(normalizeSqlRow)
    .map((row) => materializeSqlRow(row, columns));
  const inferred = columns.length > 0 ? columns : rows[0] && rows[0].__values === undefined ? Object.keys(rows[0]) : [];
  return {
    columns: inferred,
    rows,
    total: num(payload.total ?? payload.rowCount ?? payload.AffectedRows) ?? rows.length,
    elapsedMs,
  };
}

function extractPoints(payload: LooseRecord): number[] {
  const curve = rec(payload.Curve);
  const data = arr(
    curve.NewValues ??
      curve.Values ??
      payload.NewValues ??
      payload.Values ??
      payload.DataPoints ??
      payload.points ??
      payload.series ??
      payload.values,
  );
  return data
    .map((item) => {
      if (typeof item === "number") return item;
      const row = rec(item);
      return num(row.Value ?? row.value ?? row.Average ?? row.Sum) ?? 0;
    })
    .slice(-24);
}

function formatMetricValue(value: number, metricName: string): string {
  if (metricName === "FunctionError") {
    return `${(value * (value <= 1 ? 100 : 1)).toFixed(1)}%`.replace(/\.0%/, "%");
  }
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`;
  return String(Math.round(value));
}

/**
 * Host COS contract for static hosting file listing.
 * Lists objects in the hosting bucket via COS GET Bucket (List Objects) with a
 * q-sign-algorithm=sha1 signature derived from the session temp credentials.
 */
async function cosListObjects(opts: {
  bucket: string;
  region: string;
  params: Record<string, string>;
  secretId: string;
  secretKey: string;
  token?: string;
}): Promise<string> {
  const host = `${opts.bucket}.cos.${opts.region}.myqcloud.com`;
  const headers: Record<string, string> = { host };
  if (opts.token) headers["x-cos-security-token"] = opts.token;
  const paramKeys = Object.keys(opts.params).sort();
  const query = paramKeys
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(opts.params[key] ?? "")}`)
    .join("&");
  const authorization = cosSignRequest({
    method: "GET",
    host,
    path: "/",
    paramKeys,
    query,
    headerKeys: Object.keys(headers).sort(),
    headers,
    secretId: opts.secretId,
    secretKey: opts.secretKey,
    nowMs: Date.now(),
  });
  const requestHeaders: Record<string, string> = { Authorization: authorization };
  if (opts.token) requestHeaders["x-cos-security-token"] = opts.token;
  const response = await fetch(`https://${host}/?${query}`, { headers: requestHeaders });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`列出托管文件失败 (${response.status})：${text.slice(0, 200)}`);
  }
  return response.text();
}

function cosSignRequest(opts: {
  method: string;
  host: string;
  path: string;
  paramKeys: string[];
  query: string;
  headerKeys: string[];
  headers: Record<string, string>;
  secretId: string;
  secretKey: string;
  nowMs: number;
}): string {
  const start = Math.floor(opts.nowMs / 1000) - 60;
  const end = start + 600;
  const keyTime = `${start};${end}`;
  const signKey = createHmac("sha1", opts.secretKey).update(keyTime).digest("hex");
  const headerList = opts.headerKeys
    .map((key) => `${key.toLowerCase()}=${encodeURIComponent(opts.headers[key] ?? "")}`)
    .join("&");
  const httpString = `${opts.method.toLowerCase()}\n${opts.path}\n${opts.query}\n${headerList}\n`;
  const stringToSign = `sha1\n${keyTime}\n${createHash("sha1").update(httpString).digest("hex")}\n`;
  const signature = createHmac("sha1", signKey).update(stringToSign).digest("hex");
  return [
    "q-sign-algorithm=sha1",
    `q-ak=${encodeURIComponent(opts.secretId)}`,
    `q-sign-time=${keyTime}`,
    `q-key-time=${keyTime}`,
    `q-header-list=${opts.headerKeys.map((key) => key.toLowerCase()).join(";")}`,
    `q-url-param-list=${opts.paramKeys.join(";")}`,
    `q-signature=${signature}`,
  ].join("&");
}

function extractXmlTag(block: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`).exec(block);
  return match ? match[1] : undefined;
}

function parseCosListObjectsXml(xml: string, basePrefix: string): StorageObject[] {
  const objects: StorageObject[] = [];
  const seenDirs = new Set<string>();
  const contentsRe = /<Contents>([\s\S]*?)<\/Contents>/g;
  let match: RegExpExecArray | null;
  while ((match = contentsRe.exec(xml)) !== null) {
    const block = match[1] ?? "";
    const key = decodeURIComponent(extractXmlTag(block, "Key") ?? "");
    if (!key) continue;
    const size = Number(extractXmlTag(block, "Size")) || 0;
    objects.push({
      cloudPath: key,
      name: key.split("/").pop() || key,
      isDirectory: false,
      size,
      sizeLabel: formatBytes(size),
      updatedAt: extractXmlTag(block, "LastModified"),
    });
  }
  const prefixesRe = /<CommonPrefixes>([\s\S]*?)<\/CommonPrefixes>/g;
  while ((match = prefixesRe.exec(xml)) !== null) {
    const block = match[1] ?? "";
    const dirKey = decodeURIComponent(extractXmlTag(block, "Prefix") ?? "");
    if (!dirKey || seenDirs.has(dirKey)) continue;
    seenDirs.add(dirKey);
    const relative = basePrefix ? dirKey.slice(basePrefix.length) : dirKey;
    const dirName = relative.replace(/\/$/, "").split("/").pop() || dirKey;
    objects.push({
      cloudPath: dirKey.endsWith("/") ? dirKey : `${dirKey}/`,
      name: dirName,
      isDirectory: true,
      size: 0,
      sizeLabel: "—",
    });
  }
  return objects;
}

function stringifyUsage(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return scrubInternalCodes(value);
  if (typeof value === "number") return formatBytes(value);
  const row = rec(value);
  const used = str(row.used ?? row.Used);
  const quota = str(row.quota ?? row.Quota);
  if (used && quota) return `${used} / ${quota}`;
  return used;
}

function providerLabel(type: string): string {
  const map: Record<string, string> = {
    EMAIL: "邮箱密码",
    WX_MP: "微信",
    WX_OPEN: "微信开放平台",
    WX_MICRO_APP: "微信",
    ANONYMOUS: "匿名",
    USERNAME: "用户名密码",
  };
  return map[type] ?? type;
}
