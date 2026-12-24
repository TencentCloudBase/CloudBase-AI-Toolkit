import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CloudApi } from '../../target/cloudApi.ts';
import { zipDirectory } from './zip.ts';
import type { FunctionCompatReport, ResolvedConfig } from '../../types.ts';
import { buildFunction } from './build.ts';
import { scanFunctions, toCompatReport } from './scan.ts';
import { applyFunctionsOpa, type OpaResult } from './opa.ts';

export interface FunctionsRunResult {
  status: 'success' | 'failed' | 'skipped';
  detail: string;
  functions: FunctionCompatReport[];
  manifestPath?: string;
  opa?: OpaResult;
}

function readEnvKeys(functionsDir: string): string[] {
  const envPath = join(functionsDir, '.env');
  if (!existsSync(envPath)) return [];
  return readFileSync(envPath, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && line.includes('='))
    .map((line) => line.slice(0, line.indexOf('=')).trim())
    .filter(Boolean);
}


const FUNCTION_ZIP_LIMIT = 1.5 * 1024 * 1024;

async function resolveFunctionGateway(api: CloudApi): Promise<string> {
  try {
    const res = await api.tcb('DescribeHTTPServiceRoute', {
      Filters: [{ Name: 'DomainType', Values: ['HTTPSERVICE'] }],
    });
    const domains = (res?.Domains ?? []) as Array<{ Domain?: string; DomainType?: string; IsDefault?: boolean }>;
    const http = domains.find((d) => d.DomainType === 'HTTPSERVICE' && d.IsDefault && d.Domain);
    if (http?.Domain) return http.Domain;
  } catch {
    // 交给调用方处理
  }
  throw new Error('未找到环境默认 HTTP 访问域名（DescribeHTTPServiceRoute DomainType=HTTPSERVICE）');
}

async function resolveCompatKeys(api: CloudApi, configured: { publishableKey?: string; apiKey?: string }): Promise<{ publishableKey?: string; apiKey?: string }> {
  const result = { ...configured };
  for (const [keyType, field] of [
    ['publish_key', 'publishableKey'],
    ['api_key', 'apiKey'],
  ] as const) {
    if (result[field]) continue;
    try {
      const list = await api.tcb('DescribeApiKeyList', { KeyType: keyType });
      // api_key 列表值是脱敏的（含 *），只有 CreateApiKey 返回的一次性明文可用
      const usable = ((list?.Data ?? []) as Array<{ ApiKey?: string }>).find(
        (k) => k.ApiKey && !k.ApiKey.includes('*'),
      );
      result[field] = usable?.ApiKey;
    } catch {
      // 忽略，下面按需创建
    }
    if (!result[field]) {
      try {
        const created = await api.tcb('CreateApiKey', { KeyType: keyType });
        result[field] = created?.ApiKey;
      } catch {
        // 无权限自动创建时留空
      }
    }
  }
  return result;
}

