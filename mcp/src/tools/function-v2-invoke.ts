import { createHash, createHmac } from "node:crypto";
import { t } from "../i18n/index.js";
import { getGatewayBaseUrl } from "../utils/site-map.js";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const hmac = (key: string | Buffer, value: string) =>
  createHmac("sha256", key).update(value).digest();

export async function invokeFunctionV2(options: {
  envId: string;
  site?: string;
  functionName: string;
  params?: Record<string, unknown>;
  credential: { secretId: string; secretKey: string; token?: string };
}) {
  const { envId, site, functionName, params, credential } = options;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(envId)) {
    throw new Error(t("functions.functionV2InvokeInvalidEnv"));
  }
  const url = new URL(getGatewayBaseUrl(envId, site));
  url.pathname = `/v1/functions/${encodeURIComponent(functionName)}`;
  const body = JSON.stringify(params ?? {});
  const timestamp = Math.floor(Date.now() / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const scope = `${date}/tcb/tc3_request`;
  const signedHeaders = "content-type;host;x-tc-action";
  const canonical = `POST\n${url.pathname}\n\ncontent-type:application/json\nhost:${url.host}\nx-tc-action:\n\n${signedHeaders}\n${sha256(body)}`;
  const signingKey = hmac(hmac(hmac(`TC3${credential.secretKey}`, date), "tcb"), "tc3_request");
  const signature = hmac(signingKey, `TC3-HMAC-SHA256\n${timestamp}\n${scope}\n${sha256(canonical)}`).toString("hex");
  let authorization = `TC3-HMAC-SHA256 Credential=${credential.secretId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}, Timestamp=${timestamp}`;
  if (credential.token) authorization += `, Token=${credential.token}`;

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { Authorization: authorization, "Content-Type": "application/json" },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    });
  } catch (error) {
    if (
      error instanceof Error &&
      (error.name === "TimeoutError" || error.name === "AbortError")
    ) {
      throw new Error(
        t("functions.functionV2InvokeTimeout", { functionName, seconds: 60 }),
      );
    }
    throw error;
  }
  const text = await response.text();
  let payload: unknown = text;
  try {
    payload = JSON.parse(text);
  } catch {
    // Non-JSON responses retain the original text.
  }
  const data = payload !== null && typeof payload === "object"
    ? payload as Record<string, unknown>
    : {};
  const functionRequestId =
    response.headers.get("x-cloudbase-request-id") ??
    response.headers.get("x-tc-requestid") ??
    response.headers.get("x-tcb-request-id") ??
    response.headers.get("x-request-id") ??
    data.requestId ??
    data.RequestId;
  const requestId =
    response.headers.get("x-request-id") ??
    response.headers.get("x-cloudbase-request-id") ??
    functionRequestId;
  if (!response.ok) {
    throw new Error(t("functions.functionV2InvokeFailed", {
      status: response.status,
      detail: String(data.message ?? data.msg ?? (text.slice(0, 500) || "-")),
      requestId: String(functionRequestId ?? requestId ?? "-"),
    }));
  }
  const result = "result" in data ? data.result : payload;
  return {
    RequestId: requestId,
    FunctionRequestId: functionRequestId ?? requestId,
    InvokeResult: 0,
    RetMsg: typeof result === "string" ? result : JSON.stringify(result),
    ErrMsg: "",
    Log: "",
    Duration: null,
    MemUsage: null,
    BillDuration: null,
  };
}
