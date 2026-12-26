import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { StateStore } from '../src/state.ts';
import {
  DEFAULT_TUS_CHUNK_BYTES,
  DEFAULT_TUS_THRESHOLD_BYTES,
  MAX_FOLDER_DEPTH,
  MAX_TUS_OBJECT_BYTES,
  MAX_TUS_PARTS,
  computeEffectiveTusChunkBytes,
  encodeTusMetadata,
  inventoryStorage,
  joinObjectPath,
  listSourceBucketObjects,
  listSourceBuckets,
  parseByteSize,
  redactSecrets,
  resolveStorageGatewayBase,
  runStorageModule,
  storageTimeouts,
  verifyStorageModule,
} from '../src/modules/storage.ts';
import { loadConfig } from '../src/config.ts';
import { deriveCapabilities, resolveTargetAuthMethod } from '../src/preflight.ts';
import { fileURLToPath } from 'node:url';
import { runMigrate, runVerify } from '../src/orchestrator.ts';
import type { ResolvedConfig } from '../src/types.ts';

interface MockBucket {
  id: string;
  name: string;
  public: boolean;
  file_size_limit?: number | null;
  allowed_mime_types?: string[] | null;
  created_at?: string;
}

interface MockObject {
  content: Buffer;
  contentType: string;
  cacheControl?: string;
  responseCacheControl?: string;
  etag?: string;
  omitListSize?: boolean;
  omitContentLength?: boolean;
  omitHeadContentLength?: boolean;
}

interface MockTusSession {
  id: string;
  bucketId: string;
  objectName: string;
  contentType: string;
  cacheControl?: string;
  expectedLength: number | null;
  deferredLength: boolean;
  chunks: Buffer[];
  offset: number;
  completed: boolean;
}

function decodeTusMetadataHeader(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const space = trimmed.indexOf(' ');
    if (space < 0) continue;
    const key = trimmed.slice(0, space);
    const val = Buffer.from(trimmed.slice(space + 1), 'base64').toString('utf8');
    out[key] = val;
  }
  return out;
}

function readJsonBody(req: IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function readRawBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function listDirectoryEntries(
  objects: Map<string, MockObject>,
  prefix: string,
  limit: number,
  offset: number,
): Array<Record<string, unknown>> {
  const cleanPrefix = prefix.replace(/^\/+|\/+$/g, '');
  const prefixSlash = cleanPrefix ? `${cleanPrefix}/` : '';
  const entries = new Map<string, Record<string, unknown>>();

  for (const [fullPath, obj] of objects.entries()) {
    if (prefixSlash && !fullPath.startsWith(prefixSlash)) continue;
    const rest = prefixSlash ? fullPath.slice(prefixSlash.length) : fullPath;
    if (!rest) continue;
    const slash = rest.indexOf('/');
    if (slash >= 0) {
      const folderName = rest.slice(0, slash);
      if (!entries.has(`folder:${folderName}`)) {
        entries.set(`folder:${folderName}`, {
          name: folderName,
          id: null,
          metadata: null,
        });
      }
    } else {
      entries.set(`file:${rest}`, {
        name: rest,
        id: `obj-${fullPath}`,
        updated_at: '2026-12-25T00:00:00.000Z',
        metadata: {
          ...(obj.omitListSize ? {} : { size: obj.content.byteLength }),
          mimetype: obj.contentType,
          ...(obj.cacheControl ? { cacheControl: obj.cacheControl } : {}),
        },
      });
    }
  }

  const sorted = [...entries.values()].sort((a, b) => String(a.name).localeCompare(String(b.name)));
  return sorted.slice(offset, offset + limit);
}

interface MockStorageEnv {
  sourceUrl: string;
  targetUrl: string;
  sourceBuckets: Map<string, MockBucket>;
  sourceObjects: Map<string, Map<string, MockObject>>;
  targetBuckets: Map<string, MockBucket>;
  targetObjects: Map<string, Map<string, MockObject>>;
  tusSessions: Map<string, MockTusSession>;
  requests: Array<{
    side: 'source' | 'target';
    method: string;
    path: string;
    headers: IncomingMessage['headers'];
  }>;
  hooks: {
    onSourceRequest?: (req: IncomingMessage, res: ServerResponse) => boolean;
    onTargetRequest?: (req: IncomingMessage, res: ServerResponse) => boolean;
  };
  close: () => Promise<void>;
}

async function startMockStorageEnv(opts: {
  sourceKey: string;
  targetKey: string;
}): Promise<MockStorageEnv> {
  const sourceBuckets = new Map<string, MockBucket>();
  const sourceObjects = new Map<string, Map<string, MockObject>>();
  const targetBuckets = new Map<string, MockBucket>();
  const targetObjects = new Map<string, Map<string, MockObject>>();
  const tusSessions = new Map<string, MockTusSession>();
  const requests: MockStorageEnv['requests'] = [];
  const hooks: MockStorageEnv['hooks'] = {};
  let tusSeq = 0;

  const sourceServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    requests.push({ side: 'source', method: req.method ?? 'GET', path: url.pathname, headers: req.headers });

    if (hooks.onSourceRequest?.(req, res)) return;

    if (req.headers.apikey !== opts.sourceKey || req.headers.authorization !== `Bearer ${opts.sourceKey}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/storage/v1/bucket') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([...sourceBuckets.values()]));
      return;
    }

    const listMatch = /^\/storage\/v1\/object\/list\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'POST' && listMatch) {
      const bucketId = decodeURIComponent(listMatch[1]);
      const bucketMap = sourceObjects.get(bucketId);
      if (!bucketMap) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'bucket not found' }));
        return;
      }
      const body = await readJsonBody(req);
      const entries = listDirectoryEntries(
        bucketMap,
        String(body.prefix ?? ''),
        Number(body.limit ?? 1000),
        Number(body.offset ?? 0),
      );
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(entries));
      return;
    }

    // Mirror real Supabase Storage routing: /object/authenticated/:bucket/:key is unambiguous,
    // whereas /object/public/:bucket/:key collides with a bucket literally named "public".
    const authObjMatch = /^\/storage\/v1\/object\/authenticated\/([^/]+)\/(.+)$/.exec(url.pathname);
    const publicRouteMatch = !authObjMatch ? /^\/storage\/v1\/object\/public\/([^/]+)\/(.+)$/.exec(url.pathname) : null;
    const objMatch = authObjMatch ?? publicRouteMatch ?? /^\/storage\/v1\/object\/([^/]+)\/(.+)$/.exec(url.pathname);
    if ((req.method === 'GET' || req.method === 'HEAD') && objMatch) {
      const bucketId = decodeURIComponent(objMatch[1]);
      const objectName = objMatch[2].split('/').map(decodeURIComponent).join('/');
      const obj = sourceObjects.get(bucketId)?.get(objectName);
      if (!obj) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'object not found' }));
        return;
      }

      const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;
      if (rangeHeader && req.method === 'GET') {
        const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
        if (match) {
          const start = Number(match[1]);
          const end = match[2] ? Number(match[2]) : obj.content.byteLength - 1;
          if (start >= obj.content.byteLength) {
            res.writeHead(416, { 'Content-Range': `bytes */${obj.content.byteLength}` });
            res.end();
            return;
          }
          const slice = obj.content.subarray(start, end + 1);
          res.writeHead(206, {
            'Content-Type': obj.contentType,
            'Content-Length': String(slice.byteLength),
            'Content-Range': `bytes ${start}-${start + slice.byteLength - 1}/${obj.content.byteLength}`,
          });
          res.end(slice);
          return;
        }
      }

      const headers: Record<string, string> = { 'Content-Type': obj.contentType };
      if (obj.responseCacheControl) {
        headers['Cache-Control'] = obj.responseCacheControl;
      }
      const omitLen = req.method === 'HEAD' ? obj.omitHeadContentLength : obj.omitContentLength;
      if (!omitLen) {
        headers['Content-Length'] = String(obj.content.byteLength);
      }
      res.writeHead(200, headers);
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      if (obj.omitContentLength) {
        // Stream in two chunks without Content-Length to exercise chunked unknown-length TUS.
        const mid = Math.max(1, Math.floor(obj.content.byteLength / 2));
        res.write(obj.content.subarray(0, mid));
        res.end(obj.content.subarray(mid));
      } else {
        res.end(obj.content);
      }
      return;
    }

    res.writeHead(404);
    res.end();
  });

  const targetServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    requests.push({ side: 'target', method: req.method ?? 'GET', path: url.pathname, headers: req.headers });

    if (hooks.onTargetRequest?.(req, res)) return;

    if (req.headers.authorization !== `Bearer ${opts.targetKey}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/storages/bucket/') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([...targetBuckets.values()]));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/storages/bucket/') {
      const body = await readJsonBody(req);
      const id = String(body.id ?? body.name);
      if (targetBuckets.has(id)) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Bucket already exists' }));
        return;
      }
      const created: MockBucket = {
        id,
        name: String(body.name ?? id),
        public: Boolean(body.public),
        file_size_limit: body.file_size_limit ?? null,
        allowed_mime_types: body.allowed_mime_types ?? null,
        created_at: new Date().toISOString(),
      };
      targetBuckets.set(id, created);
      if (!targetObjects.has(id)) targetObjects.set(id, new Map());
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(created));
      return;
    }

    const getBucketMatch = /^\/v1\/storages\/bucket\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'GET' && getBucketMatch) {
      const id = decodeURIComponent(getBucketMatch[1]);
      const found = targetBuckets.get(id);
      if (!found) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'STORAGE_BUCKET_NOT_FOUND' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(found));
      return;
    }

    const listMatch = /^\/v1\/storages\/object\/list\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'POST' && listMatch) {
      const bucketId = decodeURIComponent(listMatch[1]);
      const bucketMap = targetObjects.get(bucketId);
      if (!bucketMap) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'STORAGE_BUCKET_NOT_FOUND' }));
        return;
      }
      const body = await readJsonBody(req);
      const prefix = String(body.prefix ?? '');
      const limit = Number(body.limit ?? 1000);
      const withDelimiter = body.with_delimiter !== false;
      const cursorIndex =
        typeof body.cursor === 'string' && /^c:(\d+)$/.test(body.cursor) ? Number(body.cursor.slice(2)) : 0;

      if (withDelimiter) {
        const all = listDirectoryEntries(bucketMap, prefix, Number.MAX_SAFE_INTEGER, 0);
        const slice = all.slice(cursorIndex, cursorIndex + limit);
        const folders = slice.filter((e) => e.id === null);
        const objects = slice.filter((e) => e.id !== null);
        const nextIdx = cursorIndex + slice.length;
        const hasNext = nextIdx < all.length;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            folders,
            objects,
            hasNext,
            ...(hasNext ? { nextCursor: `c:${nextIdx}` } : {}),
          }),
        );
        return;
      }

      const cleanPrefix = prefix.replace(/^\/+|\/+$/g, '');
      const prefixSlash = cleanPrefix ? `${cleanPrefix}/` : '';
      const allObjects = [...bucketMap.entries()]
        .filter(([fullPath]) => !prefixSlash || fullPath.startsWith(prefixSlash))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([fullPath, obj]) => ({
          name: fullPath,
          key: fullPath,
          id: `obj-${fullPath}`,
          updated_at: '2026-12-25T00:00:00.000Z',
          metadata: {
            ...(obj.omitListSize ? {} : { size: obj.content.byteLength }),
            mimetype: obj.contentType,
            ...(obj.cacheControl ? { cacheControl: obj.cacheControl } : {}),
          },
        }));
      const slice = allObjects.slice(cursorIndex, cursorIndex + limit);
      const nextIdx = cursorIndex + slice.length;
      const hasNext = nextIdx < allObjects.length;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          folders: [],
          objects: slice,
          hasNext,
          ...(hasNext ? { nextCursor: `c:${nextIdx}` } : {}),
        }),
      );
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/storages/upload/resumable') {
      if (req.headers['tus-resumable'] !== '1.0.0') {
        res.writeHead(412);
        res.end('missing Tus-Resumable');
        return;
      }
      const meta = decodeTusMetadataHeader(req.headers['upload-metadata'] as string | undefined);
      const defer = req.headers['upload-defer-length'] === '1';
      const lenHeader = req.headers['upload-length'];
      const expectedLength = typeof lenHeader === 'string' && /^\d+$/.test(lenHeader) ? Number(lenHeader) : null;
      if (!defer && expectedLength === null) {
        res.writeHead(400);
        res.end('missing Upload-Length or Upload-Defer-Length');
        return;
      }
      tusSeq += 1;
      const id = `tus-${tusSeq}`;
      tusSessions.set(id, {
        id,
        bucketId: meta.bucketName,
        objectName: meta.objectName,
        contentType: meta.contentType || 'application/octet-stream',
        cacheControl: meta.cacheControl,
        expectedLength,
        deferredLength: defer,
        chunks: [],
        offset: 0,
        completed: false,
      });
      res.writeHead(201, {
        'Tus-Resumable': '1.0.0',
        Location: `/v1/storages/upload/resumable/${id}`,
      });
      res.end();
      return;
    }

    const tusMatch = /^\/v1\/storages\/upload\/resumable\/([^/]+)$/.exec(url.pathname);
    if (tusMatch) {
      const id = tusMatch[1];
      const session = tusSessions.get(id);
      if (!session) {
        res.writeHead(404);
        res.end('session not found');
        return;
      }
      if (req.method === 'HEAD') {
        res.writeHead(200, {
          'Tus-Resumable': '1.0.0',
          'Upload-Offset': String(session.offset),
          ...(session.expectedLength !== null ? { 'Upload-Length': String(session.expectedLength) } : {}),
        });
        res.end();
        return;
      }
      if (req.method === 'PATCH') {
        const reqOffset = Number(req.headers['upload-offset']);
        if (reqOffset !== session.offset) {
          res.writeHead(409);
          res.end(`offset mismatch: expected ${session.offset}, got ${reqOffset}`);
          return;
        }
        const body = await readRawBody(req);
        session.chunks.push(body);
        session.offset += body.byteLength;
        const lenHeader = req.headers['upload-length'];
        if (typeof lenHeader === 'string' && /^\d+$/.test(lenHeader)) {
          session.expectedLength = Number(lenHeader);
        }
        if (session.expectedLength !== null && session.offset === session.expectedLength) {
          session.completed = true;
          if (!targetObjects.has(session.bucketId)) targetObjects.set(session.bucketId, new Map());
          targetObjects.get(session.bucketId)!.set(session.objectName, {
            content: Buffer.concat(session.chunks),
            contentType: session.contentType,
            cacheControl: session.cacheControl,
          });
        }
        res.writeHead(204, {
          'Tus-Resumable': '1.0.0',
          'Upload-Offset': String(session.offset),
          ...(session.completed ? { 'Tus-Complete': '1' } : {}),
        });
        res.end();
        return;
      }
    }

    const objMatch = /^\/v1\/storages\/object\/([^/]+)\/(.+)$/.exec(url.pathname);
    if (objMatch) {
      const bucketId = decodeURIComponent(objMatch[1]);
      const objectName = objMatch[2].split('/').map(decodeURIComponent).join('/');
      const bucketMap = targetObjects.get(bucketId);
      if (!bucketMap) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'STORAGE_BUCKET_NOT_FOUND' }));
        return;
      }

      if (req.method === 'HEAD') {
        const obj = bucketMap.get(objectName);
        if (!obj) {
          res.writeHead(404);
          res.end();
          return;
        }
        const headers: Record<string, string> = { 'Content-Type': obj.contentType };
        if (!obj.omitHeadContentLength) headers['Content-Length'] = String(obj.content.byteLength);
        if (obj.etag) headers.ETag = obj.etag;
        res.writeHead(200, headers);
        res.end();
        return;
      }

      if (req.method === 'POST' || req.method === 'PUT') {
        const body = await readRawBody(req);
        if (req.method === 'POST' && bucketMap.has(objectName) && req.headers['x-upsert'] !== 'true') {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'already exists' }));
          return;
        }
        bucketMap.set(objectName, {
          content: body,
          contentType: String(req.headers['content-type'] ?? 'application/octet-stream'),
          cacheControl: typeof req.headers['cache-control'] === 'string' ? req.headers['cache-control'] : undefined,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ Key: `${bucketId}/${objectName}` }));
        return;
      }
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((r) => sourceServer.listen(0, '127.0.0.1', () => r()));
  await new Promise<void>((r) => targetServer.listen(0, '127.0.0.1', () => r()));

  const sAddr = sourceServer.address() as { port: number };
  const tAddr = targetServer.address() as { port: number };

  return {
    sourceUrl: `http://127.0.0.1:${sAddr.port}`,
    targetUrl: `http://127.0.0.1:${tAddr.port}`,
    sourceBuckets,
    sourceObjects,
    targetBuckets,
    targetObjects,
    tusSessions,
    requests,
    hooks,
    close: async () => {
      sourceServer.closeAllConnections();
      targetServer.closeAllConnections();
      await Promise.all([
        new Promise<void>((r) => sourceServer.close(() => r())),
        new Promise<void>((r) => targetServer.close(() => r())),
      ]);
    },
  };
}

