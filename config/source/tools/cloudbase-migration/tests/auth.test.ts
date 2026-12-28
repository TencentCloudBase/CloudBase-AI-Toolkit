import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAuthCopySelectSql } from '../src/modules/auth.ts';
import {
  authAudMismatchSql,
  authCopyWhereClause,
  authIdentitiesCountSql,
  authUsersCountSql,
  rewriteAudSelectExpr,
} from '../src/modules/authShared.ts';
import type { ResolvedConfig } from '../src/types.ts';

function cfg(overrides: Partial<ResolvedConfig['modules']['auth']> = {}): ResolvedConfig {
  return {
    id: 'auth-unit',
    configPath: '/tmp/unit.yaml',
    source: {
      provider: 'supabase',
      apiUrl: 'http://127.0.0.1:54321',
      serviceRoleKey: 'k',
      databaseUrl: 'postgres://src',
    },
    target: { envId: 'env-test', region: 'ap-shanghai', cliLoggedIn: false },
    preflight: { checkSourceApi: false, requireTargetProbe: true },
    modules: {
      schema: { enabled: true },
      data: { enabled: false, transport: 'copy', concurrency: 1, chunkRows: 100, fastLoad: true, snapshot: true },
      auth: {
        enabled: true,
        passwordHash: 'auto',
        includeAnonymous: true,
        rewriteAud: true,
        ...overrides,
      },
      storage: {
        enabled: false,
        concurrency: 2,
        tusThresholdBytes: 200_000_000,
        tusChunkBytes: 6 * 1024 * 1024,
        upsert: true,
      },
      realtime: { enabled: false },
      cron: { enabled: false },
      functions: {
        enabled: false,
        outDir: '/tmp/out',
        type: 'http',
        entry: 'http-api',
        opa: 'prompt',
        deploy: false,
      },
    },
    statePath: '/tmp/state.sqlite',
    reportPath: '/tmp/report.json',
  };
}

test('direct auth COPY rewrites aud to target envId and skips generated target columns by construction', () => {
  const sql = buildAuthCopySelectSql(cfg(), 'users', ['id', 'aud', 'email', 'encrypted_password'], true);
  assert.match(sql.selectSql, /'env-test'::text AS "aud"/);
  assert.equal(sql.selectSql.includes('"confirmed_at"'), false);
  assert.match(sql.copyToSql, /^COPY \(SELECT /);
  assert.match(sql.copyFromSql, /COPY "auth"\."users" \("id", "aud", "email", "encrypted_password"\) FROM STDIN/);
});

test('direct auth COPY honors includeAnonymous=false for users and identities', () => {
  const users = buildAuthCopySelectSql(cfg({ includeAnonymous: false }), 'users', ['id', 'aud'], true);
  assert.match(users.selectSql, /COALESCE\("is_anonymous", false\) = false/);
  const identities = buildAuthCopySelectSql(
    cfg({ includeAnonymous: false }),
    'identities',
    ['id', 'user_id'],
    true,
  );
  assert.match(identities.selectSql, /"user_id" IN \(SELECT "id" FROM "auth"\."users"/);
  assert.match(authCopyWhereClause('users', cfg({ includeAnonymous: true }), true), /supabase\.internal/);
});

test('SQL API aud rewrite uses quote_nullable target envId', () => {
  assert.equal(rewriteAudSelectExpr(cfg(), 'aud', true), `quote_nullable('env-test') AS "aud"`);
  assert.equal(rewriteAudSelectExpr(cfg({ rewriteAud: false }), 'aud', true), undefined);
});

test('auth verify SQL excludes built-in supabase.internal admins and optional anonymous users', () => {
  const users = authUsersCountSql({
    excludeBuiltinAdmin: true,
    excludeAnonymous: true,
    hasAnonymousColumn: true,
  });
  assert.match(users, /supabase\.internal/);
  assert.match(users, /is_anonymous/);
  const identities = authIdentitiesCountSql({
    excludeBuiltinAdmin: true,
    excludeAnonymous: false,
    hasAnonymousColumn: true,
  });
  assert.match(identities, /supabase\.internal/);
  assert.equal(identities.includes('is_anonymous'), false);
  assert.match(authAudMismatchSql('env-test'), /aud/);
  assert.match(authAudMismatchSql('env-test'), /env-test/);
});
