import { CloudApi } from '../../target/cloudApi.ts';
import type { ResolvedConfig } from '../../types.ts';

const AUTHZ_KEY = 'authz.user.rego';
const OPA_MAX_BYTES = 2 * 1024;
const OPA_MAX_RULES = 20;

export type OpaMode = 'prompt' | 'auto' | 'off';

/** 按迁移函数的 verify_jwt 生成统一规则（匹配所有云函数，等价 Supabase verify_jwt 语义） */
export function buildFunctionsRego(verifyJwt: boolean[]): string {
  const header = 'package authz.user\n\ndefault allow := false\n';
  if (verifyJwt.length > 0 && verifyJwt.every((v) => v)) {
    return (
      header +
      '\n# migrated supabase edge functions (verify_jwt=true): any valid JWT\n' +
      'allow if {\n' +
      '  input.cloudbase.resource_type == "functions"\n' +
      '  not input.subject.auth_type == "unauthenticated"\n' +
      '}\n'
    );
  }
  return (
    header +
    '\n# migrated supabase edge functions (verify_jwt=false): public access\n' +
    'allow if {\n' +
    '  input.cloudbase.resource_type == "functions"\n' +
    '}\n'
  );
}

export interface OpaResult {
  mode: OpaMode;
  status: 'written' | 'pending' | 'skipped' | 'unchanged' | 'failed';
  policyPath?: string;
  detail: string;
  gap?: { category: string; name: string; reason: string };
}

function countRules(rego: string): number {
  return (rego.match(/^\s*(allow|deny)\b[^\n]*\bif\b/gm) ?? []).length;
}

/** 现有策略是否已覆盖所有云函数的放行规则 */
export function policyCoversFunctions(rego: string, requireJwt: boolean): boolean {
  if (!rego.includes('input.cloudbase.resource_type == "functions"')) return false;
  if (!requireJwt) return true;
  return rego.includes('unauthenticated');
}

export async function applyFunctionsOpa(
  api: CloudApi,
  mode: OpaMode,
  reports: Array<{ deployed?: boolean; verifyJwt: boolean }>,
  policyPath: string,
): Promise<OpaResult> {
  const deployed = reports.filter((r) => r.deployed);
  if (mode === 'off' || deployed.length === 0) {
    return { mode, status: 'skipped', detail: '未部署函数或 opa=off，跳过 OPA 策略' };
  }
  const allJwt = deployed.every((r) => r.verifyJwt);
  const mixed = !allJwt && deployed.some((r) => r.verifyJwt);
  const rego = buildFunctionsRego(deployed.map((r) => r.verifyJwt));
  const { writeFileSync } = await import('node:fs');
  writeFileSync(policyPath, rego);

  if (mode === 'prompt') {
    return {
      mode,
      status: 'pending',
      policyPath,
      detail: `已生成 OPA 策略 ${policyPath}，配置 modules.functions.opa: auto 后写入 authz.user.rego`,
      gap: {
        category: 'opa-policy',
        name: 'opa-policy-pending',
        reason: `环境级 OPA 策略未写入，需人工确认后写入 ${policyPath}`,
      },
    };
  }

  if (mixed) {
    return {
      mode,
      status: 'pending',
      policyPath,
      detail: '同时存在 verify_jwt=true/false 的函数；统一按 resource_type 放行会放宽受保护函数，未自动写入',
      gap: {
        category: 'opa-policy',
        name: 'opa-policy-mixed-verify-jwt',
        reason: `verify_jwt=true 与 false 混用，统一策略无法同时表达；请人工编写策略（${policyPath}）`,
      },
    };
  }

  try {
    const current = await api.tcb('DescribeEnvConfig', { Key: AUTHZ_KEY });
    const existing = String(current?.Item?.Value ?? '');
    if (policyCoversFunctions(existing, allJwt)) {
      return { mode, status: 'unchanged', policyPath, detail: '现有 OPA 策略已覆盖云函数放行规则' };
    }
    if (existing && existing.includes('input.cloudbase.resource_type == "functions"')) {
      return {
        mode,
        status: 'pending',
        policyPath,
        detail: '现有 OPA 策略已包含云函数规则但与目标语义不一致，未覆盖写入',
        gap: { category: 'opa-policy', name: 'opa-policy-conflict', reason: `现有 authz.user.rego 已含云函数规则，请人工合并 ${policyPath}` },
      };
    }
    const merged = existing ? `${existing.trimEnd()}\n\n${rego.split('\n').slice(3).join('\n')}` : rego;
    if (Buffer.byteLength(merged) > OPA_MAX_BYTES || countRules(merged) > OPA_MAX_RULES) {
      return {
        mode,
        status: 'pending',
        policyPath,
        detail: '合并后的 OPA 策略超过 2 KiB 或 20 条规则上限，未写入',
        gap: { category: 'opa-policy', name: 'opa-policy-limit', reason: `策略合并超限，请人工精简 ${policyPath}` },
      };
    }
    await api.tcb('ModifyEnvConfig', { Key: AUTHZ_KEY, Value: merged });
    return { mode, status: 'written', policyPath, detail: '已写入 authz.user.rego（环境级 OPA 策略）' };
  } catch (err) {
    return {
      mode,
      status: 'failed',
      policyPath,
      detail: err instanceof Error ? err.message : String(err),
      gap: { category: 'opa-policy', name: 'opa-policy-write-failed', reason: err instanceof Error ? err.message : String(err) },
    };
  }
}

export async function verifyFunctionsOpa(api: CloudApi, requireJwt: boolean): Promise<{ passed: boolean; detail: string }> {
  try {
    const res = await api.tcb('DescribeEnvConfig', { Key: AUTHZ_KEY });
    const rego = String(res?.Item?.Value ?? '');
    if (!rego) return { passed: false, detail: '环境未配置 authz.user.rego' };
    if (!rego.includes('input.cloudbase.resource_type == "functions"')) {
      return { passed: false, detail: 'OPA 策略未包含云函数放行规则' };
    }
    if (requireJwt && !rego.includes('unauthenticated')) {
      return { passed: false, detail: 'OPA 策略放行云函数但未限制未认证调用' };
    }
    return { passed: true, detail: 'OPA 策略已放行云函数' };
  } catch (err) {
    return { passed: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

/** 根据迁移报告里已部署的函数检查 OPA 策略；无已部署函数或无 AK/SK 时返回 undefined */
export async function verifyDeployedFunctionsOpa(cfg: ResolvedConfig): Promise<{ passed: boolean; detail: string } | undefined> {
  const { readFileSync } = await import('node:fs');
  let deployed: Array<{ deployed?: boolean; verifyJwt: boolean }> = [];
  try {
    const report = JSON.parse(readFileSync(cfg.reportPath, 'utf8')) as { functions?: Array<{ deployed?: boolean; verifyJwt: boolean }> };
    deployed = (report.functions ?? []).filter((f) => f.deployed);
  } catch {
    return undefined;
  }
  if (deployed.length === 0 || !cfg.target.secretId || !cfg.target.secretKey) return undefined;
  const requireJwt = deployed.every((f) => f.verifyJwt);
  return verifyFunctionsOpa(CloudApi.fromConfig(cfg, '校验 OPA 策略'), requireJwt);
}