function makeConfig(
  dir: string,
  env: MockStorageEnv,
  overrides: {
    sourceKey?: string;
    targetKey?: string;
    storage?: Partial<ResolvedConfig['modules']['storage']>;
  } = {},
): ResolvedConfig {
  return {
    id: 'unit-storage',
    configPath: join(dir, 'unit.yaml'),
    source: {
      provider: 'supabase',
      apiUrl: env.sourceUrl,
      serviceRoleKey: overrides.sourceKey ?? 'sb_secret_source_key_12345',
    },
    target: {
      envId: 'env-storage-test',
      region: 'ap-shanghai',
      gatewayUrl: env.targetUrl,
      apiKey: overrides.targetKey ?? 'cb_target_service_role_key_67890',
      cliLoggedIn: false,
    },
    preflight: { checkSourceApi: false },
    modules: {
      schema: { enabled: false },
      data: { enabled: false, transport: 'copy', concurrency: 1, chunkRows: 100, fastLoad: true, snapshot: true },
      auth: { enabled: false, passwordHash: 'auto', includeAnonymous: true },
      storage: {
        enabled: true,
        concurrency: 2,
        tusThresholdBytes: DEFAULT_TUS_THRESHOLD_BYTES,
        tusChunkBytes: DEFAULT_TUS_CHUNK_BYTES,
        gatewayUrl: env.targetUrl,
        upsert: true,
        ...overrides.storage,
      },
      realtime: { enabled: false },
      cron: { enabled: false },
      functions: { enabled: false, outDir: join(dir, 'out/functions'), type: 'http', entry: 'http-api', opa: 'prompt', deploy: false },
    },
    statePath: join(dir, 'state.sqlite'),
    reportPath: join(dir, 'report.json'),
  };
}

test('storage listing traverses nested folders, paginates past 1000 items, and filters buckets', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-storage-list-'));
  const env = await startMockStorageEnv({ sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  t.after(async () => {
    await env.close();
    rmSync(dir, { recursive: true, force: true });
  });

  env.sourceBuckets.set('avatars', { id: 'avatars', name: 'avatars', public: true });
  env.sourceBuckets.set('private-docs', { id: 'private-docs', name: 'private-docs', public: false });
  env.sourceBuckets.set('ignored', { id: 'ignored', name: 'ignored', public: false });

  const avatars = new Map<string, MockObject>();
  avatars.set('root.png', { content: Buffer.from('png-bytes'), contentType: 'image/png' });
  avatars.set('users/u1/profile pic (1).webp', { content: Buffer.from('webp-bytes'), contentType: 'image/webp' });
  avatars.set('users/u2/nested/报告.pdf', { content: Buffer.from('pdf-bytes'), contentType: 'application/pdf' });
  env.sourceObjects.set('avatars', avatars);

  // Add 1005 objects in private-docs to exercise multi-page listing (LIST_PAGE_LIMIT = 1000).
  const docs = new Map<string, MockObject>();
  for (let i = 0; i < 1005; i += 1) {
    docs.set(`batch/file-${String(i).padStart(4, '0')}.txt`, {
      content: Buffer.from(`item-${i}`),
      contentType: 'text/plain',
    });
  }
  env.sourceObjects.set('private-docs', docs);
  env.sourceObjects.set('ignored', new Map([['skip.bin', { content: Buffer.from('x'), contentType: 'application/octet-stream' }]]));

  const cfg = makeConfig(dir, env, {
    sourceKey: 'src-secret',
    targetKey: 'tgt-secret',
    storage: { excludeBuckets: ['ignored'] },
  });

  const buckets = await listSourceBuckets(cfg);
  assert.deepEqual(buckets.map((b) => b.id), ['avatars', 'private-docs']);

  const avatarObjs = await listSourceBucketObjects(cfg, 'avatars');
  assert.deepEqual(
    avatarObjs.map((o) => o.name),
    ['root.png', 'users/u1/profile pic (1).webp', 'users/u2/nested/报告.pdf'],
  );
  assert.equal(avatarObjs[0].contentType, 'image/png');
  assert.equal(avatarObjs[0].size, 9);

  const docObjs = await listSourceBucketObjects(cfg, 'private-docs');
  assert.equal(docObjs.length, 1005);

  const summary = await inventoryStorage(cfg);
  assert.equal(summary.ok, true);
  assert.equal(summary.buckets.length, 2);
  assert.equal(summary.totalObjects, 1008);
});

test('storage copies buckets and objects with Content-Type, Cache-Control, 0-byte, TUS large files, and unknown-length streams without touching policies', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-storage-copy-'));
  const env = await startMockStorageEnv({ sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  t.after(async () => {
    await env.close();
    rmSync(dir, { recursive: true, force: true });
  });

  env.sourceBuckets.set('media', {
    id: 'media',
    name: 'media',
    public: true,
    file_size_limit: 50_000_000,
    allowed_mime_types: ['image/*', 'text/*', 'application/*'],
  });
  const largePayload = Buffer.alloc(260, 0x41);
  for (let i = 0; i < largePayload.length; i += 1) largePayload[i] = i % 251;
  const streamedPayload = Buffer.from('unknown-length-streamed-payload-for-tus-defer-length');

  const media = new Map<string, MockObject>();
  media.set('images/logo.png', {
    content: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]),
    contentType: 'image/png',
    cacheControl: '3600',
  });
  media.set('docs/中文 notes.txt', {
    content: Buffer.from('hello 云开发', 'utf8'),
    contentType: 'text/plain; charset=utf-8',
    cacheControl: 'public, max-age=120',
  });
  media.set('empty/.emptyFolderPlaceholder', {
    content: Buffer.alloc(0),
    contentType: 'application/octet-stream',
  });
  media.set('videos/large.bin', {
    content: largePayload,
    contentType: 'video/mp4',
  });
  media.set('streams/chunked.json', {
    content: streamedPayload,
    contentType: 'application/json',
    omitListSize: true,
    omitContentLength: true,
  });
  env.sourceObjects.set('media', media);

  const cfg = makeConfig(dir, env, {
    sourceKey: 'src-secret',
    targetKey: 'tgt-secret',
    storage: {
      tusThresholdBytes: 100,
      tusChunkBytes: 64,
      concurrency: 2,
    },
  });

  const report = await runMigrate(cfg, { modules: ['storage'] });
  assert.equal(report.status, 'success', JSON.stringify(report.failures, null, 2));
  assert.equal(report.modules.storage?.status, 'success');

  // Target bucket was created with original metadata.
  const targetBucket = env.targetBuckets.get('media');
  assert.ok(targetBucket);
  assert.equal(targetBucket.public, true);
  assert.equal(targetBucket.file_size_limit, 50_000_000);
  assert.deepEqual(targetBucket.allowed_mime_types, ['image/*', 'text/*', 'application/*']);

  // Direct stream objects preserved exact bytes, Content-Type, and Cache-Control.
  const logo = env.targetObjects.get('media')?.get('images/logo.png');
  assert.ok(logo);
  assert.deepEqual(logo.content, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
  assert.equal(logo.contentType, 'image/png');
  assert.equal(logo.cacheControl, 'max-age=3600');

  const notes = env.targetObjects.get('media')?.get('docs/中文 notes.txt');
  assert.ok(notes);
  assert.equal(notes.content.toString('utf8'), 'hello 云开发');
  assert.equal(notes.contentType, 'text/plain; charset=utf-8');
  assert.equal(notes.cacheControl, 'public, max-age=120');

  const empty = env.targetObjects.get('media')?.get('empty/.emptyFolderPlaceholder');
  assert.ok(empty);
  assert.equal(empty.content.byteLength, 0);

  // Large object used TUS across multiple PATCH chunks and preserved Content-Type + bytes.
  const large = env.targetObjects.get('media')?.get('videos/large.bin');
  assert.ok(large);
  assert.deepEqual(large.content, largePayload);
  assert.equal(large.contentType, 'video/mp4');

  // Unknown-length stream automatically used TUS with Upload-Defer-Length: 1.
  const chunked = env.targetObjects.get('media')?.get('streams/chunked.json');
  assert.ok(chunked);
  assert.deepEqual(chunked.content, streamedPayload);
  assert.equal(chunked.contentType, 'application/json');

  const tusSessions = [...env.tusSessions.values()];
  assert.equal(tusSessions.length, 2);
  assert.ok(tusSessions.some((s) => s.objectName === 'videos/large.bin' && s.chunks.length === 5 && s.completed));
  assert.ok(tusSessions.some((s) => s.objectName === 'streams/chunked.json' && s.deferredLength && s.completed));

  // Policy boundary: tool must NOT call any policy API and MUST emit policy + TUS lifecycle gaps.
  assert.ok(report.gaps.some((g) => g.category === 'storage-policy'));
  assert.ok(report.gaps.some((g) => g.category === 'storage-tus-lifecycle'));
  assert.ok(env.requests.every((r) => !/policy/i.test(r.path)));

  // Standalone storage verify works without any DB URLs and passes.
  const verified = await runVerify(cfg, ['storage']);
  assert.equal(verified.passed, true, JSON.stringify(verified.items, null, 2));
  assert.equal(verified.items.length, 3);
});

test('storage resume skips completed objects and resumes interrupted TUS upload from server Upload-Offset', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-storage-resume-'));
  const env = await startMockStorageEnv({ sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  t.after(async () => {
    await env.close();
    rmSync(dir, { recursive: true, force: true });
  });

  env.sourceBuckets.set('files', { id: 'files', name: 'files', public: false });
  const bigData = Buffer.alloc(200);
  for (let i = 0; i < bigData.length; i += 1) bigData[i] = (i * 7 + 13) % 256;

  env.sourceObjects.set(
    'files',
    new Map<string, MockObject>([
      ['a-ok.txt', { content: Buffer.from('already-done'), contentType: 'text/plain' }],
      ['b-flaky.txt', { content: Buffer.from('fails-first-run'), contentType: 'text/plain' }],
      ['c-large.bin', { content: bigData, contentType: 'application/octet-stream' }],
    ]),
  );

  let failFirstRun = true;
  env.hooks.onTargetRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (failFirstRun && req.method === 'POST' && url.pathname === '/v1/storages/object/files/b-flaky.txt') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'simulated non-retryable failure' }));
      return true;
    }
    // Fail the second TUS PATCH chunk (offset 64) on the first run after chunk 0 (offset 0) committed.
    if (
      failFirstRun &&
      req.method === 'PATCH' &&
      url.pathname.startsWith('/v1/storages/upload/resumable/') &&
      req.headers['upload-offset'] === '64'
    ) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'simulated mid-upload interruption' }));
      return true;
    }
    return false;
  };

  const cfg = makeConfig(dir, env, {
    sourceKey: 'src-secret',
    targetKey: 'tgt-secret',
    storage: {
      concurrency: 1,
      tusThresholdBytes: 100,
      tusChunkBytes: 64,
    },
  });

  // First run: a-ok succeeds, b-flaky fails, c-large fails after committing 64 bytes.
  const state1 = new StateStore(cfg.statePath, cfg.id);
  const first = await runStorageModule(cfg, state1);
  assert.equal(first.status, 'failed');
  assert.equal(first.objectsCopied, 1);
  assert.equal(first.failures.length, 2);
  assert.equal(state1.isDone('storage:object:files/a-ok.txt'), true);
  assert.equal(state1.isDone('storage:object:files/b-flaky.txt'), false);
  const savedTusRaw = state1.getMeta('storage:tus:files/c-large.bin');
  assert.ok(savedTusRaw, 'interrupted TUS session should be persisted in state meta');
  assert.equal(JSON.parse(savedTusRaw).offset, 64);
  state1.close();

  // Clear request log and remove injected faults for resume run.
  env.requests.length = 0;
  failFirstRun = false;

  const state2 = new StateStore(cfg.statePath, cfg.id);
  const second = await runStorageModule(cfg, state2);
  assert.equal(second.status, 'success', JSON.stringify(second.failures, null, 2));
  assert.equal(second.objectsSkipped, 1, 'already-done object must be skipped');
  assert.equal(second.objectsCopied, 2, 'only the two unfinished objects should be copied');
  assert.equal(state2.getMeta('storage:tus:files/c-large.bin'), undefined, 'completed TUS meta should be cleaned up');
  state2.close();

  // Verify a-ok.txt was NOT re-downloaded or re-uploaded on resume.
  assert.equal(
    env.requests.some((r) => r.path.includes('a-ok.txt')),
    false,
    'completed object must not be re-fetched on resume',
  );

  // Verify TUS resumed via HEAD + Range from byte 64 without re-creating the session or re-sending offset 0.
  assert.equal(
    env.requests.some((r) => r.side === 'target' && r.method === 'POST' && r.path === '/v1/storages/upload/resumable'),
    false,
    'resume must reuse the existing TUS upload session',
  );
  assert.equal(
    env.requests.some((r) => r.side === 'target' && r.method === 'HEAD' && r.path.startsWith('/v1/storages/upload/resumable/')),
    true,
    'resume must probe server offset via HEAD',
  );
  assert.equal(
    env.requests.some((r) => r.side === 'source' && r.path.includes('c-large.bin') && r.headers.range === 'bytes=64-'),
    true,
    'resume must request source bytes starting at server Upload-Offset',
  );
  assert.equal(
    env.requests.some((r) => r.side === 'target' && r.method === 'PATCH' && r.headers['upload-offset'] === '0'),
    false,
    'chunk at offset 0 must not be re-uploaded on resume',
  );

  // Final assembled bytes on target must match source bit-for-bit.
  assert.deepEqual(env.targetObjects.get('files')?.get('c-large.bin')?.content, bigData);
  assert.equal(env.targetObjects.get('files')?.get('b-flaky.txt')?.content.toString('utf8'), 'fails-first-run');

  const verified = await verifyStorageModule(cfg);
  assert.equal(verified.every((v) => v.passed), true, JSON.stringify(verified, null, 2));
});

