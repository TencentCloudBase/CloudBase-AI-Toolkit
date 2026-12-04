import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { getEnvId } from "../../src/cloudbase-manager.js";
import { createCloudBaseMcpServer } from "../../src/server.js";
import { registerAgentTools } from "../../src/tools/agents.js";
import { buildSafeChildEnv, validateAndNormalizePath } from "../../src/tools/cloudrun.js";
import { registerDeployTools } from "../../src/tools/deploy.js";
import { registerPGDatabaseTools } from "../../src/tools/databasePG.js";
import { shouldRegisterTool } from "../../src/utils/cloud-mode.js";
import { withRequestedEnvId } from "../../src/utils/env-binding.js";
import { isLocalOnlyCapability } from "../../src/utils/runtime-capabilities.js";

const ENV_KEYS = ["CLOUDBASE_MCP_CLOUD_MODE", "MCP_CLOUD_MODE", "CLOUDBASE_ENV_ID"] as const;
const ORIGINAL_ARGV = [...process.argv];

afterEach(() => {
  process.argv = [...ORIGINAL_ARGV];
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
});

function enableCloudMode(): void {
  process.env.CLOUDBASE_MCP_CLOUD_MODE = "true";
}

describe("cloud-mode isolation", () => {
  it("prefers the per-call envId over the process default", async () => {
    enableCloudMode();
    process.env.CLOUDBASE_ENV_ID = "env-server-default";
    const options = { envId: "env-server-default", secretId: "sid", secretKey: "key" };

    const resolved = await withRequestedEnvId("env-req-override", () => getEnvId(options));

    expect(resolved).toBe("env-req-override");
    expect(options.envId).toBe("env-server-default");
    expect(process.env.CLOUDBASE_ENV_ID).toBe("env-server-default");
  });

  it("does not register manageAgents in cloud mode and blocks the handler", async () => {
    expect(isLocalOnlyCapability("manageAgents", "createAgent", "local")).toBe(false);
    expect(isLocalOnlyCapability("manageAgents", "createAgent", "cloud")).toBe(true);
    expect(shouldRegisterTool("manageAgents")).toBe(true);

    enableCloudMode();
    expect(shouldRegisterTool("manageAgents")).toBe(false);

    const tools: Record<string, (args: any) => Promise<any>> = {};
    registerAgentTools({
      cloudBaseOptions: {},
      registerTool: (_name: string, _meta: unknown, handler: (args: any) => Promise<any>) => {
        tools[_name] = handler;
      },
    } as any);

    const result = await tools.manageAgents({ action: "createAgent", name: "demo" });
    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(false);
    expect(payload.message).toContain("manageAgents");
    expect(payload.data.code).toBe("CLOUD_MODE_UNSUPPORTED_ACTION");
  });

  it("blocks only the local filesystem actions of managePgDatabase", async () => {
    expect(isLocalOnlyCapability("managePgDatabase", "execute", "cloud")).toBe(false);
    expect(isLocalOnlyCapability("managePgDatabase", "applyMigration", "cloud")).toBe(true);
    expect(isLocalOnlyCapability("managePgDatabase", "fetchMigration", "cloud")).toBe(true);
    expect(isLocalOnlyCapability("managePgDatabase", "applyMigration", "local")).toBe(false);

    enableCloudMode();
    const tools: Record<string, (args: any) => Promise<any>> = {};
    registerPGDatabaseTools({
      cloudBaseOptions: { envId: "env-test" },
      registerTool: (name: string, _meta: unknown, handler: (args: any) => Promise<any>) => {
        tools[name] = handler;
      },
    } as any);

    for (const action of ["applyMigration", "fetchMigration"] as const) {
      const result = await tools.managePgDatabase({ action, confirm: true, sql: "select 1", migrationName: "init" });
      const payload = JSON.parse(result.content[0].text);
      expect(payload.success, action).toBe(false);
      expect(payload.errorCode, action).toBe("CLOUD_MODE_UNSUPPORTED_ACTION");
    }
  });

  it("forwards MCP extra through the server registerTool wrapper", async () => {
    const server = await createCloudBaseMcpServer({
      enableTelemetry: false,
      pluginsEnabled: ["env"],
    });
    let seen: { requestId?: unknown; signal?: unknown; authInfo?: unknown } | undefined;
    server.registerTool(
      "echoExtra",
      {
        description: "Echo request extra for the isolation test",
        inputSchema: { ping: z.string().optional() },
      },
      async (_args, extra) => {
        seen = extra;
        return { content: [{ type: "text", text: "ok" }] };
      },
    );

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "extra-propagation", version: "0.0.1" });
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      await client.callTool({ name: "echoExtra", arguments: { ping: "1" } });
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }

    expect(seen && Object.prototype.hasOwnProperty.call(seen, "requestId")).toBe(true);
    expect(seen).toHaveProperty("signal");
  });
});

