import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtendedMcpServer } from "../server.js";

const { mockGetCloudBaseManager, mockGetEnvInfo, mockListDirectoryFiles } = vi.hoisted(
  () => ({
    mockGetCloudBaseManager: vi.fn(),
    mockGetEnvInfo: vi.fn(),
    mockListDirectoryFiles: vi.fn(),
  }),
);

vi.mock("../cloudbase-manager.js", () => ({
  getCloudBaseManager: mockGetCloudBaseManager,
  getEnvId: vi.fn().mockResolvedValue("env-test"),
}));

import { registerStorageTools } from "./storage.js";
import { __resetEnvCapabilityCacheForTests } from "../utils/env-capability-guard.js";

function createMockServer(envId = "env-test") {
  const tools: Record<string, { handler: (args: any) => Promise<any> }> = {};
  const server = {
    cloudBaseOptions: { envId, region: "ap-shanghai" },
    logger: vi.fn(),
    registerTool: vi.fn((name: string, _meta: any, handler: (args: any) => Promise<any>) => {
      tools[name] = { handler };
    }),
  } as unknown as ExtendedMcpServer;
  registerStorageTools(server);
  return { tools };
}

function parse(result: any) {
  return JSON.parse(result.content[0].text);
}

describe("classic storage capability guard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetEnvCapabilityCacheForTests();
    mockListDirectoryFiles.mockResolvedValue([]);
    mockGetCloudBaseManager.mockResolvedValue({
      env: { getEnvInfo: mockGetEnvInfo },
      storage: { listDirectoryFiles: mockListDirectoryFiles },
    });
  });

  it("blocks queryStorage on a PostgreSQL environment before touching classic storage", async () => {
    mockGetEnvInfo.mockResolvedValue({
      EnvInfo: { profile: { schemaVersion: 1, postgres: { enabled: true } } },
    });
    const { tools } = createMockServer();

    const result = await tools.queryStorage.handler({ action: "list", cloudPath: "/" });
    const payload = parse(result);

    expect(payload).toMatchObject({
      success: false,
      errorCode: "STORAGE_NOT_SUPPORTED",
      data: { recommendedTool: "queryPgStorage" },
      nextActions: [{ tool: "queryPgStorage", action: "buckets" }],
    });
    expect(mockListDirectoryFiles).not.toHaveBeenCalled();
  });

  it("blocks manageStorage on a PostgreSQL environment and says PG writes need SDK or console", async () => {
    mockGetEnvInfo.mockResolvedValue({
      EnvInfo: { profile: { schemaVersion: 1, postgres: { enabled: true } } },
    });
    const { tools } = createMockServer();

    const result = await tools.manageStorage.handler({
      action: "upload",
      localPath: "a.txt",
      cloudPath: "a.txt",
    });
    const payload = parse(result);

    expect(payload.success).toBe(false);
    expect(payload.errorCode).toBe("STORAGE_NOT_SUPPORTED");
    expect(payload.message).toContain("SDK 或控制台");
    expect(payload.nextActions[0]).toMatchObject({
      tool: "queryPgStorage",
      action: "uploadPlan",
    });
    expect(payload.data.replacementCanCompleteTask).toBe(false);
  });

  it("keeps queryStorage working on a classic environment", async () => {
    mockGetEnvInfo.mockResolvedValue({ EnvInfo: { PostgreSQL: [] } });
    const { tools } = createMockServer();

    const result = await tools.queryStorage.handler({ action: "list", cloudPath: "/" });
    const payload = parse(result);

    expect(payload.success).toBe(true);
    expect(mockListDirectoryFiles).toHaveBeenCalledWith("/");
  });
});