async function waitFunctionActive(api: CloudApi, name: string): Promise<Record<string, any>> {
  const deadline = Date.now() + 5 * 60 * 1000;
  for (;;) {
    const fn = await api.tcb('GetFunction', { FunctionName: name });
    if (fn.Namespace !== api.envId) throw new Error(`函数 ${name} 的 Namespace 与目标环境不一致`);
    const status = String(fn?.Status ?? '');
    if (status === 'Active') return fn;
    if (/Failed$/i.test(status)) {
      const reasons = ((fn?.StatusReasons ?? []) as Array<{ ErrorCode?: string; ErrorMessage?: string }>)
        .map((r) => `[${r.ErrorCode}] ${r.ErrorMessage}`)
        .join('; ');
      throw new Error(`函数 ${name} 状态 ${status}${reasons ? `：${reasons}` : ''}`);
    }
    if (Date.now() > deadline) throw new Error(`等待函数 ${name} 就绪超时（当前 ${status}）`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}

function assertEnvironmentSize(variables: Array<{ Key: string; Value: string }>): void {
  const size = variables.reduce((total, v) => total + Buffer.byteLength(v.Key) + Buffer.byteLength(v.Value), 0);
  if (size > 8 * 1024) throw new Error('云函数环境变量超过保守的 8 KiB 上限');
}

/** 创建或覆盖更新函数：新建走 CreateFunction；已存在则 UpdateFunctionCode + 合并环境变量后 UpdateFunctionConfiguration */
async function upsertFunction(
  api: CloudApi,
  params: {
    name: string;
    type: 'http' | 'event';
    backend: string;
    zipBase64: string;
    env: Record<string, string>;
    logServices?: { TopicId?: string; LogsetId?: string };
  },
): Promise<void> {
  const isCbf = params.backend === 'cbf';
  const handler = params.type === 'http' ? 'scf_bootstrap' : 'index.main';
  const variables = Object.entries(params.env).map(([Key, Value]) => ({ Key, Value }));
  assertEnvironmentSize(variables);
  const create: Record<string, unknown> = {
    FunctionName: params.name,
    Description: `migrated from supabase edge function ${params.name}`,
    Runtime: isCbf ? 'Nodejs24.11' : 'Nodejs20.19',
    Handler: handler,
    Type: params.type === 'http' ? 'HTTP' : 'Event',
    MemorySize: isCbf ? 1024 : 512,
    Timeout: 20,
    InstallDependency: 'FALSE',
    Environment: { Variables: variables },
    Code: { ZipFile: params.zipBase64 },
  };
  if (!isCbf) {
    create.Stamp = 'MINI_QCBASE';
    create.Role = 'TCB_QcsRole';
    if (params.logServices?.TopicId) create.ClsTopicId = params.logServices.TopicId;
    if (params.logServices?.LogsetId) create.ClsLogsetId = params.logServices.LogsetId;
  }
  try {
    await api.tcb('CreateFunction', create);
    await waitFunctionActive(api, params.name);
    return;
  } catch (err: any) {
    if (!/^ResourceInUse\.Function/.test(err?.code ?? '')) throw err;
  }
  const existing = await waitFunctionActive(api, params.name);
  if (String(existing.Type ?? '').toUpperCase() !== String(create.Type).toUpperCase()) {
    throw new Error(`已存在同名 ${existing.Type} 类型函数，与目标类型 ${create.Type} 不一致；请先删除或改用 modules.functions.type=${String(existing.Type).toLowerCase()}`);
  }
  // 环境变量为整表覆盖：保留已有 Secret 引用等字段，仅覆盖本次显式传入的值。
  const merged = new Map<string, Record<string, any>>();
  for (const v of existing.Environment?.Variables ?? []) merged.set(v.Key, v);
  for (const [Key, Value] of Object.entries(params.env)) merged.set(Key, { Key, Value });
  const mergedVariables = [...merged.values()];
  assertEnvironmentSize(mergedVariables.map((v) => ({ Key: v.Key, Value: v.Value ?? '' })));
  await api.tcb('UpdateFunctionCode', {
    FunctionName: params.name,
    Handler: handler,
    InstallDependency: 'FALSE',
    Code: { ZipFile: params.zipBase64 },
  });
  await waitFunctionActive(api, params.name);
  await api.tcb('UpdateFunctionConfiguration', {
    FunctionName: params.name,
    Environment: { Variables: mergedVariables },
  });
  await waitFunctionActive(api, params.name);
}

/** 在默认 HTTP 访问域名上把 /functions/v1/<name> 路由到函数，鉴权与源端 verify_jwt 一致 */
async function upsertRoute(api: CloudApi, domain: string, name: string, type: 'http' | 'event', auth: boolean): Promise<void> {
  const route = {
    Path: `/functions/v1/${name}`,
    UpstreamResourceType: type === 'http' ? 'WEB_SCF' : 'SCF',
    UpstreamResourceName: name,
    EnableAuth: auth,
    Enable: true,
  };
  const readRoute = async () => {
    const result = await api.tcb('DescribeHTTPServiceRoute');
    return result.Domains?.find((d: any) => d.Domain === domain)?.Routes?.find((r: any) => r.Path === route.Path);
  };
  const existing = await readRoute();
  if (existing && (existing.UpstreamResourceName !== name || existing.UpstreamResourceType !== route.UpstreamResourceType)) {
    throw new Error(`路由 ${route.Path} 已指向其他上游，拒绝覆盖`);
  }
  const next = { ...route } as Record<string, unknown>;
  for (const key of ['EnableSafeDomain', 'EnablePathTransmission', 'PathRewrite', 'QPSPolicy', 'Extension']) {
    if (existing?.[key] !== undefined) next[key] = existing[key];
  }
  await api.tcb(existing ? 'ModifyHTTPServiceRoute' : 'CreateHTTPServiceRoute', { Domain: { Domain: domain, Routes: [next] } });
  const actual = await readRoute();
  if (!actual || actual.UpstreamResourceName !== name || actual.UpstreamResourceType !== route.UpstreamResourceType || actual.EnableAuth !== auth || actual.Enable !== true) {
    throw new Error(`路由 ${route.Path} 的回读结果与目标配置不一致`);
  }
}

/** 数据面网关基础地址：国际站用 gatewayUrl 显式覆盖，默认国内站。 */
function gatewayBase(cfg: ResolvedConfig): string {
  const configured = cfg.modules.functions.gatewayUrl?.trim();
  if (configured) {
    const url = new URL(/^https?:\/\//.test(configured) ? configured : `https://${configured}`);
    return url.origin;
  }
  return `https://${cfg.target.envId}.api.tcloudbasegateway.com`;
}

function functionsHttpApiUrl(cfg: ResolvedConfig, backend: string, name: string): string {
  const suffix = backend === 'scf' ? '?webfn=true' : '';
  return `${gatewayBase(cfg)}/v1/functions/${name}${suffix}`;
}

async function deployFunctionsToCloudBase(
  cfg: ResolvedConfig,
  reports: FunctionCompatReport[],
  outDir: string,
): Promise<{ deployed: number; errors: string[]; baseUrl?: string; opa: OpaResult }> {
  const api = CloudApi.fromConfig(cfg, '部署云函数');
  const type = cfg.modules.functions.type;
  const entry = cfg.modules.functions.entry;
  const envInfo = await api.envInfo();
  const backend = envInfo?.Functions?.[0]?.Backend;
  if (backend !== 'scf' && backend !== 'cbf') throw new Error('DescribeEnvInfo 未返回已知云函数后端，停止部署');
  const logService = (envInfo?.CustomLogServices?.[0] ?? envInfo?.LogServices?.[0]) as any;
  const logServices = logService
    ? { TopicId: logService.ClsTopicId ?? logService.TopicId, LogsetId: logService.ClsLogsetId ?? logService.LogsetId }
    : undefined;
  // 仅在显式选择 gateway-route/both 时才解析并创建网关路由
  const domain = entry === 'http-api' ? undefined : await resolveFunctionGateway(api);
  const customEnv = Object.fromEntries(Object.entries(cfg.modules.functions.env ?? {}).map(([key, value]) => [key.startsWith('SUPABASE_') ? `CB_${key}` : key, value]));
  const keys = await resolveCompatKeys(api, {
    publishableKey: customEnv.CB_SUPABASE_ANON_KEY,
    apiKey: customEnv.CB_SUPABASE_SERVICE_ROLE_KEY ?? cfg.target.apiKey,
  });
  const compatBase = `${gatewayBase(cfg)}/supabase`;
  const baseEnv: Record<string, string> = {
    CB_SUPABASE_URL: compatBase,
    ...(keys.publishableKey ? { CB_SUPABASE_ANON_KEY: keys.publishableKey } : {}),
    ...(keys.apiKey ? { CB_SUPABASE_SERVICE_ROLE_KEY: keys.apiKey, CLOUDBASE_APIKEY: keys.apiKey } : {}),
    ...customEnv,
  };
  const errors: string[] = [];
  let deployed = 0;
  for (const report of reports.filter((r) => r.built)) {
    try {
      const zip = zipDirectory(join(outDir, report.name));
      if (zip.length > FUNCTION_ZIP_LIMIT) {
        throw new Error(`代码包 ${(zip.length / 1024 / 1024).toFixed(2)}MB 超过 ZipFile 上限 1.5MB，请改用 deployCommand（如 tcb fn deploy）部署`);
      }
      await upsertFunction(api, {
        name: report.name,
        type,
        backend,
        zipBase64: zip.toString('base64'),
        env: baseEnv,
        logServices,
      });
      if (domain) await upsertRoute(api, domain, report.name, type, report.verifyJwt);
      report.deployed = true;
      report.url = functionsHttpApiUrl(cfg, backend, report.name);
      report.gatewayUrl = domain ? `https://${domain}/functions/v1/${report.name}` : undefined;
      deployed += 1;
    } catch (err) {
      report.deployed = false;
      report.deployError = err instanceof Error ? err.message : String(err);
      errors.push(`${report.name}: ${report.deployError}`);
    }
  }
  const opa = await applyFunctionsOpa(
    api,
    cfg.modules.functions.opa,
    reports,
    join(outDir, 'opa-policy.rego'),
  );
  return {
    deployed,
    errors,
    baseUrl: `${gatewayBase(cfg)}/v1/functions`,
    opa,
  };
}

export async function runFunctionsModule(cfg: ResolvedConfig): Promise<FunctionsRunResult> {
  const sourceDir = cfg.modules.functions.sourceDir ?? cfg.source.functionsDir;
  if (!sourceDir || !existsSync(sourceDir)) {
    return {
      status: 'skipped',
      detail: `未找到 Edge Functions 源码目录（${sourceDir ?? '未配置'}）`,
      functions: [],
    };
  }
  const outDir = cfg.modules.functions.outDir ?? join(dirname(cfg.configPath), 'out/functions');
  mkdirSync(outDir, { recursive: true });

  const sources = scanFunctions(sourceDir, {
    adapters: cfg.modules.functions.adapters,
    functionAdapters: cfg.modules.functions.functionAdapters,
  });
  const reports: FunctionCompatReport[] = [];
  let anyError = false;
  let adaptedCount = 0;

  for (const src of sources) {
    const report = toCompatReport(src);
    if (src.adapters.length > 0) adaptedCount += 1;
    if (src.tier === 'rewrite') {
      const fnAdapters = [
        ...(cfg.modules.functions.adapters ?? []),
        ...(cfg.modules.functions.functionAdapters?.[src.name] ?? []),
      ];
      const result = await buildFunction(src, sourceDir, outDir, {
        adapters: fnAdapters,
        aliases: cfg.modules.functions.aliases,
        type: cfg.modules.functions.type,
      });
      report.built = result.built;
      report.outputFile = result.outputFile;
      report.error = result.error;
      if (!result.built) anyError = true;
    } else {
      report.built = false;
    }
    reports.push(report);
  }

  const envKeys = readEnvKeys(sourceDir);
  const manifest = {
    generatedAt: new Date().toISOString(),
    sourceDir,
    envKeys,
    deploy: cfg.modules.functions.deploy ? 'requested' : 'skipped',
    functions: reports.map((r) => ({
      name: r.name,
      tier: r.tier,
      verifyJwt: r.verifyJwt,
      entry: r.entry,
      built: r.built ?? false,
      outputFile: r.outputFile,
      error: r.error,
      reasons: r.reasons,
      handler: r.built ? (cfg.modules.functions.type === 'http' ? 'scf_bootstrap' : 'index.main') : null,
      deployed: r.deployed ?? false,
      url: r.url,
      deployError: r.deployError,
      platformApis: r.platformApis,
      adapters: r.adapters,
      warnings: r.warnings,
    })),
  };
  const manifestPath = join(outDir, 'functions-manifest.json');

  let deployNote = '';
  let opaResult: OpaResult | undefined;
  if (cfg.modules.functions.deploy) {
    if (cfg.modules.functions.deployCommand) {
      try {
        for (const r of reports.filter((x) => x.built)) {
          execFileSync('sh', ['-c', cfg.modules.functions.deployCommand], {
            cwd: outDir,
            env: { ...process.env, ...(cfg.modules.functions.env ?? {}), FUNCTION_NAME: r.name },
            stdio: 'inherit',
          });
        }
        deployNote = '；已按 deployCommand 部署';
      } catch (err) {
        anyError = true;
        deployNote = '；部署命令失败：' + (err instanceof Error ? err.message : String(err));
      }
    } else if (cfg.target.secretId && cfg.target.secretKey) {
      const deployRes = await deployFunctionsToCloudBase(cfg, reports, outDir);
      opaResult = deployRes.opa;
      if (deployRes.errors.length > 0) anyError = true;
      deployNote =
        deployRes.deployed > 0
          ? `；已部署 ${deployRes.deployed} 个云函数到 CloudBase（HTTP API 前缀 ${deployRes.baseUrl}）` +
            (deployRes.errors.length ? `，${deployRes.errors.length} 个失败` : '')
          : `；云函数部署失败：${deployRes.errors.join('; ').slice(0, 300)}`;
      if (deployRes.deployed > 0) deployNote += `；OPA：${opaResult.detail}`;
    } else {
      anyError = true;
      deployNote = '；已请求部署但缺少腾讯云 AK/SK 与 deployCommand，产物写入 ' + outDir;
    }
  }

  manifest.generatedAt = new Date().toISOString();
  manifest.functions = reports.map((r) => ({
    name: r.name,
    tier: r.tier,
    verifyJwt: r.verifyJwt,
    entry: r.entry,
    built: r.built ?? false,
    outputFile: r.outputFile,
    error: r.error,
    reasons: r.reasons,
    handler: r.built ? (cfg.modules.functions.type === 'http' ? 'scf_bootstrap' : 'index.main') : null,
    deployed: r.deployed ?? false,
    url: r.url,
    deployError: r.deployError,
    platformApis: r.platformApis,
    adapters: r.adapters,
    warnings: r.warnings,
    gatewayUrl: r.gatewayUrl,
  }));
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

  const rewritten = reports.filter((r) => r.tier === 'rewrite').length;
  const container = reports.filter((r) => r.tier === 'container').length;
  return {
    status: anyError ? 'failed' : 'success',
    detail: `共 ${reports.length} 个函数：${rewritten} 个可改写为 Node 云函数，${container} 个需容器保真运行（入口：${cfg.modules.functions.entry}）` +
      (adaptedCount ? `（${adaptedCount} 个使用按需适配器）` : '') + `${deployNote}`,
    functions: reports,
    manifestPath,
    opa: opaResult,
  };
}
