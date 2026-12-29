import type { ResolvedConfig } from '../types.ts';
import { CloudApi } from './cloudApi.ts';

function validateSqlApiColumns(columns: unknown): string[] | null {
  if (columns == null) return null;
  if (!Array.isArray(columns)) {
    throw new Error('ExecutePGSql 返回了非数组 Columns，无法确认查询结果');
  }
  const seen = new Set<string>();
  const names: string[] = [];
  for (const column of columns) {
    if (typeof column !== 'string' || column.trim().length === 0) {
      throw new Error('ExecutePGSql 返回了非字符串或空的 Columns 项，无法确认查询结果');
    }
    if (seen.has(column)) {
      throw new Error(`ExecutePGSql 返回了重复的 Columns 名 ${column}，无法确认查询结果`);
    }
    seen.add(column);
    names.push(column);
  }
  return names;
}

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
    if (!Array.isArray(res.Rows)) {
      throw new Error('ExecutePGSql 返回缺少 Rows 数组，无法确认查询结果');
    }
    const rows = res.Rows as string[];
    const columns = validateSqlApiColumns(res.Columns);
    return rows.map((raw) => {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        if (!columns || columns.length < parsed.length) {
          throw new Error('ExecutePGSql 返回位置数组行但缺少足够的 Columns，无法确认查询结果');
        }
        if (columns.length !== parsed.length) {
          throw new Error('ExecutePGSql 返回的 Columns 数量与位置数组行不一致，无法确认查询结果');
        }
        const obj: Record<string, unknown> = {};
        columns.forEach((column, i) => {
          obj[column] = parsed[i];
        });
        return obj as Row;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('ExecutePGSql 返回了非对象行，无法确认查询结果');
      }
      if (columns) {
        const keys = Object.keys(parsed as Record<string, unknown>);
        if (keys.length !== columns.length || columns.some((column) => !keys.includes(column))) {
          throw new Error('ExecutePGSql 返回的对象行字段与 Columns 不一致，无法确认查询结果');
        }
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
