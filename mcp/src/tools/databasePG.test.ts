import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { ExtendedMcpServer } from "../server.js";
import { t } from "../i18n/index.js";
import { databasePG as databasePGDict } from "../i18n/locales/modules/databasePG.js";
import { registerPGDatabaseTools } from "./databasePG.js";

const {
  mockGetCloudBaseManager,
  mockCommonServiceCall,
  mockQueryEnvRuntimeBackends,
} = vi.hoisted(() => ({
  mockGetCloudBaseManager: vi.fn(),
  mockCommonServiceCall: vi.fn(),
  mockQueryEnvRuntimeBackends: vi.fn(),
}));

vi.mock("../cloudbase-manager.js", () => ({
  getCloudBaseManager: mockGetCloudBaseManager,
  getEnvId: vi.fn(async () => "env-test"),
}));

vi.mock("./env.js", () => ({
  queryEnvRuntimeBackends: mockQueryEnvRuntimeBackends,
}));

function provisionedSnapshot(envId = "env-test") {
  return {
    envId,
    runtimeMode: "postgresql" as const,
    runtimeBackends: { postgresql: true, nosql: false, mysql: false },
  };
}

function unprovisionedSnapshot(envId = "env-test") {
  return {
    envId,
    runtimeMode: "nosql" as const,
    runtimeBackends: { postgresql: false, nosql: true, mysql: false },
  };
}

function buildToolPayload(result: any) {
  return JSON.parse(result.content[0].text);
}

function createMockServer() {
  const tools: Record<
    string,
    {
      meta: any;
      handler: (args: any) => Promise<any>;
    }
  > = {};

  const server: ExtendedMcpServer = {
    cloudBaseOptions: {
      envId: "env-test",
      region: "ap-guangzhou",
    },
    logger: vi.fn(),
    registerTool: vi.fn(
      (name: string, meta: any, handler: (args: any) => Promise<any>) => {
        tools[name] = { meta, handler };
      },
    ),
  } as unknown as ExtendedMcpServer;

  return { server, tools };
}

function createFakeClient(
  queryImpl: (sql: string, values?: unknown[]) => Promise<any>,
) {
  return {
    connect: vi.fn(async () => undefined),
    query: vi.fn(queryImpl),
    end: vi.fn(async () => undefined),
  };
}

