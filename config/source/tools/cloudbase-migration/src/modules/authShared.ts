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

const AUTH_SECRET_PATTERNS: RegExp[] = [
  /\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}/g,
  /encrypted_password[^,\s)]*/gi,
  /INSERT INTO[\s\S]{0,4000}/gi,
  /COPY\s+[\s\S]{0,4000}/gi,
];

/** Strip password hashes and raw auth-row SQL from diagnostics persisted to reports and state. */
export function sanitizeAuthDiagnostic(message: string): string {
  let out = message;
  for (const pattern of AUTH_SECRET_PATTERNS) {
    out = out.replace(pattern, '[redacted-auth-detail]');
  }
  return out.slice(0, 500);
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
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    throw new Error(`${label} 返回了缺少 n 的行`);
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`${label} 返回了无法解析的计数`);
  }
  return n;
}

export function rewriteAudSelectExpr(cfg: ResolvedConfig, column: string, forSqlApi: boolean): string | undefined {
  if (column !== 'aud' || !shouldRewriteAud(cfg)) return undefined;
  if (forSqlApi) {
    return `quote_nullable(${quoteLiteral(cfg.target.envId)}) AS ${quoteIdent(column)}`;
  }
  return `${quoteLiteral(cfg.target.envId)}::text AS ${quoteIdent(column)}`;
}
