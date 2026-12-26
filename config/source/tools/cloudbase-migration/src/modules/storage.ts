import type {
  GapReportItem,
  ResolvedConfig,
  StorageBucketInfo,
  StorageInventorySummary,
  StorageObjectInfo,
  VerificationItem,
} from '../types.ts';
import type { StateStore } from '../state.ts';
import { withRetry } from '../retry.ts';

export const DEFAULT_TUS_THRESHOLD_BYTES = 200 * 1000 * 1000;
export const DEFAULT_TUS_CHUNK_BYTES = 6 * 1024 * 1024;
export const MAX_TUS_PARTS = 10_000;
export const MAX_TUS_OBJECT_BYTES = 100 * 1024 * 1024 * 1024;
export const MAX_FOLDER_DEPTH = 128;
export const MAX_PENDING_FOLDERS = 100_000;
const ONE_MIB = 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 4096;
const MAX_ERROR_BODY_DEADLINE_MS = 10_000;
const LIST_PAGE_LIMIT = 1000;
const TUS_VERSION = '1.0.0';

/**
 * Scale effective TUS chunk size so known-length, deferred-length (up to 100 GiB),
 * and resumed uploads stay within the 10,000-part COS/TUS limit.
 */
export function computeEffectiveTusChunkBytes(
  configuredChunkBytes: number,
  totalLength: number | null,
  options: { offset?: number; partsSent?: number; deferredLength?: boolean } = {},
): number {
  const base = Math.max(1, configuredChunkBytes);
  const currentOffset = Math.max(0, options.offset ?? 0);
  const partsSent = Math.max(0, options.partsSent ?? 0);
  const remainingParts = MAX_TUS_PARTS - partsSent;

  if (totalLength === null) {
    if (remainingParts <= 0) {
      throw new Error(`TUS 已发送分片数达到 ${MAX_TUS_PARTS} 上限，无法继续未知长度上传`);
    }
    const maxRemainingBytes = Math.max(1, MAX_TUS_OBJECT_BYTES - currentOffset);
    const minForDeferred = Math.ceil(maxRemainingBytes / remainingParts);
    const aligned = Math.ceil(minForDeferred / ONE_MIB) * ONE_MIB;
    return Math.max(base, aligned);
  }

  const remainingBytes = Math.max(0, totalLength - currentOffset);
  if (remainingBytes === 0) return base;
  if (remainingParts <= 0) {
    throw new Error(
      `TUS 已发送分片数达到 ${MAX_TUS_PARTS} 上限，仍有 ${remainingBytes} 字节未上传，请重置会话或调大 tusChunkBytes`,
    );
  }
  const minForPartLimit = Math.ceil(remainingBytes / remainingParts);
  if (minForPartLimit <= base) return base;
  return minForPartLimit >= ONE_MIB ? Math.ceil(minForPartLimit / ONE_MIB) * ONE_MIB : minForPartLimit;
}

function assertFolderDepth(bucketId: string, folderPrefix: string): void {
  const depth = folderPrefix ? folderPrefix.split('/').filter(Boolean).length : 0;
  if (depth > MAX_FOLDER_DEPTH) {
    throw new Error(
      `列出 Bucket ${bucketId} 目录深度超过上限 ${MAX_FOLDER_DEPTH}（${folderPrefix.slice(0, 120)}），疑似服务端忽略 prefix 导致无限递归`,
    );
  }
}

/** Configurable timeouts (ms) for storage HTTP calls; overridable in tests. */
export const storageTimeouts = {
  metadataMs: 30_000,
  transferMs: 120_000,
  streamIdleMs: 120_000,
};

export interface StorageRunOptions {
  failFast?: boolean;
  force?: boolean;
  concurrency?: number;
}

export interface StorageRunResult {
  status: 'success' | 'failed' | 'skipped';
  detail: string;
  bucketsChecked: number;
  bucketsCreated: number;
  objectsCopied: number;
  objectsSkipped: number;
  bytesCopied: number;
  tusUploads: number;
  failures: Array<{ key: string; error: string }>;
  gaps: GapReportItem[];
}

interface TusSessionState {
  uploadUrl: string;
  offset: number;
  size: number | null;
  deferredLength: boolean;
  partsSent?: number;
  contentType: string;
  preExisting?: boolean;
  preExistingEtag?: string;
  updatedAt: string;
}

class TusSessionExpiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TusSessionExpiredError';
  }
}

class HttpStatusError extends Error {
  readonly status: number;
  readonly retryable: boolean;

  constructor(status: number, message: string, retryable = false) {
    super(message);
    this.name = 'HttpStatusError';
    this.status = status;
    this.retryable = retryable;
  }
}

class RequestTimeoutError extends Error {
  readonly code = 'ETIMEDOUT';

  constructor(message: string) {
    super(message);
    this.name = 'RequestTimeoutError';
  }
}

function collectSecrets(cfg: ResolvedConfig): string[] {
  return [
    cfg.source.serviceRoleKey,
    cfg.target.apiKey,
    cfg.target.secretId,
    cfg.target.secretKey,
  ].filter((v): v is string => typeof v === 'string' && v.length > 0);
}

/** Redact credential tokens from error strings before logging or persisting state. */
export function redactSecrets(text: string, secrets: Array<string | undefined>): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret) continue;
    out = out.split(secret).join('[REDACTED]');
  }
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]');
  out = out.replace(/((?:apikey|api_key|service_role_key|token|secret)\s*[=:]\s*)[^\s,;'"&]+/gi, '$1[REDACTED]');
  return out;
}

/** Strip credentials or sensitive query params before persisting a TUS upload URL in state. */
function sanitizeSessionUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.username = '';
    parsed.password = '';
    for (const key of [...parsed.searchParams.keys()]) {
      if (/^(token|apikey|api_key|secret|auth|authorization|access_token)$/i.test(key)) {
        parsed.searchParams.delete(key);
      }
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

export function encodeObjectPath(objectName: string): string {
  return objectName
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

export function encodeTusMetadata(entries: Record<string, string | undefined>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(entries)) {
    if (value === undefined || value === '') continue;
    parts.push(`${key} ${Buffer.from(value, 'utf8').toString('base64')}`);
  }
  return parts.join(',');
}

export function resolveStorageGatewayBase(cfg: ResolvedConfig): string {
  const configured =
    cfg.modules.storage.gatewayUrl?.trim() ||
    cfg.target.gatewayUrl?.trim() ||
    cfg.modules.functions.gatewayUrl?.trim();
  if (configured) {
    const url = new URL(/^https?:\/\//.test(configured) ? configured : `https://${configured}`);
    return url.origin;
  }
  return `https://${cfg.target.envId}.api.tcloudbasegateway.com`;
}

export function isBucketSelected(
  bucket: { id: string; name: string },
  include?: string[],
  exclude?: string[],
): boolean {
  if (include !== undefined) {
    if (!Array.isArray(include)) {
      throw new Error(`modules.storage.includeBuckets 必须是字符串数组，收到 ${JSON.stringify(include)}`);
    }
    if (include.length > 0) {
      const allowed = new Set(include);
      if (!allowed.has(bucket.id) && !allowed.has(bucket.name)) return false;
    }
  }
  if (exclude !== undefined) {
    if (!Array.isArray(exclude)) {
      throw new Error(`modules.storage.excludeBuckets 必须是字符串数组，收到 ${JSON.stringify(exclude)}`);
    }
    if (exclude.length > 0) {
      const blocked = new Set(exclude);
      if (blocked.has(bucket.id) || blocked.has(bucket.name)) return false;
    }
  }
  return true;
}

function sourceHeaders(cfg: ResolvedConfig, extra: Record<string, string> = {}): Record<string, string> {
  const key = cfg.source.serviceRoleKey ?? '';
  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
    ...extra,
  };
}

function targetHeaders(cfg: ResolvedConfig, extra: Record<string, string> = {}): Record<string, string> {
  const key = cfg.target.apiKey ?? '';
  return {
    Authorization: `Bearer ${key}`,
    ...extra,
  };
}

export function parseByteSize(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function responseUncompressedLength(res: Response): number | null {
  const encoding = res.headers.get('content-encoding')?.trim().toLowerCase();
  if (encoding && encoding !== 'identity') return null;
  return parseByteSize(res.headers.get('content-length'));
}

export function joinObjectPath(prefix: string, name: string): string {
  const cleanPrefix = prefix.replace(/^\/+|\/+$/g, '');
  const cleanName = name.replace(/^\/+/, '');
  if (!cleanPrefix) return cleanName;
  if (cleanName.startsWith(`${cleanPrefix}/`)) return cleanName;
  return `${cleanPrefix}/${cleanName}`;
}

export function formatCacheControlHeader(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) return `max-age=${trimmed}`;
  return trimmed;
}

/**
 * CloudBase TUS Upload-Metadata expects `cacheControl` as pure numeric seconds.
 * Extract numeric seconds when representable and flag non-numeric directives.
 */
export function formatTusCacheControlSeconds(raw?: string): { seconds?: string; unsupported?: string } {
  if (!raw) return {};
  const trimmed = raw.trim();
  if (!trimmed) return {};
  if (/^\d+$/.test(trimmed)) return { seconds: trimmed };
  const exactMaxAge = /^max-age\s*=\s*(\d+)$/i.exec(trimmed);
  if (exactMaxAge) return { seconds: exactMaxAge[1] };
  const embeddedMaxAge = /(?:^|,\s*)max-age\s*=\s*(\d+)(?:\s*,|$)/i.exec(trimmed);
  if (embeddedMaxAge) {
    return { seconds: embeddedMaxAge[1], unsupported: trimmed };
  }
  return { unsupported: trimmed };
}

function resolveRawCacheControl(metadataValue?: string, headerValue?: string | null): string | undefined {
  const meta = metadataValue?.trim();
  if (meta) return meta;
  const header = headerValue?.trim();
  return header || undefined;
}

function resolveContentType(headerType: string | null, metadataType?: string): string {
  const header = headerType?.trim();
  const meta = metadataType?.trim();
  if (header && header.toLowerCase() !== 'application/octet-stream') return header;
  if (meta) return meta;
  return header || 'application/octet-stream';
}

class TusOriginError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TusOriginError';
  }
}

function parseContentRange(
  header: string | null,
): { start: number; end: number | null; total: number | null } | null {
  if (!header) return null;
  const match = /^bytes\s+(\d+)-(\d+|\*)\/(\d+|\*)$/i.exec(header.trim());
  if (!match) return null;
  const start = parseByteSize(match[1]);
  if (start === null) return null;
  const end = match[2] === '*' ? null : parseByteSize(match[2]);
  if (match[2] !== '*' && end === null) return null;
  const total = match[3] === '*' ? null : parseByteSize(match[3]);
  if (match[3] !== '*' && total === null) return null;
  if (end !== null && end < start) return null;
  return { start, end, total };
}

function isDuplicateResponse(status: number, snippet: string): boolean {
  if (status === 409) return true;
  if (status === 400 && /already\s+exists|duplicate|"statusCode"\s*:\s*"?409\b/i.test(snippet)) {
    return true;
  }
  return false;
}

function assertStorageGatewayOrigin(cfg: ResolvedConfig, rawUrl: string): string {
  const expectedOrigin = resolveStorageGatewayBase(cfg);
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new TusOriginError(`TUS 上传地址无效：${sanitizeSessionUrl(rawUrl)}`);
  }
  if (parsed.origin !== expectedOrigin) {
    throw new TusOriginError(
      `TUS 上传地址域名与目标网关不一致（预期 ${expectedOrigin}，收到 ${parsed.origin}），拒绝发送 API Key`,
    );
  }
  return parsed.toString();
}

/** Include 423 (TUS upload lock per CloudBase OpenAPI) alongside standard transient HTTP statuses. */
function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 423 || status === 429 || (status >= 500 && status <= 599);
}

function isRetryableError(err: unknown): boolean {
  if (err instanceof HttpStatusError) return err.retryable;
  if (err instanceof RequestTimeoutError) return true;
  const e = err as { code?: string; name?: string; message?: string; cause?: { code?: string } } | undefined;
  if (!e) return false;
  if (e.name === 'AbortError' || e.name === 'TimeoutError') return true;
  const code = e.code ?? e.cause?.code;
  if (
    code &&
    ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)
  ) {
    return true;
  }
  return Boolean(e.message && /fetch failed|network|timeout|ECONNRESET|socket/i.test(e.message));
}

