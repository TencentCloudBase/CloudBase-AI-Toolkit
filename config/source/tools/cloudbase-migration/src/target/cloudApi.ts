import type { ResolvedConfig } from '../types.ts';
import { callTencentApi } from './tencent.ts';

const TCB_VERSION = '2018-06-08';

/** 目标环境的腾讯云 API 客户端（TC3 签名直调，不依赖 SDK）。 */
export class CloudApi {
  readonly envId: string;
  private secretId: string;
  private secretKey: string;
  private region: string;

  constructor(options: { envId: string; region: string; secretId: string; secretKey: string }) {
    this.envId = options.envId;
    this.region = options.region;
    this.secretId = options.secretId;
    this.secretKey = options.secretKey;
  }

  static fromConfig(cfg: ResolvedConfig, purpose = '云 API'): CloudApi {
    if (!cfg.target.secretId || !cfg.target.secretKey) {
      throw new Error(`${purpose}需要腾讯云 AK/SK（TENCENTCLOUD_SECRET_ID / TENCENTCLOUD_SECRET_KEY）`);
    }
    return new CloudApi({
      envId: cfg.target.envId,
      region: cfg.target.region,
      secretId: cfg.target.secretId,
      secretKey: cfg.target.secretKey,
    });
  }

  call<T = any>(service: string, version: string, action: string, payload: Record<string, unknown>): Promise<T> {
    return callTencentApi<T>({
      secretId: this.secretId,
      secretKey: this.secretKey,
      region: this.region,
      service,
      version,
      action,
      payload,
    });
  }

  /** tcb 2018-06-08，自动带上 EnvId */
  tcb<T = any>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
    return this.call<T>('tcb', TCB_VERSION, action, { ...payload, EnvId: this.envId });
  }

  /** 环境详情（DescribeEnvInfo 的 EnvInfo.EnvBaseInfo） */
  async envInfo(): Promise<Record<string, any> | undefined> {
    const res = await this.tcb<{ EnvInfo?: { EnvBaseInfo?: Record<string, any> } }>('DescribeEnvInfo');
    return res.EnvInfo?.EnvBaseInfo;
  }
}
