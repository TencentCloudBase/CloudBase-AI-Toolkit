import test from 'node:test';
import assert from 'node:assert/strict';
import { appendPreloadLibs, parsePreloadList } from '../src/modules/cron.ts';

test('parsePreloadList 解析 shared_preload_libraries 列表', () => {
  assert.deepEqual(parsePreloadList('pg_stat_statements, pg_cron,,auto_explain'), [
    'pg_stat_statements',
    'pg_cron',
    'auto_explain',
  ]);
  assert.deepEqual(parsePreloadList(''), []);
  assert.deepEqual(parsePreloadList(undefined), []);
});

test('appendPreloadLibs 追加 pg_cron 并去重保序', () => {
  assert.equal(
    appendPreloadLibs('pg_stat_statements,pg_trgm', ['pg_cron']),
    'pg_stat_statements,pg_trgm,pg_cron',
  );
  assert.equal(
    appendPreloadLibs('pg_stat_statements,pg_cron', ['pg_cron']),
    'pg_stat_statements,pg_cron',
  );
  assert.equal(appendPreloadLibs('', ['pg_cron']), 'pg_cron');
});
