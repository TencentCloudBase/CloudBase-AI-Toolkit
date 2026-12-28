import { quoteIdent, quoteLiteral } from '../pg.ts';
import type { ResolvedConfig } from '../types.ts';

export const AUTH_TABLES = ['users', 'identities'] as const;
export type AuthTableName = (typeof AUTH_TABLES)[number];

export const BUILTIN_ADMIN_EMAIL_PATTERN = '%@%.supabase.internal';

export function shouldRewriteAud(cfg: ResolvedConfig): boolean {
  return cfg.modules.auth.rewriteAud !== false;
}

export function shouldIncludeAnonymous(cfg: ResolvedConfig): boolean {
  return cfg.modules.auth.includeAnonymous !== false;
}

export function anonymousUsersPredicate(hasAnonymousColumn: boolean): string | undefined {
  if (!hasAnonymousColumn) return undefined;
  return `COALESCE(${quoteIdent('is_anonymous')}, false) = false`;
}

export function identitiesAnonymousPredicate(hasAnonymousColumn: boolean): string | undefined {
  if (!hasAnonymousColumn) return undefined;
  return `${quoteIdent('user_id')} IN (SELECT ${quoteIdent('id')} FROM ${quoteIdent('auth')}.${quoteIdent('users')} WHERE COALESCE(${quoteIdent('is_anonymous')}, false) = false)`;
}

export function builtinAdminUsersPredicate(): string {
  return `(${quoteIdent('email')} IS NULL OR ${quoteIdent('email')} NOT LIKE ${quoteLiteral(BUILTIN_ADMIN_EMAIL_PATTERN)})`;
}

export function builtinAdminIdentitiesPredicate(): string {
  return `NOT EXISTS (SELECT 1 FROM ${quoteIdent('auth')}.${quoteIdent('users')} u WHERE u.id = ${quoteIdent('user_id')} AND u.email LIKE ${quoteLiteral(BUILTIN_ADMIN_EMAIL_PATTERN)})`;
}

export function authCopyWhereClause(
  table: AuthTableName,
  cfg: ResolvedConfig,
  hasAnonymousColumn: boolean,
): string {
  const clauses: string[] = [
    table === 'users' ? builtinAdminUsersPredicate() : builtinAdminIdentitiesPredicate(),
  ];
  if (!shouldIncludeAnonymous(cfg)) {
    const predicate =
      table === 'users' ? anonymousUsersPredicate(hasAnonymousColumn) : identitiesAnonymousPredicate(hasAnonymousColumn);
    if (predicate) clauses.push(predicate);
  }
  return ` WHERE ${clauses.join(' AND ')}`;
}

export function authObjectKey(table: AuthTableName): string {
  return `auth:auth.${table}`;
}

const SAFE_AUTH_MESSAGES: RegExp[] = [
  /^目标库缺少 auth\.(users|identities)(，无法迁移)?$/,
  /^auth\.(users|identities) 与目标表没有公共列$/,
  /^auth\.(users|identities) 缺少 id 列，无法幂等写入$/,
  /^目标端没有直连连接$/,
];

/** Persist only allowlisted auth error categories. Never store row text, hashes, or SQL payloads. */
export function sanitizeAuthDiagnostic(message: string): string {
  const trimmed = message.trim();
  if (SAFE_AUTH_MESSAGES.some((pattern) => pattern.test(trimmed))) return trimmed;
  if (/duplicate key|unique constraint/i.test(trimmed)) return 'auth write failed: unique constraint';
  if (/foreign key/i.test(trimmed)) return 'auth write failed: foreign key';
  if (/permission denied/i.test(trimmed)) return 'auth write failed: permission denied';
  if (/does not exist|缺少/i.test(trimmed) && !/\$2[aby]\$|INSERT\s+INTO|COPY\s+|VALUES\s*\(/i.test(trimmed)) {
    return 'auth write failed: missing object';
  }
  return 'auth write failed';
}

export function authUsersCountSql(options: {
  excludeBuiltinAdmin: boolean;
  excludeAnonymous: boolean;
  hasAnonymousColumn: boolean;
}): string {
  const clauses: string[] = [];
  if (options.excludeBuiltinAdmin) {
    clauses.push(`(${quoteIdent('email')} IS NULL OR ${quoteIdent('email')} NOT LIKE ${quoteLiteral(BUILTIN_ADMIN_EMAIL_PATTERN)})`);
  }
  if (options.excludeAnonymous && options.hasAnonymousColumn) {
    clauses.push(`COALESCE(${quoteIdent('is_anonymous')}, false) = false`);
  }
  const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
  return `SELECT count(*)::text AS n FROM ${quoteIdent('auth')}.${quoteIdent('users')}${where}`;
}

export function authIdentitiesCountSql(options: {
  excludeBuiltinAdmin: boolean;
  excludeAnonymous: boolean;
  hasAnonymousColumn: boolean;
}): string {
  const clauses: string[] = [];
  if (options.excludeBuiltinAdmin) {
    clauses.push(
      `NOT EXISTS (SELECT 1 FROM ${quoteIdent('auth')}.${quoteIdent('users')} u WHERE u.id = i.user_id AND u.email LIKE ${quoteLiteral(BUILTIN_ADMIN_EMAIL_PATTERN)})`,
    );
  }
  if (options.excludeAnonymous && options.hasAnonymousColumn) {
    clauses.push(
      `EXISTS (SELECT 1 FROM ${quoteIdent('auth')}.${quoteIdent('users')} u WHERE u.id = i.user_id AND COALESCE(u.is_anonymous, false) = false)`,
    );
  }
  const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
  return `SELECT count(*)::text AS n FROM ${quoteIdent('auth')}.${quoteIdent('identities')} i${where}`;
}

export function authAudMismatchSql(
  envId: string,
  options: { excludeAnonymous?: boolean; hasAnonymousColumn?: boolean } = {},
): string {
  const clauses = [
    `${quoteIdent('aud')} IS DISTINCT FROM ${quoteLiteral(envId)}`,
    builtinAdminUsersPredicate(),
  ];
  if (options.excludeAnonymous && options.hasAnonymousColumn) {
    clauses.push(`COALESCE(${quoteIdent('is_anonymous')}, false) = false`);
  }
  return `SELECT count(*)::text AS n FROM ${quoteIdent('auth')}.${quoteIdent('users')} WHERE ${clauses.join(' AND ')}`;
}

export function parseExactCount(rows: Array<{ n?: unknown } | undefined>, label: string): number {
  if (rows.length !== 1) {
    throw new Error(`${label} 必须恰好返回一行计数，实际 ${rows.length} 行`);
  }
  const raw = rows[0]?.n;
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 0) {
      throw new Error(`${label} 返回了无法解析的计数`);
    }
    return raw;
  }
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
    throw new Error(`${label} 返回了缺少或无法解析的计数`);
  }
  return Number(raw.trim());
}

export function rewriteAudSelectExpr(cfg: ResolvedConfig, column: string, forSqlApi: boolean): string | undefined {
  if (column !== 'aud' || !shouldRewriteAud(cfg)) return undefined;
  if (forSqlApi) {
    return `quote_nullable(${quoteLiteral(cfg.target.envId)}) AS ${quoteIdent(column)}`;
  }
  return `${quoteLiteral(cfg.target.envId)}::text AS ${quoteIdent(column)}`;
}
