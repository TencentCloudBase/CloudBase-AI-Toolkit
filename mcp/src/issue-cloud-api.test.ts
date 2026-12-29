import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
import { runWithInstanceLang } from "./i18n/index.js";
import { callIssueCloudApi } from "./issue-cloud-api.js";
import { resolveErrorCode, resolveRequestId } from "./utils/error-guidance.js";

const requireFromPkg = createRequire(import.meta.url);
const { isCloudBaseError } = requireFromPkg("@cloudbase/manager-node/lib/error.js") as {
  isCloudBaseError: (value: unknown) => boolean;
};

interface CapturedRequest {
  url: string | undefined;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

async function startStubCloudApi(responseBody: unknown, status = 200): Promise<{
  baseUrl: string;
  requests: CapturedRequest[];
  close: () => Promise<void>;
}> {
  const requests: CapturedRequest[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      requests.push({
        url: req.url,
        headers: req.headers as Record<string, string | string[] | undefined>,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(responseBody));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function buildApp(overrides: Record<string, unknown> = {}) {
  return {
    currentEnvironment: () => ({
      cloudBaseContext: {
        secretId: "id-unit-test",
        secretKey: "key-unit-test",
        token: "token-unit-test",
        region: "ap-shanghai",
        isInternalEndpoint: () => false,
        getInternalEndpointRegion: () => "",
        ...overrides,
      },
    }),
  };
}

describe("callIssueCloudApi language transport", () => {
  const originalBaseUrl = process.env.TCB_BASE_URL;
  const servers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    if (originalBaseUrl === undefined) delete process.env.TCB_BASE_URL;
    else process.env.TCB_BASE_URL = originalBaseUrl;
    await Promise.all(servers.splice(0).map((close) => close()));
  });

  it("sends X-TC-Language header matching getInstanceLang and keeps body clean", async () => {
    const stub = await startStubCloudApi({ Response: { RequestId: "req-en", EnvIssueRules: [] } });
    servers.push(stub.close);
    process.env.TCB_BASE_URL = stub.baseUrl;

    const result = await runWithInstanceLang("en", () =>
      callIssueCloudApi(buildApp(), "DescribeEnvIssueRuleList", { EnvId: "env-1" }),
    );
    expect(result).toEqual({ RequestId: "req-en", EnvIssueRules: [] });
    expect(stub.requests).toHaveLength(1);
    const req = stub.requests[0];
    expect(req.headers["x-tc-language"]).toBe("en-US");
    expect(req.headers["x-tc-token"]).toBe("token-unit-test");
    expect(req.headers.authorization).toMatch(
      /^TC3-HMAC-SHA256 Credential=id-unit-test\/\d{4}-\d{2}-\d{2}\/tcb\/tc3_request, SignedHeaders=content-type;host, Signature=[a-f0-9]{64}$/,
    );
    expect(JSON.parse(req.body)).toEqual({ EnvId: "env-1" });
    expect(JSON.parse(req.body).Language).toBeUndefined();

    await runWithInstanceLang("zh", () =>
      callIssueCloudApi(buildApp(), "DescribeEnvIssueList", { EnvId: "env-1" }),
    );
    expect(stub.requests[1]?.headers["x-tc-language"]).toBe("zh-CN");
  });

  it("delegates to context.requestFn without HTTP fetch when injected", async () => {
    const stub = await startStubCloudApi({ Response: { RequestId: "unexpected" } });
    servers.push(stub.close);
    process.env.TCB_BASE_URL = stub.baseUrl;
    const calls: unknown[] = [];
    const requestFn = async (params: unknown) => {
      calls.push(params);
      return { RequestId: "req-fn" };
    };
    const result = await runWithInstanceLang("en", () =>
      callIssueCloudApi(buildApp({ requestFn }), "DescribeEnvIssueGroup", {
        EnvId: "env-1",
        GroupId: "pg.rls_disabled_public",
      }),
    );
    expect(result).toEqual({ RequestId: "req-fn" });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ action: "DescribeEnvIssueGroup", payload: { EnvId: "env-1", GroupId: "pg.rls_disabled_public" } });
    expect(stub.requests).toHaveLength(0);
  });

  it("wraps injected requestFn errors as CloudBaseError", async () => {
    const requestFn = async () => {
      throw new Error("upstream down");
    };
    let caught: unknown;
    try {
      await callIssueCloudApi(buildApp({ requestFn }), "DescribeEnvIssueList", { EnvId: "env-1" });
    } catch (error) {
      caught = error;
    }
    expect(isCloudBaseError(caught)).toBe(true);
    expect(caught).toMatchObject({ action: "DescribeEnvIssueList" });
  });

  it("propagates upstream ResourceNotFound with code and requestId for tool error mapping", async () => {
    const stub = await startStubCloudApi({
      Response: {
        Error: { Code: "ResourceNotFound", Message: "The issue group was not found." },
        RequestId: "req-404",
      },
    });
    servers.push(stub.close);
    process.env.TCB_BASE_URL = stub.baseUrl;
    let caught: unknown;
    try {
      await callIssueCloudApi(buildApp(), "DescribeEnvIssueGroup", { EnvId: "env-1", GroupId: "missing" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: "ResourceNotFound", requestId: "req-404", action: "DescribeEnvIssueGroup" });
    expect(isCloudBaseError(caught)).toBe(true);
    expect(resolveErrorCode(caught)).toBe("ResourceNotFound");
    expect(resolveRequestId(caught)).toBe("req-404");
  });
});
