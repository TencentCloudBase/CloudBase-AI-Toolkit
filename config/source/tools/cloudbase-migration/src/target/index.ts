import type { ResolvedConfig } from '../types.ts';
import { DirectTarget } from './target.ts';
import type { Target } from './target.ts';

/** 有 target.databaseUrl 时创建直连目标，否则返回 null（由其他通道兜底）。 */
export async function createTarget(cfg: ResolvedConfig): Promise<Target | null> {
  if (!cfg.target.databaseUrl) return null;
  return DirectTarget.connect(cfg.target.databaseUrl);
}

export { DirectTarget, ExecutePgsqlTarget } from './target.ts';
export type { Target };
