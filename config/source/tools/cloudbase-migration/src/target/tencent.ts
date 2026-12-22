import { createHash, createHmac } from 'node:crypto';

export interface TencentCloudClientOptions {
  secretId: string;
  secretKey: string;
  region: string;
  endpoint?: string;
}

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

/** 按腾讯云 API 3.0 的 TC3-HMAC-SHA256 规范签名一次 POST 请求。 */
export function signTc3Request(options: {
  secretId: string;
  secretKey: string;
  service: string;
  host: string;
  action: string;
  version: string;
  region: string;
  payload: string;
  timestamp?: number;
}): Record<string, string> {
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const contentType = 'application/json; charset=utf-8';
  const canonicalRequest = [
    'POST',
    '/',
    '',
    `content-type:${contentType}\nhost:${options.host}\n`,
    'content-type;host',
    sha256Hex(options.payload),
  ].join('\n');
  const credentialScope = `${date}/${options.service}/tc3_request`;
  const stringToSign = [
    'TC3-HMAC-SHA256',
    String(timestamp),
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');
  const secretDate = hmac(`TC3${options.secretKey}`, date);
  const secretService = hmac(secretDate, options.service);
  const secretSigning = hmac(secretService, 'tc3_request');
  const signature = createHmac('sha256', secretSigning).update(stringToSign).digest('hex');
  return {
    Authorization: `TC3-HMAC-SHA256 Credential=${options.secretId}/${credentialScope}, SignedHeaders=content-type;host, Signature=${signature}`,
    'Content-Type': contentType,
    Host: options.host,
    'X-TC-Action': options.action,
    'X-TC-Version': options.version,
    'X-TC-Timestamp': String(timestamp),
    'X-TC-Region': options.region,
  };
}

export async function callTencentApi<T = Record<string, unknown>>(
  options: TencentCloudClientOptions & {
    /** 云产品服务名，默认 tcb */
    service?: string;
    action: string;
    version?: string;
    payload: Record<string, unknown>;
  },
): Promise<T> {
  const service = options.service ?? 'tcb';
  const host = options.endpoint ?? `${service}.tencentcloudapi.com`;
  const body = JSON.stringify(options.payload);
  const headers = signTc3Request({
    secretId: options.secretId,
    secretKey: options.secretKey,
    service,
    host,
    action: options.action,
    version: options.version ?? '2018-06-08',
    region: options.region,
    payload: body,
  });
  const response = await fetch(`https://${host}/`, { method: 'POST', headers, body, signal: AbortSignal.timeout(60_000) });
  const json = (await response.json()) as { Response?: { Error?: { Code?: string; Message?: string } } & T };
  const resp = json.Response;
  if (!resp) {
    throw new Error(`腾讯云 API ${options.action} 返回空响应（HTTP ${response.status}）`);
  }
  if (resp.Error) {
    const err = new Error(`${resp.Error.Code}: ${resp.Error.Message}`) as Error & { code?: string };
    err.code = resp.Error.Code;
    throw err;
  }
  return resp as T;
}
