import type { ModuleName, ResolvedConfig, VerificationItem } from '../types.ts';
import type { PgClient } from '../pg.ts';
import { connectSourcePg } from '../pg.ts';
import { getSourceProvider } from '../providers/registry.ts';
import { introspectSchema, type SchemaPlan } from '../schema/introspect.ts';
import { computeTableHash, dataTables } from '../modules/data.ts';
import { verifyAuthModule } from '../modules/auth.ts';
import { classifyTargetAuthKind, probeTarget } from '../preflight.ts';
import { runnerFromPg, sqlBool } from '../modules/realtime.ts';
import { verifyDeployedFunctionsOpa } from '../modules/functions/opa.ts';
import { verifySequenceAlignment } from './sequences.ts';

export interface VerifyOptions {
  modules: ModuleName[];
}

export async function verifyFunctionsModule(cfg: ResolvedConfig): Promise<VerificationItem[]> {
  const items: VerificationItem[] = [
    {
      module: 'functions',
      check: '函数产物',
      passed: true,
      detail: '函数兼容性报告见迁移报告（冒烟调用未配置，跳过）',
    },
  ];
  const opa = await verifyDeployedFunctionsOpa(cfg);
  if (opa) {
    items.push({ module: 'functions', check: 'OPA 策略放行云函数', passed: opa.passed, detail: opa.detail });
  }
  return items;
}

