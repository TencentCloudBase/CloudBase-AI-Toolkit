import type { GapReportItem, MigrationObject, ResolvedConfig } from '../types.ts';
import type { StateStore } from '../state.ts';
import type { SchemaRunResult } from './schema.ts';
import { SqlApiClient } from '../target/sqlApi.ts';
import { CloudApi } from '../target/cloudApi.ts';

interface MigrationInput {
  Version: string;
  Name: string;
  Query?: string;
}

function indexToLetters(index: number): string {
  let n = index;
  let out = '';
  do {
    out = String.fromCharCode(97 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return out;
}

function formatVersion(baseMs: number, offsetSeconds: number): string {
  const d = new Date(baseMs + offsetSeconds * 1000);
  const pad = (x: number, len = 2) => String(x).padStart(len, '0');
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
  );
}

async function waitTask(api: CloudApi, taskId: string): Promise<void> {
  const deadline = Date.now() + 10 * 60 * 1000;
  while (Date.now() < deadline) {
    const task = await api.tcb('DescribeTaskResult', { TaskId: taskId });
    const status = String(task.Status ?? '').toLowerCase();
    if (status === 'succeed') return;
    if (status === 'failed') {
      throw new Error(`PG migration 任务失败：${task.Reason ?? '未知原因'}`);
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error(`等待 PG migration 任务 ${taskId} 超时`);
}

class MigrationPusher {
  private api: CloudApi;
  private prefix: string;
  private baseMs = Date.now();
  private seq = 0;
  private remote: MigrationInput[] = [];

  constructor(cfg: ResolvedConfig) {
    this.api = CloudApi.fromConfig(cfg, '官方 PG migration API 通道');
    const sanitized = cfg.source.provider.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    this.prefix = sanitized || 'migration';
  }

  async loadRemote(): Promise<void> {
    const summaries: Array<{ Version: string; Name: string }> = [];
    for (let offset = 0; ; offset += 500) {
      const page = await this.api.tcb('ListPGUserMigrations', { Limit: 500, Offset: offset });
      const items = (page?.Migrations ?? []) as Array<{ Version: string; Name: string }>;
      summaries.push(...items);
      if (items.length < 500) break;
    }
    this.remote = [];
    for (const item of summaries) {
      // 已应用的版本只需提交 Version + Name（与官方 SDK 行为一致）
      this.remote.push({ Version: item.Version, Name: item.Name });
      const v = item.Version;
      if (/^\d{14}$/.test(v)) {
        const remoteMs = Date.UTC(+v.slice(0, 4), +v.slice(4, 6) - 1, +v.slice(6, 8), +v.slice(8, 10), +v.slice(10, 12), +v.slice(12, 14));
        if (remoteMs >= this.baseMs) this.baseMs = remoteMs + 1000;
      }
    }
  }

  private nextMigration(objs: MigrationObject[]): MigrationInput {
    const idx = this.seq;
    this.seq += 1;
    return {
      Version: formatVersion(this.baseMs, idx),
      Name: `${this.prefix}_${indexToLetters(idx)}`,
      Query: objs.map((o) => o.sql).join('\n\n'),
    };
  }

  async pushBatch(objs: MigrationObject[]): Promise<void> {
    const migration = this.nextMigration(objs);
    const all = [...this.remote, migration];
    const preview = await this.api.tcb('PreviewPGUserMigrations', { Migrations: all });
    if (preview?.Executable === false) {
      const conflict = preview.Conflicts?.[0];
      throw new Error(`PG migration 预览存在冲突：${conflict ? JSON.stringify(conflict) : 'Executable=false'}`);
    }
    const push = await this.api.tcb('PushPGUserMigrations', { Migrations: all });
    await waitTask(this.api, push.TaskId);
    this.remote.push({ Version: migration.Version, Name: migration.Name });
  }
}

export async function runSchemaViaMigrationApi(
  cfg: ResolvedConfig,
  objects: MigrationObject[],
  state: StateStore,
  options: { force?: boolean } = {},
): Promise<SchemaRunResult> {
  const results: SchemaRunResult['results'] = [];
  const gaps: GapReportItem[] = [];
  const pending = objects.filter((o) => options.force || !state.isDone(o.key));
  for (const o of objects) {
    if (!pending.includes(o)) {
      results.push({ key: o.key, kind: o.kind, schema: o.schema, name: o.name, status: 'skipped' });
    }
  }
  if (pending.length === 0) return { status: 'success', results, gaps };

  const pusher = new MigrationPusher(cfg);
  await pusher.loadRemote();
  const api = new SqlApiClient(cfg);

  // 扩展需单独处理：CloudBase 普通迁移账号无 CREATE EXTENSION 权限，部分扩展需控制台开通
  const nonExtensions: MigrationObject[] = [];
  for (const obj of pending) {
    if (obj.kind !== 'extension') {
      nonExtensions.push(obj);
      continue;
    }
    state.beginObject(obj.key, obj.kind, obj.schema, obj.name);
    try {
      await api.exec(obj.sql);
      state.markObject(obj.key, obj.kind, obj.schema, obj.name, 'done');
      results.push({ key: obj.key, kind: obj.kind, schema: obj.schema, name: obj.name, status: 'done' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/permission denied|42501/i.test(msg)) {
        const reason = `无法通过 SQL 创建扩展 ${obj.name}，需在 CloudBase 控制台开通`;
        gaps.push({ category: 'extension', name: obj.name, reason, detail: msg.slice(0, 200) });
        state.markObject(obj.key, obj.kind, obj.schema, obj.name, 'skipped', reason);
        results.push({ key: obj.key, kind: obj.kind, schema: obj.schema, name: obj.name, status: 'skipped', error: reason });
      } else {
        state.markObject(obj.key, obj.kind, obj.schema, obj.name, 'failed', msg);
        results.push({ key: obj.key, kind: obj.kind, schema: obj.schema, name: obj.name, status: 'failed', error: msg });
      }
    }
  }

  const pushWithSplit = async (objs: MigrationObject[]): Promise<void> => {
    if (objs.length === 0) return;
    try {
      await pusher.pushBatch(objs);
      for (const o of objs) {
        state.markObject(o.key, o.kind, o.schema, o.name, 'done');
        results.push({ key: o.key, kind: o.kind, schema: o.schema, name: o.name, status: 'done' });
      }
    } catch (err) {
      if (objs.length === 1) {
        const msg = err instanceof Error ? err.message : String(err);
        state.markObject(objs[0].key, objs[0].kind, objs[0].schema, objs[0].name, 'failed', msg);
        results.push({
          key: objs[0].key,
          kind: objs[0].kind,
          schema: objs[0].schema,
          name: objs[0].name,
          status: 'failed',
          error: msg,
        });
        return;
      }
      const mid = Math.ceil(objs.length / 2);
      await pushWithSplit(objs.slice(0, mid));
      await pushWithSplit(objs.slice(mid));
    }
  };

  const batchSize = 30;
  for (let i = 0; i < nonExtensions.length; i += batchSize) {
    await pushWithSplit(nonExtensions.slice(i, i + batchSize));
  }

  const hasFailed = results.some((r) => r.status === 'failed');
  return { status: hasFailed ? 'failed' : 'success', results, gaps };
}