describe("PG database tools", () => {
  beforeEach(() => {
    mockGetCloudBaseManager.mockReset();
    mockCommonServiceCall.mockReset();
    mockQueryEnvRuntimeBackends.mockReset();
    mockQueryEnvRuntimeBackends.mockResolvedValue(provisionedSnapshot());
  });

  it("registers PG tool names", () => {
    const { server, tools } = createMockServer();
    registerPGDatabaseTools(server);

    expect(typeof tools.queryPgDatabase?.handler).toBe("function");
    expect(typeof tools.managePgDatabase?.handler).toBe("function");
    expect(tools.getPgSchema).toBeUndefined();
  });

  it("managePgDatabase(action=init) is no longer supported", async () => {
    const { server, tools } = createMockServer();
    registerPGDatabaseTools(server, {
      createClient: vi.fn(),
    });

    const result = await tools.managePgDatabase.handler({
      action: "init",
    });
    const payload = buildToolPayload(result);

    expect(payload).toMatchObject({
      success: false,
      errorCode: "UNSUPPORTED_ACTION",
    });
  });

  it("queryPgDatabase(context) returns auto-derived context without init", async () => {
    const { server, tools } = createMockServer();
    registerPGDatabaseTools(server, {
      createClient: vi.fn(),
    });

    const result = await tools.queryPgDatabase.handler({
      action: "context",
    });
    const payload = buildToolPayload(result);

    expect(payload).toMatchObject({
      success: true,
      data: {
        context: {
          envId: "env-test",
          instanceId: "cloudbase-pg",
          defaultSchema: "public",
          runtimeMode: "cloudbase-manager",
          bootstrapMode: "cloud",
          role: "cloudbase_postgres",
        },
      },
    });
    expect(mockQueryEnvRuntimeBackends).not.toHaveBeenCalled();
  });

  describe("PG execution failures", () => {
    function connectError(message = "Failed to connect to PostgreSQL instance.") {
      const error = new Error(message) as Error & { code?: string };
      error.code = "FailedOperation.PGConnectError";
      return error;
    }

    it("returns a successful SQL result from one ExecutePGSql and does not check provision", async () => {
      const { server, tools } = createMockServer();
      const query = vi.fn(async () => ({
        rows: [{ "?column?": 1 }],
        rowCount: 1,
      }));
      registerPGDatabaseTools(server, {
        createClient: vi.fn(() => createFakeClient(query)),
      });

      const payload = buildToolPayload(
        await tools.queryPgDatabase.handler({
          action: "sql",
          sql: "SELECT 1",
        }),
      );

      expect(payload.success).toBe(true);
      expect(query).toHaveBeenCalledTimes(1);
      expect(String((query.mock.calls as unknown[][])[0]?.[0])).not.toBe("SELECT 1");
      expect(mockQueryEnvRuntimeBackends).not.toHaveBeenCalled();
    });

    it("returns a statement error as-is and does not check provision", async () => {
      const { server, tools } = createMockServer();
      const query = vi.fn(async () => {
        const error = new Error(
          'ERROR: column "id" does not exist (SQLSTATE 42703)',
        ) as Error & { code?: string };
        error.code = "FailedOperation.PGExecuteSqlError";
        throw error;
      });
      registerPGDatabaseTools(server, {
        createClient: vi.fn(() => createFakeClient(query)),
      });

      const payload = buildToolPayload(
        await tools.queryPgDatabase.handler({
          action: "sql",
          sql: "SELECT id FROM public.users",
        }),
      );

      expect(payload).toMatchObject({
        success: false,
        errorCode: "PG_SQL_EXEC_FAILED",
      });
      expect(query).toHaveBeenCalledTimes(1);
      expect(mockQueryEnvRuntimeBackends).not.toHaveBeenCalled();
    });

    it("returns PG_NOT_PROVISIONED when a connect failure finds no PG backend", async () => {
      const { server, tools } = createMockServer();
      const query = vi.fn(async () => {
        throw connectError();
      });
      mockQueryEnvRuntimeBackends.mockResolvedValue(unprovisionedSnapshot());
      registerPGDatabaseTools(server, {
        createClient: vi.fn(() => createFakeClient(query)),
      });

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "execute",
          sql: "INSERT INTO public.users(id) VALUES (1)",
          confirm: true,
        }),
      );

      expect(payload).toMatchObject({
        success: false,
        errorCode: "PG_NOT_PROVISIONED",
        data: {
          envId: "env-test",
          runtimeMode: "nosql",
          RuntimeBackends: { postgresql: false, nosql: true, mysql: false },
        },
      });
      expect(payload.message).toBe(
        t("databasePG.runtime.notProvisioned", { envId: "env-test" }),
      );
      expect(query).toHaveBeenCalledTimes(1);
      expect(mockQueryEnvRuntimeBackends).toHaveBeenCalledTimes(1);
    });

    it("returns PG_NOT_READY when the backend is provisioned but the instance is not usable", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, {
        createClient: vi.fn(() =>
          createFakeClient(async () => {
            throw connectError("instance still starting");
          }),
        ),
      });

      const payload = buildToolPayload(
        await tools.queryPgDatabase.handler({ action: "objects", limit: 5 }),
      );

      expect(payload).toMatchObject({
        success: false,
        errorCode: "PG_NOT_READY",
      });
      expect(payload.message).toMatch(/初始化|initializing/);
      expect(payload.message).toMatch(/稍后重试|retry later/);
      expect(mockQueryEnvRuntimeBackends).toHaveBeenCalledTimes(1);
    });

    it("does not call an unrecoverable account error an initializing instance", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, {
        createClient: vi.fn(() =>
          createFakeClient(async () => {
            throw connectError("[DescribeEnvInfo] user not exist");
          }),
        ),
      });

      const payload = buildToolPayload(
        await tools.queryPgDatabase.handler({ action: "objects", limit: 5 }),
      );

      expect(payload.errorCode).toBe("PG_CALL_NOT_RETRYABLE");
      expect(payload.message).not.toMatch(/稍后重试|retry later/);
      expect(payload.message).toMatch(/重试当前调用不会成功|retrying the same call/);
      expect(mockQueryEnvRuntimeBackends).not.toHaveBeenCalled();
    });

    it("does not let an env A failure change env B", async () => {
      const serverA = createMockServer().server;
      serverA.cloudBaseOptions = { envId: "env-a", region: "ap-guangzhou" };
      const toolsA: Record<string, { handler: (args: any) => Promise<any> }> = {};
      serverA.registerTool = vi.fn((name: string, _meta: any, handler: any) => {
        toolsA[name] = { handler };
      }) as any;
      mockQueryEnvRuntimeBackends.mockImplementation(async (_options: unknown, envId: string) =>
        envId === "env-a" ? unprovisionedSnapshot("env-a") : provisionedSnapshot(envId),
      );
      registerPGDatabaseTools(serverA, {
        createClient: vi.fn(() =>
          createFakeClient(async () => {
            throw connectError();
          }),
        ),
      });

      const failed = buildToolPayload(
        await toolsA.queryPgDatabase.handler({ action: "sql", sql: "SELECT 1" }),
      );
      expect(failed.errorCode).toBe("PG_NOT_PROVISIONED");

      const serverB = createMockServer().server;
      serverB.cloudBaseOptions = { envId: "env-b", region: "ap-guangzhou" };
      const toolsB: Record<string, { handler: (args: any) => Promise<any> }> = {};
      serverB.registerTool = vi.fn((name: string, _meta: any, handler: any) => {
        toolsB[name] = { handler };
      }) as any;
      const queryB = vi.fn(async () => ({ rows: [{ ok: 1 }], rowCount: 1 }));
      registerPGDatabaseTools(serverB, {
        createClient: vi.fn(() => createFakeClient(queryB)),
      });

      const ok = buildToolPayload(
        await toolsB.queryPgDatabase.handler({ action: "sql", sql: "SELECT 1" }),
      );
      expect(ok.success).toBe(true);
      expect(queryB).toHaveBeenCalledTimes(1);
    });

    it("succeeds on the next call after the environment is provisioned", async () => {
      const { server, tools } = createMockServer();
      let provisioned = false;
      mockQueryEnvRuntimeBackends.mockImplementation(async () =>
        provisioned ? provisionedSnapshot() : unprovisionedSnapshot(),
      );
      const query = vi.fn(async () => {
        if (!provisioned) {
          throw connectError();
        }
        return { rows: [{ ok: 1 }], rowCount: 1 };
      });
      registerPGDatabaseTools(server, {
        createClient: vi.fn(() => createFakeClient(query)),
      });

      const blocked = buildToolPayload(
        await tools.queryPgDatabase.handler({ action: "sql", sql: "SELECT 1" }),
      );
      expect(blocked.errorCode).toBe("PG_NOT_PROVISIONED");

      provisioned = true;
      const ok = buildToolPayload(
        await tools.queryPgDatabase.handler({ action: "sql", sql: "SELECT 1" }),
      );
      expect(ok.success).toBe(true);
      expect(mockQueryEnvRuntimeBackends).toHaveBeenCalledTimes(1);
    });

    it("calls execute once when the statement fails", async () => {
      const { server, tools } = createMockServer();
      const query = vi.fn(async () => {
        throw connectError();
      });
      registerPGDatabaseTools(server, {
        createClient: vi.fn(() => createFakeClient(query)),
      });

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "execute",
          sql: "INSERT INTO public.users(id) VALUES (1)",
          confirm: true,
        }),
      );

      expect(payload.errorCode).toBe("PG_NOT_READY");
      expect(query).toHaveBeenCalledTimes(1);
    });

    it("uses PG_NOT_READY and does not cache an unclassified failure", async () => {
      const { server, tools } = createMockServer();
      mockQueryEnvRuntimeBackends.mockRejectedValue(new Error("DescribeEnvInfo failed"));
      const query = vi.fn(async () => {
        throw new Error("database is not available");
      });
      registerPGDatabaseTools(server, {
        createClient: vi.fn(() => createFakeClient(query)),
      });

      const first = buildToolPayload(
        await tools.queryPgDatabase.handler({ action: "objects", limit: 5 }),
      );
      const second = buildToolPayload(
        await tools.queryPgDatabase.handler({ action: "objects", limit: 5 }),
      );

      expect(first.errorCode).toBe("PG_NOT_READY");
      expect(second.errorCode).toBe("PG_NOT_READY");
      expect(mockQueryEnvRuntimeBackends).toHaveBeenCalledTimes(2);
      expect(query).toHaveBeenCalledTimes(2);
    });

    it("reports an account-level invalid token rejection as a credential scope boundary", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, {
        createClient: vi.fn(() =>
          createFakeClient(async () => {
            throw new Error("[DescribeEnvs] [request id:0]invalid token");
          }),
        ),
      });

      const payload = buildToolPayload(
        await tools.queryPgDatabase.handler({ action: "objects", limit: 5 }),
      );

      expect(payload.errorCode).toBe("CREDENTIAL_SCOPE_LIMITED");
      expect(payload.message).toMatch(/权限边界|permission boundary/);
      expect(payload.message).not.toMatch(/稍后重试|retry later/);
      expect(mockQueryEnvRuntimeBackends).not.toHaveBeenCalled();
    });
  });

  it("queryPgDatabase(sql) rejects mutating SQL without init", async () => {
    const { server, tools } = createMockServer();
    const fakeClient = createFakeClient(async (sql: string) => {
      if (sql === "SELECT 1") {
        return { rows: [{ "?column?": 1 }], rowCount: 1 };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    registerPGDatabaseTools(server, {
      createClient: vi.fn(() => fakeClient),
    });

    const result = await tools.queryPgDatabase.handler({
      action: "sql",
      sql: "DELETE FROM public.users",
    });
    const payload = buildToolPayload(result);

    expect(payload).toMatchObject({
      success: false,
      errorCode: "READ_ONLY_SQL_REQUIRED",
    });
  });

  it("queryPgDatabase(sql) echoes the user's original SQL in sqlPreview when execution fails", async () => {
    const { server, tools } = createMockServer();
    const userSql = "SELECT id FROM public.users WHERE id = 1";
    const executedSql: string[] = [];
    const fakeClient = createFakeClient(async (sql: string) => {
      if (sql === "SELECT 1") {
        return { rows: [{ "?column?": 1 }], rowCount: 1 };
      }
      executedSql.push(sql);
      throw new Error('ERROR: column "id" does not exist (SQLSTATE 42703)');
    });

    registerPGDatabaseTools(server, {
      createClient: vi.fn(() => fakeClient),
    });

    const payload = buildToolPayload(
      await tools.queryPgDatabase.handler({
        action: "sql",
        sql: userSql,
      }),
    );

    expect(payload).toMatchObject({
      success: false,
      errorCode: "PG_SQL_EXEC_FAILED",
    });
    // 服务端执行的确实是带 limit 包装的只读 SQL
    expect(
      executedSql.some((sql) => sql.includes("cloudbase_mcp_readonly_limit")),
    ).toBe(true);
    // 但回显给调用方的必须是用户原始 SQL，而不是内部包装 SQL
    expect(payload.data.sqlPreview).toBe(userSql);
    expect(payload.data.sqlPreview).not.toContain("cloudbase_mcp_readonly_limit");
  });

  it("queryPgDatabase(sql) truncates sqlPreview to 500 chars on failure", async () => {
    const { server, tools } = createMockServer();
    const userSql = `SELECT ${"x".repeat(800)}`;
    const fakeClient = createFakeClient(async (sql: string) => {
      if (sql === "SELECT 1") {
        return { rows: [{ "?column?": 1 }], rowCount: 1 };
      }
      throw new Error("ERROR: unexpected failure (SQLSTATE 42601)");
    });

    registerPGDatabaseTools(server, {
      createClient: vi.fn(() => fakeClient),
    });

    const payload = buildToolPayload(
      await tools.queryPgDatabase.handler({
        action: "sql",
        sql: userSql,
      }),
    );

    expect(payload.errorCode).toBe("PG_SQL_EXEC_FAILED");
    expect(payload.data.sqlPreview).toHaveLength(500);
    expect(userSql.startsWith(payload.data.sqlPreview)).toBe(true);
  });

  it("queryPgDatabase(objects) returns schema-qualified summaries without init", async () => {
    const { server, tools } = createMockServer();
    const fakeClient = createFakeClient(async (sql: string) => {
      if (sql === "SELECT 1") {
        return { rows: [{ "?column?": 1 }], rowCount: 1 };
      }
      if (sql.includes("FROM pg_class c") && sql.includes("LIMIT $2")) {
        return {
          rows: [
            {
              schema: "public",
              name: "users",
              kind: "table",
              estimated_rows: 42,
            },
          ],
          rowCount: 1,
        };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    registerPGDatabaseTools(server, {
      createClient: vi.fn(() => fakeClient),
    });

    const result = await tools.queryPgDatabase.handler({
      action: "objects",
      limit: 10,
    });
    const payload = buildToolPayload(result);

    expect(payload).toMatchObject({
      success: true,
      data: {
        objects: [
          {
            schemaTable: "public.users",
            kind: "table",
          },
        ],
      },
    });
  });

  it("queryPgDatabase(metadata) returns row-count summaries without row samples", async () => {
    const { server, tools } = createMockServer();
    const fakeClient = createFakeClient(async (sql: string) => {
      if (sql === "SELECT 1") {
        return { rows: [{ "?column?": 1 }], rowCount: 1 };
      }
      if (sql.includes("COALESCE(col_counts.column_count")) {
        return {
          rows: [
            {
              schema: "public",
              name: "users",
              kind: "table",
              estimated_rows: 12,
              rls_enabled: true,
              column_count: 4,
            },
          ],
          rowCount: 1,
        };
      }
      if (
        sql.includes(
          'SELECT COUNT(*)::bigint AS row_count FROM "public"."users"',
        )
      ) {
        return {
          rows: [{ row_count: 9 }],
          rowCount: 1,
        };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    registerPGDatabaseTools(server, {
      createClient: vi.fn(() => fakeClient),
    });

    const result = await tools.queryPgDatabase.handler({
      action: "metadata",
      limit: 10,
    });
    const payload = buildToolPayload(result);

    expect(payload).toMatchObject({
      success: true,
      data: {
        tables: [
          {
            schemaTable: "public.users",
            rowCount: 12,
            rowCountSource: "estimated",
            rlsEnabled: true,
          },
        ],
      },
    });
    expect(payload.data.tables[0].rows).toBeUndefined();
  });

  it("queryPgDatabase(schema) rejects non schema-qualified object names", async () => {
    const { server, tools } = createMockServer();
    const fakeClient = createFakeClient(async (sql: string) => {
      if (sql === "SELECT 1") {
        return { rows: [{ "?column?": 1 }], rowCount: 1 };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    registerPGDatabaseTools(server, {
      createClient: vi.fn(() => fakeClient),
    });

    const result = await tools.queryPgDatabase.handler({
      action: "schema",
      objectName: "users",
    });
    const payload = buildToolPayload(result);

    expect(payload).toMatchObject({
      success: false,
      errorCode: "SCHEMA_QUALIFIED_NAME_REQUIRED",
    });
  });

  it("queryPgDatabase(schema) returns columns, keys, indexes, and security summary", async () => {
    const { server, tools } = createMockServer();
    const fakeClient = createFakeClient(async (sql: string) => {
      if (sql === "SELECT 1") {
        return { rows: [{ "?column?": 1 }], rowCount: 1 };
      }
      if (
        sql.includes("FROM pg_class c") &&
        sql.includes("row_security_enabled")
      ) {
        return {
          rows: [
            {
              kind: "table",
              row_security_enabled: true,
              force_row_security: false,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("FROM information_schema.columns")) {
        return {
          rows: [
            {
              column_name: "id",
              data_type: "integer",
              udt_name: "int4",
              is_nullable: "NO",
              column_default: "generated",
              character_maximum_length: null,
              numeric_precision: 32,
              numeric_scale: 0,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("constraint_type = 'PRIMARY KEY'")) {
        return {
          rows: [{ column_name: "id" }],
          rowCount: 1,
        };
      }
      if (sql.includes("constraint_type = 'FOREIGN KEY'")) {
        return {
          rows: [
            {
              constraint_name: "users_org_id_fkey",
              column_name: "org_id",
              foreign_table_schema: "public",
              foreign_table_name: "orgs",
              foreign_column_name: "id",
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("FROM pg_indexes")) {
        return {
          rows: [
            {
              indexname: "users_pkey",
              indexdef:
                "CREATE UNIQUE INDEX users_pkey ON public.users USING btree (id)",
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("FROM pg_policies")) {
        return {
          rows: [
            {
              policyname: "users_select",
              permissive: "PERMISSIVE",
              roles: ["authenticated"],
              cmd: "SELECT",
              qual: "(auth.uid() = id)",
              with_check: null,
            },
          ],
          rowCount: 1,
        };
      }
      if (
        sql.includes(
          'SELECT COUNT(*)::bigint AS row_count FROM "public"."users"',
        )
      ) {
        return {
          rows: [{ row_count: 7 }],
          rowCount: 1,
        };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    registerPGDatabaseTools(server, {
      createClient: vi.fn(() => fakeClient),
    });

    const result = await tools.queryPgDatabase.handler({
      action: "schema",
      objectName: "public.users",
    });
    const payload = buildToolPayload(result);

    expect(payload).toMatchObject({
      success: true,
      data: {
        schemaTable: "public.users",
        primaryKey: ["id"],
        rowCount: 7,
        security: {
          rowLevelSecurityEnabled: true,
          policies: [
            {
              name: "users_select",
            },
          ],
        },
      },
    });
    expect(payload.data.columns[0]).toMatchObject({
      name: "id",
      dataType: "integer",
    });
    expect(payload.data.foreignKeys[0]).toMatchObject({
      references: "public.orgs",
    });
  });

  it("managePgDatabase(execute) soft-blocks schema DDL and guides applyMigration", async () => {
    const { server, tools } = createMockServer();
    registerPGDatabaseTools(server, {
      createClient: vi.fn(),
    });

    const result = await tools.managePgDatabase.handler({
      action: "execute",
      sql: "CREATE TABLE public.users(id int)",
      confirm: true,
    });
    const payload = buildToolPayload(result);

    expect(payload).toMatchObject({
      success: false,
      errorCode: "DDL_USE_APPLY_MIGRATION",
      data: {
        classification: {
          risk: "schema_change",
        },
      },
      nextActions: [
        {
          tool: "managePgDatabase",
          action: "planMigration",
        },
        {
          tool: "managePgDatabase",
          action: "applyMigration",
          suggested_args: {
            action: "applyMigration",
            sql: "CREATE TABLE public.users(id int)",
            confirm: true,
          },
        },
      ],
    });
  });

  it("managePgDatabase(execute) rejects invented postgres_pgdb_* role before API call", async () => {
    const createClient = vi.fn();
    const { server, tools } = createMockServer();
    registerPGDatabaseTools(server, { createClient });

    const result = await tools.managePgDatabase.handler({
      action: "execute",
      sql: "SELECT 1",
      role: "postgres_pgdb_efk2jh5f",
      confirm: true,
    });
    const payload = buildToolPayload(result);

    expect(payload).toMatchObject({
      success: false,
      errorCode: "PG_ROLE_NOT_AVAILABLE",
      data: {
        attemptedRole: "postgres_pgdb_efk2jh5f",
        defaultRole: "cloudbase_postgres",
        listRolesSql: "SELECT rolname FROM pg_roles ORDER BY rolname;",
      },
    });
    expect(payload.message).toContain("cloudbase_postgres");
    expect(payload.message).toContain("SELECT rolname FROM pg_roles");
    expect(createClient).not.toHaveBeenCalled();
  });

  it("managePgDatabase(execute) rejects platform-reserved cloudbase_admin role", async () => {
    const createClient = vi.fn();
    const { server, tools } = createMockServer();
    registerPGDatabaseTools(server, { createClient });

    const payload = buildToolPayload(
      await tools.managePgDatabase.handler({
        action: "execute",
        sql: "SELECT 1",
        role: "cloudbase_admin",
        confirm: true,
      }),
    );

    expect(payload).toMatchObject({
      success: false,
      errorCode: "PG_ROLE_NOT_AVAILABLE",
      data: {
        attemptedRole: "cloudbase_admin",
        defaultRole: "cloudbase_postgres",
      },
    });
    expect(payload.message).toContain("平台保留角色");
    expect(createClient).not.toHaveBeenCalled();
  });

  it("managePgDatabase(execute) rejects role=postgres before API call", async () => {
    const createClient = vi.fn();
    const { server, tools } = createMockServer();
    registerPGDatabaseTools(server, { createClient });

    const payload = buildToolPayload(
      await tools.managePgDatabase.handler({
        action: "execute",
        sql: "SELECT 1",
        role: "postgres",
        confirm: true,
      }),
    );

    expect(payload).toMatchObject({
      success: false,
      errorCode: "PG_ROLE_NOT_AVAILABLE",
      data: { attemptedRole: "postgres" },
    });
    expect(createClient).not.toHaveBeenCalled();
  });

  it("managePgDatabase(execute) maps set-role-does-not-exist API errors to guidance", async () => {
    const { server, tools } = createMockServer();
    const fakeClient = createFakeClient(async (sql: string) => {
      if (sql === "SELECT 1") {
        return { rows: [{ "?column?": 1 }], rowCount: 1 };
      }
      throw new Error(
        '[ExecutePGSql] set role custom_missing_role: ERROR: role "custom_missing_role" does not exist (SQLSTATE 22023)',
      );
    });

    registerPGDatabaseTools(server, {
      createClient: vi.fn(() => fakeClient),
    });

    const payload = buildToolPayload(
      await tools.managePgDatabase.handler({
        action: "execute",
        sql: "INSERT INTO public.t(id) VALUES (1)",
        role: "custom_missing_role",
        confirm: true,
      }),
    );

    expect(payload).toMatchObject({
      success: false,
      errorCode: "PG_ROLE_NOT_AVAILABLE",
      data: {
        attemptedRole: "custom_missing_role",
        defaultRole: "cloudbase_postgres",
      },
    });
    expect(payload.message).toContain("SELECT rolname FROM pg_roles");
    expect(payload.nextActions?.[0]).toMatchObject({
      tool: "managePgDatabase",
      action: "execute",
      suggested_args: {
        role: "cloudbase_postgres",
      },
    });
  });

  it("exposes schema descriptions as databasePG message keys in both languages", () => {
    const { server, tools } = createMockServer();
    registerPGDatabaseTools(server, { createClient: vi.fn() });

    const zhDict = databasePGDict.zh as Record<string, string>;
    const enDict = databasePGDict.en as Record<string, string>;

    for (const toolName of ["queryPgDatabase", "managePgDatabase"]) {
      const shape = tools[toolName].meta.inputSchema as Record<string, any>;
      for (const [field, schema] of Object.entries(shape)) {
        const description = String(schema.description);
        expect(
          description,
          `${toolName}.${field} must carry a message key`,
        ).toMatch(/^databasePG\.schema\./);
        const key = description.slice("databasePG.".length);
        expect(typeof zhDict[key]).toBe("string");
        expect(typeof enDict[key]).toBe("string");
      }
    }
  });

  it("managePgDatabase role schema description does not recommend postgres", () => {
    const { server, tools } = createMockServer();
    registerPGDatabaseTools(server, { createClient: vi.fn() });

    const roleSchema = tools.managePgDatabase.meta.inputSchema.role;
    // Schema descriptions carry message keys; the server localizes them on register.
    expect(roleSchema?.description).toBe("databasePG.schema.manageRole");

    const description = databasePGDict.zh["schema.manageRole"];

    expect(description).toContain("cloudbase_postgres");
    expect(description).toContain("平台保留角色（平台管理账号，不对用户开放）");
    expect(description).toContain("postgres_pgdb_*");
    expect(description).not.toMatch(/可传 postgres[^_]/);
    expect(databasePGDict.en["schema.manageRole"]).toContain(
      "cloudbase_postgres",
    );
  });

  it("managePgDatabase(execute) allows schema DDL only with allowDdlViaExecute=true", async () => {
    const { server, tools } = createMockServer();
    const fakeClient = createFakeClient(async (sql: string) => {
      if (sql === "SELECT 1") {
        return { rows: [{ "?column?": 1 }], rowCount: 1 };
      }
      if (sql === "CREATE TABLE public.users(id int)") {
        return {
          rows: [],
          rowCount: null,
          command: "CREATE",
        };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    registerPGDatabaseTools(server, {
      createClient: vi.fn(() => fakeClient),
    });

    const unconfirmed = buildToolPayload(
      await tools.managePgDatabase.handler({
        action: "execute",
        sql: "CREATE TABLE public.users(id int)",
        allowDdlViaExecute: true,
      }),
    );
    expect(unconfirmed).toMatchObject({
      success: false,
      errorCode: "CONFIRM_REQUIRED",
    });

    const confirmedResult = await tools.managePgDatabase.handler({
      action: "execute",
      sql: "CREATE TABLE public.users(id int)",
      confirm: true,
      allowDdlViaExecute: true,
    });
    const confirmedPayload = buildToolPayload(confirmedResult);

    expect(confirmedPayload).toMatchObject({
      success: true,
      data: {
        command: "CREATE",
        targetTable: "public.users",
        classification: {
          risk: "schema_change",
        },
      },
      nextActions: [
        {
          tool: "queryPgDatabase",
          action: "schema",
          suggested_args: {
            action: "schema",
            objectName: "public.users",
          },
        },
      ],
    });
  });

  it("managePgDatabase(execute) reports the real table for CREATE TABLE IF NOT EXISTS with allowDdlViaExecute", async () => {
    const { server, tools } = createMockServer();
    const fakeClient = createFakeClient(async (sql: string) => {
      if (sql === "SELECT 1") {
        return { rows: [{ "?column?": 1 }], rowCount: 1 };
      }
      if (sql === "CREATE TABLE IF NOT EXISTS public.articles(id int)") {
        return {
          rows: [],
          rowCount: null,
          command: "CREATE",
        };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    registerPGDatabaseTools(server, {
      createClient: vi.fn(() => fakeClient),
    });

    const result = await tools.managePgDatabase.handler({
      action: "execute",
      sql: "CREATE TABLE IF NOT EXISTS public.articles(id int)",
      confirm: true,
      allowDdlViaExecute: true,
    });
    const payload = buildToolPayload(result);

    expect(payload).toMatchObject({
      success: true,
      data: {
        command: "CREATE",
        targetTable: "public.articles",
      },
    });
    expect(JSON.stringify(payload)).not.toContain("public.IF");
  });

  it("queryPgDatabase(schema) warns when RLS is enabled without policies", async () => {
    const { server, tools } = createMockServer();
    const fakeClient = createFakeClient(async (sql: string) => {
      if (sql === "SELECT 1") {
        return { rows: [{ "?column?": 1 }], rowCount: 1 };
      }
      if (
        sql.includes("FROM pg_class c") &&
        sql.includes("row_security_enabled")
      ) {
        return {
          rows: [
            {
              kind: "table",
              row_security_enabled: true,
              force_row_security: true,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("FROM information_schema.columns")) {
        return {
          rows: [
            {
              column_name: "id",
              data_type: "text",
              is_nullable: "NO",
              column_default: null,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("constraint_type = 'PRIMARY KEY'")) {
        return { rows: [{ column_name: "id" }], rowCount: 1 };
      }
      if (
        sql.includes("constraint_type = 'FOREIGN KEY'") ||
        sql.includes("FROM pg_indexes") ||
        sql.includes("FROM pg_policies")
      ) {
        return { rows: [], rowCount: 0 };
      }
      if (
        sql.includes(
          'SELECT COUNT(*)::bigint AS row_count FROM "public"."articles"',
        )
      ) {
        return { rows: [{ row_count: 0 }], rowCount: 1 };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    registerPGDatabaseTools(server, {
      createClient: vi.fn(() => fakeClient),
    });

    const result = await tools.queryPgDatabase.handler({
      action: "schema",
      objectName: "public.articles",
    });
    const payload = buildToolPayload(result);

    expect(payload.message).toContain("RLS 已启用但未找到任何 policy");
    expect(payload.nextActions[0]).toMatchObject({
      tool: "managePgDatabase",
      action: "execute",
    });
  });

  it("managePgDatabase(execute) requires confirm for destructive SQL", async () => {
    const { server, tools } = createMockServer();
    const fakeClient = createFakeClient(async (sql: string) => {
      if (sql === "SELECT 1") {
        return { rows: [{ "?column?": 1 }], rowCount: 1 };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    registerPGDatabaseTools(server, {
      createClient: vi.fn(() => fakeClient),
    });

    const result = await tools.managePgDatabase.handler({
      action: "execute",
      sql: "DELETE FROM public.users",
    });
    const payload = buildToolPayload(result);

    expect(payload).toMatchObject({
      success: false,
      errorCode: "CONFIRM_REQUIRED",
    });
  });

  it("does not send a readiness SELECT 1 before listing objects", async () => {
    const { server, tools } = createMockServer();
    const seen: string[] = [];
    const fakeClient = createFakeClient(async (sql: string) => {
      seen.push(sql);
      if (sql.includes("FROM pg_class c")) {
        return { rows: [], rowCount: 0 };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    registerPGDatabaseTools(server, {
      createClient: vi.fn(() => fakeClient),
    });

    await tools.queryPgDatabase.handler({ action: "objects", limit: 5 });
    await tools.queryPgDatabase.handler({ action: "objects", limit: 5 });

    expect(seen.some((sql) => sql === "SELECT 1")).toBe(false);
    expect(mockQueryEnvRuntimeBackends).not.toHaveBeenCalled();
  });

  it("managePgDatabase(dryRun) works without readiness probe", async () => {
    const { server, tools } = createMockServer();

    // createClient 不会被调用，因为 dryRun 不触发就绪探测
    registerPGDatabaseTools(server, {
      createClient: vi.fn(() =>
        createFakeClient(async () => {
          throw new Error("should not be called");
        }),
      ),
    });

    const payload = buildToolPayload(
      await tools.managePgDatabase.handler({
        action: "dryRun",
        sql: "SELECT 1",
      }),
    );

    expect(payload).toMatchObject({
      success: true,
      data: {
        wouldExecute: false,
      },
    });
  });

  describe("migration actions", () => {
    let migrationWorkspace: string;
    let previousWorkspaceFolderPaths: string | undefined;

    beforeEach(() => {
      migrationWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "pg-mcp-mig-"));
      previousWorkspaceFolderPaths = process.env.WORKSPACE_FOLDER_PATHS;
      process.env.WORKSPACE_FOLDER_PATHS = migrationWorkspace;
    });

    afterEach(() => {
      if (previousWorkspaceFolderPaths === undefined) {
        delete process.env.WORKSPACE_FOLDER_PATHS;
      } else {
        process.env.WORKSPACE_FOLDER_PATHS = previousWorkspaceFolderPaths;
      }
      fs.rmSync(migrationWorkspace, { recursive: true, force: true });
    });

    function setupMigrationMock() {
      mockGetCloudBaseManager.mockResolvedValue({
        commonService: vi.fn(() => ({
          call: mockCommonServiceCall,
        })),
      });
    }

    /**
     * Default applyMigration cloud-API sequence after hydrate + task poll:
     * List (hydrate) → optional Describe → Preview → Push → DescribeTaskResult → List (verify).
     */
    function mockApplyMigrationCloudApis(options?: {
      remoteMigrations?: Array<{ Version: string; Name: string; Query?: string }>;
      pendingVersion?: string;
      pendingName?: string;
      previewExecutable?: boolean;
      previewConflicts?: unknown[];
      taskStatus?: string;
      taskReason?: string;
      omitPendingFromVerifyList?: boolean;
      listThrowsAfterPush?: boolean;
    }) {
      const remote = options?.remoteMigrations ?? [];
      const pendingVersion = options?.pendingVersion ?? "20260720160000";
      const pendingName = options?.pendingName ?? "create_test_table";
      const previewExecutable = options?.previewExecutable ?? true;
      const taskStatus = options?.taskStatus ?? "Succeed";
      let pushed = false;

      mockCommonServiceCall.mockImplementation(async ({ Action, Param }: { Action: string; Param?: Record<string, unknown> }) => {
        if (Action === "ListPGUserMigrations") {
          if (options?.listThrowsAfterPush && pushed) {
            throw new Error("ListPGUserMigrations unavailable");
          }
          if (pushed && !options?.omitPendingFromVerifyList) {
            return {
              RequestId: "req-list-verify",
              Migrations: [
                ...remote.map(({ Version, Name }) => ({ Version, Name })),
                { Version: pendingVersion, Name: pendingName },
              ],
              Total: remote.length + 1,
              LatestVersion: pendingVersion,
            };
          }
          return {
            RequestId: "req-list-hydrate",
            Migrations: remote.map(({ Version, Name }) => ({ Version, Name })),
            Total: remote.length,
            LatestVersion: remote[remote.length - 1]?.Version ?? "",
          };
        }
        if (Action === "DescribePGUserMigration") {
          const version = String(Param?.MigrationVersion ?? "");
          const hit = remote.find((item) => item.Version === version);
          return {
            RequestId: "req-describe",
            Version: version,
            Name: hit?.Name ?? "unknown",
            Query: hit?.Query ?? `SELECT '${version}'`,
          };
        }
        if (Action === "PreviewPGUserMigrations") {
          return {
            RequestId: "req-preview",
            Executable: previewExecutable,
            Pending: previewExecutable
              ? [{ Version: pendingVersion, Name: pendingName, Status: "pending" }]
              : null,
            Applied: null,
            Conflicts: options?.previewConflicts ?? (previewExecutable ? [] : [
              {
                Version: pendingVersion,
                Name: pendingName,
                Reason: "remote_history_not_found_locally",
                Message: "not executable",
              },
            ]),
          };
        }
        if (Action === "PushPGUserMigrations") {
          pushed = true;
          return { RequestId: "req-apply", TaskId: "task-1" };
        }
        if (Action === "DescribeTaskResult") {
          return {
            RequestId: "req-task",
            TaskId: String(Param?.TaskId ?? "task-1"),
            TaskType: "PGUserMigration",
            Status: taskStatus,
            Phase: "RunMigrations",
            Reason: options?.taskReason ?? "",
          };
        }
        throw new Error(`Unexpected Action ${Action}`);
      });
    }

    it("listMigrations returns migration list", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      mockCommonServiceCall.mockResolvedValue({
        RequestId: "req-list",
        Migrations: [],
        Total: 0,
        LatestVersion: "",
      });

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({ action: "listMigrations" }),
      );

      expect(payload).toMatchObject({
        success: true,
        data: { Total: 0 },
      });
      expect(mockCommonServiceCall).toHaveBeenCalledWith(
        expect.objectContaining({ Action: "ListPGUserMigrations" }),
      );
    });

    it("listMigrations passes limit and offset", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      mockCommonServiceCall.mockResolvedValue({
        RequestId: "req-list-2",
        Migrations: [],
        Total: 0,
        LatestVersion: "",
      });

      await tools.managePgDatabase.handler({
        action: "listMigrations",
        limit: 10,
        offset: 20,
      });

      expect(mockCommonServiceCall).toHaveBeenCalledWith(
        expect.objectContaining({
          Action: "ListPGUserMigrations",
          Param: expect.objectContaining({ Limit: 10, Offset: 20 }),
        }),
      );
    });

    it("planMigration requires migrationName", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "planMigration",
          sql: "CREATE TABLE public.test(id int)",
        }),
      );

      expect(payload).toMatchObject({
        success: false,
        errorCode: "MIGRATION_NAME_REQUIRED",
      });
    });

    it("planMigration rejects a migrationVersion that is not a real timestamp", async () => {
      // 2026-11-02 真环境实测：20261228196400（分钟=64）在 MCP 和 CLI 两层都被放行，
      // 一路进到 pending。schema 只有 ^\d{14}$，这里补真实日历校验。
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "planMigration",
          migrationName: "create_test_table",
          migrationVersion: "20261228196400",
          sql: "CREATE TABLE public.test(id int)",
        }),
      );

      expect(payload).toMatchObject({
        success: false,
        errorCode: "MIGRATION_VERSION_INVALID",
      });
      expect(payload.message).toContain("minute=64");
    });

    it("planMigration keeps accepting a legal version and one with a future date", async () => {
      // 校验只针对「不可能的时间」，不针对「未来日期」——远端历史里 12-28 这种
      // 未来版本号是常见做法（版本号被当排序键用），不能误伤。
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });

      for (const version of ["20261102120000", "20261228160000", "20240229235959"]) {
        const payload = buildToolPayload(
          await tools.managePgDatabase.handler({
            action: "planMigration",
            migrationName: "create_test_table",
            migrationVersion: version,
            sql: "CREATE TABLE public.test(id int)",
          }),
        );
        expect(payload.errorCode).not.toBe("MIGRATION_VERSION_INVALID");
      }
    });

    it("migrationDetail still reads a historical version whose minute field is out of range", async () => {
      // 远端 history 里真实存在 20261031196200（分钟=62）。查询侧绝不能因为
      // 值不合法就报错，否则会把已有 history 锁死。
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "migrationDetail",
          migrationVersion: "20261031196200",
        }),
      );

      expect(payload.errorCode).not.toBe("MIGRATION_VERSION_INVALID");
    });

    it("planMigration requires migrationVersion", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "planMigration",
          migrationName: "create_test_table",
          sql: "CREATE TABLE public.test(id int)",
        }),
      );

      expect(payload).toMatchObject({
        success: false,
        errorCode: "MIGRATION_VERSION_REQUIRED",
      });
    });

    it("planMigration sends Migrations array and nextAction reuses migrationVersion", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      mockCommonServiceCall.mockImplementation(async ({ Action }: { Action: string }) => {
        if (Action === "ListPGUserMigrations") {
          return {
            RequestId: "req-list",
            Migrations: [],
            Total: 0,
            LatestVersion: "",
          };
        }
        if (Action === "PreviewPGUserMigrations") {
          return {
            RequestId: "req-plan",
            Pending: [],
            Applied: [],
            Conflicts: [],
            Executable: true,
          };
        }
        throw new Error(`Unexpected Action ${Action}`);
      });

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "planMigration",
          migrationName: "create_test_table",
          migrationVersion: "20260720160000",
          sql: "CREATE TABLE public.test(id int)",
          rollbackSql: "DROP TABLE public.test",
        }),
      );

      expect(payload).toMatchObject({
        success: true,
        data: {
          migrationVersion: "20260720160000",
          migrationName: "create_test_table",
          localFileHint: "cloudbase/migrations/20260720160000_create_test_table.sql",
          hydratedRemoteCount: 0,
          executable: true,
        },
        nextActions: [
          {
            tool: "managePgDatabase",
            action: "applyMigration",
            suggested_args: {
              action: "applyMigration",
              migrationName: "create_test_table",
              migrationVersion: "20260720160000",
              sql: "CREATE TABLE public.test(id int)",
              confirm: true,
              rollbackSql: "DROP TABLE public.test",
            },
          },
        ],
      });
      expect(mockCommonServiceCall).toHaveBeenCalledWith(
        expect.objectContaining({
          Action: "PreviewPGUserMigrations",
          Param: expect.objectContaining({
            IncludeAll: false,
            Migrations: [
              expect.objectContaining({
                Name: "create_test_table",
                Query: "CREATE TABLE public.test(id int)",
                Rollback: "DROP TABLE public.test",
                Version: "20260720160000",
              }),
            ],
          }),
        }),
      );
    });

    it("planMigration passes includeAll=true to Preview (CLI --include-all parity)", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      mockCommonServiceCall.mockImplementation(async ({ Action }: { Action: string }) => {
        if (Action === "ListPGUserMigrations") {
          return {
            RequestId: "req-list",
            Migrations: [{ Version: "20260730120000", Name: "later" }],
            Total: 1,
            LatestVersion: "20260730120000",
          };
        }
        if (Action === "DescribePGUserMigration") {
          return {
            RequestId: "req-desc",
            Version: "20260730120000",
            Name: "later",
            Query: "SELECT 1",
          };
        }
        if (Action === "PreviewPGUserMigrations") {
          return {
            RequestId: "req-plan",
            Pending: [],
            Applied: [],
            Conflicts: [],
            Executable: true,
          };
        }
        throw new Error(`Unexpected Action ${Action}`);
      });

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "planMigration",
          migrationName: "backfill_old",
          migrationVersion: "20260720160000",
          sql: "CREATE TABLE public.old(id int)",
          includeAll: true,
        }),
      );

      expect(payload).toMatchObject({
        success: true,
        data: {
          includeAll: true,
          executable: true,
        },
        nextActions: [
          {
            tool: "managePgDatabase",
            action: "applyMigration",
            suggested_args: expect.objectContaining({
              includeAll: true,
              confirm: true,
            }),
          },
        ],
      });
      expect(mockCommonServiceCall).toHaveBeenCalledWith(
        expect.objectContaining({
          Action: "PreviewPGUserMigrations",
          Param: expect.objectContaining({ IncludeAll: true }),
        }),
      );
    });

    it("applyMigration requires confirm=true", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "applyMigration",
          migrationName: "create_test_table",
          migrationVersion: "20260720160000",
          sql: "CREATE TABLE public.test(id int)",
        }),
      );

      expect(payload).toMatchObject({
        success: false,
        errorCode: "CONFIRM_REQUIRED",
      });
    });

    it("applyMigration requires migrationVersion", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "applyMigration",
          migrationName: "create_test_table",
          sql: "CREATE TABLE public.test(id int)",
          confirm: true,
        }),
      );

      expect(payload).toMatchObject({
        success: false,
        errorCode: "MIGRATION_VERSION_REQUIRED",
      });
    });

    it("applyMigration rejects migrationName containing digits before calling cloud APIs", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "applyMigration",
          migrationName: "create_test_table_2",
          migrationVersion: "20260720160000",
          sql: "CREATE TABLE public.test(id int)",
          confirm: true,
        }),
      );

      expect(payload).toMatchObject({
        success: false,
        errorCode: "MIGRATION_NAME_INVALID",
        data: { requiredPattern: "^[a-z][a-z_]*$" },
      });
      expect(payload.message).toContain("小写字母和下划线");
      expect(mockCommonServiceCall).not.toHaveBeenCalled();
    });

    it("planMigration rejects camelCase migrationName before calling cloud APIs", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "planMigration",
          migrationName: "CreateTestTable",
          migrationVersion: "20260720160000",
          sql: "CREATE TABLE public.test(id int)",
        }),
      );

      expect(payload).toMatchObject({
        success: false,
        errorCode: "MIGRATION_NAME_INVALID",
      });
      expect(mockCommonServiceCall).not.toHaveBeenCalled();
    });

    it("applyMigration sends Migrations array and returns localFileHint", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      mockApplyMigrationCloudApis();

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "applyMigration",
          migrationName: "create_test_table",
          migrationVersion: "20260720160000",
          sql: "CREATE TABLE public.test(id int)",
          confirm: true,
        }),
      );

      expect(payload).toMatchObject({
        success: true,
        data: {
          migrationVersion: "20260720160000",
          migrationName: "create_test_table",
          localFileHint: "cloudbase/migrations/20260720160000_create_test_table.sql",
          localFilePath: "cloudbase/migrations/20260720160000_create_test_table.sql",
          localFileAction: "created",
          hydratedRemoteCount: 0,
          apiResult: { TaskId: "task-1" },
          taskResult: expect.objectContaining({ Status: "Succeed" }),
          verified: true,
        },
      });
      const written = fs.readFileSync(
        path.join(migrationWorkspace, "cloudbase/migrations/20260720160000_create_test_table.sql"),
        "utf8",
      );
      expect(written).toBe("CREATE TABLE public.test(id int)\n");
      expect(mockCommonServiceCall).toHaveBeenCalledWith(
        expect.objectContaining({
          Action: "PushPGUserMigrations",
          Param: expect.objectContaining({
            Migrations: [
              expect.objectContaining({
                Name: "create_test_table",
                Query: "CREATE TABLE public.test(id int)",
                Version: "20260720160000",
              }),
            ],
          }),
        }),
      );
      expect(mockCommonServiceCall).toHaveBeenCalledWith(
        expect.objectContaining({
          Action: "DescribeTaskResult",
          Param: expect.objectContaining({ TaskId: "task-1" }),
        }),
      );
    });

    it("applyMigration matches existing local file without rewriting", async () => {
      const relative = "cloudbase/migrations/20260720160000_create_test_table.sql";
      const absolute = path.join(migrationWorkspace, relative);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, "CREATE TABLE public.test(id int)\n", "utf8");
      const beforeMtime = fs.statSync(absolute).mtimeMs;

      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      mockApplyMigrationCloudApis();

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "applyMigration",
          migrationName: "create_test_table",
          migrationVersion: "20260720160000",
          sql: "CREATE TABLE public.test(id int)",
          confirm: true,
        }),
      );

      expect(payload).toMatchObject({
        success: true,
        data: {
          localFileAction: "matched",
          localFilePath: relative,
        },
      });
      expect(fs.statSync(absolute).mtimeMs).toBe(beforeMtime);
    });

    it("applyMigration fails closed when local file content mismatches", async () => {
      const relative = "cloudbase/migrations/20260720160000_create_test_table.sql";
      const absolute = path.join(migrationWorkspace, relative);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, "CREATE TABLE public.other(id int);\n", "utf8");

      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      mockApplyMigrationCloudApis();

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "applyMigration",
          migrationName: "create_test_table",
          migrationVersion: "20260720160000",
          sql: "CREATE TABLE public.test(id int)",
          confirm: true,
        }),
      );

      expect(payload).toMatchObject({
        success: false,
        errorCode: "LOCAL_MIGRATION_FILE_MISMATCH",
        data: {
          localFilePath: relative,
          verified: false,
        },
      });
      expect(mockCommonServiceCall).not.toHaveBeenCalled();
      expect(fs.readFileSync(absolute, "utf8")).toBe("CREATE TABLE public.other(id int);\n");
    });

    it("applyMigration treats whitespace-only differences as the same local file", async () => {
      // 灯塔 168h：476 次 / 221 环境因为「只差空白」被判 LOCAL_MIGRATION_FILE_MISMATCH
      // 而 fail-closed —— 这是 applyMigration 失败里跨环境最多的一类。
      // 本地文件只是多了行尾空格和空行，语义上就是同一份 SQL，不该拒绝。
      const relative = "cloudbase/migrations/20260720160000_create_test_table.sql";
      const absolute = path.join(migrationWorkspace, relative);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, "CREATE TABLE public.test(id int)   \n\n\n", "utf8");

      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      mockApplyMigrationCloudApis();

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "applyMigration",
          migrationName: "create_test_table",
          migrationVersion: "20260720160000",
          sql: "CREATE TABLE public.test(id int)",
          confirm: true,
        }),
      );

      expect(payload.errorCode).not.toBe("LOCAL_MIGRATION_FILE_MISMATCH");
    });

    it("applyMigration accepts matching legacy migrations/ path without duplicating", async () => {
      const legacyRelative = "migrations/20260720160000_create_test_table.sql";
      const legacyAbsolute = path.join(migrationWorkspace, legacyRelative);
      fs.mkdirSync(path.dirname(legacyAbsolute), { recursive: true });
      fs.writeFileSync(legacyAbsolute, "CREATE TABLE public.test(id int)\n", "utf8");

      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      mockApplyMigrationCloudApis();

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "applyMigration",
          migrationName: "create_test_table",
          migrationVersion: "20260720160000",
          sql: "CREATE TABLE public.test(id int)",
          confirm: true,
        }),
      );

      expect(payload).toMatchObject({
        success: true,
        data: {
          localFileAction: "matched",
          localFilePath: legacyRelative,
        },
      });
      expect(
        fs.existsSync(
          path.join(migrationWorkspace, "cloudbase/migrations/20260720160000_create_test_table.sql"),
        ),
      ).toBe(false);
    });

    it("applyMigration sends applied versions as metadata only", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      mockApplyMigrationCloudApis({
        remoteMigrations: [
          {
            Version: "20260701000000",
            Name: "init_schema",
            Query: "CREATE TABLE public.init(id int)",
          },
        ],
        pendingVersion: "20260720160000",
        pendingName: "create_test_table",
      });

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "applyMigration",
          migrationName: "create_test_table",
          migrationVersion: "20260720160000",
          sql: "CREATE TABLE public.test(id int)",
          confirm: true,
        }),
      );

      expect(payload).toMatchObject({
        success: true,
        data: { hydratedRemoteCount: 1, verified: true },
      });
      // Applied versions carry no SQL, so there is nothing to Describe.
      expect(mockCommonServiceCall).not.toHaveBeenCalledWith(
        expect.objectContaining({ Action: "DescribePGUserMigration" }),
      );
      const pushCall = mockCommonServiceCall.mock.calls.find(
        (call) => call[0]?.Action === "PushPGUserMigrations",
      );
      expect(pushCall?.[0]?.Param?.Migrations).toEqual([
        { Version: "20260701000000", Name: "init_schema" },
        {
          Version: "20260720160000",
          Name: "create_test_table",
          Query: "CREATE TABLE public.test(id int)",
        },
      ]);
    });

    it("applyMigration ignores local files when building applied-version metadata", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      const remoteSql = "CREATE TABLE public.init(id int);\n";
      fs.mkdirSync(path.join(migrationWorkspace, "cloudbase/migrations"), { recursive: true });
      fs.writeFileSync(
        path.join(migrationWorkspace, "cloudbase/migrations/20260701000000_init_schema.sql"),
        remoteSql,
        "utf8",
      );
      mockApplyMigrationCloudApis({
        remoteMigrations: [
          {
            Version: "20260701000000",
            Name: "init_schema",
            Query: "CREATE TABLE public.init(id int)",
          },
        ],
        pendingVersion: "20260720160000",
        pendingName: "create_test_table",
      });

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "applyMigration",
          migrationName: "create_test_table",
          migrationVersion: "20260720160000",
          sql: "CREATE TABLE public.test(id int)",
          confirm: true,
        }),
      );

      expect(payload).toMatchObject({
        success: true,
        data: { hydratedRemoteCount: 1, verified: true },
      });
      expect(mockCommonServiceCall).not.toHaveBeenCalledWith(
        expect.objectContaining({ Action: "DescribePGUserMigration" }),
      );
      // The local file for the applied version must not leak back into the payload.
      const pushCall = mockCommonServiceCall.mock.calls.find(
        (call) => call[0]?.Action === "PushPGUserMigrations",
      );
      expect(pushCall?.[0]?.Param?.Migrations).toEqual([
        { Version: "20260701000000", Name: "init_schema" },
        {
          Version: "20260720160000",
          Name: "create_test_table",
          Query: "CREATE TABLE public.test(id int)",
        },
      ]);
    });

    it("applyMigration blocks renaming an already-applied version", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      mockApplyMigrationCloudApis({
        remoteMigrations: [
          {
            Version: "20260701000000",
            Name: "init_schema",
            Query: "CREATE TABLE public.init(id int)",
          },
        ],
        pendingVersion: "20260701000000",
        pendingName: "renamed_schema",
      });

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "applyMigration",
          migrationName: "renamed_schema",
          migrationVersion: "20260701000000",
          sql: "CREATE TABLE public.renamed(id int)",
          confirm: true,
        }),
      );

      expect(payload).toMatchObject({ success: false, errorCode: "MIGRATION_NAME_DRIFT" });
      expect(mockCommonServiceCall).not.toHaveBeenCalledWith(
        expect.objectContaining({ Action: "PushPGUserMigrations" }),
      );
    });

    it("applyMigration fails closed when Preview reports not executable", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      mockApplyMigrationCloudApis({
        previewExecutable: false,
        pendingVersion: "20260802200900",
        pendingName: "mcptest_tmp",
      });

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "applyMigration",
          migrationName: "mcptest_tmp",
          migrationVersion: "20260802200900",
          sql: "CREATE TABLE mcptest0802 (id serial primary key, name text)",
          confirm: true,
        }),
      );

      expect(payload).toMatchObject({
        success: false,
        errorCode: "MIGRATION_NOT_EXECUTABLE",
        data: { verified: false },
      });
      expect(mockCommonServiceCall).not.toHaveBeenCalledWith(
        expect.objectContaining({ Action: "PushPGUserMigrations" }),
      );
    });

    it("applyMigration surfaces DescribeTaskResult failure reason", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      mockApplyMigrationCloudApis({
        taskStatus: "Failed",
        taskReason: "migration plan is not executable",
        pendingVersion: "20260802200900",
        pendingName: "mcptest_tmp",
      });

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "applyMigration",
          migrationName: "mcptest_tmp",
          migrationVersion: "20260802200900",
          sql: "CREATE TABLE mcptest0802 (id serial primary key, name text)",
          confirm: true,
        }),
      );

      expect(payload).toMatchObject({
        success: false,
        errorCode: "MIGRATION_TASK_FAILED",
        data: {
          taskResult: expect.objectContaining({
            Status: "Failed",
            Reason: "migration plan is not executable",
          }),
        },
      });
      expect(payload.message).toContain("migration plan is not executable");
    });

    it("applyMigration times out with describeMigrationTask-first guidance when task stays running", async () => {
      vi.useFakeTimers();
      try {
        const { server, tools } = createMockServer();
        registerPGDatabaseTools(server, { createClient: vi.fn() });
        setupMigrationMock();
        mockApplyMigrationCloudApis({ taskStatus: "Running" });

        const pending = tools.managePgDatabase.handler({
          action: "applyMigration",
          migrationName: "create_test_table",
          migrationVersion: "20260720160000",
          sql: "CREATE TABLE public.test(id int)",
          confirm: true,
          taskPollTimeoutMs: 5000,
        });

        const payloadPromise = pending.then(buildToolPayload);
        await vi.advanceTimersByTimeAsync(7000);
        const payload = await payloadPromise;

        expect(payload).toMatchObject({
          success: false,
          errorCode: "MIGRATION_TASK_TIMEOUT",
          data: {
            taskPollTimeoutMs: 5000,
            verified: null,
            taskResult: { TaskId: "task-1" },
          },
        });
        expect(String(payload.message)).toContain("describeMigrationTask");
        expect(String(payload.message)).toContain("禁止重推");
        expect(payload.nextActions?.[0]).toMatchObject({
          tool: "managePgDatabase",
          action: "describeMigrationTask",
          suggested_args: expect.objectContaining({
            action: "describeMigrationTask",
            taskId: "task-1",
          }),
        });
        expect(payload.nextActions?.[1]).toMatchObject({
          tool: "managePgDatabase",
          action: "listMigrations",
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("applyMigration waitForTask=false returns pending without polling DescribeTaskResult", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      mockApplyMigrationCloudApis();

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "applyMigration",
          migrationName: "create_test_table",
          migrationVersion: "20260720160000",
          sql: "CREATE TABLE public.test(id int)",
          confirm: true,
          waitForTask: false,
        }),
      );

      expect(payload).toMatchObject({
        success: false,
        errorCode: "MIGRATION_TASK_PENDING",
        data: {
          waitForTask: false,
          verified: null,
          taskResult: { TaskId: "task-1" },
        },
      });
      expect(String(payload.message)).toContain("describeMigrationTask");
      expect(mockCommonServiceCall).not.toHaveBeenCalledWith(
        expect.objectContaining({ Action: "DescribeTaskResult" }),
      );
      expect(payload.nextActions?.[0]).toMatchObject({
        tool: "managePgDatabase",
        action: "describeMigrationTask",
        suggested_args: expect.objectContaining({
          action: "describeMigrationTask",
          taskId: "task-1",
        }),
      });
      expect(payload.nextActions?.[1]).toMatchObject({
        tool: "managePgDatabase",
        action: "listMigrations",
      });
    });

    it("applyMigration fails when the version is missing from remote migration history", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      mockApplyMigrationCloudApis({
        pendingVersion: "20260802200900",
        pendingName: "mcptest_tmp",
        omitPendingFromVerifyList: true,
        remoteMigrations: [{ Version: "20260801200000", Name: "older_migration", Query: "SELECT 1" }],
      });

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "applyMigration",
          migrationName: "mcptest_tmp",
          migrationVersion: "20260802200900",
          sql: "CREATE TABLE mcptest0802 (id serial primary key, name text)",
          confirm: true,
        }),
      );

      expect(payload).toMatchObject({
        success: false,
        errorCode: "MIGRATION_NOT_APPLIED",
        data: { migrationVersion: "20260802200900", verified: false },
      });
      expect(mockCommonServiceCall).toHaveBeenCalledWith(
        expect.objectContaining({ Action: "ListPGUserMigrations" }),
      );
    });

    it("applyMigration reports verification failure when history cannot be read", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      mockApplyMigrationCloudApis({
        listThrowsAfterPush: true,
      });

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "applyMigration",
          migrationName: "create_test_table",
          migrationVersion: "20260720160000",
          sql: "CREATE TABLE public.test(id int)",
          confirm: true,
        }),
      );

      expect(payload).toMatchObject({
        success: false,
        errorCode: "MIGRATION_VERIFICATION_FAILED",
        data: { verified: null },
      });
    });

    it("applyMigration passes lockTimeoutMs and statementTimeoutMs", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      mockApplyMigrationCloudApis();

      await tools.managePgDatabase.handler({
        action: "applyMigration",
        migrationName: "create_test_table",
        migrationVersion: "20260720160000",
        sql: "CREATE TABLE public.test(id int)",
        confirm: true,
        lockTimeoutMs: 10000,
        statementTimeoutMs: 600000,
      });

      expect(mockCommonServiceCall).toHaveBeenCalledWith(
        expect.objectContaining({
          Action: "PushPGUserMigrations",
          Param: expect.objectContaining({
            LockTimeoutMs: 10000,
            StatementTimeoutMs: 600000,
          }),
        }),
      );
    });

    it("applyMigration passes includeAll to Preview and Push (CLI --include-all parity)", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      mockApplyMigrationCloudApis();

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "applyMigration",
          migrationName: "create_test_table",
          migrationVersion: "20260720160000",
          sql: "CREATE TABLE public.test(id int)",
          confirm: true,
          includeAll: true,
        }),
      );

      expect(payload).toMatchObject({
        success: true,
        data: { includeAll: true, verified: true },
      });
      expect(mockCommonServiceCall).toHaveBeenCalledWith(
        expect.objectContaining({
          Action: "PreviewPGUserMigrations",
          Param: expect.objectContaining({ IncludeAll: true }),
        }),
      );
      expect(mockCommonServiceCall).toHaveBeenCalledWith(
        expect.objectContaining({
          Action: "PushPGUserMigrations",
          Param: expect.objectContaining({ IncludeAll: true }),
        }),
      );
    });

    it("applyMigration defaults IncludeAll=false when includeAll omitted", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      mockApplyMigrationCloudApis();

      await tools.managePgDatabase.handler({
        action: "applyMigration",
        migrationName: "create_test_table",
        migrationVersion: "20260720160000",
        sql: "CREATE TABLE public.test(id int)",
        confirm: true,
      });

      expect(mockCommonServiceCall).toHaveBeenCalledWith(
        expect.objectContaining({
          Action: "PreviewPGUserMigrations",
          Param: expect.objectContaining({ IncludeAll: false }),
        }),
      );
      expect(mockCommonServiceCall).toHaveBeenCalledWith(
        expect.objectContaining({
          Action: "PushPGUserMigrations",
          Param: expect.objectContaining({ IncludeAll: false }),
        }),
      );
    });

    it("migrationDetail requires migrationVersion", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({ action: "migrationDetail" }),
      );

      expect(payload).toMatchObject({
        success: false,
        errorCode: "MIGRATION_VERSION_REQUIRED",
      });
    });

    it("migrationDetail sends MigrationVersion", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      mockCommonServiceCall.mockResolvedValue({
        RequestId: "req-detail",
        Version: "20260526000000",
        Name: "create_test_table",
        Query: "CREATE TABLE public.test(id int)",
      });

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "migrationDetail",
          migrationVersion: "20260526000000",
        }),
      );

      expect(payload).toMatchObject({ success: true });
      expect(mockCommonServiceCall).toHaveBeenCalledWith(
        expect.objectContaining({
          Action: "DescribePGUserMigration",
          Param: expect.objectContaining({
            MigrationVersion: "20260526000000",
          }),
        }),
      );
    });

    it("describeMigrationTask requires taskId", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({ action: "describeMigrationTask" }),
      );

      expect(payload).toMatchObject({
        success: false,
        errorCode: "TASK_ID_REQUIRED",
      });
    });

    it("describeMigrationTask returns Failed Status/Reason and guides listMigrations", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      mockCommonServiceCall.mockResolvedValue({
        RequestId: "req-task",
        TaskId: "task-89d4b5e7",
        TaskType: "PGUserMigration",
        Status: "Failed",
        Phase: "RunMigrations",
        Reason: "migration plan is not executable",
      });

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "describeMigrationTask",
          taskId: "task-89d4b5e7",
          migrationVersion: "20260803203429",
        }),
      );

      expect(payload).toMatchObject({
        success: true,
        data: {
          taskId: "task-89d4b5e7",
          terminal: true,
          migrationVersion: "20260803203429",
          taskResult: {
            Status: "Failed",
            Reason: "migration plan is not executable",
          },
        },
      });
      expect(String(payload.message)).toContain("Status=Failed");
      expect(String(payload.message)).toContain("migration plan is not executable");
      expect(mockCommonServiceCall).toHaveBeenCalledWith(
        expect.objectContaining({
          Action: "DescribeTaskResult",
          Param: expect.objectContaining({ TaskId: "task-89d4b5e7" }),
        }),
      );
      expect(payload.nextActions?.[0]).toMatchObject({
        tool: "managePgDatabase",
        action: "listMigrations",
      });
    });

    it("describeMigrationTask guides re-poll while Status is non-terminal", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      mockCommonServiceCall.mockResolvedValue({
        RequestId: "req-task",
        TaskId: "task-running",
        Status: "Running",
        Phase: "RunMigrations",
      });

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "describeMigrationTask",
          taskId: "task-running",
        }),
      );

      expect(payload).toMatchObject({
        success: true,
        data: { terminal: false, taskResult: { Status: "Running" } },
      });
      expect(payload.nextActions?.[0]).toMatchObject({
        tool: "managePgDatabase",
        action: "describeMigrationTask",
        suggested_args: expect.objectContaining({
          action: "describeMigrationTask",
          taskId: "task-running",
        }),
      });
    });

    function mockFetchMigrationCloudApis(
      remote: Array<{ Version: string; Name: string; Query: string }>,
    ) {
      mockCommonServiceCall.mockImplementation(async ({ Action, Param }: { Action: string; Param?: Record<string, unknown> }) => {
        if (Action === "ListPGUserMigrations") {
          return {
            RequestId: "req-list-fetch",
            Migrations: remote.map(({ Version, Name }) => ({ Version, Name })),
            Total: remote.length,
            LatestVersion: remote[remote.length - 1]?.Version ?? "",
          };
        }
        if (Action === "DescribePGUserMigration") {
          const version = String(Param?.MigrationVersion ?? "");
          const hit = remote.find((item) => item.Version === version);
          if (!hit) {
            throw new Error(`Migration ${version} not found`);
          }
          return {
            RequestId: "req-describe-fetch",
            Version: hit.Version,
            Name: hit.Name,
            Query: hit.Query,
          };
        }
        throw new Error(`Unexpected Action ${Action}`);
      });
    }

    it("fetchMigration writes all remote history into cloudbase/migrations/", async () => {
      const remote = [
        {
          Version: "20260701000000",
          Name: "init_schema",
          Query: "CREATE TABLE public.a(id int);",
        },
        {
          Version: "20260702000000",
          Name: "add_b",
          Query: "CREATE TABLE public.b(id int);",
        },
      ];
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      mockFetchMigrationCloudApis(remote);

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({ action: "fetchMigration" }),
      );

      expect(payload).toMatchObject({
        success: true,
        data: {
          migrationsDir: "cloudbase/migrations",
          force: false,
          total: 2,
          writtenCount: 2,
          skippedCount: 0,
          written: [
            "cloudbase/migrations/20260701000000_init_schema.sql",
            "cloudbase/migrations/20260702000000_add_b.sql",
          ],
        },
      });
      expect(
        fs.readFileSync(
          path.join(migrationWorkspace, "cloudbase/migrations/20260701000000_init_schema.sql"),
          "utf8",
        ),
      ).toBe("CREATE TABLE public.a(id int);\n");
      expect(
        fs.readFileSync(
          path.join(migrationWorkspace, "cloudbase/migrations/20260702000000_add_b.sql"),
          "utf8",
        ),
      ).toBe("CREATE TABLE public.b(id int);\n");
    });

    it("fetchMigration with migrationVersion fetches a single record", async () => {
      const remote = [
        {
          Version: "20260701000000",
          Name: "init_schema",
          Query: "CREATE TABLE public.a(id int);",
        },
        {
          Version: "20260702000000",
          Name: "add_b",
          Query: "CREATE TABLE public.b(id int);",
        },
      ];
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      mockFetchMigrationCloudApis(remote);

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "fetchMigration",
          migrationVersion: "20260702000000",
        }),
      );

      expect(payload).toMatchObject({
        success: true,
        data: {
          total: 1,
          writtenCount: 1,
          written: ["cloudbase/migrations/20260702000000_add_b.sql"],
        },
      });
      expect(
        fs.existsSync(
          path.join(migrationWorkspace, "cloudbase/migrations/20260701000000_init_schema.sql"),
        ),
      ).toBe(false);
      expect(mockCommonServiceCall).not.toHaveBeenCalledWith(
        expect.objectContaining({ Action: "ListPGUserMigrations" }),
      );
    });

    it("fetchMigration skips existing files without force", async () => {
      const relative = "cloudbase/migrations/20260701000000_init_schema.sql";
      const absolute = path.join(migrationWorkspace, relative);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, "LOCAL ONLY;\n", "utf8");

      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      mockFetchMigrationCloudApis([
        {
          Version: "20260701000000",
          Name: "init_schema",
          Query: "CREATE TABLE public.a(id int);",
        },
      ]);

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({ action: "fetchMigration" }),
      );

      expect(payload).toMatchObject({
        success: true,
        data: {
          writtenCount: 0,
          skippedCount: 1,
          skipped: [relative],
        },
      });
      expect(fs.readFileSync(absolute, "utf8")).toBe("LOCAL ONLY;\n");
      expect(payload.nextActions?.[0]).toMatchObject({
        tool: "managePgDatabase",
        action: "fetchMigration",
        suggested_args: expect.objectContaining({ action: "fetchMigration", force: true }),
      });
    });

    it("fetchMigration force=true overwrites existing local files", async () => {
      const relative = "cloudbase/migrations/20260701000000_init_schema.sql";
      const absolute = path.join(migrationWorkspace, relative);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, "STALE LOCAL;\n", "utf8");

      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      mockFetchMigrationCloudApis([
        {
          Version: "20260701000000",
          Name: "init_schema",
          Query: "CREATE TABLE public.a(id int);",
        },
      ]);

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "fetchMigration",
          force: true,
        }),
      );

      expect(payload).toMatchObject({
        success: true,
        data: {
          force: true,
          writtenCount: 1,
          skippedCount: 0,
        },
      });
      expect(fs.readFileSync(absolute, "utf8")).toBe("CREATE TABLE public.a(id int);\n");
    });

    it("fetchMigration fails closed on empty remote Query", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      mockFetchMigrationCloudApis([
        {
          Version: "20260701000000",
          Name: "init_schema",
          Query: "   ",
        },
      ]);

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({ action: "fetchMigration" }),
      );

      expect(payload).toMatchObject({
        success: false,
        errorCode: "LOCAL_MIGRATION_FETCH_EMPTY_QUERY",
      });
      expect(
        fs.existsSync(
          path.join(migrationWorkspace, "cloudbase/migrations/20260701000000_init_schema.sql"),
        ),
      ).toBe(false);
    });

    it("fetchMigration fails closed on a remote Version that is not 14 digits", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      mockFetchMigrationCloudApis([
        {
          Version: "../../../../tmp/evil",
          Name: "init_schema",
          Query: "CREATE TABLE public.a(id int);",
        },
      ]);

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({ action: "fetchMigration" }),
      );

      expect(payload).toMatchObject({
        success: false,
        errorCode: "LOCAL_MIGRATION_FETCH_INVALID_VERSION",
      });
      expect(
        fs.existsSync(path.join(migrationWorkspace, "cloudbase/migrations")),
      ).toBe(false);
    });

    it("fetchMigration returns empty success when remote history is empty", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      mockFetchMigrationCloudApis([]);

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({ action: "fetchMigration" }),
      );

      expect(payload).toMatchObject({
        success: true,
        data: { total: 0, writtenCount: 0, skippedCount: 0 },
      });
    });

    it("repairMigration requires migrationVersion", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "repairMigration",
          migrationName: "test_init",
          repairStatus: "applied",
          repairReason: "manual fix",
        }),
      );

      expect(payload).toMatchObject({
        success: false,
        errorCode: "MIGRATION_VERSION_REQUIRED",
      });
    });

    it("repairMigration requires repairStatus", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "repairMigration",
          migrationVersion: "20260526000000",
          migrationName: "test_init",
          repairReason: "manual fix",
        }),
      );

      expect(payload).toMatchObject({
        success: false,
        errorCode: "REPAIR_STATUS_REQUIRED",
      });
    });

    it("repairMigration with applied status requires sql", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "repairMigration",
          migrationVersion: "20260526000000",
          migrationName: "test_init",
          repairStatus: "applied",
          repairReason: "manual fix",
        }),
      );

      expect(payload).toMatchObject({
        success: false,
        errorCode: "SQL_REQUIRED",
      });
    });

    it("repairMigration with applied status sends Query when sql provided", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      mockCommonServiceCall.mockResolvedValue({ RequestId: "req-repair-1" });

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "repairMigration",
          migrationVersion: "20260526000000",
          migrationName: "test_init",
          repairStatus: "applied",
          repairReason: "manual fix",
          sql: "CREATE TABLE public.test(id int)",
        }),
      );

      expect(payload).toMatchObject({ success: true });
      expect(mockCommonServiceCall).toHaveBeenCalledWith(
        expect.objectContaining({
          Action: "RepairPGUserMigrationHistory",
          Param: expect.objectContaining({
            MigrationVersion: "20260526000000",
            Name: "test_init",
            Status: "applied",
            Reason: "manual fix",
            Query: "CREATE TABLE public.test(id int)",
          }),
        }),
      );
    });

    it("repairMigration with reverted status does not send Query", async () => {
      const { server, tools } = createMockServer();
      registerPGDatabaseTools(server, { createClient: vi.fn() });
      setupMigrationMock();
      mockCommonServiceCall.mockResolvedValue({ RequestId: "req-repair-2" });

      const payload = buildToolPayload(
        await tools.managePgDatabase.handler({
          action: "repairMigration",
          migrationVersion: "20260526000000",
          migrationName: "test_init",
          repairStatus: "reverted",
          repairReason: "remove bad record",
        }),
      );

      expect(payload).toMatchObject({ success: true });
      const callArg = mockCommonServiceCall.mock.calls[0][0];
      expect(callArg.Param).not.toHaveProperty("Query");
      expect(callArg.Param).toMatchObject({
        Status: "reverted",
        Reason: "remove bad record",
      });
    });

    describe("native manager-node PG migration API (>= 5.6.5)", () => {
      /**
       * Mock a manager whose `database` exposes the native migration methods.
       * The commonService stub throws, proving the native path is preferred and
       * the fallback is never reached for actions with a native wrapper.
       */
      function setupNativeMigrationMock() {
        const nativeDb = {
          previewPGUserMigrations: vi.fn(),
          pushPGUserMigrations: vi.fn(),
          repairPGUserMigrationHistory: vi.fn(),
          listPGUserMigrations: vi.fn(),
          listAllPGUserMigrations: vi.fn(),
          describePGUserMigration: vi.fn(),
          describeTaskResult: vi.fn(),
        };
        const commonServiceCall = vi.fn(async ({ Action }: { Action: string }) => {
          throw new Error(`commonService fallback should not be used for ${Action}`);
        });
        mockGetCloudBaseManager.mockResolvedValue({
          commonService: vi.fn(() => ({ call: commonServiceCall })),
          database: nativeDb,
        });
        return { nativeDb, commonServiceCall };
      }

      it("listMigrations prefers native listPGUserMigrations over commonService", async () => {
        const { server, tools } = createMockServer();
        registerPGDatabaseTools(server, { createClient: vi.fn() });
        const { nativeDb, commonServiceCall } = setupNativeMigrationMock();
        nativeDb.listPGUserMigrations.mockResolvedValue({
          RequestId: "req-list-native",
          Migrations: [{ Version: "20260701000000", Name: "init" }],
          Total: 1,
          LatestVersion: "20260701000000",
        });

        const payload = buildToolPayload(
          await tools.managePgDatabase.handler({
            action: "listMigrations",
            limit: 10,
            offset: 0,
          }),
        );

        expect(payload).toMatchObject({ success: true, data: { Total: 1 } });
        expect(nativeDb.listPGUserMigrations).toHaveBeenCalledWith(
          expect.objectContaining({ EnvId: "env-test", Limit: 10, Offset: 0 }),
        );
        expect(commonServiceCall).not.toHaveBeenCalled();
      });

      it("migrationDetail prefers native describePGUserMigration", async () => {
        const { server, tools } = createMockServer();
        registerPGDatabaseTools(server, { createClient: vi.fn() });
        const { nativeDb, commonServiceCall } = setupNativeMigrationMock();
        nativeDb.describePGUserMigration.mockResolvedValue({
          RequestId: "req-detail-native",
          Version: "20260701000000",
          Name: "init",
          Query: "SELECT 1",
        });

        const payload = buildToolPayload(
          await tools.managePgDatabase.handler({
            action: "migrationDetail",
            migrationVersion: "20260701000000",
          }),
        );

        expect(payload).toMatchObject({ success: true, data: { Name: "init" } });
        expect(nativeDb.describePGUserMigration).toHaveBeenCalledWith(
          expect.objectContaining({
            EnvId: "env-test",
            MigrationVersion: "20260701000000",
          }),
        );
        expect(commonServiceCall).not.toHaveBeenCalled();
      });

      it("planMigration prefers native list + preview over commonService", async () => {
        const { server, tools } = createMockServer();
        registerPGDatabaseTools(server, { createClient: vi.fn() });
        const { nativeDb, commonServiceCall } = setupNativeMigrationMock();
        nativeDb.listPGUserMigrations.mockResolvedValue({
          RequestId: "req-list-native",
          Migrations: [],
          Total: 0,
          LatestVersion: "",
        });
        nativeDb.previewPGUserMigrations.mockResolvedValue({
          RequestId: "req-preview-native",
          Pending: [{ Version: "20260720160000", Name: "create_test_table", Status: "pending" }],
          Applied: null,
          Conflicts: [],
          Executable: true,
        });

        const payload = buildToolPayload(
          await tools.managePgDatabase.handler({
            action: "planMigration",
            migrationName: "create_test_table",
            migrationVersion: "20260720160000",
            sql: "CREATE TABLE public.test(id int)",
          }),
        );

        expect(payload).toMatchObject({ success: true, data: { executable: true } });
        expect(nativeDb.previewPGUserMigrations).toHaveBeenCalledWith(
          expect.objectContaining({
            EnvId: "env-test",
            Migrations: expect.arrayContaining([
              expect.objectContaining({ Version: "20260720160000" }),
            ]),
          }),
        );
        expect(commonServiceCall).not.toHaveBeenCalled();
      });

      it("applyMigration runs the full native chain (list→preview→push→task→verify)", async () => {
        const { server, tools } = createMockServer();
        registerPGDatabaseTools(server, { createClient: vi.fn() });
        const { nativeDb, commonServiceCall } = setupNativeMigrationMock();

        nativeDb.listPGUserMigrations.mockImplementation(async (options: { Offset?: number }) => {
          // Hydrate page: one remote migration; verify call after Push returns it plus pending.
          const remote = [{ Version: "20260701000000", Name: "init" }];
          const pushed = nativeDb.pushPGUserMigrations.mock.calls.length > 0;
          return pushed
            ? {
                RequestId: "req-list-verify-native",
                Migrations: [
                  ...remote,
                  { Version: "20260720160000", Name: "create_test_table" },
                ],
                Total: 2,
                LatestVersion: "20260720160000",
              }
            : {
                RequestId: "req-list-hydrate-native",
                Migrations: remote,
                Total: 1,
                LatestVersion: "20260701000000",
              };
        });
        nativeDb.previewPGUserMigrations.mockResolvedValue({
          RequestId: "req-preview-native",
          Pending: [],
          Applied: [],
          Conflicts: [],
          Executable: true,
        });
        nativeDb.pushPGUserMigrations.mockResolvedValue({
          RequestId: "req-apply-native",
          TaskId: "task-native-1",
        });
        nativeDb.describeTaskResult.mockResolvedValue({
          RequestId: "req-task-native",
          TaskId: "task-native-1",
          TaskType: "PGUserMigration",
          Status: "Succeed",
          Phase: "RunMigrations",
          Reason: "",
        });

        const payload = buildToolPayload(
          await tools.managePgDatabase.handler({
            action: "applyMigration",
            migrationName: "create_test_table",
            migrationVersion: "20260720160000",
            sql: "CREATE TABLE public.test(id int)",
            confirm: true,
          }),
        );

        expect(payload).toMatchObject({ success: true, data: { verified: true } });
        expect(nativeDb.pushPGUserMigrations).toHaveBeenCalledWith(
          expect.objectContaining({
            EnvId: "env-test",
            Migrations: [
              { Version: "20260701000000", Name: "init" },
              {
                Version: "20260720160000",
                Name: "create_test_table",
                Query: "CREATE TABLE public.test(id int)",
              },
            ],
          }),
        );
        expect(nativeDb.describePGUserMigration).not.toHaveBeenCalled();
        expect(nativeDb.describeTaskResult).toHaveBeenCalledWith(
          expect.objectContaining({ EnvId: "env-test", TaskId: "task-native-1" }),
        );
        expect(commonServiceCall).not.toHaveBeenCalled();
      });

      it("repairMigration prefers native repairPGUserMigrationHistory", async () => {
        const { server, tools } = createMockServer();
        registerPGDatabaseTools(server, { createClient: vi.fn() });
        const { nativeDb, commonServiceCall } = setupNativeMigrationMock();
        nativeDb.repairPGUserMigrationHistory.mockResolvedValue({
          RequestId: "req-repair-native",
        });

        const payload = buildToolPayload(
          await tools.managePgDatabase.handler({
            action: "repairMigration",
            migrationVersion: "20260526000000",
            migrationName: "test_init",
            repairStatus: "applied",
            repairReason: "recover history",
            sql: "SELECT 1",
          }),
        );

        expect(payload).toMatchObject({ success: true });
        expect(nativeDb.repairPGUserMigrationHistory).toHaveBeenCalledWith(
          expect.objectContaining({
            EnvId: "env-test",
            MigrationVersion: "20260526000000",
            Name: "test_init",
            Status: "applied",
            Reason: "recover history",
            Query: "SELECT 1",
          }),
        );
        expect(commonServiceCall).not.toHaveBeenCalled();
      });

      it("falls back to commonService when database lacks native methods", async () => {
        const { server, tools } = createMockServer();
        registerPGDatabaseTools(server, { createClient: vi.fn() });
        setupMigrationMock();
        mockCommonServiceCall.mockResolvedValue({
          RequestId: "req-list-fallback",
          Migrations: [],
          Total: 0,
          LatestVersion: "",
        });

        // manager has no `database` (older runtime shape) — commonService path is used.
        const payload = buildToolPayload(
          await tools.managePgDatabase.handler({ action: "listMigrations" }),
        );

        expect(payload).toMatchObject({ success: true, data: { Total: 0 } });
        expect(mockCommonServiceCall).toHaveBeenCalledWith(
          expect.objectContaining({ Action: "ListPGUserMigrations" }),
        );
      });
    });
  });
});

