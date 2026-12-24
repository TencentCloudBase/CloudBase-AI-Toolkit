import type { ModuleName } from './types.ts';

/** 源端读平面：source-db 直连、source-api Supabase HTTP、source-files 本地函数目录。源端一律只读。 */
export type SourcePlane = 'source-db' | 'source-api' | 'source-files';
/** 目标写平面：target-db 直连、target-cloud-api 腾讯云 TC3 控制面、target-compat /supabase 兼容端点。 */
export type TargetPlane = 'target-db' | 'target-cloud-api' | 'target-compat' | 'local-output';

export interface ModulePlanes {
  /** 源端只读平面 */
  reads: SourcePlane[];
  /** 目标端写平面（按降级顺序） */
  writes: TargetPlane[];
  /** 目标端写入是否会创建/覆盖资源（不含破坏性操作） */
  mutatesTarget: boolean;
}

/** 每个模块的操作平面声明；`plan` 输出该表，文档见 references/_shared/channels.md */
export const MODULE_PLANES: Record<ModuleName, ModulePlanes> = {
  schema: { reads: ['source-db'], writes: ['target-db', 'target-cloud-api'], mutatesTarget: true },
  data: { reads: ['source-db'], writes: ['target-db', 'target-cloud-api'], mutatesTarget: true },
  auth: { reads: ['source-db'], writes: ['target-db', 'target-cloud-api'], mutatesTarget: true },
  realtime: { reads: ['source-db'], writes: ['target-db', 'target-cloud-api'], mutatesTarget: true },
  cron: { reads: ['source-db'], writes: ['target-db', 'target-cloud-api', 'local-output'], mutatesTarget: true },
  functions: { reads: ['source-files'], writes: ['local-output', 'target-cloud-api'], mutatesTarget: true },
};