function sourceObjectUrl(cfg: ResolvedConfig, bucketId: string, objectName: string): string {
  // Always use Supabase's authenticated object route so buckets named "public", "sign", etc. never collide.
  return `${cfg.source.apiUrl}/storage/v1/object/authenticated/${encodeURIComponent(bucketId)}/${encodeObjectPath(objectName)}`;
}

async function runWithTimeout<T>(
  timeoutMs: number,
  label: string,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();
  try {
    return await fn(controller.signal);
  } catch (err) {
    if (timedOut) {
      throw new RequestTimeoutError(`${label}超时（${timeoutMs}ms）`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit & { duplex?: 'half' },
  timeoutMs: number,
  label: string,
): Promise<Response> {
  return runWithTimeout(timeoutMs, label, (signal) => fetch(url, { ...init, signal }));
}

async function readChunkWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
  label: string,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new RequestTimeoutError(`${label}读取流空闲超时（${timeoutMs}ms）`));
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([reader.read(), timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Incrementally read at most MAX_ERROR_BODY_BYTES within a bounded wall-clock deadline. */
async function readErrorSnippet(res: Response, secrets: string[]): Promise<string> {
  try {
    if (!res.body) return '';
    const reader = res.body.getReader();
    const parts: Buffer[] = [];
    let total = 0;
    const budgetMs = Math.min(MAX_ERROR_BODY_DEADLINE_MS, Math.max(1, Math.floor(storageTimeouts.metadataMs * 0.6)));
    const deadline = Date.now() + budgetMs;
    try {
      while (total < MAX_ERROR_BODY_BYTES) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) break;
        const { done, value } = await readChunkWithIdleTimeout(reader, remainingMs, '读取错误响应');
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const remainingBytes = MAX_ERROR_BODY_BYTES - total;
        const slice = value.byteLength > remainingBytes ? value.subarray(0, remainingBytes) : value;
        parts.push(Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength));
        total += slice.byteLength;
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    const text = Buffer.concat(parts).toString('utf8');
    const compact = text.replace(/\s+/g, ' ').trim().slice(0, 240);
    return redactSecrets(compact, secrets);
  } catch {
    return '';
  }
}

function normalizeBucketItem(raw: unknown, index: number): StorageBucketInfo {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`列出 Bucket 返回了非对象条目（索引 ${index}）`);
  }
  const obj = raw as Record<string, any>;
  const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : '';
  if (!id) {
    throw new Error(`列出 Bucket 返回了缺少 id/name 的异常条目（索引 ${index}）`);
  }
  const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : id;
  const fileSizeLimit = parseByteSize(obj.file_size_limit ?? obj.fileSizeLimit);
  const allowedRaw = obj.allowed_mime_types ?? obj.allowedMimeTypes;
  const allowedMimeTypes = Array.isArray(allowedRaw) ? allowedRaw.map(String) : null;
  const createdAtRaw = obj.created_at ?? obj.createdAt;
  return {
    id,
    name,
    public: Boolean(obj.public),
    fileSizeLimit,
    allowedMimeTypes,
    createdAt: typeof createdAtRaw === 'string' && createdAtRaw.trim() ? createdAtRaw.trim() : undefined,
  };
}

function extractArrayPayload(payload: unknown, keys: string[], context: string): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === 'object') {
    for (const k of keys) {
      const value = (payload as Record<string, unknown>)[k];
      if (Array.isArray(value)) return value;
    }
  }
  throw new Error(`${context}返回了无法识别的 JSON 响应结构（预期数组或包含 ${keys.join('/')} 数组字段）`);
}

async function listBucketsFromEndpoint(
  url: string,
  headers: Record<string, string>,
  secrets: string[],
): Promise<StorageBucketInfo[]> {
  return withRetry(
    async () => {
      const raw = await runWithTimeout(storageTimeouts.metadataMs, '列出 Bucket ', async (signal) => {
        const res = await fetch(url, { method: 'GET', headers, signal });
        if (!res.ok) {
          const snippet = await readErrorSnippet(res, secrets);
          throw new HttpStatusError(
            res.status,
            `列出 Bucket 失败（HTTP ${res.status}${snippet ? `: ${snippet}` : ''}）`,
            isRetryableStatus(res.status),
          );
        }
        return res.json();
      });
      const rows = extractArrayPayload(raw, ['data', 'buckets', 'items'], '列出 Bucket ');
      const seenIds = new Set<string>();
      const out: StorageBucketInfo[] = [];
      for (let i = 0; i < rows.length; i += 1) {
        const bucket = normalizeBucketItem(rows[i], i);
        if (seenIds.has(bucket.id)) {
          throw new Error(`列出 Bucket 返回了重复的 Bucket ID：${bucket.id}`);
        }
        seenIds.add(bucket.id);
        out.push(bucket);
      }
      return out.sort((a, b) => a.id.localeCompare(b.id));
    },
    {
      retries: 2,
      onRetry: (err) => {
        if (!isRetryableError(err)) throw err;
      },
    },
  );
}

function parseObjectEntry(
  rawItem: unknown,
  bucketId: string,
  prefix: string,
  index: number,
  options: { allowKeyFallback?: boolean; assumeFile?: boolean } = {},
): { kind: 'folder'; folderPrefix: string } | { kind: 'file'; object: StorageObjectInfo } {
  if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
    throw new Error(`列出 Bucket ${bucketId} 返回了非对象条目（prefix=${prefix || '/'}，索引 ${index}）`);
  }
  const item = rawItem as Record<string, any>;
  const nameFromName = typeof item.name === 'string' && item.name.length > 0 ? item.name : '';
  const nameFromKey =
    options.allowKeyFallback && typeof item.key === 'string' && item.key.length > 0 ? item.key : '';
  const itemName = nameFromName || nameFromKey;
  if (!itemName) {
    throw new Error(`列出 Bucket ${bucketId} 返回了缺少名称的异常条目（prefix=${prefix || '/'}，索引 ${index}）`);
  }

  if (item.metadata !== undefined && item.metadata !== null) {
    if (typeof item.metadata !== 'object' || Array.isArray(item.metadata)) {
      throw new Error(
        `列出 Bucket ${bucketId} 返回了非法 metadata 字段（必须为对象或 null，prefix=${prefix || '/'}，索引 ${index}）`,
      );
    }
  }
  const metadata =
    item.metadata && typeof item.metadata === 'object' ? (item.metadata as Record<string, unknown>) : null;
  const fullPath = joinObjectPath(prefix, itemName);

  if (!options.assumeFile) {
    const hasId = item.id !== null && item.id !== undefined && item.id !== '';
    const flatSize = parseByteSize(item.size ?? item.contentLength ?? item.content_length);
    const hasFlatObjectFields =
      flatSize !== null ||
      (typeof item.contentType === 'string' && item.contentType.length > 0) ||
      (typeof item.mimetype === 'string' && item.mimetype.length > 0) ||
      (typeof item.etag === 'string' && item.etag.length > 0);
    const isFolder =
      item.isFolder === true ||
      (item.isFolder !== false && !hasId && metadata === null && !hasFlatObjectFields);
    if (isFolder) {
      const folderPrefix = fullPath.replace(/\/+$/, '');
      if (!folderPrefix) {
        throw new Error(`列出 Bucket ${bucketId} 返回了空目录前缀（prefix=${prefix || '/'}，索引 ${index}）`);
      }
      return { kind: 'folder', folderPrefix };
    }
  }

  const size = parseByteSize(
    metadata?.size ??
      metadata?.contentLength ??
      metadata?.content_length ??
      item.size ??
      item.contentLength ??
      item.content_length,
  );
  const contentTypeRaw =
    metadata?.mimetype ?? metadata?.contentType ?? metadata?.['content-type'] ?? item.contentType ?? item.mimetype;
  const cacheControlRaw = metadata?.cacheControl ?? metadata?.cache_control ?? item.cacheControl;
  const etagRaw = metadata?.eTag ?? metadata?.etag ?? item.etag;
  const updatedAtRaw = item.updated_at ?? item.updatedAt ?? item.last_accessed_at;

  return {
    kind: 'file',
    object: {
      bucketId,
      name: fullPath,
      size,
      contentType: typeof contentTypeRaw === 'string' && contentTypeRaw ? contentTypeRaw : undefined,
      cacheControl: typeof cacheControlRaw === 'string' && cacheControlRaw ? cacheControlRaw : undefined,
      etag: typeof etagRaw === 'string' && etagRaw ? etagRaw : undefined,
      updatedAt: typeof updatedAtRaw === 'string' && updatedAtRaw ? updatedAtRaw : undefined,
    },
  };
}

/**
 * Stream source object pages from Supabase Storage (`POST /storage/v1/object/list/{bucket}`)
 * using offset pagination and an indexed folder queue (no spread push or Array.shift).
 */
async function* iterateSourceBucketObjectPages(
  cfg: ResolvedConfig,
  bucketId: string,
): AsyncGenerator<StorageObjectInfo[]> {
  if (!cfg.source.apiUrl || !cfg.source.serviceRoleKey) {
    throw new Error('读取源端 Storage 对象需要 source.apiUrl 与 source.serviceRoleKey');
  }
  const secrets = collectSecrets(cfg);
  const listUrl = `${cfg.source.apiUrl}/storage/v1/object/list/${encodeURIComponent(bucketId)}`;
  const headers = sourceHeaders(cfg, { 'Content-Type': 'application/json' });
  const visitedPrefixes = new Set<string>(['']);
  const prefixStack: string[] = [''];
  const seenObjectNames = new Set<string>();

  while (prefixStack.length > 0) {
    const prefix = prefixStack.pop()!;
    const seenFoldersInPrefix = new Set<string>();
    let offset = 0;

    for (;;) {
      const page = await withRetry(
        async () => {
          const raw = await runWithTimeout(
            storageTimeouts.metadataMs,
            `列出源 Bucket ${bucketId} 对象`,
            async (signal) => {
              const res = await fetch(listUrl, {
                method: 'POST',
                headers,
                body: JSON.stringify({
                  prefix,
                  limit: LIST_PAGE_LIMIT,
                  offset,
                  sortBy: { column: 'name', order: 'asc' },
                }),
                signal,
              });
              if (!res.ok) {
                const snippet = await readErrorSnippet(res, secrets);
                throw new HttpStatusError(
                  res.status,
                  `列出 Bucket ${bucketId} 对象失败（HTTP ${res.status}${snippet ? `: ${snippet}` : ''}）`,
                  isRetryableStatus(res.status),
                );
              }
              return res.json();
            },
          );
          return extractArrayPayload(raw, ['data', 'objects', 'items'], `列出 Bucket ${bucketId} 对象`);
        },
        {
          retries: 2,
          onRetry: (err) => {
            if (!isRetryableError(err)) throw err;
          },
        },
      );

      const pageObjects: StorageObjectInfo[] = [];
      const pageFolders: string[] = [];
      let newEntriesInPage = 0;
      for (let i = 0; i < page.length; i += 1) {
        const parsed = parseObjectEntry(page[i], bucketId, prefix, i);
        if (parsed.kind === 'folder') {
          assertFolderDepth(bucketId, parsed.folderPrefix);
          if (seenFoldersInPrefix.has(parsed.folderPrefix)) {
            throw new Error(
              `源端列出 Bucket ${bucketId} 分页返回重复目录（prefix=${prefix || '/'}，offset=${offset}，目录 ${parsed.folderPrefix}），已中止分页`,
            );
          }
          seenFoldersInPrefix.add(parsed.folderPrefix);
          newEntriesInPage += 1;
          if (!visitedPrefixes.has(parsed.folderPrefix)) {
            visitedPrefixes.add(parsed.folderPrefix);
            pageFolders.push(parsed.folderPrefix);
          }
          continue;
        }
        if (seenObjectNames.has(parsed.object.name)) {
          throw new Error(`源端列出 Bucket ${bucketId} 返回了重复对象键：${parsed.object.name}`);
        }
        seenObjectNames.add(parsed.object.name);
        newEntriesInPage += 1;
        pageObjects.push(parsed.object);
      }

      // Push discovered folders in reverse so DFS (pop) visits child folders in ascending order
      // and hits MAX_FOLDER_DEPTH in O(depth) requests if a server ignores prefix.
      for (let i = pageFolders.length - 1; i >= 0; i -= 1) {
        if (prefixStack.length >= MAX_PENDING_FOLDERS) {
          throw new Error(`源端列出 Bucket ${bucketId} 待遍历目录数超过上限 ${MAX_PENDING_FOLDERS}，已中止遍历`);
        }
        prefixStack.push(pageFolders[i]);
      }

      if (pageObjects.length > 0) {
        yield pageObjects;
      }

      if (page.length < LIST_PAGE_LIMIT) break;
      if (newEntriesInPage === 0) {
        throw new Error(`源端列出 Bucket ${bucketId} 分页未前进（prefix=${prefix || '/'}，offset=${offset}），已中止分页`);
      }
      offset += page.length;
    }
  }
}

