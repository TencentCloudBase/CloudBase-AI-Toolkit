import { getSourceProvider } from './providers/registry.ts';
import type {
  ModuleCapability,
  SourceProbeResult,
  TargetAuthMethod,
} from './providers/types.ts';
import type { ModuleName, ResolvedConfig } from './types.ts';

export type { ModuleCapability, SourceProbeResult, TargetAuthMethod } from './providers/types.ts';

export interface PreflightResult {
  authMethod: TargetAuthMethod;
  sourceApi: SourceProbeResult;
  capabilities: Record<ModuleName, ModuleCapability>;
}

export function resolveTargetAuthMethod(cfg: ResolvedConfig): TargetAuthMethod {
  if (cfg.target.apiKey) return 'apiKey';
  if (cfg.target.secretId && cfg.target.secretKey) return 'aksk';
  if (cfg.target.cliLoggedIn) return 'cli';
  return 'none';
}

export function deriveCapabilities(
  cfg: ResolvedConfig,
  authMethod: TargetAuthMethod,
  options: { targetDbUnavailable?: boolean } = {},
): Record<ModuleName, ModuleCapability> {
  return getSourceProvider(cfg.source.provider).deriveCapabilities(cfg, authMethod, options);
}

export async function runPreflight(cfg: ResolvedConfig): Promise<PreflightResult> {
  const provider = getSourceProvider(cfg.source.provider);
  const authMethod = resolveTargetAuthMethod(cfg);
  const sourceApi = provider.probeSource
    ? await provider.probeSource(cfg)
    : { checked: false, ok: true };
  const capabilities = provider.deriveCapabilities(cfg, authMethod);
  return { authMethod, sourceApi, capabilities };
}

export function describeAuthMethod(method: TargetAuthMethod): string {
  switch (method) {
    case 'apiKey':
      return 'API Key';
    case 'aksk':
      return '腾讯云 AK/SK';
    case 'cli':
      return 'CloudBase CLI 登录态';
    default:
      return '无';
  }
}
