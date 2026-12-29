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
  resolveGrantRole,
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
      requireTargetProbe: true,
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
  tableGrants?: Array<{
    nspname: string;
    relname: string;
    relkind: string;
    role: string;
    privilege: string;
  }>;
  schemaGrants?: Array<{ nspname: string; role: string; privilege: string }>;
  constraints?: Array<{
    oid: number;
    connamespace: number;
    nspname: string;
    relname: string;
    conname: string;
    contype: string;
    def: string;
    ref_schema: string | null;
    ref_table: string | null;
    ref_type?: string | null;
    ref_columns?: string[] | null;
  }>;
  views?: Array<{
    nspname: string;
    relname: string;
    def: string;
    reloptions: string[] | null;
    relkind: 'v' | 'm';
  }>;
  onQuery?: (sql: string) => void;
}): PgClient {
  return {
    async query(sql: string) {
      handlers.onQuery?.(sql);
      if (sql.includes('SET search_path')) {
        return { rows: [] };
      }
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
      if (sql.includes('FROM pg_constraint con') && sql.includes("con.contype IN")) {
        return {
          rows: (handlers.constraints ?? []).map((row) => ({
            ...row,
            ref_columns: row.ref_columns ?? (row.ref_type ? ['id'] : null),
          })),
        };
      }
      if (sql.includes('pg_get_viewdef')) {
        return { rows: handlers.views ?? [] };
      }
      if (sql.includes('aclexplode(c.relacl)')) {
        return { rows: handlers.tableGrants ?? [] };
      }
      if (sql.includes('aclexplode(n.nspacl)')) {
        return { rows: handlers.schemaGrants ?? [] };
      }
      return { rows: [] };
    },
  } as unknown as PgClient;
}

function executePgSqlResponse(rows: Array<Record<string, unknown>>): Response {
  return Response.json({
    Response: {
      Columns: rows[0] ? Object.keys(rows[0]) : [],
      Rows: rows.map((row) => JSON.stringify(row)),
    },
  });
}

function verifiedTargetProbeRows(sql: string, occupied: string[] = []): Array<Record<string, unknown>> {
  if (sql.includes('FROM pg_class c') && sql.includes('JOIN pg_namespace n')) {
    return occupied.map((nspname) => ({ nspname }));
  }
  if (sql.includes('pg_typeof(auth.uid())')) return [{ uid_type: 'text' }];
  if (sql.includes('FROM pg_attribute a')) return [{ id_type: 'character varying(64)' }];
  if (sql.includes('FROM pg_roles')) {
    return [{ rolname: 'anon' }, { rolname: 'authenticated' }, { rolname: 'service_role' }];
  }
  return [];
}