/**
 * List target objects from CloudBase PG Storage (`POST /v1/storages/object/list/{bucketId}`)
 * per ListObjectsV2Response OpenAPI contract: `cursor`, `with_delimiter`, `folders`, `objects`, `hasNext`, `nextCursor`.
 */
async function listTargetBucketObjects(
  cfg: ResolvedConfig,
  bucketId: string,
): Promise<StorageObjectInfo[]> {
  const base = resolveStorageGatewayBase(cfg);
  const secrets = collectSecrets(cfg);
  const listUrl = `${base}/v1/storages/object/list/${encodeURIComponent(bucketId)}`;
  const headers = targetHeaders(cfg, { 'Content-Type': 'application/json' });

  const visitedPrefixes = new Set<string>(['']);
  const prefixStack: string[] = [''];
  const objectsByName = new Map<string, StorageObjectInfo>();

  while (prefixStack.length > 0) {
    const prefix = prefixStack.pop()!;
    let cursor: string | undefined;
    const seenCursors = new Set<string>();

    for (;;) {
      const payload = await withRetry(
        async () => {
          const reqBody: Record<string, unknown> = {
            prefix,
            limit: LIST_PAGE_LIMIT,
            with_delimiter: false,
            sortBy: { column: 'name', order: 'asc' },
          };
          if (cursor !== undefined) {
            reqBody.cursor = cursor;
          }
          const raw = await runWithTimeout(
            storageTimeouts.metadataMs,
            `列出目标 Bucket ${bucketId} 对象`,
            async (signal) => {
              const res = await fetch(listUrl, {
                method: 'POST',
                headers,
                body: JSON.stringify(reqBody),
                signal,
              });
              if (!res.ok) {
                const snippet = await readErrorSnippet(res, secrets);
                throw new HttpStatusError(
                  res.status,
                  `列出目标 Bucket ${bucketId} 对象失败（HTTP ${res.status}${snippet ? `: ${snippet}` : ''}）`,
                  isRetryableStatus(res.status),
                );
              }
              return res.json();
            },
          );
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            throw new Error(
              `列出目标 Bucket ${bucketId} 对象返回了非 ListObjectsV2Response 对象结构`,
            );
          }
          return raw as Record<string, unknown>;
        },
        {
          retries: 2,
          onRetry: (err) => {
            if (!isRetryableError(err)) throw err;
          },
        },
      );

      if (payload.objects !== undefined && !Array.isArray(payload.objects)) {
        throw new Error(`列出目标 Bucket ${bucketId} 对象的 objects 字段不是数组`);
      }
      if (payload.folders !== undefined && !Array.isArray(payload.folders)) {
        throw new Error(`列出目标 Bucket ${bucketId} 对象的 folders 字段不是数组`);
      }
      if (payload.objects === undefined && payload.folders === undefined) {
        throw new Error(`列出目标 Bucket ${bucketId} 对象响应缺少 objects/folders 字段`);
      }
      if (payload.hasNext !== undefined && typeof payload.hasNext !== 'boolean') {
        throw new Error(`列出目标 Bucket ${bucketId} 对象的 hasNext 字段必须是布尔值`);
      }

      const folders = (payload.folders as unknown[] | undefined) ?? [];
      const pageFolders: string[] = [];
      for (let i = 0; i < folders.length; i += 1) {
        const entry = folders[i];
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          throw new Error(`列出目标 Bucket ${bucketId} 的 folders 包含非对象条目（索引 ${i}）`);
        }
        const f = entry as Record<string, unknown>;
        const rawFolderName =
          typeof f.name === 'string' && f.name.length > 0
            ? f.name
            : typeof f.key === 'string' && f.key.length > 0
              ? f.key
              : '';
        if (!rawFolderName) {
          throw new Error(`列出目标 Bucket ${bucketId} 的 folders 包含缺少名称的条目（索引 ${i}）`);
        }
        const folderPrefix = joinObjectPath(prefix, rawFolderName).replace(/\/+$/, '');
        if (folderPrefix) {
          assertFolderDepth(bucketId, folderPrefix);
          if (!visitedPrefixes.has(folderPrefix)) {
            visitedPrefixes.add(folderPrefix);
            pageFolders.push(folderPrefix);
          }
        }
      }
      for (let i = pageFolders.length - 1; i >= 0; i -= 1) {
        if (prefixStack.length >= MAX_PENDING_FOLDERS) {
          throw new Error(`目标端列出 Bucket ${bucketId} 待遍历目录数超过上限 ${MAX_PENDING_FOLDERS}，已中止遍历`);
        }
        prefixStack.push(pageFolders[i]);
      }

      const objects = (payload.objects as unknown[] | undefined) ?? [];
      for (let i = 0; i < objects.length; i += 1) {
        const parsed = parseObjectEntry(objects[i], bucketId, prefix, i, {
          allowKeyFallback: true,
          assumeFile: true,
        });
        if (parsed.kind !== 'file') continue;
        if (objectsByName.has(parsed.object.name)) {
          throw new Error(`目标端列出 Bucket ${bucketId} 返回了重复对象键：${parsed.object.name}`);
        }
        objectsByName.set(parsed.object.name, parsed.object);
      }

      const nextCursor =
        typeof payload.nextCursor === 'string' && payload.nextCursor.length > 0 ? payload.nextCursor : undefined;

      if (payload.hasNext === true) {
        if (!nextCursor) {
          throw new Error(`目标端列出 Bucket ${bucketId} 返回 hasNext=true 但缺少有效的 nextCursor`);
        }
        if (seenCursors.has(nextCursor)) {
          throw new Error(`目标端列出 Bucket ${bucketId} 返回了重复的 nextCursor（${nextCursor}），已中止分页`);
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      } else if (payload.hasNext === undefined && nextCursor) {
        if (seenCursors.has(nextCursor)) {
          throw new Error(`目标端列出 Bucket ${bucketId} 返回了重复的 nextCursor（${nextCursor}），已中止分页`);
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      } else {
        break;
      }
    }
  }

  return [...objectsByName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export async function listSourceBuckets(cfg: ResolvedConfig): Promise<StorageBucketInfo[]> {
  if (!cfg.source.apiUrl || !cfg.source.serviceRoleKey) {
    throw new Error('读取源端 Storage 需要 source.apiUrl 与 source.serviceRoleKey');
  }
  const secrets = collectSecrets(cfg);
  const buckets = await listBucketsFromEndpoint(
    `${cfg.source.apiUrl}/storage/v1/bucket`,
    sourceHeaders(cfg),
    secrets,
  );
  return buckets.filter((b) =>
    isBucketSelected(b, cfg.modules.storage.includeBuckets, cfg.modules.storage.excludeBuckets),
  );
}

export async function listSourceBucketObjects(
  cfg: ResolvedConfig,
  bucketId: string,
): Promise<StorageObjectInfo[]> {
  const all: StorageObjectInfo[] = [];
  for await (const page of iterateSourceBucketObjectPages(cfg, bucketId)) {
    for (let i = 0; i < page.length; i += 1) {
      all.push(page[i]);
    }
  }
  return all.sort((a, b) => a.name.localeCompare(b.name));
}

async function listTargetBuckets(cfg: ResolvedConfig): Promise<StorageBucketInfo[]> {
  const base = resolveStorageGatewayBase(cfg);
  const secrets = collectSecrets(cfg);
  return listBucketsFromEndpoint(`${base}/v1/storages/bucket/`, targetHeaders(cfg), secrets);
}

async function headObjectSize(
  url: string,
  headers: Record<string, string>,
  secrets: string[],
): Promise<{ exists: boolean; size: number | null; etag?: string }> {
  return withRetry(
    async () => {
      return runWithTimeout(storageTimeouts.metadataMs, 'HEAD 查询对象大小', async (signal) => {
        const res = await fetch(url, {
          method: 'HEAD',
          headers: { ...headers, 'Accept-Encoding': 'identity' },
          signal,
        });
        if (res.status === 404) {
          await res.body?.cancel().catch(() => undefined);
          return { exists: false, size: null };
        }
        if (!res.ok) {
          const snippet = await readErrorSnippet(res, secrets);
          throw new HttpStatusError(
            res.status,
            `HEAD 查询对象大小失败（HTTP ${res.status}${snippet ? `: ${snippet}` : ''}）`,
            isRetryableStatus(res.status),
          );
        }
        await res.body?.cancel().catch(() => undefined);
        const etag = res.headers.get('etag')?.trim() || undefined;
        return { exists: true, size: responseUncompressedLength(res), etag };
      });
    },
    {
      retries: 2,
      onRetry: (err) => {
        if (!isRetryableError(err)) throw err;
      },
    },
  );
}

async function probeTargetObject(
  cfg: ResolvedConfig,
  obj: StorageObjectInfo,
  secrets: string[],
): Promise<{ exists: boolean; size: number | null; etag?: string }> {
  const base = resolveStorageGatewayBase(cfg);
  const url = `${base}/v1/storages/object/${encodeURIComponent(obj.bucketId)}/${encodeObjectPath(obj.name)}`;
  return headObjectSize(url, targetHeaders(cfg), secrets);
}

/**
 * Confirm target object commit via HEAD only when we can distinguish a newly written object
 * from a stale pre-existing same-length target object (either object did not pre-exist,
 * or its ETag changed to a new non-empty value).
 */
async function verifyTargetObjectCommitted(
  cfg: ResolvedConfig,
  obj: StorageObjectInfo,
  expectedBytes: number,
  preState: { preExisting?: boolean; preExistingEtag?: string },
  secrets: string[],
): Promise<boolean> {
  if (preState.preExisting === undefined) return false;
  if (preState.preExisting === true && !preState.preExistingEtag) return false;
  const probed = await probeTargetObject(cfg, obj, secrets);
  if (!probed.exists || probed.size !== expectedBytes) return false;
  if (preState.preExisting === false) return true;
  return Boolean(probed.etag && probed.etag !== preState.preExistingEtag);
}

async function fetchTargetBucketCreatedAt(
  cfg: ResolvedConfig,
  bucketId: string,
  secrets: string[],
): Promise<string | undefined> {
  const base = resolveStorageGatewayBase(cfg);
  try {
    const raw = await runWithTimeout(storageTimeouts.metadataMs, `读取目标 Bucket ${bucketId} 信息`, async (signal) => {
      const res = await fetch(`${base}/v1/storages/bucket/${encodeURIComponent(bucketId)}`, {
        method: 'GET',
        headers: targetHeaders(cfg),
        signal,
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return undefined;
      }
      return res.json();
    });
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const obj = (raw as Record<string, any>).data ?? raw;
      const createdAt = obj?.created_at ?? obj?.createdAt;
      if (typeof createdAt === 'string' && createdAt.trim()) return createdAt.trim();
    }
  } catch {
    // Fall back to bucket list lookup below if single-bucket GET is unsupported.
  }
  try {
    const all = await listTargetBuckets(cfg);
    return all.find((b) => b.id === bucketId)?.createdAt;
  } catch (err) {
    void redactSecrets(err instanceof Error ? err.message : String(err), secrets);
    return undefined;
  }
}

async function createTargetBucket(
  cfg: ResolvedConfig,
  bucket: StorageBucketInfo,
  secrets: string[],
): Promise<{ created: boolean; createdAt?: string }> {
  const base = resolveStorageGatewayBase(cfg);
  const body: Record<string, unknown> = {
    id: bucket.id,
    name: bucket.name,
    public: bucket.public,
  };
  if (bucket.fileSizeLimit !== null) body.file_size_limit = bucket.fileSizeLimit;
  if (bucket.allowedMimeTypes !== null) body.allowed_mime_types = bucket.allowedMimeTypes;

  return withRetry(
    async () => {
      return runWithTimeout(storageTimeouts.metadataMs, `创建目标 Bucket ${bucket.id}`, async (signal) => {
        const res = await fetch(`${base}/v1/storages/bucket/`, {
          method: 'POST',
          headers: targetHeaders(cfg, { 'Content-Type': 'application/json' }),
          body: JSON.stringify(body),
          signal,
        });
        if (res.ok) {
          let createdAt: string | undefined;
          try {
            const parsed = await res.json();
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              const obj = (parsed as Record<string, any>).data ?? parsed;
              const rawCreatedAt = obj?.created_at ?? obj?.createdAt;
              if (typeof rawCreatedAt === 'string' && rawCreatedAt.trim()) {
                createdAt = rawCreatedAt.trim();
              }
            }
          } catch {
            // Empty or non-JSON 201 body is allowed; caller falls back to GET/list lookup.
          }
          return { created: true, createdAt };
        }
        const snippet = await readErrorSnippet(res, secrets);
        if (isDuplicateResponse(res.status, snippet)) {
          return { created: false };
        }
        throw new HttpStatusError(
          res.status,
          `创建目标 Bucket ${bucket.id} 失败（HTTP ${res.status}${snippet ? `: ${snippet}` : ''}）`,
          isRetryableStatus(res.status),
        );
      });
    },
    {
      retries: 2,
      onRetry: (err) => {
        if (!isRetryableError(err)) throw err;
      },
    },
  );
}

export async function inventoryStorage(cfg: ResolvedConfig): Promise<StorageInventorySummary> {
  const secrets = collectSecrets(cfg);
  try {
    const buckets = await listSourceBuckets(cfg);
    const summaryBuckets: StorageInventorySummary['buckets'] = [];
    let totalObjects = 0;
    let totalBytes = 0;
    for (const bucket of buckets) {
      let bucketCount = 0;
      let bucketBytes = 0;
      let unknownSizeCount = 0;
      for await (const page of iterateSourceBucketObjectPages(cfg, bucket.id)) {
        for (const obj of page) {
          bucketCount += 1;
          if (obj.size === null) unknownSizeCount += 1;
          else bucketBytes += obj.size;
        }
      }
      summaryBuckets.push({
        id: bucket.id,
        name: bucket.name,
        public: bucket.public,
        objectCount: bucketCount,
        totalBytes: bucketBytes,
        unknownSizeCount,
      });
      totalObjects += bucketCount;
      totalBytes += bucketBytes;
    }
    return { ok: true, buckets: summaryBuckets, totalObjects, totalBytes };
  } catch (err) {
    const message = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
    return { ok: false, error: message, buckets: [], totalObjects: 0, totalBytes: 0 };
  }
}

function tusMetaKey(bucketId: string, objectName: string): string {
  return `storage:tus:${bucketId}/${objectName}`;
}

function readTusSession(state: StateStore, bucketId: string, objectName: string): TusSessionState | undefined {
  const raw = state.getMeta(tusMetaKey(bucketId, objectName));
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<TusSessionState>;
    if (typeof parsed.uploadUrl !== 'string' || !parsed.uploadUrl) return undefined;
    const size = parseByteSize(parsed.size);
    const offset = parseByteSize(parsed.offset) ?? 0;
    return {
      uploadUrl: parsed.uploadUrl,
      offset,
      size,
      deferredLength: typeof parsed.deferredLength === 'boolean' ? parsed.deferredLength : size === null,
      partsSent: parseByteSize(parsed.partsSent) ?? undefined,
      contentType: typeof parsed.contentType === 'string' && parsed.contentType ? parsed.contentType : 'application/octet-stream',
      preExisting: typeof parsed.preExisting === 'boolean' ? parsed.preExisting : undefined,
      preExistingEtag: typeof parsed.preExistingEtag === 'string' && parsed.preExistingEtag ? parsed.preExistingEtag : undefined,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
    };
  } catch {
    return undefined;
  }
}

