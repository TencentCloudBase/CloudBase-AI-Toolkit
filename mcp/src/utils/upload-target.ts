/**
 * 两段式上传的安全边界。
 *
 * 这里只做「不接触目标主机」的字符串层判断：阶段 A 把服务端签发的上传地址
 * 交还调用方之前先过一遍，阶段 B 校验回执的形状与时效。MCP Server 不代发 PUT，
 * 也不解析 DNS —— 解析结果一旦被用来放宽白名单，DNS rebinding 就能绕过校验。
 * 上传过程是否被重定向到内网，由返回体里的 PUT 约束（禁跟随重定向）与调用方负责。
 */

import { isIP } from "node:net";

/**
 * 平台签发上传地址时允许的主机规则。
 *
 * 规则以 "." 开头时按域名后缀匹配，否则要求 host 完全相等。DescribeCloudBaseBuildService
 * 在国内站与国际站实际签发的都是 `cloudbaserun-code-cos.cloudbase.net`，用精确 host 收录，
 * 不放宽到整个 `cloudbase.net`（静态站点域可被租户注册）。`.myqcloud.com` 保留给仍走
 * COS 对象上传域的环境。新增规则前必须先用真实返回体做正向用例，不能为了让报错消失而放宽。
 */
export const DEFAULT_UPLOAD_HOST_RULES = [
  ".myqcloud.com",
  "cloudbaserun-code-cos.cloudbase.net",
] as const;

/** 后缀规则要求 host 比规则更长，避免把规则本身当成主机名放行。 */
function matchesUploadHostRule(host: string, rule: string): boolean {
  const normalized = rule.toLowerCase();
  return normalized.startsWith(".")
    ? host.endsWith(normalized) && host.length > normalized.length
    : host === normalized;
}

/** 回执各段只允许安全字符，且必须以字母数字开头（纯 "." / ".." 不算包名）。 */
const RECEIPT_PART_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** 上传地址默认 300 秒有效；回执给到 15 分钟，留够 PUT + 排队时间。 */
export const MAX_RECEIPT_TTL_SECONDS = 15 * 60;

/** 允许的签发端时钟偏差（秒），避免容器之间几秒的时钟差把正常回执判成未来签发。 */
const CLOCK_SKEW_SECONDS = 60;

export class UploadTargetError extends Error {
  readonly code: string;

  constructor(code: string) {
    // 错误信息里只放代码：原始 URL 与 header 带预签名凭据，不能进异常、日志或遥测。
    super(code);
    this.name = "UploadTargetError";
    this.code = code;
  }
}

export interface SafeUploadUrl {
  url: string;
  host: string;
}

/**
 * 校验服务端签发的上传地址。
 *
 * 拒绝：非 https、带 userinfo、非 443 端口、带 fragment、IP 字面量（含环回 /
 * RFC1918 / 云元数据 / IPv6）、尾点 FQDN、以及不匹配任何主机白名单规则的主机名。
 * 通过时返回规范化后的 URL 与小写 host，调用方只用这两项。
 */
export function assertSafeUploadUrl(
  raw: string,
  hostRules: readonly string[] = DEFAULT_UPLOAD_HOST_RULES,
): SafeUploadUrl {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new UploadTargetError("upload_url_missing");
  }

  const trimmed = raw.trim();
  // 原串必须显式带 https://：WHATWG URL 会把 "https:host/path" 自动补成可解析地址。
  if (!/^https:\/\//i.test(trimmed)) {
    throw new UploadTargetError("upload_url_scheme");
  }
  // 反斜杠与控制字符会引发不同 HTTP 客户端的解析差异。
  if (/[\\\x00-\x1f\x7f]/.test(trimmed)) {
    throw new UploadTargetError("upload_url_invalid");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new UploadTargetError("upload_url_invalid");
  }

  if (parsed.protocol !== "https:") {
    throw new UploadTargetError("upload_url_scheme");
  }
  if (parsed.username || parsed.password) {
    throw new UploadTargetError("upload_url_userinfo");
  }
  // WHATWG URL 会把默认端口规范化成空串；显式写 443 也视为空串。
  if (parsed.port && parsed.port !== "443") {
    throw new UploadTargetError("upload_url_port");
  }
  if (parsed.hash) {
    throw new UploadTargetError("upload_url_fragment");
  }

  const host = parsed.hostname.toLowerCase();
  if (!host || host.endsWith(".")) {
    throw new UploadTargetError("upload_url_host");
  }
  // 去掉 IPv6 的方括号再判断，任何 IP 字面量都直接拒绝，不区分公网还是内网。
  const bareHost = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (isIP(bareHost) !== 0) {
    throw new UploadTargetError("upload_url_ip_literal");
  }

  const allowed = hostRules.some((rule) => matchesUploadHostRule(host, rule));
  if (!allowed) {
    throw new UploadTargetError("upload_url_host_not_allowed");
  }

  // 返回原串：签名覆盖的是服务端给的原始 URL，序列化可能改写端口与百分号编码。
  return { url: trimmed, host };
}

