#!/usr/bin/env node
import { MODULE_PLANES } from './channels.ts';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parse } from 'yaml';
import { loadConfig, enabledModules, type InputOverrides } from './config.ts';
import {
  ALL_MODULES,
  readReport,
  renderReportMarkdown,
  runInventory,
  runMigrate,
  runVerify,
} from './orchestrator.ts';
import type { ModuleName, ResolvedConfig } from './types.ts';

const HELP = `用法：cloudbase-migrate <command> [options]

命令：
  inventory  盘点源端对象、不兼容能力与 Edge Functions
  plan       输出迁移计划与不兼容清单（不写入目标）
  migrate    执行迁移（可重复执行，已成功对象跳过）
  resume     migrate 的别名
  verify     校验迁移结果（清单 diff、行数与哈希、Auth 计数、Storage 计数与字节大小）
  report     渲染迁移报告（markdown/json）

选项：
  --config <path>       单个迁移单元的 YAML 配置（不传时仅用参数与环境变量）
  --manifest <path>     批量清单：units: [{ id, config }]
  --source-provider <name>            源提供商（当前支持：supabase，缺省 supabase）
  --source-api-url <url>              源 Supabase API 地址
  --source-service-role-key <key>     源 Supabase service role / secret key
  --source-db-url <url>               源数据库连接串（可选，按需）
  --source-functions-dir <path>       Edge Functions 源码目录
  --target-env-id <id>                目标 CloudBase 环境 ID
  --target-region <region>            目标 CloudBase 地域
  --target-db-url <url>               目标数据库连接串（可选，按需）
  --target-api-key <key>              目标 CloudBase API Key（可选，Storage 迁移需要）
  --secret-id <id> / --secret-key <k> 目标腾讯云 AK/SK（可选）
  --modules <a,b>       限定模块：schema,data,auth,storage,realtime,cron,functions
  --fail-fast           遇错即停
  --force               忽略状态库，重做已成功对象
  --out <path>          inventory/plan/report 输出文件
  --json                report 输出 JSON
  -h, --help
`;

interface Parsed {
  command: string | undefined;
  config?: string;
  manifest?: string;
  modules?: ModuleName[];
  failFast: boolean;
  force: boolean;
  out?: string;
  json: boolean;
  overrides: InputOverrides;
}

function parseCli(argv: string[]): Parsed {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      manifest: { type: 'string' },
      modules: { type: 'string' },
      'fail-fast': { type: 'boolean' },
      force: { type: 'boolean' },
      out: { type: 'string' },
      json: { type: 'boolean' },
      'source-provider': { type: 'string' },
      'source-api-url': { type: 'string' },
      'source-service-role-key': { type: 'string' },
      'source-db-url': { type: 'string' },
      'source-functions-dir': { type: 'string' },
      'target-env-id': { type: 'string' },
      'target-region': { type: 'string' },
      'target-db-url': { type: 'string' },
      'target-api-key': { type: 'string' },
      'secret-id': { type: 'string' },
      'secret-key': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(HELP);
    process.exit(0);
  }
  const modules = values.modules
    ? values.modules
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => {
          if (!ALL_MODULES.includes(s as ModuleName)) {
            throw new Error(`不支持的模块名 --modules=${s}（可用：${ALL_MODULES.join(',')}）`);
          }
          return s as ModuleName;
        })
    : undefined;
  return {
    command: positionals[0],
    config: values.config as string | undefined,
    manifest: values.manifest as string | undefined,
    modules,
    failFast: Boolean(values['fail-fast']),
    force: Boolean(values.force),
    out: values.out as string | undefined,
    json: Boolean(values.json),
    overrides: {
      sourceProvider: values['source-provider'] as string | undefined,
      sourceApiUrl: values['source-api-url'] as string | undefined,
      sourceServiceRoleKey: values['source-service-role-key'] as string | undefined,
      sourceDatabaseUrl: values['source-db-url'] as string | undefined,
      sourceFunctionsDir: values['source-functions-dir'] as string | undefined,
      targetEnvId: values['target-env-id'] as string | undefined,
      targetRegion: values['target-region'] as string | undefined,
      targetDatabaseUrl: values['target-db-url'] as string | undefined,
      targetApiKey: values['target-api-key'] as string | undefined,
      secretId: values['secret-id'] as string | undefined,
      secretKey: values['secret-key'] as string | undefined,
    },
  };
}