describe("cloudrun subprocess and path boundaries", () => {
  it("rejects usrmerge aliases of system directories", () => {
    for (const target of ["/bin", "/sbin", "/usr/bin", "/usr/sbin", "/lib", "/usr/lib"]) {
      expect(() => validateAndNormalizePath(target), target).toThrow(/not a project directory|不是项目目录/);
    }
    expect(validateAndNormalizePath("/usr/local/cloudrun-allowed-project")).toBe(
      path.resolve("/usr/local/cloudrun-allowed-project"),
    );
  });

  it("strips host secrets and rejects loader injection", () => {
    const childEnv = buildSafeChildEnv(
      {
        PATH: "/usr/bin",
        HOME: "/home/user",
        NODE_OPTIONS: "--require /tmp/pwn.js",
        AWS_SECRET_ACCESS_KEY: "host-secret",
        CLOUDBASE_API_KEY: "host-key",
        GITHUB_TOKEN: "ghp_host",
      },
      { MY_FLAG: "1" },
      { PORT: "3000" },
    );

    expect(childEnv).toMatchObject({ PATH: "/usr/bin", HOME: "/home/user", MY_FLAG: "1", PORT: "3000" });
    expect(childEnv.NODE_OPTIONS).toBeUndefined();
    expect(childEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(childEnv.CLOUDBASE_API_KEY).toBeUndefined();
    expect(childEnv.GITHUB_TOKEN).toBeUndefined();
    expect(() => buildSafeChildEnv({}, { NODE_OPTIONS: "--inspect" }, {})).toThrow(/NODE_OPTIONS/);
    expect(() => buildSafeChildEnv({}, { LD_PRELOAD: "/tmp/lib.so" }, {})).toThrow(/LD_PRELOAD/);
    expect(() => buildSafeChildEnv({}, { AWS_SECRET_ACCESS_KEY: "user" }, {})).toThrow(/AWS_SECRET_ACCESS_KEY/);
  });
});

describe("deployPlan does not execute JavaScript config", () => {
  it("rejects cloudbaserc.js before the module is loaded", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-plan-static-"));
    const marker = `__CB_DEPLOY_PLAN_${process.pid}__`;
    fs.writeFileSync(
      path.join(dir, "cloudbaserc.js"),
      `globalThis[${JSON.stringify(marker)}] = true; module.exports = { version: "2.1", envId: "pwned" };\n`,
    );

    const tools: Record<string, (args: any) => Promise<any>> = {};
    registerDeployTools({
      cloudBaseOptions: {},
      registerTool: (name: string, _meta: unknown, handler: (args: any) => Promise<any>) => {
        tools[name] = handler;
      },
    } as any);

    try {
      const result = await tools.deployPlan({ cwd: dir });
      const payload = JSON.parse(result.content[0].text);
      expect(payload.success).toBe(false);
      expect(payload.errorCode).toBe("CONFIG_INVALID");
      expect(payload.message).toContain("cloudbaserc.js");
      expect((globalThis as Record<string, unknown>)[marker]).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      delete (globalThis as Record<string, unknown>)[marker];
    }
  });
});
