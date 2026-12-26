import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_INTROSPECT_PROFILE,
  isTableSelected,
  matchesTablePattern,
  resolveGrantRole,
  resolvePolicyRoles,
  rewriteAuthUidCasts,
  shouldRewriteAuthUid,
  SUPPORTED_EXTENSIONS,
} from '../src/schema/rules.ts';

test('rewriteAuthUidCasts 在策略里把 auth.uid() 统一补上 ::uuid', () => {
  const types = new Map([
    ['owner_id', 'uuid'],
    ['name', 'text'],
  ]);
  const r = rewriteAuthUidCasts('(owner_id = auth.uid()) AND (name = auth.uid())', types);
  assert.equal(r.sql, '(owner_id = auth.uid()::uuid) AND (name = auth.uid()::uuid)');
  assert.equal(r.rewrites.length, 2);
});

test('rewriteAuthUidCasts 支持反向比较和表别名，且不重复加 cast', () => {
  const types = new Map([['owner_id', 'uuid']]);
  const r = rewriteAuthUidCasts('auth.uid() = t.owner_id AND t.owner_id = auth.uid()::uuid', types);
  assert.equal(r.sql, 'auth.uid()::uuid = t.owner_id AND t.owner_id = auth.uid()::uuid');
  assert.equal(r.rewrites.length, 1);
});

test('rewriteAuthUidCasts 在策略和函数体里统一还原 Supabase 的 uuid 语义', () => {
  const r = rewriteAuthUidCasts("INSERT INTO likes (user_id) VALUES (auth.uid())");
  assert.equal(r.sql, "INSERT INTO likes (user_id) VALUES (auth.uid()::uuid)");
  assert.equal(r.rewrites.length, 1);
});

test('table include/exclude 过滤', () => {
  assert.equal(isTableSelected('public', 'todos', undefined, undefined), true);
  assert.equal(isTableSelected('public', 'todos', ['public.todos'], undefined), true);
  assert.equal(isTableSelected('public', 'todos', ['public.*'], undefined), true);
  assert.equal(isTableSelected('public', 'todos', ['public.other'], undefined), false);
  assert.equal(isTableSelected('public', 'todos', undefined, ['todos']), false);
  assert.equal(matchesTablePattern('public', 'todos', ['todos']), true);
});

test('扩展支持清单来自 CloudBase 文档', () => {
  assert.equal(SUPPORTED_EXTENSIONS.has('pgcrypto'), true);
  assert.equal(SUPPORTED_EXTENSIONS.has('vector'), true);
  assert.equal(SUPPORTED_EXTENSIONS.has('pg_graphql'), false);
});

test('quoted mixed-case and whitespace role names stay distinct from canonical standard roles', () => {
  const mixed = resolvePolicyRoles(['Authenticated'], 'PERMISSIVE', DEFAULT_INTROSPECT_PROFILE);
  assert.equal(mixed.ok, false);
  const spaced = resolvePolicyRoles([' public '], 'PERMISSIVE', DEFAULT_INTROSPECT_PROFILE);
  assert.equal(spaced.ok, false);
  const canonical = resolvePolicyRoles(['authenticated'], 'PERMISSIVE', DEFAULT_INTROSPECT_PROFILE);
  assert.equal(canonical.ok, true);
  assert.equal(resolveGrantRole('Authenticated', DEFAULT_INTROSPECT_PROFILE), null);
  assert.equal(
    shouldRewriteAuthUid(DEFAULT_INTROSPECT_PROFILE, {
      status: 'verified',
      targetAuthKind: 'unknown',
    }),
    false,
  );
});
