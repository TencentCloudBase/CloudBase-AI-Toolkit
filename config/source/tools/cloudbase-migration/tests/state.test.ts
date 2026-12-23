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
