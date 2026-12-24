import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createCloudBaseMcpServer } from "../server.js";
import {
  getInstanceLang,
  runWithInstanceLang,
  setInstanceLang,
  t,
} from "../i18n/index.js";
import {
  getCloudModeStatus,
  isCloudMode,
  runWithCloudMode,
  setCloudMode,
} from "./cloud-mode.js";

const ENV_KEYS = ["CLOUDBASE_MCP_CLOUD_MODE", "MCP_CLOUD_MODE", "TCB_LANG"] as const;

afterEach(() => {
  setCloudMode(undefined);
  setInstanceLang("zh");
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
});

describe("single-process multi-instance MCP context isolation", () => {
  it("isolates cloudMode and lang across interleaved async tasks via AsyncLocalStorage", async () => {
    const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    const [cloudEn, localZh] = await Promise.all([
      runWithCloudMode(true, () =>
        runWithInstanceLang("en", async () => {
          await delay(15);
          return {
            cloudMode: isCloudMode(),
            status: getCloudModeStatus(),
            lang: getInstanceLang(),
            text: t("functions.deployStatus.cloudMode", { action: "getFunctionDeployStatus" }),
          };
        }),
      ),
      runWithCloudMode(undefined, () =>
        runWithInstanceLang("zh", async () => {
          await delay(5);
          return {
            cloudMode: isCloudMode(),
            status: getCloudModeStatus(),
            lang: getInstanceLang(),
            text: t("functions.deployStatus.cloudMode", { action: "getFunctionDeployStatus" }),
          };
        }),
      ),
    ]);

    expect(cloudEn.cloudMode).toBe(true);
    expect(cloudEn.status).toEqual({ enabled: true, source: "SERVER_OPTION" });
    expect(cloudEn.lang).toBe("en");
    expect(cloudEn.text).toContain("is unavailable in cloud mode");

    expect(localZh.cloudMode).toBe(false);
    expect(localZh.status).toEqual({ enabled: false, source: null });
    expect(localZh.lang).toBe("zh");
    expect(localZh.text).toContain("在 cloud mode 下不可用");
  });

  it("keeps cloudMode and output lang isolated across concurrent MCP server instances in one process", async () => {
    const cloudEnServer = await createCloudBaseMcpServer({
      cloudMode: true,
      lang: "en",
      enableTelemetry: false,
      pluginsEnabled: ["functions", "storage"],
      cloudBaseOptions: { envId: "env-cloud-en" },
    });

    // Creating a second server with local mode + zh in the SAME process must NOT
    // clobber the first server's cloudMode or output language.
    const localZhServer = await createCloudBaseMcpServer({
      cloudMode: false,
      lang: "zh",
      enableTelemetry: false,
      pluginsEnabled: ["functions", "storage"],
      cloudBaseOptions: { envId: "env-local-zh" },
    });

    const [cloudClientTransport, cloudServerTransport] = InMemoryTransport.createLinkedPair();
    const [localClientTransport, localServerTransport] = InMemoryTransport.createLinkedPair();
    const cloudClient = new Client({ name: "cloud-en-client", version: "0.0.1" });
    const localClient = new Client({ name: "local-zh-client", version: "0.0.1" });

    try {
      await Promise.all([
        cloudEnServer.connect(cloudServerTransport),
        cloudClient.connect(cloudClientTransport),
        localZhServer.connect(localServerTransport),
        localClient.connect(localClientTransport),
      ]);

      // Verify tool registration isolation (cloud server omits manageStorage, local keeps it)
      const [cloudTools, localTools] = await Promise.all([
        cloudClient.listTools(),
        localClient.listTools(),
      ]);
      expect(cloudTools.tools.map((tool) => tool.name)).not.toContain("manageStorage");
      expect(localTools.tools.map((tool) => tool.name)).toContain("manageStorage");

      // Invoke queryFunctions(getFunctionDeployStatus) concurrently on both servers:
      // - cloudEnServer must still observe isCloudMode() === true and respond in English
      // - localZhServer must observe isCloudMode() === false and respond in Chinese
      const [cloudResp, localResp] = await Promise.all([
        cloudClient.callTool({
          name: "queryFunctions",
          arguments: { action: "getFunctionDeployStatus", taskId: "missing-task-1" },
        }),
        localClient.callTool({
          name: "queryFunctions",
          arguments: { action: "getFunctionDeployStatus", taskId: "missing-task-2" },
        }),
      ]);

      const cloudPayload = JSON.parse((cloudResp.content as Array<{ text: string }>)[0].text);
      const localPayload = JSON.parse((localResp.content as Array<{ text: string }>)[0].text);

      expect(cloudPayload.data?.cloudMode).toBe(true);
      expect(cloudPayload.message).toContain("is unavailable in cloud mode");

      expect(localPayload.data?.cloudMode).toBeUndefined();
      expect(localPayload.message).toContain("未找到");
    } finally {
      await Promise.allSettled([
        cloudClient.close(),
        localClient.close(),
        cloudEnServer.close(),
        localZhServer.close(),
      ]);
    }
  });
});
