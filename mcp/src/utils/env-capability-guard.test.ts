import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtendedMcpServer } from "../server.js";

const { mockGetCloudBaseManager, mockGetEnvInfo } = vi.hoisted(() => ({
  mockGetCloudBaseManager: vi.fn(),
  mockGetEnvInfo: vi.fn(),
}));

vi.mock("../cloudbase-manager.js", () => ({
  getCloudBaseManager: mockGetCloudBaseManager,
}));

import {
  TOOL_ENV_REQUIREMENTS,
  __resetEnvCapabilityCacheForTests,
  clearEnvCapabilityCache,
  guardEnvCapability,
} from "./env-capability-guard.js";

function createServer(envId = "env-test"): ExtendedMcpServer {
  return {
    cloudBaseOptions: { envId, region: "ap-shanghai" },
    logger: vi.fn(),
  } as unknown as ExtendedMcpServer;
}

function mockEnvInfo(envInfo: Record<string, unknown>) {
  mockGetEnvInfo.mockResolvedValue({ EnvInfo: envInfo });
}

function parseResult(result: any) {
  return JSON.parse(result.content[0].text);
}

describe("guardEnvCapability", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetEnvCapabilityCacheForTests();
    mockGetCloudBaseManager.mockResolvedValue({
      env: { getEnvInfo: mockGetEnvInfo },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    __resetEnvCapabilityCacheForTests();
  });

  it("allows queryPgDatabase on a PostgreSQL environment", async () => {
    mockEnvInfo({ profile: { schemaVersion: 1, postgres: { enabled: true } } });

    const decision = await guardEnvCapability(createServer(), {
      toolName: "queryPgDatabase",
      args: { action: "objects" },
    });

    expect(decision.intercept).toBe(false);
  });

  it("blocks queryMysqlDatabase on a PostgreSQL environment with a PG replacement", async () => {
    mockEnvInfo({ profile: { schemaVersion: 1, postgres: { enabled: true } } });

    const decision = await guardEnvCapability(createServer(), {
      toolName: "queryMysqlDatabase",
      args: { action: "runQuery" },
    });

    expect(decision.intercept).toBe(true);
    if (!decision.intercept) return;
    const payload = parseResult(decision.result);
    expect(decision.result.isError).toBe(true);
    expect(payload).toMatchObject({
      success: false,
      errorCode: "CAPABILITY_UNAVAILABLE",
      nextActions: [
        {
          tool: "queryPgDatabase",
          action: "sql",
        },
      ],
    });
    expect(payload.nextActions[0].params).toBeUndefined();
  });

  it("blocks managePgDatabase on a non-PostgreSQL environment with a MySQL replacement", async () => {
    mockEnvInfo({ PostgreSQL: [] });

    const decision = await guardEnvCapability(createServer(), {
      toolName: "managePgDatabase",
      args: { action: "execute" },
    });

    expect(decision.intercept).toBe(true);
    if (!decision.intercept) return;
    const payload = parseResult(decision.result);
    expect(payload.errorCode).toBe("CAPABILITY_UNAVAILABLE");
    expect(payload.nextActions[0]).toMatchObject({
      tool: "manageMysqlDatabase",
      action: "runStatement",
    });
    expect(payload.data.replacementCanCompleteTask).toBe(true);
  });

  it("reads the legacy PostgreSQL signal when profile is absent", async () => {
    mockEnvInfo({ PostgreSQL: [{ InstanceName: "pg-1" }] });

    const decision = await guardEnvCapability(createServer(), {
      toolName: "manageMysqlDatabase",
      args: { action: "runStatement" },
    });

    expect(decision.intercept).toBe(true);
  });

  it("blocks a write tool when the environment type is unknown", async () => {
    mockGetEnvInfo.mockRejectedValue(new Error("network down"));

    const decision = await guardEnvCapability(createServer(), {
      toolName: "manageStorage",
      args: { action: "upload", cloudPath: "a.txt" },
    });

    expect(decision.intercept).toBe(true);
    if (!decision.intercept) return;
    const payload = parseResult(decision.result);
    expect(payload.errorCode).toBe("ENV_TYPE_UNKNOWN");
    expect(decision.result.isError).toBe(true);
  });

  it("allows a read tool with a warning when the environment type is unknown", async () => {
    mockGetEnvInfo.mockRejectedValue(new Error("network down"));

    const decision = await guardEnvCapability(createServer(), {
      toolName: "queryStorage",
      args: { action: "list", cloudPath: "/" },
    });

    expect(decision.intercept).toBe(false);
    if (!decision.intercept) {
      expect(decision.warning).toContain("queryStorage");
    }
  });

  it("marks the PG storage write replacement as non-equivalent and says to use SDK or console", async () => {
    mockEnvInfo({ profile: { schemaVersion: 1, postgres: { enabled: true } } });

    const decision = await guardEnvCapability(createServer(), {
      toolName: "manageStorage",
      args: { action: "upload", cloudPath: "a.txt" },
    });

    expect(decision.intercept).toBe(true);
    if (!decision.intercept) return;
    const payload = parseResult(decision.result);
    expect(payload.nextActions[0]).toMatchObject({
      tool: "queryPgStorage",
      action: "uploadPlan",
    });
    expect(payload.data.replacementCanCompleteTask).toBe(false);
    expect(payload.message).toContain("SDK 或控制台");
  });

  it("blocks queryStorage on a PostgreSQL environment", async () => {
    mockEnvInfo({ profile: { schemaVersion: 1, postgres: { enabled: true } } });

    const decision = await guardEnvCapability(createServer(), {
      toolName: "queryStorage",
      args: { action: "list", cloudPath: "/" },
    });

    expect(decision.intercept).toBe(true);
    if (!decision.intercept) return;
    expect(parseResult(decision.result).nextActions[0]).toMatchObject({
      tool: "queryPgStorage",
      action: "buckets",
    });
  });

  it("blocks queryPgStorage on a non-PostgreSQL environment", async () => {
    mockEnvInfo({ PostgreSQL: [] });

    const decision = await guardEnvCapability(createServer("env-classic"), {
      toolName: "queryPgStorage",
      args: { action: "buckets" },
    });

    expect(decision.intercept).toBe(true);
    if (!decision.intercept) return;
    expect(parseResult(decision.result).nextActions[0]).toMatchObject({
      tool: "queryStorage",
      action: "list",
    });
  });

  it("caches a successful probe for 60 seconds", async () => {
    mockEnvInfo({ profile: { schemaVersion: 1, postgres: { enabled: true } } });
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);

    await guardEnvCapability(createServer(), { toolName: "queryPgDatabase", args: {} });
    now.mockReturnValue(1_000_000 + 59_000);
    await guardEnvCapability(createServer(), { toolName: "queryPgDatabase", args: {} });
    expect(mockGetEnvInfo).toHaveBeenCalledTimes(1);

    now.mockReturnValue(1_000_000 + 61_000);
    await guardEnvCapability(createServer(), { toolName: "queryPgDatabase", args: {} });
    expect(mockGetEnvInfo).toHaveBeenCalledTimes(2);
  });

  it("does not cache a failed probe", async () => {
    mockGetEnvInfo
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValue({
        EnvInfo: { profile: { schemaVersion: 1, postgres: { enabled: true } } },
      });

    const first = await guardEnvCapability(createServer("env-flaky"), {
      toolName: "queryPgDatabase",
      args: {},
    });
    expect(first.intercept).toBe(false);
    if (!first.intercept) {
      expect(first.warning).toBeDefined();
    }

    const second = await guardEnvCapability(createServer("env-flaky"), {
      toolName: "queryMysqlDatabase",
      args: {},
    });
    expect(second.intercept).toBe(true);
    expect(mockGetEnvInfo).toHaveBeenCalledTimes(2);
  });

  it("clears the cache after an environment change", async () => {
    mockEnvInfo({ PostgreSQL: [{ InstanceName: "pg-1" }] });

    await guardEnvCapability(createServer("env-clear"), {
      toolName: "queryPgDatabase",
      args: {},
    });
    clearEnvCapabilityCache("env-clear");
    await guardEnvCapability(createServer("env-clear"), {
      toolName: "queryPgDatabase",
      args: {},
    });

    expect(mockGetEnvInfo).toHaveBeenCalledTimes(2);
  });

  it("covers every environment-dependent tool with a requirement", () => {
    const toolNames = [
      "manageMysqlDatabase",
      "managePgDatabase",
      "manageStorage",
      "queryMysqlDatabase",
      "queryPgDatabase",
      "queryPgStorage",
      "queryStorage",
    ];
    expect(Object.keys(TOOL_ENV_REQUIREMENTS).sort()).toEqual(toolNames.sort());

    const registered = new Set(toolNames);
    for (const requirement of Object.values(TOOL_ENV_REQUIREMENTS)) {
      if (requirement.replacement) {
        expect(registered.has(requirement.replacement.tool)).toBe(true);
      }
    }
  });

  it("never requires an environment probe when no envId is configured", async () => {
    const server = { cloudBaseOptions: {}, logger: vi.fn() } as unknown as ExtendedMcpServer;

    const decision = await guardEnvCapability(server, {
      toolName: "manageStorage",
      args: {},
    });

    expect(decision.intercept).toBe(false);
    expect(mockGetCloudBaseManager).not.toHaveBeenCalled();
  });
});