describe("PG realtime tool", () => {
  beforeEach(() => {
    mockGetCloudBaseManager.mockReset();
    mockCommonServiceCall.mockReset();
    mockQueryEnvRuntimeBackends.mockReset();
    mockQueryEnvRuntimeBackends.mockResolvedValue(provisionedSnapshot());
  });

  it("exposes the realtime actions on managePgDatabase instead of a separate tool", () => {
    const { server, tools } = createMockServer();
    registerPGDatabaseTools(server);

    expect(typeof tools.managePgDatabase?.handler).toBe("function");
    expect(tools.managePgRealtime).toBeUndefined();
  });

  it("modify without confirm reads settings but never writes", async () => {
    const { server, tools } = createMockServer();
    registerPGDatabaseTools(server);
    const describeSettings = vi.fn(async () => ({
      Suspend: false,
      MaxEventsPerSecond: 100,
    }));
    const modifySettings = vi.fn();
    mockGetCloudBaseManager.mockResolvedValue({
      database: {
        describePGRealtimeSettings: describeSettings,
        modifyPGRealtimeSettings: modifySettings,
      },
    });

    const payload = buildToolPayload(
      await tools.managePgDatabase.handler({
        action: "modifyRealtime",
        maxEventsPerSecond: 200,
      }),
    );

    expect(payload).toMatchObject({
      success: false,
      errorCode: "REALTIME_CONFIRM_REQUIRED",
    });
    expect(modifySettings).not.toHaveBeenCalled();
    expect(describeSettings).toHaveBeenCalledTimes(1);
  });

  it("modify sends explicit false and 0 instead of dropping them", async () => {
    const { server, tools } = createMockServer();
    registerPGDatabaseTools(server);
    const modifySettings = vi.fn(async () => ({ RequestId: "req-1" }));
    mockGetCloudBaseManager.mockResolvedValue({
      database: { modifyPGRealtimeSettings: modifySettings },
    });

    const payload = buildToolPayload(
      await tools.managePgDatabase.handler({
        action: "modifyRealtime",
        confirm: true,
        suspend: false,
        maxEventsPerSecond: 0,
      }),
    );

    expect(payload).toMatchObject({ success: true });
    expect(modifySettings).toHaveBeenCalledWith({
      EnvId: "env-test",
      Suspend: false,
      MaxEventsPerSecond: 0,
    });
  });

  it("describe returns settings without suggesting a write action", async () => {
    const { server, tools } = createMockServer();
    registerPGDatabaseTools(server);
    mockGetCloudBaseManager.mockResolvedValue({
      database: {
        describePGRealtimeSettings: vi.fn(async () => ({
          Suspend: false,
          MaxConcurrentUsers: 500,
          RequestId: "req-desc",
        })),
      },
    });

    const payload = buildToolPayload(
      await tools.managePgDatabase.handler({ action: "describeRealtime" }),
    );

    expect(payload).toMatchObject({ success: true, data: { envId: "env-test" } });
    expect(payload.data.settings).toMatchObject({ Suspend: false, MaxConcurrentUsers: 500 });
    // 只读结果不能直接推出一次开通调用。
    expect(payload.nextActions ?? []).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ action: "enableRealtime" })]),
    );
  });

  it("modify without any setting reports noChanges instead of calling the API", async () => {
    const { server, tools } = createMockServer();
    registerPGDatabaseTools(server);
    const modifySettings = vi.fn();
    mockGetCloudBaseManager.mockResolvedValue({
      database: { modifyPGRealtimeSettings: modifySettings },
    });

    const payload = buildToolPayload(
      await tools.managePgDatabase.handler({ action: "modifyRealtime", confirm: true }),
    );

    expect(payload).toMatchObject({ success: false, errorCode: "REALTIME_NO_CHANGES" });
    expect(modifySettings).not.toHaveBeenCalled();
  });

  it("confirm-required result never carries confirm=true in suggested args", async () => {
    const { server, tools } = createMockServer();
    registerPGDatabaseTools(server);
    mockGetCloudBaseManager.mockResolvedValue({
      database: {
        describePGRealtimeSettings: vi.fn(async () => ({ Suspend: false })),
        modifyPGRealtimeSettings: vi.fn(),
      },
    });

    const payload = buildToolPayload(
      await tools.managePgDatabase.handler({ action: "modifyRealtime", suspend: true }),
    );

    expect(payload.errorCode).toBe("REALTIME_CONFIRM_REQUIRED");
    for (const action of payload.nextActions ?? []) {
      expect(action.suggested_args?.confirm).toBeUndefined();
    }
  });

  it("enable goes through ModifyPGRealtimeSettings with Suspend=false", async () => {
    const { server, tools } = createMockServer();
    registerPGDatabaseTools(server);
    const modifySettings = vi.fn(async () => ({ RequestId: "req-enable" }));
    mockGetCloudBaseManager.mockResolvedValue({
      database: { modifyPGRealtimeSettings: modifySettings },
    });

    const payload = buildToolPayload(
      await tools.managePgDatabase.handler({ action: "enableRealtime" }),
    );

    expect(payload).toMatchObject({ success: true, data: { requestId: "req-enable" } });
    expect(payload.data.enabled).toBeUndefined();
    expect(modifySettings).toHaveBeenCalledWith({ EnvId: "env-test", Suspend: false });
  });

  it("enable falls back to the ModifyPGRealtimeSettings action when database is missing", async () => {
    const { server, tools } = createMockServer();
    registerPGDatabaseTools(server);
    // 旧运行时：没有 database 命名空间，只有 commonService。
    mockGetCloudBaseManager.mockResolvedValue({
      commonService: vi.fn(() => ({ call: mockCommonServiceCall })),
    });
    mockCommonServiceCall.mockResolvedValue({ RequestId: "req-fallback" });

    const payload = buildToolPayload(
      await tools.managePgDatabase.handler({ action: "enableRealtime" }),
    );

    expect(payload).toMatchObject({ success: true, data: { requestId: "req-fallback" } });
    expect(mockCommonServiceCall).toHaveBeenCalledWith({
      Action: "ModifyPGRealtimeSettings",
      Param: { EnvId: "env-test", Suspend: false },
    });
  });

  it("classifies a failure on an unprovisioned environment as PG_NOT_PROVISIONED", async () => {
    const { server, tools } = createMockServer();
    registerPGDatabaseTools(server);
    mockQueryEnvRuntimeBackends.mockResolvedValue(unprovisionedSnapshot());
    mockGetCloudBaseManager.mockResolvedValue({
      database: {
        describePGRealtimeSettings: vi.fn(async () => {
          throw new Error("FailedOperation.PGConnectError");
        }),
      },
    });

    const payload = buildToolPayload(
      await tools.managePgDatabase.handler({ action: "describeRealtime" }),
    );

    expect(payload).toMatchObject({ success: false, errorCode: "PG_NOT_PROVISIONED" });
  });

  it("keeps a provisioned environment failure as PG_REALTIME_FAILED", async () => {
    const { server, tools } = createMockServer();
    registerPGDatabaseTools(server);
    mockGetCloudBaseManager.mockResolvedValue({
      database: {
        describePGRealtimeSettings: vi.fn(async () => {
          throw new Error("ModifyPGRealtimeSettings not supported");
        }),
      },
    });

    const payload = buildToolPayload(
      await tools.managePgDatabase.handler({ action: "describeRealtime" }),
    );

    expect(payload).toMatchObject({ success: false, errorCode: "PG_REALTIME_FAILED" });
  });
});
