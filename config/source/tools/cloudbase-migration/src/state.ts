import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ObjectResult } from './types.ts';

export class StateStore {
  private db: DatabaseSync;
  readonly unitId: string;

  constructor(path: string, unitId: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.unitId = unitId;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS objects (
        unit_id TEXT NOT NULL,
        object_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        schema_name TEXT NOT NULL,
        name TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (unit_id, object_key)
      );
      CREATE TABLE IF NOT EXISTS chunks (
        unit_id TEXT NOT NULL,
        object_key TEXT NOT NULL,
        chunk_key TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (unit_id, object_key, chunk_key)
      );
      CREATE TABLE IF NOT EXISTS meta (
        unit_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT,
        PRIMARY KEY (unit_id, key)
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  private now(): string {
    return new Date().toISOString();
  }

  getObjectStatus(objectKey: string): { status: string; attempts: number } | undefined {
    const row = this.db
      .prepare('SELECT status, attempts FROM objects WHERE unit_id = ? AND object_key = ?')
      .get(this.unitId, objectKey) as { status: string; attempts: number } | undefined;
    return row;
  }

  isDone(objectKey: string): boolean {
    return this.getObjectStatus(objectKey)?.status === 'done';
  }

  beginObject(objectKey: string, kind: string, schema: string, name: string): void {
    this.db
      .prepare(
        `INSERT INTO objects (unit_id, object_key, kind, schema_name, name, status, attempts, updated_at)
         VALUES (?, ?, ?, ?, ?, 'running', 1, ?)
         ON CONFLICT(unit_id, object_key) DO UPDATE SET
           status = 'running', attempts = objects.attempts + 1, updated_at = excluded.updated_at`,
      )
      .run(this.unitId, objectKey, kind, schema, name, this.now());
  }

  markObject(objectKey: string, kind: string, schema: string, name: string, status: 'done' | 'failed' | 'skipped', error?: string): void {
    this.db
      .prepare(
        `INSERT INTO objects (unit_id, object_key, kind, schema_name, name, status, attempts, last_error, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(unit_id, object_key) DO UPDATE SET
           status = excluded.status, last_error = excluded.last_error,
           updated_at = excluded.updated_at`,
      )
      .run(this.unitId, objectKey, kind, schema, name, status, error ?? null, this.now());
  }

  listObjects(filter?: { status?: string }): ObjectResult[] {
    const rows = filter?.status
      ? this.db
          .prepare('SELECT object_key, kind, schema_name, name, status, attempts, last_error FROM objects WHERE unit_id = ? AND status = ? ORDER BY object_key')
          .all(this.unitId, filter.status)
      : this.db
          .prepare('SELECT object_key, kind, schema_name, name, status, attempts, last_error FROM objects WHERE unit_id = ? ORDER BY object_key')
          .all(this.unitId);
    return (rows as any[]).map((r) => ({
      key: r.object_key,
      kind: r.kind,
      schema: r.schema_name,
      name: r.name,
      status: r.status,
      attempts: r.attempts,
      error: r.last_error ?? undefined,
    }));
  }

  isChunkDone(objectKey: string, chunkKey: string): boolean {
    const row = this.db
      .prepare("SELECT status FROM chunks WHERE unit_id = ? AND object_key = ? AND chunk_key = ? AND status = 'done'")
      .get(this.unitId, objectKey, chunkKey);
    return Boolean(row);
  }

  markChunk(objectKey: string, chunkKey: string, status: 'done' | 'failed', error?: string): void {
    this.db
      .prepare(
        `INSERT INTO chunks (unit_id, object_key, chunk_key, status, attempts, last_error, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(unit_id, object_key, chunk_key) DO UPDATE SET
           status = excluded.status, last_error = excluded.last_error,
           attempts = chunks.attempts + 1, updated_at = excluded.updated_at`,
      )
      .run(this.unitId, objectKey, chunkKey, status, error ?? null, this.now());
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO meta (unit_id, key, value) VALUES (?, ?, ?)
         ON CONFLICT(unit_id, key) DO UPDATE SET value = excluded.value`,
      )
      .run(this.unitId, key, value);
  }

  getMeta(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM meta WHERE unit_id = ? AND key = ?').get(this.unitId, key) as
      | { value: string }
      | undefined;
    return row?.value;
  }

  deleteMeta(key: string): void {
    this.db.prepare('DELETE FROM meta WHERE unit_id = ? AND key = ?').run(this.unitId, key);
  }

  /** Check whether any storage objects in this bucket are currently marked done. */
  hasDoneStorageObjects(bucketId: string): boolean {
    const objectPrefix = `storage:object:${bucketId}/`;
    const row = this.db
      .prepare(
        `SELECT 1 AS found FROM objects
         WHERE unit_id = ? AND status = 'done'
           AND ((kind = 'storage-object' AND schema_name = ?) OR substr(object_key, 1, ?) = ?)
         LIMIT 1`,
      )
      .get(this.unitId, bucketId, objectPrefix.length, objectPrefix);
    return Boolean(row);
  }

  /** Clear cached object and TUS checkpoints for a bucket after it is newly created on target. */
  clearStorageBucketState(bucketId: string): void {
    const objectPrefix = `storage:object:${bucketId}/`;
    const tusPrefix = `storage:tus:${bucketId}/`;
    this.db
      .prepare('DELETE FROM objects WHERE unit_id = ? AND kind = ? AND schema_name = ?')
      .run(this.unitId, 'storage-object', bucketId);
    this.db
      .prepare('DELETE FROM objects WHERE unit_id = ? AND substr(object_key, 1, ?) = ?')
      .run(this.unitId, objectPrefix.length, objectPrefix);
    this.db
      .prepare('DELETE FROM meta WHERE unit_id = ? AND substr(key, 1, ?) = ?')
      .run(this.unitId, tusPrefix.length, tusPrefix);
  }
}
