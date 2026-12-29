import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { StateStore } from './state.ts';
import { createTarget, DirectTarget } from './target/index.ts';
import type { Target } from './target/target.ts';
import type { PgClient } from './pg.ts';
import type { SchemaPlan } from './schema/introspect.ts';
import { runSchemaModule } from './modules/schema.ts';
import { runSchemaViaMigrationApi } from './modules/schemaMigrationApi.ts';
import { runDataModule } from './modules/data.ts';
import { runDataViaSqlApi } from './modules/dataSqlApi.ts';
import { runAuthViaSqlApi } from './modules/authSqlApi.ts';
import { SqlApiClient } from './target/sqlApi.ts';
import { runAuthModule } from './modules/auth.ts';
import { runFunctionsModule } from './modules/functions/index.ts';
import { scanFunctions, toCompatReport } from './modules/functions/scan.ts';
import { verifyFunctionsModule, verifyWithConnections } from './verify/verify.ts';
import { verifyViaSqlApi } from './verify/verifySqlApi.ts';
import { runRealtimeModule } from './modules/realtime.ts';
import { runCronModule } from './modules/cron.ts';
import { inventoryStorage, runStorageModule, verifyStorageModule } from './modules/storage.ts';
import {
  deriveCapabilities,
  describeAuthMethod,
  evaluatePreWriteBlocks,
  isBlockingGap,
  probeTarget,
  runPreflight,
  type PreflightResult,
} from './preflight.ts';
import { getSourceProvider } from './providers/registry.ts';
import type { LoadPlanOptions } from './providers/types.ts';
import type {
  FunctionCompatReport,
  GapReportItem,
  MigrationReport,
  ModuleName,
  ResolvedConfig,
  StorageInventorySummary,
  TargetProbeContext,
  VerificationItem,
} from './types.ts';

export const ALL_MODULES: readonly ModuleName[] = [
  'schema',
  'data',
  'auth',
  'storage',
  'realtime',
  'cron',
  'functions',
];

export const DB_MODULES: ReadonlySet<ModuleName> = new Set<ModuleName>([
  'schema',
  'data',
  'auth',
  'realtime',
  'cron',
]);

export interface InventoryOptions {
  modules?: ModuleName[];
}

export interface MigrateOptions {
  modules?: ModuleName[];
  failFast?: boolean;
  force?: boolean;
}

export function resolveSelectedModules(
  cfg: ResolvedConfig,
  requestedModules?: readonly ModuleName[],
): ModuleName[] {
  const configured = ALL_MODULES.filter((m) => cfg.modules[m].enabled);
  if (!requestedModules?.length) return configured;
  return configured.filter((m) => requestedModules.includes(m));
}

export function modulesNeedDatabase(
  cfg: ResolvedConfig,
  modules: readonly ModuleName[],
  mode: 'inventory' | 'migrate' | 'verify',
): boolean {
  if (mode === 'migrate') {
    return modules.some(
      (m) => DB_MODULES.has(m) && !(m === 'data' && cfg.modules.data.transport === 'dts'),
    );
  }
  return modules.some((m) => DB_MODULES.has(m));
}

function emptyPlan(): SchemaPlan {
  return {
    schemas: [],
    objects: [],
    gaps: [],
    tables: [],
    sequences: [],
    inventory: { schemas: [], extensions: [], objects: [], tables: [], gaps: [] },
    rewrites: [],
  };
}

export async function loadPlan(cfg: ResolvedConfig, options?: LoadPlanOptions): Promise<SchemaPlan> {
  const provider = getSourceProvider(cfg.source.provider);
  if (!provider.loadPlan) {
    throw new Error(`源提供商 ${provider.name} 不支持结构自省（loadPlan）`);
  }
  return provider.loadPlan(cfg, options);
}

