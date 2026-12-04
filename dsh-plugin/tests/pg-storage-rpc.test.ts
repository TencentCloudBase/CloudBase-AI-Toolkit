import { afterEach, describe, expect, it, vi } from "vitest";
import { createRemoteCloudBaseData } from "../src/client/lib/typert.js";
import { createCloudBaseDataService } from "../src/server/data-service.js";
import type { CloudBaseMcpBridge } from "../src/server/mcp-client.js";
import { buildCloudBaseTypertContribution } from "../src/server/remote-service.js";
import { pgStorageGatewayBaseUrl } from "../src/server/pg-gateway-url.js";
import {
  DEPLOY_PREVIEW_REFERRER_POLICY,
  DEPLOY_PREVIEW_SANDBOX,
  isSafeHttpUrl,
} from "../src/client/lib/safe-url.js";

describe("pg storage gateway url", () => {
  const previous = process.env.TCB_SITE;

  afterEach(() => {
    if (previous === undefined) delete process.env.TCB_SITE;
    else process.env.TCB_SITE = previous;
  });

  it("uses the domestic host unless the site is intl", () => {
    delete process.env.TCB_SITE;
    expect(pgStorageGatewayBaseUrl("env-1")).toBe("https://env-1.api.tcloudbasegateway.com");
    expect(pgStorageGatewayBaseUrl("env-1", "intl")).toBe(
      "https://env-1.api.intl.tcloudbasegateway.com",
    );
  });
});

describe("pg storage RPC bucket", () => {
  it("declares bucket on the storage RPC manifest", () => {
    const byMethod = new Map(
      buildCloudBaseTypertContribution().invocations.map((item) => [
        item.method,
        item.parameters.map((param) => param.name),
      ]),
    );
    expect(byMethod.get("listStorage")).toEqual(["path", "bucket"]);
    expect(byMethod.get("storageUrl")).toEqual(["cloudPath", "bucket"]);
    expect(byMethod.get("getStorageSecurityRules")).toEqual(["bucket"]);
    expect(byMethod.get("setStorageSecurityRules")).toEqual(["aclTag", "rule", "bucket"]);
  });

  it("forwards bucket from the client bridge", async () => {
    const calls: Array<{ endpoint: string; args: Record<string, unknown> }> = [];
    const data = createRemoteCloudBaseData({
      connection: {
        rpc: {
          call: async (_channel: string, endpoint: string, payload: { args?: Record<string, unknown> }) => {
            calls.push({ endpoint, args: payload.args ?? {} });
            if (endpoint.endsWith("storageUrl")) return { ok: true, value: { url: "https://signed", expiresInSec: 60 } };
            if (endpoint.endsWith("getStorageSecurityRules")) return { ok: true, value: { aclTag: "PRIVATE" } };
            return { ok: true, value: [] };
          },
        },
      },
    } as never);
    await data!.listStorage("docs", { bucket: "avatars" });
    await data!.storageUrl("a/b.txt", { bucket: "avatars" });
    await data!.getStorageSecurityRules!("avatars");
    await data!.setStorageSecurityRules!({ aclTag: "PRIVATE", rule: "true", bucket: "avatars" });
    expect(calls.map((call) => call.args)).toEqual([
      { path: "docs", bucket: "avatars" },
      { cloudPath: "a/b.txt", bucket: "avatars" },
      { bucket: "avatars" },
      { aclTag: "PRIVATE", rule: "true", bucket: "avatars" },
    ]);
  });

  it("queries the selected bucket and signs against the intl gateway", async () => {
    process.env.TCB_SITE = "intl";
    const fetchMock = vi.fn(async (url: string) => ({
      ok: true,
      json: async () => ({ url: "https://signed.example/file" }),
      text: async () => "",
    }));
    vi.stubGlobal("fetch", fetchMock);
    const capiCalls: Array<{ action: string; params: Record<string, unknown> }> = [];
    const bridge = {
      async callTool(name: string, args: Record<string, unknown>) {
        if (name === "auth") {
          return { current_env_id: "env-1", auth_status: "READY", access_token: "tok" };
        }
        if (name === "callCloudApi") {
          const action = String(args.action);
          const params = (args.params ?? {}) as Record<string, unknown>;
          capiCalls.push({ action, params });
          if (action === "DescribeEnvs") {
            return { EnvList: [{ EnvId: "env-1", RuntimeMode: "postgresql" }] };
          }
          if (action === "ExecutePGSql") {
            return {
              Columns: ["name", "metadata", "created_at", "updated_at"],
              Rows: [JSON.stringify(["docs/a.txt", { size: 4 }, "2026-01-01", "2026-01-02"])],
            };
          }
          return {};
        }
        throw new Error(`unexpected ${name}`);
      },
      async listTools() {
        return ["callCloudApi", "auth"];
      },
      dispose() {},
    } as unknown as CloudBaseMcpBridge;
    try {
      const data = createCloudBaseDataService(bridge);
      const listed = await data.listStorage("docs", { bucket: "avatars" });
      expect(listed.some((item) => item.cloudPath === "docs/a.txt")).toBe(true);
      const sql = String(capiCalls.find((call) => call.action === "ExecutePGSql")?.params.Sql);
      expect(sql).toContain("bucket_id = 'avatars'");
      const signed = await data.storageUrl("a/b.txt", { bucket: "avatars" });
      expect(signed.url).toBe("https://signed.example/file");
      expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
        "https://env-1.api.intl.tcloudbasegateway.com/v1/storages/object/sign/avatars/a/b.txt",
      );
    } finally {
      vi.unstubAllGlobals();
      delete process.env.TCB_SITE;
    }
  });
});

describe("deploy preview url guard", () => {
  it("allows only http(s) and keeps the iframe sandbox tight", () => {
    expect(isSafeHttpUrl("https://demo.tcloudbaseapp.com")).toBe(true);
    expect(isSafeHttpUrl("http://127.0.0.1:8080/preview")).toBe(true);
    expect(isSafeHttpUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeHttpUrl("data:text/html,hi")).toBe(false);
    expect(isSafeHttpUrl("")).toBe(false);
    expect(DEPLOY_PREVIEW_SANDBOX).toBe("allow-scripts allow-forms allow-popups");
    expect(DEPLOY_PREVIEW_SANDBOX).not.toContain("allow-same-origin");
    expect(DEPLOY_PREVIEW_REFERRER_POLICY).toBe("no-referrer");
  });
});
