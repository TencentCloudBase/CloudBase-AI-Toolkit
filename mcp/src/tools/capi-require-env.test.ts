import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtendedMcpServer } from "../server.js";
import { registerCapiTools } from "./capi.js";

const { mockGetCloudBaseManager, mockCall } = vi.hoisted(() => ({
  mockGetCloudBaseManager: vi.fn(),
  mockCall: vi.fn(),
}));

vi.mock("../cloudbase-manager.js", () => ({
  getCloudBaseManager: mockGetCloudBaseManager,
  logCloudBaseResult: vi.fn(),
}));

function register() {
  const tools: Record<string, { handler: (args: Record<string, unknown>) => Promise<unknown> }> = {};
  const server = {
    cloudBaseOptions: { secretId: "sid", secretKey: "skey", token: "tok" },
    logger: vi.fn(),
    registerTool: vi.fn((name: string, _meta: unknown, handler: (args: Record<string, unknown>) => Promise<unknown>) => {
      tools[name] = { handler };
    }),
  } as unknown as ExtendedMcpServer;
  registerCapiTools(server);
  return tools;
}

describe("callCloudApi requireEnvId", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCall.mockResolvedValue({ EnvList: [] });
    mockGetCloudBaseManager.mockResolvedValue({
      commonService: () => ({ call: mockCall }),
    });
  });

  it("calls the unbound manager when DescribeEnvs has no env id", async () => {
    const tools = register();
    await tools.callCloudApi.handler({
      service: "tcb",
      action: "DescribeEnvs",
      params: {},
    });
    expect(mockGetCloudBaseManager).toHaveBeenCalledWith({
      cloudBaseOptions: { secretId: "sid", secretKey: "skey", token: "tok" },
      requireEnvId: false,
    });
    expect(mockCall).toHaveBeenCalled();
  });

  it("keeps a region override together with requireEnvId false", async () => {
    const tools = register();
    await tools.callCloudApi.handler({
      service: "tcb",
      action: "CreateEnv",
      region: "ap-singapore",
      params: { Alias: "demo" },
    });
    expect(mockGetCloudBaseManager).toHaveBeenCalledWith({
      cloudBaseOptions: {
        secretId: "sid",
        secretKey: "skey",
        token: "tok",
        region: "ap-singapore",
      },
      requireEnvId: false,
    });
  });
});