function saveTusSession(state: StateStore, bucketId: string, objectName: string, session: TusSessionState): void {
  const safeSession: TusSessionState = {
    uploadUrl: sanitizeSessionUrl(session.uploadUrl),
    offset: session.offset,
    size: session.size,
    deferredLength: session.deferredLength,
    ...(session.partsSent !== undefined ? { partsSent: session.partsSent } : {}),
    contentType: session.contentType,
    ...(session.preExisting !== undefined ? { preExisting: session.preExisting } : {}),
    ...(session.preExistingEtag ? { preExistingEtag: session.preExistingEtag } : {}),
    updatedAt: new Date().toISOString(),
  };
  state.setMeta(tusMetaKey(bucketId, objectName), JSON.stringify(safeSession));
}

function clearTusSession(state: StateStore, bucketId: string, objectName: string): void {
  state.deleteMeta(tusMetaKey(bucketId, objectName));
}

async function openSourceDownload(
  cfg: ResolvedConfig,
  obj: StorageObjectInfo,
  secrets: string[],
  rangeStart?: number,
): Promise<Response> {
  const url = sourceObjectUrl(cfg, obj.bucketId, obj.name);
  const requestedRange = rangeStart !== undefined && rangeStart > 0;
  const extra: Record<string, string> = {
    'Accept-Encoding': 'identity',
  };
  if (requestedRange) {
    extra.Range = `bytes=${rangeStart}-`;
  }
  return withRetry(
    async () => {
      const res = await fetchWithTimeout(
        url,
        { method: 'GET', headers: sourceHeaders(cfg, extra) },
        storageTimeouts.transferMs,
        `下载源对象 ${obj.bucketId}/${obj.name}`,
      );
      if (res.status === 200) return res;
      if (res.status === 206) {
        if (!requestedRange) {
          await res.body?.cancel().catch(() => undefined);
          throw new Error(
            `源对象 ${obj.bucketId}/${obj.name} 在未发送 Range 请求时返回了 HTTP 206 Partial Content，拒绝写入不完整内容`,
          );
        }
        return res;
      }
      const snippet = await readErrorSnippet(res, secrets);
      throw new HttpStatusError(
        res.status,
        `下载源对象 ${obj.bucketId}/${obj.name} 失败（HTTP ${res.status}${snippet ? `: ${snippet}` : ''}）`,
        isRetryableStatus(res.status),
      );
    },
    {
      retries: 2,
      onRetry: (err) => {
        if (!isRetryableError(err)) throw err;
      },
    },
  );
}

function assertManifestLengthMatch(
  obj: StorageObjectInfo,
  headerLength: number | null,
  expectedLength?: number | null,
): void {
  if (headerLength === null) return;
  if (obj.size !== null && headerLength !== obj.size) {
    throw new Error(
      `源对象 ${obj.bucketId}/${obj.name} 响应 Content-Length（${headerLength}B）与清单大小（${obj.size}B）不一致，拒绝截断写入`,
    );
  }
  if (expectedLength !== undefined && expectedLength !== null && headerLength !== expectedLength) {
    throw new Error(
      `源对象 ${obj.bucketId}/${obj.name} 重试下载 Content-Length（${headerLength}B）与预期大小（${expectedLength}B）不一致`,
    );
  }
}

async function uploadDirectStream(
  cfg: ResolvedConfig,
  obj: StorageObjectInfo,
  sourceRes: Response,
  contentType: string,
  cacheControlRaw: string | undefined,
  contentLength: number,
  secrets: string[],
  method: 'POST' | 'PUT',
): Promise<{ status: number; bytes: number }> {
  const base = resolveStorageGatewayBase(cfg);
  const targetUrl = `${base}/v1/storages/object/${encodeURIComponent(obj.bucketId)}/${encodeObjectPath(obj.name)}`;
  const headers: Record<string, string> = targetHeaders(cfg, {
    'Content-Type': contentType,
    'Content-Length': String(contentLength),
  });
  if (cfg.modules.storage.upsert && method === 'POST') {
    headers['x-upsert'] = 'true';
  }
  const cacheControl = formatCacheControlHeader(cacheControlRaw);
  if (cacheControl) headers['cache-control'] = cacheControl;

  let transferredBytes = 0;
  let body: BodyInit;
  let isStream = false;
  let streamHandedToFetch = false;

  try {
    if (contentLength === 0) {
      // Never cancel an unread body when manifest claims 0 bytes: verify the stream is truly empty.
      if (sourceRes.body) {
        const emptyReader = sourceRes.body.getReader();
        streamHandedToFetch = true;
        try {
          for (;;) {
            const { done, value } = await readChunkWithIdleTimeout(
              emptyReader,
              storageTimeouts.streamIdleMs,
              `校验空对象 ${obj.bucketId}/${obj.name}`,
            );
            if (done) break;
            if (value && value.byteLength > 0) {
              throw new Error(
                `源对象 ${obj.bucketId}/${obj.name} 清单声明 0 字节，但下载响应流返回了非空数据（至少 ${value.byteLength} 字节），拒绝截断为 0 字节`,
              );
            }
          }
        } finally {
          await emptyReader.cancel().catch(() => undefined);
        }
      } else {
        streamHandedToFetch = true;
      }
      body = new Uint8Array(0);
    } else {
      if (!sourceRes.body) {
        throw new Error(`源对象 ${obj.bucketId}/${obj.name} 响应体为空`);
      }
      const counter = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          transferredBytes += chunk.byteLength;
          controller.enqueue(chunk);
        },
      });
      body = sourceRes.body.pipeThrough(counter);
      isStream = true;
      streamHandedToFetch = true;
    }

    const init: RequestInit & { duplex?: 'half' } = {
      method,
      headers,
      body,
      ...(isStream ? { duplex: 'half' } : {}),
    };

    const targetRes = await fetchWithTimeout(
      targetUrl,
      init,
      storageTimeouts.transferMs,
      `上传目标对象 ${obj.bucketId}/${obj.name}`,
    );
    if (targetRes.ok) {
      await targetRes.body?.cancel().catch(() => undefined);
      if (transferredBytes !== contentLength) {
        throw new Error(
          `直传字节数不一致 ${obj.bucketId}/${obj.name}：预期 ${contentLength} 字节，实际传输 ${transferredBytes} 字节`,
        );
      }
      return { status: targetRes.status, bytes: transferredBytes };
    }
    const snippet = await readErrorSnippet(targetRes, secrets);
    if (isDuplicateResponse(targetRes.status, snippet) && method === 'POST' && cfg.modules.storage.upsert) {
      return { status: 409, bytes: transferredBytes };
    }
    throw new HttpStatusError(
      targetRes.status,
      `上传目标对象 ${obj.bucketId}/${obj.name} 失败（HTTP ${targetRes.status}${snippet ? `: ${snippet}` : ''}）`,
      isRetryableStatus(targetRes.status),
    );
  } finally {
    if (!streamHandedToFetch) {
      await sourceRes.body?.cancel().catch(() => undefined);
    }
  }
}

async function queryTusOffset(
  cfg: ResolvedConfig,
  uploadUrl: string,
  secrets: string[],
): Promise<{ exists: boolean; offset: number; uploadLength: number | null }> {
  const validatedUrl = assertStorageGatewayOrigin(cfg, uploadUrl);
  return withRetry(
    async () => {
      const res = await fetchWithTimeout(
        validatedUrl,
        {
          method: 'HEAD',
          headers: targetHeaders(cfg, { 'Tus-Resumable': TUS_VERSION }),
        },
        storageTimeouts.metadataMs,
        '查询 TUS 上传进度',
      );
      if (res.status === 404 || res.status === 410) {
        return { exists: false, offset: 0, uploadLength: null };
      }
      if (!res.ok) {
        const snippet = await readErrorSnippet(res, secrets);
        throw new HttpStatusError(
          res.status,
          `查询 TUS 上传进度失败（HTTP ${res.status}${snippet ? `: ${snippet}` : ''}）`,
          isRetryableStatus(res.status),
        );
      }
      const offset = parseByteSize(res.headers.get('upload-offset'));
      if (offset === null) {
        throw new Error('目标 TUS HEAD 响应缺少有效的 Upload-Offset 头');
      }
      const uploadLength = parseByteSize(res.headers.get('upload-length'));
      return { exists: true, offset, uploadLength };
    },
    {
      retries: 2,
      onRetry: (err) => {
        if (!isRetryableError(err)) throw err;
      },
    },
  );
}

async function createTusSession(
  cfg: ResolvedConfig,
  obj: StorageObjectInfo,
  contentType: string,
  cacheControlSeconds: string | undefined,
  totalLength: number | null,
  secrets: string[],
): Promise<string> {
  const base = resolveStorageGatewayBase(cfg);
  const createUrl = `${base}/v1/storages/upload/resumable`;
  const headers: Record<string, string> = targetHeaders(cfg, {
    'Tus-Resumable': TUS_VERSION,
    'Upload-Metadata': encodeTusMetadata({
      bucketName: obj.bucketId,
      objectName: obj.name,
      contentType,
      cacheControl: cacheControlSeconds,
    }),
  });
  if (cfg.modules.storage.upsert) {
    headers['x-upsert'] = 'true';
  }
  if (totalLength !== null) {
    headers['Upload-Length'] = String(totalLength);
  } else {
    headers['Upload-Defer-Length'] = '1';
  }

  return withRetry(
    async () => {
      const res = await fetchWithTimeout(
        createUrl,
        { method: 'POST', headers },
        storageTimeouts.metadataMs,
        `创建 TUS 会话 ${obj.bucketId}/${obj.name}`,
      );
      if (!res.ok) {
        const snippet = await readErrorSnippet(res, secrets);
        throw new HttpStatusError(
          res.status,
          `创建 TUS 会话失败 ${obj.bucketId}/${obj.name}（HTTP ${res.status}${snippet ? `: ${snippet}` : ''}）`,
          isRetryableStatus(res.status),
        );
      }
      await res.body?.cancel().catch(() => undefined);
      const location = res.headers.get('location');
      if (!location) {
        throw new Error(`目标 TUS 创建响应缺少 Location 头（${obj.bucketId}/${obj.name}）`);
      }
      const resolvedUrl = new URL(location, createUrl).toString();
      return assertStorageGatewayOrigin(cfg, resolvedUrl);
    },
    {
      retries: 2,
      onRetry: (err) => {
        if (!isRetryableError(err)) throw err;
      },
    },
  );
}

