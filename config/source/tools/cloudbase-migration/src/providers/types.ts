import type { InputOverrides, ModuleName, ResolvedConfig, SourceConfig } from '../types.ts';
import type { SchemaPlan } from '../schema/introspect.ts';

export type TargetAuthMethod = 'apiKey' | 'aksk' | 'cli' | 'none';

export interface ModuleCapability {
  executable: boolean;
  channel?: string;
  reason?: string;
}

export interface SourceProbeResult {
  checked: boolean;
  ok: boolean;
  error?: string;
}

export interface SourceResolveContext {
  /** YAML 中 source 下的原始对象，字段由 provider 自行解析 */
  rawSource: Record<string, unknown>;
  /** YAML 中 modules 下的原始对象（provider 可读取模块相关配置，如 functions.sourceDir） */
  rawModules: Record<string, any>;
  baseDir: string;
  overrides: InputOverrides;
}

/**
 * 源提供商扩展接口。
 * 工具核心只依赖该接口：配置解析、源端预检、模块能力声明、结构自省；
 * 目标连接/通道选择、状态、重试、报告与模块编排由核心负责。
 */
export interface SourceProvider {
  /** 提供商标识，对应配置 source.provider */
  name: string;
  description?: string;
  /** 解析并校验该 provider 的源端入参，字段形态由 provider 自行定义 */
  resolveSource(ctx: SourceResolveContext): SourceConfig;
  /** 源端连通性/凭据探测（可选） */
  probeSource?(cfg: ResolvedConfig): Promise<SourceProbeResult>;
  /** 声明各迁移模块在该源上的可执行性与默认通道 */
  deriveCapabilities(
    cfg: ResolvedConfig,
    authMethod: TargetAuthMethod,
    options?: { targetDbUnavailable?: boolean },
  ): Record<ModuleName, ModuleCapability>;
  /** 读取源端结构并产出迁移计划（可选；不支持结构自省的 provider 可省略） */
  loadPlan?(cfg: ResolvedConfig): Promise<SchemaPlan>;
}