test('storage verify detects missing buckets, object count mismatches, byte-size mismatches, and unknown sizes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-storage-verify-'));
  const env = await startMockStorageEnv({ sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  t.after(async () => {
    await env.close();
    rmSync(dir, { recursive: true, force: true });
  });

  env.sourceBuckets.set('b1', { id: 'b1', name: 'b1', public: false });
  env.sourceBuckets.set('b2', { id: 'b2', name: 'b2', public: false });
  env.sourceObjects.set(
    'b1',
    new Map<string, MockObject>([
      ['same.txt', { content: Buffer.from('12345'), contentType: 'text/plain' }],
      ['truncated.bin', { content: Buffer.from('0123456789'), contentType: 'application/octet-stream' }],
      ['missing.txt', { content: Buffer.from('abc'), contentType: 'text/plain' }],
    ]),
  );
  env.sourceObjects.set(
    'b2',
    new Map<string, MockObject>([['only-in-src.txt', { content: Buffer.from('hi'), contentType: 'text/plain' }]]),
  );

  // Target is missing bucket b2, missing b1/missing.txt, has an extra object, and has truncated bytes for b1/truncated.bin.
  env.targetBuckets.set('b1', { id: 'b1', name: 'b1', public: false });
  env.targetObjects.set(
    'b1',
    new Map<string, MockObject>([
      ['same.txt', { content: Buffer.from('12345'), contentType: 'text/plain' }],
      ['truncated.bin', { content: Buffer.from('0123'), contentType: 'application/octet-stream' }],
      ['extra.txt', { content: Buffer.from('extra'), contentType: 'text/plain' }],
    ]),
  );

  const cfg = makeConfig(dir, env, { sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  const items = await verifyStorageModule(cfg);

  const bucketCheck = items.find((i) => i.check === 'Bucket 清单');
  const countCheck = items.find((i) => i.check === '对象数量');
  const sizeCheck = items.find((i) => i.check === '对象字节大小');

  assert.equal(bucketCheck?.passed, false);
  assert.match(bucketCheck?.detail ?? '', /b2/);

  assert.equal(countCheck?.passed, false);
  assert.match(countCheck?.detail ?? '', /b1\/missing\.txt/);
  assert.match(countCheck?.detail ?? '', /b1\/extra\.txt/);

  assert.equal(sizeCheck?.passed, false);
  assert.match(sizeCheck?.detail ?? '', /b1\/truncated\.bin\(源 10B 目标 4B\)/);

  // Now fix buckets and object names, but make target size unreadable (null) to ensure null is never coerced to 0.
  env.sourceBuckets.delete('b2');
  env.sourceObjects.delete('b2');
  env.sourceObjects.set('b1', new Map([['zero-or-unknown.bin', { content: Buffer.alloc(0), contentType: 'application/octet-stream' }]]));
  env.targetObjects.set(
    'b1',
    new Map([
      [
        'zero-or-unknown.bin',
        { content: Buffer.alloc(0), contentType: 'application/octet-stream', omitListSize: true, omitHeadContentLength: true },
      ],
    ]),
  );
  const nullCheckItems = await verifyStorageModule(cfg);
  const nullSizeCheck = nullCheckItems.find((i) => i.check === '对象字节大小');
  assert.equal(nullSizeCheck?.passed, false);
  assert.match(nullSizeCheck?.detail ?? '', /unknownB/);
});

test('storage keeps secrets out of error reports and SQLite state files', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-storage-secrets-'));
  const sourceSecret = 'sb_secret_SUPER_SENSITIVE_SOURCE_KEY_999';
  const targetSecret = 'cb_api_SUPER_SENSITIVE_TARGET_KEY_888';
  const env = await startMockStorageEnv({ sourceKey: sourceSecret, targetKey: targetSecret });
  t.after(async () => {
    await env.close();
    rmSync(dir, { recursive: true, force: true });
  });

  env.sourceBuckets.set('vault', { id: 'vault', name: 'vault', public: false });
  env.sourceObjects.set(
    'vault',
    new Map([['doc.txt', { content: Buffer.from('payload'), contentType: 'text/plain' }]]),
  );

  // Echo secrets back in an upstream error body to verify redaction.
  env.hooks.onTargetRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname.startsWith('/v1/storages/object/')) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end(`denied for Bearer ${targetSecret} and apikey=${sourceSecret}`);
      return true;
    }
    return false;
  };

  const cfg = makeConfig(dir, env, { sourceKey: sourceSecret, targetKey: targetSecret });
  const report = await runMigrate(cfg, { modules: ['storage'] });
  assert.equal(report.status, 'partial');
  assert.equal(report.failures.length, 1);

  const reportRaw = readFileSync(cfg.reportPath, 'utf8');
  assert.equal(reportRaw.includes(sourceSecret), false, 'report must not contain source secret');
  assert.equal(reportRaw.includes(targetSecret), false, 'report must not contain target secret');
  assert.match(reportRaw, /\[REDACTED\]/);

  const db = new DatabaseSync(cfg.statePath);
  try {
    const dump = JSON.stringify([
      db.prepare('SELECT * FROM objects').all(),
      db.prepare('SELECT * FROM chunks').all(),
      db.prepare('SELECT * FROM meta').all(),
    ]);
    assert.equal(dump.includes(sourceSecret), false, 'state DB must not contain source secret');
    assert.equal(dump.includes(targetSecret), false, 'state DB must not contain target secret');
  } finally {
    db.close();
  }

  assert.equal(encodeTusMetadata({ bucketName: 'b', objectName: 'a/b.txt' }), 'bucketName Yg==,objectName YS9iLnR4dA==');
  assert.equal(redactSecrets(`Bearer ${targetSecret}`, [targetSecret]), 'Bearer [REDACTED]');
});

test('storage resume recovers cleanly from expired TUS session (404) and falls back to PUT on POST 409', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-storage-edge-'));
  const env = await startMockStorageEnv({ sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  t.after(async () => {
    await env.close();
    rmSync(dir, { recursive: true, force: true });
  });

  env.sourceBuckets.set('edge', { id: 'edge', name: 'edge', public: false });
  const big = Buffer.alloc(150, 0x7a);
  env.sourceObjects.set(
    'edge',
    new Map<string, MockObject>([
      ['existing.txt', { content: Buffer.from('updated-content'), contentType: 'text/plain' }],
      ['expired-tus.bin', { content: big, contentType: 'application/octet-stream' }],
    ]),
  );

  // Pre-seed target with an existing bucket/object and force POST 409 so PUT fallback is exercised.
  env.targetBuckets.set('edge', { id: 'edge', name: 'edge', public: false, created_at: '2026-12-25T00:00:00.000Z' });
  env.targetObjects.set(
    'edge',
    new Map<string, MockObject>([['existing.txt', { content: Buffer.from('old'), contentType: 'text/plain' }]]),
  );
  env.hooks.onTargetRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/v1/storages/object/edge/existing.txt') {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'already exists' }));
      return true;
    }
    return false;
  };

  const cfg = makeConfig(dir, env, {
    sourceKey: 'src-secret',
    targetKey: 'tgt-secret',
    storage: { concurrency: 1, tusThresholdBytes: 100, tusChunkBytes: 64, upsert: true },
  });

  // Seed a stale TUS session pointing to a non-existent upload ID (returns 404 on HEAD).
  const state = new StateStore(cfg.statePath, cfg.id);
  state.setMeta('storage:bucket-created-at:edge', '2026-12-25T00:00:00.000Z');
  state.setMeta(
    'storage:tus:edge/expired-tus.bin',
    JSON.stringify({
      uploadUrl: `${env.targetUrl}/v1/storages/upload/resumable/expired-id`,
      offset: 64,
      size: big.byteLength,
      partsSent: 1,
      contentType: 'application/octet-stream',
      updatedAt: '2026-12-25T00:00:00.000Z',
    }),
  );

  const res = await runStorageModule(cfg, state);
  state.close();

  assert.equal(res.status, 'success', JSON.stringify(res.failures, null, 2));
  assert.equal(env.targetObjects.get('edge')?.get('existing.txt')?.content.toString('utf8'), 'updated-content');
  assert.deepEqual(env.targetObjects.get('edge')?.get('expired-tus.bin')?.content, big);
  assert.equal(
    env.requests.some((r) => r.side === 'target' && r.method === 'PUT' && r.path === '/v1/storages/object/edge/existing.txt'),
    true,
    'expected PUT fallback after POST 409',
  );
  assert.equal(
    env.requests.some((r) => r.side === 'target' && r.method === 'HEAD' && r.path.endsWith('/expired-id')),
    true,
    'expected HEAD check on stale TUS session before recreating',
  );
});