interface TusPatchOutcome {
  nextOffset: number;
  lengthDeclared: boolean;
  completeConfirmed: boolean;
}

async function patchTusChunk(
  cfg: ResolvedConfig,
  uploadUrl: string,
  offset: number,
  chunk: Uint8Array,
  options: {
    isFinal: boolean;
    deferredLength: boolean;
    uploadLength: number | null;
  },
  secrets: string[],
): Promise<TusPatchOutcome> {
  const validatedUrl = assertStorageGatewayOrigin(cfg, uploadUrl);
  const expectedNextOffset = offset + chunk.byteLength;
  const declaredUploadLength = options.deferredLength
    ? (options.uploadLength ?? (options.isFinal ? expectedNextOffset : null))
    : null;

  const sendPatch = async (): Promise<TusPatchOutcome> => {
    const headers: Record<string, string> = targetHeaders(cfg, {
      'Tus-Resumable': TUS_VERSION,
      'Upload-Offset': String(offset),
      'Content-Type': 'application/offset+octet-stream',
      'Content-Length': String(chunk.byteLength),
    });
    if (declaredUploadLength !== null) {
      headers['Upload-Length'] = String(declaredUploadLength);
    }
    // Note: Tus-Complete is a 204 response header per CloudBase OpenAPI, never a request header.
    const res = await fetchWithTimeout(
      validatedUrl,
      {
        method: 'PATCH',
        headers,
        body: chunk as unknown as BodyInit,
      },
      storageTimeouts.transferMs,
      `TUS 分片上传 offset=${offset}`,
    );
    if (!res.ok) {
      const snippet = await readErrorSnippet(res, secrets);
      throw new HttpStatusError(
        res.status,
        `TUS 分片上传失败 offset=${offset}（HTTP ${res.status}${snippet ? `: ${snippet}` : ''}）`,
        isRetryableStatus(res.status),
      );
    }
    await res.body?.cancel().catch(() => undefined);
    if (res.status !== 204) {
      throw new Error(`TUS PATCH 返回了非预期的成功状态码 HTTP ${res.status}（TUS 1.0 规范要求 HTTP 204）`);
    }
    const nextOffset = parseByteSize(res.headers.get('upload-offset'));
    if (nextOffset === null) {
      throw new Error('TUS PATCH 204 响应缺少有效的 Upload-Offset 头');
    }
    if (nextOffset !== expectedNextOffset) {
      throw new Error(`TUS 服务端返回偏移异常：预期 ${expectedNextOffset}，实际 ${nextOffset}`);
    }
    const tusCompleteHeader = res.headers.get('tus-complete')?.trim();
    if (options.isFinal && tusCompleteHeader !== undefined && tusCompleteHeader !== '' && tusCompleteHeader !== '1') {
      throw new Error(`TUS 最终分片未确认完成（Tus-Complete=${tusCompleteHeader}），已保留续传状态`);
    }
    return {
      nextOffset,
      lengthDeclared: declaredUploadLength !== null,
      completeConfirmed: tusCompleteHeader === '1',
    };
  };

  let attempt = 0;
  const maxRetries = 2;
  for (;;) {
    try {
      return await sendPatch();
    } catch (err) {
      attempt += 1;
      if (attempt > maxRetries || !isRetryableError(err)) throw err;
      await new Promise((r) => setTimeout(r, 200 * 2 ** (attempt - 1)));
      // Probe server offset before re-sending PATCH to avoid duplicate-offset 409s.
      const probed = await queryTusOffset(cfg, validatedUrl, secrets);
      if (!probed.exists) {
        // Never fabricate completion from 404/410: an existing same-length target object could be stale.
        throw new TusSessionExpiredError(
          `TUS 会话在重试期间失效（HTTP 404/410，offset=${offset}），已拒绝按旧目标对象推定完成`,
        );
      }
      if (chunk.byteLength === 0) {
        if (probed.offset !== offset) {
          throw new Error(`TUS 续传偏移发生漂移（本地 ${offset}，远端 ${probed.offset}），请重试 resume 对齐`);
        }
        // An empty PATCH cannot advance Upload-Offset; require both matching Upload-Offset
        // and confirmed Upload-Length on a previously deferred finalization.
        if (
          options.isFinal &&
          options.deferredLength &&
          declaredUploadLength !== null &&
          probed.offset === expectedNextOffset &&
          probed.uploadLength === declaredUploadLength
        ) {
          return { nextOffset: expectedNextOffset, lengthDeclared: true, completeConfirmed: false };
        }
        continue;
      }
      if (probed.offset === expectedNextOffset) {
        const lengthConfirmed =
          declaredUploadLength === null || probed.uploadLength === declaredUploadLength;
        if (options.isFinal && !lengthConfirmed) {
          throw new Error(
            `TUS 最终分片未确认 Upload-Length（预期 ${String(declaredUploadLength)}，服务端 ${String(probed.uploadLength)}），请重试 resume 完成提交`,
          );
        }
        return {
          nextOffset: expectedNextOffset,
          lengthDeclared: declaredUploadLength !== null && probed.uploadLength === declaredUploadLength,
          completeConfirmed: false,
        };
      }
      if (probed.offset !== offset) {
        throw new Error(`TUS 续传偏移发生漂移（本地 ${offset}，远端 ${probed.offset}），请重试 resume 对齐`);
      }
    }
  }
}

class ChunkAccumulator {
  private parts: Uint8Array[] = [];
  private headIdx = 0;
  private total = 0;

  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    this.parts.push(chunk);
    this.total += chunk.byteLength;
  }

  get length(): number {
    return this.total;
  }

  private compactIfNeeded(): void {
    if (this.headIdx > 64 && this.headIdx * 2 >= this.parts.length) {
      this.parts = this.parts.slice(this.headIdx);
      this.headIdx = 0;
    }
  }

  take(byteCount: number): Uint8Array {
    const size = Math.min(byteCount, this.total);
    if (size === 0) return new Uint8Array(0);
    if (this.headIdx < this.parts.length && this.parts[this.headIdx].byteLength === size) {
      const exact = this.parts[this.headIdx++];
      this.total -= size;
      this.compactIfNeeded();
      return exact;
    }
    const out = new Uint8Array(size);
    let written = 0;
    while (written < size && this.headIdx < this.parts.length) {
      const head = this.parts[this.headIdx];
      const need = size - written;
      if (head.byteLength <= need) {
        out.set(head, written);
        written += head.byteLength;
        this.headIdx += 1;
      } else {
        out.set(head.subarray(0, need), written);
        this.parts[this.headIdx] = head.subarray(need);
        written += need;
      }
    }
    this.total -= written;
    this.compactIfNeeded();
    return out;
  }

  takeAll(): Uint8Array {
    return this.take(this.total);
  }
}

