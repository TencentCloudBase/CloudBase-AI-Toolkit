import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockRegisterEnvTools,
  mockRegisterDatabaseTools,
  mockRegisterSqlDatabaseTools,
  mockRegisterPgDatabaseTools,
  mockRegisterPgStorageTools,
  mockRegisterDataModelTools,
  mockRegisterFunctionTools,
  mockRegisterHostingTools,
  mockRegisterRagTools,
  mockRegisterSetupTools,
  mockRegisterStorageTools,
  mockRegisterCapiTools,
  mockRegisterCloudRunTools,
  mockRegisterGatewayTools,
  mockRegisterAppAuthTools,
  mockRegisterPermissionTools,
  mockRegisterLogTools,
  mockRegisterAppTools,
  mockRegisterMsgPushTools,
  mockRegisterFeedbackTools,
  mockResolveSiteAndRegion,
  mockQueryEnvRuntimeBackends,
} = vi.hoisted(() => ({
  mockRegisterEnvTools: vi.fn(),
  mockRegisterDatabaseTools: vi.fn(),
  mockRegisterSqlDatabaseTools: vi.fn(),
  mockRegisterPgDatabaseTools: vi.fn(),
  mockRegisterPgStorageTools: vi.fn(),
  mockRegisterDataModelTools: vi.fn(),
  mockRegisterFunctionTools: vi.fn(),
  mockRegisterHostingTools: vi.fn(),
  mockRegisterRagTools: vi.fn(),
  mockRegisterSetupTools: vi.fn(),
  mockRegisterStorageTools: vi.fn(),
  mockRegisterCapiTools: vi.fn(),
  mockRegisterCloudRunTools: vi.fn(),
  mockRegisterGatewayTools: vi.fn(),
  mockRegisterAppAuthTools: vi.fn(),
  mockRegisterPermissionTools: vi.fn(),
  mockRegisterLogTools: vi.fn(),
  mockRegisterAppTools: vi.fn(),
  mockRegisterMsgPushTools: vi.fn(),
  mockRegisterFeedbackTools: vi.fn(),
  mockResolveSiteAndRegion: vi.fn(() => ({ site: "domestic", region: "ap-shanghai" })),
  mockQueryEnvRuntimeBackends: vi.fn(),
}));

vi.mock("./tools/env.js", () => ({
  registerEnvTools: mockRegisterEnvTools,
  queryEnvRuntimeBackends: mockQueryEnvRuntimeBackends,
}));
vi.mock("./tools/databaseNoSQL.js", () => ({ registerDatabaseTools: mockRegisterDatabaseTools }));
vi.mock("./tools/databaseSQL.js", () => ({ registerSQLDatabaseTools: mockRegisterSqlDatabaseTools }));
vi.mock("./tools/databasePG.js", () => ({ registerPGDatabaseTools: mockRegisterPgDatabaseTools }));
vi.mock("./tools/storagePG.js", () => ({ registerPGStorageTools: mockRegisterPgStorageTools }));
vi.mock("./tools/dataModel.js", () => ({ registerDataModelTools: mockRegisterDataModelTools }));
vi.mock("./tools/functions.js", () => ({ registerFunctionTools: mockRegisterFunctionTools }));
vi.mock("./tools/hosting.js", () => ({ registerHostingTools: mockRegisterHostingTools }));
vi.mock("./tools/rag.js", () => ({ registerRagTools: mockRegisterRagTools }));
vi.mock("./tools/setup.js", () => ({ registerSetupTools: mockRegisterSetupTools }));
vi.mock("./tools/storage.js", () => ({ registerStorageTools: mockRegisterStorageTools }));
vi.mock("./tools/capi.js", () => ({ registerCapiTools: mockRegisterCapiTools }));
vi.mock("./tools/cloudrun.js", () => ({ registerCloudRunTools: mockRegisterCloudRunTools }));
vi.mock("./tools/gateway.js", () => ({ registerGatewayTools: mockRegisterGatewayTools }));
vi.mock("./tools/app-auth.js", () => ({ registerAppAuthTools: mockRegisterAppAuthTools }));
vi.mock("./tools/permissions.js", () => ({ registerPermissionTools: mockRegisterPermissionTools }));
vi.mock("./tools/logs.js", () => ({ registerLogTools: mockRegisterLogTools }));
vi.mock("./tools/apps.js", () => ({ registerAppTools: mockRegisterAppTools }));
vi.mock("./tools/msg-push.js", () => ({ registerMsgPushTools: mockRegisterMsgPushTools }));
vi.mock("./tools/feedback.js", () => ({ registerFeedbackTools: mockRegisterFeedbackTools }));
vi.mock("./utils/tool-wrapper.js", () => ({
  wrapServerWithTelemetry: vi.fn(),
  applyCategoryAnnotationMeta: (config: unknown) => config,
}));
vi.mock("./utils/cloud-mode.js", () => ({
  enableCloudMode: vi.fn(),
  setCloudMode: vi.fn(),
  runWithCloudMode: (_enabled: boolean | undefined, fn: () => unknown) => fn(),
  isCloudMode: vi.fn(() => false),
}));
// 只替掉需要打桩的解析链，其余导出（SITE_REGION_MAP / SITE_IDS / getConsoleDevUrl …）保留真实实现。
// 整块替换会让被测模块新增任何一次对 site-map 的导出引用都直接崩在 mock 上，而不是崩在被测逻辑上。
vi.mock("./utils/site-map.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./utils/site-map.js")>();
  return { ...actual, resolveSiteAndRegion: mockResolveSiteAndRegion };
});
vi.mock("@modelcontextprotocol/sdk/types.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@modelcontextprotocol/sdk/types.js")>();
  return {
    ...actual,
    SetLevelRequestSchema: actual.SetLevelRequestSchema ?? {},
  };
});

