import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ConnectionOptions } from 'node:tls';
import pg from 'pg';

export type PgClient = pg.Client;

const SUPPORTED_SSL_MODES = ['disable', 'prefer', 'require', 'verify-ca', 'verify-full'] as const;

interface ParsedSslParams {
  sslmode?: string;
  sslrootcert?: string;
  parsed: boolean;
}

function parseSslParams(url: string): ParsedSslParams {
  // 1) 标准 URI（postgres:// / postgresql://）
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url.trim())) {
    try {
      const parsed = new URL(url);
      return {
        sslmode: parsed.searchParams.get('sslmode') ?? undefined,
        sslrootcert: parsed.searchParams.get('sslrootcert') ?? undefined,
        parsed: true,
      };
    } catch {
      return { parsed: false };
    }
  }
  // 2) libpq key=value 连接串（如 "host=1.2.3.4 port=5432 sslmode=verify-full sslrootcert=/path/ca.pem"）
  const readKv = (key: string): string | undefined => {
    const match = new RegExp(`(?:^|\\s)${key}\\s*=\\s*(?:'([^']*)'|"([^"]*)"|(\\S+))`, 'i').exec(url);
    return match ? (match[1] ?? match[2] ?? match[3]) : undefined;
  };
  const sslmode = readKv('sslmode');
  const sslrootcert = readKv('sslrootcert');
  if (sslmode !== undefined || sslrootcert !== undefined) {
    return { sslmode, sslrootcert, parsed: true };
  }
  return { parsed: false };
}

function resolveCertPath(rawPath: string): string {
  if (rawPath === '~') return homedir();
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return join(homedir(), rawPath.slice(2));
  }
  return rawPath;
}

function loadCaCertificate(sslrootcert: string): string {
  const resolved = resolveCertPath(sslrootcert);
  let pem: string;
  try {
    pem = readFileSync(resolved, 'utf8');
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `无法读取 sslrootcert 指定的 CA 证书文件 (${resolved})：${reason}。` +
        'verify-ca / verify-full 模式下绝不降级为跳过证书校验，请检查路径或从 DescribeDBInstanceSSLConfig.CAUrl 下载 ca.pem 后重试。',
      { cause: err },
    );
  }
  if (!pem.trim()) {
    throw new Error(
      `sslrootcert 指定的 CA 证书文件为空 (${resolved})。` +
        'verify-ca / verify-full 模式下绝不降级为跳过证书校验，请提供有效的 PEM CA 证书包。',
    );
  }
  return pem;
}

/**
 * 按 libpq 语义解析 PG SSL 选项（连接串参数优先于环境变量 PGSSLMODE / PGSSLROOTCERT）：
 * - 未指定 / disable：不启用 TLS（false）
 * - prefer / require：仅加密传输、不校验证书（{ rejectUnauthorized: false }，libpq 标准语义）
 * - verify-ca：严格校验 CA 证书链，跳过主机名/IP 匹配（checkServerIdentity: () => undefined）
 * - verify-full：严格校验 CA 证书链 + 主机名/IP 匹配（Node 默认 checkServerIdentity）
 * - 其它未知取值：显式抛错，绝不静默降级为明文或跳过校验
 */
export function sslOption(
  url: string,
  env: NodeJS.ProcessEnv = process.env,
): pg.ClientConfig['ssl'] {
  const fromUrl = parseSslParams(url);
  const rawMode = fromUrl.sslmode ?? env.PGSSLMODE;
  const sslmode = rawMode?.trim().toLowerCase();

  if (!sslmode) {
    return fromUrl.parsed ? false : undefined;
  }

  if (sslmode === 'disable') {
    return false;
  }

  if (sslmode === 'prefer' || sslmode === 'require') {
    return { rejectUnauthorized: false };
  }

  if (sslmode === 'verify-ca' || sslmode === 'verify-full') {
    const rawRootCert = (fromUrl.sslrootcert ?? env.PGSSLROOTCERT)?.trim();
    const tlsOptions: ConnectionOptions = { rejectUnauthorized: true };

    if (rawRootCert && rawRootCert.toLowerCase() !== 'system') {
      tlsOptions.ca = loadCaCertificate(rawRootCert);
    }

    if (sslmode === 'verify-ca') {
      // libpq verify-ca：仅校验 CA 签发链，不要求服务端主机名/IP 与证书 CN/SAN 一致
      tlsOptions.checkServerIdentity = () => undefined;
    }

    return tlsOptions;
  }

  throw new Error(
    `不支持的 PostgreSQL sslmode="${rawMode}"。允许值：${SUPPORTED_SSL_MODES.join(', ')}。`,
  );
}

const CA_ISSUER_ERROR_CODES = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
]);

export function formatTlsVerifyError(err: unknown, ssl: pg.ClientConfig['ssl']): Error {
  const base = err instanceof Error ? err : new Error(String(err));
  if (!ssl || typeof ssl !== 'object' || ssl.rejectUnauthorized !== true) {
    return base;
  }
  const code = String((err as { code?: unknown })?.code ?? '');
  const isMissingIssuer =
    CA_ISSUER_ERROR_CODES.has(code) ||
    /unable to get local issuer certificate|unable to verify the first certificate|self[- ]signed certificate/i.test(
      base.message,
    );
  if (!isMissingIssuer || ssl.ca !== undefined) {
    return base;
  }
  return new Error(
    `PostgreSQL TLS 证书链校验失败 (${code || base.message})：当前连接处于 verify-ca / verify-full 严格校验模式且未提供私有 CA 包。` +
      '请在连接串中追加 sslrootcert=<path/to/ca.pem> 或设置环境变量 PGSSLROOTCERT（CloudBase PG 可从 DescribeDBInstanceSSLConfig.CAUrl 下载实例 ca.pem）。',
    { cause: base },
  );
}

export async function connectPg(url: string): Promise<PgClient> {
  const ssl = sslOption(url);
  const client = new pg.Client({ connectionString: url, ssl });
  try {
    await client.connect();
    return client;
  } catch (err) {
    throw formatTlsVerifyError(err, ssl);
  }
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