async function copyObjectViaTus(
  cfg: ResolvedConfig,
  obj: StorageObjectInfo,
  state: StateStore,
  secrets: string[],
  options: {
    force?: boolean;
    initialResponse?: Response;
    initialContentType?: string;
    initialCacheControl?: string;
    initialLength?: number | null;
    onTusUsed?: () => void;
    onUnsupportedCacheControl?: (objectPath: string, directive: string) => void;
  } = {},
): Promise<{ bytes: number; usedTus: true }> {
  options.onTusUsed?.();
  let uploadUrl: string | undefined;
  let currentOffset = 0;
  let partsSent = 0;
  let totalLength: number | null = options.initialLength !== undefined ? options.initialLength : obj.size;
  let contentType = options.initialContentType ?? obj.contentType ?? 'application/octet-stream';
  let rawCacheControl = options.initialCacheControl ?? obj.cacheControl;
  let deferredLength = totalLength === null;
  let preExisting: boolean | undefined;
  let preExistingEtag: string | undefined;

  let sourceRes = options.initialResponse;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

  const ensureConfirmedFinalization = async (
    confirmedByPatchHeader: boolean,
    finalBytes: number,
  ): Promise<void> => {
    if (confirmedByPatchHeader) return;
    const committed = await verifyTargetObjectCommitted(
      cfg,
      obj,
      finalBytes,
      { preExisting, preExistingEtag },
      secrets,
    );
    if (!committed) {
      throw new Error(
        `TUS 上传未获服务端完成确认（未收到 Tus-Complete: 1 且无法排除旧同名对象干扰），已拒绝标记完成`,
      );
    }
  };

  try {
    if (!options.force) {
      const saved = readTusSession(state, obj.bucketId, obj.name);
      if (saved) {
        let probed: { exists: boolean; offset: number; uploadLength: number | null };
        try {
          probed = await queryTusOffset(cfg, saved.uploadUrl, secrets);
        } catch (err) {
          if (err instanceof TusOriginError) {
            clearTusSession(state, obj.bucketId, obj.name);
          }
          throw err;
        }
        if (probed.exists) {
          if (totalLength !== null && saved.size !== null && saved.size !== totalLength) {
            clearTusSession(state, obj.bucketId, obj.name);
            throw new Error(
              `TUS 续传大小不一致 ${obj.bucketId}/${obj.name}：已保存 ${saved.size}B，当前源对象 ${totalLength}B（已清理旧会话）`,
            );
          }
          if (totalLength !== null && probed.uploadLength !== null && probed.uploadLength !== totalLength) {
            clearTusSession(state, obj.bucketId, obj.name);
            throw new Error(
              `TUS 续传大小不一致 ${obj.bucketId}/${obj.name}：服务端 Upload-Length ${probed.uploadLength}B，当前源对象 ${totalLength}B（已清理旧会话）`,
            );
          }
          if (saved.size !== null && probed.uploadLength !== null && saved.size !== probed.uploadLength) {
            clearTusSession(state, obj.bucketId, obj.name);
            throw new Error(
              `TUS 续传大小不一致 ${obj.bucketId}/${obj.name}：已保存 ${saved.size}B，服务端 Upload-Length ${probed.uploadLength}B（已清理旧会话）`,
            );
          }
          const effectiveSavedLength = totalLength ?? probed.uploadLength ?? saved.size;
          if (effectiveSavedLength !== null && probed.offset > effectiveSavedLength) {
            clearTusSession(state, obj.bucketId, obj.name);
            throw new Error(
              `TUS 续传偏移超出对象长度 ${obj.bucketId}/${obj.name}：服务端偏移 ${probed.offset}B > 对象长度 ${effectiveSavedLength}B（已清理旧会话）`,
            );
          }

          uploadUrl = saved.uploadUrl;
          currentOffset = probed.offset;
          contentType = saved.contentType;
          preExisting = saved.preExisting;
          preExistingEtag = saved.preExistingEtag;
          if (totalLength === null && effectiveSavedLength !== null) {
            totalLength = effectiveSavedLength;
          }
          // Preserve deferredLength until the server reports a concrete Upload-Length.
          deferredLength = probed.uploadLength === null ? saved.deferredLength : false;

          // Only treat the upload as already complete once confirmed on target storage.
          const alreadyCompleted =
            (!deferredLength && totalLength !== null && totalLength > 0 && currentOffset === totalLength) ||
            (probed.uploadLength === 0 && currentOffset === 0 && saved.deferredLength);
          if (alreadyCompleted) {
            await ensureConfirmedFinalization(false, currentOffset);
            clearTusSession(state, obj.bucketId, obj.name);
            return { bytes: currentOffset, usedTus: true };
          }

          // When serverOffset > 0, refuse to assume partsSent=0 if partsSent is missing (legacy checkpoint)
          // or HEAD moved ahead of our saved offset; clear and restart cleanly from offset 0.
          if (currentOffset > 0 && (saved.partsSent === undefined || currentOffset > saved.offset)) {
            clearTusSession(state, obj.bucketId, obj.name);
            throw new TusSessionExpiredError(
              `TUS 续传分片计数不可信 ${obj.bucketId}/${obj.name}（已保存偏移 ${saved.offset}B/分片 ${String(saved.partsSent ?? 'unknown')}，服务端偏移 ${currentOffset}B），已清理会话并从头重传`,
            );
          }
          partsSent = saved.partsSent ?? 0;

          // All bytes are already on the server, but the deferred upload still needs finalization.
          if (deferredLength && totalLength !== null && totalLength > 0 && currentOffset === totalLength) {
            const finalized = await patchTusChunk(
              cfg,
              uploadUrl,
              currentOffset,
              new Uint8Array(0),
              { isFinal: true, deferredLength: true, uploadLength: totalLength },
              secrets,
            );
            await ensureConfirmedFinalization(finalized.completeConfirmed, currentOffset);
            clearTusSession(state, obj.bucketId, obj.name);
            return { bytes: currentOffset, usedTus: true };
          }
        } else {
          clearTusSession(state, obj.bucketId, obj.name);
        }
      }
    } else {
      clearTusSession(state, obj.bucketId, obj.name);
    }

    let skipLeadingBytes = 0;
    let expectedRangeEndOffset: number | null = null;

    if (currentOffset > 0) {
      // Discard any offset-0 response and request from the server's committed TUS offset.
      await sourceRes?.body?.cancel().catch(() => undefined);
      sourceRes = undefined;
      try {
        sourceRes = await openSourceDownload(cfg, obj, secrets, currentOffset);
      } catch (err) {
        if (err instanceof HttpStatusError && err.status === 416) {
          clearTusSession(state, obj.bucketId, obj.name);
          throw new Error(
            `源对象长度小于 TUS 已提交偏移 ${obj.bucketId}/${obj.name}（HTTP 416，偏移 ${currentOffset}B，已清理旧会话）`,
          );
        }
        throw err;
      }
      if (sourceRes.status === 206) {
        const rangeInfo = parseContentRange(sourceRes.headers.get('content-range'));
        if (!rangeInfo || rangeInfo.start !== currentOffset) {
          throw new Error(
            `源端 206 Range 起始偏移不匹配（预期 ${currentOffset}，收到 ${String(rangeInfo?.start ?? null)}）`,
          );
        }
        if (rangeInfo.end !== null) {
          expectedRangeEndOffset = rangeInfo.end + 1;
        } else {
          const rangeBodyLen = responseUncompressedLength(sourceRes);
          if (rangeBodyLen !== null) {
            expectedRangeEndOffset = currentOffset + rangeBodyLen;
          }
        }
        if (rangeInfo.total !== null) {
          if (rangeInfo.total < currentOffset || (totalLength !== null && rangeInfo.total !== totalLength)) {
            clearTusSession(state, obj.bucketId, obj.name);
            throw new Error(
              `源端 206 Range 总长度与 TUS 会话不一致 ${obj.bucketId}/${obj.name}（会话 ${String(totalLength)}B，偏移 ${currentOffset}B，源端 ${rangeInfo.total}B）`,
            );
          }
          if (totalLength === null) {
            totalLength = rangeInfo.total;
            if (uploadUrl) {
              saveTusSession(state, obj.bucketId, obj.name, {
                uploadUrl,
                offset: currentOffset,
                size: totalLength,
                deferredLength,
                partsSent,
                contentType,
                preExisting,
                preExistingEtag,
                updatedAt: new Date().toISOString(),
              });
            }
          }
          if (rangeInfo.end !== null && rangeInfo.end + 1 !== rangeInfo.total) {
            throw new Error(
              `源端 206 Range 未覆盖至对象末尾 ${obj.bucketId}/${obj.name}（收到 bytes ${rangeInfo.start}-${rangeInfo.end}/${rangeInfo.total}）`,
            );
          }
        } else {
          // A 206 response with unknown total (`bytes start-end/*`) cannot prove EOF when totalLength is unknown.
          if (totalLength === null) {
            throw new Error(
              `源端 206 Range 未提供总长度（/*），无法在未知总长续传中证明已到达对象末尾 ${obj.bucketId}/${obj.name}（已保留续传状态）`,
            );
          }
          if (expectedRangeEndOffset === null || expectedRangeEndOffset !== totalLength) {
            throw new Error(
              `源端 206 Range 未覆盖至对象末尾 ${obj.bucketId}/${obj.name}（预期 ${totalLength}B，收到结束偏移 ${String(expectedRangeEndOffset)}B）`,
            );
          }
        }
      } else {
        // Source ignored Range header and returned 200 from byte 0; skip already-uploaded bytes.
        const fullLen = responseUncompressedLength(sourceRes);
        assertManifestLengthMatch(obj, fullLen);
        if (fullLen !== null) {
          if (fullLen < currentOffset || (totalLength !== null && fullLen !== totalLength)) {
            clearTusSession(state, obj.bucketId, obj.name);
            throw new Error(
              `源对象长度与已保存 TUS 会话不一致 ${obj.bucketId}/${obj.name}（会话 ${String(totalLength)}B，偏移 ${currentOffset}B，源端 ${fullLen}B）`,
            );
          }
          if (totalLength === null) {
            totalLength = fullLen;
            if (uploadUrl) {
              saveTusSession(state, obj.bucketId, obj.name, {
                uploadUrl,
                offset: currentOffset,
                size: totalLength,
                deferredLength,
                partsSent,
                contentType,
                preExisting,
                preExistingEtag,
                updatedAt: new Date().toISOString(),
              });
            }
          }
        }
        skipLeadingBytes = currentOffset;
      }
    } else if (!sourceRes) {
      sourceRes = await openSourceDownload(cfg, obj, secrets);
    }

    if (currentOffset === 0) {
      contentType = resolveContentType(sourceRes.headers.get('content-type'), obj.contentType);
      rawCacheControl = resolveRawCacheControl(rawCacheControl, sourceRes.headers.get('cache-control'));
      const headerLength = responseUncompressedLength(sourceRes);
      assertManifestLengthMatch(obj, headerLength);
      if (headerLength !== null) {
        if (uploadUrl && totalLength !== null && headerLength !== totalLength) {
          clearTusSession(state, obj.bucketId, obj.name);
          throw new Error(
            `源对象长度与已保存 TUS 会话不一致 ${obj.bucketId}/${obj.name}（会话 ${totalLength}B，当前 ${headerLength}B）`,
          );
        }
        totalLength = headerLength;
        if (uploadUrl) {
          // Persist newly learned length while keeping deferredLength true until the next PATCH declares it.
          saveTusSession(state, obj.bucketId, obj.name, {
            uploadUrl,
            offset: currentOffset,
            size: totalLength,
            deferredLength,
            partsSent,
            contentType,
            preExisting,
            preExistingEtag,
            updatedAt: new Date().toISOString(),
          });
        } else {
          deferredLength = false;
        }
      }
    }

    // Compute effective chunk size once totalLength and partsSent settle so uploads stay <= 10,000 parts.
    const chunkBytes = computeEffectiveTusChunkBytes(cfg.modules.storage.tusChunkBytes, totalLength, {
      offset: currentOffset,
      partsSent,
      deferredLength,
    });

    if (!uploadUrl) {
      const preProbe = await probeTargetObject(cfg, obj, secrets);
      preExisting = preProbe.exists;
      preExistingEtag = preProbe.etag;
      const tusCache = formatTusCacheControlSeconds(rawCacheControl);
      if (tusCache.unsupported) {
        options.onUnsupportedCacheControl?.(`${obj.bucketId}/${obj.name}`, tusCache.unsupported);
      }
      uploadUrl = await createTusSession(cfg, obj, contentType, tusCache.seconds, totalLength, secrets);
      saveTusSession(state, obj.bucketId, obj.name, {
        uploadUrl,
        offset: 0,
        size: totalLength,
        deferredLength,
        partsSent: 0,
        contentType,
        preExisting,
        preExistingEtag,
        updatedAt: new Date().toISOString(),
      });
    }

    reader = sourceRes.body?.getReader();
    if (!reader) {
      if ((totalLength === 0 || totalLength === null) && currentOffset === 0) {
        const patched = await patchTusChunk(
          cfg,
          uploadUrl,
          0,
          new Uint8Array(0),
          { isFinal: true, deferredLength, uploadLength: totalLength },
          secrets,
        );
        await ensureConfirmedFinalization(patched.completeConfirmed, 0);
        clearTusSession(state, obj.bucketId, obj.name);
        return { bytes: 0, usedTus: true };
      }
      throw new Error(`源对象 ${obj.bucketId}/${obj.name} 响应流不可读`);
    }

    const buffer = new ChunkAccumulator();
    let remainingSkip = skipLeadingBytes;
    let bytesSentThisRun = 0;
    let finalCompleteConfirmed = false;

    const sendNonFinalChunk = async (piece: Uint8Array): Promise<void> => {
      const maxExpectedOffset = totalLength ?? expectedRangeEndOffset;
      if (maxExpectedOffset !== null && currentOffset + piece.byteLength > maxExpectedOffset) {
        if (totalLength !== null) {
          clearTusSession(state, obj.bucketId, obj.name);
        }
        throw new Error(
          `TUS 上传流超过预期长度 ${obj.bucketId}/${obj.name}：预期 ${maxExpectedOffset} 字节，收到超过 ${currentOffset + piece.byteLength} 字节`,
        );
      }
      const patched = await patchTusChunk(
        cfg,
        uploadUrl!,
        currentOffset,
        piece,
        { isFinal: false, deferredLength, uploadLength: totalLength },
        secrets,
      );
      currentOffset = patched.nextOffset;
      partsSent += 1;
      if (patched.lengthDeclared) {
        deferredLength = false;
      }
      bytesSentThisRun += piece.byteLength;
      saveTusSession(state, obj.bucketId, obj.name, {
        uploadUrl: uploadUrl!,
        offset: currentOffset,
        size: totalLength,
        deferredLength,
        partsSent,
        contentType,
        preExisting,
        preExistingEtag,
        updatedAt: new Date().toISOString(),
      });
    };

    for (;;) {
      const { done, value } = await readChunkWithIdleTimeout(
        reader,
        storageTimeouts.streamIdleMs,
        `源对象 ${obj.bucketId}/${obj.name}`,
      );
      if (!done && value && value.byteLength > 0) {
        let slice = value;
        if (remainingSkip > 0) {
          if (slice.byteLength <= remainingSkip) {
            remainingSkip -= slice.byteLength;
            continue;
          }
          slice = slice.subarray(remainingSkip);
          remainingSkip = 0;
        }
        buffer.push(slice);
      }

      // Hold back at least 1 byte while streaming so the final chunk is definitively identified.
      while (buffer.length > chunkBytes) {
        await sendNonFinalChunk(buffer.take(chunkBytes));
      }

      if (done) {
        if (remainingSkip > 0) {
          clearTusSession(state, obj.bucketId, obj.name);
          throw new Error(
            `源对象长度小于 TUS 已提交偏移 ${obj.bucketId}/${obj.name}（服务端偏移 ${currentOffset}B，缺少 ${remainingSkip}B）`,
          );
        }

        while (buffer.length > chunkBytes) {
          await sendNonFinalChunk(buffer.take(chunkBytes));
        }

        const finalChunk = buffer.takeAll();
        const finalOffset = currentOffset + finalChunk.byteLength;
        const expectedEndOffset = totalLength ?? expectedRangeEndOffset;
        if (expectedEndOffset !== null && finalOffset !== expectedEndOffset) {
          if (totalLength !== null && finalOffset > totalLength) {
            clearTusSession(state, obj.bucketId, obj.name);
          }
          throw new Error(
            `TUS 上传流长度与预期不一致 ${obj.bucketId}/${obj.name}：预期 ${expectedEndOffset} 字节，收到 ${finalOffset} 字节（未提交完成标记）`,
          );
        }
        if (finalChunk.byteLength > 0 || bytesSentThisRun === 0 || deferredLength) {
          if (finalChunk.byteLength > 0 && partsSent >= MAX_TUS_PARTS) {
            throw new Error(
              `TUS 已发送分片数达到 ${MAX_TUS_PARTS} 上限，仍有 ${finalChunk.byteLength} 字节未上传，请重置会话或调大 tusChunkBytes`,
            );
          }
          const patched = await patchTusChunk(
            cfg,
            uploadUrl,
            currentOffset,
            finalChunk,
            { isFinal: true, deferredLength, uploadLength: totalLength },
            secrets,
          );
          currentOffset = patched.nextOffset;
          if (finalChunk.byteLength > 0) partsSent += 1;
          if (patched.lengthDeclared) {
            deferredLength = false;
          }
          finalCompleteConfirmed = patched.completeConfirmed;
          bytesSentThisRun += finalChunk.byteLength;
        }
        break;
      }
    }

    if (totalLength !== null && currentOffset !== totalLength) {
      throw new Error(
        `TUS 上传最终字节数不一致 ${obj.bucketId}/${obj.name}：预期 ${totalLength} 字节，实际 ${currentOffset} 字节`,
      );
    }

    await ensureConfirmedFinalization(finalCompleteConfirmed, currentOffset);
    clearTusSession(state, obj.bucketId, obj.name);
    return { bytes: currentOffset, usedTus: true };
  } catch (err) {
    if (err instanceof TusSessionExpiredError) {
      clearTusSession(state, obj.bucketId, obj.name);
    }
    throw err;
  } finally {
    if (reader) {
      await reader.cancel().catch(() => undefined);
    } else if (sourceRes?.body) {
      await sourceRes.body.cancel().catch(() => undefined);
    }
  }
}

