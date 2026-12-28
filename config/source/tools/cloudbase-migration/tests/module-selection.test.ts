import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  modulesNeedDatabase,
  resolveSelectedModules,
  runInventory,
  runMigrate,
  runVerify,
} from '../src/orchestrator.ts';
import { registerSourceProvider, unregisterSourceProvider } from '../src/providers/registry.ts';
import type { ResolvedConfig } from '../src/types.ts';

const execFileAsync = promisify(execFile);
const CLI_PATH = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

async function startMockStorageServers() {
  const targetBuckets = new Map<string, { id: string; name: string; public: boolean; created_at: string }>();
  const targetObjects = new Map<string, Buffer>();

  const sourceServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? '';
    if (req.method === 'GET' && url === '/storage/v1/bucket') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: 'assets',
            name: 'assets',
            public: false,
            file_size_limit: null,
            allowed_mime_types: null,
            created_at: '2026-01-01T00:00:00Z',
          },
        ]),
      );
      return;
    }
    if (req.method === 'POST' && url === '/storage/v1/object/list/assets') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            name: 'hello.txt',
            id: 'obj-1',
            metadata: { size: 5, mimetype: 'text/plain', cacheControl: 'max-age=3600' },
          },
        ]),
      );
      return;
    }
    if (req.method === 'GET' && url === '/storage/v1/object/authenticated/assets/hello.txt') {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '5' });
      res.end(Buffer.from('hello'));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  const targetServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? '';
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const body = Buffer.concat(chunks);

    if (req.method === 'GET' && (url === '/v1/storages/bucket/' || url === '/v1/storages/bucket')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([...targetBuckets.values()]));
      return;
    }
    if (req.method === 'POST' && (url === '/v1/storages/bucket/' || url === '/v1/storages/bucket')) {
      const parsed = JSON.parse(body.toString('utf8'));
      const entry = {
        id: parsed.id,
        name: parsed.name ?? parsed.id,
        public: Boolean(parsed.public),
        created_at: '2026-01-01T00:00:00Z',
      };
      targetBuckets.set(entry.id, entry);
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify(entry));
      return;
    }
    if (req.method === 'POST' && url === '/v1/storages/object/list/assets') {
      const objects = [...targetObjects.entries()].map(([name, buf]) => ({
        name,
        id: `tgt-${name}`,
        metadata: { size: buf.length, mimetype: 'text/plain' },
      }));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ objects, folders: [], hasNext: false }));
      return;
    }
    if (req.method === 'POST' && url === '/v1/storages/object/assets/hello.txt') {
      targetObjects.set('hello.txt', body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ Key: 'assets/hello.txt' }));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise<void>((r) => sourceServer.listen(0, '127.0.0.1', r));
  await new Promise<void>((r) => targetServer.listen(0, '127.0.0.1', r));
  const sourcePort = (sourceServer.address() as { port: number }).port;
  const targetPort = (targetServer.address() as { port: number }).port;

  return {
    sourceUrl: `http://127.0.0.1:${sourcePort}`,
    targetUrl: `http://127.0.0.1:${targetPort}`,
    close: async () => {
      await new Promise<void>((r) => sourceServer.close(() => r()));
      await new Promise<void>((r) => targetServer.close(() => r()));
    },
  };
}

function makeStorageConfig(
  dir: string,
  sourceUrl: string,
  targetUrl: string,
  dbUrls: { sourceDatabaseUrl?: string; targetDatabaseUrl?: string },
): ResolvedConfig {
  return {
    id: 'unit-storage-only',
    configPath: join(dir, 'unit.yaml'),
    source: {
      provider: 'supabase',
      apiUrl: sourceUrl,
      serviceRoleKey: 'source-key',
      databaseUrl: dbUrls.sourceDatabaseUrl,
    },
    target: {
      envId: 'env-storage',
      region: 'ap-shanghai',
      gatewayUrl: targetUrl,
      apiKey: 'target-api-key',
      databaseUrl: dbUrls.targetDatabaseUrl,
      cliLoggedIn: false,
    },
    preflight: { checkSourceApi: false },
    modules: {
      schema: { enabled: true },
      data: { enabled: true, transport: 'copy', concurrency: 1, chunkRows: 100, fastLoad: true, snapshot: true },
      auth: { enabled: true, passwordHash: 'auto', includeAnonymous: true },
      storage: {
        enabled: true,
        concurrency: 2,
        tusThresholdBytes: 200_000_000,
        tusChunkBytes: 6 * 1024 * 1024,
        gatewayUrl: targetUrl,
        upsert: true,
      },
      realtime: { enabled: true },
      cron: { enabled: true },
      functions: {
        enabled: true,
        outDir: join(dir, 'out/functions'),
        type: 'http',
        entry: 'http-api',
        opa: 'prompt',
        deploy: false,
      },
    },
    statePath: join(dir, 'state.sqlite'),
    reportPath: join(dir, 'report.json'),
  };
}