describe("server plugin registration", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env.npm_package_version = "0.0.0-test";
    delete process.env.CLOUDBASE_MCP_PLUGINS_ENABLED;
    delete process.env.CLOUDBASE_MCP_PLUGINS_DISABLED;
    delete process.env.CLOUDBASE_MCP_NARROW_BY_ENV_TYPE;
    mockResolveSiteAndRegion.mockReturnValue({ site: "domestic", region: "ap-shanghai" });
  });

  it("should register default plugins", async () => {
    const { createCloudBaseMcpServer } = await import("./server.js");

    await createCloudBaseMcpServer({ enableTelemetry: false });

    expect(mockRegisterAppAuthTools).toHaveBeenCalledTimes(1);
    expect(mockRegisterPermissionTools).toHaveBeenCalledTimes(1);
    expect(mockRegisterLogTools).toHaveBeenCalledTimes(1);
    expect(mockRegisterAppTools).toHaveBeenCalledTimes(1);
    expect(mockRegisterPgDatabaseTools).toHaveBeenCalledTimes(1);
    expect(mockRegisterPgStorageTools).toHaveBeenCalledTimes(1);
    expect(mockRegisterSqlDatabaseTools).toHaveBeenCalledTimes(1);
    expect(mockRegisterFeedbackTools).toHaveBeenCalledTimes(1);
  });

  it("should allow MySQL tools to be explicitly enabled with PG plugins", async () => {
    const { createCloudBaseMcpServer } = await import("./server.js");

    await createCloudBaseMcpServer({
      enableTelemetry: false,
      pluginsEnabled: ["database", "pg_database", "pg_storage", "mysql_database"],
    });

    expect(mockRegisterPgDatabaseTools).toHaveBeenCalledTimes(1);
    expect(mockRegisterPgStorageTools).toHaveBeenCalledTimes(1);
    expect(mockRegisterSqlDatabaseTools).toHaveBeenCalledTimes(1);
  });

  it("should support legacy plugin aliases", async () => {
    const { createCloudBaseMcpServer } = await import("./server.js");

    await createCloudBaseMcpServer({
      enableTelemetry: false,
      pluginsEnabled: ["access-control", "security-rules", "secret-rules", "app-auth", "apps"],
    });

    expect(mockRegisterPermissionTools).toHaveBeenCalledTimes(1);
    expect(mockRegisterAppAuthTools).toHaveBeenCalledTimes(1);
    expect(mockRegisterAppTools).toHaveBeenCalledTimes(1);
  });

  it("should register NoSQL database tools for domestic site even with ap-singapore region", async () => {
    mockResolveSiteAndRegion.mockReturnValue({ site: "domestic", region: "ap-singapore" });

    const { createCloudBaseMcpServer } = await import("./server.js");
    await createCloudBaseMcpServer({
      enableTelemetry: false,
      pluginsEnabled: ["database"],
    });

    expect(mockRegisterDatabaseTools).toHaveBeenCalledTimes(1);
    expect(mockRegisterDataModelTools).toHaveBeenCalledTimes(1);
  });

  it("should skip NoSQL database tools for intl site", async () => {
    mockResolveSiteAndRegion.mockReturnValue({ site: "intl", region: "ap-singapore" });

    const { createCloudBaseMcpServer } = await import("./server.js");
    await createCloudBaseMcpServer({
      enableTelemetry: false,
      pluginsEnabled: ["database"],
    });

    expect(mockRegisterDatabaseTools).not.toHaveBeenCalled();
    expect(mockRegisterDataModelTools).toHaveBeenCalledTimes(1);
  });

  it("should skip NoSQL tools for database-nosql plugin on intl site", async () => {
    mockResolveSiteAndRegion.mockReturnValue({ site: "intl", region: "ap-singapore" });

    const { createCloudBaseMcpServer } = await import("./server.js");
    await createCloudBaseMcpServer({
      enableTelemetry: false,
      pluginsEnabled: ["database-nosql"],
    });

    expect(mockRegisterDatabaseTools).not.toHaveBeenCalled();
  });

  it("should NOT register msg-push tools by default (opt-in plugin)", async () => {
    const { createCloudBaseMcpServer } = await import("./server.js");

    await createCloudBaseMcpServer({ enableTelemetry: false });

    expect(mockRegisterMsgPushTools).not.toHaveBeenCalled();
  });

  it("should register msg-push tools when explicitly enabled", async () => {
    const { createCloudBaseMcpServer } = await import("./server.js");

    await createCloudBaseMcpServer({
      enableTelemetry: false,
      pluginsEnabled: ["msg-push"],
    });

    expect(mockRegisterMsgPushTools).toHaveBeenCalledTimes(1);
  });

  it("should register NoSQL and data-model as separate default plugins", async () => {
    const { createCloudBaseMcpServer } = await import("./server.js");

    const server = await createCloudBaseMcpServer({ enableTelemetry: false });

    expect(mockRegisterDatabaseTools).toHaveBeenCalledTimes(1);
    expect(mockRegisterDataModelTools).toHaveBeenCalledTimes(1);
    expect(server.enabledPlugins).toContain("database-nosql");
    expect(server.enabledPlugins).toContain("data-model");
    expect(server.enabledPlugins).not.toContain("database");
  });

  it("should disable only data-model tools with CLOUDBASE_MCP_PLUGINS_DISABLED=data-model", async () => {
    process.env.CLOUDBASE_MCP_PLUGINS_DISABLED = "data-model";
    const { createCloudBaseMcpServer } = await import("./server.js");

    const server = await createCloudBaseMcpServer({ enableTelemetry: false });

    expect(mockRegisterDataModelTools).not.toHaveBeenCalled();
    expect(mockRegisterDatabaseTools).toHaveBeenCalledTimes(1);
    expect(mockRegisterFunctionTools).toHaveBeenCalledTimes(1);
    expect(mockRegisterStorageTools).toHaveBeenCalledTimes(1);
    expect(server.enabledPlugins).not.toContain("data-model");
    expect(server.enabledPlugins).toContain("database-nosql");
  });

  it("should keep legacy composite database plugin name for enabled and disabled lists", async () => {
    const { createCloudBaseMcpServer } = await import("./server.js");

    const disabled = await createCloudBaseMcpServer({
      enableTelemetry: false,
      pluginsEnabled: ["env", "database", "storage"],
      pluginsDisabled: ["database"],
    });
    expect(mockRegisterDatabaseTools).not.toHaveBeenCalled();
    expect(mockRegisterDataModelTools).not.toHaveBeenCalled();
    expect(mockRegisterStorageTools).toHaveBeenCalledTimes(1);
    expect(disabled.enabledPlugins).toEqual(["env", "storage"]);

    await createCloudBaseMcpServer({
      enableTelemetry: false,
      pluginsEnabled: ["database"],
    });
    expect(mockRegisterDatabaseTools).toHaveBeenCalledTimes(1);
    expect(mockRegisterDataModelTools).toHaveBeenCalledTimes(1);
  });

  it("should not narrow tools by environment type unless explicitly enabled", async () => {
    mockQueryEnvRuntimeBackends.mockResolvedValue({
      envId: "env-test",
      runtimeMode: "postgresql",
      runtimeBackends: { postgresql: true, nosql: false, mysql: false },
    });
    const { createCloudBaseMcpServer } = await import("./server.js");

    await createCloudBaseMcpServer({
      enableTelemetry: false,
      cloudBaseOptions: { envId: "env-test", secretId: "sid", secretKey: "skey" },
    });

    expect(mockQueryEnvRuntimeBackends).not.toHaveBeenCalled();
    expect(mockRegisterSqlDatabaseTools).toHaveBeenCalledTimes(1);
    expect(mockRegisterStorageTools).toHaveBeenCalledTimes(1);
  });

  it("should drop mysql_database and storage plugins on PG when narrowing is explicitly enabled", async () => {
    mockQueryEnvRuntimeBackends.mockResolvedValue({
      envId: "env-test",
      runtimeMode: "postgresql",
      runtimeBackends: { postgresql: true, nosql: false, mysql: false },
    });
    const { createCloudBaseMcpServer } = await import("./server.js");

    const server = await createCloudBaseMcpServer({
      enableTelemetry: false,
      narrowByEnvType: true,
      cloudBaseOptions: { envId: "env-test", secretId: "sid", secretKey: "skey" },
    });

    expect(mockQueryEnvRuntimeBackends).toHaveBeenCalledTimes(1);
    expect(mockRegisterSqlDatabaseTools).not.toHaveBeenCalled();
    expect(mockRegisterStorageTools).not.toHaveBeenCalled();
    expect(mockRegisterPgDatabaseTools).toHaveBeenCalledTimes(1);
    expect(mockRegisterDatabaseTools).toHaveBeenCalledTimes(1);
    expect(server.enabledPlugins).not.toContain("mysql_database");
    expect(server.enabledPlugins).not.toContain("storage");
  });

  it("should keep the full tool surface on classic environments when narrowing is enabled", async () => {
    mockQueryEnvRuntimeBackends.mockResolvedValue({
      envId: "env-test",
      runtimeMode: "nosql",
      runtimeBackends: { postgresql: false, nosql: true, mysql: false },
    });
    process.env.CLOUDBASE_MCP_NARROW_BY_ENV_TYPE = "true";
    const { createCloudBaseMcpServer } = await import("./server.js");

    const server = await createCloudBaseMcpServer({
      enableTelemetry: false,
      cloudBaseOptions: { envId: "env-test", secretId: "sid", secretKey: "skey" },
    });

    expect(mockQueryEnvRuntimeBackends).toHaveBeenCalledTimes(1);
    expect(mockRegisterSqlDatabaseTools).toHaveBeenCalledTimes(1);
    expect(mockRegisterStorageTools).toHaveBeenCalledTimes(1);
    expect(server.enabledPlugins).toContain("mysql_database");
    expect(server.enabledPlugins).toContain("storage");
  });

  it("should keep MySQL tools on PG when a MySQL instance is also provisioned", async () => {
    mockQueryEnvRuntimeBackends.mockResolvedValue({
      envId: "env-test",
      runtimeMode: "postgresql",
      runtimeBackends: { postgresql: true, nosql: false, mysql: true },
    });
    const { createCloudBaseMcpServer } = await import("./server.js");

    const server = await createCloudBaseMcpServer({
      enableTelemetry: false,
      narrowByEnvType: true,
      cloudBaseOptions: { envId: "env-test", secretId: "sid", secretKey: "skey" },
    });

    expect(mockRegisterSqlDatabaseTools).toHaveBeenCalledTimes(1);
    expect(mockRegisterStorageTools).not.toHaveBeenCalled();
    expect(server.enabledPlugins).toContain("mysql_database");
    expect(server.enabledPlugins).not.toContain("storage");
  });

  it("should drop an explicitly enabled database-sql plugin on PG when narrowing is enabled", async () => {
    mockQueryEnvRuntimeBackends.mockResolvedValue({
      envId: "env-test",
      runtimeMode: "postgresql",
      runtimeBackends: { postgresql: true, nosql: false, mysql: false },
    });
    const { createCloudBaseMcpServer } = await import("./server.js");

    const server = await createCloudBaseMcpServer({
      enableTelemetry: false,
      narrowByEnvType: true,
      pluginsEnabled: ["pg_database", "database-sql"],
      cloudBaseOptions: { envId: "env-test", secretId: "sid", secretKey: "skey" },
    });

    expect(mockRegisterSqlDatabaseTools).not.toHaveBeenCalled();
    expect(server.enabledPlugins).toEqual(["pg_database"]);
  });

  it("should fail open when environment type cannot be read during narrowing", async () => {
    mockQueryEnvRuntimeBackends.mockRejectedValue(new Error("env info unavailable"));
    const { createCloudBaseMcpServer } = await import("./server.js");

    await createCloudBaseMcpServer({
      enableTelemetry: false,
      narrowByEnvType: true,
      cloudBaseOptions: { envId: "env-test", secretId: "sid", secretKey: "skey" },
    });

    expect(mockRegisterSqlDatabaseTools).toHaveBeenCalledTimes(1);
    expect(mockRegisterStorageTools).toHaveBeenCalledTimes(1);
  });

  it("snapshots the host's declared env as boundEnvId", async () => {
    // Call sites copy these options and override envId to target another
    // environment; the credential boundary must not move with them.
    const { createCloudBaseMcpServer } = await import("./server.js");

    const server = await createCloudBaseMcpServer({
      enableTelemetry: false,
      cloudBaseOptions: {
        envId: "env-hosted",
        credentialScope: "env",
        secretId: "sid",
        secretKey: "skey",
      },
    });

    expect(server.cloudBaseOptions?.envId).toBe("env-hosted");
    expect(server.cloudBaseOptions?.boundEnvId).toBe("env-hosted");
  });
});
