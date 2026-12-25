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
const LIST_PAGE_LIMIT = 1000;
const TUS_VERSION = '1.0.0';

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
  contentType: string;
  updatedAt: string;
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
  if (include && include.length > 0) {
    const allowed = new Set(include);
    if (!allowed.has(bucket.id) && !allowed.has(bucket.name)) return false;
  }
  if (exclude && exclude.length > 0) {
    const blocked = new Set(exclude);
    if (blocked.has(bucket.id) || blocked.has(bucket.name)) return false;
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

function formatCacheControlHeader(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) return `max-age=${trimmed}`;
  return trimmed;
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

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function isRetryableError(err: unknown): boolean {
  if (err instanceof HttpStatusError) return err.retryable;
  const e = err as { code?: string; name?: string; message?: string; cause?: { code?: string } } | undefined;
  if (!e) return false;
  if (e.name === 'AbortError') return true;
  const code = e.code ?? e.cause?.code;
  if (code && ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) {
    return true;
  }
  return Boolean(e.message && /fetch failed|network|timeout|ECONNRESET|socket/i.test(e.message));
}

async function readErrorSnippet(res: Response, secrets: string[]): Promise<string> {
  try {
    const text = await res.text();
    const compact = text.replace(/\s+/g, ' ').trim().slice(0, 240);
    return redactSecrets(compact, secrets);
  } catch {
    return '';
  }
}

function normalizeBucketItem(raw: Record<string, any>): StorageBucketInfo | null {
  const id = typeof raw.id === 'string' && raw.id ? raw.id : typeof raw.name === 'string' && raw.name ? raw.name : '';
  if (!id) return null;
  const name = typeof raw.name === 'string' && raw.name ? raw.name : id;
  const fileSizeLimit = parseByteSize(raw.file_size_limit ?? raw.fileSizeLimit);
  const allowedRaw = raw.allowed_mime_types ?? raw.allowedMimeTypes;
  const allowedMimeTypes = Array.isArray(allowedRaw) ? allowedRaw.map(String) : null;
  return {
    id,
    name,
    public: Boolean(raw.public),
    fileSizeLimit,
    allowedMimeTypes,
  };
}

function extractArrayPayload(payload: unknown, keys: string[], context: string): Record<string, any>[] {
  if (Array.isArray(payload)) return payload as Record<string, any>[];
  if (payload && typeof payload === 'object') {
    for (const k of keys) {
      const value = (payload as Record<string, unknown>)[k];
      if (Array.isArray(value)) return value as Record<string, any>[];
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
      const res = await fetch(url, { method: 'GET', headers });
      if (!res.ok) {
        const snippet = await readErrorSnippet(res, secrets);
        throw new HttpStatusError(
          res.status,
          `列出 Bucket 失败（HTTP ${res.status}${snippet ? `: ${snippet}` : ''}）`,
          isRetryableStatus(res.status),
        );
      }
      const raw = await res.json();
      const rows = extractArrayPayload(raw, ['data', 'buckets', 'items'], '列出 Bucket ');
      return rows
        .map(normalizeBucketItem)
        .filter((b): b is StorageBucketInfo => b !== null)
        .sort((a, b) => a.id.localeCompare(b.id));
    },
    {
      retries: 2,
      onRetry: (err) => {
        if (!isRetryableError(err)) throw err;
      },
    },
  );
}

async function listObjectsFromEndpoint(
  listUrl: string,
  headers: Record<string, string>,
  bucketId: string,
  secrets: string[],
): Promise<StorageObjectInfo[]> {
  const visitedPrefixes = new Set<string>(['']);
  const prefixQueue: string[] = [''];
  const objectsByName = new Map<string, StorageObjectInfo>();

  while (prefixQueue.length > 0) {
    const prefix = prefixQueue.shift()!;
    let offset = 0;

    for (;;) {
      const page = await withRetry(
        async () => {
          const res = await fetch(listUrl, {
            method: 'POST',
            headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              prefix,
              limit: LIST_PAGE_LIMIT,
              offset,
              sortBy: { column: 'name', order: 'asc' },
            }),
          });
          if (!res.ok) {
            const snippet = await readErrorSnippet(res, secrets);
            throw new HttpStatusError(
              res.status,
              `列出 Bucket ${bucketId} 对象失败（HTTP ${res.status}${snippet ? `: ${snippet}` : ''}）`,
              isRetryableStatus(res.status),
            );
          }
          const raw = await res.json();
          return extractArrayPayload(raw, ['data', 'objects', 'items'], `列出 Bucket ${bucketId} 对象`);
        },
        {
          retries: 2,
          onRetry: (err) => {
            if (!isRetryableError(err)) throw err;
          },
        },
      );

      for (const item of page) {
        const itemName = typeof item.name === 'string' ? item.name : '';
        if (!itemName) continue;
        const metadata = item.metadata && typeof item.metadata === 'object' ? (item.metadata as Record<string, unknown>) : null;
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
        const fullPath = joinObjectPath(prefix, itemName);

        if (isFolder) {
          const folderPrefix = fullPath.replace(/\/+$/, '');
          if (folderPrefix && !visitedPrefixes.has(folderPrefix)) {
            visitedPrefixes.add(folderPrefix);
            prefixQueue.push(folderPrefix);
          }
          continue;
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
        const cacheControlRaw =
          metadata?.cacheControl ?? metadata?.cache_control ?? item.cacheControl;
        const etagRaw = metadata?.eTag ?? metadata?.etag ?? item.etag;
        const updatedAtRaw = item.updated_at ?? item.updatedAt ?? item.last_accessed_at;

        objectsByName.set(fullPath, {
          bucketId,
          name: fullPath,
          size,
          contentType: typeof contentTypeRaw === 'string' && contentTypeRaw ? contentTypeRaw : undefined,
          cacheControl: typeof cacheControlRaw === 'string' && cacheControlRaw ? cacheControlRaw : undefined,
          etag: typeof etagRaw === 'string' && etagRaw ? etagRaw : undefined,
          updatedAt: typeof updatedAtRaw === 'string' && updatedAtRaw ? updatedAtRaw : undefined,
        });
      }

      if (page.length < LIST_PAGE_LIMIT) break;
      offset += page.length;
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
  if (!cfg.source.apiUrl || !cfg.source.serviceRoleKey) {
    throw new Error('读取源端 Storage 对象需要 source.apiUrl 与 source.serviceRoleKey');
  }
  const secrets = collectSecrets(cfg);
  return listObjectsFromEndpoint(
    `${cfg.source.apiUrl}/storage/v1/object/list/${encodeURIComponent(bucketId)}`,
    sourceHeaders(cfg),
    bucketId,
    secrets,
  );
}

async function listTargetBuckets(cfg: ResolvedConfig): Promise<StorageBucketInfo[]> {
  const base = resolveStorageGatewayBase(cfg);
  const secrets = collectSecrets(cfg);
  return listBucketsFromEndpoint(`${base}/v1/storages/bucket/`, targetHeaders(cfg), secrets);
}

async function listTargetBucketObjects(
  cfg: ResolvedConfig,
  bucketId: string,
): Promise<StorageObjectInfo[]> {
  const base = resolveStorageGatewayBase(cfg);
  const secrets = collectSecrets(cfg);
  return listObjectsFromEndpoint(
    `${base}/v1/storages/object/list/${encodeURIComponent(bucketId)}`,
    targetHeaders(cfg),
    bucketId,
    secrets,
  );
}

async function headObjectSize(
  url: string,
  headers: Record<string, string>,
  secrets: string[],
): Promise<number | null> {
  return withRetry(
    async () => {
      const res = await fetch(url, {
        method: 'HEAD',
        headers: { ...headers, 'Accept-Encoding': 'identity' },
      });
      if (res.status === 404) return null;
      if (!res.ok) {
        const snippet = await readErrorSnippet(res, secrets);
        throw new HttpStatusError(
          res.status,
          `HEAD 查询对象大小失败（HTTP ${res.status}${snippet ? `: ${snippet}` : ''}）`,
          isRetryableStatus(res.status),
        );
      }
      return responseUncompressedLength(res);
    },
    {
      retries: 2,
      onRetry: (err) => {
        if (!isRetryableError(err)) throw err;
      },
    },
  );
}

async function createTargetBucket(
  cfg: ResolvedConfig,
  bucket: StorageBucketInfo,
  secrets: string[],
): Promise<boolean> {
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
      const res = await fetch(`${base}/v1/storages/bucket/`, {
        method: 'POST',
        headers: targetHeaders(cfg, { 'Content-Type': 'application/json' }),
        body: JSON.stringify(body),
      });
      if (res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return true;
      }
      const snippet = await readErrorSnippet(res, secrets);
      if (isDuplicateResponse(res.status, snippet)) {
        return false;
      }
      throw new HttpStatusError(
        res.status,
        `创建目标 Bucket ${bucket.id} 失败（HTTP ${res.status}${snippet ? `: ${snippet}` : ''}）`,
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

export async function inventoryStorage(cfg: ResolvedConfig): Promise<StorageInventorySummary> {
  const secrets = collectSecrets(cfg);
  try {
    const buckets = await listSourceBuckets(cfg);
    const summaryBuckets: StorageInventorySummary['buckets'] = [];
    let totalObjects = 0;
    let totalBytes = 0;
    for (const bucket of buckets) {
      const objects = await listSourceBucketObjects(cfg, bucket.id);
      let bucketBytes = 0;
      let unknownSizeCount = 0;
      for (const obj of objects) {
        if (obj.size === null) unknownSizeCount += 1;
        else bucketBytes += obj.size;
      }
      summaryBuckets.push({
        id: bucket.id,
        name: bucket.name,
        public: bucket.public,
        objectCount: objects.length,
        totalBytes: bucketBytes,
        unknownSizeCount,
      });
      totalObjects += objects.length;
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
      contentType: typeof parsed.contentType === 'string' && parsed.contentType ? parsed.contentType : 'application/octet-stream',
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
    contentType: session.contentType,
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
  const url = `${cfg.source.apiUrl}/storage/v1/object/${encodeURIComponent(obj.bucketId)}/${encodeObjectPath(obj.name)}`;
  const extra: Record<string, string> = {
    'Accept-Encoding': 'identity',
  };
  if (rangeStart !== undefined && rangeStart > 0) {
    extra.Range = `bytes=${rangeStart}-`;
  }
  return withRetry(
    async () => {
      const res = await fetch(url, { method: 'GET', headers: sourceHeaders(cfg, extra) });
      if (res.status === 200 || res.status === 206) return res;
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

async function uploadDirectStream(
  cfg: ResolvedConfig,
  obj: StorageObjectInfo,
  sourceRes: Response,
  contentType: string,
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
  const cacheControl = formatCacheControlHeader(obj.cacheControl);
  if (cacheControl) headers['cache-control'] = cacheControl;

  let transferredBytes = 0;
  let body: BodyInit;
  let isStream = false;
  if (contentLength === 0) {
    await sourceRes.body?.cancel().catch(() => undefined);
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
  }

  const init: RequestInit & { duplex?: 'half' } = {
    method,
    headers,
    body,
    ...(isStream ? { duplex: 'half' } : {}),
  };

  const targetRes = await fetch(targetUrl, init);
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
}

async function queryTusOffset(
  cfg: ResolvedConfig,
  uploadUrl: string,
  secrets: string[],
): Promise<{ exists: boolean; offset: number; uploadLength: number | null }> {
  const validatedUrl = assertStorageGatewayOrigin(cfg, uploadUrl);
  return withRetry(
    async () => {
      const res = await fetch(validatedUrl, {
        method: 'HEAD',
        headers: targetHeaders(cfg, { 'Tus-Resumable': TUS_VERSION }),
      });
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
      cacheControl: formatCacheControlHeader(obj.cacheControl),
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
      const res = await fetch(createUrl, { method: 'POST', headers });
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
): Promise<{ nextOffset: number; lengthDeclared: boolean }> {
  const validatedUrl = assertStorageGatewayOrigin(cfg, uploadUrl);
  const expectedNextOffset = offset + chunk.byteLength;
  const declaredUploadLength = options.deferredLength
    ? (options.uploadLength ?? (options.isFinal ? expectedNextOffset : null))
    : null;
  const sendPatch = async (): Promise<{ nextOffset: number; lengthDeclared: boolean }> => {
    const headers: Record<string, string> = targetHeaders(cfg, {
      'Tus-Resumable': TUS_VERSION,
      'Upload-Offset': String(offset),
      'Content-Type': 'application/offset+octet-stream',
      'Content-Length': String(chunk.byteLength),
    });
    if (declaredUploadLength !== null) {
      headers['Upload-Length'] = String(declaredUploadLength);
    }
    if (options.isFinal) {
      headers['Tus-Complete'] = '1';
    }
    const res = await fetch(validatedUrl, {
      method: 'PATCH',
      headers,
      body: chunk as unknown as BodyInit,
    });
    if (!res.ok) {
      const snippet = await readErrorSnippet(res, secrets);
      throw new HttpStatusError(
        res.status,
        `TUS 分片上传失败 offset=${offset}（HTTP ${res.status}${snippet ? `: ${snippet}` : ''}）`,
        isRetryableStatus(res.status),
      );
    }
    await res.body?.cancel().catch(() => undefined);
    const nextOffset = parseByteSize(res.headers.get('upload-offset'));
    if (nextOffset !== null && nextOffset !== expectedNextOffset) {
      throw new Error(`TUS 服务端返回偏移异常：预期 ${expectedNextOffset}，实际 ${nextOffset}`);
    }
    return {
      nextOffset: nextOffset ?? expectedNextOffset,
      lengthDeclared: declaredUploadLength !== null,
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
      if (!probed.exists) throw err;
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
          return { nextOffset: expectedNextOffset, lengthDeclared: true };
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
  private total = 0;

  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    this.parts.push(chunk);
    this.total += chunk.byteLength;
  }

  get length(): number {
    return this.total;
  }

  take(byteCount: number): Uint8Array {
    const size = Math.min(byteCount, this.total);
    if (size === 0) return new Uint8Array(0);
    if (this.parts.length > 0 && this.parts[0].byteLength === size) {
      this.total -= size;
      return this.parts.shift()!;
    }
    const out = new Uint8Array(size);
    let written = 0;
    while (written < size && this.parts.length > 0) {
      const head = this.parts[0];
      const need = size - written;
      if (head.byteLength <= need) {
        out.set(head, written);
        written += head.byteLength;
        this.parts.shift();
      } else {
        out.set(head.subarray(0, need), written);
        this.parts[0] = head.subarray(need);
        written += need;
      }
    }
    this.total -= written;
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
    initialLength?: number | null;
    onTusUsed?: () => void;
  } = {},
): Promise<{ bytes: number; usedTus: true }> {
  options.onTusUsed?.();
  const chunkBytes = Math.max(1, cfg.modules.storage.tusChunkBytes);
  let uploadUrl: string | undefined;
  let currentOffset = 0;
  let totalLength: number | null = options.initialLength !== undefined ? options.initialLength : obj.size;
  let contentType = options.initialContentType ?? obj.contentType ?? 'application/octet-stream';
  let deferredLength = totalLength === null;

  if (!options.force) {
    const saved = readTusSession(state, obj.bucketId, obj.name);
    if (saved) {
      let probed: { exists: boolean; offset: number; uploadLength: number | null };
      try {
        probed = await queryTusOffset(cfg, saved.uploadUrl, secrets);
      } catch (err) {
        if (err instanceof TusOriginError) {
          await options.initialResponse?.body?.cancel().catch(() => undefined);
          clearTusSession(state, obj.bucketId, obj.name);
        }
        throw err;
      }
      if (probed.exists) {
        if (totalLength !== null && saved.size !== null && saved.size !== totalLength) {
          await options.initialResponse?.body?.cancel().catch(() => undefined);
          clearTusSession(state, obj.bucketId, obj.name);
          throw new Error(
            `TUS 续传大小不一致 ${obj.bucketId}/${obj.name}：已保存 ${saved.size}B，当前源对象 ${totalLength}B（已清理旧会话）`,
          );
        }
        if (totalLength !== null && probed.uploadLength !== null && probed.uploadLength !== totalLength) {
          await options.initialResponse?.body?.cancel().catch(() => undefined);
          clearTusSession(state, obj.bucketId, obj.name);
          throw new Error(
            `TUS 续传大小不一致 ${obj.bucketId}/${obj.name}：服务端 Upload-Length ${probed.uploadLength}B，当前源对象 ${totalLength}B（已清理旧会话）`,
          );
        }
        if (saved.size !== null && probed.uploadLength !== null && saved.size !== probed.uploadLength) {
          await options.initialResponse?.body?.cancel().catch(() => undefined);
          clearTusSession(state, obj.bucketId, obj.name);
          throw new Error(
            `TUS 续传大小不一致 ${obj.bucketId}/${obj.name}：已保存 ${saved.size}B，服务端 Upload-Length ${probed.uploadLength}B（已清理旧会话）`,
          );
        }
        const effectiveSavedLength = totalLength ?? probed.uploadLength ?? saved.size;
        if (effectiveSavedLength !== null && probed.offset > effectiveSavedLength) {
          await options.initialResponse?.body?.cancel().catch(() => undefined);
          clearTusSession(state, obj.bucketId, obj.name);
          throw new Error(
            `TUS 续传偏移超出对象长度 ${obj.bucketId}/${obj.name}：服务端偏移 ${probed.offset}B > 对象长度 ${effectiveSavedLength}B（已清理旧会话）`,
          );
        }

        uploadUrl = saved.uploadUrl;
        currentOffset = probed.offset;
        contentType = saved.contentType;
        if (totalLength === null && effectiveSavedLength !== null) {
          totalLength = effectiveSavedLength;
        }
        // Preserve deferredLength until the server reports a concrete Upload-Length.
        deferredLength = probed.uploadLength === null ? saved.deferredLength : false;

        // Only treat the upload as already complete when the upload length is confirmed
        // (not still deferred) and non-zero bytes reached Upload-Length, or when a
        // deferred-length 0-byte upload already received Upload-Length: 0 on server.
        const alreadyCompleted =
          (!deferredLength && totalLength !== null && totalLength > 0 && currentOffset === totalLength) ||
          (probed.uploadLength === 0 && currentOffset === 0 && saved.deferredLength);
        if (alreadyCompleted) {
          await options.initialResponse?.body?.cancel().catch(() => undefined);
          clearTusSession(state, obj.bucketId, obj.name);
          return { bytes: currentOffset, usedTus: true };
        }

        // All bytes are already on the server, but the deferred upload still needs finalization.
        if (deferredLength && totalLength !== null && totalLength > 0 && currentOffset === totalLength) {
          await options.initialResponse?.body?.cancel().catch(() => undefined);
          await patchTusChunk(
            cfg,
            uploadUrl,
            currentOffset,
            new Uint8Array(0),
            { isFinal: true, deferredLength: true, uploadLength: totalLength },
            secrets,
          );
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

  let sourceRes = options.initialResponse;
  let skipLeadingBytes = 0;
  let expectedRangeEndOffset: number | null = null;

  if (currentOffset > 0) {
    // Discard any offset-0 response and request from the server's committed TUS offset.
    await sourceRes?.body?.cancel().catch(() => undefined);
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
        await sourceRes.body?.cancel().catch(() => undefined);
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
          await sourceRes.body?.cancel().catch(() => undefined);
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
              contentType,
              updatedAt: new Date().toISOString(),
            });
          }
        }
        if (rangeInfo.end !== null && rangeInfo.end + 1 !== rangeInfo.total) {
          await sourceRes.body?.cancel().catch(() => undefined);
          throw new Error(
            `源端 206 Range 未覆盖至对象末尾 ${obj.bucketId}/${obj.name}（收到 bytes ${rangeInfo.start}-${rangeInfo.end}/${rangeInfo.total}）`,
          );
        }
      } else if (expectedRangeEndOffset !== null && totalLength !== null && expectedRangeEndOffset !== totalLength) {
        await sourceRes.body?.cancel().catch(() => undefined);
        throw new Error(
          `源端 206 Range 未覆盖至对象末尾 ${obj.bucketId}/${obj.name}（预期 ${totalLength}B，收到结束偏移 ${expectedRangeEndOffset}B）`,
        );
      }
    } else {
      // Source ignored Range header and returned 200 from byte 0; skip already-uploaded bytes.
      const fullLen = responseUncompressedLength(sourceRes);
      if (fullLen !== null) {
        if (fullLen < currentOffset || (totalLength !== null && fullLen !== totalLength)) {
          await sourceRes.body?.cancel().catch(() => undefined);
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
              contentType,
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
    const headerLength = responseUncompressedLength(sourceRes);
    if (headerLength !== null) {
      if (uploadUrl && totalLength !== null && headerLength !== totalLength) {
        await sourceRes.body?.cancel().catch(() => undefined);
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
          contentType,
          updatedAt: new Date().toISOString(),
        });
      } else {
        deferredLength = false;
      }
    }
  }

  if (!uploadUrl) {
    uploadUrl = await createTusSession(cfg, obj, contentType, totalLength, secrets);
    saveTusSession(state, obj.bucketId, obj.name, {
      uploadUrl,
      offset: 0,
      size: totalLength,
      deferredLength,
      contentType,
      updatedAt: new Date().toISOString(),
    });
  }

  const reader = sourceRes.body?.getReader();
  if (!reader) {
    if ((totalLength === 0 || totalLength === null) && currentOffset === 0) {
      await patchTusChunk(
        cfg,
        uploadUrl,
        0,
        new Uint8Array(0),
        { isFinal: true, deferredLength, uploadLength: totalLength },
        secrets,
      );
      clearTusSession(state, obj.bucketId, obj.name);
      return { bytes: 0, usedTus: true };
    }
    throw new Error(`源对象 ${obj.bucketId}/${obj.name} 响应流不可读`);
  }

  const buffer = new ChunkAccumulator();
  let remainingSkip = skipLeadingBytes;
  let bytesSentThisRun = 0;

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
    if (patched.lengthDeclared) {
      deferredLength = false;
    }
    bytesSentThisRun += piece.byteLength;
    saveTusSession(state, obj.bucketId, obj.name, {
      uploadUrl: uploadUrl!,
      offset: currentOffset,
      size: totalLength,
      deferredLength,
      contentType,
      updatedAt: new Date().toISOString(),
    });
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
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

      // Hold back at least 1 byte while streaming so the final chunk always carries Tus-Complete: 1.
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
          const patched = await patchTusChunk(
            cfg,
            uploadUrl,
            currentOffset,
            finalChunk,
            { isFinal: true, deferredLength, uploadLength: totalLength },
            secrets,
          );
          currentOffset = patched.nextOffset;
          if (patched.lengthDeclared) {
            deferredLength = false;
          }
          bytesSentThisRun += finalChunk.byteLength;
        }
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }

  if (totalLength !== null && currentOffset !== totalLength) {
    throw new Error(
      `TUS 上传最终字节数不一致 ${obj.bucketId}/${obj.name}：预期 ${totalLength} 字节，实际 ${currentOffset} 字节`,
    );
  }

  clearTusSession(state, obj.bucketId, obj.name);
  return { bytes: currentOffset, usedTus: true };
}

async function copySingleObject(
  cfg: ResolvedConfig,
  obj: StorageObjectInfo,
  state: StateStore,
  secrets: string[],
  options: { force?: boolean; onTusUsed?: () => void },
): Promise<{ bytes: number; usedTus: boolean }> {
  const threshold = cfg.modules.storage.tusThresholdBytes;
  // Clear any prior TUS session once up front when --force is set so retries
  // inside this call can resume the newly created session instead of deleting it.
  if (options.force) {
    clearTusSession(state, obj.bucketId, obj.name);
  }
  const hasSavedTus = !options.force && Boolean(readTusSession(state, obj.bucketId, obj.name));

  if (hasSavedTus || (obj.size !== null && obj.size > threshold)) {
    return copyObjectViaTus(cfg, obj, state, secrets, { force: false, onTusUsed: options.onTusUsed });
  }

  return withRetry(
    async () => {
      if (readTusSession(state, obj.bucketId, obj.name)) {
        return copyObjectViaTus(cfg, obj, state, secrets, { force: false, onTusUsed: options.onTusUsed });
      }
      const sourceRes = await openSourceDownload(cfg, obj, secrets);
      const contentType = resolveContentType(sourceRes.headers.get('content-type'), obj.contentType);
      const headerLength = responseUncompressedLength(sourceRes);
      const effectiveLength = headerLength ?? obj.size;

      if (effectiveLength === null || effectiveLength > threshold) {
        return copyObjectViaTus(cfg, obj, state, secrets, {
          force: false,
          initialResponse: sourceRes,
          initialContentType: contentType,
          initialLength: effectiveLength,
          onTusUsed: options.onTusUsed,
        });
      }

      const first = await uploadDirectStream(
        cfg,
        obj,
        sourceRes,
        contentType,
        effectiveLength,
        secrets,
        'POST',
      );
      if (first.status === 409 && cfg.modules.storage.upsert) {
        const retryRes = await openSourceDownload(cfg, obj, secrets);
        const putResult = await uploadDirectStream(
          cfg,
          obj,
          retryRes,
          contentType,
          effectiveLength,
          secrets,
          'PUT',
        );
        return { bytes: putResult.bytes, usedTus: false };
      }
      return { bytes: first.bytes, usedTus: false };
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

  const targetBucketIds = new Set(targetBuckets.map((b) => b.id));
  let bucketsCreated = 0;

  const workQueue: StorageObjectInfo[] = [];
  for (const bucket of sourceBuckets) {
    const bucketKey = `storage:bucket:${bucket.id}`;
    try {
      if (!targetBucketIds.has(bucket.id)) {
        state.beginObject(bucketKey, 'storage-bucket', 'storage', bucket.id);
        const created = await createTargetBucket(cfg, bucket, secrets);
        if (created) bucketsCreated += 1;
        targetBucketIds.add(bucket.id);
        state.markObject(bucketKey, 'storage-bucket', 'storage', bucket.id, 'done');
      } else if (!state.isDone(bucketKey)) {
        state.markObject(bucketKey, 'storage-bucket', 'storage', bucket.id, 'done');
      }
      const objects = await listSourceBucketObjects(cfg, bucket.id);
      workQueue.push(...objects);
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
  let stop = options.failFast === true && failures.length > 0;

  const concurrency = Math.max(1, options.concurrency ?? cfg.modules.storage.concurrency);
  const workerCount = Math.min(concurrency, Math.max(1, workQueue.length));

  const workers = Array.from({ length: workerCount }, async () => {
    while (!stop) {
      const obj = workQueue.shift();
      if (!obj) break;
      const objectKey = `storage:object:${obj.bucketId}/${obj.name}`;
      if (!options.force && state.isDone(objectKey)) {
        objectsSkipped += 1;
        continue;
      }
      state.beginObject(objectKey, 'storage-object', obj.bucketId, obj.name);
      try {
        const result = await copySingleObject(cfg, obj, state, secrets, {
          force: options.force,
          onTusUsed: () => {
            tusAttempted += 1;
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
    const url = `${cfg.source.apiUrl}/storage/v1/object/${encodeURIComponent(obj.bucketId)}/${encodeObjectPath(obj.name)}`;
    return headObjectSize(url, sourceHeaders(cfg), secrets);
  }
  const base = resolveStorageGatewayBase(cfg);
  const url = `${base}/v1/storages/object/${encodeURIComponent(obj.bucketId)}/${encodeObjectPath(obj.name)}`;
  return headObjectSize(url, targetHeaders(cfg), secrets);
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
        if (tgtSize !== null) targetBytesTotal += tgtSize;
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
