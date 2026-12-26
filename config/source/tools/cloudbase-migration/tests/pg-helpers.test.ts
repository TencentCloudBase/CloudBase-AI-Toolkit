import test from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { tryAdmin } from './pg-helpers.ts';

const SECRET_PG_URL =
  'postgres://probe-user:super-secret-password@127.0.0.1:1/postgres?sslpassword=query-secret-token';

test('tryAdmin fails without leaking PG_TEST_URL credentials when REQUIRE_PG_TESTS=1', async () => {
  const previous = process.env.REQUIRE_PG_TESTS;
  process.env.REQUIRE_PG_TESTS = '1';
  try {
    let caught: unknown;
    try {
      await tryAdmin(SECRET_PG_URL);
    } catch (error) {
      caught = error;
    }

    assert.ok(caught instanceof Error, 'expected tryAdmin to reject with an Error');
    assert.match(caught.message, /PG_TEST_URL/);
    assert.ok(caught.cause instanceof Error, 'expected underlying connection error cause to be preserved');

    const rendered = `${caught.message}\n${caught.stack ?? ''}\n${inspect(caught, { depth: 5 })}`;
    assert.doesNotMatch(rendered, /probe-user/);
    assert.doesNotMatch(rendered, /super-secret-password/);
    assert.doesNotMatch(rendered, /query-secret-token/);
    assert.doesNotMatch(rendered, /sslpassword=/);
  } finally {
    if (previous === undefined) delete process.env.REQUIRE_PG_TESTS;
    else process.env.REQUIRE_PG_TESTS = previous;
  }
});

test('tryAdmin returns null when PostgreSQL is unreachable and REQUIRE_PG_TESTS is unset', async () => {
  const previous = process.env.REQUIRE_PG_TESTS;
  delete process.env.REQUIRE_PG_TESTS;
  try {
    const client = await tryAdmin(SECRET_PG_URL);
    assert.equal(client, null);
  } finally {
    if (previous === undefined) delete process.env.REQUIRE_PG_TESTS;
    else process.env.REQUIRE_PG_TESTS = previous;
  }
});
