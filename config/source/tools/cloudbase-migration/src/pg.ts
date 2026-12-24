import pg from 'pg';

export type PgClient = pg.Client;

function sslOption(url: string): pg.ClientConfig['ssl'] {
  // 是否启用 SSL 以连接串中的 sslmode 或环境变量 PGSSLMODE 为准，不按主机名猜测
  try {
    const parsed = new URL(url);
    const sslmode = parsed.searchParams.get('sslmode') ?? process.env.PGSSLMODE;
    if (!sslmode || sslmode === 'disable') return false;
    if (sslmode === 'require' || sslmode === 'prefer' || sslmode === 'verify-ca' || sslmode === 'verify-full') {
      return { rejectUnauthorized: false };
    }
  } catch {
    // 非标准连接串交给 pg 自己解析
  }
  return false;
}

export async function connectPg(url: string): Promise<PgClient> {
  const client = new pg.Client({ connectionString: url, ssl: sslOption(url) });
  await client.connect();
  return client;
}

/** 源端只读连接：会话级只读，写语句由服务端拒绝（源端一律只读，见 references/_shared/channels.md） */
export async function connectSourcePg(url: string): Promise<PgClient> {
  const client = await connectPg(url);
  await client.query('SET default_transaction_read_only = on');
  return client;
}

export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function qualified(schema: string, name: string): string {
  return `${quoteIdent(schema)}.${quoteIdent(name)}`;
}