function loadUnits(args: Parsed): ResolvedConfig[] {
  if (args.config) return [loadConfig(args.config, args.overrides)];
  if (args.manifest) {
    const raw = parse(readFileSync(resolve(args.manifest), 'utf8')) as { units?: Array<{ id?: string; config: string }> } | Array<{ config: string }>;
    const units = Array.isArray(raw) ? raw : (raw.units ?? []);
    const baseDir = dirname(resolve(args.manifest));
    return units.map((u) => loadConfig(resolve(baseDir, u.config), args.overrides));
  }
  if (
    args.overrides.sourceApiUrl ||
    args.overrides.sourceDatabaseUrl ||
    args.overrides.sourceProvider ||
    args.overrides.targetEnvId ||
    process.env.MIGRATION_SOURCE_PROVIDER
  ) {
    return [loadConfig(undefined, args.overrides)];
  }
  throw new Error('需要 --config <path>、--manifest <path>，或通过参数/环境变量提供源与目标入参');
}

function writeOut(path: string, content: string): void {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  writeFileSync(resolve(path), content);
  console.log(`已写入 ${path}`);
}

async function main(): Promise<number> {
  const args = parseCli(process.argv.slice(2));
  if (!args.command) {
    console.error(HELP);
    return 2;
  }
  const units = loadUnits(args);
  let exitCode = 0;

  for (const cfg of units) {
    console.log(`\n== 单元 ${cfg.id} ==`);
    switch (args.command) {
      case 'inventory': {
        const { plan, functions, storage, preflight } = await runInventory(cfg, { modules: args.modules });
        const payload = {
          unit: cfg.id,
          preflight: {
            authMethod: preflight.authMethod,
            sourceApi: preflight.sourceApi,
            capabilities: preflight.capabilities,
            targetProbe: preflight.targetProbe,
          },
          inventory: plan.inventory,
          storage,
          gaps: plan.gaps,
          rewrites: plan.rewrites,
          functions,
        };
        if (args.out) writeOut(args.out, JSON.stringify(payload, null, 2));
        else console.log(JSON.stringify(payload, null, 2));
        break;
      }
      case 'plan': {
        const { plan, storage, preflight, modules: selectedModules } = await runInventory(cfg, {
          modules: args.modules,
        });
        const payload = {
          unit: cfg.id,
          preflight: {
            authMethod: preflight.authMethod,
            sourceApi: preflight.sourceApi,
            capabilities: preflight.capabilities,
            targetProbe: preflight.targetProbe,
          },
          schemas: plan.schemas,
          modules: args.modules ? selectedModules : enabledModules(cfg),
          planes: MODULE_PLANES,
          objectsByKind: countBy(plan.objects, (o) => o.kind),
          objectsByPhase: countBy(plan.objects, (o) => o.phase),
          tables: plan.tables.length,
          sequences: plan.sequences.length,
          storage,
          gaps: plan.gaps,
          rewrites: plan.rewrites,
        };
        if (args.out) writeOut(args.out, JSON.stringify(payload, null, 2));
        else console.log(JSON.stringify(payload, null, 2));
        break;
      }
      case 'migrate':
      case 'resume': {
        const report = await runMigrate(cfg, {
          modules: args.modules,
          failFast: args.failFast,
          force: args.force,
        });
        console.log(`迁移完成：${report.status}，失败 ${report.failures.length} 项，报告 ${cfg.reportPath}`);
        if (report.status !== 'success') exitCode = 1;
        break;
      }
      case 'verify': {
        const modules = args.modules ?? enabledModules(cfg);
        const { items, passed } = await runVerify(cfg, modules);
        for (const item of items) {
          console.log(`[${item.passed ? '通过' : '未通过'}] ${item.module}/${item.check}: ${item.detail ?? ''}`);
        }
        if (!passed) exitCode = 1;
        break;
      }
      case 'report': {
        const report = readReport(cfg);
        if (!report) {
          console.error(`找不到迁移报告：${cfg.reportPath}`);
          exitCode = 1;
          break;
        }
        if (args.json) console.log(JSON.stringify(report, null, 2));
        else {
          const md = renderReportMarkdown(report);
          if (args.out) writeOut(args.out, md);
          else console.log(md);
        }
        break;
      }
      default:
        console.error(`未知命令：${args.command}`);
        return 2;
    }
  }
  return exitCode;
}

function countBy<T>(list: T[], key: (item: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of list) {
    const k = key(item);
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
    process.exit(1);
  });
