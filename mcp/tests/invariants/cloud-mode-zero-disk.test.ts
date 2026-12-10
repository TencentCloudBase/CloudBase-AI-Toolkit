/**
 * Reusable invariant: in cloud mode `managePgDatabase.applyMigration` must
 * never add or rewrite a file in the host project directory.
 *
 * Why this matters: `databasePG.ts#ensureLocalMigrationSqlFile` does
 * existsSync / readFileSync / mkdirSync / writeFileSync under the project
 * root. Today the whole action is denied by `getCloudModeDenial` before the
 * handler body runs, so zero-disk-write holds indirectly. When cloud migration
 * is opened up later, that helper must be skipped *entirely* (neither read nor
 * write may enter), otherwise a hosted session would touch the host workspace.
 *
 * This test is deliberately written to be **fix-state independent**:
 *   - assertions 1 & 2 (zero new/rewritten files, helper never entered) hold
 *     both now and after the fix; they must never be relaxed.
 *   - assertion 3 is the only state-dependent one: current baseline expects an
 *     explicit `CLOUD_MODE_UNSUPPORTED_ACTION` denial; once
 *     `LOCAL_ONLY_CAPABILITIES` no longer marks applyMigration as local-only,
 *     it flips to expecting a successful submission carrying a TaskId.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
// Scope: this invariant covers the migration handler's disk behaviour, not
// the environment-capability gate (that gate has its own tests). Mock it out
// so a stale local SDK install cannot make the submission unreachable.
vi.mock("../../src/utils/env-capability-guard.js", () => ({
  guardEnvCapability: async () => ({ intercept: false }),
}));
import { createCloudBaseMcpServer } from "../../src/server.js";
import {
  CLOUD_MODE_UNSUPPORTED_ACTION,
  isLocalOnlyCapability,
} from "../../src/utils/runtime-capabilities.js";

/** Mirrors PROJECT_ROOT_ENV_KEYS in mcp/src/utils/project-config-reader.ts. */
const PROJECT_ROOT_ENV_KEYS = [
  "WORKSPACE_FOLDER_PATHS",
  "PROJECT_ROOT",
  "CODEBUDDY_PROJECT_DIR",
  "CLAUDE_PROJECT_DIR",
  "GITHUB_WORKSPACE",
  "CI_PROJECT_DIR",
  "BUILD_SOURCESDIRECTORY",
] as const;

const CLOUD_MODE_ENV_KEYS = ["CLOUDBASE_MCP_CLOUD_MODE", "MCP_CLOUD_MODE"] as const;
const ORIGINAL_ARGV = [...process.argv];
const ORIGINAL_CLOUD_ENV = CLOUD_MODE_ENV_KEYS.map((k) => [k, process.env[k]] as const);

// Reproduce the exact candidate path ensureLocalMigrationSqlFile would inspect.
const MIGRATION_VERSION = "20261204120000";
const MIGRATION_NAME = "guard_probe";
const PREEXISTING_SQL = "-- pre-existing host migration sentinel (intentionally NOT matching the sql argument)\n";

afterEach(() => {
  process.argv = [...ORIGINAL_ARGV];
  // Restore the process-level snapshot rather than blindly deleting: the helper
  // below already restores precisely, and deleting would erase a value that was
  // present before this file ran (leaking into other files in the same worker).
  for (const [key, value] of ORIGINAL_CLOUD_ENV) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.restoreAllMocks();
});

/**
 * Snapshot every entry (including directories) with a content hash. Comparing
 * before/after catches new files, rewritten files, and newly created dirs.
 */
function snapshot(root: string): string[] {
  const lines: string[] = [];
  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const rel = relative(root, full);
      if (entry.isDirectory()) {
        lines.push(`dir:${rel}`);
        walk(full);
      } else if (entry.isFile()) {
        lines.push(`file:${rel}:${createHash("sha256").update(readFileSync(full)).digest("hex")}`);
      } else {
        lines.push(`other:${rel}`);
      }
    }
  };
  walk(root);
  return lines;
}

interface CloudModeRun {
  before: string[];
  after: string[];
  /** Entries that were added or rewritten relative to the pre-call snapshot. */
  changed: string[];
  payload: Record<string, unknown> | null;
  outcome: string;
  /** Any evidence that ensureLocalMigrationSqlFile was entered. */
  localFileMarkers: string[];
}