/** 上传请求头的黑名单：这些头由 HTTP 客户端或目标服务决定，不允许上游签发。 */
const FORBIDDEN_UPLOAD_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
]);

/**
 * 校验服务端签发的上传请求头：强制 {Key, Value} 形状，禁危险头与 CRLF/NUL 注入。
 * 返回可直接交给调用方使用的新数组，不修改上游对象。
 */
export function assertSafeUploadHeaders(raw: unknown): Array<{ Key: string; Value: string }> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new UploadTargetError("upload_headers_shape");
  return raw.map((item) => {
    if (!item || typeof item !== 'object') throw new UploadTargetError("upload_headers_shape");
    const { Key, Value } = item as Record<string, unknown>;
    if (typeof Key !== 'string' || typeof Value !== 'string' || !Key.trim()) {
      throw new UploadTargetError("upload_headers_shape");
    }
    if (FORBIDDEN_UPLOAD_HEADERS.has(Key.toLowerCase())) {
      throw new UploadTargetError("upload_headers_forbidden");
    }
    if (/[\r\n\x00]/.test(Key) || /[\r\n\x00]/.test(Value)) {
      throw new UploadTargetError("upload_headers_injection");
    }
    return { Key, Value };
  });
}

export interface DeployReceipt {
  /** 由 DescribeCloudBaseBuildService 返回的包名，调用方不能自行拼装。 */
  packageName: string;
  packageVersion: string;
  /** 签发时的环境与服务名，阶段 B 与当前会话逐项比对。 */
  envId: string;
  serverName: string;
  /** Unix 秒。 */
  issuedAt: number;
  expiresAt: number;
}

/**
 * 校验阶段 B 的回执。
 *
 * 这是无状态校验：不维护「本进程铸造过哪些回执」的登记表，托管形态下多副本
 * 会误判。包名的最终归属由 tcbr 在 Create/UpdateCloudRunServer 时校验；这里
 * 拦的是形状、时效、以及跨环境 / 跨服务的明显串用。
 */
export function assertDeployReceipt(
  receipt: DeployReceipt,
  expected: { envId: string; serverName: string },
  now: number = Math.floor(Date.now() / 1000),
): DeployReceipt {
  if (!receipt || typeof receipt !== "object") {
    throw new UploadTargetError("receipt_missing");
  }
  const { packageName, packageVersion, envId, serverName, issuedAt, expiresAt } = receipt;

  if (typeof packageName !== "string" || !RECEIPT_PART_PATTERN.test(packageName) || packageName.includes("..")) {
    throw new UploadTargetError("receipt_package_name");
  }
  if (typeof packageVersion !== "string" || !RECEIPT_PART_PATTERN.test(packageVersion) || packageVersion.includes("..")) {
    throw new UploadTargetError("receipt_package_version");
  }
  if (envId !== expected.envId) {
    throw new UploadTargetError("receipt_env_mismatch");
  }
  if (serverName !== expected.serverName) {
    throw new UploadTargetError("receipt_server_mismatch");
  }
  if (!Number.isInteger(issuedAt) || !Number.isInteger(expiresAt) || issuedAt <= 0) {
    throw new UploadTargetError("receipt_time_invalid");
  }
  const ttl = expiresAt - issuedAt;
  if (ttl <= 0 || ttl > MAX_RECEIPT_TTL_SECONDS) {
    throw new UploadTargetError("receipt_ttl_invalid");
  }
  if (now < issuedAt - CLOCK_SKEW_SECONDS) {
    throw new UploadTargetError("receipt_not_yet_valid");
  }
  if (now >= expiresAt) {
    throw new UploadTargetError("receipt_expired");
  }
  return receipt;
}
