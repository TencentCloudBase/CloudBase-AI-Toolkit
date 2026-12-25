import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { StateStore } from '../src/state.ts';
import {
  DEFAULT_TUS_CHUNK_BYTES,
  DEFAULT_TUS_THRESHOLD_BYTES,
  encodeTusMetadata,
  inventoryStorage,
  listSourceBucketObjects,
  listSourceBuckets,
  redactSecrets,
  resolveStorageGatewayBase,
  runStorageModule,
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
}

interface MockObject {
  content: Buffer;
  contentType: string;
  cacheControl?: string;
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

    const objMatch = /^\/storage\/v1\/object\/([^/]+)\/(.+)$/.exec(url.pathname);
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
      };
      targetBuckets.set(id, created);
      if (!targetObjects.has(id)) targetObjects.set(id, new Map());
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(created));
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
        const completeHeader = req.headers['tus-complete'] === '1';
        if (completeHeader || (session.expectedLength !== null && session.offset === session.expectedLength)) {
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
  env.targetBuckets.set('edge', { id: 'edge', name: 'edge', public: false });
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
  state.setMeta(
    'storage:tus:edge/expired-tus.bin',
    JSON.stringify({
      uploadUrl: `${env.targetUrl}/v1/storages/upload/resumable/expired-id`,
      offset: 64,
      size: big.byteLength,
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
