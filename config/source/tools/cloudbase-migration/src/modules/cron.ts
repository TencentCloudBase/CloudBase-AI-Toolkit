import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { CloudApi } from '../target/cloudApi.ts';
import type { GapReportItem, ResolvedConfig } from '../types.ts';
import type { CronJobInfo, SchemaPlan } from '../schema/introspect.ts';
import type { PgClient } from '../pg.ts';
import { makeRunner, sqlBool, type ModuleRunOutcome, type SqlRunner } from './realtime.ts';

/** postgres 产品云 API 版本（腾讯云 PostgreSQL 2017-03-12） */
const PG_API_VERSION = '2017-03-12';
const PRELOAD_PARAM = 'shared_preload_libraries';
const PG_CRON_LIB = 'pg_cron';

/** DBInstanceStatus：可执行改参/重启/执行 SQL 的状态 */
const INSTANCE_OPERABLE_STATUSES = new Set(['running', 'limited run']);
/** DBInstanceStatus：隔离/回收/下线等阻塞态，等待无意义 */
const INSTANCE_BLOCKED_STATUSES = new Set([
  'isolating',
  'isolated',
  'recycling',
  'recycled',
  'offline',
  'offlining',
]);

const DEFAULT_POLL_MS = 5000;
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const DELAY_AFTER_MODIFY_MS = 2000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parsePreloadList(raw: string | undefined | null): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function appendPreloadLibs(current: string, libs: string[]): string {
  const list = parsePreloadList(current);
  for (const lib of libs) {
    if (lib && !list.includes(lib)) list.push(lib);
  }
  return list.join(',');
}

function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

interface TranslatedCommand {
  command: string;
  note?: string;
  gap?: { name: string; reason: string; detail?: string };
}

/** 把源端 pg_cron 命令转换为 CloudBase 目标端可执行的 SQL 命令 */
function translateCommand(job: CronJobInfo, targetHasScf: boolean): TranslatedCommand {
  const usesNetHttp = /\bnet\.(http_post|http_get)\s*\(/.test(job.command);
  if (!usesNetHttp) {
    return { command: job.command };
  }
  const fnMatch = /\/functions\/v1\/([A-Za-z0-9_-]+)/.exec(job.command);
  if (!fnMatch) {
    return {
      command: job.command,
      gap: {
        name: job.jobname,
        reason: 'pg_cron 任务调用了 pg_net HTTP 接口，CloudBase 无 pg_net 扩展且无法映射为云函数调用',
        detail: job.command.slice(0, 200),
      },
    };
  }
  const functionName = fnMatch[1];
  if (!targetHasScf) {
    return {
      command: job.command,
      gap: {
        name: job.jobname,
        reason: `pg_cron 任务通过 pg_net 调用云函数 ${functionName}，需在目标端启用 tencentdb_scf 扩展后改写为 tencentdb_scf.tencentdb_scf_post`,
        detail: job.command.slice(0, 200),
      },
    };
  }
  const bodyMatch = /body\s*:=\s*('(?:[^']|'')*'(?:::\s*jsonb)?)/.exec(job.command);
  const body = bodyMatch ? bodyMatch[1] : "'{}'::jsonb";
  return {
    command:
      `SELECT tencentdb_scf.tencentdb_scf_post(` +
      `path := '/v1/functions/${functionName}', headers := '{}'::jsonb, ` +
      `body := (${body})::text, sync := false, timeout_milliseconds := 10000)`,
    note: `pg_net → tencentdb_scf（云函数 ${functionName}）`,
  };
}

