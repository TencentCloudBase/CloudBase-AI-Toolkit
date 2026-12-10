import { describe, expect, it, vi } from "vitest";

const { mockGetCloudBaseManager, mockGetEnvId } = vi.hoisted(() => ({
  mockGetCloudBaseManager: vi.fn(),
  mockGetEnvId: vi.fn(),
}));

vi.mock("../cloudbase-manager.js", () => ({
  getCloudBaseManager: mockGetCloudBaseManager,
  getEnvId: mockGetEnvId,
}));

type RegisteredTool = { handler: (args: any) => Promise<any> };

async function createCloudRunTools(cloudBaseOptions: Record<string, unknown>) {
  const tools: Record<string, RegisteredTool> = {};
  const server: any = {
    cloudBaseOptions,
    ide: "CodeBuddy",
    server: { sendLoggingMessage: vi.fn() },
    registerTool: vi.fn((name: string, _meta: any, handler: (args: any) => Promise<any>) => {
      tools[name] = { handler };
    }),
  };
  const { registerCloudRunTools } = await import("./cloudrun.js");
  registerCloudRunTools(server);
  return tools;
}

function makeManager() {
  return {
    commonService: vi.fn(() => ({ call: vi.fn().mockResolvedValue({}) })),
    cloudrun: { getDeployRecords: vi.fn().mockResolvedValue({ DeployRecords: [] }) },
  };
}

describe("queryCloudRun envId argument", () => {
  // `envId` as a tool argument goes straight into the request body and never
  // rebuilds the manager, so the construction guard cannot see it.
  it("rejects an envId outside the credential boundary before the request", async () => {
    const manager = makeManager();
    mockGetCloudBaseManager.mockResolvedValue(manager);
    mockGetEnvId.mockResolvedValue("env-pinned");

    const tools = await createCloudRunTools({
      credentialScope: "env",
      boundEnvId: "env-pinned",
    });

    await expect(
      tools.queryCloudRun.handler({
        action: "getManageTask",
        serverName: "svc-a",
        envId: "env-other",
      }),
    ).rejects.toMatchObject({
      name: "ToolPayloadError",
      payload: expect.objectContaining({
        code: "CREDENTIAL_SCOPE_LIMITED",
        bound_env_id: "env-pinned",
        requested_env_id: "env-other",
      }),
    });
    expect(manager.commonService).not.toHaveBeenCalled();
  });

  it("lets an envId inside the boundary through to the request", async () => {
    const manager = makeManager();
    mockGetCloudBaseManager.mockResolvedValue(manager);
    mockGetEnvId.mockResolvedValue("env-pinned");

    const tools = await createCloudRunTools({
      credentialScope: "env",
      boundEnvId: "env-pinned",
    });

    const res = await tools.queryCloudRun.handler({
      action: "getManageTask",
      serverName: "svc-a",
      envId: "env-pinned",
    });

    expect(JSON.parse(res.content[0].text)).toMatchObject({
      success: true,
      data: { envId: "env-pinned", serverName: "svc-a" },
    });
  });
});