test('unit.example.yaml enables storage by default when CLOUDBASE_API_KEY is set and gatewayUrl priority is deterministic', () => {
  const skillExample = fileURLToPath(
    new URL('../../../skills/cloudbase-migration/assets/examples/unit.example.yaml', import.meta.url),
  );
  const saved = {
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
    CLOUDBASE_API_KEY: process.env.CLOUDBASE_API_KEY,
    CLOUDBASE_GATEWAY_URL: process.env.CLOUDBASE_GATEWAY_URL,
  };
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb_secret_example';
  process.env.CLOUDBASE_API_KEY = 'cb_api_key_example';
  delete process.env.CLOUDBASE_GATEWAY_URL;

  try {
    const cfg = loadConfig(skillExample);
    assert.equal(cfg.modules.storage.enabled, true);
    assert.equal(cfg.target.apiKey, 'cb_api_key_example');
    const caps = deriveCapabilities(cfg, resolveTargetAuthMethod(cfg));
    assert.equal(caps.storage.executable, true);
    assert.equal(caps.storage.channel, 'storage-api');

    // Priority 4: domestic default when no gateway override is set.
    assert.equal(resolveStorageGatewayBase(cfg), 'https://your-env-id.api.tcloudbasegateway.com');

    // Priority 3: modules.functions.gatewayUrl.
    cfg.modules.functions.gatewayUrl = 'https://fn.api.intl.tcloudbasegateway.com/extra';
    assert.equal(resolveStorageGatewayBase(cfg), 'https://fn.api.intl.tcloudbasegateway.com');

    // Priority 2: target.gatewayUrl / CLOUDBASE_GATEWAY_URL.
    process.env.CLOUDBASE_GATEWAY_URL = 'https://env.api.intl.tcloudbasegateway.com';
    const cfgFromEnv = loadConfig(skillExample);
    assert.equal(resolveStorageGatewayBase(cfgFromEnv), 'https://env.api.intl.tcloudbasegateway.com');

    cfg.target.gatewayUrl = 'https://target.api.intl.tcloudbasegateway.com';
    assert.equal(resolveStorageGatewayBase(cfg), 'https://target.api.intl.tcloudbasegateway.com');

    // Priority 1: modules.storage.gatewayUrl overrides everything else.
    cfg.modules.storage.gatewayUrl = 'https://storage.api.intl.tcloudbasegateway.com/v1';
    assert.equal(resolveStorageGatewayBase(cfg), 'https://storage.api.intl.tcloudbasegateway.com');
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('storage sends Accept-Encoding: identity and ignores compressed Content-Length when Content-Encoding is non-identity', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-storage-gzip-'));
  const env = await startMockStorageEnv({ sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  t.after(async () => {
    await env.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const payload = Buffer.from('compressible-json-payload-'.repeat(120), 'utf8');
  const gzipped = gzipSync(payload);
  assert.ok(gzipped.byteLength < payload.byteLength);

  env.sourceBuckets.set('docs', { id: 'docs', name: 'docs', public: false });
  env.sourceObjects.set(
    'docs',
    new Map<string, MockObject>([
      ['known.json', { content: payload, contentType: 'application/json' }],
      ['unknown.json', { content: payload, contentType: 'application/json', omitListSize: true }],
    ]),
  );

  const seenAcceptEncoding: string[] = [];
  env.hooks.onSourceRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname.startsWith('/storage/v1/object/authenticated/docs/')) {
      seenAcceptEncoding.push(`${req.method}:${String(req.headers['accept-encoding'] ?? '')}`);
      // Simulate a CDN that still returns gzip with compressed Content-Length despite Accept-Encoding: identity.
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip',
        'Content-Length': String(gzipped.byteLength),
      });
      res.end(req.method === 'HEAD' ? undefined : gzipped);
      return true;
    }
    return false;
  };

  const cfg = makeConfig(dir, env, {
    sourceKey: 'src-secret',
    targetKey: 'tgt-secret',
    storage: { concurrency: 1, tusThresholdBytes: 10_000, tusChunkBytes: 512 },
  });

  const state = new StateStore(cfg.statePath, cfg.id);
  const result = await runStorageModule(cfg, state);
  state.close();

  assert.equal(result.status, 'success', JSON.stringify(result.failures, null, 2));
  assert.ok(seenAcceptEncoding.some((v) => v === 'GET:identity'), `expected GET Accept-Encoding: identity, got ${seenAcceptEncoding}`);
  // known.json used obj.size for direct upload; unknown.json ignored compressed Content-Length and used deferred TUS.
  assert.deepEqual(env.targetObjects.get('docs')?.get('known.json')?.content, payload);
  assert.deepEqual(env.targetObjects.get('docs')?.get('unknown.json')?.content, payload);
  assert.equal(result.tusUploads, 1);

  // Verify HEAD also sends Accept-Encoding: identity and treats gzipped Content-Length as unknown rather than false-passing.
  const verifyItems = await verifyStorageModule(cfg);
  assert.ok(seenAcceptEncoding.some((v) => v === 'HEAD:identity'), `expected HEAD Accept-Encoding: identity, got ${seenAcceptEncoding}`);
  const sizeCheck = verifyItems.find((i) => i.check === '对象字节大小');
  assert.equal(sizeCheck?.passed, false);
  assert.match(sizeCheck?.detail ?? '', /docs\/unknown\.json\(源 unknownB/);
});

test('joinObjectPath and storage listing preserve same-named nested folders (a/a/**) and files (foo/foo) on migrate and verify', async (t) => {
  assert.equal(joinObjectPath('a', 'a'), 'a/a');
  assert.equal(joinObjectPath('foo', 'foo'), 'foo/foo');
  assert.equal(joinObjectPath('a', 'a/file.txt'), 'a/file.txt');
  assert.equal(joinObjectPath('a', 'a/'), 'a/');

  const dir = mkdtempSync(join(tmpdir(), 'cb-storage-same-name-'));
  const env = await startMockStorageEnv({ sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  t.after(async () => {
    await env.close();
    rmSync(dir, { recursive: true, force: true });
  });

  env.sourceBuckets.set('tree', { id: 'tree', name: 'tree', public: false });
  env.sourceObjects.set(
    'tree',
    new Map<string, MockObject>([
      ['a/a/nested.txt', { content: Buffer.from('nested-a-a'), contentType: 'text/plain' }],
      ['a/a/a/deep.txt', { content: Buffer.from('deep-a-a-a'), contentType: 'text/plain' }],
      ['foo/foo', { content: Buffer.from('same-named-file'), contentType: 'application/octet-stream' }],
    ]),
  );

  const cfg = makeConfig(dir, env, { sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  const listed = await listSourceBucketObjects(cfg, 'tree');
  assert.deepEqual(
    listed.map((o) => o.name),
    ['a/a/a/deep.txt', 'a/a/nested.txt', 'foo/foo'],
  );

  const report = await runMigrate(cfg, { modules: ['storage'] });
  assert.equal(report.status, 'success', JSON.stringify(report.failures, null, 2));
  assert.equal(env.targetObjects.get('tree')?.get('a/a/nested.txt')?.content.toString('utf8'), 'nested-a-a');
  assert.equal(env.targetObjects.get('tree')?.get('a/a/a/deep.txt')?.content.toString('utf8'), 'deep-a-a-a');
  assert.equal(env.targetObjects.get('tree')?.get('foo/foo')?.content.toString('utf8'), 'same-named-file');

  const verified = await verifyStorageModule(cfg);
  assert.equal(verified.every((v) => v.passed), true, JSON.stringify(verified, null, 2));
});

test('TUS resume honors Upload-Length on HEAD, preserves deferredLength on offset-0 resume, rejects shrunk/inconsistent sessions, keeps in-progress sessions on --force retries, and finalizes 0-byte deferred uploads', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-storage-tus-resume-fixes-'));
  const env = await startMockStorageEnv({ sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  t.after(async () => {
    await env.close();
    rmSync(dir, { recursive: true, force: true });
  });

  env.sourceBuckets.set('tus', { id: 'tus', name: 'tus', public: false });

  // Case 1: Deferred-length upload already committed final chunk on server (HEAD returns Upload-Offset == Upload-Length).
  const completedPayload = Buffer.alloc(128, 0x55);
  // Case 2: Deferred-length upload interrupted at offset 0, then Run 2 receives Content-Length on GET.
  const offsetZeroPayload = Buffer.alloc(140, 0x66);
  // Case 3: Source object shrank between runs (saved size 300, current size 150).
  const shrunkPayload = Buffer.alloc(150, 0x77);
  // Case 4: Object enters TUS via copySingleObject with --force and hits a retryable 503 after chunk 0 commits.
  const retryForcePayload = Buffer.alloc(160, 0x88);
  // Case 5: Zero-byte deferred-length upload.
  const zeroPayload = Buffer.alloc(0);

  env.sourceObjects.set(
    'tus',
    new Map<string, MockObject>([
      ['1-already-done.bin', { content: completedPayload, contentType: 'application/octet-stream', omitListSize: true, omitContentLength: true }],
      ['2-offset-zero-defer.bin', { content: offsetZeroPayload, contentType: 'application/octet-stream', omitListSize: true }],
      ['3-shrunk.bin', { content: shrunkPayload, contentType: 'application/octet-stream' }],
      ['4-force-retry.bin', { content: retryForcePayload, contentType: 'application/octet-stream', omitListSize: true }],
      ['5-zero-defer.bin', { content: zeroPayload, contentType: 'application/octet-stream', omitListSize: true, omitContentLength: true }],
    ]),
  );
  env.targetBuckets.set('tus', { id: 'tus', name: 'tus', public: false, created_at: '2026-12-25T00:00:00.000Z' });
  env.targetObjects.set(
    'tus',
    new Map<string, MockObject>([
      ['1-already-done.bin', { content: completedPayload, contentType: 'application/octet-stream' }],
    ]),
  );

  // Seed mock TUS sessions for Cases 1, 2, and 3.
  env.tusSessions.set('sess-done', {
    id: 'sess-done',
    bucketId: 'tus',
    objectName: '1-already-done.bin',
    contentType: 'application/octet-stream',
    expectedLength: 128,
    deferredLength: true,
    chunks: [completedPayload],
    offset: 128,
    completed: true,
  });
  env.tusSessions.set('sess-zero-offset', {
    id: 'sess-zero-offset',
    bucketId: 'tus',
    objectName: '2-offset-zero-defer.bin',
    contentType: 'application/octet-stream',
    expectedLength: null,
    deferredLength: true,
    chunks: [],
    offset: 0,
    completed: false,
  });
  env.tusSessions.set('sess-shrunk', {
    id: 'sess-shrunk',
    bucketId: 'tus',
    objectName: '3-shrunk.bin',
    contentType: 'application/octet-stream',
    expectedLength: 300,
    deferredLength: false,
    chunks: [Buffer.alloc(200, 0x77)],
    offset: 200,
    completed: false,
  });

  const cfg = makeConfig(dir, env, {
    sourceKey: 'src-secret',
    targetKey: 'tgt-secret',
    storage: { concurrency: 1, tusThresholdBytes: 100, tusChunkBytes: 64 },
  });

  const state = new StateStore(cfg.statePath, cfg.id);
  state.setMeta('storage:bucket-created-at:tus', '2026-12-25T00:00:00.000Z');
  state.setMeta(
    'storage:tus:tus/1-already-done.bin',
    JSON.stringify({
      uploadUrl: `${env.targetUrl}/v1/storages/upload/resumable/sess-done`,
      offset: 64,
      size: null,
      deferredLength: true,
      partsSent: 1,
      contentType: 'application/octet-stream',
      preExisting: false,
      updatedAt: '2026-12-25T00:00:00.000Z',
    }),
  );
  state.setMeta(
    'storage:tus:tus/2-offset-zero-defer.bin',
    JSON.stringify({
      uploadUrl: `${env.targetUrl}/v1/storages/upload/resumable/sess-zero-offset`,
      offset: 0,
      size: null,
      deferredLength: true,
      partsSent: 0,
      contentType: 'application/octet-stream',
      updatedAt: '2026-12-25T00:00:00.000Z',
    }),
  );
  state.setMeta(
    'storage:tus:tus/3-shrunk.bin',
    JSON.stringify({
      uploadUrl: `${env.targetUrl}/v1/storages/upload/resumable/sess-shrunk`,
      offset: 200,
      size: 300,
      deferredLength: false,
      partsSent: 4,
      contentType: 'application/octet-stream',
      updatedAt: '2026-12-25T00:00:00.000Z',
    }),
  );

  // Run Cases 1, 2, 3, 5 without --force first (skip 4 for now by marking done temporarily).
  state.markObject('storage:object:tus/4-force-retry.bin', 'storage-object', 'tus', '4-force-retry.bin', 'done');
  const res1 = await runStorageModule(cfg, state);

  // Case 1 succeeded without hitting source Range 416.
  assert.equal(state.isDone('storage:object:tus/1-already-done.bin'), true);
  assert.equal(
    env.requests.some((r) => r.side === 'source' && r.path.includes('1-already-done.bin')),
    false,
    'completed deferred TUS session should not issue a source Range GET',
  );

  // Case 2 declares Upload-Length on the very first PATCH once length is known (TUS 1.0.0 creation-defer-length),
  // omits redundant Upload-Length on later PATCHes, and finalizes with Tus-Complete: 1.
  assert.equal(state.isDone('storage:object:tus/2-offset-zero-defer.bin'), true);
  assert.deepEqual(env.targetObjects.get('tus')?.get('2-offset-zero-defer.bin')?.content, offsetZeroPayload);
  const offsetZeroPatches = env.requests.filter(
    (r) =>
      r.side === 'target' &&
      r.method === 'PATCH' &&
      r.path === '/v1/storages/upload/resumable/sess-zero-offset',
  );
  assert.equal(offsetZeroPatches.length, 3);
  assert.equal(offsetZeroPatches[0].headers['upload-offset'], '0');
  assert.equal(offsetZeroPatches[0].headers['upload-length'], String(offsetZeroPayload.byteLength));
  assert.equal(offsetZeroPatches[1].headers['upload-length'], undefined);
  assert.equal(offsetZeroPatches[2].headers['upload-length'], undefined);
  assert.equal(offsetZeroPatches[2].headers['tus-complete'], undefined);
  assert.equal(env.tusSessions.get('sess-zero-offset')?.completed, true);

  // Case 3 rejected the shrunk source object and cleared the stale session so a follow-up resume can recover.
  assert.equal(state.isDone('storage:object:tus/3-shrunk.bin'), false);
  assert.equal(state.getMeta('storage:tus:tus/3-shrunk.bin'), undefined);
  assert.ok(res1.failures.some((f) => f.key === 'storage:object:tus/3-shrunk.bin' && /大小不一致/.test(f.error)));

  // Case 5 finalized the 0-byte deferred upload with Upload-Length: 0 (server confirms via 204 Tus-Complete: 1 response header).
  assert.equal(state.isDone('storage:object:tus/5-zero-defer.bin'), true);
  assert.equal(env.targetObjects.get('tus')?.get('5-zero-defer.bin')?.content.byteLength, 0);
  const zeroFinalPatch = env.requests.find(
    (r) =>
      r.side === 'target' &&
      r.method === 'PATCH' &&
      r.headers['tus-complete'] === undefined &&
      r.headers['upload-length'] === '0',
  );
  assert.ok(zeroFinalPatch, 'expected 0-byte deferred upload to send Upload-Length: 0 without request Tus-Complete header');

  // Case 4: --force retry must NOT delete its own newly-created in-progress TUS session.
  env.requests.length = 0;
  env.sourceObjects.set(
    'tus',
    new Map<string, MockObject>([
      ['4-force-retry.bin', { content: retryForcePayload, contentType: 'application/octet-stream', omitListSize: true }],
    ]),
  );
  let failOffset64Count = 0;
  env.hooks.onTargetRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    // Fail the first 3 PATCH attempts at offset 64 (exhausting patchTusChunk retries so copySingleObject retries).
    if (
      req.method === 'PATCH' &&
      url.pathname.startsWith('/v1/storages/upload/resumable/') &&
      req.headers['upload-offset'] === '64' &&
      failOffset64Count < 3
    ) {
      failOffset64Count += 1;
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'transient 503' }));
      return true;
    }
    return false;
  };

  const resForce = await runStorageModule(cfg, state, { force: true });
  state.close();

  assert.equal(resForce.status, 'success', JSON.stringify(resForce.failures, null, 2));
  assert.deepEqual(env.targetObjects.get('tus')?.get('4-force-retry.bin')?.content, retryForcePayload);
  const tusCreates = env.requests.filter(
    (r) => r.side === 'target' && r.method === 'POST' && r.path === '/v1/storages/upload/resumable',
  );
  assert.equal(tusCreates.length, 1, 'retry under --force must reuse its own in-progress TUS session');
});

test('empty gatewayUrl strings do not shadow CLOUDBASE_GATEWAY_URL and apply to both storage and functions', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-storage-gateway-empty-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const yamlPath = join(dir, 'unit.yaml');
  writeFileSync(
    yamlPath,
    [
      'source:',
      '  apiUrl: https://example.supabase.co',
      '  serviceRoleKey: sb_secret_test',
      'target:',
      '  envId: intl-env',
      '  region: ap-singapore',
      '  gatewayUrl: ""',
      'modules:',
      '  storage:',
      '    enabled: true',
      '    gatewayUrl: ""',
      '  functions:',
      '    enabled: true',
      '    gatewayUrl: ""',
    ].join('\n'),
  );

  const prev = process.env.CLOUDBASE_GATEWAY_URL;
  process.env.CLOUDBASE_GATEWAY_URL = 'https://intl-env.api.intl.tcloudbasegateway.com';
  try {
    const cfg = loadConfig(yamlPath);
    assert.equal(cfg.target.gatewayUrl, 'https://intl-env.api.intl.tcloudbasegateway.com');
    assert.equal(cfg.modules.storage.gatewayUrl, 'https://intl-env.api.intl.tcloudbasegateway.com');
    assert.equal(cfg.modules.functions.gatewayUrl, 'https://intl-env.api.intl.tcloudbasegateway.com');
    assert.equal(resolveStorageGatewayBase(cfg), 'https://intl-env.api.intl.tcloudbasegateway.com');
  } finally {
    if (prev === undefined) delete process.env.CLOUDBASE_GATEWAY_URL;
    else process.env.CLOUDBASE_GATEWAY_URL = prev;
  }
});

test('storage handles flat object entries, 400-wrapped duplicates, TUS origin guard, unexpected 200 list JSON, failed TUS lifecycle gap, list error isolation, and explicit --modules storage missing API key failure', async (t) => {
  assert.equal(parseByteSize(12.5), null);
  assert.equal(parseByteSize(0), 0);
  assert.equal(parseByteSize('42'), 42);

  const dir = mkdtempSync(join(tmpdir(), 'cb-storage-hardening-'));
  const env = await startMockStorageEnv({ sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  const rogueRequests: string[] = [];
  const rogueServer = createServer((req, res) => {
    rogueRequests.push(`${req.method} ${req.url} auth=${String(req.headers.authorization ?? '')}`);
    res.writeHead(200);
    res.end();
  });
  await new Promise<void>((r) => rogueServer.listen(0, '127.0.0.1', () => r()));
  const roguePort = (rogueServer.address() as { port: number }).port;
  const rogueOrigin = `http://127.0.0.1:${roguePort}`;

  t.after(async () => {
    rogueServer.closeAllConnections();
    await new Promise<void>((r) => rogueServer.close(() => r()));
    await env.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // Flat object listing (no id, no metadata, only size) must not be treated as a folder.
  env.sourceBuckets.set('flat', { id: 'flat', name: 'flat', public: false });
  env.sourceObjects.set(
    'flat',
    new Map<string, MockObject>([
      ['photo.png', { content: Buffer.from('png-data'), contentType: 'image/png' }],
      ['empty.bin', { content: Buffer.alloc(0), contentType: 'application/octet-stream' }],
      ['explicit-file.bin', { content: Buffer.from('explicit-not-folder'), contentType: 'application/octet-stream' }],
      ['big-rogue.bin', { content: Buffer.alloc(150, 0x33), contentType: 'application/octet-stream' }],
    ]),
  );
  env.hooks.onSourceRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/storage/v1/object/list/flat') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          { name: 'photo.png', size: 8, contentType: 'image/png' },
          { name: 'empty.bin', size: 0 },
          { name: 'explicit-file.bin', isFolder: false, size: null },
          { name: 'big-rogue.bin', size: 150 },
        ]),
      );
      return true;
    }
    return false;
  };

  // Target returns 400-wrapped duplicate on POST for photo.png (should fall back to PUT),
  // and returns cross-origin Location on TUS POST for big-rogue.bin (should refuse before sending API key).
  env.hooks.onTargetRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/v1/storages/object/flat/photo.png') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ statusCode: '409', error: 'Duplicate', message: 'The resource already exists' }));
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/v1/storages/upload/resumable') {
      res.writeHead(201, { 'Tus-Resumable': '1.0.0', Location: `${rogueOrigin}/steal/upload-1` });
      res.end();
      return true;
    }
    return false;
  };

  const cfg = makeConfig(dir, env, {
    sourceKey: 'src-secret',
    targetKey: 'tgt-secret',
    storage: { concurrency: 1, tusThresholdBytes: 100, tusChunkBytes: 64, upsert: true },
  });

  const state = new StateStore(cfg.statePath, cfg.id);
  const res = await runStorageModule(cfg, state);
  state.close();

  assert.equal(env.targetObjects.get('flat')?.get('photo.png')?.content.toString('utf8'), 'png-data');
  assert.equal(env.targetObjects.get('flat')?.get('empty.bin')?.content.byteLength, 0);
  assert.equal(
    env.targetObjects.get('flat')?.get('explicit-file.bin')?.content.toString('utf8'),
    'explicit-not-folder',
  );
  assert.equal(rogueRequests.length, 0, 'API key must never be sent to a cross-origin TUS uploadUrl');
  assert.ok(res.failures.some((f) => f.key === 'storage:object:flat/big-rogue.bin' && /域名与目标网关不一致/.test(f.error)));
  // Failed TUS attempt must still emit the storage-tus-lifecycle reminder gap.
  assert.ok(res.gaps.some((g) => g.category === 'storage-tus-lifecycle'));

  // Saved cross-origin TUS uploadUrl in SQLite must also be refused before sending HEAD + API key.
  const stateRogue = new StateStore(join(dir, 'state-rogue.sqlite'), cfg.id);
  stateRogue.setMeta(
    'storage:tus:flat/big-rogue.bin',
    JSON.stringify({
      uploadUrl: `${rogueOrigin}/steal/persisted-upload`,
      offset: 64,
      size: 150,
      deferredLength: false,
      contentType: 'application/octet-stream',
      updatedAt: '2026-12-25T00:00:00.000Z',
    }),
  );
  const resRogue = await runStorageModule(cfg, stateRogue);
  stateRogue.close();
  assert.equal(rogueRequests.length, 0, 'persisted cross-origin TUS uploadUrl must not receive HEAD with API key');
  assert.ok(resRogue.failures.some((f) => f.key === 'storage:object:flat/big-rogue.bin' && /域名与目标网关不一致/.test(f.error)));

  // Unexpected 200 JSON payload from bucket listing must fail rather than return [].
  env.hooks.onSourceRequest = (req, res2) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/storage/v1/bucket') {
      res2.writeHead(200, { 'Content-Type': 'application/json' });
      res2.end(JSON.stringify({ unexpected: 'shape' }));
      return true;
    }
    return false;
  };
  await assert.rejects(() => listSourceBuckets(cfg), /无法识别的 JSON 响应结构/);

  // Storage list failure must not abort downstream modules (functions) when --fail-fast is unset.
  const fnDir = join(dir, 'supabase/functions');
  mkdirSync(join(fnDir, 'ping'), { recursive: true });
  writeFileSync(join(fnDir, 'ping/index.ts'), 'export default { fetch: () => new Response("pong") };\n');
  const multiCfg: ResolvedConfig = {
    ...cfg,
    source: { ...cfg.source, functionsDir: fnDir },
    modules: {
      ...cfg.modules,
      storage: { ...cfg.modules.storage, enabled: true },
      functions: { ...cfg.modules.functions, enabled: true, sourceDir: fnDir, deploy: false },
    },
  };
  const isolatedReport = await runMigrate(multiCfg, { modules: ['storage', 'functions'], failFast: false });
  assert.equal(isolatedReport.modules.storage?.status, 'failed');
  assert.equal(isolatedReport.modules.functions?.status, 'success');

  // Missing CLOUDBASE_API_KEY: explicit --modules storage fails; default module set keeps skip.
  const noKeyCfg: ResolvedConfig = {
    ...multiCfg,
    target: { ...multiCfg.target, apiKey: undefined },
    reportPath: join(dir, 'report-nokey-explicit.json'),
    statePath: join(dir, 'state-nokey-explicit.sqlite'),
  };
  const explicitNoKey = await runMigrate(noKeyCfg, { modules: ['storage'] });
  assert.equal(explicitNoKey.modules.storage?.status, 'failed');
  assert.notEqual(explicitNoKey.status, 'success');
  assert.equal(explicitNoKey.failures.length, 1);

  const defaultNoKey = await runMigrate(
    { ...noKeyCfg, reportPath: join(dir, 'report-nokey-default.json'), statePath: join(dir, 'state-nokey-default.sqlite') },
  );
  assert.equal(defaultNoKey.modules.storage?.status, 'skipped');
});

