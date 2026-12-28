import type { ModuleName, ResolvedConfig, VerificationItem } from '../types.ts';
import type { SchemaPlan } from '../schema/introspect.ts';
import type { SqlApiClient } from '../target/sqlApi.ts';
import { connectSourcePg } from '../pg.ts';
import { getSourceProvider } from '../providers/registry.ts';
import { computeTableHash, dataTables } from '../modules/data.ts';
import { runnerFromSqlApi, sqlBool } from '../modules/realtime.ts';
import { verifyFunctionsModule } from './verify.ts';
import { verifySequenceAlignment } from './sequences.ts';
import { probeTarget } from '../preflight.ts';
import { runnerFromSqlApi as probeRunnerFromSqlApi } from '../modules/realtime.ts';
import {
  foreignKeyRefMatches,
  parseForeignKeyRef,
  targetAuthUidRewriteIncomplete,
  unexpectedRewrittenAuthUidLiterals,
} from '../schema/authUidSql.ts';
import {
  authAudMismatchSql,
  authIdentitiesCountSql,
  authUsersCountSql,
  parseExactCount,
  shouldIncludeAnonymous,
  shouldRewriteAud,
} from '../modules/authShared.ts';

function lit(v: string): string {
  return `'${v.replace(/'/g, "''")}'`;
}

function arr(schemas: string[]): string {
  return `ARRAY[${schemas.map(lit).join(', ')}]::text[]`;
}