export async function probeConfiguredTarget(
  cfg: ResolvedConfig,
  options: {
    targetRaw?: PgClient | null;
    reservedSchemas?: ReadonlySet<string>;
    authMethod?: PreflightResult['authMethod'];
    /** When set, probe only this writer channel. Never reopen a different channel. */
    writeChannel?: 'direct' | 'sql-api' | 'none';
    allowDirectReconnect?: boolean;
  } = {},
): Promise<TargetProbeContext> {
  const authMethod = options.authMethod ?? (await runPreflight(cfg)).authMethod;
  const hasAkSk = authMethod === 'aksk' || Boolean(cfg.target.secretId && cfg.target.secretKey);
  let ownedTarget: Target | null = null;
  let targetRaw = options.targetRaw ?? null;
  const writeChannel = options.writeChannel;
  try {
    const mayReconnectDirect =
      options.allowDirectReconnect !== false &&
      writeChannel !== 'sql-api' &&
      writeChannel !== 'none';
    if (!targetRaw && cfg.target.databaseUrl && mayReconnectDirect) {
      try {
        ownedTarget = await createTarget(cfg);
        targetRaw = ownedTarget instanceof DirectTarget ? ownedTarget.raw : null;
      } catch {
        targetRaw = null;
      }
    }
    if (writeChannel === 'direct' && !targetRaw) {
      return {
        status: 'unverifiable',
        channel: 'direct',
        targetAuthKind: 'unknown',
        reason: '写通道为直连，但目标 PG 连接不可用，无法在直连通道核实目标库状态',
      };
    }
    const useSqlApi = writeChannel === 'sql-api' || (!writeChannel && !targetRaw && hasAkSk);
    const sqlApi = useSqlApi && hasAkSk ? new SqlApiClient(cfg) : null;
    if (writeChannel === 'sql-api' && !sqlApi) {
      return {
        status: 'unverifiable',
        channel: 'sql-api',
        targetAuthKind: 'unknown',
        reason: '写通道为 SQL API，但缺少可用于探测的 AK/SK，无法核实目标库状态',
      };
    }
    return await probeTarget({
      targetRaw: writeChannel === 'sql-api' ? null : targetRaw,
      sqlApi,
      allowSqlApiProbe: Boolean(sqlApi),
      channel: writeChannel === 'sql-api' || (!targetRaw && sqlApi) ? 'sql-api' : targetRaw ? 'direct' : undefined,
      reservedSchemas: options.reservedSchemas,
      authMethod,
      hasAkSk,
    });
  } finally {
    if (ownedTarget) await ownedTarget.close().catch(() => undefined);
  }
}

function selectedWriteChannel(
  capabilities: PreflightResult['capabilities'],
  targetRaw: PgClient | null,
): 'direct' | 'sql-api' | 'none' {
  const channels = [capabilities.schema?.channel, capabilities.data?.channel, capabilities.auth?.channel];
  if (channels.includes('sql-api') || channels.includes('migration-api')) return 'sql-api';
  if (targetRaw) return 'direct';
  if (channels.includes('direct')) return 'direct';
  return 'none';
}

export async function runInventory(
  cfg: ResolvedConfig,
  options: InventoryOptions = {},
): Promise<{
  plan: SchemaPlan;
  functions?: FunctionCompatReport[];
  storage?: StorageInventorySummary;
  preflight: PreflightResult;
  modules: ModuleName[];
}> {
  const selectedModules = resolveSelectedModules(cfg, options.modules);
  const preflight = await runPreflight(cfg, { modules: selectedModules });
  const needsDb = modulesNeedDatabase(cfg, selectedModules, 'inventory');
  const provider = getSourceProvider(cfg.source.provider);
  const profile = provider.getIntrospectProfile?.(cfg);
  let targetProbe: TargetProbeContext | undefined;
  if (needsDb) {
    targetProbe = await probeConfiguredTarget(cfg, {
      reservedSchemas: profile?.reservedTargetSchemas,
      authMethod: preflight.authMethod,
    });
    preflight.targetProbe = targetProbe;
  }
  const plan = needsDb && cfg.source.databaseUrl ? await loadPlan(cfg, { targetProbe, profile }) : emptyPlan();
  let functions: FunctionCompatReport[] | undefined;
  const fnDir = cfg.source.functionsDir;
  if (selectedModules.includes('functions') && fnDir && existsSync(fnDir)) {
    // Inventory is read-only: run static scan without building artifacts.
    functions = scanFunctions(fnDir).map(toCompatReport);
  }
  let storage: StorageInventorySummary | undefined;
  if (selectedModules.includes('storage') && cfg.source.apiUrl && cfg.source.serviceRoleKey) {
    storage = await inventoryStorage(cfg);
  }
  return { plan, functions, storage, preflight, modules: selectedModules };
}