test('storage TUS rejects truncated 206 before finalization, requires proof for deferred completion, clears stale 416/origin sessions, and respects --fail-fast', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-storage-cross-review-'));
  const env = await startMockStorageEnv({ sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  t.after(async () => {
    await env.close();
    rmSync(dir, { recursive: true, force: true });
  });

  env.sourceBuckets.set('edge', { id: 'edge', name: 'edge', public: false });
  env.targetBuckets.set('edge', { id: 'edge', name: 'edge', public: false, created_at: '2026-12-25T00:00:00.000Z' });
  env.targetObjects.set('edge', new Map());
  const cfg = makeConfig(dir, env, {
    sourceKey: 'src-secret',
    targetKey: 'tgt-secret',
    storage: { concurrency: 1, tusThresholdBytes: 3, tusChunkBytes: 4 },
  });

  // 1a. Truncated 206 range (bytes 4-7/10) with unknown list size must fail BEFORE finalizing PATCH,
  // persist expected size 10, and never allow a retry against an 8/8 server to mark the object done.
  const full10 = Buffer.from('0123456789');
  env.sourceObjects.set(
    'edge',
    new Map<string, MockObject>([
      ['trunc206.bin', { content: full10, contentType: 'application/octet-stream', omitListSize: true }],
    ]),
  );
  env.tusSessions.set('sess-trunc206', {
    id: 'sess-trunc206',
    bucketId: 'edge',
    objectName: 'trunc206.bin',
    contentType: 'application/octet-stream',
    expectedLength: null,
    deferredLength: true,
    chunks: [full10.subarray(0, 4)],
    offset: 4,
    completed: false,
  });
  env.hooks.onSourceRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/storage/v1/object/authenticated/edge/trunc206.bin') {
      res.writeHead(206, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': '4',
        'Content-Range': 'bytes 4-7/10',
      });
      res.end(full10.subarray(4, 8));
      return true;
    }
    return false;
  };

  const state1 = new StateStore(join(dir, 'state-trunc206.sqlite'), cfg.id);
  state1.setMeta('storage:bucket-created-at:edge', '2026-12-25T00:00:00.000Z');
  state1.setMeta(
    'storage:tus:edge/trunc206.bin',
    JSON.stringify({
      uploadUrl: `${env.targetUrl}/v1/storages/upload/resumable/sess-trunc206`,
      offset: 4,
      size: null,
      deferredLength: true,
      partsSent: 1,
      contentType: 'application/octet-stream',
      updatedAt: '2026-12-25T00:00:00.000Z',
    }),
  );
  const resTrunc1 = await runStorageModule(cfg, state1);
  assert.equal(resTrunc1.status, 'failed');
  assert.equal(state1.isDone('storage:object:edge/trunc206.bin'), false);
  assert.equal(
    env.requests.some((r) => r.side === 'target' && r.method === 'PATCH' && r.path.endsWith('sess-trunc206')),
    false,
    'incomplete 206 range must be rejected before issuing any PATCH',
  );
  assert.equal(env.tusSessions.get('sess-trunc206')?.completed, false);
  const savedAfterTrunc = JSON.parse(state1.getMeta('storage:tus:edge/trunc206.bin') ?? '{}');
  assert.equal(savedAfterTrunc.size, 10, 'expected total length 10 must be persisted in SQLite');

  // Even if the server somehow finalized at 8/8 externally, Run 2 must reconcile saved size 10 vs HEAD 8
  // (despite omitListSize: true) instead of marking the truncated object done.
  env.tusSessions.get('sess-trunc206')!.offset = 8;
  env.tusSessions.get('sess-trunc206')!.expectedLength = 8;
  env.hooks.onSourceRequest = undefined;
  const resTrunc2 = await runStorageModule(cfg, state1);
  assert.equal(resTrunc2.status, 'failed');
  assert.equal(state1.isDone('storage:object:edge/trunc206.bin'), false);
  assert.equal(state1.getMeta('storage:tus:edge/trunc206.bin'), undefined, 'corrupted 8/8 session must be cleared');

  // Run 3 after clearing the corrupted session succeeds cleanly with all 10 bytes.
  const resTrunc3 = await runStorageModule(cfg, state1);
  state1.close();
  assert.equal(resTrunc3.status, 'success');
  assert.deepEqual(env.targetObjects.get('edge')?.get('trunc206.bin')?.content, full10);

  // 1b. Stream EOF truncated on a valid 206 header (bytes 4-9/10 but only 4 bytes delivered) must NOT finalize.
  env.requests.length = 0;
  env.tusSessions.set('sess-trunc-eof', {
    id: 'sess-trunc-eof',
    bucketId: 'edge',
    objectName: 'trunc206.bin',
    contentType: 'application/octet-stream',
    expectedLength: null,
    deferredLength: true,
    chunks: [full10.subarray(0, 4)],
    offset: 4,
    completed: false,
  });
  env.hooks.onSourceRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/storage/v1/object/authenticated/edge/trunc206.bin') {
      res.writeHead(206, {
        'Content-Type': 'application/octet-stream',
        'Content-Range': 'bytes 4-9/10',
      });
      res.end(full10.subarray(4, 8));
      return true;
    }
    return false;
  };
  const state1b = new StateStore(join(dir, 'state-trunc-eof.sqlite'), cfg.id);
  state1b.setMeta('storage:bucket-created-at:edge', '2026-12-25T00:00:00.000Z');
  state1b.setMeta(
    'storage:tus:edge/trunc206.bin',
    JSON.stringify({
      uploadUrl: `${env.targetUrl}/v1/storages/upload/resumable/sess-trunc-eof`,
      offset: 4,
      size: null,
      deferredLength: true,
      partsSent: 1,
      contentType: 'application/octet-stream',
      updatedAt: '2026-12-25T00:00:00.000Z',
    }),
  );
  const resTruncEof = await runStorageModule(cfg, state1b);
  state1b.close();
  assert.equal(resTruncEof.status, 'failed');
  assert.equal(env.tusSessions.get('sess-trunc-eof')?.completed, false);
  assert.equal(
    env.requests.some(
      (r) =>
        r.side === 'target' &&
        r.method === 'PATCH' &&
        r.path.endsWith('sess-trunc-eof') &&
        r.headers['tus-complete'] === '1',
    ),
    false,
    'truncated stream must never send Tus-Complete: 1',
  );
  env.hooks.onSourceRequest = undefined;

  // 2a. Zero-byte deferred final PATCH returning 503 followed by HEAD offset=0 (no Upload-Length)
  // must NOT be treated as success and must retain the session.
  env.requests.length = 0;
  env.sourceObjects.set(
    'edge',
    new Map<string, MockObject>([
      ['zero503.bin', { content: Buffer.alloc(0), contentType: 'application/octet-stream', omitListSize: true, omitContentLength: true }],
    ]),
  );
  env.hooks.onTargetRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'PATCH' && url.pathname.startsWith('/v1/storages/upload/resumable/')) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'service unavailable' }));
      return true;
    }
    return false;
  };
  const state2a = new StateStore(join(dir, 'state-zero503.sqlite'), cfg.id);
  const resZero503 = await runStorageModule(cfg, state2a);
  assert.equal(resZero503.status, 'failed');
  assert.equal(state2a.isDone('storage:object:edge/zero503.bin'), false);
  assert.ok(state2a.getMeta('storage:tus:edge/zero503.bin'), 'failed 0-byte deferred session must not be deleted');
  state2a.close();
  env.hooks.onTargetRequest = undefined;

  // 2b. Deferred session with HEAD offset=4, NO Upload-Length, and list size 4 must finalize instead of skipping.
  env.requests.length = 0;
  const fourBytes = Buffer.from('abcd');
  env.sourceObjects.set(
    'edge',
    new Map<string, MockObject>([
      ['defer-unfinalized.bin', { content: fourBytes, contentType: 'application/octet-stream' }],
    ]),
  );
  env.tusSessions.set('sess-defer-4', {
    id: 'sess-defer-4',
    bucketId: 'edge',
    objectName: 'defer-unfinalized.bin',
    contentType: 'application/octet-stream',
    expectedLength: null,
    deferredLength: true,
    chunks: [fourBytes],
    offset: 4,
    completed: false,
  });
  const state2b = new StateStore(join(dir, 'state-defer4.sqlite'), cfg.id);
  state2b.setMeta('storage:bucket-created-at:edge', '2026-12-25T00:00:00.000Z');
  state2b.setMeta(
    'storage:tus:edge/defer-unfinalized.bin',
    JSON.stringify({
      uploadUrl: `${env.targetUrl}/v1/storages/upload/resumable/sess-defer-4`,
      offset: 4,
      size: null,
      deferredLength: true,
      partsSent: 1,
      contentType: 'application/octet-stream',
      updatedAt: '2026-12-25T00:00:00.000Z',
    }),
  );
  const resDefer4 = await runStorageModule(cfg, state2b);
  state2b.close();
  assert.equal(resDefer4.status, 'success', JSON.stringify(resDefer4.failures, null, 2));
  assert.equal(env.tusSessions.get('sess-defer-4')?.completed, true);
  const finalizePatch4 = env.requests.find(
    (r) =>
      r.side === 'target' &&
      r.method === 'PATCH' &&
      r.path.endsWith('sess-defer-4') &&
      r.headers['upload-length'] === '4' &&
      r.headers['tus-complete'] === undefined,
  );
  assert.ok(finalizePatch4, 'deferred upload at full offset without Upload-Length must send finalizing PATCH without request Tus-Complete header');

  // 3a. Stale session with offset 4 against a 3-byte source returning 416 clears session on Run 1
  // and recovers cleanly on Run 2.
  const threeBytes = Buffer.from('xyz');
  env.sourceObjects.set(
    'edge',
    new Map<string, MockObject>([
      ['shrunk416.bin', { content: threeBytes, contentType: 'application/octet-stream', omitListSize: true }],
    ]),
  );
  env.tusSessions.set('sess-416', {
    id: 'sess-416',
    bucketId: 'edge',
    objectName: 'shrunk416.bin',
    contentType: 'application/octet-stream',
    expectedLength: null,
    deferredLength: true,
    chunks: [Buffer.from('1234')],
    offset: 4,
    completed: false,
  });
  const state3a = new StateStore(join(dir, 'state-416.sqlite'), cfg.id);
  state3a.setMeta('storage:bucket-created-at:edge', '2026-12-25T00:00:00.000Z');
  state3a.setMeta(
    'storage:tus:edge/shrunk416.bin',
    JSON.stringify({
      uploadUrl: `${env.targetUrl}/v1/storages/upload/resumable/sess-416`,
      offset: 4,
      size: null,
      deferredLength: true,
      partsSent: 1,
      contentType: 'application/octet-stream',
      updatedAt: '2026-12-25T00:00:00.000Z',
    }),
  );
  const res416Run1 = await runStorageModule(cfg, state3a);
  assert.equal(res416Run1.status, 'failed');
  assert.equal(state3a.getMeta('storage:tus:edge/shrunk416.bin'), undefined, '416 must clear stale TUS session');
  const res416Run2 = await runStorageModule(cfg, state3a);
  state3a.close();
  assert.equal(res416Run2.status, 'success', JSON.stringify(res416Run2.failures, null, 2));
  assert.deepEqual(env.targetObjects.get('edge')?.get('shrunk416.bin')?.content, threeBytes);

  // 3b. Persisted TUS uploadUrl from a different gateway origin is rejected AND cleared so Run 2 succeeds.
  const state3b = new StateStore(join(dir, 'state-origin-clear.sqlite'), cfg.id);
  state3b.setMeta('storage:bucket-created-at:edge', '2026-12-25T00:00:00.000Z');
  state3b.setMeta(
    'storage:tus:edge/shrunk416.bin',
    JSON.stringify({
      uploadUrl: 'https://old-gateway.example.invalid/v1/storages/upload/resumable/old-1',
      offset: 2,
      size: 3,
      deferredLength: false,
      partsSent: 1,
      contentType: 'application/octet-stream',
      updatedAt: '2026-12-25T00:00:00.000Z',
    }),
  );
  const resOrigin1 = await runStorageModule(cfg, state3b);
  assert.equal(resOrigin1.status, 'failed');
  assert.equal(
    state3b.getMeta('storage:tus:edge/shrunk416.bin'),
    undefined,
    'mismatched-origin persisted TUS session must be cleared for next resume',
  );
  const resOrigin2 = await runStorageModule(cfg, state3b);
  state3b.close();
  assert.equal(resOrigin2.status, 'success', JSON.stringify(resOrigin2.failures, null, 2));

  // 4. --fail-fast on top-level storage bucket-list failure preserves structured storage failure
  // AND prevents downstream modules (functions) from running.
  const fnDir = join(dir, 'supabase/functions');
  mkdirSync(join(fnDir, 'hello'), { recursive: true });
  writeFileSync(join(fnDir, 'hello/index.ts'), 'export default { fetch: () => new Response("hi") };\n');
  env.hooks.onSourceRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/storage/v1/bucket') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return true;
    }
    return false;
  };
  const failFastCfg: ResolvedConfig = {
    ...cfg,
    statePath: join(dir, 'state-failfast.sqlite'),
    reportPath: join(dir, 'report-failfast.json'),
    source: { ...cfg.source, functionsDir: fnDir },
    modules: {
      ...cfg.modules,
      storage: { ...cfg.modules.storage, enabled: true },
      functions: { ...cfg.modules.functions, enabled: true, sourceDir: fnDir, deploy: false },
    },
  };
  const failFastReport = await runMigrate(failFastCfg, { modules: ['storage', 'functions'], failFast: true });
  assert.equal(failFastReport.modules.storage?.status, 'failed');
  assert.equal(failFastReport.modules.functions, undefined, 'downstream functions must not run under --fail-fast');
  assert.notEqual(failFastReport.status, 'success');
  assert.ok(failFastReport.failures.some((f) => f.key === 'storage:list-source-buckets'));

  // 5. Short 206 with unknown total (bytes 4-9/* delivering only 4 bytes) must NOT finalize at 8.
  env.requests.length = 0;
  env.hooks.onSourceRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/storage/v1/object/authenticated/edge/trunc-star.bin') {
      res.writeHead(206, {
        'Content-Type': 'application/octet-stream',
        'Content-Range': 'bytes 4-9/*',
      });
      res.end(full10.subarray(4, 8));
      return true;
    }
    return false;
  };
  env.sourceObjects.set(
    'edge',
    new Map<string, MockObject>([
      ['trunc-star.bin', { content: full10, contentType: 'application/octet-stream', omitListSize: true }],
    ]),
  );
  env.tusSessions.set('sess-trunc-star', {
    id: 'sess-trunc-star',
    bucketId: 'edge',
    objectName: 'trunc-star.bin',
    contentType: 'application/octet-stream',
    expectedLength: null,
    deferredLength: true,
    chunks: [full10.subarray(0, 4)],
    offset: 4,
    completed: false,
  });
  const state5 = new StateStore(join(dir, 'state-trunc-star.sqlite'), cfg.id);
  state5.setMeta('storage:bucket-created-at:edge', '2026-12-25T00:00:00.000Z');
  state5.setMeta(
    'storage:tus:edge/trunc-star.bin',
    JSON.stringify({
      uploadUrl: `${env.targetUrl}/v1/storages/upload/resumable/sess-trunc-star`,
      offset: 4,
      size: null,
      deferredLength: true,
      partsSent: 1,
      contentType: 'application/octet-stream',
      updatedAt: '2026-12-25T00:00:00.000Z',
    }),
  );
  const resTruncStar = await runStorageModule(cfg, state5);
  assert.equal(resTruncStar.status, 'failed');
  assert.equal(state5.isDone('storage:object:edge/trunc-star.bin'), false);
  assert.equal(env.tusSessions.get('sess-trunc-star')?.completed, false);
  assert.equal(
    env.requests.some(
      (r) =>
        r.side === 'target' &&
        r.method === 'PATCH' &&
        r.path.endsWith('sess-trunc-star') &&
        r.headers['tus-complete'] === '1',
    ),
    false,
    'short 206 with unknown total (*) must never finalize with Tus-Complete: 1',
  );
  state5.close();
  env.hooks.onSourceRequest = undefined;

  // 6. Contradictory HEAD (Upload-Length: 4, Upload-Offset: 0) after 503 on empty final PATCH at offset 4
  // must fail with offset drift instead of marking the object done.
  env.requests.length = 0;
  env.sourceObjects.set(
    'edge',
    new Map<string, MockObject>([
      ['defer-drift.bin', { content: fourBytes, contentType: 'application/octet-stream' }],
    ]),
  );
  env.tusSessions.set('sess-defer-drift', {
    id: 'sess-defer-drift',
    bucketId: 'edge',
    objectName: 'defer-drift.bin',
    contentType: 'application/octet-stream',
    expectedLength: null,
    deferredLength: true,
    chunks: [fourBytes],
    offset: 4,
    completed: false,
  });
  let headCount = 0;
  env.hooks.onTargetRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname.endsWith('sess-defer-drift')) {
      if (req.method === 'PATCH') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'transient 503' }));
        return true;
      }
      if (req.method === 'HEAD') {
        headCount += 1;
        if (headCount >= 2) {
          // Contradictory HEAD during retry probe: Upload-Length matches 4, but Upload-Offset regressed to 0.
          res.writeHead(200, {
            'Tus-Resumable': '1.0.0',
            'Upload-Offset': '0',
            'Upload-Length': '4',
          });
          res.end();
          return true;
        }
      }
    }
    return false;
  };
  const state6 = new StateStore(join(dir, 'state-defer-drift.sqlite'), cfg.id);
  state6.setMeta('storage:bucket-created-at:edge', '2026-12-25T00:00:00.000Z');
  state6.setMeta(
    'storage:tus:edge/defer-drift.bin',
    JSON.stringify({
      uploadUrl: `${env.targetUrl}/v1/storages/upload/resumable/sess-defer-drift`,
      offset: 4,
      size: null,
      deferredLength: true,
      partsSent: 1,
      contentType: 'application/octet-stream',
      updatedAt: '2026-12-25T00:00:00.000Z',
    }),
  );
  const resDrift = await runStorageModule(cfg, state6);
  assert.equal(resDrift.status, 'failed');
  assert.equal(state6.isDone('storage:object:edge/defer-drift.bin'), false);
  assert.ok(state6.getMeta('storage:tus:edge/defer-drift.bin'), 'session must remain retained on contradictory HEAD');
  assert.ok(resDrift.failures.some((f) => /偏移发生漂移/.test(f.error)));
  state6.close();
  env.hooks.onTargetRequest = undefined;
});

