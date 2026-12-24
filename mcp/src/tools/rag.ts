import AdmZip from "adm-zip";
import { existsSync } from "node:fs";
import * as fs from "fs/promises";
import lockfile, { Options as LockfileOptions } from "lockfile";
import * as os from "os";
import * as path from "path";
import { z } from "zod";
import { createCloudBaseManagerWithOptions } from "../cloudbase-manager.js";
import type { ExtendedMcpServer } from "../server-contract.js";
import { isCloudMode } from "../utils/cloud-mode.js";
import { jsonContent } from "../utils/json-content.js";
import { debug, warn } from "../utils/logger.js";
import { t, type Lang, type MessageKey } from "../i18n/index.js";

// 1. 枚举定义
const SearchKnowledgeModeEnum = z.enum(["skill", "openapi", "docs"]);
const CloudBaseDocsActionEnum = z.enum([
  "listModules",
  "listModuleDocs",
  "findByName",
  "readDoc",
  "searchDocs",
]);

/**
 * 已下线技能。用户机器上的 web-template 缓存可能仍留着旧目录，索引层直接跳过，
 * 免得旧正文回到可选值列表和查询结果里。下线新技能时同步加到这里。
 */
const RETIRED_SKILL_NAMES = new Set(["cloudbase-agent"]);

// ============ 缓存配置 ============
// Paths are resolved per call so tests (and a changed HOME) do not stick to
// the directory captured at import time.
function cacheBaseDir(): string {
  return path.join(os.homedir(), ".cloudbase-mcp");
}
function cacheMetaFile(): string {
  return path.join(cacheBaseDir(), "cache-meta.json");
}
function lockFile(): string {
  return path.join(cacheBaseDir(), ".download.lock");
}
function webTemplateDir(): string {
  return path.join(cacheBaseDir(), "web-template");
}
function openAPIDir(): string {
  return path.join(cacheBaseDir(), "openapi");
}

const DEFAULT_CACHE_TTL_MS = 60 * 60 * 1000; // default 1 hour (was 24h; templates/docs refresh more often)
/** Abort a hung template/openapi fetch. Failure then backs off for 60s. */
const DEFAULT_RESOURCE_DOWNLOAD_TIMEOUT_MS = 30_000;
export const RESOURCE_DOWNLOAD_FAILURE_BACKOFF_MS = 60_000;

// Promise wrapper for lockfile methods
function acquireLock(
  lockPath: string,
  options?: LockfileOptions,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (options) {
      lockfile.lock(lockPath, options, (err) => {
        if (err) reject(err);
        else resolve();
      });
    } else {
      lockfile.lock(lockPath, (err) => {
        if (err) reject(err);
        else resolve();
      });
    }
  });
}