function moduleList(cfg: ResolvedConfig, options: MigrateOptions): ModuleName[] {
  return resolveSelectedModules(cfg, options.modules);
}

function writeReport(cfg: ResolvedConfig, report: MigrationReport): void {
  mkdirSync(dirname(cfg.reportPath), { recursive: true });
  writeFileSync(cfg.reportPath, JSON.stringify(report, null, 2));
}

export function readReport(cfg: ResolvedConfig): MigrationReport | undefined {
  try {
    return JSON.parse(readFileSync(cfg.reportPath, 'utf8')) as MigrationReport;
  } catch {
    return undefined;
  }
}

function markModuleSkipped(report: MigrationReport, module: ModuleName, reason: string): void {
  report.modules[module] = { status: 'skipped', detail: reason };
  report.skipped.push({
    key: `module:${module}`,
    kind: 'module',
    schema: '',
    name: module,
    status: 'skipped',
    attempts: 0,
    error: reason,
  });
}

export async function runMigrate(cfg: ResolvedConfig, options: MigrateOptions = {}): Promise<MigrationReport> {
  const start = new Date().toISOString();
  const modules = moduleList(cfg, options);
  const state = new StateStore(cfg.statePath, cfg.id);
  const gaps: GapReportItem[] = [];
  const report: MigrationReport = {
    unitId: cfg.id,
    startedAt: start,
    status: 'success',
    modules: {},
    failures: [],
    skipped: [],
    gaps,
  };

  let target: Target | null = null;
  try {
    const preflight = await runPreflight(cfg, { modules });
    const provider = getSourceProvider(cfg.source.provider);
    const profile = provider.getIntrospectProfile?.(cfg);
    let capabilities = preflight.capabilities;
    report.preflight = {
      authMethod: describeAuthMethod(preflight.authMethod),
      sourceApi: preflight.sourceApi,
      capabilities,
    };
    if (preflight.sourceApi.checked && !preflight.sourceApi.ok) {
      gaps.push({
        category: 'preflight',
        name: 'sourceApi',
        reason: preflight.sourceApi.error ?? '源端 API 探测失败',
      });
    }

    const needsDb = modulesNeedDatabase(cfg, modules, 'migrate');

    if (needsDb && cfg.target.databaseUrl) {
      try {
        target = await createTarget(cfg);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (preflight.authMethod === 'aksk' || Boolean(cfg.target.secretId && cfg.target.secretKey)) {
          // Fall back to CloudBase cloud-API channels (migration-api / sql-api) when direct PG is unreachable.
          gaps.push({
            category: 'target-connect',
            name: 'targetDatabase',
            reason: `目标数据库直连不可达，已降级到 CloudBase 云 API 通道：${message.slice(0, 200)}`,
          });
          capabilities = deriveCapabilities(cfg, preflight.authMethod, { targetDbUnavailable: true });
          report.preflight.capabilities = capabilities;
          target = null;
        } else {
          report.status = 'failed';
          report.failures.push({
            key: 'target-connect',
            kind: 'target',
            schema: '',
            name: '',
            status: 'failed',
            attempts: 1,
            error: message,
          });
          report.finishedAt = new Date().toISOString();
          writeReport(cfg, report);
          return report;
        }
      }
    }

    const targetRaw = target instanceof DirectTarget ? target.raw : null;
    let targetProbe: TargetProbeContext | undefined;
    if (needsDb) {
      const writeChannel = selectedWriteChannel(capabilities, targetRaw);
      targetProbe = await probeConfiguredTarget(cfg, {
        targetRaw,
        reservedSchemas: profile?.reservedTargetSchemas,
        authMethod: preflight.authMethod,
        writeChannel,
        allowDirectReconnect: false,
      });
      report.preflight.targetProbe = targetProbe;
    }

    const plan = needsDb && cfg.source.databaseUrl ? await loadPlan(cfg, { targetProbe, profile }) : emptyPlan();
    gaps.push(...plan.gaps);

    if (needsDb) {
      const prewriteBlockers = evaluatePreWriteBlocks({
        cfg,
        modules,
        capabilities,
        plan,
        profile,
        targetProbe,
      });
      if (prewriteBlockers.length > 0) {
        for (const blocker of prewriteBlockers) {
          if (!gaps.some((g) => g.category === blocker.category && g.name === blocker.name)) {
            gaps.push(blocker);
          }
          report.failures.push({
            key: `prewrite:${blocker.category}:${blocker.name}`,
            kind: 'prewrite',
            schema: '',
            name: blocker.name,
            status: 'failed',
            attempts: 0,
            error: `[${blocker.category}] ${blocker.reason}`,
          });
        }
        report.status = 'failed';
        report.finishedAt = new Date().toISOString();
        writeReport(cfg, report);
        return report;
      }
    }

    const runSchema = modules.includes('schema');
    const runData = modules.includes('data');
    const runAuth = modules.includes('auth');
    const fastLoad = cfg.modules.data.fastLoad;
    let schemaPostPending = false;
    let schemaPostBeforeData = false;
    let schemaPostChannel: 'direct' | 'migration-api' = 'direct';
    const shouldStop = (): boolean => Boolean(options.failFast && report.failures.length > 0);
    const deferSchemaPost = (runData && fastLoad) || runAuth;

    if (runSchema) {
      const cap = capabilities.schema;
      if (!cap.executable) {
        markModuleSkipped(report, 'schema', cap.reason ?? 'schema 模块不可执行');
      } else if (cap.channel === 'migration-api') {
        if (deferSchemaPost) {
          const preObjs = plan.objects.filter((o) => o.phase === 'pre');
          const apiPre = await runSchemaViaMigrationApi(cfg, preObjs, state, options);
          recordSchemaResults(report, apiPre.results, 'migration-api');
          if (apiPre.gaps?.length) gaps.push(...apiPre.gaps);
          schemaPostPending = true;
          schemaPostBeforeData = runAuth && !(runData && fastLoad);
          schemaPostChannel = 'migration-api';
        } else {
          const apiResult = await runSchemaViaMigrationApi(cfg, plan.objects, state, options);
          recordSchemaResults(report, apiResult.results, 'migration-api');
          if (apiResult.gaps?.length) gaps.push(...apiResult.gaps);
        }
      } else if (deferSchemaPost) {
        const pre = await runSchemaModule(plan.objects, state, target!, { phase: 'pre', ...options });
        recordSchemaResults(report, pre.results, 'direct');
        schemaPostPending = true;
        schemaPostBeforeData = runAuth && !(runData && fastLoad);
      } else {
        const all = await runSchemaModule(plan.objects, state, target!, { phase: 'both', ...options });
        recordSchemaResults(report, all.results, 'direct');
      }
    }

    if (!shouldStop() && modules.includes('auth')) {
      const cap = capabilities.auth;
      if (!cap.executable) {
        markModuleSkipped(report, 'auth', cap.reason ?? 'auth 模块不可执行');
      } else if (cap.channel === 'sql-api') {
        const authResult = await runAuthViaSqlApi(cfg, state, new SqlApiClient(cfg), options);
        report.modules.auth = { status: authResult.status, detail: authResult.detail };
        for (const f of authResult.failures) {
          report.failures.push({
            key: f.key,
            kind: 'auth',
            schema: 'auth',
            name: '',
            status: 'failed',
            attempts: 1,
            error: f.error,
          });
        }
      } else if (!targetRaw) {
        markModuleSkipped(report, 'auth', 'auth 模块不可执行');
      } else {
        const authResult = await runAuthModule(cfg, state, targetRaw, options);
        report.modules.auth = { status: authResult.status, detail: authResult.detail };
        for (const f of authResult.failures) {
          report.failures.push({
            key: f.key,
            kind: 'auth',
            schema: 'auth',
            name: '',
            status: 'failed',
            attempts: 1,
            error: f.error,
          });
        }
      }
    }

    if (!shouldStop() && schemaPostPending && schemaPostBeforeData && runSchema) {
      if (schemaPostChannel === 'migration-api') {
        const postObjs = plan.objects.filter((o) => o.phase === 'post');
        const apiPost = await runSchemaViaMigrationApi(cfg, postObjs, state, options);
        recordSchemaResults(report, apiPost.results, 'migration-api');
        if (apiPost.gaps?.length) gaps.push(...apiPost.gaps);
      } else {
        const post = await runSchemaModule(plan.objects, state, target!, { phase: 'post', ...options });
        recordSchemaResults(report, post.results, 'direct');
      }
      schemaPostPending = false;
    }

    if (runData && !shouldStop()) {
      const cap = capabilities.data;
      if (cfg.modules.data.transport === 'dts') {
        const dtsDetail =
          'DTS 为可选文档流程：需按 DTS 文档在腾讯云 DTS 控制台/API 创建全量与增量任务，工具不自动编排；完成后运行 verify，或明确不用 DTS 时改用 transport: copy 回退';
        markModuleSkipped(report, 'data', dtsDetail);
        gaps.push({
          category: 'data-transport',
          name: 'dts',
          reason: 'DTS 为可选文档流程，需人工或平台侧创建任务；明确不用 DTS 时可用内置 copy 通道回退',
        });
      } else if (!cap.executable) {
        markModuleSkipped(report, 'data', cap.reason ?? 'data 模块不可执行');
      } else if (cap.channel === 'sql-api') {
        const dataResult = await runDataViaSqlApi(cfg, plan, state, new SqlApiClient(cfg), {
          failFast: options.failFast,
          force: options.force,
        });
        report.modules.data = { status: dataResult.status, detail: dataResult.detail };
        for (const f of dataResult.failures) {
          report.failures.push({
            key: f.key,
            kind: 'data',
            schema: '',
            name: '',
            status: 'failed',
            attempts: 1,
            error: f.error,
          });
        }
      } else if (!target) {
        markModuleSkipped(report, 'data', 'data 模块不可执行');
      } else {
        const dataResult = await runDataModule(cfg, plan, state, target, {
          failFast: options.failFast,
          force: options.force,
        });
        report.modules.data = { status: dataResult.status, detail: dataResult.detail };
        for (const f of dataResult.failures) {
          report.failures.push({
            key: f.key,
            kind: 'data',
            schema: '',
            name: '',
            status: 'failed',
            attempts: 1,
            error: f.error,
          });
        }
        gaps.push(...dataResult.gaps);
      }
    }

    if (!shouldStop() && schemaPostPending && runSchema) {
      if (schemaPostChannel === 'migration-api') {
        const postObjs = plan.objects.filter((o) => o.phase === 'post');
        const apiPost = await runSchemaViaMigrationApi(cfg, postObjs, state, options);
        recordSchemaResults(report, apiPost.results, 'migration-api');
        if (apiPost.gaps?.length) gaps.push(...apiPost.gaps);
      } else {
        const post = await runSchemaModule(plan.objects, state, target!, { phase: 'post', ...options });
        recordSchemaResults(report, post.results, 'direct');
      }
    }

    if (!shouldStop() && modules.includes('storage')) {
      const cap = capabilities.storage;
      const explicitlyRequested = Boolean(options.modules?.includes('storage'));
      if (!cap.executable) {
        const reason = cap.reason ?? 'storage 模块不可执行';
        if (explicitlyRequested && !cfg.target.apiKey) {
          report.modules.storage = { status: 'failed', detail: reason };
          report.failures.push({
            key: 'module:storage',
            kind: 'storage',
            schema: 'storage',
            name: 'storage',
            status: 'failed',
            attempts: 0,
            error: reason,
          });
        } else {
          markModuleSkipped(report, 'storage', reason);
        }
      } else {
        const storageResult = await runStorageModule(cfg, state, {
          failFast: options.failFast,
          force: options.force,
        });
        report.modules.storage = { status: storageResult.status, detail: storageResult.detail };
        for (const f of storageResult.failures) {
          report.failures.push({
            key: f.key,
            kind: 'storage',
            schema: 'storage',
            name: f.key.replace(/^storage:(?:bucket|object):/, ''),
            status: 'failed',
            attempts: 1,
            error: f.error,
          });
        }
        if (storageResult.gaps.length) gaps.push(...storageResult.gaps);
      }
    }

    if (!shouldStop() && modules.includes('realtime')) {
      const cap = capabilities.realtime;
      if (!cap.executable) {
        markModuleSkipped(report, 'realtime', cap.reason ?? 'realtime 模块不可执行');
      } else {
        const rtResult = await runRealtimeModule(cfg, plan, targetRaw);
        report.modules.realtime = { status: rtResult.status, detail: rtResult.detail };
        for (const f of rtResult.failures ?? []) {
          report.failures.push({
            key: f.key,
            kind: 'realtime',
            schema: '',
            name: '',
            status: 'failed',
            attempts: 1,
            error: f.error,
          });
        }
        if (rtResult.gaps?.length) gaps.push(...rtResult.gaps);
      }
    }

    if (!shouldStop() && modules.includes('cron')) {
      const cap = capabilities.cron;
      if (!cap.executable) {
        markModuleSkipped(report, 'cron', cap.reason ?? 'cron 模块不可执行');
      } else {
        const cronResult = await runCronModule(cfg, plan, targetRaw);
        report.modules.cron = { status: cronResult.status, detail: cronResult.detail };
        for (const f of cronResult.failures ?? []) {
          report.failures.push({
            key: f.key,
            kind: 'cron',
            schema: '',
            name: '',
            status: 'failed',
            attempts: 1,
            error: f.error,
          });
        }
        if (cronResult.gaps?.length) gaps.push(...cronResult.gaps);
      }
    }

    if (!shouldStop() && modules.includes('functions')) {
      const cap = capabilities.functions;
      if (!cap.executable) {
        markModuleSkipped(report, 'functions', cap.reason ?? 'functions 模块不可执行');
      } else {
        const fnResult = await runFunctionsModule(cfg);
        report.modules.functions = { status: fnResult.status, detail: fnResult.detail };
        report.functions = fnResult.functions;
        if (fnResult.opa) {
          report.modules.functions.detail += `；OPA：${fnResult.opa.detail}`;
          if (fnResult.opa.gap) gaps.push(fnResult.opa.gap);
          if (fnResult.opa.status === 'failed') report.failures.push({
            key: 'functions:opa',
            kind: 'functions',
            schema: '',
            name: 'opa',
            status: 'failed',
            attempts: 1,
            error: fnResult.opa.detail,
          });
        }
        if (fnResult.status === 'failed') {
          report.failures.push({
            key: 'functions',
            kind: 'functions',
            schema: '',
            name: '',
            status: 'failed',
            attempts: 1,
            error: fnResult.detail,
          });
        }
      }
    }

    const hasBlockingGap = report.gaps.some((g) => isBlockingGap(g));
    report.status =
      report.failures.length > 0 || hasBlockingGap
        ? Object.keys(report.modules).length === 0
          ? 'failed'
          : 'partial'
        : 'success';
  } catch (err) {
    report.status = 'failed';
    report.failures.push({
      key: 'orchestrator',
      kind: 'orchestrator',
      schema: '',
      name: '',
      status: 'failed',
      attempts: 1,
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    if (target) await target.close().catch(() => undefined);
    state.close();
  }

  report.finishedAt = new Date().toISOString();
  writeReport(cfg, report);
  return report;
}

function recordSchemaResults(
  report: MigrationReport,
  results: Array<{ key: string; kind: string; schema: string; name: string; status: 'done' | 'failed' | 'skipped'; error?: string }>,
  channel: string,
): void {
  let failed = 0;
  for (const r of results) {
    if (r.status === 'failed') {
      failed += 1;
      report.failures.push({
        key: r.key,
        kind: r.kind,
        schema: r.schema,
        name: r.name,
        status: 'failed',
        attempts: 1,
        error: r.error,
      });
    } else if (r.status === 'skipped') {
      report.skipped.push({
        key: r.key,
        kind: r.kind,
        schema: r.schema,
        name: r.name,
        status: 'skipped',
        attempts: 0,
      });
    }
  }
  const prev = report.modules.schema;
  report.modules.schema = {
    status: failed > 0 ? 'failed' : 'success',
    detail:
      `${results.filter((r) => r.status === 'done').length} 个对象已执行，${failed} 个失败（通道：${channel}）` +
      (prev?.detail ? `；${prev.detail}` : ''),
  };
}

export async function runVerify(
  cfg: ResolvedConfig,
  modules: ModuleName[],
): Promise<{ items: VerificationItem[]; passed: boolean }> {
  const hasStorage = modules.includes('storage');
  const hasFunctions = modules.includes('functions');
  const dbModules = modules.filter((m) => m !== 'storage' && m !== 'functions');
  let plan: SchemaPlan = emptyPlan();
  let target: Target | null = null;
  const items: VerificationItem[] = [];

  try {
    if (dbModules.length > 0) {
      if (!cfg.source.databaseUrl) {
        for (const m of dbModules) {
          items.push({
            module: m,
            check: '预检',
            passed: false,
            detail: '校验需要 source.databaseUrl',
          });
        }
      } else {
        const provider = getSourceProvider(cfg.source.provider);
        const profile = provider.getIntrospectProfile?.(cfg);
        let usedSqlApi = false;
        if (cfg.target.databaseUrl) {
          try {
            target = await createTarget(cfg);
          } catch (err) {
            if (!(cfg.target.secretId && cfg.target.secretKey)) throw err;
            usedSqlApi = true;
          }
        } else if (cfg.target.secretId && cfg.target.secretKey) {
          usedSqlApi = true;
        } else {
          throw new Error('verify 需要 target.databaseUrl，或腾讯云 AK/SK 走 ExecutePGSql 校验');
        }

        const targetProbe = await probeConfiguredTarget(cfg, {
          targetRaw: target instanceof DirectTarget ? target.raw : null,
          reservedSchemas: profile?.reservedTargetSchemas,
          writeChannel: usedSqlApi ? 'sql-api' : target instanceof DirectTarget ? 'direct' : 'none',
          allowDirectReconnect: false,
        });
        plan = await loadPlan(cfg, { targetProbe, profile });

        if (usedSqlApi) {
          items.push(...(await verifyViaSqlApi(cfg, plan, new SqlApiClient(cfg), dbModules)));
        } else if (target instanceof DirectTarget) {
          items.push(...(await verifyWithConnections(cfg, plan, { modules: dbModules }, target.raw)));
        } else {
          throw new Error('verify 需要目标端 PG 协议直连（target.databaseUrl）');
        }
      }
    }

    if (hasFunctions) {
      items.push(...(await verifyFunctionsModule(cfg)));
    }

    if (hasStorage) {
      items.push(...(await verifyStorageModule(cfg)));
    }

    const report = readReport(cfg);
    if (report) {
      report.verifications = items;
      report.gaps = [
        ...(report.gaps ?? []),
        ...plan.gaps.filter((g) => !report.gaps.some((x) => x.name === g.name && x.category === g.category)),
      ];
      writeReport(cfg, report);
    } else {
      writeReport(cfg, {
        unitId: cfg.id,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        status: items.every((i) => i.passed) ? 'success' : 'failed',
        modules: {},
        failures: [],
        skipped: [],
        gaps: plan.gaps,
        verifications: items,
      });
    }
    return { items, passed: items.every((i) => i.passed) };
  } finally {
    if (target) await target.close().catch(() => undefined);
  }
}

export function renderReportMarkdown(report: MigrationReport): string {
  const lines: string[] = [];
  lines.push(`# 迁移报告：${report.unitId}`);
  lines.push('');
  lines.push(`- 状态：${report.status}`);
  lines.push(`- 开始：${report.startedAt}`);
  lines.push(`- 结束：${report.finishedAt ?? '-'}`);
  if (report.preflight) {
    lines.push(`- 目标端认证方式：${report.preflight.authMethod}`);
    lines.push(
      `- 源端 API 预检：${
        report.preflight.sourceApi.checked
          ? report.preflight.sourceApi.ok
            ? '通过'
            : `失败（${report.preflight.sourceApi.error}）`
          : '未启用'
      }`,
    );
    if (report.preflight.targetProbe) {
      const tp = report.preflight.targetProbe;
      lines.push(
        `- 目标库探测：${tp.status}${tp.channel ? `（${tp.channel}）` : ''}${tp.reason ? ` - ${tp.reason}` : ''}`,
      );
    }
    lines.push('', '## 模块通道');
    for (const [mod, cap] of Object.entries(report.preflight.capabilities)) {
      lines.push(`- ${mod}：${cap.executable ? `可执行（${cap.channel ?? '-'}）` : `不可执行（${cap.reason ?? '-'}）`}`);
    }
  }
  lines.push('', '## 模块');
  for (const [name, info] of Object.entries(report.modules)) {
    lines.push(`- ${name}：${info?.status ?? '-'}（${info?.detail ?? ''}）`);
  }
  if (report.failures.length) {
    lines.push('', '## 失败项');
    for (const f of report.failures) {
      lines.push(`- ${f.key}：${f.error ?? '未知错误'}`);
    }
  }
  if (report.gaps.length) {
    lines.push('', '## 不兼容与未迁移能力');
    for (const g of report.gaps) {
      const prefix = g.blocking ? '[BLOCKING] ' : '';
      lines.push(`- ${prefix}[${g.category}] ${g.name}：${g.reason}${g.detail ? `（${g.detail}）` : ''}`);
    }
  }
  if (report.functions?.length) {
    lines.push('', '## Edge Functions 兼容性');
    for (const fn of report.functions) {
      const tier = fn.tier === 'rewrite' ? '改写为 Node 云函数' : '容器保真运行';
      lines.push(
        `- ${fn.name}：${tier}${fn.built ? '（已构建）' : fn.error ? `（构建失败：${fn.error}）` : ''}` +
          (fn.deployed ? `（已部署：${fn.url}）` : fn.deployError ? `（部署失败：${fn.deployError}）` : '') +
          (fn.platformApis?.some((a) => a.support === 'adapter')
            ? `；平台 API：${fn.platformApis
                .filter((a) => a.support === 'adapter')
                .map((a) => `${a.name}${a.adapted ? '（已适配）' : '（待适配）'}`)
                .join('、')}`
            : '') +
          (fn.reasons.length ? '；' + fn.reasons.join('；') : '') +
          (fn.warnings?.length ? '；注意：' + fn.warnings.join('；') : ''),
      );
    }
  }
  if (report.verifications?.length) {
    lines.push('', '## 校验结果');
    for (const v of report.verifications) {
      lines.push(`- [${v.passed ? '通过' : '未通过'}] ${v.module} / ${v.check}：${v.detail ?? ''}`);
    }
  }
  return lines.join('\n') + '\n';
}