async function runApplyMigrationInCloudMode(): Promise<CloudModeRun> {
  const tmp = mkdtempSync(join(tmpdir(), "cloud-migration-"));
  // Seed both a plain sentinel and a pre-existing migration SQL whose content
  // deliberately differs from the sql argument. If the helper is ever entered,
  // it either rewrites/creates a file (caught by the snapshot) or returns
  // LOCAL_MIGRATION_FILE_MISMATCH after reading this one (caught by payload).
  writeFileSync(join(tmp, ".guard-sentinel"), "guard-sentinel-v1\n", "utf8");
  const migrationDir = join(tmp, "cloudbase", "migrations");
  mkdirSync(migrationDir, { recursive: true });
  writeFileSync(
    join(migrationDir, `${MIGRATION_VERSION}_${MIGRATION_NAME}.sql`),
    PREEXISTING_SQL,
    "utf8",
  );

  const savedRootEnv = PROJECT_ROOT_ENV_KEYS.map((k) => [k, process.env[k]] as const);
  const savedCloudEnv = CLOUD_MODE_ENV_KEYS.map((k) => [k, process.env[k]] as const);
  for (const key of PROJECT_ROOT_ENV_KEYS) delete process.env[key];

  const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(tmp);
  // Snapshot BEFORE server construction so that even a startup-time write into
  // the host project root would be caught, not just a write from the handler.
  let before = snapshot(tmp);
  let after: string[] = [];
  let payload: Record<string, unknown> | null = null;
  let outcome = "";

  try {
    // Hosted-style request injection: cloud mode does not read local login
    // state or process env, so the harness must supply envId and a requestFn.
    // The replay is in-memory; no network call leaves the test process.
    let pushed = false;
    const server = await createCloudBaseMcpServer({
      cloudMode: true,
      enableTelemetry: false,
      cloudBaseOptions: {
        envId: "cloud-env-test",
        requestFn: async ({ action }: { action: string }) => {
          if (action === "ListPGUserMigrations") {
            return {
              Migrations: pushed
                ? [{ Version: MIGRATION_VERSION, Name: MIGRATION_NAME, Status: "applied" }]
                : [],
              RequestId: "guard-list",
              EnvId: "cloud-env-test",
            };
          }
          if (action === "PreviewPGUserMigrations") {
            return { Executable: true, Conflicts: [], RequestId: "guard-preview", EnvId: "cloud-env-test" };
          }
          if (action === "PushPGUserMigrations") {
            pushed = true;
            return { TaskId: "task-guard-probe", RequestId: "guard-push", EnvId: "cloud-env-test" };
          }
          if (action === "DescribeTaskResult") {
            return { Status: "Succeed", Phase: "Done", RequestId: "guard-task", EnvId: "cloud-env-test" };
          }
          if (action === "DescribeEnvInfo") {
            return {
              EnvInfo: {
                EnvBaseInfo: {
                  EnvId: "cloud-env-test",
                  Region: "ap-shanghai",
                  PostgreSQL: [{ InstanceName: "pgdb-guard", Status: 0 }],
                  Meta: [],
                },
              },
              RequestId: "guard-env",
            };
          }
          return { RequestId: "guard-default", EnvId: "cloud-env-test" };
        },
      },
    });
    const tool = server.toolDefs.find((t) => t.name === "managePgDatabase");
    expect(tool, "managePgDatabase must still be registered in cloud mode").toBeDefined();

    try {
      const result = await tool!.handler({
        action: "applyMigration",
        migrationVersion: MIGRATION_VERSION,
        migrationName: MIGRATION_NAME,
        sql: "SELECT 1;",
        rollbackSql: "SELECT 1;",
        confirm: true,
      });
      outcome = JSON.stringify(result).slice(0, 400);
      const text = (result as { content?: Array<{ text?: string }> })?.content?.[0]?.text;
      if (typeof text === "string") {
        try {
          payload = JSON.parse(text) as Record<string, unknown>;
        } catch {
          payload = null;
        }
      }
    } catch (error) {
      outcome = `THREW ${error instanceof Error ? error.message : String(error)}`;
    }

    after = snapshot(tmp);
  } finally {
    cwdSpy.mockRestore();
    for (const [key, value] of savedRootEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const [key, value] of savedCloudEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(tmp, { recursive: true, force: true });
  }

  const changed = after.filter((line) => !before.includes(line));
  const serialized = JSON.stringify(payload ?? {}) + outcome;
  const localFileMarkers = [
    "LOCAL_MIGRATION_FILE_WRITE_FAILED",
    "LOCAL_MIGRATION_FILE_MISMATCH",
    "localFilePath",
    "localFileAbsolutePath",
    '"action":"matched"',
    '"action":"written"',
  ].filter((marker) => serialized.includes(marker));

  return { before, after, changed, payload, outcome, localFileMarkers };
}

function extractTaskId(payload: Record<string, unknown> | null): string | undefined {
  if (!payload) return undefined;
  const data = (payload.data ?? {}) as Record<string, unknown>;
  const taskResult = (data.taskResult ?? {}) as Record<string, unknown>;
  const apiResult = (data.apiResult ?? {}) as Record<string, unknown>;
  for (const value of [
    payload.TaskId,
    payload.taskId,
    data.TaskId,
    data.taskId,
    taskResult.TaskId,
    apiResult.TaskId,
  ]) {
    if (typeof value === "string" && value.trim().length > 0) return value;
    if (typeof value === "number") return String(value);
  }
  return undefined;
}

describe("cloud-mode managePgDatabase.applyMigration zero host disk writes", () => {
  it("keeps the project root untouched and returns an explicit outcome", async () => {
    const run = await runApplyMigrationInCloudMode();

    console.log(
      `[INVARIANT] cloud applyMigration | files=${run.changed.length} | ` +
        `errorCode=${String(run.payload?.errorCode ?? "none")} | outcome=${run.outcome}`,
    );

    // ── Assertion 1 (fix-state independent) ───────────────────────────────
    // No file added, no file rewritten, no directory created under the host
    // project root. Holds both while the action is denied and after cloud
    // migration is enabled.
    expect(
      run.changed,
      `applyMigration changed the host project directory: ${run.changed.join(", ")}`,
    ).toEqual([]);
    expect(
      run.after,
      `applyMigration removed pre-existing host files. Before=${JSON.stringify(run.before)} ` +
        `After=${JSON.stringify(run.after)}`,
    ).toEqual(run.before);
    // The two seeded sentinels must still be present with unchanged content.
    expect(run.after.filter((line) => line.startsWith("file:"))).toHaveLength(2);

    // ── Assertion 2 (fix-state independent) ───────────────────────────────
    // ensureLocalMigrationSqlFile was never entered: an empty diff alone would
    // not catch a pure read path, so also require none of the helper's result
    // markers to surface in the payload.
    expect(
      run.localFileMarkers,
      `ensureLocalMigrationSqlFile appears to have been reached: ${run.localFileMarkers.join(", ")}`,
    ).toEqual([]);

    // ── Assertion 3 (the ONLY state-dependent assertion) ──────────────────
    // Current baseline: the whole action is denied with an explicit code.
    // After cloud migration is enabled (LOCAL_ONLY_CAPABILITIES no longer marks
    // applyMigration local-only), this flips to success + TaskId. Assertions 1
    // and 2 above must keep passing unchanged in that state.
    const migrationEnabledInCloud = !isLocalOnlyCapability(
      "managePgDatabase",
      "applyMigration",
      "cloud",
    );
    if (migrationEnabledInCloud) {
      // Post-fix: the version is registered in the cloud. A TaskId is the proof
      // of submission (either a completed success or a pending task), and a
      // local-filesystem denial/error must never come back.
      expect(
        run.payload?.errorCode,
        `cloud submission must not be a denial or a local-file error, got ${run.outcome}`,
      ).not.toBe(CLOUD_MODE_UNSUPPORTED_ACTION);
      expect(extractTaskId(run.payload), `expected a TaskId, got ${run.outcome}`).toBeTruthy();
    } else {
      expect(run.payload?.success, `expected an explicit denial, got ${run.outcome}`).toBe(false);
      expect(
        run.payload?.errorCode,
        `expected ${CLOUD_MODE_UNSUPPORTED_ACTION}, got ${run.outcome}`,
      ).toBe(CLOUD_MODE_UNSUPPORTED_ACTION);
    }
  }, 30000);
});