async function runTusWithExpiredRestart(
  cfg: ResolvedConfig,
  obj: StorageObjectInfo,
  state: StateStore,
  secrets: string[],
  tusOptions: Parameters<typeof copyObjectViaTus>[4],
): Promise<{ bytes: number; usedTus: true }> {
  try {
    return await copyObjectViaTus(cfg, obj, state, secrets, tusOptions);
  } catch (err) {
    if (err instanceof TusSessionExpiredError) {
      // Stale TUS session expired on server (404/410); restart cleanly from byte 0 once.
      clearTusSession(state, obj.bucketId, obj.name);
      return copyObjectViaTus(cfg, obj, state, secrets, {
        force: false,
        onTusUsed: tusOptions?.onTusUsed,
        onUnsupportedCacheControl: tusOptions?.onUnsupportedCacheControl,
      });
    }
    throw err;
  }
}

async function copySingleObject(
  cfg: ResolvedConfig,
  obj: StorageObjectInfo,
  state: StateStore,
  secrets: string[],
  options: {
    force?: boolean;
    onTusUsed?: () => void;
    onUnsupportedCacheControl?: (objectPath: string, directive: string) => void;
  },
): Promise<{ bytes: number; usedTus: boolean }> {
  const threshold = cfg.modules.storage.tusThresholdBytes;
  // Clear any prior TUS session once up front when --force is set so retries
  // inside this call can resume the newly created session instead of deleting it.
  if (options.force) {
    clearTusSession(state, obj.bucketId, obj.name);
  }
  const hasSavedTus = !options.force && Boolean(readTusSession(state, obj.bucketId, obj.name));

  if (hasSavedTus || (obj.size !== null && obj.size > threshold)) {
    return runTusWithExpiredRestart(cfg, obj, state, secrets, {
      force: false,
      onTusUsed: options.onTusUsed,
      onUnsupportedCacheControl: options.onUnsupportedCacheControl,
    });
  }

  return withRetry(
    async () => {
      if (readTusSession(state, obj.bucketId, obj.name)) {
        return runTusWithExpiredRestart(cfg, obj, state, secrets, {
          force: false,
          onTusUsed: options.onTusUsed,
          onUnsupportedCacheControl: options.onUnsupportedCacheControl,
        });
      }
      const sourceRes = await openSourceDownload(cfg, obj, secrets);
      let consumed = false;
      try {
        const contentType = resolveContentType(sourceRes.headers.get('content-type'), obj.contentType);
        const cacheControlRaw = resolveRawCacheControl(obj.cacheControl, sourceRes.headers.get('cache-control'));
        const headerLength = responseUncompressedLength(sourceRes);
        assertManifestLengthMatch(obj, headerLength);
        const effectiveLength = headerLength ?? obj.size;

        if (effectiveLength === null || effectiveLength > threshold) {
          consumed = true;
          return await runTusWithExpiredRestart(cfg, obj, state, secrets, {
            force: false,
            initialResponse: sourceRes,
            initialContentType: contentType,
            initialCacheControl: cacheControlRaw,
            initialLength: effectiveLength,
            onTusUsed: options.onTusUsed,
            onUnsupportedCacheControl: options.onUnsupportedCacheControl,
          });
        }

        consumed = true;
        const first = await uploadDirectStream(
          cfg,
          obj,
          sourceRes,
          contentType,
          cacheControlRaw,
          effectiveLength,
          secrets,
          'POST',
        );
        if (first.status === 409 && cfg.modules.storage.upsert) {
          const retryRes = await openSourceDownload(cfg, obj, secrets);
          let retryConsumed = false;
          try {
            const retryHeaderLength = responseUncompressedLength(retryRes);
            assertManifestLengthMatch(obj, retryHeaderLength, effectiveLength);
            const retryCacheControl = resolveRawCacheControl(
              cacheControlRaw,
              retryRes.headers.get('cache-control'),
            );
            retryConsumed = true;
            const putResult = await uploadDirectStream(
              cfg,
              obj,
              retryRes,
              contentType,
              retryCacheControl,
              effectiveLength,
              secrets,
              'PUT',
            );
            return { bytes: putResult.bytes, usedTus: false };
          } finally {
            if (!retryConsumed) {
              await retryRes.body?.cancel().catch(() => undefined);
            }
          }
        }
        return { bytes: first.bytes, usedTus: false };
      } finally {
        if (!consumed) {
          await sourceRes.body?.cancel().catch(() => undefined);
        }
      }
    },
    {
      retries: 2,
      onRetry: (err) => {
        if (!isRetryableError(err)) throw err;
      },
    },
  );
}

export async function runStorageModule(
  cfg: ResolvedConfig,
  state: StateStore,
  options: StorageRunOptions = {},
): Promise<StorageRunResult> {
  const secrets = collectSecrets(cfg);
  const failures: Array<{ key: string; error: string }> = [];
  const gaps: GapReportItem[] = [];

  let sourceBuckets: StorageBucketInfo[];
  try {
    sourceBuckets = await listSourceBuckets(cfg);
  } catch (err) {
    const message = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
    failures.push({ key: 'storage:list-source-buckets', error: message });
    return {
      status: 'failed',
      detail: `列出源端 Storage Bucket 失败：${message}`,
      bucketsChecked: 0,
      bucketsCreated: 0,
      objectsCopied: 0,
      objectsSkipped: 0,
      bytesCopied: 0,
      tusUploads: 0,
      failures,
      gaps,
    };
  }

  if (sourceBuckets.length === 0) {
    return {
      status: 'success',
      detail: '源端没有待迁移的 Storage Bucket，无需迁移',
      bucketsChecked: 0,
      bucketsCreated: 0,
      objectsCopied: 0,
      objectsSkipped: 0,
      bytesCopied: 0,
      tusUploads: 0,
      failures,
      gaps,
    };
  }

  let targetBuckets: StorageBucketInfo[];
  try {
    targetBuckets = await listTargetBuckets(cfg);
  } catch (err) {
    const message = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
    failures.push({ key: 'storage:list-target-buckets', error: message });
    return {
      status: 'failed',
      detail: `列出目标端 Storage Bucket 失败：${message}`,
      bucketsChecked: sourceBuckets.length,
      bucketsCreated: 0,
      objectsCopied: 0,
      objectsSkipped: 0,
      bytesCopied: 0,
      tusUploads: 0,
      failures,
      gaps,
    };
  }

  const targetBucketsById = new Map(targetBuckets.map((b) => [b.id, b]));
  let bucketsCreated = 0;
  const readyBuckets: StorageBucketInfo[] = [];
  const bucketCreatedAtKey = (bucketId: string): string => `storage:bucket-created-at:${bucketId}`;

  for (const bucket of sourceBuckets) {
    const bucketKey = `storage:bucket:${bucket.id}`;
    try {
      const existingTargetBucket = targetBucketsById.get(bucket.id);
      if (!existingTargetBucket) {
        state.beginObject(bucketKey, 'storage-bucket', 'storage', bucket.id);
        const { created, createdAt: postCreatedAt } = await createTargetBucket(cfg, bucket, secrets);
        const actualCreatedAt = postCreatedAt ?? (await fetchTargetBucketCreatedAt(cfg, bucket.id, secrets));
        if (created) {
          bucketsCreated += 1;
          // Target bucket was newly created (or recreated); drop stale object/TUS checkpoints.
          state.clearStorageBucketState(bucket.id);
          if (actualCreatedAt) {
            state.setMeta(bucketCreatedAtKey(bucket.id), actualCreatedAt);
          } else {
            state.deleteMeta(bucketCreatedAtKey(bucket.id));
          }
        } else {
          // Duplicate-create recovery: invalidate stale checkpoints if createdAt is unknown or changed.
          const savedCreatedAt = state.getMeta(bucketCreatedAtKey(bucket.id));
          if (!savedCreatedAt || !actualCreatedAt || actualCreatedAt !== savedCreatedAt) {
            state.clearStorageBucketState(bucket.id);
          }
          if (actualCreatedAt) {
            state.setMeta(bucketCreatedAtKey(bucket.id), actualCreatedAt);
          }
        }
        targetBucketsById.set(bucket.id, { ...bucket, createdAt: actualCreatedAt });
        state.markObject(bucketKey, 'storage-bucket', 'storage', bucket.id, 'done');
      } else {
        const savedCreatedAt = state.getMeta(bucketCreatedAtKey(bucket.id));
        const currentCreatedAt =
          existingTargetBucket.createdAt ?? (await fetchTargetBucketCreatedAt(cfg, bucket.id, secrets));
        const createdAtTrusted = Boolean(savedCreatedAt && currentCreatedAt && savedCreatedAt === currentCreatedAt);
        if (!createdAtTrusted) {
          // Only trust cached done/TUS state when both stored and current bucket createdAt are present and match.
          state.clearStorageBucketState(bucket.id);
        }
        if (currentCreatedAt) {
          state.setMeta(bucketCreatedAtKey(bucket.id), currentCreatedAt);
        } else {
          state.deleteMeta(bucketCreatedAtKey(bucket.id));
        }
        if (!state.isDone(bucketKey)) {
          state.markObject(bucketKey, 'storage-bucket', 'storage', bucket.id, 'done');
        }
      }
      readyBuckets.push(bucket);
    } catch (err) {
      const message = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
      state.markObject(bucketKey, 'storage-bucket', 'storage', bucket.id, 'failed', message);
      failures.push({ key: bucketKey, error: message });
      if (options.failFast) break;
    }
  }

  let objectsCopied = 0;
  let objectsSkipped = 0;
  let bytesCopied = 0;
  let tusUploads = 0;
  let tusAttempted = 0;
  const unsupportedCacheControls: string[] = [];
  let stop = options.failFast === true && failures.length > 0;
  const concurrency = Math.max(1, options.concurrency ?? cfg.modules.storage.concurrency);

  // Process one bucket at a time with a bounded page-by-page streaming producer so each bucket's
  // target existence index is scoped to that bucket and released immediately once it finishes.
  for (const bucket of readyBuckets) {
    if (stop) break;
    const bucketKey = `storage:bucket:${bucket.id}`;
    let targetObjectIndex: Map<string, number | null> | undefined;

    if (!options.force && state.hasDoneStorageObjects(bucket.id)) {
      try {
        const tgtObjects = await listTargetBucketObjects(cfg, bucket.id);
        targetObjectIndex = new Map(tgtObjects.map((o) => [o.name, o.size]));
      } catch (err) {
        const message = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
        state.markObject(bucketKey, 'storage-bucket', 'storage', bucket.id, 'failed', message);
        failures.push({ key: bucketKey, error: message });
        if (options.failFast) {
          stop = true;
          break;
        }
        continue;
      }
    }

    const iter = iterateSourceBucketObjectPages(cfg, bucket.id);
    let currentPage: StorageObjectInfo[] = [];
    let currentPageIdx = 0;
    let bucketExhausted = false;
    let refillInFlight: Promise<void> | null = null;

    const refillPage = async (): Promise<void> => {
      while (!stop && !bucketExhausted && currentPageIdx >= currentPage.length) {
        try {
          const next = await iter.next();
          if (next.done) {
            bucketExhausted = true;
            return;
          }
          currentPage = next.value;
          currentPageIdx = 0;
        } catch (err) {
          const message = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
          state.markObject(bucketKey, 'storage-bucket', 'storage', bucket.id, 'failed', message);
          failures.push({ key: bucketKey, error: message });
          bucketExhausted = true;
          if (options.failFast) {
            stop = true;
          }
          return;
        }
      }
    };

    const pullNextObject = async (): Promise<StorageObjectInfo | undefined> => {
      for (;;) {
        if (stop) return undefined;
        if (currentPageIdx < currentPage.length) {
          return currentPage[currentPageIdx++];
        }
        if (bucketExhausted) return undefined;
        if (!refillInFlight) {
          refillInFlight = refillPage().finally(() => {
            refillInFlight = null;
          });
        }
        await refillInFlight;
        if (currentPageIdx >= currentPage.length && bucketExhausted) return undefined;
      }
    };

    const workers = Array.from({ length: concurrency }, async () => {
      while (!stop) {
        const obj = await pullNextObject();
        if (!obj) break;
        const objectKey = `storage:object:${obj.bucketId}/${obj.name}`;
        if (!options.force && state.isDone(objectKey)) {
          const verifiedPresent =
            !targetObjectIndex ||
            (targetObjectIndex.has(obj.name) &&
              (obj.size === null ||
                targetObjectIndex.get(obj.name) === null ||
                targetObjectIndex.get(obj.name) === obj.size));
          if (verifiedPresent) {
            objectsSkipped += 1;
            continue;
          }
          // Cached `done` object is missing or size-mismatched on target; re-copy.
          clearTusSession(state, obj.bucketId, obj.name);
        }
        state.beginObject(objectKey, 'storage-object', obj.bucketId, obj.name);
        try {
          const result = await copySingleObject(cfg, obj, state, secrets, {
            force: options.force,
            onTusUsed: () => {
              tusAttempted += 1;
            },
            onUnsupportedCacheControl: (objectPath, directive) => {
              if (unsupportedCacheControls.length < 10) {
                unsupportedCacheControls.push(`${objectPath} (${directive})`);
              }
            },
          });
          state.markObject(objectKey, 'storage-object', obj.bucketId, obj.name, 'done');
          objectsCopied += 1;
          bytesCopied += result.bytes;
          if (result.usedTus) tusUploads += 1;
        } catch (err) {
          const message = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
          state.markObject(objectKey, 'storage-object', obj.bucketId, obj.name, 'failed', message);
          failures.push({ key: objectKey, error: message });
          if (options.failFast) {
            stop = true;
          }
        }
      }
    });

    await Promise.all(workers);
    // Explicitly release the bucket's target index before advancing to the next bucket.
    targetObjectIndex = undefined;
  }

  // Storage policies and permissions are intentionally skill-guided, never auto-rewritten by the tool.
  gaps.push({
    category: 'storage-policy',
    name: 'storage.objects',
    reason:
      '工具仅迁移 Bucket 元数据与对象字节，不自动生成或改写 storage.buckets / storage.objects RLS 策略；请按迁移技能文档核对并创建策略（注意 public=true 不会绕过 RLS）',
    detail: `涉及 Bucket：${sourceBuckets.map((b) => `${b.id}${b.public ? '(public)' : ''}`).join(', ')}`,
  });

  if (tusUploads > 0 || tusAttempted > 0) {
    gaps.push({
      category: 'storage-tus-lifecycle',
      name: 'Tus-Complete=false',
      reason:
        '本次包含 TUS 分片上传；请在目标环境配置 COS 生命周期规则清理中断分片与未完成（Tus-Complete=false）对象',
    });
  }

  if (unsupportedCacheControls.length > 0) {
    gaps.push({
      category: 'storage-cache-control',
      name: 'tus.cacheControl',
      reason:
        'CloudBase TUS Upload-Metadata 仅支持纯数字秒数形式的 cacheControl，以下对象的非纯数字缓存指令未完整透传，请按需在目标端核对',
      detail: unsupportedCacheControls.join('; '),
    });
  }

  const failed = failures.length > 0;
  return {
    status: failed ? 'failed' : 'success',
    detail:
      `Bucket ${sourceBuckets.length} 个（新建 ${bucketsCreated}），对象已复制 ${objectsCopied} 个` +
      (objectsSkipped > 0 ? `、跳过 ${objectsSkipped} 个` : '') +
      `，共 ${bytesCopied} 字节` +
      (tusUploads > 0 ? `（TUS ${tusUploads} 个）` : '') +
      (failed ? `，${failures.length} 项失败` : ''),
    bucketsChecked: sourceBuckets.length,
    bucketsCreated,
    objectsCopied,
    objectsSkipped,
    bytesCopied,
    tusUploads,
    failures,
    gaps,
  };
}

