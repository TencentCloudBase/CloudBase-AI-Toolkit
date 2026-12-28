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

export function authCopyWhereClause(
  table: AuthTableName,
  cfg: ResolvedConfig,
  hasAnonymousColumn: boolean,
): string {
  if (shouldIncludeAnonymous(cfg)) return '';
  const predicate =
    table === 'users' ? anonymousUsersPredicate(hasAnonymousColumn) : identitiesAnonymousPredicate(hasAnonymousColumn);
  return predicate ? ` WHERE ${predicate}` : '';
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

export function authAudMismatchSql(envId: string): string {
  return `SELECT count(*)::text AS n FROM ${quoteIdent('auth')}.${quoteIdent('users')} WHERE ${quoteIdent('aud')} IS DISTINCT FROM ${quoteLiteral(envId)} AND (${quoteIdent('email')} IS NULL OR ${quoteIdent('email')} NOT LIKE ${quoteLiteral(BUILTIN_ADMIN_EMAIL_PATTERN)})`;
}

export function rewriteAudSelectExpr(cfg: ResolvedConfig, column: string, forSqlApi: boolean): string | undefined {
  if (column !== 'aud' || !shouldRewriteAud(cfg)) return undefined;
  if (forSqlApi) {
    return `quote_nullable(${quoteLiteral(cfg.target.envId)}) AS ${quoteIdent(column)}`;
  }
  return `${quoteLiteral(cfg.target.envId)}::text AS ${quoteIdent(column)}`;
}