test('storage-only module selection skips source and target DB connections even with unreachable DB URLs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-mig-storage-only-'));
  const servers = await startMockStorageServers();
  try {
    // Port 1 on loopback is guaranteed unreachable; any DB connect attempt fails immediately.
    const cfg = makeStorageConfig(dir, servers.sourceUrl, servers.targetUrl, {
      sourceDatabaseUrl: 'postgres://user:pass@127.0.0.1:1/unreachable_src',
      targetDatabaseUrl: 'postgres://user:pass@127.0.0.1:1/unreachable_tgt',
    });

    assert.deepEqual(resolveSelectedModules(cfg, ['storage']), ['storage']);
    assert.equal(modulesNeedDatabase(cfg, ['storage'], 'inventory'), false);
    assert.equal(modulesNeedDatabase(cfg, ['storage'], 'migrate'), false);
    assert.equal(modulesNeedDatabase(cfg, ['storage'], 'verify'), false);
    assert.equal(modulesNeedDatabase(cfg, ['functions'], 'inventory'), false);
    assert.equal(modulesNeedDatabase(cfg, ['storage', 'functions'], 'migrate'), false);
    assert.equal(modulesNeedDatabase(cfg, ['schema'], 'inventory'), true);

    // inventory --modules storage
    const inv = await runInventory(cfg, { modules: ['storage'] });
    assert.deepEqual(inv.modules, ['storage']);
    assert.equal(inv.plan.tables.length, 0);
    assert.equal(inv.storage?.ok, true);
    assert.equal(inv.storage?.totalObjects, 1);

    // migrate --modules storage
    const report = await runMigrate(cfg, { modules: ['storage'] });
    assert.equal(report.status, 'success', JSON.stringify(report.failures));
    assert.equal(report.modules.storage?.status, 'success');
    assert.equal(report.preflight?.targetProbe, undefined, 'storage-only must not probe target DB');

    // verify --modules storage
    const verified = await runVerify(cfg, ['storage']);
    assert.equal(verified.passed, true, JSON.stringify(verified.items));
    assert.ok(verified.items.every((i) => i.module === 'storage'));

    // Also verify when DB URLs are omitted completely.
    const cfgNoDb = makeStorageConfig(dir, servers.sourceUrl, servers.targetUrl, {});
    const invNoDb = await runInventory(cfgNoDb, { modules: ['storage'] });
    assert.equal(invNoDb.storage?.ok, true);
    assert.equal(invNoDb.storage?.totalObjects, 1);
  } finally {
    await servers.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runInventory never calls provider.loadPlan when DB modules are disabled in config or excluded by --modules', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-mig-no-loadplan-'));
  const providerName = 'spy-no-db-provider';
  let loadPlanCalls = 0;
  let probeModules: string[] | undefined;

  registerSourceProvider({
    name: providerName,
    resolveSource: () => ({ provider: providerName, databaseUrl: 'postgres://127.0.0.1:1/never' }),
    probeSource: async (_cfg, opts) => {
      probeModules = opts?.modules;
      return { checked: false, ok: true };
    },
    deriveCapabilities: () => ({
      schema: { executable: false, reason: 'disabled' },
      data: { executable: false, reason: 'disabled' },
      auth: { executable: false, reason: 'disabled' },
      storage: { executable: true, channel: 'storage-api' },
      realtime: { executable: false, reason: 'disabled' },
      cron: { executable: false, reason: 'disabled' },
      functions: { executable: false, reason: 'disabled' },
    }),
    loadPlan: async () => {
      loadPlanCalls += 1;
      throw new Error('loadPlan must not be invoked when only storage is selected');
    },
  });

  try {
    const cfg = makeStorageConfig(dir, 'http://127.0.0.1:1', 'http://127.0.0.1:1', {
      sourceDatabaseUrl: 'postgres://127.0.0.1:1/never',
    });
    cfg.source.provider = providerName;
    cfg.source.apiUrl = undefined;
    cfg.source.serviceRoleKey = undefined;

    // Excluded by --modules storage
    await runInventory(cfg, { modules: ['storage'] });
    assert.equal(loadPlanCalls, 0);
    assert.deepEqual(probeModules, ['storage']);

    // Disabled in YAML config without --modules
    cfg.modules.schema.enabled = false;
    cfg.modules.data.enabled = false;
    cfg.modules.auth.enabled = false;
    cfg.modules.realtime.enabled = false;
    cfg.modules.cron.enabled = false;
    await runInventory(cfg);
    assert.equal(loadPlanCalls, 0);
  } finally {
    unregisterSourceProvider(providerName);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI plan and inventory honor --modules storage without touching unreachable DB URLs and reject invalid module names', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-mig-cli-mod-'));
  const servers = await startMockStorageServers();
  try {
    const cfgPath = join(dir, 'unit.yaml');
    const outPath = join(dir, 'plan.json');
    writeFileSync(
      cfgPath,
      `id: cli-storage-only
source:
  provider: supabase
  apiUrl: ${servers.sourceUrl}
  serviceRoleKey: source-key
  databaseUrl: postgres://user:pass@127.0.0.1:1/unreachable_src
target:
  envId: env-cli
  region: ap-shanghai
  gatewayUrl: ${servers.targetUrl}
  databaseUrl: postgres://user:pass@127.0.0.1:1/unreachable_tgt
  auth:
    apiKey: target-key
    cli: false
preflight:
  checkSourceApi: false
`,
    );

    await execFileAsync(process.execPath, [
      CLI_PATH,
      'plan',
      '--config',
      cfgPath,
      '--modules',
      'storage',
      '--out',
      outPath,
    ]);
    const planPayload = JSON.parse(readFileSync(outPath, 'utf8'));
    assert.deepEqual(planPayload.modules, ['storage']);
    assert.equal(planPayload.tables, 0);
    assert.equal(planPayload.storage?.ok, true);
    assert.equal(planPayload.storage?.totalObjects, 1);

    await assert.rejects(
      () =>
        execFileAsync(process.execPath, [
          CLI_PATH,
          'plan',
          '--config',
          cfgPath,
          '--modules',
          'unknown_mod',
        ]),
      /不支持的模块名/,
    );
  } finally {
    await servers.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