async function resolveObjectSizeForVerify(
  side: 'source' | 'target',
  cfg: ResolvedConfig,
  obj: StorageObjectInfo,
  secrets: string[],
): Promise<number | null> {
  if (obj.size !== null) return obj.size;
  if (side === 'source') {
    const url = sourceObjectUrl(cfg, obj.bucketId, obj.name);
    return (await headObjectSize(url, sourceHeaders(cfg), secrets)).size;
  }
  const base = resolveStorageGatewayBase(cfg);
  const url = `${base}/v1/storages/object/${encodeURIComponent(obj.bucketId)}/${encodeObjectPath(obj.name)}`;
  return (await headObjectSize(url, targetHeaders(cfg), secrets)).size;
}

export async function verifyStorageModule(cfg: ResolvedConfig): Promise<VerificationItem[]> {
  const secrets = collectSecrets(cfg);
  if (!cfg.source.apiUrl || !cfg.source.serviceRoleKey) {
    return [
      {
        module: 'storage',
        check: '预检',
        passed: false,
        detail: '校验 Storage 需要 source.apiUrl 与 source.serviceRoleKey',
      },
    ];
  }
  if (!cfg.target.apiKey) {
    return [
      {
        module: 'storage',
        check: '预检',
        passed: false,
        detail: '校验 Storage 需要目标端 API Key（target.auth.apiKeyEnv / CLOUDBASE_API_KEY / --target-api-key）',
      },
    ];
  }

  const items: VerificationItem[] = [];
  const sourceBuckets = await listSourceBuckets(cfg);
  if (sourceBuckets.length === 0) {
    items.push({
      module: 'storage',
      check: 'Bucket 清单',
      passed: true,
      detail: '源端无待迁移 Bucket',
    });
    return items;
  }

  const targetBuckets = await listTargetBuckets(cfg);
  const targetBucketIds = new Set(targetBuckets.map((b) => b.id));
  const missingBuckets = sourceBuckets.filter((b) => !targetBucketIds.has(b.id)).map((b) => b.id);

  items.push({
    module: 'storage',
    check: 'Bucket 清单',
    passed: missingBuckets.length === 0,
    detail:
      missingBuckets.length === 0
        ? `源端 ${sourceBuckets.length} 个 Bucket 在目标端全部存在`
        : `目标端缺少 ${missingBuckets.length} 个 Bucket：${missingBuckets.slice(0, 10).join(', ')}${missingBuckets.length > 10 ? ' ...' : ''}`,
  });

  let sourceObjectTotal = 0;
  let targetObjectTotal = 0;
  let sourceBytesTotal = 0;
  let targetBytesTotal = 0;
  const missingObjects: string[] = [];
  const extraObjects: string[] = [];
  const countMismatches: string[] = [];
  const sizeMismatches: string[] = [];
  const unknownSizes: string[] = [];

  for (const bucket of sourceBuckets) {
    const srcObjects = await listSourceBucketObjects(cfg, bucket.id);
    sourceObjectTotal += srcObjects.length;

    if (!targetBucketIds.has(bucket.id)) {
      countMismatches.push(`${bucket.id}(源 ${srcObjects.length} 目标 缺失Bucket)`);
      for (const s of srcObjects) {
        missingObjects.push(`${bucket.id}/${s.name}`);
        const srcSize = await resolveObjectSizeForVerify('source', cfg, s, secrets);
        if (srcSize !== null) sourceBytesTotal += srcSize;
        else unknownSizes.push(`source:${bucket.id}/${s.name}`);
      }
      continue;
    }

    const tgtObjects = await listTargetBucketObjects(cfg, bucket.id);
    targetObjectTotal += tgtObjects.length;

    const srcByName = new Map(srcObjects.map((o) => [o.name, o]));
    const tgtByName = new Map(tgtObjects.map((o) => [o.name, o]));

    if (srcObjects.length !== tgtObjects.length) {
      countMismatches.push(`${bucket.id}(源 ${srcObjects.length} 目标 ${tgtObjects.length})`);
    }

    for (const s of srcObjects) {
      const t = tgtByName.get(s.name);
      const srcSize = await resolveObjectSizeForVerify('source', cfg, s, secrets);
      if (srcSize !== null) sourceBytesTotal += srcSize;
      else unknownSizes.push(`source:${bucket.id}/${s.name}`);

      if (!t) {
        missingObjects.push(`${bucket.id}/${s.name}`);
        continue;
      }

      const tgtSize = await resolveObjectSizeForVerify('target', cfg, t, secrets);
      if (tgtSize !== null) targetBytesTotal += tgtSize;
      else unknownSizes.push(`target:${bucket.id}/${t.name}`);

      if (srcSize === null || tgtSize === null) {
        sizeMismatches.push(`${bucket.id}/${s.name}(源 ${srcSize ?? 'unknown'}B 目标 ${tgtSize ?? 'unknown'}B)`);
      } else if (srcSize !== tgtSize) {
        sizeMismatches.push(`${bucket.id}/${s.name}(源 ${srcSize}B 目标 ${tgtSize}B)`);
      }
    }

    for (const t of tgtObjects) {
      if (!srcByName.has(t.name)) {
        extraObjects.push(`${bucket.id}/${t.name}`);
        const tgtSize = await resolveObjectSizeForVerify('target', cfg, t, secrets);
        if (tgtSize !== null) {
          targetBytesTotal += tgtSize;
        } else {
          unknownSizes.push(`target:${bucket.id}/${t.name}`);
          sizeMismatches.push(`${bucket.id}/${t.name}(源 缺失 目标 unknownB)`);
        }
      }
    }
  }

  const countPassed = missingObjects.length === 0 && extraObjects.length === 0 && countMismatches.length === 0;
  const countDetailParts: string[] = [];
  if (countMismatches.length > 0) {
    countDetailParts.push(`Bucket 计数差异：${countMismatches.slice(0, 10).join(', ')}`);
  }
  if (missingObjects.length > 0) {
    countDetailParts.push(
      `目标缺少 ${missingObjects.length} 个对象：${missingObjects.slice(0, 10).join(', ')}${missingObjects.length > 10 ? ' ...' : ''}`,
    );
  }
  if (extraObjects.length > 0) {
    countDetailParts.push(
      `目标多出 ${extraObjects.length} 个对象：${extraObjects.slice(0, 10).join(', ')}${extraObjects.length > 10 ? ' ...' : ''}`,
    );
  }

  items.push({
    module: 'storage',
    check: '对象数量',
    passed: countPassed,
    detail: countPassed
      ? `${sourceBuckets.length} 个 Bucket 共 ${sourceObjectTotal} 个对象数量一致`
      : `源端 ${sourceObjectTotal}，目标端 ${targetObjectTotal}；${countDetailParts.join('；')}`,
  });

  const sizePassed =
    missingObjects.length === 0 &&
    sizeMismatches.length === 0 &&
    unknownSizes.length === 0 &&
    sourceBytesTotal === targetBytesTotal;
  const sizeDetailParts: string[] = [];
  if (sizeMismatches.length > 0) {
    sizeDetailParts.push(
      `字节数不一致（${sizeMismatches.length} 项）：${sizeMismatches.slice(0, 10).join('; ')}${sizeMismatches.length > 10 ? ' ...' : ''}`,
    );
  }
  if (missingObjects.length > 0 && sizeMismatches.length === 0) {
    sizeDetailParts.push(`存在 ${missingObjects.length} 个缺失对象`);
  }
  if (unknownSizes.length > 0 && sizeMismatches.length === 0) {
    sizeDetailParts.push(`存在 ${unknownSizes.length} 个大小未知对象：${unknownSizes.slice(0, 10).join(', ')}`);
  }
  if (sourceBytesTotal !== targetBytesTotal && sizeDetailParts.length === 0) {
    sizeDetailParts.push(`总字节数不一致（源 ${sourceBytesTotal}B，目标 ${targetBytesTotal}B）`);
  }

  items.push({
    module: 'storage',
    check: '对象字节大小',
    passed: sizePassed,
    detail: sizePassed
      ? `${sourceObjectTotal} 个对象共 ${sourceBytesTotal} 字节全部一致`
      : `源端 ${sourceBytesTotal}B，目标端 ${targetBytesTotal}B；${sizeDetailParts.join('；')}`,
  });

  return items;
}
