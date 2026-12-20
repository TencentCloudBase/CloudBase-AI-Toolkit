/**
 * 环境级 Service 的一次调用绑定：宿主绑定一个环境、工具调用另带一个环境时，
 * SDK 在构造期读到的环境也必须是本次入参。
 *
 * 用真 `@cloudbase/manager-node`（只把出网换成 `requestFn`），因为要验的正是
 * `LogService` 构造时的 `environment.getEnvId()` 与 `FunctionService.getFunctionConfig()`
 * 读取 `lazyEnvironmentConfig.Functions[0].Namespace` 这两条构造期/环境信息链路。
 * `requestFn` 把请求里的 `EnvId` 原样回显到响应，断言因此能证明请求确实带了本次入参。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudApiRequestFn, CloudBaseOptions } from "./types.js";

type Call = { action: string; envId?: string };

const calls: Call[] = [];
const requestFn: CloudApiRequestFn = async ({ action, payload }) => {
  const envId = typeof payload?.EnvId === "string" ? payload.EnvId : undefined;
  calls.push({ action, envId });
  if (action === "DescribeEnvInfo") {
    return {
      EnvInfo: {
        EnvBaseInfo: {
          EnvId: envId,
          Functions: [{ Namespace: envId }],
          LogServices: [{ TopicId: `topic-${envId}` }],
          Storages: [],
          Databases: [],
        },
        UserInfo: {},
      },
    };
  }
  return {};
};

function hostOptions(overrides: Partial<CloudBaseOptions> = {}): CloudBaseOptions {
  return {
    envId: "env-bound-service",
    boundEnvId: "env-bound-service",
    credentialScope: "account",
    requestFn,
    ...overrides,
  };
}

beforeEach(() => {
  vi.resetModules();
  calls.length = 0;
  delete process.env.CLOUDBASE_MCP_CLOUD_MODE;
  delete process.env.MCP_CLOUD_MODE;
  delete process.env.CLOUDBASE_ENV_ID;
  delete process.env.CLOUDBASE_LOCAL_ENDPOINT;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("环境级 Service 按本次调用的环境构造", () => {
  it("宿主绑定 envA、调用带 envB：LogService 与 FunctionService 都读到 envB", async () => {
    const { getCloudBaseManager } = await import("./cloudbase-manager.js");
    const { withRequestedEnvId } = await import("./utils/env-binding.js");

    await withRequestedEnvId("env-per-call-service", async () => {
      const manager = await getCloudBaseManager({ cloudBaseOptions: hostOptions() });

      expect(manager.currentEnvironment().getEnvId()).toBe("env-per-call-service");
      expect((manager.log as unknown as { envId: string }).envId).toBe("env-per-call-service");

      await expect(manager.log.checkLogServiceEnabled()).resolves.toBe(true);

      await manager.currentEnvironment().lazyInit();
      expect(
        (manager.functions as unknown as { getFunctionConfig: () => { namespace: string } })
          .getFunctionConfig().namespace,
      ).toBe("env-per-call-service");
    });

    expect(
      calls.filter((c) => c.action === "DescribeEnvInfo").every((c) => c.envId === "env-per-call-service"),
    ).toBe(true);
    expect(calls.some((c) => c.action === "DescribeEnvInfo")).toBe(true);
  });

  it("没有本次入参时仍按宿主绑定环境构造", async () => {
    const { getCloudBaseManager } = await import("./cloudbase-manager.js");
    const { withRequestedEnvId } = await import("./utils/env-binding.js");

    await withRequestedEnvId(undefined, async () => {
      const manager = await getCloudBaseManager({ cloudBaseOptions: hostOptions() });
      expect((manager.log as unknown as { envId: string }).envId).toBe("env-bound-service");
      await expect(manager.log.checkLogServiceEnabled()).resolves.toBe(true);
    });

    expect(
      calls.filter((c) => c.action === "DescribeEnvInfo").every((c) => c.envId === "env-bound-service"),
    ).toBe(true);
  });

  it("环境级凭据下，跨环境入参在构造路径就被凭据边界拒绝", async () => {
    const { getCloudBaseManager } = await import("./cloudbase-manager.js");
    const { withRequestedEnvId } = await import("./utils/env-binding.js");

    await withRequestedEnvId("env-other-service", async () => {
      await expect(
        getCloudBaseManager({
          cloudBaseOptions: hostOptions({ credentialScope: "env" }),
        }),
      ).rejects.toMatchObject({ payload: { code: "CREDENTIAL_SCOPE_LIMITED" } });
    });
    expect(calls).toHaveLength(0);
  });

  it("环境级 Service 的写请求也带本次入参（createApiKey）", async () => {
    const { getCloudBaseManager } = await import("./cloudbase-manager.js");
    const { withRequestedEnvId } = await import("./utils/env-binding.js");

    await withRequestedEnvId("env-per-call-service", async () => {
      const manager = await getCloudBaseManager({ cloudBaseOptions: hostOptions() });
      await manager.env.createApiKey({ KeyType: "publish_key" });
    });

    const created = calls.find((c) => c.action === "CreateApiKey");
    expect(created?.envId).toBe("env-per-call-service");
  });

  it("没有本次入参时，createApiKey 仍用宿主绑定环境", async () => {
    const { getCloudBaseManager } = await import("./cloudbase-manager.js");
    const { withRequestedEnvId } = await import("./utils/env-binding.js");

    await withRequestedEnvId(undefined, async () => {
      const manager = await getCloudBaseManager({ cloudBaseOptions: hostOptions() });
      await manager.env.createApiKey({ KeyType: "publish_key" });
    });

    const created = calls.find((c) => c.action === "CreateApiKey");
    expect(created?.envId).toBe("env-bound-service");
  });
});