export async function verifyViaSqlApi(
  cfg: ResolvedConfig,
  plan: SchemaPlan,
  api: SqlApiClient,
  modules: ModuleName[],
): Promise<VerificationItem[]> {
  const items: VerificationItem[] = [];
  const provider = getSourceProvider(cfg.source.provider);
  const profile = provider.getIntrospectProfile?.(cfg);
  const schemas = plan.schemas.length ? plan.schemas : ['public'];
  const schemaArr = arr(schemas);

  if (modules.includes('schema')) {
    const targetProbe = await probeTarget({
      runner: probeRunnerFromSqlApi(api),
      channel: 'sql-api',
      reservedSchemas: profile?.reservedTargetSchemas,
    });
    const authKind = targetProbe.targetAuthKind;
    const uidType = targetProbe.authUidReturnType;
    const authUidCast = cfg.modules.schema.authUidCast ?? 'auto';
    const uidAligned =
      targetProbe.status === 'verified' &&
      authKind !== 'unknown' &&
      !(authKind === 'pg-auth' && authUidCast === 'none');
    items.push({
      module: 'schema',
      check: 'auth.uid() 类型对齐',
      passed: uidAligned,
      detail:
        targetProbe.status !== 'verified'
          ? `目标端 auth.uid() 实时探测失败：${targetProbe.reason ?? 'unverifiable'}`
          : authKind === 'unknown'
            ? `目标端 auth.uid() 返回类型无法核实（${uidType ?? 'missing'}）`
            : `目标 AuthKind=${authKind}，auth.uid()=${uidType}，authUidCast=${authUidCast}`,
    });

    const countQuery = async (sql: string): Promise<number> => {
      const rows = await api.query<{ n: string }>(sql);
      return Number(rows[0]?.n ?? 0);
    };
    const tableKeys = plan.objects.filter((o) => o.kind === 'table').map((o) => `${o.schema}.${o.name}`);
    const targetTables = (await api.query<{ k: string }>(
      `SELECT n.nspname || '.' || c.relname AS k FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r','p') AND n.nspname = ANY(${schemaArr})
         AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid='pg_class'::regclass AND d.objid=c.oid AND d.deptype='e')`,
    )).map((r) => r.k);
    const tset = new Set(targetTables);
    const missingTables = tableKeys.filter((k) => !tset.has(k));
    items.push({
      module: 'schema',
      check: '表清单 diff',
      passed: missingTables.length === 0,
      detail: missingTables.length === 0 ? `${tableKeys.length} 张表在目标端全部存在` : `缺少表：${missingTables.slice(0, 10).join(', ')}`,
    });

    const policyKeys = plan.objects.filter((o) => o.kind === 'policy').map((o) => `${o.schema}.${o.name}`);
    const targetPolicies = (await api.query<{ k: string }>(
      `SELECT schemaname || '.' || tablename || '.' || policyname AS k FROM pg_policies WHERE schemaname = ANY(${schemaArr})`,
    )).map((r) => r.k);
    const pset = new Set(targetPolicies);
    const missingPolicies = policyKeys.filter((k) => !pset.has(k));
    items.push({
      module: 'schema',
      check: 'RLS Policy 清单 diff',
      passed: missingPolicies.length === 0,
      detail:
        missingPolicies.length === 0
          ? `${policyKeys.length} 条策略在目标端全部存在`
          : `缺少策略：${missingPolicies.slice(0, 10).join(', ')}`,
    });

    const expectedViews = plan.objects.filter((o) => o.kind === 'view' || o.kind === 'matview').length;
    const targetViews = await countQuery(
      `SELECT count(*)::text AS n FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
       WHERE c.relkind IN ('v','m') AND n.nspname = ANY(${schemaArr})
         AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid='pg_class'::regclass AND d.objid=c.oid AND d.deptype='e')`,
    );
    items.push({
      module: 'schema',
      check: '视图/物化视图数量',
      passed: expectedViews <= targetViews,
      detail: `源端 ${expectedViews}，目标端 ${targetViews}`,
    });

    const expectedTriggers = plan.objects.filter((o) => o.kind === 'trigger').length;
    const targetTriggers = await countQuery(
      `SELECT count(*)::text AS n FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
       WHERE NOT t.tgisinternal AND n.nspname = ANY(${schemaArr})`,
    );
    items.push({
      module: 'schema',
      check: '触发器数量',
      passed: expectedTriggers <= targetTriggers,
      detail: `源端 ${expectedTriggers}，目标端 ${targetTriggers}`,
    });

    const constraintKeys = plan.objects.filter((o) => o.kind === 'constraint').map((o) => `${o.schema}.${o.name}`);
    const targetConstraints = (
      await api.query<{ k: string }>(
        `SELECT n.nspname || '.' || c.relname || '.' || con.conname AS k
           FROM pg_constraint con
           JOIN pg_class c ON c.oid = con.conrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = ANY(${schemaArr}) AND con.contype IN ('p','u','f','c','x')`,
      )
    ).map((r) => r.k);
    const cset = new Set(targetConstraints);
    const missingConstraints = constraintKeys.filter((k) => !cset.has(k));
    items.push({
      module: 'schema',
      check: '约束清单 diff',
      passed: missingConstraints.length === 0,
      detail:
        missingConstraints.length === 0
          ? `${constraintKeys.length} 个约束在目标端全部存在`
          : `缺少约束：${missingConstraints.slice(0, 10).join(', ')}`,
    });

    const expectedFks = plan.objects
      .filter((object) => object.kind === 'constraint' && /FOREIGN KEY/i.test(object.sql))
      .map((object) => ({
        key: `${object.schema}.${object.name}`,
        sql: object.sql,
        ref: parseForeignKeyRef(object.sql),
      }));
    const targetFks = await api.query<{
      k: string;
      ref_schema: string | null;
      ref_table: string | null;
      def: string;
      refs_auth_users: boolean | string;
    }>(
      `SELECT n.nspname || '.' || c.relname || '.' || con.conname AS k,
              fn.nspname AS ref_schema,
              fc.relname AS ref_table,
              pg_get_constraintdef(con.oid, true) AS def,
              (con.confrelid = to_regclass('auth.users')) AS refs_auth_users
         FROM pg_constraint con
         JOIN pg_class c ON c.oid = con.conrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         LEFT JOIN pg_class fc ON fc.oid = con.confrelid
         LEFT JOIN pg_namespace fn ON fn.oid = fc.relnamespace
        WHERE n.nspname = ANY(${schemaArr}) AND con.contype = 'f'`,
    );
    const targetFkByKey = new Map(targetFks.map((row) => [row.k, row]));
    const missingFks = expectedFks
      .filter((expected) => {
        const actual = targetFkByKey.get(expected.key);
        if (!actual || !expected.ref) return true;
        const actualRef = parseForeignKeyRef(actual.def);
        if (!actualRef || !foreignKeyRefMatches(expected.ref, actualRef)) return true;
        if (
          expected.ref.refSchema === 'auth' &&
          expected.ref.refTable === 'users' &&
          !sqlBool(actual.refs_auth_users)
        ) {
          return true;
        }
        return false;
      })
      .map((expected) => expected.key);
    items.push({
      module: 'schema',
      check: '外键清单 diff',
      passed: missingFks.length === 0,
      detail:
        missingFks.length === 0
          ? `${expectedFks.length} 个外键在目标端全部存在`
          : `缺少外键：${missingFks.slice(0, 10).join(', ')}`,
    });

    const exprSelect = (schemaPredicate: string) =>
      `SELECT 'default:' || n.nspname || '.' || c.relname || '.' || a.attname AS k,
              pg_get_expr(ad.adbin, ad.adrelid) AS expr
         FROM pg_attrdef ad
         JOIN pg_class c ON c.oid = ad.adrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = ad.adrelid AND a.attnum = ad.adnum
        WHERE n.nspname = ANY(${schemaPredicate})
       UNION ALL
       SELECT 'check:' || n.nspname || '.' || c.relname || '.' || con.conname,
              pg_get_constraintdef(con.oid, true)
         FROM pg_constraint con
         JOIN pg_class c ON c.oid = con.conrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ANY(${schemaPredicate}) AND con.contype = 'c'
       UNION ALL
       SELECT 'view:' || n.nspname || '.' || c.relname, pg_get_viewdef(c.oid, true)
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ANY(${schemaPredicate}) AND c.relkind IN ('v','m')
       UNION ALL
       SELECT 'policy:' || schemaname || '.' || tablename || '.' || policyname,
              COALESCE(qual, '') || ' ' || COALESCE(with_check, '')
         FROM pg_policies WHERE schemaname = ANY(${schemaPredicate})
       UNION ALL
       SELECT 'domain:' || n.nspname || '.' || t.typname, pg_get_expr(t.typdefaultbin, 0)
         FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE t.typtype = 'd' AND n.nspname = ANY(${schemaPredicate}) AND t.typdefaultbin IS NOT NULL
       UNION ALL
       SELECT 'function:' || n.nspname || '.' || p.proname, pg_get_functiondef(p.oid)
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = ANY(${schemaPredicate}) AND p.prokind IN ('f','p')`;
    const exprRows = await api.query<{ k: string; expr: string }>(exprSelect(schemaArr));
    const source = await connectSourcePg(cfg.source.databaseUrl!);
    let sourceExprs: Array<{ k: string; expr: string }> = [];
    try {
      await source.query(`SET search_path TO pg_catalog`);
      sourceExprs = (await source.query<{ k: string; expr: string }>(exprSelect('$1::text[]'), [schemas])).rows;
    } finally {
      await source.end();
    }
    const sourceByKey = new Map(sourceExprs.map((row) => [row.k, row.expr ?? '']));
    const corrupted = exprRows.some((row) =>
      unexpectedRewrittenAuthUidLiterals(sourceByKey.get(row.k) ?? '', row.expr ?? ''),
    );
    const uncast =
      authKind === 'pg-auth' && authUidCast !== 'none'
        ? exprRows.filter((row) => targetAuthUidRewriteIncomplete(sourceByKey.get(row.k) ?? '', row.expr ?? ''))
        : [];
    items.push({
      module: 'schema',
      check: 'auth.uid() 表达式校验',
      passed: !corrupted && uncast.length === 0,
      detail: corrupted
        ? '目标端字符串字面量中的 auth.uid() 被错误改写'
        : uncast.length > 0
          ? '目标端仍有未按 text AuthKind 改写的 auth.uid() 调用'
          : 'auth.uid() 调用与字面量保持一致',
    });
  }

  if (modules.includes('data')) {
    const tables = dataTables(plan, cfg);
    const failed: string[] = [];
    if (tables.length > 0) {
      const source = await connectSourcePg(cfg.source.databaseUrl!);
      try {
        for (const table of tables) {
          const src = await computeTableHash(source, table.schema, table.name);
          const rows = await api.query<{ count: string; hash: string }>(
            `SET TIME ZONE 'UTC'; SET datestyle = 'ISO, MDY'; SET intervalstyle = 'postgres';
             SELECT count(*)::text AS count,
                    COALESCE(sum(('x' || substr(md5(t::text), 1, 15))::bit(60)::bigint)::text, '0') AS hash
             FROM ${table.schema}.${table.name} t`,
          );
          const tgt = rows[0];
          if (!tgt || src.count !== tgt.count || src.hash !== tgt.hash) {
            failed.push(`${table.schema}.${table.name}(源 ${src.count}/${src.hash} 目标 ${tgt?.count}/${tgt?.hash})`);
          }
        }
      } finally {
        await source.end();
      }
    }
    items.push({
      module: 'data',
      check: '逐表行数与哈希',
      passed: failed.length === 0,
      detail: failed.length === 0 ? `${tables.length} 张表行数与哈希一致` : `${failed.length} 张表不一致：${failed.slice(0, 5).join('; ')}`,
    });

    const fullDatabase = cfg.modules.data.transport === 'dts';
    const seqVerification = await verifySequenceAlignment(runnerFromSqlApi(api), {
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

  if (modules.includes('auth')) {
    const source = await connectSourcePg(cfg.source.databaseUrl!);
    try {
      const sourceHasAnonymous = Boolean(
        (
          await source.query<{ exists: boolean }>(
            `SELECT EXISTS (
               SELECT 1 FROM information_schema.columns
               WHERE table_schema='auth' AND table_name='users' AND column_name='is_anonymous'
             ) AS exists`,
          )
        ).rows[0]?.exists,
      );
      const targetAnonymousRows = await api.query<{ exists: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM information_schema.columns
           WHERE table_schema='auth' AND table_name='users' AND column_name='is_anonymous'
         ) AS exists`,
      );
      const targetHasAnonymous = Boolean(targetAnonymousRows[0]?.exists);
      const excludeAnonymous = !shouldIncludeAnonymous(cfg);
      for (const table of ['users', 'identities'] as const) {
        const existsRes = await source.query<{ exists: boolean }>(`SELECT to_regclass(${lit(`auth.${table}`)}) IS NOT NULL AS exists`);
        if (!existsRes.rows[0]?.exists) continue;
        const srcSql =
          table === 'users'
            ? authUsersCountSql({
                excludeBuiltinAdmin: true,
                excludeAnonymous,
                hasAnonymousColumn: sourceHasAnonymous,
              })
            : authIdentitiesCountSql({
                excludeBuiltinAdmin: true,
                excludeAnonymous,
                hasAnonymousColumn: sourceHasAnonymous,
              });
        const tgtSql =
          table === 'users'
            ? authUsersCountSql({
                excludeBuiltinAdmin: true,
                excludeAnonymous,
                hasAnonymousColumn: targetHasAnonymous,
              })
            : authIdentitiesCountSql({
                excludeBuiltinAdmin: true,
                excludeAnonymous,
                hasAnonymousColumn: targetHasAnonymous,
              });
        const srcCount = parseExactCount((await source.query<{ n: string }>(srcSql)).rows, `源端 auth.${table} 行数`);
        const tgtRows = await api.query<{ n: string }>(tgtSql);
        const tgtCount = parseExactCount(tgtRows, `目标端 auth.${table} 行数`);
        items.push({
          module: 'auth',
          check: `auth.${table} 行数`,
          passed: srcCount === tgtCount,
          detail: `源端 ${srcCount}，目标端 ${tgtCount}（已排除平台管理员${excludeAnonymous ? '与匿名用户' : ''}）`,
        });
      }
      if (shouldRewriteAud(cfg)) {
        const audCols = await api.query<{ exists: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM information_schema.columns
             WHERE table_schema='auth' AND table_name='users' AND column_name='aud'
           ) AS exists`,
        );
        if (!audCols[0]?.exists) {
          items.push({
            module: 'auth',
            check: 'auth.users aud',
            passed: false,
            detail: '目标 auth.users 缺少 aud 列，无法确认 rewriteAud 结果',
          });
        } else {
          const mismatch = await api.query<{ n: string }>(
            authAudMismatchSql(cfg.target.envId, {
              excludeAnonymous,
              hasAnonymousColumn: targetHasAnonymous,
            }),
          );
          const n = parseExactCount(mismatch, 'auth.users aud mismatch');
          items.push({
            module: 'auth',
            check: 'auth.users aud',
            passed: n === 0,
            detail: n === 0 ? `迁移用户 aud 均为 ${cfg.target.envId}` : `${n} 个用户 aud 不等于目标 envId`,
          });
        }
      }
    } finally {
      await source.end();
    }
  }

  if (modules.includes('functions')) {
    items.push(...(await verifyFunctionsModule(cfg)));
  }

  if (modules.includes('realtime')) {
    const src = plan.realtime;
    if (!src || src.tables.length === 0) {
      items.push({ module: 'realtime', check: 'publication 清单', passed: true, detail: '源端无 Realtime publication' });
    } else {
      const publication = cfg.modules.realtime.publication ?? src.publication;
      const schemaRows = await api.query<{ has: boolean }>(
        "SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'realtime') AS has",
      );
      items.push({
        module: 'realtime',
        check: '目标端 Realtime 已开通',
        passed: sqlBool(schemaRows[0]?.has),
        detail: schemaRows[0]?.has ? 'realtime schema 存在' : '目标端未开通 PG Realtime（realtime schema 不存在）',
      });
      const rows = await api.query<{ schemaname: string; tablename: string }>(
        `SELECT schemaname, tablename FROM pg_publication_tables WHERE pubname = ${lit(publication)}`,
      );
      const targetSet = new Set(rows.map((r) => `${r.schemaname}.${r.tablename}`));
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

  if (modules.includes('cron')) {
    const jobs = plan.cronJobs ?? [];
    if (jobs.length === 0) {
      items.push({ module: 'cron', check: 'pg_cron 任务', passed: true, detail: '源端无 pg_cron 任务' });
    } else {
      const hasCron = await api.query<{ has: boolean }>(
        "SELECT to_regclass('cron.job') IS NOT NULL AS has",
      );
      if (!sqlBool(hasCron[0]?.has)) {
        items.push({
          module: 'cron',
          check: 'pg_cron 任务清单',
          passed: false,
          detail: `目标端未启用 pg_cron，${jobs.length} 个任务未迁移（见 cron-jobs.sql）`,
        });
      } else {
        const rows = await api.query<{ jobname: string }>('SELECT jobname FROM cron.job');
        const names = new Set(rows.map((r) => r.jobname));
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

  return items;
}