export async function verifyAll(
  cfg: ResolvedConfig,
  source: PgClient,
  targetRaw: PgClient,
  plan: SchemaPlan,
  options: VerifyOptions,
): Promise<VerificationItem[]> {
  const items: VerificationItem[] = [];
  const provider = getSourceProvider(cfg.source.provider);
  const profile = provider.getIntrospectProfile?.(cfg);

  if (options.modules.includes('schema')) {
    let uidType: string | undefined;
    let uidProbeError: string | undefined;
    try {
      const uidProbe = await targetRaw.query<{ uid_type: string }>(
        'SELECT pg_typeof(auth.uid())::text AS uid_type',
      );
      uidType = typeof uidProbe.rows[0]?.uid_type === 'string' ? uidProbe.rows[0].uid_type : undefined;
    } catch (err) {
      uidProbeError = err instanceof Error ? err.message : String(err);
    }
    const authKind = classifyTargetAuthKind(uidType);
    const authUidCast = cfg.modules.schema.authUidCast ?? 'auto';
    const uidAligned =
      !uidProbeError && authKind !== 'unknown' && !(authKind === 'pg-auth' && authUidCast === 'none');
    items.push({
      module: 'schema',
      check: 'auth.uid() 类型对齐',
      passed: uidAligned,
      detail: uidProbeError
        ? `目标端 auth.uid() 实时探测失败：${uidProbeError}`
        : authKind === 'unknown'
          ? `目标端 auth.uid() 返回类型无法核实（${uidType ?? 'missing'}）`
          : `目标 AuthKind=${authKind}，auth.uid()=${uidType}，authUidCast=${authUidCast}`,
    });

    const targetProbe = await probeTarget({
      targetRaw,
      channel: 'direct',
      reservedSchemas: profile?.reservedTargetSchemas,
    });
    const targetPlan = await introspectSchema(targetRaw, {
      includeSchemas: cfg.modules.schema.includeSchemas,
      excludeSchemas: cfg.modules.schema.excludeSchemas,
      includeTables: cfg.modules.schema.includeTables,
      excludeTables: cfg.modules.schema.excludeTables,
      profile,
      targetProbe,
    });
    const targetKeys = new Set(targetPlan.objects.map((o) => o.key));
    const expected = new Set(plan.objects.map((o) => o.key));
    const missing = [...expected].filter((k) => !targetKeys.has(k));
    items.push({
      module: 'schema',
      check: '对象清单 diff',
      passed: missing.length === 0,
      detail:
        missing.length === 0
          ? `源端 ${expected.size} 个对象在目标端全部存在`
          : `目标端缺少 ${missing.length} 个对象：${missing.slice(0, 10).join(', ')}${missing.length > 10 ? ' ...' : ''}`,
    });
    for (const [kind, label] of [
      ['table', '表'],
      ['policy', 'RLS Policy'],
    ] as const) {
      const srcCount = plan.objects.filter((o) => o.kind === kind).length;
      const tgtCount = targetPlan.objects.filter((o) => o.kind === kind).length;
      items.push({
        module: 'schema',
        check: `${label}数量`,
        passed: srcCount <= tgtCount,
        detail: `源端 ${srcCount}，目标端 ${tgtCount}`,
      });
    }
  }

  if (options.modules.includes('data')) {
    const tables = dataTables(plan, cfg);
    let failed = 0;
    const failures: string[] = [];
    for (const table of tables) {
      const [s, t] = await Promise.all([
        computeTableHash(source, table.schema, table.name),
        computeTableHash(targetRaw, table.schema, table.name),
      ]);
      const ok = s.count === t.count && s.hash === t.hash;
      if (!ok) {
        failed += 1;
        if (failures.length < 10) {
          failures.push(`${table.schema}.${table.name}(源 ${s.count}/${s.hash} 目标 ${t.count}/${t.hash})`);
        }
      }
    }
    items.push({
      module: 'data',
      check: '逐表行数与分段哈希',
      passed: failed === 0,
      detail:
        failed === 0
          ? `${tables.length} 张表行数与哈希一致`
          : `${failed} 张表不一致：${failures.join('; ')}${failed > 10 ? ' ...' : ''}`,
    });

    const fullDatabase = cfg.modules.data.transport === 'dts';
    const seqVerification = await verifySequenceAlignment(runnerFromPg(targetRaw), {
      schemas: fullDatabase ? [] : plan.schemas,
      includeSchemas: fullDatabase ? undefined : cfg.modules.schema.includeSchemas,
      excludeSchemas: fullDatabase ? undefined : cfg.modules.schema.excludeSchemas,
      schemaIncludeTables: cfg.modules.schema.includeTables,
      schemaExcludeTables: cfg.modules.schema.excludeTables,
      dataIncludeTables: cfg.modules.data.includeTables,
      dataExcludeTables: cfg.modules.data.excludeTables,
      fullDatabase,
      profile,
    });
    items.push(seqVerification.item);
  }

  if (options.modules.includes('auth')) {
    items.push(...(await verifyAuthModule(cfg, targetRaw)));
  }

  if (options.modules.includes('realtime')) {
    const src = plan.realtime;
    if (!src || src.tables.length === 0) {
      items.push({ module: 'realtime', check: 'publication 清单', passed: true, detail: '源端无 Realtime publication' });
    } else {
      const publication = cfg.modules.realtime.publication ?? src.publication;
      const hasSchema = await targetRaw.query<{ has: boolean }>(
        "SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'realtime') AS has",
      );
      items.push({
        module: 'realtime',
        check: '目标端 Realtime 已开通',
        passed: sqlBool(hasSchema.rows[0]?.has),
        detail: hasSchema.rows[0]?.has ? 'realtime schema 存在' : '目标端未开通 PG Realtime（realtime schema 不存在）',
      });
      const rows = await targetRaw.query<{ schemaname: string; tablename: string }>(
        'SELECT schemaname, tablename FROM pg_publication_tables WHERE pubname = $1',
        [publication],
      );
      const targetSet = new Set(rows.rows.map((r) => `${r.schemaname}.${r.tablename}`));
      const missing = src.tables.filter((t) => !targetSet.has(`${t.schema}.${t.name}`));
      items.push({
        module: 'realtime',
        check: `publication ${publication} 表清单`,
        passed: missing.length === 0,
        detail:
          missing.length === 0
            ? `${src.tables.length} 张表均在 publication 中`
            : `缺少表：${missing.map((t) => `${t.schema}.${t.name}`).join(', ')}`,
      });
    }
  }

  if (options.modules.includes('cron')) {
    const jobs = plan.cronJobs ?? [];
    if (jobs.length === 0) {
      items.push({ module: 'cron', check: 'pg_cron 任务', passed: true, detail: '源端无 pg_cron 任务' });
    } else {
      const hasCron = await targetRaw.query<{ has: boolean }>(
        "SELECT to_regclass('cron.job') IS NOT NULL AS has",
      );
      if (!sqlBool(hasCron.rows[0]?.has)) {
        items.push({
          module: 'cron',
          check: 'pg_cron 任务清单',
          passed: false,
          detail: `目标端未启用 pg_cron，${jobs.length} 个任务未迁移（见 cron-jobs.sql）`,
        });
      } else {
        const rows = await targetRaw.query<{ jobname: string }>('SELECT jobname FROM cron.job');
        const names = new Set(rows.rows.map((r) => r.jobname));
        const missing = jobs.filter((j) => !names.has(j.jobname));
        items.push({
          module: 'cron',
          check: 'pg_cron 任务清单',
          passed: missing.length === 0,
          detail:
            missing.length === 0
              ? `${jobs.length} 个任务均已在目标端注册`
              : `缺少任务：${missing.map((j) => j.jobname).join(', ')}`,
        });
      }
    }
  }

  if (options.modules.includes('functions')) {
    items.push(...(await verifyFunctionsModule(cfg)));
  }

  return items;
}

export async function verifyWithConnections(
  cfg: ResolvedConfig,
  plan: SchemaPlan,
  options: VerifyOptions,
  targetRaw: PgClient,
): Promise<VerificationItem[]> {
  const source = await connectSourcePg(cfg.source.databaseUrl!);
  try {
    return await verifyAll(cfg, source, targetRaw, plan, options);
  } finally {
    await source.end();
  }
}
