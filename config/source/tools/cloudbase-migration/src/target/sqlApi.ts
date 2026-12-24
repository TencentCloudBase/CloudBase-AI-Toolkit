import type { ResolvedConfig } from '../types.ts';
import { CloudApi } from './cloudApi.ts';

export class SqlApiClient {
  private api: CloudApi;

  constructor(cfg: ResolvedConfig) {
    this.api = CloudApi.fromConfig(cfg, 'ExecutePGSql 通道');
  }

  async exec(sql: string): Promise<void> {
    await this.api.tcb('ExecutePGSql', { Sql: sql });
  }

  async query<Row = Record<string, unknown>>(sql: string): Promise<Row[]> {
    const res = await this.api.tcb('ExecutePGSql', { Sql: sql });
    const rows = (res.Rows ?? []) as string[];
    const columns = (res.Columns ?? []) as string[];
    return rows.map((raw) => {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const obj: Record<string, unknown> = {};
        columns.forEach((c, i) => {
          obj[c] = parsed[i];
        });
        return obj as Row;
      }
      return parsed as Row;
    });
  }

  /** 简单值查询，取第一行第一列 */
  async scalar(sql: string): Promise<unknown> {
    const rows = await this.query<Record<string, unknown>>(sql);
    if (rows.length === 0) return undefined;
    return Object.values(rows[0])[0];
  }
}