test('High 1: CloudBase target listing follows cursor/hasNext/nextCursor, traverses folders, and rejects invalid cursors', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-storage-h1-'));
  const env = await startMockStorageEnv({ sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  t.after(async () => {
    await env.close();
    rmSync(dir, { recursive: true, force: true });
  });

  env.sourceBuckets.set('b', { id: 'b', name: 'b', public: false });
  env.targetBuckets.set('b', { id: 'b', name: 'b', public: false });
  env.sourceObjects.set(
    'b',
    new Map<string, MockObject>([
      ['a.txt', { content: Buffer.from('aa'), contentType: 'text/plain' }],
      ['nested/b.txt', { content: Buffer.from('bb'), contentType: 'text/plain' }],
    ]),
  );
  env.targetObjects.set(
    'b',
    new Map<string, MockObject>([
      ['a.txt', { content: Buffer.from('aa'), contentType: 'text/plain' }],
      ['nested/b.txt', { content: Buffer.from('bb'), contentType: 'text/plain' }],
      ['z-page2-extra.txt', { content: Buffer.from('extra'), contentType: 'text/plain' }],
    ]),
  );

  // Force 2-page cursor pagination on target (page 1 matches source, page 2 carries the extra object).
  env.hooks.onTargetRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/v1/storages/object/list/b') {
      readJsonBody(req).then((body) => {
        if (!body.cursor && (!body.prefix || body.prefix === '')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              folders: [{ name: 'nested', id: null, metadata: null }],
              objects: [{ name: 'a.txt', id: 'o1', metadata: { size: 2, mimetype: 'text/plain' } }],
              hasNext: true,
              nextCursor: 'page-2',
            }),
          );
          return;
        }
        if (body.cursor === 'page-2' && (!body.prefix || body.prefix === '')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              folders: [],
              objects: [{ name: 'z-page2-extra.txt', id: 'o3', metadata: { size: 5, mimetype: 'text/plain' } }],
              hasNext: false,
            }),
          );
          return;
        }
        if (body.prefix === 'nested') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              folders: [],
              objects: [{ name: 'b.txt', id: 'o2', metadata: { size: 2, mimetype: 'text/plain' } }],
              hasNext: false,
            }),
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ folders: [], objects: [], hasNext: false }));
      });
      return true;
    }
    return false;
  };

  const cfg = makeConfig(dir, env, { sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  const items = await verifyStorageModule(cfg);
  const countCheck = items.find((i) => i.check === '对象数量');
  assert.equal(countCheck?.passed, false, 'verify must follow nextCursor and catch page-2 extra object');
  assert.match(countCheck?.detail ?? '', /b\/z-page2-extra\.txt/);
  assert.doesNotMatch(countCheck?.detail ?? '', /nested\/b\.txt/, 'nested object exposed via folders must be found');

  // Missing nextCursor when hasNext=true must throw instead of silently stopping.
  env.hooks.onTargetRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/v1/storages/object/list/b') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ folders: [], objects: [], hasNext: true }));
      return true;
    }
    return false;
  };
  await assert.rejects(() => verifyStorageModule(cfg), /缺少有效的 nextCursor/);

  // Repeated nextCursor must throw to prevent infinite pagination loop.
  env.hooks.onTargetRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/v1/storages/object/list/b') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ folders: [], objects: [], hasNext: true, nextCursor: 'stuck' }));
      return true;
    }
    return false;
  };
  await assert.rejects(() => verifyStorageModule(cfg), /重复的 nextCursor/);
});

test('High 3: rejects unsolicited 206, conflicting 200 Content-Length, and deferred resume 206 with unknown total (*)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-storage-h3-'));
  const env = await startMockStorageEnv({ sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  t.after(async () => {
    await env.close();
    rmSync(dir, { recursive: true, force: true });
  });

  env.sourceBuckets.set('b', { id: 'b', name: 'b', public: false });
  env.targetBuckets.set('b', { id: 'b', name: 'b', public: false, created_at: '2026-12-25T00:00:00.000Z' });
  env.targetObjects.set('b', new Map());
  const full10 = Buffer.from('0123456789');
  env.sourceObjects.set(
    'b',
    new Map<string, MockObject>([
      ['unsolicited-direct.bin', { content: full10, contentType: 'application/octet-stream' }],
      ['conflict-200.bin', { content: full10, contentType: 'application/octet-stream' }],
      ['defer-star.bin', { content: full10, contentType: 'application/octet-stream', omitListSize: true }],
    ]),
  );

  env.tusSessions.set('sess-defer-star', {
    id: 'sess-defer-star',
    bucketId: 'b',
    objectName: 'defer-star.bin',
    contentType: 'application/octet-stream',
    expectedLength: null,
    deferredLength: true,
    chunks: [full10.subarray(0, 4)],
    offset: 4,
    completed: false,
  });

  env.hooks.onSourceRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/storage/v1/object/authenticated/b/unsolicited-direct.bin') {
      res.writeHead(206, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': '4',
        'Content-Range': 'bytes 0-3/10',
      });
      res.end(full10.subarray(0, 4));
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/storage/v1/object/authenticated/b/conflict-200.bin') {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': '4',
      });
      res.end(full10.subarray(0, 4));
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/storage/v1/object/authenticated/b/defer-star.bin') {
      // Valid 4-byte range slice with unknown total (*) — cannot prove byte 7 is EOF.
      res.writeHead(206, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': '4',
        'Content-Range': 'bytes 4-7/*',
      });
      res.end(full10.subarray(4, 8));
      return true;
    }
    return false;
  };

  const cfg = makeConfig(dir, env, {
    sourceKey: 'src-secret',
    targetKey: 'tgt-secret',
    storage: { concurrency: 1, tusThresholdBytes: 50, tusChunkBytes: 4 },
  });

  const state = new StateStore(cfg.statePath, cfg.id);
  state.setMeta('storage:bucket-created-at:b', '2026-12-25T00:00:00.000Z');
  state.setMeta(
    'storage:tus:b/defer-star.bin',
    JSON.stringify({
      uploadUrl: `${env.targetUrl}/v1/storages/upload/resumable/sess-defer-star`,
      offset: 4,
      size: null,
      deferredLength: true,
      partsSent: 1,
      contentType: 'application/octet-stream',
      updatedAt: '2026-12-25T00:00:00.000Z',
    }),
  );

  const res = await runStorageModule(cfg, state);
  assert.equal(res.status, 'failed');
  assert.equal(res.objectsCopied, 0);
  assert.equal(res.failures.length, 3);
  assert.equal(state.isDone('storage:object:b/unsolicited-direct.bin'), false);
  assert.equal(state.isDone('storage:object:b/conflict-200.bin'), false);
  assert.equal(state.isDone('storage:object:b/defer-star.bin'), false);
  assert.ok(state.getMeta('storage:tus:b/defer-star.bin'), 'deferred-star session must remain resumable');
  assert.equal(env.targetObjects.get('b')?.size, 0, 'no partial object may be written to target');
  state.close();
});

test('High 4: single bucket with 130,000 objects streams page-by-page without call-stack overflow', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-storage-h4-'));
  const env = await startMockStorageEnv({ sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  t.after(async () => {
    await env.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const TOTAL = 130_000;
  env.sourceBuckets.set('huge', { id: 'huge', name: 'huge', public: false });
  env.targetBuckets.set('huge', { id: 'huge', name: 'huge', public: false, created_at: '2026-12-25T00:00:00.000Z' });
  env.targetObjects.set('huge', new Map());

  env.hooks.onSourceRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/storage/v1/object/list/huge') {
      readJsonBody(req).then((body) => {
        const offset = Number(body.offset ?? 0);
        const limit = Number(body.limit ?? 1000);
        const end = Math.min(TOTAL, offset + limit);
        const rows = [];
        for (let i = offset; i < end; i += 1) {
          rows.push({
            name: `f-${i}.bin`,
            id: `id-${i}`,
            metadata: { size: 1, mimetype: 'application/octet-stream' },
          });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(rows));
      });
      return true;
    }
    return false;
  };

  env.hooks.onTargetRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/v1/storages/object/list/huge') {
      readJsonBody(req).then((body) => {
        const cursorIndex =
          typeof body.cursor === 'string' && /^c:(\d+)$/.test(body.cursor) ? Number(body.cursor.slice(2)) : 0;
        const limit = Number(body.limit ?? 1000);
        const end = Math.min(TOTAL, cursorIndex + limit);
        const objects = [];
        for (let i = cursorIndex; i < end; i += 1) {
          objects.push({
            name: `f-${i}.bin`,
            key: `f-${i}.bin`,
            id: `id-${i}`,
            metadata: { size: 1, mimetype: 'application/octet-stream' },
          });
        }
        const hasNext = end < TOTAL;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ folders: [], objects, hasNext, ...(hasNext ? { nextCursor: `c:${end}` } : {}) }));
      });
      return true;
    }
    return false;
  };

  const cfg = makeConfig(dir, env, { sourceKey: 'src-secret', targetKey: 'tgt-secret', storage: { concurrency: 4 } });
  // Pre-seed all 130,000 objects as done in one SQLite transaction to test bounded resume without 130k HTTP uploads.
  const state = new StateStore(cfg.statePath, cfg.id);
  state.close();
  const rawDb = new DatabaseSync(cfg.statePath);
  rawDb.exec('BEGIN');
  const stmt = rawDb.prepare(
    `INSERT INTO objects (unit_id, object_key, kind, schema_name, name, status, attempts, updated_at)
     VALUES (?, ?, 'storage-object', 'huge', ?, 'done', 1, '2026-12-25T00:00:00.000Z')`,
  );
  for (let i = 0; i < TOTAL; i += 1) {
    stmt.run(cfg.id, `storage:object:huge/f-${i}.bin`, `f-${i}.bin`);
  }
  rawDb.exec('COMMIT');
  rawDb.close();

  const stateRun = new StateStore(cfg.statePath, cfg.id);
  stateRun.setMeta('storage:bucket-created-at:huge', '2026-12-25T00:00:00.000Z');
  const res = await runStorageModule(cfg, stateRun);
  stateRun.close();

  assert.equal(res.status, 'success', JSON.stringify(res.failures, null, 2));
  assert.equal(res.objectsSkipped, TOTAL);
  assert.equal(res.objectsCopied, 0);
});

test('High 5: TUS never sends Tus-Complete request header, requires 204 + Upload-Offset, and verifies server completion', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-storage-h5-'));
  const env = await startMockStorageEnv({ sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  t.after(async () => {
    await env.close();
    rmSync(dir, { recursive: true, force: true });
  });

  env.sourceBuckets.set('b', { id: 'b', name: 'b', public: false });
  env.targetBuckets.set('b', { id: 'b', name: 'b', public: false });
  env.targetObjects.set('b', new Map());
  const payload = Buffer.alloc(120, 0x33);
  env.sourceObjects.set('b', new Map([['big.bin', { content: payload, contentType: 'application/octet-stream' }]]));

  const cfg = makeConfig(dir, env, {
    sourceKey: 'src-secret',
    targetKey: 'tgt-secret',
    storage: { concurrency: 1, tusThresholdBytes: 50, tusChunkBytes: 64 },
  });

  // 1. Missing Upload-Offset on 204 PATCH must fail instead of fabricating offset.
  env.hooks.onTargetRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'PATCH' && url.pathname.startsWith('/v1/storages/upload/resumable/')) {
      res.writeHead(204, { 'Tus-Resumable': '1.0.0' });
      res.end();
      return true;
    }
    return false;
  };
  const state1 = new StateStore(join(dir, 's1.sqlite'), cfg.id);
  const r1 = await runStorageModule(cfg, state1);
  assert.equal(r1.status, 'failed');
  assert.match(r1.failures[0].error, /缺少有效的 Upload-Offset/);
  assert.ok(state1.getMeta('storage:tus:b/big.bin'), 'session must remain persisted on missing Upload-Offset');
  state1.close();

  // 2. Final 204 omitting Tus-Complete: 1 AND target object missing on HEAD must fail and keep session.
  env.hooks.onTargetRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'PATCH' && url.pathname.startsWith('/v1/storages/upload/resumable/')) {
      const reqOffset = Number(req.headers['upload-offset']);
      readRawBody(req).then((body) => {
        res.writeHead(204, { 'Tus-Resumable': '1.0.0', 'Upload-Offset': String(reqOffset + body.byteLength) });
        res.end();
      });
      return true;
    }
    return false;
  };
  const state2 = new StateStore(join(dir, 's2.sqlite'), cfg.id);
  const r2 = await runStorageModule(cfg, state2);
  assert.equal(r2.status, 'failed');
  assert.match(r2.failures[0].error, /未获服务端完成确认/);
  assert.ok(state2.getMeta('storage:tus:b/big.bin'), 'unconfirmed finalization must keep TUS session');
  state2.close();

  // 3. Normal server returning 204 + Upload-Offset + Tus-Complete: 1 response header succeeds,
  // and no PATCH request ever carried a Tus-Complete request header.
  env.hooks.onTargetRequest = undefined;
  env.requests.length = 0;
  const state3 = new StateStore(join(dir, 's3.sqlite'), cfg.id);
  const r3 = await runStorageModule(cfg, state3);
  state3.close();
  assert.equal(r3.status, 'success', JSON.stringify(r3.failures, null, 2));
  const patchReqs = env.requests.filter((r) => r.side === 'target' && r.method === 'PATCH');
  assert.equal(patchReqs.length, 2);
  assert.ok(patchReqs.every((r) => r.headers['tus-complete'] === undefined));
});

