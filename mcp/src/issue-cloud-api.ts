import { getInstanceLang } from "./i18n/index.js";

interface CloudServiceLike {
  timeout: number;
  url: string;
  action: string;
  data: Record<string, unknown>;
  payload?: Record<string, unknown>;
  token?: string;
  version: string;
  cloudBaseContext: { proxy?: string; region?: string };
  request(action: string, data?: Record<string, unknown>): Promise<unknown>;
  requestWithSign(): Promise<unknown>;
  getRequestSign(timestamp: number): string;
}

// Deep require mirrors manager-node internals; webpack bundles manager-node into
// dist/index.cjs and dist/cli.cjs so the published CLI needs no external install.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { CloudService } = require("@cloudbase/manager-node/lib/utils/cloud-api-request.js") as {
  CloudService: new (context: unknown, service: string, version: string) => CloudServiceLike;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { fetch: httpFetch } = require("@cloudbase/manager-node/lib/utils/http-request.js") as {
  fetch: (url: string, config: Record<string, unknown>, proxy?: string | null) => Promise<unknown>;
};

const TCB_VERSION = "2018-06-08";
const REQUEST_TIMEOUT_MS = 10000;

/**
 * Calls Advisor read-only APIs with X-TC-Language matching the MCP instance language.
 * Language is carried in the X-TC-Language HTTP header (Cloud API rejects a body Language field).
 */
export async function callIssueCloudApi(
  app: { currentEnvironment(): { cloudBaseContext: unknown } },
  action: string,
  param: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const context = app.currentEnvironment().cloudBaseContext;
  const svc = new CloudService(context, "tcb", TCB_VERSION);
  svc.timeout = REQUEST_TIMEOUT_MS;
  const language = getInstanceLang() === "en" ? "en-US" : "zh-CN";

  svc.requestWithSign = async () => {
    svc.payload = svc.data;
    const timestamp = Math.floor(Date.now() / 1000);
    const headers: Record<string, string> = {
      Host: new URL(svc.url).host,
      "X-TC-Action": svc.action,
      "X-TC-Region":
        process.env.TCB_REGION || svc.cloudBaseContext.region || process.env.TENCENTCLOUD_REGION || "ap-shanghai",
      "X-TC-Timestamp": String(timestamp),
      "X-TC-Version": svc.version,
      "X-TC-Language": language,
      "Content-Type": "application/json",
    };
    if (svc.token) headers["X-TC-Token"] = svc.token;
    headers.Authorization = svc.getRequestSign(timestamp);
    return httpFetch(
      svc.url,
      { method: "POST", timeout: svc.timeout, headers, body: JSON.stringify(svc.data || {}) },
      svc.cloudBaseContext.proxy || process.env.http_proxy || null,
    );
  };

  return (await svc.request(action, param)) as Record<string, unknown>;
}
