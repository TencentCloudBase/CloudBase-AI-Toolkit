import { connectPg, type PgClient } from '../pg.ts';
import { callTencentApi } from './tencent.ts';

export interface QueryResult<Row = Record<string, unknown>> {
  rows: Row[];
  rowCount: number | null;
}

export interface Target {
  readonly mode: 'direct' | 'executePgsql';
  exec(sql: string): Promise<void>;
  query<Row = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<Row>>;
  close(): Promise<void>;
}

export class DirectTarget implements Target {
  readonly mode = 'direct' as const;
  private client: PgClient;

  private constructor(client: PgClient) {
    this.client = client;
  }

  static async connect(url: string): Promise<DirectTarget> {
    const client = await connectPg(url);
    // 与 Supabase 对齐：扩展常安装在 extensions schema，DDL 解析操作符类/函数时需要它
    await client.query('SET search_path TO "$user", public, extensions');
    return new DirectTarget(client);
  }

  get raw(): PgClient {
    return this.client;
  }

  async exec(sql: string): Promise<void> {
    await this.client.query(sql);
  }

  async query<Row = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<Row>> {
    const res = await this.client.query(sql, params as any[] | undefined);
    return { rows: res.rows as Row[], rowCount: res.rowCount };
  }

  async close(): Promise<void> {
    await this.client.end();
  }
}

const DDL_KEYWORDS = /^\s*(CREATE|DROP|ALTER|GRANT|REVOKE|TRUNCATE|COMMENT|REINDEX|CLUSTER|VACUUM|ANALYZE|SET|RESET|LOCK)\b/i;

function wrapDdl(sql: string): string {
  return `DO LANGUAGE plpgsql $$ BEGIN EXECUTE '${sql.replace(/'/g, "''")}'; END $$`;
}

export interface ExecutePgsqlTargetOptions {
  envId: string;
  region: string;
  secretId: string;
  secretKey: string;
}

/** 降级通道：通过腾讯云 API ExecutePGSql 逐条执行，单语句限制，DDL 失败自动包装重试。 */
export class ExecutePgsqlTarget implements Target {
  readonly mode = 'executePgsql' as const;
  private options: ExecutePgsqlTargetOptions;

  constructor(options: ExecutePgsqlTargetOptions) {
    this.options = options;
  }

  private async call(sql: string, role?: string): Promise<Record<string, unknown>> {
    const payload: Record<string, unknown> = { EnvId: this.options.envId, Sql: sql };
    if (role) payload.Role = role;
    return callTencentApi({
      secretId: this.options.secretId,
      secretKey: this.options.secretKey,
      region: this.options.region,
      action: 'ExecutePGSql',
      payload,
    });
  }

  async exec(sql: string): Promise<void> {
    try {
      await this.call(sql);
    } catch (err) {
      const e = err as { code?: string; message?: string };
      const retryable = DDL_KEYWORDS.test(sql) && (/InternalError/i.test(e.code ?? '') || /InternalError/i.test(e.message ?? ''));
      if (!retryable) throw err;
      await this.call(wrapDdl(sql.replace(/;\s*$/, '')));
    }
  }

  async query<Row = Record<string, unknown>>(sql: string): Promise<QueryResult<Row>> {
    throw new Error(
      `ExecutePGSql 通道不支持结构化查询校验（SQL: ${sql.slice(0, 80)}）。请为目标环境提供 PG 协议直连地址用于数据与校验。`,
    );
  }

  async close(): Promise<void> {
    // 无长连接
  }
}
