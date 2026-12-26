import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.ts';
import { runMigrate } from '../src/orchestrator.ts';
import {
  classifyTargetAuthKind,
  evaluatePreWriteBlocks,
  probeTarget,
} from '../src/preflight.ts';
import {
  getSourceProvider,
  listSourceProviders,
  registerSourceProvider,
  unregisterSourceProvider,
} from '../src/providers/registry.ts';
import type { IntrospectProfile, SourceProvider } from '../src/providers/types.ts';
import { introspectSchema, type SchemaPlan } from '../src/schema/introspect.ts';
import {
  CLOUDBASE_RESERVED_SCHEMAS,
  CLOUDBASE_STANDARD_ROLES,
  DEFAULT_INTROSPECT_PROFILE,
  resolvePolicyRoles,
  shouldRewriteAuthUid,
  shouldSkipAuthUsersUuidFk,
  VENDOR_IGNORED_EXTENSIONS,
  VENDOR_INTERNAL_SCHEMAS,
} from '../src/schema/rules.ts';
import type { PgClient } from '../src/pg.ts';
import type { ResolvedConfig, TargetProbeContext } from '../src/types.ts';

function makeConfig(
  dir: string,
  overrides: {
    provider?: string;
    source?: Partial<ResolvedConfig['source']>;
    target?: Partial<ResolvedConfig['target']>;
    preflight?: Partial<ResolvedConfig['preflight']>;
  } = {},
): ResolvedConfig {
  return {
    id: 'unit-prewrite',
    configPath: join(dir, 'unit.yaml'),
    source: {
      provider: overrides.provider ?? 'supabase',
      apiUrl: 'http://127.0.0.1:54321',
      serviceRoleKey: 'test-key',
      databaseUrl: 'postgres://unused-source',
      ...overrides.source,
    },
    target: {
      envId: 'env-test',
      region: 'ap-shanghai',
      cliLoggedIn: false,
      secretId: 'ak-id',
      secretKey: 'ak-key',
      ...overrides.target,
    },
    preflight: {
      checkSourceApi: false,
      requireTargetProbe: false,
      ...overrides.preflight,
    },
    modules: {
      schema: { enabled: true },
      data: { enabled: false, transport: 'copy', concurrency: 1, chunkRows: 100, fastLoad: true, snapshot: true },
      auth: { enabled: false, passwordHash: 'auto', includeAnonymous: true },
      storage: {
        enabled: false,
        concurrency: 2,
        tusThresholdBytes: 200_000_000,
        tusChunkBytes: 6 * 1024 * 1024,
        upsert: true,
      },
      realtime: { enabled: false },
      cron: { enabled: false },
      functions: {
        enabled: false,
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

function makeMockPgClient(handlers: {
  schemas?: string[];
  extensions?: Array<{ extname: string; extversion: string; nspname: string }>;
  tables?: Array<{ oid: number; nspname: string; relname: string }>;
  columns?: Array<{
    attrelid: number;
    attname: string;
    type: string;
    attnotnull: boolean;
    attidentity: string;
    attgenerated: string;
    default_expr: string | null;
  }>;
  policies?: Array<{
    schemaname: string;
    tablename: string;
    policyname: string;
    permissive: string;
    roles: string[] | null;
    cmd: string;
    qual: string | null;
    with_check: string | null;
  }>;
  onQuery?: (sql: string) => void;
}): PgClient {
  return {
    async query(sql: string) {
      handlers.onQuery?.(sql);
      if (sql.includes('FROM pg_namespace ORDER BY nspname')) {
        return { rows: (handlers.schemas ?? ['public']).map((nspname) => ({ nspname })) };
      }
      if (sql.includes('FROM pg_extension')) {
        return { rows: handlers.extensions ?? [] };
      }
      if (sql.includes("pubname = 'supabase_realtime'")) {
        return { rows: [] };
      }
      if (sql.includes("to_regclass('cron.job')")) {
        return { rows: [{ exists: false }] };
      }
      if (sql.includes("to_regclass('supabase_functions.hooks')")) {
        return { rows: [{ exists: false }] };
      }
      if (sql.includes('FROM pg_class c JOIN pg_namespace n') && sql.includes('AND NOT c.relispartition')) {
        return {
          rows: (handlers.tables ?? []).map((t) => ({
            ...t,
            relkind: 'r',
            relispartition: false,
            reltuples: 10,
            partkey: null,
            partbound: null,
            parent: null,
          })),
        };
      }
      if (sql.includes('FROM pg_attribute a LEFT JOIN pg_attrdef')) {
        return { rows: handlers.columns ?? [] };
      }
      if (sql.includes('FROM pg_policies')) {
        return { rows: handlers.policies ?? [] };
      }
      return { rows: [] };
    },
  } as unknown as PgClient;
}

test('registry keeps supabase as the only built-in provider and supports aliases + defaultDisabledModules', () => {
  assert.deepEqual(
    listSourceProviders().map((p) => p.name),
    ['supabase'],
  );
  assert.throws(() => getSourceProvider('postgres'), /不支持的源提供商 source\.provider=postgres/);

  const customProvider: SourceProvider = {
    name: 'mock-pg-like',
    aliases: ['mock-pg-alias'],
    defaultDisabledModules: ['auth', 'storage', 'realtime', 'functions'],
    resolveSource(ctx) {
      return {
        provider: 'mock-pg-like',
        databaseUrl: String(ctx.rawSource.databaseUrl ?? 'postgres://mock'),
      };
    },
    deriveCapabilities() {
      return {
        schema: { executable: true, channel: 'direct' },
        data: { executable: true, channel: 'copy' },
        auth: { executable: false, reason: 'not applicable' },
        storage: { executable: false, reason: 'not applicable' },
        realtime: { executable: false, reason: 'not applicable' },
        cron: { executable: true, channel: 'direct' },
        functions: { executable: false, reason: 'not applicable' },
      };
    },
  };

  registerSourceProvider(customProvider);
  const dir = mkdtempSync(join(tmpdir(), 'cb-mig-alias-'));
  try {
    assert.equal(getSourceProvider('mock-pg-alias').name, 'mock-pg-like');
    const cfgPath = join(dir, 'unit.yaml');
    writeFileSync(
      cfgPath,
      `source:
  provider: mock-pg-alias
  databaseUrl: postgres://mock
target:
  envId: env-1
  region: ap-shanghai
  auth:
    cli: false
`,
    );
    const cfg = loadConfig(cfgPath);
    assert.equal(cfg.source.provider, 'mock-pg-like');
    assert.equal(cfg.modules.schema.enabled, true);
    assert.equal(cfg.modules.data.enabled, true);
    assert.equal(cfg.modules.cron.enabled, true);
    assert.equal(cfg.modules.auth.enabled, false);
    assert.equal(cfg.modules.storage.enabled, false);
    assert.equal(cfg.modules.realtime.enabled, false);
    assert.equal(cfg.modules.functions.enabled, false);
  } finally {
    unregisterSourceProvider('mock-pg-like');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('IntrospectProfile dynamic auto strategy defers to TargetProbeContext without static boolean override', () => {
  const pgAuthProbe: TargetProbeContext = {
    status: 'verified',
    channel: 'direct',
    targetAuthKind: 'pg-auth',
    authUidReturnType: 'text',
    authUsersIdType: 'character varying(64)',
  };
  const supabaseAuthProbe: TargetProbeContext = {
    status: 'verified',
    channel: 'direct',
    targetAuthKind: 'supabase-auth',
    authUidReturnType: 'uuid',
    authUsersIdType: 'uuid',
  };

  assert.equal(shouldRewriteAuthUid(DEFAULT_INTROSPECT_PROFILE, pgAuthProbe), true);
  assert.equal(shouldRewriteAuthUid(DEFAULT_INTROSPECT_PROFILE, supabaseAuthProbe), false);
  assert.equal(shouldSkipAuthUsersUuidFk(DEFAULT_INTROSPECT_PROFILE, pgAuthProbe), true);
  assert.equal(shouldSkipAuthUsersUuidFk(DEFAULT_INTROSPECT_PROFILE, supabaseAuthProbe), false);

  const genericProfile: IntrospectProfile = {
    ignoredSchemas: VENDOR_INTERNAL_SCHEMAS,
    reservedTargetSchemas: CLOUDBASE_RESERVED_SCHEMAS,
    rewriteAuthUid: false,
    skipAuthUsersUuidFk: false,
    inspectSupabaseObjects: false,
    roleStrategy: 'strip',
    allowedTargetRoles: CLOUDBASE_STANDARD_ROLES,
    ignoredVendorExtensions: VENDOR_IGNORED_EXTENSIONS,
  };
  assert.equal(shouldRewriteAuthUid(genericProfile, pgAuthProbe), false);
  assert.equal(shouldSkipAuthUsersUuidFk(genericProfile, pgAuthProbe), false);
});

test('probeTarget classifies target AuthKind, reserved schemas, and unverifiable AK/SK-only state', async () => {
  assert.equal(classifyTargetAuthKind('text'), 'pg-auth');
  assert.equal(classifyTargetAuthKind('character varying'), 'pg-auth');
  assert.equal(classifyTargetAuthKind('uuid'), 'supabase-auth');
  assert.equal(classifyTargetAuthKind(undefined), 'unknown');

  const verified = await probeTarget({
    channel: 'direct',
    runner: {
      exec: async () => undefined,
      query: async (sql: string) => {
        if (sql.includes('FROM pg_class c')) return [{ nspname: 'auth' }, { nspname: 'storage' }] as any;
        if (sql.includes('pg_get_function_result')) return [{ uid_type: 'text' }] as any;
        if (sql.includes('FROM pg_attribute a')) return [{ id_type: 'character varying(64)' }] as any;
        if (sql.includes('FROM pg_roles')) return [{ rolname: 'authenticated' }, { rolname: 'app_custom' }] as any;
        return [];
      },
    },
  });
  assert.equal(verified.status, 'verified');
  assert.equal(verified.channel, 'direct');
  assert.equal(verified.targetAuthKind, 'pg-auth');
  assert.deepEqual(verified.occupiedReservedSchemas, ['auth', 'storage']);
  assert.deepEqual(verified.existingRoles, ['authenticated', 'app_custom']);

  const akskUnverifiable = await probeTarget({ targetRaw: null, authMethod: 'aksk' });
  assert.equal(akskUnverifiable.status, 'unverifiable');
  assert.equal(akskUnverifiable.channel, 'none');
  assert.match(akskUnverifiable.reason ?? '', /AK\/SK/);
});

test('introspectSchema respects IntrospectProfile (ignoredSchemas, inspectSupabaseObjects, vendor extensions)', async () => {
  const executedSql: string[] = [];
  const client = makeMockPgClient({
    schemas: ['public', 'auth', 'rdsadmin'],
    extensions: [
      { extname: 'rds_tools', extversion: '1.0', nspname: 'public' },
      { extname: 'pgcrypto', extversion: '1.3', nspname: 'public' },
    ],
    onQuery: (sql) => executedSql.push(sql),
  });

  const genericProfile: IntrospectProfile = {
    ignoredSchemas: VENDOR_INTERNAL_SCHEMAS,
    reservedTargetSchemas: CLOUDBASE_RESERVED_SCHEMAS,
    rewriteAuthUid: false,
    skipAuthUsersUuidFk: false,
    inspectSupabaseObjects: false,
    roleStrategy: 'strip',
    allowedTargetRoles: CLOUDBASE_STANDARD_ROLES,
    ignoredVendorExtensions: VENDOR_IGNORED_EXTENSIONS,
  };

  const plan = await introspectSchema(client, { profile: genericProfile });
  assert.deepEqual(plan.schemas, ['auth', 'public']);
  assert.equal(executedSql.some((s) => s.includes('supabase_realtime')), false);
  assert.equal(executedSql.some((s) => s.includes('supabase_functions.hooks')), false);
  assert.equal(plan.gaps.some((g) => g.name === 'rds_tools'), false, 'vendor extension must be ignored');
  assert.equal(plan.objects.some((o) => o.key === 'extension:pgcrypto'), true);
});

test('Pre-write blocking (a): unmapped custom-role PERMISSIVE and RESTRICTIVE RLS policies fail with ZERO writes', async () => {
  const client = makeMockPgClient({
    schemas: ['public'],
    tables: [{ oid: 101, nspname: 'public', relname: 'secrets' }],
    columns: [
      {
        attrelid: 101,
        attname: 'id',
        type: 'bigint',
        attnotnull: true,
        attidentity: '',
        attgenerated: '',
        default_expr: null,
      },
    ],
    policies: [
      {
        schemaname: 'public',
        tablename: 'secrets',
        policyname: 'custom_reader_select',
        permissive: 'PERMISSIVE',
        roles: ['app_reader'],
        cmd: 'SELECT',
        qual: 'true',
        with_check: null,
      },
      {
        schemaname: 'public',
        tablename: 'secrets',
        policyname: 'tenant_restrict_guard',
        permissive: 'RESTRICTIVE',
        roles: ['tenant_guard'],
        cmd: 'ALL',
        qual: 'id > 0',
        with_check: 'id > 0',
      },
    ],
  });

  const plan = await introspectSchema(client, { profile: DEFAULT_INTROSPECT_PROFILE });
  assert.equal(plan.objects.filter((o) => o.kind === 'policy').length, 0, 'unmapped policies must not be widened or emitted');
  assert.equal(plan.gaps.filter((g) => g.category === 'role-policy' && g.blocking === true).length, 2);
  const restrictiveGap = plan.gaps.find((g) => g.name === 'public.secrets.tenant_restrict_guard');
  assert.ok(restrictiveGap);
  assert.match(restrictiveGap.reason, /RESTRICTIVE/);

  const dir = mkdtempSync(join(tmpdir(), 'cb-mig-prewrite-unmapped-'));
  const providerName = 'prewrite-unmapped-rls-provider';
  registerSourceProvider({
    name: providerName,
    resolveSource: () => ({ provider: providerName, databaseUrl: 'postgres://mock' }),
    deriveCapabilities: () => ({
      schema: { executable: true, channel: 'migration-api' },
      data: { executable: false, reason: 'disabled' },
      auth: { executable: false, reason: 'disabled' },
      storage: { executable: false, reason: 'disabled' },
      realtime: { executable: false, reason: 'disabled' },
      cron: { executable: false, reason: 'disabled' },
      functions: { executable: false, reason: 'disabled' },
    }),
    getIntrospectProfile: () => DEFAULT_INTROSPECT_PROFILE,
    loadPlan: async () => plan,
  });

  const fetchCalls: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const action = (init?.headers as Record<string, string> | undefined)?.['X-TC-Action'] ?? 'unknown';
    fetchCalls.push(action);
    throw new Error(`unexpected write/API call when pre-write gate must block: ${action}`);
  }) as typeof fetch;

  try {
    const cfg = makeConfig(dir, { provider: providerName });
    const report = await runMigrate(cfg, { modules: ['schema'] });
    assert.equal(report.status, 'failed');
    assert.equal(report.failures.length, 2);
    assert.equal(report.modules.schema, undefined, 'schema module must not execute when blocked pre-write');
    assert.equal(fetchCalls.length, 0, 'blocked migration must perform ZERO target writes / API calls');
  } finally {
    globalThis.fetch = originalFetch;
    unregisterSourceProvider(providerName);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Pre-write blocking (b): explicitly mapped PERMISSIVE and RESTRICTIVE RLS policies pass pre-write gate', async () => {
  const mappedProfile: IntrospectProfile = {
    ...DEFAULT_INTROSPECT_PROFILE,
    roleStrategy: 'map',
    roleMap: {
      app_reader: 'authenticated',
      tenant_guard: 'authenticated',
    },
  };

  const r1 = resolvePolicyRoles(['app_reader'], 'PERMISSIVE', mappedProfile);
  assert.equal(r1.ok, true);
  if (r1.ok) assert.deepEqual(r1.roles, ['authenticated']);

  const r2 = resolvePolicyRoles(['tenant_guard'], 'RESTRICTIVE', mappedProfile);
  assert.equal(r2.ok, true);
  if (r2.ok) assert.deepEqual(r2.roles, ['authenticated']);

  const client = makeMockPgClient({
    schemas: ['public'],
    tables: [{ oid: 101, nspname: 'public', relname: 'secrets' }],
    columns: [
      {
        attrelid: 101,
        attname: 'id',
        type: 'bigint',
        attnotnull: true,
        attidentity: '',
        attgenerated: '',
        default_expr: null,
      },
    ],
    policies: [
      {
        schemaname: 'public',
        tablename: 'secrets',
        policyname: 'custom_reader_select',
        permissive: 'PERMISSIVE',
        roles: ['app_reader'],
        cmd: 'SELECT',
        qual: 'true',
        with_check: null,
      },
      {
        schemaname: 'public',
        tablename: 'secrets',
        policyname: 'tenant_restrict_guard',
        permissive: 'RESTRICTIVE',
        roles: ['tenant_guard'],
        cmd: 'ALL',
        qual: 'id > 0',
        with_check: 'id > 0',
      },
    ],
  });

  const plan = await introspectSchema(client, { profile: mappedProfile });
  assert.equal(plan.gaps.filter((g) => g.blocking).length, 0);
  const policyObjects = plan.objects.filter((o) => o.kind === 'policy');
  assert.equal(policyObjects.length, 2);
  assert.match(
    policyObjects.find((o) => o.key.endsWith('custom_reader_select'))!.sql,
    /FOR SELECT TO "authenticated"/,
  );
  assert.match(
    policyObjects.find((o) => o.key.endsWith('tenant_restrict_guard'))!.sql,
    /AS RESTRICTIVE FOR ALL TO "authenticated"/,
  );

  const dir = mkdtempSync(join(tmpdir(), 'cb-mig-prewrite-mapped-'));
  const providerName = 'prewrite-mapped-rls-provider';
  registerSourceProvider({
    name: providerName,
    resolveSource: () => ({ provider: providerName, databaseUrl: 'postgres://mock' }),
    deriveCapabilities: () => ({
      schema: { executable: true, channel: 'migration-api' },
      data: { executable: false, reason: 'disabled' },
      auth: { executable: false, reason: 'disabled' },
      storage: { executable: false, reason: 'disabled' },
      realtime: { executable: false, reason: 'disabled' },
      cron: { executable: false, reason: 'disabled' },
      functions: { executable: false, reason: 'disabled' },
    }),
    getIntrospectProfile: () => mappedProfile,
    loadPlan: async () => plan,
  });

  const actions: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const action = (init?.headers as Record<string, string> | undefined)?.['X-TC-Action'] ?? 'unknown';
    actions.push(action);
    if (action === 'ListPGUserMigrations') return Response.json({ Response: { Migrations: [] } });
    if (action === 'PreviewPGUserMigrations') return Response.json({ Response: { Executable: true } });
    if (action === 'PushPGUserMigrations') return Response.json({ Response: { TaskId: 'task-1' } });
    if (action === 'DescribeTaskResult') return Response.json({ Response: { Status: 'succeed' } });
    throw new Error(`unexpected action: ${action}`);
  }) as typeof fetch;

  try {
    const cfg = makeConfig(dir, { provider: providerName });
    const report = await runMigrate(cfg, { modules: ['schema'] });
    assert.equal(report.status, 'success', JSON.stringify(report.failures));
    assert.equal(report.modules.schema?.status, 'success');
    assert.ok(actions.includes('PushPGUserMigrations'), 'mapped RLS plan must proceed past pre-write gate');
  } finally {
    globalThis.fetch = originalFetch;
    unregisterSourceProvider(providerName);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Pre-write blocking (c & d): reserved schema collision and unverifiable AK/SK target block with ZERO writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-mig-prewrite-collision-'));
  const reservedPlan: SchemaPlan = {
    schemas: ['auth', 'public'],
    objects: [
      {
        key: 'table:auth.app_tokens',
        kind: 'table',
        schema: 'auth',
        name: 'app_tokens',
        sql: 'CREATE TABLE "auth"."app_tokens" (id bigint);',
        phase: 'pre',
      },
    ],
    gaps: [],
    tables: [],
    sequences: [],
    inventory: { schemas: ['auth', 'public'], extensions: [], objects: [], tables: [], gaps: [] },
    rewrites: [],
  };

  const genericProfile: IntrospectProfile = {
    ...DEFAULT_INTROSPECT_PROFILE,
    ignoredSchemas: VENDOR_INTERNAL_SCHEMAS,
    reservedTargetSchemas: CLOUDBASE_RESERVED_SCHEMAS,
  };

  const cfg = makeConfig(dir, { provider: 'supabase' });
  const capabilities = {
    schema: { executable: true, channel: 'direct' },
    data: { executable: false },
    auth: { executable: false },
    storage: { executable: false },
    realtime: { executable: false },
    cron: { executable: false },
    functions: { executable: false },
  };

  // Occupied reserved schema on verified target -> schema-collision blocker.
  const collisionBlockers = evaluatePreWriteBlocks({
    cfg,
    modules: ['schema'],
    capabilities,
    plan: reservedPlan,
    profile: genericProfile,
    targetProbe: {
      status: 'verified',
      channel: 'direct',
      targetAuthKind: 'pg-auth',
      occupiedReservedSchemas: ['auth'],
    },
  });
  assert.equal(collisionBlockers.length, 1);
  assert.equal(collisionBlockers[0].category, 'schema-collision');
  assert.equal(collisionBlockers[0].name, 'auth');
  assert.equal(collisionBlockers[0].blocking, true);

  // Clean dedicated target DB with empty occupiedReservedSchemas -> passes pre-write gate.
  const cleanBlockers = evaluatePreWriteBlocks({
    cfg,
    modules: ['schema'],
    capabilities,
    plan: reservedPlan,
    profile: genericProfile,
    targetProbe: {
      status: 'verified',
      channel: 'direct',
      targetAuthKind: 'unknown',
      occupiedReservedSchemas: [],
    },
  });
  assert.equal(cleanBlockers.length, 0);

  // AK/SK-only unverifiable target with reserved schema -> blocks runMigrate with ZERO writes.
  const providerName = 'prewrite-aksk-reserved-provider';
  registerSourceProvider({
    name: providerName,
    resolveSource: () => ({ provider: providerName, databaseUrl: 'postgres://mock' }),
    deriveCapabilities: () => ({
      schema: { executable: true, channel: 'migration-api' },
      data: { executable: false, reason: 'disabled' },
      auth: { executable: false, reason: 'disabled' },
      storage: { executable: false, reason: 'disabled' },
      realtime: { executable: false, reason: 'disabled' },
      cron: { executable: false, reason: 'disabled' },
      functions: { executable: false, reason: 'disabled' },
    }),
    getIntrospectProfile: () => genericProfile,
    loadPlan: async () => reservedPlan,
  });

  const fetchCalls: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    fetchCalls.push('called');
    throw new Error('unexpected cloud API write when target is unverifiable');
  }) as typeof fetch;

  try {
    const akskCfg = makeConfig(dir, {
      provider: providerName,
      target: { databaseUrl: undefined, secretId: 'ak', secretKey: 'sk' },
    });
    const report = await runMigrate(akskCfg, { modules: ['schema'] });
    assert.equal(report.status, 'failed');
    assert.equal(report.preflight?.targetProbe?.status, 'unverifiable');
    assert.ok(report.gaps.some((g) => g.category === 'target-unverifiable' && g.name === 'auth' && g.blocking));
    assert.equal(fetchCalls.length, 0, 'unverifiable AK/SK target must execute ZERO writes');

    // Explicit preflight.requireTargetProbe=true on AK/SK-only blocks even for public-only schemas.
    const publicOnlyBlockers = evaluatePreWriteBlocks({
      cfg: makeConfig(dir, { preflight: { requireTargetProbe: true } }),
      modules: ['schema'],
      capabilities,
      plan: { ...reservedPlan, schemas: ['public'] },
      profile: genericProfile,
      targetProbe: { status: 'unverifiable', channel: 'none', targetAuthKind: 'unknown', reason: 'AK/SK only' },
    });
    assert.equal(publicOnlyBlockers.length, 1);
    assert.equal(publicOnlyBlockers[0].category, 'target-unverifiable');
    assert.equal(publicOnlyBlockers[0].name, 'targetProbe');
  } finally {
    globalThis.fetch = originalFetch;
    unregisterSourceProvider(providerName);
    rmSync(dir, { recursive: true, force: true });
  }
});