test('Medium 2: recreating a deleted target bucket clears stale object and TUS checkpoints', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-storage-m2-'));
  const env = await startMockStorageEnv({ sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  t.after(async () => {
    await env.close();
    rmSync(dir, { recursive: true, force: true });
  });

  env.sourceBuckets.set('docs', { id: 'docs', name: 'docs', public: false });
  env.sourceObjects.set('docs', new Map([['a.txt', { content: Buffer.from('hello'), contentType: 'text/plain' }]]));

  const cfg = makeConfig(dir, env, { sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  const state1 = new StateStore(cfg.statePath, cfg.id);
  const first = await runStorageModule(cfg, state1);
  assert.equal(first.status, 'success');
  assert.equal(first.objectsCopied, 1);
  assert.equal(state1.isDone('storage:object:docs/a.txt'), true);
  state1.close();

  // Simulate target bucket deletion between runs.
  env.targetBuckets.delete('docs');
  env.targetObjects.delete('docs');

  const state2 = new StateStore(cfg.statePath, cfg.id);
  const second = await runStorageModule(cfg, state2);
  state2.close();

  assert.equal(second.status, 'success', JSON.stringify(second.failures, null, 2));
  assert.equal(second.bucketsCreated, 1);
  assert.equal(second.objectsCopied, 1, 'recreated bucket must re-copy objects instead of skipping stale checkpoints');
  assert.equal(second.objectsSkipped, 0);
  assert.equal(env.targetObjects.get('docs')?.get('a.txt')?.content.toString('utf8'), 'hello');
});

test('Medium 3: TUS sends pure numeric cacheControl seconds, direct upload falls back to response Cache-Control, and unsupported TUS directives emit a gap', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-storage-m3-'));
  const env = await startMockStorageEnv({ sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  t.after(async () => {
    await env.close();
    rmSync(dir, { recursive: true, force: true });
  });

  env.sourceBuckets.set('cc', { id: 'cc', name: 'cc', public: false });
  env.sourceObjects.set(
    'cc',
    new Map<string, MockObject>([
      [
        'direct-header-fallback.txt',
        { content: Buffer.from('small'), contentType: 'text/plain', responseCacheControl: 'public, max-age=600' },
      ],
      [
        'tus-numeric.bin',
        { content: Buffer.alloc(120, 0x42), contentType: 'application/octet-stream', cacheControl: 'max-age=3600' },
      ],
      [
        'tus-nostore.bin',
        { content: Buffer.alloc(120, 0x43), contentType: 'application/octet-stream', responseCacheControl: 'no-store' },
      ],
    ]),
  );

  const cfg = makeConfig(dir, env, {
    sourceKey: 'src-secret',
    targetKey: 'tgt-secret',
    storage: { concurrency: 1, tusThresholdBytes: 50, tusChunkBytes: 64 },
  });

  const state = new StateStore(cfg.statePath, cfg.id);
  const res = await runStorageModule(cfg, state);
  state.close();

  assert.equal(res.status, 'success', JSON.stringify(res.failures, null, 2));
  assert.equal(
    env.targetObjects.get('cc')?.get('direct-header-fallback.txt')?.cacheControl,
    'public, max-age=600',
    'direct upload must fall back to GET response Cache-Control header',
  );
  const numericSession = [...env.tusSessions.values()].find((s) => s.objectName === 'tus-numeric.bin');
  assert.equal(numericSession?.cacheControl, '3600', 'TUS Upload-Metadata cacheControl must be pure numeric seconds');
  const noStoreSession = [...env.tusSessions.values()].find((s) => s.objectName === 'tus-nostore.bin');
  assert.equal(noStoreSession?.cacheControl, undefined, 'unsupported non-numeric TUS Cache-Control must be omitted');
  assert.ok(res.gaps.some((g) => g.category === 'storage-cache-control' && g.detail?.includes('tus-nostore.bin')));
});

test('Medium 4: rejects malformed/duplicate manifest rows and fails byte-size verify on unknown-size extra target objects', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-storage-m4-'));
  const env = await startMockStorageEnv({ sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  t.after(async () => {
    await env.close();
    rmSync(dir, { recursive: true, force: true });
  });

  env.sourceBuckets.set('b', { id: 'b', name: 'b', public: false });
  env.targetBuckets.set('b', { id: 'b', name: 'b', public: false });
  env.sourceObjects.set('b', new Map([['ok.txt', { content: Buffer.from('ok'), contentType: 'text/plain' }]]));
  env.targetObjects.set(
    'b',
    new Map<string, MockObject>([
      ['ok.txt', { content: Buffer.from('ok'), contentType: 'text/plain' }],
      [
        'extra-unknown.bin',
        { content: Buffer.from('xyz'), contentType: 'application/octet-stream', omitListSize: true, omitHeadContentLength: true },
      ],
    ]),
  );

  const cfg = makeConfig(dir, env, { sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  const verifyItems = await verifyStorageModule(cfg);
  const countCheck = verifyItems.find((i) => i.check === '对象数量');
  const sizeCheck = verifyItems.find((i) => i.check === '对象字节大小');
  assert.equal(countCheck?.passed, false);
  assert.equal(sizeCheck?.passed, false, 'unknown-size extra target object must fail byte-size check too');
  assert.match(sizeCheck?.detail ?? '', /extra-unknown\.bin.*unknownB/);

  // Malformed object entry without name must throw rather than being silently dropped.
  env.hooks.onSourceRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/storage/v1/object/list/b') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ id: 'no-name', metadata: { size: 5 } }]));
      return true;
    }
    return false;
  };
  await assert.rejects(() => listSourceBucketObjects(cfg, 'b'), /缺少名称的异常条目/);
});

test('Medium 5: retries TUS 423 lock, closes source stream when TUS create fails, and enforces request timeouts', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-storage-m5-'));
  const env = await startMockStorageEnv({ sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  const savedTimeouts = { ...storageTimeouts };
  t.after(async () => {
    Object.assign(storageTimeouts, savedTimeouts);
    await env.close();
    rmSync(dir, { recursive: true, force: true });
  });

  env.sourceBuckets.set('lock', { id: 'lock', name: 'lock', public: false });
  env.targetBuckets.set('lock', { id: 'lock', name: 'lock', public: false });
  env.targetObjects.set('lock', new Map());
  const big = Buffer.alloc(120, 0x51);
  env.sourceObjects.set('lock', new Map([['locked.bin', { content: big, contentType: 'application/octet-stream' }]]));

  // Return 423 ERR_UPLOAD_LOCKED once on PATCH, then allow normal 204.
  let returned423 = false;
  env.hooks.onTargetRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (!returned423 && req.method === 'PATCH' && url.pathname.startsWith('/v1/storages/upload/resumable/')) {
      returned423 = true;
      res.writeHead(423, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'ERR_UPLOAD_LOCKED', message: 'locked' }));
      return true;
    }
    return false;
  };

  const cfg = makeConfig(dir, env, {
    sourceKey: 'src-secret',
    targetKey: 'tgt-secret',
    storage: { concurrency: 1, tusThresholdBytes: 50, tusChunkBytes: 64 },
  });
  const state1 = new StateStore(join(dir, 's423.sqlite'), cfg.id);
  const r423 = await runStorageModule(cfg, state1);
  state1.close();
  assert.equal(returned423, true);
  assert.equal(r423.status, 'success', JSON.stringify(r423.failures, null, 2));
  assert.deepEqual(env.targetObjects.get('lock')?.get('locked.bin')?.content, big);

  // Source stream cleanup when createTusSession fails with 403 before reader is created.
  let sourceStreamClosed = false;
  env.hooks.onSourceRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/storage/v1/object/authenticated/lock/locked.bin') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(big.byteLength) });
      res.write(big.subarray(0, 16));
      res.on('close', () => {
        sourceStreamClosed = true;
      });
      return true;
    }
    return false;
  };
  env.hooks.onTargetRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/v1/storages/upload/resumable') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'STORAGE_PERMISSION_DENIED' }));
      return true;
    }
    return false;
  };
  const stateLeak = new StateStore(join(dir, 'sleak.sqlite'), cfg.id);
  const rLeak = await runStorageModule(cfg, stateLeak);
  stateLeak.close();
  assert.equal(rLeak.status, 'failed');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(sourceStreamClosed, true, 'source response stream must be closed when TUS session creation fails');

  // Metadata timeout guard aborts hung responses cleanly instead of hanging forever.
  storageTimeouts.metadataMs = 80;
  env.hooks.onSourceRequest = (req, _res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/storage/v1/bucket') {
      // Intentionally never respond to trigger timeout.
      return true;
    }
    return false;
  };
  await assert.rejects(() => listSourceBuckets(cfg), /超时/);
});

test('Audit High 1: bucket named "public" uses /storage/v1/object/authenticated/ and avoids /object/public/:bucket route collision', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-storage-audit-h1-'));
  const env = await startMockStorageEnv({ sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  t.after(async () => {
    await env.close();
    rmSync(dir, { recursive: true, force: true });
  });

  env.sourceBuckets.set('public', { id: 'public', name: 'public', public: true });
  env.sourceObjects.set(
    'public',
    new Map<string, MockObject>([
      ['photos/a.png', { content: Buffer.from('real-public-bucket-bytes'), contentType: 'image/png', omitListSize: true }],
    ]),
  );

  const cfg = makeConfig(dir, env, { sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  const state = new StateStore(cfg.statePath, cfg.id);
  const res = await runStorageModule(cfg, state);
  state.close();

  assert.equal(res.status, 'success', JSON.stringify(res.failures, null, 2));
  assert.equal(env.targetObjects.get('public')?.get('photos/a.png')?.content.toString('utf8'), 'real-public-bucket-bytes');
  assert.equal(
    env.requests.some((r) => r.side === 'source' && r.path === '/storage/v1/object/authenticated/public/photos/a.png'),
    true,
    'must download via /storage/v1/object/authenticated/public/...',
  );
  assert.equal(
    env.requests.some((r) => r.side === 'source' && r.path === '/storage/v1/object/public/photos/a.png'),
    false,
    'must never hit colliding /storage/v1/object/public/photos/a.png route',
  );

  // Verify also uses /authenticated/ for HEAD fallback when list omits size.
  const items = await verifyStorageModule(cfg);
  assert.equal(items.every((i) => i.passed), true, JSON.stringify(items, null, 2));
});

test('Audit High 2: lost final PATCH + expired TUS session (404) never accepts stale same-length target and restarts cleanly from offset 0', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-storage-audit-h2-'));
  const env = await startMockStorageEnv({ sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  t.after(async () => {
    await env.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const oldBytes = Buffer.alloc(120, 0x11);
  const newBytes = Buffer.alloc(120, 0x99);
  env.sourceBuckets.set('b', { id: 'b', name: 'b', public: false });
  env.targetBuckets.set('b', { id: 'b', name: 'b', public: false });
  env.sourceObjects.set('b', new Map([['same-len.bin', { content: newBytes, contentType: 'application/octet-stream' }]]));
  // Pre-seed target with a STALE object of the EXACT same 120-byte length.
  env.targetObjects.set(
    'b',
    new Map([['same-len.bin', { content: oldBytes, contentType: 'application/octet-stream', etag: '"old-etag"' }]]),
  );

  // Drop the final PATCH of the first TUS session AND delete that session (HEAD -> 404).
  let expiredFirstFinal = false;
  env.hooks.onTargetRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (
      !expiredFirstFinal &&
      req.method === 'PATCH' &&
      url.pathname === '/v1/storages/upload/resumable/tus-1' &&
      req.headers['upload-offset'] === '64'
    ) {
      expiredFirstFinal = true;
      env.tusSessions.delete('tus-1');
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'lost final patch and session expired' }));
      return true;
    }
    return false;
  };

  const cfg = makeConfig(dir, env, {
    sourceKey: 'src-secret',
    targetKey: 'tgt-secret',
    storage: { concurrency: 1, tusThresholdBytes: 50, tusChunkBytes: 64, upsert: true },
  });

  const state = new StateStore(cfg.statePath, cfg.id);
  const res = await runStorageModule(cfg, state);
  state.close();

  assert.equal(expiredFirstFinal, true);
  assert.equal(res.status, 'success', JSON.stringify(res.failures, null, 2));
  // Target MUST hold the NEW bytes (via fresh session tus-2), NOT the stale same-length oldBytes!
  assert.deepEqual(env.targetObjects.get('b')?.get('same-len.bin')?.content, newBytes);
  assert.ok(env.tusSessions.has('tus-2'), 'expired session must trigger a fresh TUS upload from offset 0');

  // If BOTH initial and restarted sessions expire on final PATCH, must fail and NEVER mark stale target done.
  env.targetObjects.set(
    'b',
    new Map([['same-len.bin', { content: oldBytes, contentType: 'application/octet-stream', etag: '"old-etag"' }]]),
  );
  env.hooks.onTargetRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'PATCH' && url.pathname.startsWith('/v1/storages/upload/resumable/') && req.headers['upload-offset'] === '64') {
      const id = url.pathname.split('/').pop()!;
      env.tusSessions.delete(id);
      res.writeHead(503);
      res.end('expired');
      return true;
    }
    return false;
  };
  const stateFail = new StateStore(join(dir, 'fail.sqlite'), cfg.id);
  const resFail = await runStorageModule(cfg, stateFail);
  assert.equal(resFail.status, 'failed');
  assert.equal(stateFail.isDone('storage:object:b/same-len.bin'), false);
  assert.equal(stateFail.getMeta('storage:tus:b/same-len.bin'), undefined, 'expired TUS session must be cleared');
  assert.deepEqual(env.targetObjects.get('b')?.get('same-len.bin')?.content, oldBytes);
  stateFail.close();
});

test('Audit High 3: external same-ID bucket recreation invalidates stale done checkpoints and re-copies missing objects', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-storage-audit-h3-'));
  const env = await startMockStorageEnv({ sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  t.after(async () => {
    await env.close();
    rmSync(dir, { recursive: true, force: true });
  });

  env.sourceBuckets.set('ext', { id: 'ext', name: 'ext', public: false });
  env.sourceObjects.set('ext', new Map([['doc.txt', { content: Buffer.from('important'), contentType: 'text/plain' }]]));
  env.targetBuckets.set('ext', { id: 'ext', name: 'ext', public: false, created_at: '2026-12-25T00:00:00Z' });
  env.targetObjects.set('ext', new Map());

  const cfg = makeConfig(dir, env, { sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  const state1 = new StateStore(cfg.statePath, cfg.id);
  const run1 = await runStorageModule(cfg, state1);
  assert.equal(run1.status, 'success');
  assert.equal(run1.objectsCopied, 1);
  assert.equal(state1.isDone('storage:object:ext/doc.txt'), true);
  state1.close();

  // Case A: External recreation with same ID (empty target bucket, even WITHOUT created_at change).
  env.targetObjects.set('ext', new Map());
  const state2 = new StateStore(cfg.statePath, cfg.id);
  const run2 = await runStorageModule(cfg, state2);
  state2.close();
  assert.equal(run2.status, 'success');
  assert.equal(run2.objectsCopied, 1, 'missing object in externally recreated bucket must be re-copied');
  assert.equal(run2.objectsSkipped, 0);
  assert.equal(env.targetObjects.get('ext')?.get('doc.txt')?.content.toString('utf8'), 'important');

  // Case B: External recreation with new created_at fingerprint clears stale TUS sessions as well.
  env.targetBuckets.set('ext', { id: 'ext', name: 'ext', public: false, created_at: '2026-12-26T12:00:00Z' });
  env.targetObjects.set('ext', new Map());
  const state3 = new StateStore(cfg.statePath, cfg.id);
  state3.setMeta(
    'storage:tus:ext/doc.txt',
    JSON.stringify({ uploadUrl: `${env.targetUrl}/v1/storages/upload/resumable/stale`, offset: 4, size: 9, deferredLength: false, contentType: 'text/plain', updatedAt: '' }),
  );
  const run3 = await runStorageModule(cfg, state3);
  assert.equal(run3.status, 'success');
  assert.equal(run3.objectsCopied, 1);
  assert.equal(state3.getMeta('storage:tus:ext/doc.txt'), undefined);
  state3.close();
});

test('Audit High 5: manifest size 0 with chunked GET returning unexpected bytes fails instead of cancelling unread and uploading 0 bytes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-storage-audit-h5-'));
  const env = await startMockStorageEnv({ sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  t.after(async () => {
    await env.close();
    rmSync(dir, { recursive: true, force: true });
  });

  env.sourceBuckets.set('zero', { id: 'zero', name: 'zero', public: false });
  env.targetBuckets.set('zero', { id: 'zero', name: 'zero', public: false });
  env.targetObjects.set('zero', new Map());

  env.hooks.onSourceRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/storage/v1/object/list/zero') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          { name: 'actually-nonempty.txt', id: 'z1', metadata: { size: 0, mimetype: 'text/plain' } },
          { name: 'truly-empty.txt', id: 'z2', metadata: { size: 0, mimetype: 'text/plain' } },
        ]),
      );
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/storage/v1/object/authenticated/zero/actually-nonempty.txt') {
      // Chunked response without Content-Length that actually delivers non-empty data.
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('unexpected-bytes');
      res.end();
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/storage/v1/object/authenticated/zero/truly-empty.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end();
      return true;
    }
    return false;
  };

  const cfg = makeConfig(dir, env, { sourceKey: 'src-secret', targetKey: 'tgt-secret', storage: { concurrency: 1 } });
  const state = new StateStore(cfg.statePath, cfg.id);
  const res = await runStorageModule(cfg, state);
  assert.equal(res.status, 'failed');
  assert.equal(state.isDone('storage:object:zero/actually-nonempty.txt'), false);
  assert.equal(env.targetObjects.get('zero')?.has('actually-nonempty.txt'), false);
  assert.ok(res.failures.some((f) => f.key === 'storage:object:zero/actually-nonempty.txt' && /返回了非空数据/.test(f.error)));
  assert.equal(state.isDone('storage:object:zero/truly-empty.txt'), true);
  assert.equal(env.targetObjects.get('zero')?.get('truly-empty.txt')?.content.byteLength, 0);
  state.close();
});