function renderArtifactSql(jobs: CronJobInfo[]): string {
  const lines: string[] = [
    '-- 由 cloudbase-migration 生成：目标端 pg_cron 定时任务迁移脚本',
    '-- 目标端未启用 pg_cron 扩展时，可在 CloudBase 控制台开通后手工执行本文件',
    '',
    'CREATE EXTENSION IF NOT EXISTS pg_cron;',
    '',
  ];
  for (const job of jobs) {
    lines.push(
      `SELECT cron.schedule(${quoteLiteral(job.jobname)}, ${quoteLiteral(job.schedule)}, ${quoteLiteral(job.command)});`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

async function targetHasCron(runner: SqlRunner): Promise<boolean> {
  const rows = await runner.query<{ has: boolean }>(
    "SELECT to_regclass('cron.job') IS NOT NULL AS has",
  );
  return sqlBool(rows[0]?.has);
}

async function targetHasExtension(runner: SqlRunner, extname: string): Promise<boolean> {
  const rows = await runner.query<{ has: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = ${quoteLiteral(extname)}) AS has`,
  );
  return sqlBool(rows[0]?.has);
}

interface PgInstanceInfo {
  instanceId: string;
  tenantType?: string;
}

async function resolvePgInstance(cfg: ResolvedConfig): Promise<PgInstanceInfo | undefined> {
  const info = await CloudApi.fromConfig(cfg).envInfo();
  const pg = (info?.PostgreSQL ?? [])[0];
  if (!pg?.InstanceName) return undefined;
  return {
    instanceId: String(pg.InstanceName),
    tenantType: pg.TenantType ? String(pg.TenantType) : undefined,
  };
}

interface PgService {
  request(action: string, payload: Record<string, unknown>): Promise<any>;
}

function makePostgresService(cfg: ResolvedConfig): PgService {
  const api = CloudApi.fromConfig(cfg);
  return { request: (action, payload) => api.call('postgres', PG_API_VERSION, action, payload) };
}

async function describeInstanceStatus(svc: PgService, instanceId: string): Promise<string> {
  const res: any = await svc.request('DescribeDBInstanceAttribute', { DBInstanceId: instanceId });
  return String(res?.DBInstance?.DBInstanceStatus ?? '');
}

async function waitUntilOperable(
  svc: PgService,
  instanceId: string,
  deadline: number,
  onStatus?: (status: string) => void,
): Promise<boolean> {
  while (Date.now() < deadline) {
    let status = '';
    try {
      status = await describeInstanceStatus(svc, instanceId);
    } catch {
      // 过渡态查询可能偶发失败，继续轮询
    }
    if (status) onStatus?.(status);
    if (INSTANCE_OPERABLE_STATUSES.has(status)) return true;
    if (INSTANCE_BLOCKED_STATUSES.has(status)) {
      throw new Error(`实例处于阻塞态 ${status}，无法自动配置`);
    }
    await sleep(DEFAULT_POLL_MS);
  }
  return false;
}

async function isPreloadLoaded(runner: SqlRunner): Promise<boolean> {
  try {
    const rows = await runner.query<Record<string, unknown>>('SHOW shared_preload_libraries');
    const first = rows[0] ?? {};
    const raw = (first as any).shared_preload_libraries ?? Object.values(first)[0] ?? '';
    return parsePreloadList(String(raw)).includes(PG_CRON_LIB);
  } catch {
    return false;
  }
}

async function fetchPreloadParam(svc: PgService, instanceId: string): Promise<any | undefined> {
  const pick = (res: any) =>
    (res?.Detail ?? []).find((p: any) => p?.Name === PRELOAD_PARAM) ?? undefined;
  try {
    return pick(await svc.request('DescribeDBInstanceParameters', {
      DBInstanceId: instanceId,
      ParamName: PRELOAD_PARAM,
    }));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // 新建实例参数元数据未就绪时，按名查询会报 param is not found，回退拉全量由本地筛选
    if (/param is not found/i.test(msg)) {
      return pick(await svc.request('DescribeDBInstanceParameters', { DBInstanceId: instanceId }));
    }
    throw err;
  }
}

interface EnsurePgCronResult {
  ok: boolean;
  gap?: GapReportItem;
  detail?: string;
}

/**
 * 通过 CloudBase PG 的 postgres 云 API 自动开通 pg_cron：
 *  1) DescribeDBInstanceAttribute 确认实例处于可操作态（running / limited run）；
 *  2) 检查/追加 shared_preload_libraries 参数（DescribeDBInstanceParameters / ModifyDBInstanceParameters）；
 *  3) RestartDBInstance 重启，并持续用 DescribeDBInstanceAttribute 轮询任务/实例状态直到恢复可用；
 *  4) 执行 CREATE EXTENSION pg_cron，执行完后再用 DescribeDBInstanceAttribute 复核实例状态；
 *  5) 若 cron.database_name 与当前库不一致，给出 gap（否则任务虽然创建但不会被执行）。
 */
async function enablePgCronViaApi(cfg: ResolvedConfig, runner: SqlRunner): Promise<EnsurePgCronResult> {
  if (!cfg.target.secretId || !cfg.target.secretKey) {
    return {
      ok: false,
      gap: {
        category: 'pg_cron',
        name: 'cron.job',
        reason: '目标端未启用 pg_cron，且缺少腾讯云 AK/SK 无法自动改参重启；请配置 AK/SK 后重试或在控制台开通',
      },
    };
  }

  let instance: PgInstanceInfo | undefined;
  try {
    instance = await resolvePgInstance(cfg);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      detail: message,
      gap: {
        category: 'pg_cron',
        name: 'cron.job',
        reason: `查询环境 PostgreSQL 实例失败，无法自动开通 pg_cron：${message.slice(0, 180)}`,
      },
    };
  }
  if (!instance) {
    return {
      ok: false,
      gap: {
        category: 'pg_cron',
        name: 'cron.job',
        reason: '环境未绑定 PostgreSQL 实例，无法自动开通 pg_cron；请在控制台确认环境为 PG 模式',
      },
    };
  }
  if (instance.tenantType && instance.tenantType.toUpperCase() !== 'DEDICATED') {
    return {
      ok: false,
      gap: {
        category: 'pg_cron',
        name: 'cron.job',
        reason: `仅独享型 PostgreSQL 实例支持自动开通 pg_cron（当前 TenantType=${instance.tenantType}），请升级实例或在控制台处理`,
      },
    };
  }

  const svc = makePostgresService(cfg);
  const deadline = Date.now() + DEFAULT_TIMEOUT_MS;

  try {
    const operable = await waitUntilOperable(svc, instance.instanceId, deadline);
    if (!operable) {
      return {
        ok: false,
        gap: {
          category: 'pg_cron',
          name: 'cron.job',
          reason: '等待 PostgreSQL 实例进入可操作态（running / limited run）超时，未自动开通 pg_cron',
        },
      };
    }

    // 若已加载 pg_cron 则无需改参重启
    if (!(await isPreloadLoaded(runner))) {
      const param = await fetchPreloadParam(svc, instance.instanceId);
      if (!param) {
        return {
          ok: false,
          gap: {
            category: 'pg_cron',
            name: 'cron.job',
            reason: '未读取到实例参数 shared_preload_libraries，无法自动开通 pg_cron',
          },
        };
      }
      const enumList: string[] = Array.isArray(param.EnumValue)
        ? param.EnumValue.map(String)
        : String(param.EnumValue ?? '').split(',').map((v: string) => v.trim()).filter(Boolean);
      if (enumList.length > 0 && !enumList.includes(PG_CRON_LIB)) {
        return {
          ok: false,
          gap: {
            category: 'pg_cron',
            name: 'cron.job',
            reason: '当前内核版本的 shared_preload_libraries 白名单不含 pg_cron，请升级内核小版本后再启用',
          },
        };
      }
      const currentValue = String(param.CurrentValue ?? '');
      if (!parsePreloadList(currentValue).includes(PG_CRON_LIB)) {
        const nextValue = appendPreloadLibs(currentValue, [PG_CRON_LIB]);
        await svc.request('ModifyDBInstanceParameters', {
          DBInstanceId: instance.instanceId,
          ParamList: [{ Name: PRELOAD_PARAM, ExpectedValue: nextValue }],
        });
        await sleep(DELAY_AFTER_MODIFY_MS);
      }

      // 改参后按 console 同款状态机：可操作态才发起重启；restarting / job running 只等待
      let restartSubmitted = false;
      while (Date.now() < deadline) {
        let status = '';
        try {
          status = await describeInstanceStatus(svc, instance.instanceId);
        } catch {
          status = '';
        }
        if (status === 'restarting' || status === 'job running') {
          restartSubmitted = true;
          break;
        }
        if (INSTANCE_BLOCKED_STATUSES.has(status)) {
          return {
            ok: false,
            gap: {
              category: 'pg_cron',
              name: 'cron.job',
              reason: `实例处于阻塞态 ${status}，无法自动重启使 pg_cron 预加载生效`,
            },
          };
        }
        if (INSTANCE_OPERABLE_STATUSES.has(status)) {
          if (await isPreloadLoaded(runner)) {
            restartSubmitted = true;
            break;
          }
          try {
            await svc.request('RestartDBInstance', { DBInstanceId: instance.instanceId });
            restartSubmitted = true;
            break;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (/InstanceStatusLimit/i.test(msg)) {
              await sleep(DEFAULT_POLL_MS);
              continue;
            }
            throw err;
          }
        }
        await sleep(DEFAULT_POLL_MS);
      }
      if (!restartSubmitted) {
        return {
          ok: false,
          gap: {
            category: 'pg_cron',
            name: 'cron.job',
            reason: '等待实例就绪超时，未能提交 RestartDBInstance 使 pg_cron 预加载生效',
          },
        };
      }

      const ready = await waitUntilOperable(svc, instance.instanceId, deadline);
      if (!ready) {
        return {
          ok: false,
          gap: {
            category: 'pg_cron',
            name: 'cron.job',
            reason: '重启后等待 PostgreSQL 实例恢复 running 超时',
          },
        };
      }
      let loaded = false;
      for (let i = 0; i < 3; i++) {
        if (await isPreloadLoaded(runner)) {
          loaded = true;
          break;
        }
        await sleep(DEFAULT_POLL_MS);
      }
      if (!loaded) {
        return {
          ok: false,
          gap: {
            category: 'pg_cron',
            name: 'cron.job',
            reason: '重启后 shared_preload_libraries 仍未包含 pg_cron，请检查实例参数与内核版本',
          },
        };
      }
    }

    // 执行启用扩展的 SQL；执行完后按 postgres/DescribeDBInstanceAttribute 查看实例/任务状态
    await runner.exec('CREATE EXTENSION IF NOT EXISTS pg_cron;');
    await waitUntilOperable(svc, instance.instanceId, deadline);

    if (!(await targetHasCron(runner))) {
      return {
        ok: false,
        gap: {
          category: 'pg_cron',
          name: 'cron.job',
          reason: 'CREATE EXTENSION pg_cron 已执行，但目标库仍未出现 cron.job',
        },
      };
    }

    // pg_cron 调度器只调度 cron.database_name 指向的库，与当前库不一致时任务不会执行
    try {
      const rows = await runner.query<{ cron_db?: string; cur_db?: string }>(
        "SELECT current_setting('cron.database_name', true) AS cron_db, current_database() AS cur_db",
      );
      const cronDb = rows[0]?.cron_db;
      const curDb = rows[0]?.cur_db;
      if (cronDb && curDb && cronDb !== curDb) {
        return {
          ok: true,
          gap: {
            category: 'pg_cron',
            name: 'cron.database_name',
            reason: `cron.database_name=${cronDb} 与当前数据库 ${curDb} 不一致，定时任务不会被执行；请把实例参数 cron.database_name 改为 ${curDb} 并重启实例`,
          },
        };
      }
    } catch {
      // 读取参数失败不影响开通结果
    }

    return { ok: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      detail: message,
      gap: {
        category: 'pg_cron',
        name: 'cron.job',
        reason: `自动开通 pg_cron 失败：${message.slice(0, 200)}`,
      },
    };
  }
}

export async function runCronModule(
  cfg: ResolvedConfig,
  plan: SchemaPlan,
  targetRaw?: PgClient | null,
): Promise<ModuleRunOutcome> {
  const jobs = plan.cronJobs ?? [];
  if (jobs.length === 0) {
    return { status: 'success', detail: '源端没有 pg_cron 定时任务，无需迁移' };
  }
  const runner = makeRunner(cfg, targetRaw);
  const gaps: GapReportItem[] = [];
  const failures: Array<{ key: string; error: string }> = [];
  const artifactPath = cfg.modules.cron.outputPath!;

  mkdirSync(dirname(artifactPath), { recursive: true });
  writeFileSync(artifactPath, renderArtifactSql(jobs));

  let hasCron = await targetHasCron(runner);
  let firstCreateError = '';
  if (!hasCron) {
    try {
      await runner.exec('CREATE EXTENSION IF NOT EXISTS pg_cron;');
      hasCron = await targetHasCron(runner);
    } catch (err) {
      firstCreateError = err instanceof Error ? err.message : String(err);
      hasCron = false;
    }
  }
  if (!hasCron) {
    // 预加载未生效或无权限时，走 postgres 云 API 改参/重启/开通闭环
    const enabled = await enablePgCronViaApi(cfg, runner);
    if (enabled.ok) {
      hasCron = await targetHasCron(runner);
      if (enabled.gap) gaps.push(enabled.gap);
    }
    if (!enabled.ok) {
      const gap: GapReportItem = enabled.gap ?? {
        category: 'pg_cron',
        name: 'cron.job',
        reason: '目标端未启用 pg_cron 扩展，无法自动创建定时任务；请在 CloudBase 控制台开通 pg_cron 后重试，' +
          `或开通后手工执行 ${artifactPath}`,
      };
      gaps.push(gap);
      const detailMsg = (enabled.detail ?? firstCreateError ?? gap.reason).slice(0, 160);
      return {
        status: 'skipped',
        detail: `目标端未启用 pg_cron，${jobs.length} 个任务已输出到 ${artifactPath} 待开通后执行（${detailMsg}）`,
        gaps,
      };
    }
  }
  if (!hasCron) {
    gaps.push({
      category: 'pg_cron',
      name: 'cron.job',
      reason: '目标端未启用 pg_cron 扩展，定时任务已输出到待执行 SQL 文件',
      detail: artifactPath,
    });
    return {
      status: 'skipped',
      detail: `目标端未启用 pg_cron，${jobs.length} 个任务已输出到 ${artifactPath}`,
      gaps,
    };
  }

  const hasScf = await targetHasExtension(runner, 'tencentdb_scf');
  let migrated = 0;
  for (const job of jobs) {
    const translated = translateCommand(job, hasScf);
    if (translated.gap) {
      gaps.push({ category: 'pg_cron', ...translated.gap });
      continue;
    }
    try {
      const existing = await runner.query<{ jobid: string }>(
        `SELECT jobid::text AS jobid FROM cron.job WHERE jobname = ${quoteLiteral(job.jobname)}`,
      );
      for (const row of existing) {
        await runner.exec(`SELECT cron.unschedule(${Number(row.jobid)});`);
      }
      await runner.exec(
        `SELECT cron.schedule(${quoteLiteral(job.jobname)}, ${quoteLiteral(job.schedule)}, ${quoteLiteral(translated.command)});`,
      );
      if (!job.active) {
        await runner.exec(
          `UPDATE cron.job SET active = false WHERE jobname = ${quoteLiteral(job.jobname)};`,
        );
      }
      migrated += 1;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      failures.push({ key: `cron:${job.jobname}`, error: message });
    }
  }

  const total = jobs.length;
  return {
    status: failures.length ? 'failed' : migrated === total ? 'success' : 'skipped',
    detail:
      `pg_cron 任务 ${migrated}/${total} 已迁移` +
      (gaps.length ? `，${gaps.length} 个需人工处理（见 cron-jobs.sql）` : ''),
    failures,
    gaps,
  };
}