function mockCloudApiFetch(
  handlers: {
    occupiedReservedSchemas?: string[];
    failProbe?: boolean;
    onAction?: (action: string, sql?: string) => Response | undefined;
  } = {},
): { actions: string[]; restore: () => void } {
  const actions: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const action = (init?.headers as Record<string, string> | undefined)?.['X-TC-Action'] ?? 'unknown';
    actions.push(action);
    const payload = typeof init?.body === 'string' ? (JSON.parse(init.body) as { Sql?: string }) : {};
    const custom = handlers.onAction?.(action, payload.Sql);
    if (custom) return custom;
    if (action === 'ExecutePGSql') {
      if (handlers.failProbe) {
        return Response.json({ Response: { Error: { Code: 'FailedOperation', Message: 'probe failed' } } });
      }
      return executePgSqlResponse(verifiedTargetProbeRows(payload.Sql ?? '', handlers.occupiedReservedSchemas ?? []));
    }
    throw new Error(`unexpected cloud API action: ${action}`);
  }) as typeof fetch;
  return {
    actions,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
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
  assert.equal(
    shouldRewriteAuthUid(DEFAULT_INTROSPECT_PROFILE, {
      status: 'verified',
      channel: 'direct',
      targetAuthKind: 'unknown',
    }),
    false,
    'unknown auth.uid() type must not silently force UUID rewrite',
  );
  assert.equal(shouldRewriteAuthUid(DEFAULT_INTROSPECT_PROFILE), false);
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
  assert.equal(classifyTargetAuthKind('character varying'), 'unknown');
  assert.equal(classifyTargetAuthKind('varchar'), 'unknown');
  assert.equal(classifyTargetAuthKind('uuid[]'), 'unknown');
  assert.equal(classifyTargetAuthKind('uuid'), 'supabase-auth');
  assert.equal(classifyTargetAuthKind(undefined), 'unknown');

  const verified = await probeTarget({
    channel: 'direct',
    runner: {
      exec: async () => undefined,
      query: async (sql: string) => {
        if (sql.includes('FROM pg_class c')) return [{ nspname: 'auth' }, { nspname: 'storage' }] as any;
        if (sql.includes('pg_typeof(auth.uid())')) return [{ uid_type: 'text' }] as any;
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

  const emptyRoles = await probeTarget({
    channel: 'sql-api',
    runner: {
      exec: async () => undefined,
      query: async (sql: string) => {
        if (sql.includes('FROM pg_roles')) return [];
        if (sql.includes('pg_typeof(auth.uid())')) return [{ uid_type: 'text' }] as any;
        if (sql.includes('FROM pg_attribute a')) return [{ id_type: 'character varying(64)' }] as any;
        return [];
      },
    },
  });
  assert.equal(emptyRoles.status, 'unverifiable');
  assert.match(emptyRoles.reason ?? '', /pg_roles/);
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

  const fetchMock = mockCloudApiFetch({
    onAction: (action) => {
      if (action === 'ExecutePGSql') return undefined;
      throw new Error(`unexpected write/API call when pre-write gate must block: ${action}`);
    },
  });

  try {
    const cfg = makeConfig(dir, { provider: providerName });
    const report = await runMigrate(cfg, { modules: ['schema'] });
    assert.equal(report.status, 'failed');
    assert.equal(report.failures.filter((f) => f.kind === 'prewrite').length, 2);
    assert.equal(report.modules.schema, undefined, 'schema module must not execute when blocked pre-write');
    assert.equal(
      fetchMock.actions.some((a) => a !== 'ExecutePGSql'),
      false,
      'blocked migration must perform ZERO target writes',
    );
  } finally {
    fetchMock.restore();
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

  const fetchMock = mockCloudApiFetch({
    onAction: (action) => {
      if (action === 'ExecutePGSql') return undefined;
      if (action === 'ListPGUserMigrations') return Response.json({ Response: { Migrations: [] } });
      if (action === 'PreviewPGUserMigrations') return Response.json({ Response: { Executable: true } });
      if (action === 'PushPGUserMigrations') return Response.json({ Response: { TaskId: 'task-1' } });
      if (action === 'DescribeTaskResult') return Response.json({ Response: { Status: 'succeed' } });
      return undefined;
    },
  });

  try {
    const cfg = makeConfig(dir, { provider: providerName });
    const report = await runMigrate(cfg, { modules: ['schema'] });
    assert.equal(report.preflight?.targetProbe?.status, 'verified', 'mapped RLS pass-through requires a verified target probe');
    assert.equal(report.status, 'success', JSON.stringify(report.failures));
    assert.equal(report.modules.schema?.status, 'success');
    assert.ok(fetchMock.actions.includes('PushPGUserMigrations'), 'mapped RLS plan must proceed past pre-write gate');
  } finally {
    fetchMock.restore();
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

  const fetchMock = mockCloudApiFetch({
    failProbe: true,
    onAction: (action) => {
      if (action === 'ExecutePGSql') return undefined;
      throw new Error(`unexpected cloud API write when target is unverifiable: ${action}`);
    },
  });

  try {
    const akskCfg = makeConfig(dir, {
      provider: providerName,
      target: { databaseUrl: undefined, secretId: 'ak', secretKey: 'sk' },
    });
    const report = await runMigrate(akskCfg, { modules: ['schema'] });
    assert.equal(report.status, 'failed');
    assert.equal(report.preflight?.targetProbe?.status, 'unverifiable');
    assert.ok(report.gaps.some((g) => g.category === 'target-unverifiable' && g.name === 'auth' && g.blocking));
    assert.equal(
      fetchMock.actions.some((a) => a !== 'ExecutePGSql'),
      false,
      'unverifiable AK/SK target must execute ZERO writes',
    );

    // Default fail-closed: unverifiable target blocks even public-only schemas.
    const publicOnlyBlockers = evaluatePreWriteBlocks({
      cfg: makeConfig(dir),
      modules: ['schema'],
      capabilities,
      plan: { ...reservedPlan, schemas: ['public'] },
      profile: genericProfile,
      targetProbe: { status: 'unverifiable', channel: 'none', targetAuthKind: 'unknown', reason: 'AK/SK only' },
    });
    assert.equal(publicOnlyBlockers.length, 1);
    assert.equal(publicOnlyBlockers[0].category, 'target-unverifiable');
    assert.equal(publicOnlyBlockers[0].name, 'targetProbe');

    // Explicit opt-in bypass is required to skip the probe gate.
    const bypassed = evaluatePreWriteBlocks({
      cfg: makeConfig(dir, { preflight: { requireTargetProbe: false } }),
      modules: ['schema'],
      capabilities,
      plan: { ...reservedPlan, schemas: ['public'] },
      profile: genericProfile,
      targetProbe: { status: 'unverifiable', channel: 'none', targetAuthKind: 'unknown', reason: 'AK/SK only' },
    });
    assert.equal(bypassed.length, 0);
  } finally {
    fetchMock.restore();
    unregisterSourceProvider(providerName);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unknown auth.uid() type is a blocking gap and does not rewrite to UUID', async () => {
  const client = makeMockPgClient({
    schemas: ['public'],
    tables: [{ oid: 101, nspname: 'public', relname: 'todos' }],
    columns: [
      {
        attrelid: 101,
        attname: 'owner_id',
        type: 'uuid',
        attnotnull: true,
        attidentity: '',
        attgenerated: '',
        default_expr: null,
      },
    ],
    policies: [
      {
        schemaname: 'public',
        tablename: 'todos',
        policyname: 'owner_only',
        permissive: 'PERMISSIVE',
        roles: ['authenticated'],
        cmd: 'SELECT',
        qual: 'owner_id = auth.uid()',
        with_check: null,
      },
    ],
  });
  const unknownProbe: TargetProbeContext = {
    status: 'verified',
    channel: 'direct',
    targetAuthKind: 'unknown',
  };
  const plan = await introspectSchema(client, {
    profile: DEFAULT_INTROSPECT_PROFILE,
    targetProbe: unknownProbe,
  });
  assert.equal(plan.rewrites.length, 0, 'unknown auth.uid() type must not emit UUID rewrites');
  assert.ok(plan.gaps.some((g) => g.category === 'auth-uid-unknown' && g.blocking === true));
  const policy = plan.objects.find((o) => o.kind === 'policy');
  assert.ok(policy);
  assert.equal(policy!.sql.includes('auth.uid()::uuid'), false);
});

test('schema,storage + API-key-only + blocking role-policy gap writes ZERO storage objects', async () => {
  const { createServer } = await import('node:http');
  const dir = mkdtempSync(join(tmpdir(), 'cb-mig-schema-storage-block-'));
  const storageWrites: string[] = [];
  const sourceServer = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/storage/v1/bucket') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([{ id: 'assets', name: 'assets', public: false, created_at: '2026-01-01T00:00:00Z' }]));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  const targetServer = createServer((req, res) => {
    storageWrites.push(`${req.method} ${req.url}`);
    res.writeHead(500);
    res.end('storage must not be written when pre-write gate blocks');
  });
  await new Promise<void>((r) => sourceServer.listen(0, '127.0.0.1', r));
  await new Promise<void>((r) => targetServer.listen(0, '127.0.0.1', r));
  const sourcePort = (sourceServer.address() as { port: number }).port;
  const targetPort = (targetServer.address() as { port: number }).port;

  const blockingPlan: SchemaPlan = {
    schemas: ['public'],
    objects: [],
    gaps: [
      {
        category: 'role-policy',
        name: 'public.secrets.tenant_restrict_guard',
        reason: 'RESTRICTIVE RLS policy uses unmapped custom role',
        blocking: true,
      },
    ],
    tables: [],
    sequences: [],
    inventory: { schemas: ['public'], extensions: [], objects: [], tables: [], gaps: [] },
    rewrites: [],
  };
  const providerName = 'prewrite-schema-storage-block-provider';
  registerSourceProvider({
    name: providerName,
    resolveSource: () => ({
      provider: providerName,
      apiUrl: `http://127.0.0.1:${sourcePort}`,
      serviceRoleKey: 'source-key',
      databaseUrl: 'postgres://mock',
    }),
    deriveCapabilities: () => ({
      schema: { executable: false, reason: 'API-key-only cannot run schema' },
      data: { executable: false, reason: 'disabled' },
      auth: { executable: false, reason: 'disabled' },
      storage: { executable: true, channel: 'storage-api' },
      realtime: { executable: false, reason: 'disabled' },
      cron: { executable: false, reason: 'disabled' },
      functions: { executable: false, reason: 'disabled' },
    }),
    getIntrospectProfile: () => DEFAULT_INTROSPECT_PROFILE,
    loadPlan: async () => blockingPlan,
  });

  try {
    const cfg = makeConfig(dir, {
      provider: providerName,
      source: {
        apiUrl: `http://127.0.0.1:${sourcePort}`,
        serviceRoleKey: 'source-key',
        databaseUrl: 'postgres://mock',
      },
      target: {
        apiKey: 'target-api-key',
        gatewayUrl: `http://127.0.0.1:${targetPort}`,
        secretId: undefined,
        secretKey: undefined,
        databaseUrl: undefined,
      },
      preflight: { requireTargetProbe: false },
    });
    cfg.modules.storage.enabled = true;
    cfg.modules.storage.gatewayUrl = `http://127.0.0.1:${targetPort}`;
    const report = await runMigrate(cfg, { modules: ['schema', 'storage'] });
    assert.equal(report.status, 'failed');
    assert.ok(report.failures.some((f) => f.kind === 'prewrite' && f.key.includes('role-policy')));
    assert.equal(report.modules.storage, undefined, 'storage must not execute after a pre-write blocker');
    assert.equal(storageWrites.length, 0, 'schema,storage blocker must produce ZERO Storage writes');
  } finally {
    unregisterSourceProvider(providerName);
    await new Promise<void>((r) => sourceServer.close(() => r()));
    await new Promise<void>((r) => targetServer.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('schema-excluded data-included table with RESTRICTIVE custom-role policy blocks pre-write', async () => {
  const client = makeMockPgClient({
    schemas: ['public'],
    tables: [{ oid: 202, nspname: 'public', relname: 'secrets' }],
    columns: [
      {
        attrelid: 202,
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
        policyname: 'tenant_restrict_guard',
        permissive: 'RESTRICTIVE',
        roles: ['tenant_guard'],
        cmd: 'ALL',
        qual: 'id > 0',
        with_check: 'id > 0',
      },
    ],
  });
  const plan = await introspectSchema(client, {
    profile: DEFAULT_INTROSPECT_PROFILE,
    excludeTables: ['public.secrets'],
  });
  assert.equal(plan.objects.some((o) => o.kind === 'table' && o.name === 'secrets'), false);
  assert.equal(plan.objects.some((o) => o.kind === 'policy'), false);
  const gap = plan.gaps.find((g) => g.category === 'role-policy' && g.name === 'public.secrets.tenant_restrict_guard');
  assert.ok(gap, 'data-selected schema-excluded table must still inspect RESTRICTIVE policies');
  assert.equal(gap!.blocking, true);

  const dir = mkdtempSync(join(tmpdir(), 'cb-mig-data-policy-block-'));
  const providerName = 'prewrite-data-policy-provider';
  registerSourceProvider({
    name: providerName,
    resolveSource: () => ({ provider: providerName, databaseUrl: 'postgres://mock' }),
    deriveCapabilities: () => ({
      schema: { executable: true, channel: 'migration-api' },
      data: { executable: true, channel: 'sql-api' },
      auth: { executable: false, reason: 'disabled' },
      storage: { executable: false, reason: 'disabled' },
      realtime: { executable: false, reason: 'disabled' },
      cron: { executable: false, reason: 'disabled' },
      functions: { executable: false, reason: 'disabled' },
    }),
    getIntrospectProfile: () => DEFAULT_INTROSPECT_PROFILE,
    loadPlan: async () => plan,
  });
  const fetchMock = mockCloudApiFetch({
    onAction: (action) => {
      if (action === 'ExecutePGSql') return undefined;
      throw new Error(`unexpected write after data-table policy blocker: ${action}`);
    },
  });
  try {
    const cfg = makeConfig(dir, { provider: providerName });
    cfg.modules.data.enabled = true;
    cfg.modules.schema.excludeTables = ['public.secrets'];
    const report = await runMigrate(cfg, { modules: ['schema', 'data'] });
    assert.equal(report.status, 'failed');
    assert.ok(report.gaps.some((g) => g.category === 'role-policy' && g.blocking));
    assert.equal(fetchMock.actions.some((a) => a !== 'ExecutePGSql'), false);
  } finally {
    fetchMock.restore();
    unregisterSourceProvider(providerName);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('quoted mixed-case and whitespace PostgreSQL role names do not match standard roles', () => {
  const mixed = resolvePolicyRoles(['Authenticated'], 'PERMISSIVE', DEFAULT_INTROSPECT_PROFILE);
  assert.equal(mixed.ok, false);
  if (!mixed.ok) assert.deepEqual(mixed.unmappedRoles, ['Authenticated']);

  const spacedPublic = resolvePolicyRoles([' public '], 'RESTRICTIVE', DEFAULT_INTROSPECT_PROFILE);
  assert.equal(spacedPublic.ok, false);
  if (!spacedPublic.ok) assert.deepEqual(spacedPublic.unmappedRoles, [' public ']);

  const quotedPublic = resolvePolicyRoles(['PUBLIC'], 'PERMISSIVE', DEFAULT_INTROSPECT_PROFILE);
  assert.equal(quotedPublic.ok, false);
  if (!quotedPublic.ok) assert.deepEqual(quotedPublic.unmappedRoles, ['PUBLIC']);

  const canonical = resolvePolicyRoles(['authenticated', 'public'], 'PERMISSIVE', DEFAULT_INTROSPECT_PROFILE);
  assert.equal(canonical.ok, true);
  if (canonical.ok) assert.deepEqual(canonical.roles, ['authenticated', 'public']);

  assert.equal(resolveGrantRole('Authenticated', DEFAULT_INTROSPECT_PROFILE), null);
  assert.equal(resolveGrantRole('authenticated', DEFAULT_INTROSPECT_PROFILE), 'authenticated');
});

test('unmapped custom-role GRANTs are reported as introspection gaps', async () => {
  const client = makeMockPgClient({
    schemas: ['public'],
    tables: [{ oid: 303, nspname: 'public', relname: 'docs' }],
    columns: [
      {
        attrelid: 303,
        attname: 'id',
        type: 'bigint',
        attnotnull: true,
        attidentity: '',
        attgenerated: '',
        default_expr: null,
      },
    ],
    tableGrants: [
      { nspname: 'public', relname: 'docs', relkind: 'r', role: 'app_reader', privilege: 'SELECT' },
      { nspname: 'public', relname: 'docs', relkind: 'r', role: 'authenticated', privilege: 'SELECT' },
    ],
    schemaGrants: [{ nspname: 'public', role: 'app_reader', privilege: 'USAGE' }],
  });
  const plan = await introspectSchema(client, { profile: DEFAULT_INTROSPECT_PROFILE });
  assert.ok(plan.gaps.some((g) => g.category === 'role-grant' && g.name === 'public.docs.app_reader'));
  assert.ok(plan.gaps.some((g) => g.category === 'role-grant' && g.name === 'public.SCHEMA public.app_reader'));
  assert.equal(plan.objects.some((o) => o.kind === 'grant' && o.sql.includes('app_reader')), false);
  assert.ok(plan.objects.some((o) => o.kind === 'grant' && o.sql.includes('"authenticated"')));
});

test('orchestrator blocks occupied reserved schema and allows a clean reserved schema after verified probe', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-mig-reserved-e2e-'));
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
  const providerName = 'prewrite-reserved-e2e-provider';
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

  const occupiedMock = mockCloudApiFetch({
    occupiedReservedSchemas: ['auth'],
    onAction: (action) => {
      if (action === 'ExecutePGSql') return undefined;
      throw new Error(`occupied reserved schema must not write: ${action}`);
    },
  });
  try {
    const cfg = makeConfig(dir, { provider: providerName });
    const occupied = await runMigrate(cfg, { modules: ['schema'] });
    assert.equal(occupied.status, 'failed');
    assert.equal(occupied.preflight?.targetProbe?.status, 'verified');
    assert.ok(occupied.gaps.some((g) => g.category === 'schema-collision' && g.name === 'auth' && g.blocking));
    assert.equal(occupied.modules.schema, undefined);
    assert.equal(occupiedMock.actions.some((a) => a !== 'ExecutePGSql'), false);
  } finally {
    occupiedMock.restore();
  }

  const cleanMock = mockCloudApiFetch({
    occupiedReservedSchemas: [],
    onAction: (action) => {
      if (action === 'ExecutePGSql') return undefined;
      if (action === 'ListPGUserMigrations') return Response.json({ Response: { Migrations: [] } });
      if (action === 'PreviewPGUserMigrations') return Response.json({ Response: { Executable: true } });
      if (action === 'PushPGUserMigrations') return Response.json({ Response: { TaskId: 'task-clean' } });
      if (action === 'DescribeTaskResult') return Response.json({ Response: { Status: 'succeed' } });
      return undefined;
    },
  });
  try {
    const cfg = makeConfig(dir, { provider: providerName });
    const clean = await runMigrate(cfg, { modules: ['schema'] });
    assert.equal(clean.preflight?.targetProbe?.status, 'verified');
    assert.equal(clean.status, 'success', JSON.stringify(clean.failures));
    assert.equal(clean.modules.schema?.status, 'success');
    assert.ok(cleanMock.actions.includes('PushPGUserMigrations'));
  } finally {
    cleanMock.restore();
    unregisterSourceProvider(providerName);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SQL API ExecutePGSql response with only RequestId is unverifiable and blocks writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-mig-sqlapi-empty-probe-'));
  const providerName = 'prewrite-sqlapi-empty-probe-provider';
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
    loadPlan: async () => ({
      schemas: ['public'],
      objects: [
        {
          key: 'table:public.t',
          kind: 'table',
          schema: 'public',
          name: 't',
          sql: 'CREATE TABLE public.t (id int);',
          phase: 'pre',
        },
      ],
      gaps: [],
      tables: [],
      sequences: [],
      inventory: { schemas: ['public'], extensions: [], objects: [], tables: [], gaps: [] },
      rewrites: [],
    }),
  });

  const actions: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const action = (init?.headers as Record<string, string> | undefined)?.['X-TC-Action'] ?? 'unknown';
    actions.push(action);
    if (action === 'ExecutePGSql') {
      return Response.json({ Response: { RequestId: 'req-missing-rows' } });
    }
    throw new Error(`unexpected write after malformed SQL API probe: ${action}`);
  }) as typeof fetch;

  try {
    const cfg = makeConfig(dir, { provider: providerName });
    const report = await runMigrate(cfg, { modules: ['schema'] });
    assert.equal(report.preflight?.targetProbe?.status, 'unverifiable');
    assert.match(report.preflight?.targetProbe?.reason ?? '', /Rows|探测失败|无法核实/);
    assert.equal(report.status, 'failed');
    assert.ok(report.gaps.some((g) => g.category === 'target-unverifiable' && g.blocking));
    assert.equal(report.modules.schema, undefined);
    assert.equal(actions.some((a) => a !== 'ExecutePGSql'), false, 'malformed SQL API probe must perform ZERO writes');
  } finally {
    globalThis.fetch = originalFetch;
    unregisterSourceProvider(providerName);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DEFAULT-only auth.uid() on unknown target type emits blocking auth-uid-unknown gap', async () => {
  const client = makeMockPgClient({
    schemas: ['public'],
    tables: [{ oid: 401, nspname: 'public', relname: 'docs' }],
    columns: [
      {
        attrelid: 401,
        attname: 'owner_id',
        type: 'uuid',
        attnotnull: false,
        attidentity: '',
        attgenerated: '',
        default_expr: 'auth.uid()',
      },
    ],
  });
  const plan = await introspectSchema(client, {
    profile: DEFAULT_INTROSPECT_PROFILE,
    targetProbe: { status: 'verified', channel: 'direct', targetAuthKind: 'unknown' },
  });
  assert.equal(plan.objects.some((o) => o.kind === 'policy'), false);
  assert.equal(plan.objects.some((o) => o.kind === 'view' || o.kind === 'matview'), false);
  assert.ok(plan.objects.some((o) => o.kind === 'table' && o.sql.includes('DEFAULT auth.uid()')));
  assert.ok(plan.gaps.some((g) => g.category === 'auth-uid-unknown' && g.blocking === true));
});

test('VIEW-only auth.uid() on unknown target type emits blocking auth-uid-unknown gap', async () => {
  const client = makeMockPgClient({
    schemas: ['public'],
    views: [
      {
        nspname: 'public',
        relname: 'my_docs',
        def: 'SELECT id FROM public.docs WHERE owner_id = auth.uid()',
        reloptions: null,
        relkind: 'v',
      },
    ],
  });
  const plan = await introspectSchema(client, {
    profile: DEFAULT_INTROSPECT_PROFILE,
    targetProbe: { status: 'verified', channel: 'direct', targetAuthKind: 'unknown' },
  });
  assert.equal(plan.objects.some((o) => o.kind === 'policy'), false);
  assert.equal(plan.objects.some((o) => o.sql.includes('DEFAULT auth.uid()')), false);
  assert.ok(plan.objects.some((o) => o.kind === 'view' && o.sql.includes('auth.uid()')));
  assert.ok(plan.gaps.some((g) => g.category === 'auth-uid-unknown' && g.blocking === true));
});

async function runMalformedSqlApiProbeMigrate(
  label: string,
  executePgSqlResponse: () => Response,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), `cb-mig-${label}-`));
  const providerName = `prewrite-${label}-provider`;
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
    loadPlan: async () => ({
      schemas: ['public'],
      objects: [
        {
          key: 'table:public.t',
          kind: 'table',
          schema: 'public',
          name: 't',
          sql: 'CREATE TABLE public.t (id int);',
          phase: 'pre',
        },
      ],
      gaps: [],
      tables: [],
      sequences: [],
      inventory: { schemas: ['public'], extensions: [], objects: [], tables: [], gaps: [] },
      rewrites: [],
    }),
  });

  const actions: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const action = (init?.headers as Record<string, string> | undefined)?.['X-TC-Action'] ?? 'unknown';
    actions.push(action);
    if (action === 'ExecutePGSql') return executePgSqlResponse();
    throw new Error(`unexpected write after malformed SQL API probe: ${action}`);
  }) as typeof fetch;

  try {
    const cfg = makeConfig(dir, { provider: providerName });
    const report = await runMigrate(cfg, { modules: ['schema'] });
    assert.equal(report.preflight?.targetProbe?.status, 'unverifiable');
    assert.equal(report.status, 'failed');
    assert.ok(report.gaps.some((g) => g.category === 'target-unverifiable' && g.blocking));
    assert.equal(report.modules.schema, undefined);
    assert.equal(actions.some((a) => a !== 'ExecutePGSql'), false, 'malformed SQL API probe must perform ZERO writes');
  } finally {
    globalThis.fetch = originalFetch;
    unregisterSourceProvider(providerName);
    rmSync(dir, { recursive: true, force: true });
  }
}

test('SQL API positional array rows without Columns fail probe and block writes', async () => {
  await runMalformedSqlApiProbeMigrate('sqlapi-array-no-columns', () =>
    Response.json({
      Response: {
        RequestId: 'req-array-no-columns',
        Rows: ['["authenticated"]'],
      },
    }),
  );
});

test('SQL API empty object probe rows fail closed instead of coercing undefined fields', async () => {
  await runMalformedSqlApiProbeMigrate('sqlapi-empty-object-row', () =>
    Response.json({
      Response: {
        RequestId: 'req-empty-object',
        Columns: ['rolname'],
        Rows: ['{}'],
      },
    }),
  );
});

test('auth.uid() DEFAULT on a schema-and-data excluded table does not block an unrelated selected table', async () => {
  const client = makeMockPgClient({
    schemas: ['public'],
    tables: [
      { oid: 501, nspname: 'public', relname: 'todos' },
      { oid: 502, nspname: 'public', relname: 'secrets' },
    ],
    columns: [
      {
        attrelid: 501,
        attname: 'id',
        type: 'bigint',
        attnotnull: true,
        attidentity: '',
        attgenerated: '',
        default_expr: null,
      },
      {
        attrelid: 502,
        attname: 'owner_id',
        type: 'uuid',
        attnotnull: false,
        attidentity: '',
        attgenerated: '',
        default_expr: 'auth.uid()',
      },
    ],
  });
  const plan = await introspectSchema(client, {
    profile: DEFAULT_INTROSPECT_PROFILE,
    excludeTables: ['public.secrets'],
    dataExcludeTables: ['public.secrets'],
    targetProbe: { status: 'verified', channel: 'direct', targetAuthKind: 'unknown' },
  });
  assert.ok(plan.objects.some((o) => o.kind === 'table' && o.name === 'todos'));
  assert.equal(plan.objects.some((o) => o.kind === 'table' && o.name === 'secrets'), false);
  assert.equal(
    plan.gaps.some((g) => g.category === 'auth-uid-unknown'),
    false,
    'excluded table DEFAULT auth.uid() must not block unrelated selected tables',
  );

  const dir = mkdtempSync(join(tmpdir(), 'cb-mig-excluded-default-'));
  const providerName = 'prewrite-excluded-default-provider';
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
  const fetchMock = mockCloudApiFetch({
    onAction: (action) => {
      if (action === 'ExecutePGSql') return undefined;
      if (action === 'ListPGUserMigrations') return Response.json({ Response: { Migrations: [] } });
      if (action === 'PreviewPGUserMigrations') return Response.json({ Response: { Executable: true } });
      if (action === 'PushPGUserMigrations') return Response.json({ Response: { TaskId: 'task-excluded-default' } });
      if (action === 'DescribeTaskResult') return Response.json({ Response: { Status: 'succeed' } });
      return undefined;
    },
  });
  try {
    const cfg = makeConfig(dir, { provider: providerName });
    cfg.modules.schema.excludeTables = ['public.secrets'];
    cfg.modules.data.excludeTables = ['public.secrets'];
    const report = await runMigrate(cfg, { modules: ['schema'] });
    assert.equal(report.status, 'success', JSON.stringify(report.failures));
    assert.equal(report.modules.schema?.status, 'success');
    assert.ok(fetchMock.actions.includes('PushPGUserMigrations'));
  } finally {
    fetchMock.restore();
    unregisterSourceProvider(providerName);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('probeTarget uses live pg_typeof(auth.uid()) and fail-closes on missing or malformed uid_type', async () => {
  const seen: string[] = [];
  const supabaseAuth = await probeTarget({
    channel: 'direct',
    runner: {
      exec: async () => undefined,
      query: async (sql: string) => {
        seen.push(sql);
        if (sql.includes('FROM pg_class c')) return [] as any;
        if (sql.includes('pg_typeof(auth.uid())')) return [{ uid_type: 'uuid' }] as any;
        if (sql.includes('FROM pg_attribute a')) return [{ id_type: 'uuid' }] as any;
        if (sql.includes('FROM pg_roles')) return [{ rolname: 'authenticated' }] as any;
        return [];
      },
    },
  });
  assert.equal(seen.some((sql) => sql.includes('pg_typeof(auth.uid())')), true);
  assert.equal(seen.some((sql) => sql.includes('pg_get_function_result')), false);
  assert.equal(supabaseAuth.status, 'verified');
  assert.equal(supabaseAuth.targetAuthKind, 'supabase-auth');
  assert.equal(supabaseAuth.authUidReturnType, 'uuid');

  const missingUid = await probeTarget({
    channel: 'sql-api',
    runner: {
      exec: async () => undefined,
      query: async (sql: string) => {
        if (sql.includes('FROM pg_roles')) return [{ rolname: 'authenticated' }] as any;
        if (sql.includes('pg_typeof(auth.uid())')) return [] as any;
        return [];
      },
    },
  });
  assert.equal(missingUid.status, 'unverifiable');
  assert.equal(missingUid.targetAuthKind, 'unknown');

  const malformedUid = await probeTarget({
    channel: 'direct',
    runner: {
      exec: async () => undefined,
      query: async (sql: string) => {
        if (sql.includes('FROM pg_roles')) return [{ rolname: 'authenticated' }] as any;
        if (sql.includes('pg_typeof(auth.uid())')) return [{ uid_type: '' }] as any;
        return [];
      },
    },
  });
  assert.equal(malformedUid.status, 'unverifiable');
  assert.match(malformedUid.reason ?? '', /uid_type/);
});

test('verified pg-auth rewrites DEFAULT/VIEW/MATVIEW auth.uid() and skips uuid auth.users FK', async () => {
  const client = makeMockPgClient({
    schemas: ['public'],
    tables: [{ oid: 701, nspname: 'public', relname: 'docs' }],
    columns: [
      {
        attrelid: 701,
        attname: 'owner_id',
        type: 'uuid',
        attnotnull: false,
        attidentity: '',
        attgenerated: '',
        default_expr: 'auth.uid()',
      },
    ],
    constraints: [
      {
        oid: 1,
        connamespace: 1,
        nspname: 'public',
        relname: 'docs',
        conname: 'docs_owner_id_fkey',
        contype: 'f',
        def: 'FOREIGN KEY (owner_id) REFERENCES auth.users(id)',
        ref_schema: 'auth',
        ref_table: 'users',
        ref_type: 'uuid',
      },
    ],
    views: [
      {
        nspname: 'public',
        relname: 'my_docs',
        def: 'SELECT owner_id FROM public.docs WHERE owner_id = auth.uid()',
        reloptions: null,
        relkind: 'v',
      },
      {
        nspname: 'public',
        relname: 'docs_snapshot',
        def: 'SELECT owner_id FROM public.docs WHERE owner_id = auth.uid()',
        reloptions: null,
        relkind: 'm',
      },
    ],
  });
  const plan = await introspectSchema(client, {
    profile: DEFAULT_INTROSPECT_PROFILE,
    targetProbe: {
      status: 'verified',
      channel: 'direct',
      targetAuthKind: 'pg-auth',
      authUidReturnType: 'text',
      authUsersIdType: 'character varying(64)',
    },
  });
  assert.ok(plan.objects.some((o) => o.kind === 'table' && o.sql.includes('DEFAULT auth.uid()::uuid')));
  assert.ok(plan.objects.some((o) => o.kind === 'view' && o.sql.includes('auth.uid()::uuid')));
  assert.ok(plan.objects.some((o) => o.kind === 'matview' && o.sql.includes('auth.uid()::uuid')));
  assert.equal(plan.objects.some((o) => o.key === 'constraint:public.docs.docs_owner_id_fkey'), false);
  assert.ok(plan.gaps.some((g) => g.category === 'foreign-key'));
  assert.equal(plan.gaps.some((g) => g.category === 'auth-uid-unknown'), false);
});

test('verified supabase-auth preserves auth.uid() expressions and auth.users FK', async () => {
  const client = makeMockPgClient({
    schemas: ['public'],
    tables: [{ oid: 801, nspname: 'public', relname: 'docs' }],
    columns: [
      {
        attrelid: 801,
        attname: 'owner_id',
        type: 'uuid',
        attnotnull: false,
        attidentity: '',
        attgenerated: '',
        default_expr: 'auth.uid()',
      },
    ],
    constraints: [
      {
        oid: 2,
        connamespace: 1,
        nspname: 'public',
        relname: 'docs',
        conname: 'docs_owner_id_fkey',
        contype: 'f',
        def: 'FOREIGN KEY (owner_id) REFERENCES auth.users(id)',
        ref_schema: 'auth',
        ref_table: 'users',
        ref_type: 'uuid',
      },
    ],
    policies: [
      {
        schemaname: 'public',
        tablename: 'docs',
        policyname: 'docs_owner',
        permissive: 'PERMISSIVE',
        roles: ['authenticated'],
        cmd: 'ALL',
        qual: 'owner_id = auth.uid()',
        with_check: 'owner_id = auth.uid()',
      },
    ],
    views: [
      {
        nspname: 'public',
        relname: 'my_docs',
        def: 'SELECT owner_id FROM public.docs WHERE owner_id = auth.uid()',
        reloptions: null,
        relkind: 'v',
      },
      {
        nspname: 'public',
        relname: 'docs_snapshot',
        def: 'SELECT owner_id FROM public.docs WHERE owner_id = auth.uid()',
        reloptions: null,
        relkind: 'm',
      },
    ],
  });
  const plan = await introspectSchema(client, {
    profile: DEFAULT_INTROSPECT_PROFILE,
    targetProbe: {
      status: 'verified',
      channel: 'direct',
      targetAuthKind: 'supabase-auth',
      authUidReturnType: 'uuid',
      authUsersIdType: 'uuid',
    },
  });
  assert.equal(plan.rewrites.length, 0);
  assert.ok(plan.objects.some((o) => o.kind === 'table' && o.sql.includes('DEFAULT auth.uid()') && !o.sql.includes('::uuid')));
  assert.ok(plan.objects.some((o) => o.kind === 'view' && o.sql.includes('auth.uid()') && !o.sql.includes('::uuid')));
  assert.ok(plan.objects.some((o) => o.kind === 'matview' && o.sql.includes('auth.uid()') && !o.sql.includes('::uuid')));
  assert.ok(plan.objects.some((o) => o.key === 'constraint:public.docs.docs_owner_id_fkey'));
  assert.equal(plan.gaps.some((g) => g.category === 'foreign-key'), false);
  const policy = plan.objects.find((o) => o.key === 'policy:public.docs.docs_owner');
  assert.ok(policy);
  assert.equal(policy!.sql.includes('auth.uid()::uuid'), false);
});

test('MATVIEW-only auth.uid() on unknown target type emits blocking auth-uid-unknown gap', async () => {
  const client = makeMockPgClient({
    schemas: ['public'],
    views: [
      {
        nspname: 'public',
        relname: 'docs_snapshot',
        def: 'SELECT id FROM public.docs WHERE owner_id = auth.uid()',
        reloptions: null,
        relkind: 'm',
      },
    ],
  });
  const plan = await introspectSchema(client, {
    profile: DEFAULT_INTROSPECT_PROFILE,
    targetProbe: { status: 'verified', channel: 'direct', targetAuthKind: 'unknown' },
  });
  assert.ok(plan.objects.some((o) => o.kind === 'matview' && o.sql.includes('auth.uid()') && !o.sql.includes('::uuid')));
  assert.ok(plan.gaps.some((g) => g.category === 'auth-uid-unknown' && g.blocking === true));
});