test('Audit Medium 6, 7, 8: TUS 10,000-part chunk scaling, body-read timeout & bounded error snippet, and malformed metadata/infinite folder loop rejection', async (t) => {
  // Medium 6: 10,000-part auto-scaling.
  const sixMiB = 6 * 1024 * 1024;
  assert.equal(computeEffectiveTusChunkBytes(sixMiB, 500 * 1024 * 1024), sixMiB);
  const scaled60GiB = computeEffectiveTusChunkBytes(sixMiB, 60 * 1024 * 1024 * 1024);
  assert.equal(scaled60GiB, 7 * 1024 * 1024);
  assert.ok(Math.ceil((60 * 1024 * 1024 * 1024) / scaled60GiB) <= MAX_TUS_PARTS);
  const scaled100GiB = computeEffectiveTusChunkBytes(sixMiB, 100 * 1024 * 1024 * 1024);
  assert.equal(scaled100GiB, 11 * 1024 * 1024);
  assert.ok(Math.ceil((100 * 1024 * 1024 * 1024) / scaled100GiB) <= MAX_TUS_PARTS);

  const dir = mkdtempSync(join(tmpdir(), 'cb-storage-audit-m678-'));
  const env = await startMockStorageEnv({ sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  const savedTimeouts = { ...storageTimeouts };
  t.after(async () => {
    Object.assign(storageTimeouts, savedTimeouts);
    await env.close();
    rmSync(dir, { recursive: true, force: true });
  });

  env.sourceBuckets.set('b', { id: 'b', name: 'b', public: false });
  const cfg = makeConfig(dir, env, { sourceKey: 'src-secret', targetKey: 'tgt-secret' });

  // Medium 7a: Headers arrive immediately (200), then JSON body stalls -> must still time out.
  storageTimeouts.metadataMs = 80;
  env.hooks.onSourceRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/storage/v1/bucket') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('[{"id":"b"');
      // Never call res.end() to simulate hung body read after headers.
      return true;
    }
    return false;
  };
  await assert.rejects(() => listSourceBuckets(cfg), /超时/);
  storageTimeouts.metadataMs = savedTimeouts.metadataMs;

  // Medium 7b: Huge error body is read incrementally and bounded (never buffers full error body).
  env.hooks.onSourceRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/storage/v1/bucket') {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('E'.repeat(256 * 1024));
      return true;
    }
    return false;
  };
  await assert.rejects(
    () => listSourceBuckets(cfg),
    (err: unknown) => err instanceof Error && err.message.length < 400 && /HTTP 403/.test(err.message),
  );

  // Medium 8a: Malformed metadata: [] must be rejected instead of treated as folder.
  env.hooks.onSourceRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/storage/v1/object/list/b') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ name: 'bad-entry', id: null, metadata: [] }]));
      return true;
    }
    return false;
  };
  await assert.rejects(() => listSourceBucketObjects(cfg, 'b'), /非法 metadata 字段/);

  // Medium 8b: Repeated 1,000-folder page (server ignoring offset) must fail instead of looping forever.
  env.hooks.onSourceRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/storage/v1/object/list/b') {
      const folders = Array.from({ length: 1000 }, (_, i) => ({
        name: `dir-${i}`,
        id: null,
        metadata: null,
      }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(folders));
      return true;
    }
    return false;
  };
  await assert.rejects(() => listSourceBucketObjects(cfg, 'b'), /重复目录/);
});

test('Audit Final H3/M6/M7/M8: bucket createdAt persistence + duplicate recovery, deferred/resumed TUS 10k-part budget, error wall-clock deadline, and MAX_FOLDER_DEPTH guard', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-storage-final-audit-'));
  const env = await startMockStorageEnv({ sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  const savedTimeouts = { ...storageTimeouts };
  t.after(async () => {
    Object.assign(storageTimeouts, savedTimeouts);
    await env.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // 1. H3: Initial creation persists createdAt (even if POST returns empty 201 body via GET fallback),
  //    and duplicate-create recovery invalidates stale checkpoints when createdAt differs.
  env.sourceBuckets.set('fresh', { id: 'fresh', name: 'fresh', public: false });
  env.sourceObjects.set('fresh', new Map([['a.txt', { content: Buffer.from('v1'), contentType: 'text/plain' }]]));

  let emptyPostOnce = true;
  env.hooks.onTargetRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (emptyPostOnce && req.method === 'POST' && url.pathname === '/v1/storages/bucket/') {
      emptyPostOnce = false;
      env.targetBuckets.set('fresh', {
        id: 'fresh',
        name: 'fresh',
        public: false,
        created_at: '2026-12-26T01:00:00.000Z',
      });
      env.targetObjects.set('fresh', new Map());
      res.writeHead(201);
      res.end();
      return true;
    }
    return false;
  };

  const cfg = makeConfig(dir, env, { sourceKey: 'src-secret', targetKey: 'tgt-secret', storage: { concurrency: 1 } });
  const stH3 = new StateStore(join(dir, 'h3.sqlite'), cfg.id);
  const r1 = await runStorageModule(cfg, stH3);
  assert.equal(r1.status, 'success', JSON.stringify(r1.failures, null, 2));
  assert.equal(stH3.getMeta('storage:bucket-created-at:fresh'), '2026-12-26T01:00:00.000Z');

  // Simulate duplicate-create recovery: target bucket list missed it / lost initial POST then retry gets 409
  // while the recreated target bucket has a NEW created_at -> stale TUS & done state must be cleared.
  stH3.setMeta(
    'storage:tus:fresh/a.txt',
    JSON.stringify({ uploadUrl: `${env.targetUrl}/v1/storages/upload/resumable/stale`, offset: 1, size: 2, deferredLength: false, partsSent: 1, contentType: 'text/plain', updatedAt: '' }),
  );
  let hideBucketInListOnce = true;
  let dupCreateOnce = true;
  env.targetBuckets.set('fresh', {
    id: 'fresh',
    name: 'fresh',
    public: false,
    created_at: '2026-12-26T02:00:00.000Z',
  });
  env.targetObjects.set('fresh', new Map());
  env.hooks.onTargetRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (hideBucketInListOnce && req.method === 'GET' && url.pathname === '/v1/storages/bucket/') {
      hideBucketInListOnce = false;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([]));
      return true;
    }
    if (dupCreateOnce && req.method === 'POST' && url.pathname === '/v1/storages/bucket/') {
      dupCreateOnce = false;
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Bucket already exists' }));
      return true;
    }
    return false;
  };
  const r2 = await runStorageModule(cfg, stH3);
  assert.equal(r2.status, 'success', JSON.stringify(r2.failures, null, 2));
  assert.equal(r2.objectsCopied, 1);
  assert.equal(r2.objectsSkipped, 0);
  assert.equal(stH3.getMeta('storage:tus:fresh/a.txt'), undefined);
  assert.equal(stH3.getMeta('storage:bucket-created-at:fresh'), '2026-12-26T02:00:00.000Z');
  stH3.close();
  env.hooks.onTargetRequest = undefined;

  // 2. M6: Deferred-length and resumed TUS 10,000-part budget.
  const sixMiB = 6 * 1024 * 1024;
  const deferredChunk = computeEffectiveTusChunkBytes(sixMiB, null, { deferredLength: true });
  assert.equal(deferredChunk, 11 * 1024 * 1024);
  assert.ok(Math.ceil(MAX_TUS_OBJECT_BYTES / deferredChunk) <= MAX_TUS_PARTS);

  // Resumed upload with 9,998 parts already sent and 200 bytes left must scale chunk to 100 bytes (2 parts left).
  assert.equal(computeEffectiveTusChunkBytes(64, 300, { offset: 100, partsSent: 9998 }), 100);
  assert.throws(
    () => computeEffectiveTusChunkBytes(64, 300, { offset: 100, partsSent: MAX_TUS_PARTS }),
    /10000 上限|10,000 上限|达到 10000/,
  );

  // 3. M7: Slow-trickling error body must stop at wall-clock deadline rather than resetting per byte.
  storageTimeouts.metadataMs = 120;
  const trickleTimers: ReturnType<typeof setInterval>[] = [];
  env.hooks.onSourceRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/storage/v1/bucket') {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.write('x');
      const iv = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          clearInterval(iv);
          return;
        }
        res.write('x');
      }, 20);
      trickleTimers.push(iv);
      res.on('close', () => clearInterval(iv));
      return true;
    }
    return false;
  };
  const t0 = Date.now();
  await assert.rejects(() => listSourceBuckets(cfg), /HTTP 403/);
  const elapsedMs = Date.now() - t0;
  for (const iv of trickleTimers) clearInterval(iv);
  assert.ok(elapsedMs < 1500, `trickling error body must hit wall-clock deadline quickly (took ${elapsedMs}ms)`);
  storageTimeouts.metadataMs = savedTimeouts.metadataMs;

  // 4. M8: Broken server ignoring prefix and always returning folder "a" must hit MAX_FOLDER_DEPTH guard.
  env.hooks.onSourceRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/storage/v1/object/list/fresh') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ name: 'a', id: null, metadata: null }]));
      return true;
    }
    return false;
  };
  await assert.rejects(
    () => listSourceBucketObjects(cfg, 'fresh'),
    new RegExp(`目录深度超过上限 ${MAX_FOLDER_DEPTH}`),
  );
});

test('Final 3 invariants: strict createdAt trust (H3), untrusted partsSent TUS restart (M6), and DFS folder depth bound (M8)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-storage-final-3-'));
  const env = await startMockStorageEnv({ sourceKey: 'src-secret', targetKey: 'tgt-secret' });
  t.after(async () => {
    await env.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // 1. H3: Missing storedCreatedAt OR missing currentCreatedAt must clear cached done/TUS state (never skip).
  env.sourceBuckets.set('strict', { id: 'strict', name: 'strict', public: false });
  env.sourceObjects.set('strict', new Map([['f.txt', { content: Buffer.from('fresh-bytes'), contentType: 'text/plain' }]]));
  env.targetBuckets.set('strict', { id: 'strict', name: 'strict', public: false, created_at: '2026-12-26T05:00:00.000Z' });
  env.targetObjects.set('strict', new Map([['f.txt', { content: Buffer.from('stale-same!'), contentType: 'text/plain' }]]));

  const cfg = makeConfig(dir, env, { sourceKey: 'src-secret', targetKey: 'tgt-secret', storage: { concurrency: 1, tusThresholdBytes: 50, tusChunkBytes: 64 } });

  // 1a. Legacy checkpoint (no storedCreatedAt) must NOT trust cached done entry.
  const stLegacy = new StateStore(join(dir, 'h3-legacy.sqlite'), cfg.id);
  stLegacy.markObject('storage:object:strict/f.txt', 'storage-object', 'strict', 'f.txt', 'done');
  const resLegacy = await runStorageModule(cfg, stLegacy);
  assert.equal(resLegacy.status, 'success');
  assert.equal(resLegacy.objectsCopied, 1, 'legacy checkpoint without storedCreatedAt must re-copy');
  assert.equal(resLegacy.objectsSkipped, 0);
  assert.equal(stLegacy.getMeta('storage:bucket-created-at:strict'), '2026-12-26T05:00:00.000Z');
  assert.equal(env.targetObjects.get('strict')?.get('f.txt')?.content.toString('utf8'), 'fresh-bytes');

  // 1b. Now both storedCreatedAt and currentCreatedAt match -> skips cleanly.
  const resMatch = await runStorageModule(cfg, stLegacy);
  assert.equal(resMatch.status, 'success');
  assert.equal(resMatch.objectsCopied, 0);
  assert.equal(resMatch.objectsSkipped, 1);

  // 1c. Missing currentCreatedAt on target must NOT trust storedCreatedAt either.
  env.targetBuckets.set('strict', { id: 'strict', name: 'strict', public: false });
  const resNoCurr = await runStorageModule(cfg, stLegacy);
  assert.equal(resNoCurr.status, 'success');
  assert.equal(resNoCurr.objectsCopied, 1, 'missing currentCreatedAt must clear cached state and re-copy');
  assert.equal(resNoCurr.objectsSkipped, 0);
  stLegacy.close();

  // 2. M6: Untrusted partsSent on TUS resume (missing partsSent OR serverOffset > saved.offset) restarts from offset 0.
  const payload = Buffer.alloc(180, 0x4b);
  env.sourceBuckets.set('m6', { id: 'm6', name: 'm6', public: false });
  env.sourceObjects.set('m6', new Map([['big.bin', { content: payload, contentType: 'application/octet-stream' }]]));
  env.targetBuckets.set('m6', { id: 'm6', name: 'm6', public: false, created_at: '2026-12-26T06:00:00.000Z' });
  env.targetObjects.set('m6', new Map());

  // 2a. Legacy TUS checkpoint missing partsSent with serverOffset=64 -> clears & restarts from offset 0.
  env.tusSessions.set('sess-no-parts', {
    id: 'sess-no-parts',
    bucketId: 'm6',
    objectName: 'big.bin',
    contentType: 'application/octet-stream',
    expectedLength: payload.byteLength,
    deferredLength: false,
    chunks: [payload.subarray(0, 64)],
    offset: 64,
    completed: false,
  });
  const stM6a = new StateStore(join(dir, 'm6a.sqlite'), cfg.id);
  stM6a.setMeta('storage:bucket-created-at:m6', '2026-12-26T06:00:00.000Z');
  stM6a.setMeta(
    'storage:tus:m6/big.bin',
    JSON.stringify({
      uploadUrl: `${env.targetUrl}/v1/storages/upload/resumable/sess-no-parts`,
      offset: 64,
      size: payload.byteLength,
      deferredLength: false,
      contentType: 'application/octet-stream',
      updatedAt: '2026-12-26T00:00:00.000Z',
    }),
  );
  env.requests.length = 0;
  const rM6a = await runStorageModule({ ...cfg, modules: { ...cfg.modules, storage: { ...cfg.modules.storage, includeBuckets: ['m6'] } } }, stM6a);
  stM6a.close();
  assert.equal(rM6a.status, 'success', JSON.stringify(rM6a.failures, null, 2));
  assert.deepEqual(env.targetObjects.get('m6')?.get('big.bin')?.content, payload);
  assert.equal(
    env.requests.some((r) => r.side === 'target' && r.method === 'POST' && r.path === '/v1/storages/upload/resumable'),
    true,
    'missing partsSent at offset > 0 must restart with a fresh TUS session',
  );

  // 2b. Server HEAD offset (128) ahead of saved offset (64) -> partsSent untrusted, restarts from offset 0.
  env.targetObjects.set('m6', new Map());
  env.tusSessions.set('sess-ahead', {
    id: 'sess-ahead',
    bucketId: 'm6',
    objectName: 'big.bin',
    contentType: 'application/octet-stream',
    expectedLength: payload.byteLength,
    deferredLength: false,
    chunks: [payload.subarray(0, 128)],
    offset: 128,
    completed: false,
  });
  const stM6b = new StateStore(join(dir, 'm6b.sqlite'), cfg.id);
  stM6b.setMeta('storage:bucket-created-at:m6', '2026-12-26T06:00:00.000Z');
  stM6b.setMeta(
    'storage:tus:m6/big.bin',
    JSON.stringify({
      uploadUrl: `${env.targetUrl}/v1/storages/upload/resumable/sess-ahead`,
      offset: 64,
      size: payload.byteLength,
      deferredLength: false,
      partsSent: 1,
      contentType: 'application/octet-stream',
      updatedAt: '2026-12-26T00:00:00.000Z',
    }),
  );
  env.requests.length = 0;
  const rM6b = await runStorageModule({ ...cfg, modules: { ...cfg.modules, storage: { ...cfg.modules.storage, includeBuckets: ['m6'] } } }, stM6b);
  stM6b.close();
  assert.equal(rM6b.status, 'success', JSON.stringify(rM6b.failures, null, 2));
  assert.deepEqual(env.targetObjects.get('m6')?.get('big.bin')?.content, payload);
  assert.equal(
    env.requests.some((r) => r.side === 'target' && r.method === 'POST' && r.path === '/v1/storages/upload/resumable'),
    true,
    'serverOffset > saved.offset must clear untrusted session and restart from offset 0',
  );

  // 3. M8: Broken server ignoring prefix and returning 100 folders per page must hit MAX_FOLDER_DEPTH in O(depth) requests via DFS.
  let listCalls = 0;
  env.hooks.onSourceRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/storage/v1/object/list/strict') {
      listCalls += 1;
      const hundredFolders = Array.from({ length: 100 }, (_, i) => ({
        name: `d${i}`,
        id: null,
        metadata: null,
      }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(hundredFolders));
      return true;
    }
    return false;
  };
  await assert.rejects(
    () => listSourceBucketObjects(cfg, 'strict'),
    new RegExp(`目录深度超过上限 ${MAX_FOLDER_DEPTH}`),
  );
  assert.ok(listCalls <= MAX_FOLDER_DEPTH + 2, `DFS must hit MAX_FOLDER_DEPTH in ~${MAX_FOLDER_DEPTH} calls, took ${listCalls}`);
});
