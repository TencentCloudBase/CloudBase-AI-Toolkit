import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StateStore } from '../src/state.ts';

test('状态库记录对象与分片，支持幂等跳过', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-mig-state-'));
  try {
    const state = new StateStore(join(dir, 'state.sqlite'), 'unit-1');
    assert.equal(state.isDone('table:public.todos'), false);
    state.beginObject('table:public.todos', 'table', 'public', 'todos');
    state.markObject('table:public.todos', 'table', 'public', 'todos', 'done');
    assert.equal(state.isDone('table:public.todos'), true);
    assert.equal(state.getObjectStatus('table:public.todos')?.attempts, 1);

    state.markChunk('table:public.todos', 'chunk-0000', 'done');
    assert.equal(state.isChunkDone('table:public.todos', 'chunk-0000'), true);
    assert.equal(state.isChunkDone('table:public.todos', 'chunk-0001'), false);

    assert.equal(state.listObjects({ status: 'done' }).length, 1);

    state.beginObject('table:public.todos', 'table', 'public', 'todos');
    assert.equal(state.getObjectStatus('table:public.todos')?.attempts, 2);
    assert.equal(state.listObjects({ status: 'done' }).length, 0);

    state.setMeta('lastRun', 'abc');
    assert.equal(state.getMeta('lastRun'), 'abc');
    state.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('StateStore storage bucket range query uses PK index and isolates sibling bucket prefixes', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = mkdtempSync(join(tmpdir(), 'cb-mig-state-pk-'));
  try {
    const dbPath = join(dir, 'state.sqlite');
    const state = new StateStore(dbPath, 'unit-pk');
    state.markObject('storage:object:foo-2/a.txt', 'storage-object', 'foo-2', 'a.txt', 'done');
    state.setMeta('storage:tus:foo-2/a.txt', '{"uploadUrl":"u"}');

    // Sibling bucket "foo-2" must NOT match "foo".
    assert.equal(state.hasDoneStorageObjects('foo'), false);
    assert.equal(state.hasDoneStorageObjects('foo-2'), true);

    state.markObject('storage:object:foo/b.txt', 'storage-object', 'foo', 'b.txt', 'done');
    state.setMeta('storage:tus:foo/b.txt', '{"uploadUrl":"u2"}');
    assert.equal(state.hasDoneStorageObjects('foo'), true);

    // Clearing "foo" must NOT touch "foo-2".
    state.clearStorageBucketState('foo');
    assert.equal(state.hasDoneStorageObjects('foo'), false);
    assert.equal(state.getMeta('storage:tus:foo/b.txt'), undefined);
    assert.equal(state.hasDoneStorageObjects('foo-2'), true);
    assert.equal(state.getMeta('storage:tus:foo-2/a.txt'), '{"uploadUrl":"u"}');
    state.close();

    // Verify SQLite uses PRIMARY KEY index range search (no full table scan).
    const raw = new DatabaseSync(dbPath);
    const plan = raw
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT 1 AS found FROM objects
         WHERE unit_id = ? AND object_key >= ? AND object_key < ? AND status = 'done'
         LIMIT 1`,
      )
      .all('unit-pk', 'storage:object:foo/', 'storage:object:foo0') as Array<{ detail: string }>;
    raw.close();
    assert.ok(
      plan.some((p) =>
        /SEARCH objects USING (?:PRIMARY KEY|INDEX sqlite_autoindex_objects_1) \(unit_id=\? AND object_key>\? AND object_key<\?\)/i.test(
          p.detail,
        ),
      ),
      `expected PK range search, got: ${JSON.stringify(plan)}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