function releaseLock(lockPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    lockfile.unlock(lockPath, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}
/**
 * Cache TTL in milliseconds. `CLOUDBASE_MCP_CACHE_TTL_MS=0` disables the
 * skill-index memo (every create re-reads) and expires the on-disk meta immediately.
 * Read on each use so a process can change the env without a restart in tests.
 */
export function getCacheTtlMs(
  envValue: string | undefined = process.env.CLOUDBASE_MCP_CACHE_TTL_MS,
): number {
  if (envValue === undefined || envValue === "") {
    return DEFAULT_CACHE_TTL_MS;
  }
  const parsed = parseInt(envValue, 10);
  if (Number.isNaN(parsed) || parsed < 0) {
    return DEFAULT_CACHE_TTL_MS;
  }
  return parsed;
}

// 缓存元数据类型
interface CacheMeta {
  timestamp?: number;
}

// OpenAPI 文档信息类型
type OpenAPIInfo = {
  name: string;
  description: string;
  absolutePath?: string;
  url?: string;
};

// 云端（hosted）模式下 skill 文档的远程基址：返回远程 URL 而不是服务端本地路径。
//
// 该地址指向官方 `npx skills add TencentCloudBase/cloudbase-skills` 分发的聚合 skill 仓
// （all-in-one）。它在 CNB 与 GitHub TencentCloudBase/cloudbase-skills 之间同步，是当前
// 唯一有 references/ 的活仓；旧的 `.../cloudbase/skills` 仓已停止更新（新 skill 与 references 均 404）。
//
// 聚合仓目录结构为：
//   <base>/<skillName>/SKILL.md
//   <base>/<skillName>/references/<file>.md
// 注意 base 里已含聚合前缀 `.../skills/cloudbase/references`，因此再拼 `<skillName>` 才是单个
// skill 的根目录（`<base>/<skillName>/SKILL.md` 已验证返回 200）。
export const SKILL_REMOTE_BASE_URL =
  "https://cnb.cool/tencent/cloud/cloudbase/cloudbase-skills/-/git/raw/main/skills/cloudbase/references";

// 资源下载结果类型
interface DownloadResult {
  webTemplateDir: string;
  openAPIDocs: OpenAPIInfo[];
}

interface ResolveSkillSearchRootsOptions {
  cliEntryPath?: string;
  homeDir?: string;
  fallbackSkillsRoot?: string;
  fallbackSkillsRoots?: string[];
}

// Process-level state on the hosted path (nothing else is added):
// - skillIndexMemo: one index result. Cleared by updateCache(), TTL expiry,
//   or CLOUDBASE_MCP_CACHE_TTL_MS=0 (memo disabled).
// - resourceDownloadPromise: coalesces an in-flight resource download.
// resourceDownloadBackoffUntil is the 60s failure backoff for that download,
// not a content cache. remoteSkillStateCache is unchanged.
let resourceDownloadPromise: Promise<DownloadResult> | null = null;
let resourceDownloadBackoffUntil = 0;
let freshCacheSkipsRemaining = 0;
let resourceDownloadTimeoutMs = DEFAULT_RESOURCE_DOWNLOAD_TIMEOUT_MS;
let beforeDirectorySwap: (() => Promise<void> | void) | null = null;

type SkillIndexEntry = {
  /** 对外名字：frontmatter 的 `name`，搜索根一级子目录才回落到目录名。 */
  name: string;
  description: string;
  absolutePath: string;
};
type SkillIndexMemo = {
  rootsKey: string;
  skills: SkillIndexEntry[];
  readAt: number;
};
let skillIndexMemo: SkillIndexMemo | null = null;

export function __setResourceDownloadTimeoutForTests(ms: number): void {
  resourceDownloadTimeoutMs = ms;
}

export function __setBeforeDirectorySwapForTests(
  hook: (() => Promise<void> | void) | null,
): void {
  beforeDirectorySwap = hook;
}

/** Writes cache-meta and drops the skill-index memo. Tests use this to observe updateCache(). */
export async function __updateResourceCacheForTests(): Promise<void> {
  await updateCache();
}

/** Forces the next N fresh-cache checks to miss so tests can reach the lock recheck. */
export function __skipFreshCacheChecksForTests(count: number): void {
  freshCacheSkipsRemaining = count;
}

export function __resetResourceDownloadStateForTests(): void {
  resourceDownloadPromise = null;
  resourceDownloadBackoffUntil = 0;
  resourceDownloadTimeoutMs = DEFAULT_RESOURCE_DOWNLOAD_TIMEOUT_MS;
  beforeDirectorySwap = null;
  skillIndexMemo = null;
  freshCacheSkipsRemaining = 0;
}

async function filterExistingDirs(pathsToCheck: Array<string | undefined>): Promise<string[]> {
  const resolved: string[] = [];
  for (const candidate of pathsToCheck) {
    if (!candidate || resolved.includes(candidate)) {
      continue;
    }
    try {
      const stat = await fs.stat(candidate);
      if (stat.isDirectory()) {
        resolved.push(candidate);
      }
    } catch {
      // Ignore missing candidates and keep checking fallbacks.
    }
  }
  return resolved;
}

function findRepoRoot(startDir: string): string | undefined {
  let current = path.resolve(startDir);
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(path.join(current, "config", "source", "skills"))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

export async function resolveSkillSearchRoots(
  options: ResolveSkillSearchRootsOptions = {},
): Promise<string[]> {
  const cliEntryPath = options.cliEntryPath ?? process.argv[1];
  const homeDir = options.homeDir ?? os.homedir();
  const repoRoot = cliEntryPath
    ? findRepoRoot(path.dirname(cliEntryPath)) ??
      path.resolve(path.dirname(cliEntryPath), "..", "..")
    : undefined;

  return filterExistingDirs([
    // Prefer the source skills tree in a repository checkout: generated
    // compat-config mirrors only copy per-skill directories and drop the
    // root-level all-in-one SKILL.md, which would make the enumerated skill
    // list depend on whether compat config happened to be built locally.
    repoRoot ? path.join(repoRoot, "config", "source", "skills") : undefined,
    repoRoot
      ? path.join(repoRoot, ".generated", "compat-config", ".agents", "skills")
      : undefined,
    repoRoot
      ? path.join(repoRoot, ".generated", "compat-config", ".claude", "skills")
      : undefined,
    repoRoot
      ? path.join(repoRoot, ".generated", "compat-config", ".codebuddy", "skills")
      : undefined,
    ...(options.fallbackSkillsRoots ?? []),
    options.fallbackSkillsRoot,
    path.join(homeDir, ".cloudbase-mcp", "web-template", ".agents", "skills"),
    path.join(homeDir, ".cloudbase-mcp", "web-template", ".claude", "skills"),
  ]);
}

// 检查缓存是否可用（未过期）
async function canUseCache(): Promise<boolean> {
  const ttlMs = getCacheTtlMs();
  try {
    const content = await fs.readFile(cacheMetaFile(), "utf8");
    const meta: CacheMeta = JSON.parse(content);
    if (!meta.timestamp) {
      debug("[cache] cache-meta missing timestamp, treating as invalid", {
        ttlMs,
      });
      return false;
    }

    const ageMs = Date.now() - meta.timestamp;
    const isValid = ageMs <= ttlMs;

    debug("[cache] evaluated cache meta", {
      timestamp: meta.timestamp,
      ageMs,
      ttlMs,
      valid: isValid,
    });

    return isValid;
  } catch (error) {
    debug("[cache] failed to read cache meta, treating as miss", { error });
    return false;
  }
}

// 更新缓存时间戳，并让 skill 索引 memo 失效（下一次创建重新读 SKILL.md）
async function updateCache(): Promise<void> {
  skillIndexMemo = null;
  await fs.mkdir(cacheBaseDir(), { recursive: true });
  await fs.writeFile(
    cacheMetaFile(),
    JSON.stringify({ timestamp: Date.now() }, null, 2),
    "utf8",
  );
}

type CloudBaseDocsAction = z.infer<typeof CloudBaseDocsActionEnum>;

function buildDocsEnvelope(
  action: CloudBaseDocsAction,
  data: Record<string, unknown>,
  message: string,
) {
  return {
    success: true,
    data: {
      action,
      ...data,
    },
    message,
  };
}

function buildDocsErrorEnvelope(error: unknown) {
  return {
    success: false,
    data: {},
    message: error instanceof Error ? error.message : String(error),
  };
}

function requireStringParam(
  value: string | undefined,
  fieldName: string,
  action: CloudBaseDocsAction,
) {
  if (!value?.trim()) {
    throw new Error(t("rag.paramRequired", { action, param: fieldName }));
  }
  return value.trim();
}

function buildOptionalStringEnum(
  values: string[],
  descriptionKey: MessageKey,
  lang?: Lang,
) {
  const uniqueValues = [...new Set(values.filter((value) => value.trim()))];

  if (uniqueValues.length > 0) {
    return z
      .enum(uniqueValues as [string, ...string[]])
      .optional()
      .describe(descriptionKey);
  }

  return z
    .string()
    .optional()
    .describe(
      t(
        "rag.schema.enumUnavailable",
        { description: t(descriptionKey, undefined, lang) },
        lang,
      ),
    );
}

// OpenAPI 文档 URL 列表
const OPENAPI_SOURCES: Array<{
  name: string;
  description: string;
  url: string;
}> = [
    {
      name: "mysqldb",
      description: "MySQL RESTful API - 云开发 MySQL 数据库 HTTP API",
      url: "https://docs.cloudbase.net/openapi/mysqldb.v1.openapi.yaml",
    },
    {
      name: "pgdb",
      description:
        "PostgreSQL RESTful API (PostgREST) - 云开发 PostgreSQL 数据库 HTTP API，含 exec-pgsql 直连 SQL",
      url: "https://docs.cloudbase.net/openapi/pgdb.v1.openapi.yaml",
    },
    {
      name: "functions",
      description: "Cloud Functions API - 云函数 HTTP API",
      url: "https://docs.cloudbase.net/openapi/functions.v1.openapi.yaml",
    },
    {
      name: "auth",
      description: "Authentication API - 身份认证 HTTP API",
      url: "https://docs.cloudbase.net/openapi/auth.v1.openapi.yaml",
    },
    {
      name: "cloudrun",
      description: "CloudRun API - 云托管服务 HTTP API",
      url: "https://docs.cloudbase.net/openapi/cloudrun.v1.openapi.yaml",
    },
    {
      name: "storage",
      description: "Storage API - 云存储 HTTP API",
      url: "https://docs.cloudbase.net/openapi/storage.v1.openapi.yaml",
    },
    {
      name: "nosql",
      description: "NoSQL RESTful API - 文档型数据库 HTTP API",
      url: "https://docs.cloudbase.net/openapi/nosql.v1.openapi.yaml",
    },
    {
      name: "ai_model",
      description: "AI 大模型接入 API - 统一 AI 模型 HTTP API",
      url: "https://docs.cloudbase.net/openapi/ai_model.v1.openapi.yaml",
    },
  ];

function fetchWithTimeout(url: string, init?: RequestInit): Promise<Response> {
  return fetch(url, {
    ...init,
    signal: AbortSignal.timeout(resourceDownloadTimeoutMs),
  });
}

/** Matches the timestamped swap directories left by older builds. */
const STALE_SWAP_DIR_PATTERN = /^web-template\.(replacing|staging)-/;

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/**
 * A cleanup failure must not decide whether the download succeeded: the new
 * tree is already in place at that point. Windows may hold a handle to a file
 * inside the tree (EPERM / EBUSY / ENOTEMPTY), so retry briefly before giving up.
 */
async function removeBestEffort(dir: string): Promise<void> {
  try {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch (error) {
    warn("[downloadResources] 模板目录清理失败，下次替换前重试", { dir, error });
  }
}

/**
 * Older builds named each backup with a pid/timestamp, so a failed removal left
 * an unbounded number of full template trees behind. Reclaim those while the
 * download lock is held; the fixed-name backup has no trailing dash and is
 * never matched. The whole scan is best-effort, so a failed readdir cannot
 * reach the download's failure branch. No retries here: a large leftover set
 * should fail fast and be revisited on the next download instead of blocking
 * the first tool call.
 */
async function cleanupStaleSwapDirs(): Promise<void> {
  const base = cacheBaseDir();
  try {
    const entries = await fs.readdir(base, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !STALE_SWAP_DIR_PATTERN.test(entry.name)) {
        continue;
      }
      try {
        await fs.rm(path.join(base, entry.name), { recursive: true, force: true });
      } catch (error) {
        warn("[downloadResources] 历史模板目录清理失败", { dir: entry.name, error });
      }
    }
  } catch (error) {
    warn("[downloadResources] 历史模板目录扫描失败", { error });
  }
}

/**
 * Extract landed in `stagingDir`. Swap it into `targetDir` without deleting
 * the live tree first, so a concurrent reader never observes an empty directory.
 * The gap between the two renames is a missing path (ENOENT), not an empty dir.
 */
async function replaceDirectory(targetDir: string, stagingDir: string): Promise<void> {
  // One backup slot: the download lock serializes swaps, so a fixed name keeps
  // the leftover footprint bounded to a single tree even if removal keeps failing.
  const backupDir = `${targetDir}.replacing`;
  let backupOccupied = await pathExists(backupDir);
  if (backupOccupied) {
    await removeBestEffort(backupDir);
    backupOccupied = await pathExists(backupDir);
  }
  let movedExisting = false;

  if (!backupOccupied) {
    try {
      await fs.rename(targetDir, backupDir);
      movedExisting = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        throw error;
      }
    }
  } else {
    // The fixed backup slot is still locked/unremovable from a previous swap.
    // Renaming targetDir onto a non-empty backupDir would fail with ENOTEMPTY/EPERM
    // and re-trigger the 60s retry loop, so remove targetDir directly instead.
    await fs.rm(targetDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }

  if (beforeDirectorySwap) {
    await beforeDirectorySwap();
  }

  try {
    await fs.rename(stagingDir, targetDir);
  } catch (error) {
    if (movedExisting) {
      try {
        await fs.rename(backupDir, targetDir);
      } catch {
        // The original tree is still at backupDir if restore fails.
      }
    }
    throw error;
  }

  if (movedExisting) {
    await removeBestEffort(backupDir);
  }
}

async function downloadWebTemplate() {
  const zipPath = path.join(cacheBaseDir(), "web-cloudbase-project.zip");
  const extractDir = webTemplateDir();
  const stagingDir = `${extractDir}.staging`;
  const url =
    "https://static.cloudbase.net/cloudbase-examples/web-cloudbase-project.zip";

  // Ensure stagingDir is clean BEFORE downloading/extracting so stale files from
  // a previous failed run are never silently mixed into the live template tree.
  if (await pathExists(stagingDir)) {
    await fs.rm(stagingDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }

  const response = await fetchWithTimeout(url);
  if (!response.ok) {
    throw new Error(t("rag.downloadTemplateFailed", { status: response.status }));
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  await fs.mkdir(cacheBaseDir(), { recursive: true });
  await fs.writeFile(zipPath, buffer);

  try {
    await fs.mkdir(stagingDir, { recursive: true });
    const zip = new AdmZip(zipPath);
    zip.extractAllTo(stagingDir, true);
    await replaceDirectory(extractDir, stagingDir);
  } catch (error) {
    await removeBestEffort(stagingDir);
    throw error;
  }

  debug("[downloadResources] webTemplate 下载完成");
  return extractDir;
}

async function downloadOpenAPI() {
  const baseDir = openAPIDir();
  await fs.mkdir(baseDir, { recursive: true });

  const downloaded = await Promise.all(
    OPENAPI_SOURCES.map(async (source): Promise<OpenAPIInfo | undefined> => {
      try {
        const response = await fetchWithTimeout(source.url);
        if (!response.ok) {
          warn(`[downloadOpenAPI] Failed to download ${source.name}`, {
            status: response.status,
          });
          return undefined;
        }
        const content = await response.text();
        const filePath = path.join(baseDir, `${source.name}.openapi.yaml`);
        await fs.writeFile(filePath, content, "utf8");
        return {
          name: source.name,
          description: source.description,
          absolutePath: filePath,
          url: source.url,
        };
      } catch (error) {
        warn(`[downloadOpenAPI] Failed to download ${source.name}`, {
          error,
        });
        return undefined;
      }
    }),
  );

  // 顺序必须跟随 OPENAPI_SOURCES 声明顺序。`Promise.all` 只保证按输入顺序
  // 返回结果，所以这里先收集再过滤；若改成在各并发任务内部 `results.push()`，
  // 数组顺序会变成网络完成顺序，导致 tools.json / mcp-tools.md 里内联的
  // OpenAPI 清单在每次构建之间无意义漂移。
  const results = downloaded.filter(
    (item): item is OpenAPIInfo => item !== undefined,
  );

  debug("[downloadOpenAPI] openAPIDocs 下载完成", {
    successCount: results.length,
    total: OPENAPI_SOURCES.length,
  });
  return results;
}

// 实际执行下载所有资源的函数（webTemplate 和 openAPI 并发下载）
async function _doDownloadResources(skipOpenAPI: boolean): Promise<DownloadResult> {
  // 并发下载 webTemplate 和 openAPIDocs
  const [templateDir, openAPIDocs] = await Promise.all([
    downloadWebTemplate(),
    // 云端模式跳过：openapi 直接返回远程 URL，并且从不创建 openapi 目录
    skipOpenAPI ? Promise.resolve([] as OpenAPIInfo[]) : downloadOpenAPI(),
  ]);

  debug("[downloadResources] 所有资源下载完成");
  return { webTemplateDir: templateDir, openAPIDocs };
}

function cachedOpenAPIDocs(files: string[]): OpenAPIInfo[] {
  const dir = openAPIDir();
  return OPENAPI_SOURCES.map((source) => ({
    name: source.name,
    description: source.description,
    absolutePath: path.join(dir, `${source.name}.openapi.yaml`),
  })).filter((item) => files.includes(`${item.name}.openapi.yaml`));
}

/**
 * Fresh cache hit. Cloud mode does not require the openapi directory: that
 * mode never writes it, so requiring it forced a re-download on every lock recheck.
 */
async function readFreshCache(skipOpenAPI: boolean): Promise<DownloadResult | null> {
  if (freshCacheSkipsRemaining > 0) {
    freshCacheSkipsRemaining -= 1;
    return null;
  }
  if (!(await canUseCache())) {
    return null;
  }
  const templateDir = webTemplateDir();
  try {
    await fs.access(templateDir);
  } catch {
    return null;
  }
  if (skipOpenAPI) {
    debug("[downloadResources] 使用 webTemplate 缓存（跳过 openapi）");
    return { webTemplateDir: templateDir, openAPIDocs: [] };
  }
  try {
    const dir = openAPIDir();
    await fs.access(dir);
    const files = await fs.readdir(dir);
    if (files.length === 0) {
      return null;
    }
    debug("[downloadResources] 使用缓存");
    return { webTemplateDir: templateDir, openAPIDocs: cachedOpenAPIDocs(files) };
  } catch {
    return null;
  }
}

/** Ignore TTL. Used after a failed/timed-out download so an existing tree can still serve. */
async function readExistingTemplate(skipOpenAPI: boolean): Promise<DownloadResult | null> {
  const templateDir = webTemplateDir();
  try {
    await fs.access(templateDir);
  } catch {
    return null;
  }
  if (skipOpenAPI) {
    return { webTemplateDir: templateDir, openAPIDocs: [] };
  }
  try {
    const dir = openAPIDir();
    const files = await fs.readdir(dir);
    if (files.length === 0) {
      return { webTemplateDir: templateDir, openAPIDocs: [] };
    }
    return { webTemplateDir: templateDir, openAPIDocs: cachedOpenAPIDocs(files) };
  } catch {
    return { webTemplateDir: templateDir, openAPIDocs: [] };
  }
}

function withinDownloadBackoff(): boolean {
  return Date.now() < resourceDownloadBackoffUntil;
}

function noteDownloadFailure(): void {
  resourceDownloadBackoffUntil = Date.now() + RESOURCE_DOWNLOAD_FAILURE_BACKOFF_MS;
}

// 下载所有资源（带缓存、失败退避和共享 Promise 机制）
async function downloadResources(
  options: { skipOpenAPI?: boolean } = {},
): Promise<DownloadResult> {
  const skipOpenAPI = options.skipOpenAPI === true;

  // 如果已有下载任务在进行中，共享该 Promise（含云模式持锁重查期间）
  if (resourceDownloadPromise) {
    debug("[downloadResources] 共享已有下载任务");
    return resourceDownloadPromise;
  }

  const fresh = await readFreshCache(skipOpenAPI);
  if (fresh) {
    return fresh;
  }

  if (withinDownloadBackoff()) {
    const existing = await readExistingTemplate(skipOpenAPI);
    if (existing) {
      debug("[downloadResources] 下载退避中，继续使用已有目录");
      return existing;
    }
    throw new Error(t("rag.downloadTemplateFailed", { status: 0 }));
  }

  debug("[downloadResources] 开始新下载任务");
  await fs.mkdir(cacheBaseDir(), { recursive: true });

  resourceDownloadPromise = (async () => {
    let lockAcquired = false;
    try {
      await acquireLock(lockFile(), {
        wait: 30 * 200,
        pollPeriod: 200,
        stale: 5 * 60 * 1000,
      });
      lockAcquired = true;
      debug("[downloadResources] 文件锁已获取");
      await cleanupStaleSwapDirs();

      // 持锁重查：云模式不要求 openapi 目录存在，避免 skipOpenAPI 时必然重下。
      const cached = await readFreshCache(skipOpenAPI);
      if (cached) {
        debug("[downloadResources] 使用缓存（在锁保护下检查）");
        return cached;
      }

      if (withinDownloadBackoff()) {
        const existing = await readExistingTemplate(skipOpenAPI);
        if (existing) {
          return existing;
        }
      }

      try {
        const result = await _doDownloadResources(skipOpenAPI);
        resourceDownloadBackoffUntil = 0;
        await updateCache();
        debug("[downloadResources] 缓存已更新");
        return result;
      } catch (error) {
        noteDownloadFailure();
        const existing = await readExistingTemplate(skipOpenAPI);
        if (existing) {
          warn("[downloadResources] 下载失败，继续使用已有目录", { error });
          return existing;
        }
        throw error;
      }
    } finally {
      if (lockAcquired) {
        try {
          await releaseLock(lockFile());
          debug("[downloadResources] 文件锁已释放");
        } catch (error) {
          warn("[downloadResources] 释放文件锁失败", { error });
        }
      }
    }
  })().finally(() => {
    resourceDownloadPromise = null;
  });

  return resourceDownloadPromise;
}

/**
 * docs.cloudbase.net 的 markdown 地址规则。
 *
 * 站点改为「页面路径 + `.md`」直接给出 Markdown 源文件；而 `@cloudbase/manager-node`
 * 的 `DocsService.readDoc()` 仍按旧规则拼接 `<path>/index.md`。旧地址不会 404 ——
 * 站点对未知路径返回 200 + HTML（SPA 兜底页），因此 SDK 会静默把整页 HTML 当成
 * 文档正文返回，既不报错也无法从状态码察觉。
 *
 * SDK 对已以 `.md` 结尾的路径原样透传，所以在这里先把路径归一化成正确形态即可
 * 绕开拼接逻辑；SDK 日后修好也不会重复加后缀。
 */
export function resolveDocsMarkdownPath(docPath: string): string {
  const raw = docPath.trim();
  const hashAt = raw.indexOf("#");
  const withoutHash = (hashAt >= 0 ? raw.slice(0, hashAt) : raw).replace(/\/+$/, "");
  const hash = hashAt >= 0 ? raw.slice(hashAt) : "";

  // 旧文档里常见的 `<path>/index.md` 写法先还原成页面路径，再按新规则加后缀。
  const base = withoutHash.replace(/\/index\.md$/i, "");
  const normalized = /\.md$/i.test(base)
    ? base
    : `${base.replace(/\/index$/i, "")}.md`;

  return `${normalized}${hash}`;
}

/**
 * 交给 `DocsService.readDoc()` 的地址**永远不含 host**。
 *
 * Manager SDK 的 `DocsService.readDoc()` 见到 `http` 前缀就把入参原样 fetch、并把整段响应体
 * 回显给调用方（`@cloudbase/manager-node/lib/docs/index.js:101`）。等于 docPath 是一条「由服务端
 * 发起任意 HTTP 请求、把响应交给调用方」的通路：只要入参能带主机，`http://127.0.0.1/...`、
 * `http://169.254.169.254/...`（云主机元数据）就能把工具变成 SSRF 原语。
 *
 * 而 docPath 收到完整 URL 是**主线用法**，不能靠「拒绝一切 URL」收口：`findByName` /
 * `listModuleDocs` 的数据源 `category.json` 里 1016 个文档值全部是
 * `https://docs.cloudbase.net/...` 形态，`searchDocs`（Algolia）返回的 `url` 也是完整地址，
 * AI 拿到之后自然是原样喂回 readDoc。
 *
 * 所以这里的做法是**剥掉主机**：官方文档站的地址只取 pathname（+ 锚点），其余主机直接拒绝。
 * 效果比白名单更强 —— 不是「允许的 host 恰好只有一个」，而是**没有任何 host 能走到 fetch**，
 * 请求目标恒为 SDK 里的 `DOCS_BASE_URL`；顺带也让 `resolveDocsMarkdownPath` 的 `.md` 后缀
 * 拼接不再可能作用在主机上（旧实现里裸主机名会被拼成 `docs.cloudbase.net.md`——`.md` 是
 * 可被第三方注册的国家顶级域）。
 */
export const DOCS_BASE_HOST = "docs.cloudbase.net";

/**
 * 判定「入参是否指定了主机」交给 URL 解析器，不再用字符串形态正则。
 *
 * WHATWG URL 对 http/https 允许省略 `//`（`http:host/path` 会解析成 `http://host/path`），
 * 靠 `://` 之类的特征去猜会漏掉这一类。解析成功即说明入参自带 scheme/host，
 * 解析失败才是站内相对路径；`//host/path` 先补一个 scheme 让解析器识别。
 */
function parseAbsoluteDocUrl(value: string): URL | null {
  const candidate = value.startsWith("//") ? `https:${value}` : value;
  try {
    return new URL(candidate);
  } catch {
    return null;
  }
}

/**
 * 把 docPath 折成站内相对路径：官方文档站地址**丢掉 host**只留路径，非首方主机直接拒绝。
 *
 * 查询串一并丢弃：站点用 `<路径>.md` 寻址，query 不属于寻址的一部分，留着只会拼出
 * `.../x.md?foo` 这种畸形地址。锚点保留（`resolveDocsMarkdownPath` 本就支持 `#`）。
 */
export function toSiteRelativeDocPath(docPath: string): string {
  const raw = docPath.trim();
  const parsed = parseAbsoluteDocUrl(raw);
  if (!parsed) {
    return raw;
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  const isAllowedProtocol =
    parsed.protocol === "http:" || parsed.protocol === "https:";
  if (!isAllowedProtocol || host !== DOCS_BASE_HOST) {
    throw new Error(
      t("rag.readDocUrlNotAllowed", { docPath: raw, host: DOCS_BASE_HOST }),
    );
  }

  const sitePath = `${parsed.pathname}${parsed.hash}`;
  if (!sitePath.replace(/^\/+|\/+$/g, "")) {
    throw new Error(t("rag.readDocPathEmpty", { docPath: raw }));
  }
  return sitePath;
}

/**
 * invariant：走到 SDK 的地址不能含 host。
 *
 * 归一化之后再过一次，保证「fetch 目标恒为首方基址」这条性质不依赖
 * `resolveDocsMarkdownPath` 的实现细节 —— 它以后改动了也漏不掉。
 */
export function assertNoHostInDocPath(sitePath: string): void {
  if (parseAbsoluteDocUrl(sitePath.trim())) {
    throw new Error(
      t("rag.readDocUrlNotAllowed", { docPath: sitePath, host: DOCS_BASE_HOST }),
    );
  }
}

/**
 * 识别 SPA 兜底页：站点对不存在的 markdown 路径同样返回 200，正文是站点 HTML 外壳。
 * 用于把「静默返回一坨 HTML」换成明确的失败信息。
 */
export function isDocsHtmlFallback(content: string): boolean {
  return /^<!doctype html|^<html[\s>]/i.test(content.replace(/^\uFEFF/, "").trimStart());
}

export async function registerRagTools(server: ExtendedMcpServer) {
  let openapis: OpenAPIInfo[] = [];
  let skills: SkillInfo[] = [];
  let fallbackSkillsRoots: string[] | undefined;

  // 云端（hosted）模式：openapi 不下载 yaml 文件，直接返回远程 URL
  const cloudMode = isCloudMode();

  try {
    const { webTemplateDir, openAPIDocs } = await downloadResources({
      skipOpenAPI: cloudMode,
    });
    if (cloudMode) {
      openapis = OPENAPI_SOURCES.map((source) => ({
        name: source.name,
        description: source.description,
        url: source.url,
      }));
    } else {
      openapis = openAPIDocs;
    }
    fallbackSkillsRoots = [
      path.join(webTemplateDir, ".agents", "skills"),
      path.join(webTemplateDir, ".claude", "skills"),
    ];
  } catch (error) {
    warn("[downloadResources] Failed to download resources", {
      error,
    });
    if (cloudMode) {
      openapis = OPENAPI_SOURCES.map((source) => ({
        name: source.name,
        description: source.description,
        url: source.url,
      }));
    }
  }

  try {
    const skillRoots = await resolveSkillSearchRoots({
      fallbackSkillsRoots,
    });
    skills = await loadSkillIndex(skillRoots);
  } catch (error) {
    warn("[registerRagTools] Failed to resolve local skill roots", {
      error,
    });
  }

  const skillNames = skills.map((skill) => skill.name);
  const openapiNames = openapis.map((api) => api.name);

  const getDocsManager = () =>
    (createCloudBaseManagerWithOptions(server.cloudBaseOptions ?? {}) as any)
      ?.docs;

  server.registerTool?.(
    "searchKnowledgeBase",
    {
      title: "rag.title",
      description: t("rag.description", {
        skillCount: skills.length,
        openapiCount: openapis.length,
      }),
      inputSchema: {
        mode: SearchKnowledgeModeEnum,
        skillName: buildOptionalStringEnum(
          skillNames,
          "rag.schema.skillName",
          server.lang,
        ),
        apiName: buildOptionalStringEnum(
          openapiNames,
          "rag.schema.apiName",
          server.lang,
        ),
        action: CloudBaseDocsActionEnum.optional().describe(
          "rag.schema.action",
        ),
        moduleName: z
          .string()
          .optional()
          .describe("rag.schema.moduleName"),
        input: z
          .string()
          .optional()
          .describe("rag.schema.input"),
        docPath: z
          .string()
          .optional()
          .describe("rag.schema.docPath"),
        query: z
          .string()
          .optional()
          .describe("rag.schema.query"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
        category: "rag",
      },
    },
    async ({
      mode,
      skillName,
      apiName,
      action,
      moduleName,
      input,
      docPath,
      query,
    }) => {
      if (mode === "docs") {
        try {
          const resolvedAction = action;
          if (!resolvedAction) {
            throw new Error(t("rag.actionRequired"));
          }

          const docsManager = getDocsManager();

          if (!docsManager) {
            throw new Error(t("rag.docsUnsupported"));
          }

          if (resolvedAction === "listModules") {
            const modules = await docsManager.listModules();
            return jsonContent(
              buildDocsEnvelope(
                resolvedAction,
                { modules },
                t("rag.listModulesSuccess"),
              ),
            );
          }

          if (resolvedAction === "listModuleDocs") {
            const resolvedModuleName = requireStringParam(
              moduleName,
              "moduleName",
              resolvedAction,
            );
            const docs = await docsManager.listModuleDocs(resolvedModuleName);
            return jsonContent(
              buildDocsEnvelope(
                resolvedAction,
                { moduleName: resolvedModuleName, docs },
                t("rag.listModuleDocsSuccess"),
              ),
            );
          }

          if (resolvedAction === "findByName") {
            const resolvedInput = requireStringParam(
              input,
              "input",
              resolvedAction,
            );
            const result = await docsManager.findByName(resolvedInput);
            return jsonContent(
              buildDocsEnvelope(
                resolvedAction,
                { input: resolvedInput, result },
                t("rag.findByNameSuccess"),
              ),
            );
          }

          if (resolvedAction === "readDoc") {
            const resolvedDocPath = requireStringParam(
              docPath,
              "docPath",
              resolvedAction,
            );
            // 先剥掉 host（非首方主机直接拒绝），再做 `.md` 归一化，最后复核一遍不含 host。
            // 三者顺序不能换：归一化会给路径补后缀，若让它作用在主机上就会把
            // `docs.cloudbase.net` 拼成 `docs.cloudbase.net.md`（`.md` 是第三方可注册的 TLD）。
            const siteDocPath = toSiteRelativeDocPath(resolvedDocPath);
            const markdownPath = resolveDocsMarkdownPath(siteDocPath);
            assertNoHostInDocPath(markdownPath);
            const markdown = await docsManager.readDoc(markdownPath);
            // 站点对没有 markdown 的路径也返回 200 + HTML 外壳，必须显式判失败，
            // 否则会把整页 HTML 当成文档正文交给模型（旧行为就是这样静默出错的）。
            if (isDocsHtmlFallback(markdown)) {
              // 「网页版」退路必须是绝对地址：走到这里 markdownPath 已不含 host，只给路径
              // 调用方没法直接抓。
              const pageUrl = `https://${DOCS_BASE_HOST}${markdownPath.replace(/\.md(?=#|$)/i, "")}`;
              throw new Error(
                t("rag.readDocNotMarkdown", {
                  docPath: markdownPath,
                  pageUrl,
                }),
              );
            }
            return jsonContent(
              buildDocsEnvelope(
                resolvedAction,
                { docPath: resolvedDocPath, markdownPath, content: markdown },
                t("rag.readDocSuccess"),
              ),
            );
          }

          const resolvedQuery = requireStringParam(
            query,
            "query",
            resolvedAction,
          );
          const results = await docsManager.searchDocs(resolvedQuery);
          return jsonContent(
            buildDocsEnvelope(
              resolvedAction,
              { query: resolvedQuery, results },
              t("rag.searchDocsSuccess"),
            ),
          );
        } catch (error) {
          return jsonContent(buildDocsErrorEnvelope(error));
        }
      }

      if (mode === "skill") {
        // 不传 skillName：返回带适用场景的完整目录，让调用方按需发现后再取正文
        if (!skillName?.trim()) {
          return jsonContent(
            [
              t("rag.skillCatalogHeader", { count: skillNames.length }),
              ...skills.map((item) =>
                t("rag.skillListItem", {
                  name: item.name,
                  description: item.description,
                }),
              ),
            ].join("\n"),
          );
        }

        const requestedSkillName = skillName!.trim();
        // 有些客户端不按枚举过滤入参，这里再挡一次：已下线技能不能落到本地缓存正文。
        if (RETIRED_SKILL_NAMES.has(requestedSkillName)) {
          return {
            content: [
              {
                type: "text",
                text: t("rag.skillRetired", { skillName: requestedSkillName }),
              },
            ],
          };
        }

        const skill = skills.find((item) => item.name === requestedSkillName);

        if (!skill) {
          const remoteHint =
            skillName?.trim()
              ? t("rag.skillRemoteHint", {
                  url: buildSkillRawUrl(skillName.trim(), "SKILL.md"),
                })
              : "";
          return {
            content: [
              {
                type: "text",
                text: t("rag.skillNotFound", {
                  skillName,
                  available: skillNames.join(", ") || "none",
                  remoteHint,
                }),
              },
            ],
          };
        }

        const skillDir = path.dirname(skill.absolutePath);
        const remoteSkillName = skill.name;
        const markdownFiles = await collectSkillMarkdownFiles(skillDir);
        const remoteState = await getRemoteSkillState(remoteSkillName);
        const localContent = (await fs.readFile(skill.absolutePath)).toString();
        const sections: string[] = [];

        if (remoteState === "available") {
          sections.push(
            buildSkillRemoteFileList(remoteSkillName, markdownFiles),
          );
        } else if (remoteState === "missing") {
          sections.push(
            t("rag.skillRemoteMissing", { skillName: remoteSkillName }),
          );
        } else {
          sections.push(
            t("rag.skillRemoteProbeFailed", { skillName: remoteSkillName }),
          );
        }

        // 云端（hosted）模式：客户端读不到服务端本地路径，改返回正文（相对链接改写为绝对地址）
        if (isCloudMode()) {
          const body =
            remoteState === "available"
              ? rewriteRelativeLinks(localContent, remoteSkillName)
              : localContent;
          sections.push(t("rag.skillContentHeading", { body }));
          return { content: [{ type: "text", text: sections.join("\n\n") }] };
        }

        sections.push(
          t("rag.skillLocal", {
            path: skill.absolutePath,
            content: t("rag.skillContentHeading", { body: localContent }),
          }),
        );
        return { content: [{ type: "text", text: sections.join("\n\n") }] };
      }

      if (mode === "openapi") {
        if (!apiName?.trim()) {
          return jsonContent(
            [
              t("rag.openapiCatalogHeader", { count: openapiNames.length }),
              ...openapis.map((api) =>
                t("rag.openapiListItem", {
                  name: api.name,
                  description: api.description,
                }),
              ),
            ].join("\n"),
          );
        }

        const api = openapis.find((api) => api.name === apiName);
        if (!api) {
          return {
            content: [
              {
                type: "text",
                text: t("rag.openapiNotFound", {
                  apiName,
                  available: openapiNames.join(", ") || "none",
                }),
              },
            ],
          };
        }

        // 云端（hosted）模式：返回远程 URL，不下载/不返回服务端本地文件
        if (isCloudMode() && api.url) {
          return {
            content: [
              {
                type: "text",
                text: t("rag.openapiRemote", {
                  name: api.name,
                  description: api.description,
                  url: api.url,
                }),
              },
            ],
          };
        }

        return {
          content: [
            {
              type: "text",
              text: t("rag.openapiLocal", {
                name: api.name,
                description: api.description,
                path: api.absolutePath ?? "-",
                content: (await fs.readFile(api.absolutePath!)).toString(),
              }),
            },
          ],
        };
      }

      // mode 是枚举，docs / skill / openapi 三个分支已在上面全部返回，这里不可达
      throw new Error(t("rag.unsupportedMode", { mode: String(mode) }));
    },
  );
}

/** front matter 区块正文（不含首尾 `---` 行）；没有 front matter 时返回 null。 */
function frontMatterBody(content: string): string | null {
  const lines = content.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return null;
  const fm: string[] = [];
  for (let i = 1; i < lines.length && lines[i].trim() !== "---"; i++)
    fm.push(lines[i]);
  return fm.join("\n");
}

function extractDescriptionFromFrontMatter(content: string): string | null {
  const body = frontMatterBody(content);
  if (body === null) return null;
  const match = body.match(/^description\s*:\s*(.*)$/m);
  return match ? match[1].trim() : null;
}

/**
 * skill 的对外名字。优先 frontmatter 的 `name`——搜索根自己也可以放一份 SKILL.md
 * （`config/source/skills/SKILL.md` 是 all-in-one 索引），那份没有可用的目录名。
 */
function extractNameFromFrontMatter(content: string): string | null {
  const body = frontMatterBody(content);
  if (body === null) return null;
  const match = body.match(/^name\s*:\s*(.*)$/m);
  return match && match[1].trim() ? match[1].trim() : null;
}

type SkillInfo = SkillIndexEntry;

async function collectSkillDescriptions(rootDir: string): Promise<SkillInfo[]> {
  const result: SkillInfo[] = [];
  const subDirs = (await fs.readdir(rootDir, { withFileTypes: true })).filter(
    (entry) => entry.isDirectory(),
  );
  // 常规形态是搜索根的一级子目录；搜索根自己也可以放一份 SKILL.md
  // （config/source/skills/SKILL.md 是 all-in-one 索引），它没有可用的目录名，
  // 因此只认 frontmatter 的 `name`，认不出来就不收——否则会按目录名冒出 "skills"。
  const candidates: Array<{ skillFile: string; fallbackName: string | null }> = [
    { skillFile: path.join(rootDir, "SKILL.md"), fallbackName: null },
    ...subDirs.map((entry) => ({
      skillFile: path.join(rootDir, entry.name, "SKILL.md"),
      fallbackName: entry.name,
    })),
  ];

  for (const { skillFile, fallbackName } of candidates) {
    let content: string;
    try {
      content = await fs.readFile(skillFile, "utf8");
    } catch {
      continue; // 没有 SKILL.md（或读不到）就不是 skill
    }
    const name = extractNameFromFrontMatter(content) ?? fallbackName;
    if (!name) continue;
    // 目录名也要查：缓存里的旧 SKILL.md 可能改过 frontmatter 的 name。
    if (
      RETIRED_SKILL_NAMES.has(name) ||
      (fallbackName !== null && RETIRED_SKILL_NAMES.has(fallbackName))
    ) {
      continue;
    }
    const description = extractDescriptionFromFrontMatter(content);
    if (description)
      result.push({ name, description, absolutePath: skillFile });
  }
  return result;
}

/**
 * One process-wide skill index. A hit does not re-read SKILL.md.
 * `CLOUDBASE_MCP_CACHE_TTL_MS=0` disables the memo. A walk that fails or
 * comes back empty while a previous index exists keeps that index, so a
 * directory swap in progress does not surface an empty skill list.
 */
export async function loadSkillIndex(roots: string[]): Promise<SkillInfo[]> {
  const rootsKey = roots.join("\0");
  const ttl = getCacheTtlMs();
  if (
    ttl !== 0 &&
    skillIndexMemo &&
    skillIndexMemo.rootsKey === rootsKey &&
    Date.now() - skillIndexMemo.readAt <= ttl
  ) {
    return skillIndexMemo.skills;
  }

  const preferred = roots[0];
  let skills: SkillInfo[] = [];
  if (preferred) {
    try {
      skills = await collectSkillDescriptions(preferred);
    } catch (error) {
      if (skillIndexMemo && skillIndexMemo.rootsKey === rootsKey && skillIndexMemo.skills.length > 0) {
        return skillIndexMemo.skills;
      }
      throw error;
    }
  }

  if (
    skills.length === 0 &&
    ttl !== 0 &&
    skillIndexMemo &&
    skillIndexMemo.rootsKey === rootsKey &&
    skillIndexMemo.skills.length > 0
  ) {
    return skillIndexMemo.skills;
  }

  if (ttl !== 0) {
    skillIndexMemo = { rootsKey, skills, readAt: Date.now() };
  } else {
    skillIndexMemo = null;
  }
  return skills;
}

/**
 * Startup warmup for a hosted process: finish the resource download and build
 * the skill index before the first request pays for it.
 */
export async function warmupHostedResources(): Promise<void> {
  const { webTemplateDir: templateDir } = await downloadResources({ skipOpenAPI: true });
  const roots = await resolveSkillSearchRoots({
    fallbackSkillsRoot: path.join(templateDir, ".claude", "skills"),
  });
  await loadSkillIndex(roots);
}

// ============ 远端 skill 地址 ============

/** 逐段编码路径（保留 `/` 分隔符），避免 skill 名/文件名中的特殊字符破坏 URL。 */
function encodeRawPath(relativePath: string): string {
  return relativePath
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/** 拼接聚合仓中某个 skill 文件的可直接抓取的 raw 地址。 */
export function buildSkillRawUrl(skillName: string, relativePath: string): string {
  return `${SKILL_REMOTE_BASE_URL}/${encodeURIComponent(skillName)}/${encodeRawPath(relativePath)}`;
}

/**
 * 收集 skill 目录下所有 `.md`（递归，含 `references/` 及更深层），返回相对 skill 根目录的
 * posix 路径，`SKILL.md` 排在最前，其余按字典序。非 `.md` 文件不纳入清单：它们不是可读文档
 * （如远端聚合仓根部的 `activation-map.yaml` 也不在任何单个 skill 目录内），列出反而会诱导 AI
 * 去抓取无法解析的资产。
 */
export async function collectSkillMarkdownFiles(skillDir: string): Promise<string[]> {
  const files: string[] = [];
  async function walk(dir: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        files.push(path.relative(skillDir, fullPath).split(path.sep).join("/"));
      }
    }
  }
  await walk(skillDir);
  return files.sort((a, b) => {
    if (a === "SKILL.md") return -1;
    if (b === "SKILL.md") return 1;
    return a.localeCompare(b);
  });
}

/**
 * 把 SKILL.md 正文里「代码栅栏之外」的相对链接改写为聚合仓 raw 绝对地址。
 *
 * 实现思路来自 `scripts/generate-prompts.mjs` 的 rewriteRelativeLinks（栅栏感知、只改写栅栏外
 * 链接、保留锚点、跳过绝对地址/站内绝对路径/纯锚点）。考虑到 `scripts/` 是 .mjs、`mcp/src/`
 * 会编译到 `mcp/dist`，跨目录 import 会破坏构建，这里按本文件的远端基址重写一份，不共享实现。
 *
 * 栅栏判定：按行扫描，某行 trim 后以 ``` 开头就翻转栅栏状态；栅栏内的内容原样保留（其中可能是
 * 示例代码，改写会改变语义）。相对链接以 skill 目录为基准解析 —— `../sibling/SKILL.md` 在聚合仓
 * 中同样成立；一旦解析结果越出聚合 references 根（以 `..` 开头）就保持原样。
 */
export function rewriteRelativeLinks(content: string, skillName: string): string {
  let fencing = false;

  return content
    .split("\n")
    .map((line) => {
      if (line.trim().startsWith("```")) {
        fencing = !fencing;
        return line;
      }
      if (fencing) return line;

      return line.replace(/\]\(([^)\s]+)\)/g, (whole, target: string) => {
        // 带协议（http:、https:、mailto: 等）、站内绝对路径、纯锚点一律不改写
        if (
          /^[a-z][a-z0-9+.-]*:/i.test(target) ||
          target.startsWith("/") ||
          target.startsWith("#")
        ) {
          return whole;
        }

        const hashIndex = target.indexOf("#");
        const pathPart = hashIndex === -1 ? target : target.slice(0, hashIndex);
        const anchor = hashIndex === -1 ? "" : target.slice(hashIndex);
        if (!pathPart) return whole;

        const resolved = path.posix.normalize(
          path.posix.join(skillName, pathPart),
        );
        // 越出聚合 references 根说明目标不在本仓，保持原样
        if (resolved.startsWith("..")) return whole;

        return `](${SKILL_REMOTE_BASE_URL}/${encodeRawPath(resolved)}${anchor})`;
      });
    })
    .join("\n");
}

type RemoteSkillState = "available" | "missing" | "unknown";

// 每个 skill 名只探测一次；聚合仓是 skill 的权威远端镜像，本地/缓存可能领先或落后于它。
const remoteSkillStateCache = new Map<string, Promise<RemoteSkillState>>();

/**
 * 探测 skill 在聚合仓中是否存在（HEAD `<base>/<skillName>/SKILL.md`）。
 * 404 => 明确不存在（用于避免返回死链）；其余状态或网络异常 => 无法确认。
 */
function getRemoteSkillState(skillName: string): Promise<RemoteSkillState> {
  const cached = remoteSkillStateCache.get(skillName);
  if (cached) return cached;

  const probe = (async (): Promise<RemoteSkillState> => {
    try {
      const response = await fetch(buildSkillRawUrl(skillName, "SKILL.md"), {
        method: "HEAD",
      });
      return response.status === 404 ? "missing" : "available";
    } catch {
      return "unknown";
    }
  })();

  remoteSkillStateCache.set(skillName, probe);
  return probe;
}

/** 生成「该 skill 的所有 md 文件 raw 地址」清单，供 AI 按需抓取。 */
function buildSkillRemoteFileList(
  skillName: string,
  markdownFiles: string[],
): string {
  const lines = markdownFiles.map(
    (file) => `- ${file}: ${buildSkillRawUrl(skillName, file)}`,
  );
  return [
    t("rag.skillRemoteFileListHeader", { skillName }),
    ...lines,
  ].join("\n");
}
