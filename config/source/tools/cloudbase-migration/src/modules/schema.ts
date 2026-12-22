import type { MigrationObject, ObjectKind } from '../types.ts';
import type { StateStore } from '../state.ts';
import type { Target } from '../target/target.ts';
import { isTransientError, withRetry } from '../retry.ts';

export interface SchemaRunOptions {
  phase?: 'pre' | 'post' | 'both';
  failFast?: boolean;
  force?: boolean;
}

export interface SchemaRunResult {
  status: 'success' | 'failed';
  results: Array<{ key: string; kind: ObjectKind; schema: string; name: string; status: 'done' | 'failed' | 'skipped'; error?: string }>;
  gaps?: Array<{ category: string; name: string; reason: string; detail?: string }>;
}

export async function runSchemaModule(
  objects: MigrationObject[],
  state: StateStore,
  target: Target,
  options: SchemaRunOptions = {},
): Promise<SchemaRunResult> {
  const phase = options.phase ?? 'both';
  const selected = objects.filter((o) => phase === 'both' || o.phase === phase);
  const results: SchemaRunResult['results'] = [];
  let failed = false;

  for (const obj of selected) {
    if (!options.force && state.isDone(obj.key)) {
      results.push({
        key: obj.key,
        kind: obj.kind,
        schema: obj.schema,
        name: obj.name,
        status: 'skipped',
      });
      continue;
    }
    state.beginObject(obj.key, obj.kind, obj.schema, obj.name);
    try {
      await withRetry(() => target.exec(obj.sql), {
        retries: 2,
        onRetry: (err) => {
          if (!isTransientError(err)) throw err;
        },
      });
      state.markObject(obj.key, obj.kind, obj.schema, obj.name, 'done');
      results.push({ key: obj.key, kind: obj.kind, schema: obj.schema, name: obj.name, status: 'done' });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      state.markObject(obj.key, obj.kind, obj.schema, obj.name, 'failed', message);
      results.push({
        key: obj.key,
        kind: obj.kind,
        schema: obj.schema,
        name: obj.name,
        status: 'failed',
        error: message,
      });
      failed = true;
      if (options.failFast) break;
    }
  }
  return { status: failed ? 'failed' : 'success', results };
}
