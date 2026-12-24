import { chmodSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import {
  AuthSupervisor,
  authStore,
  checkAndGetCredential,
  cloudbaseConfigDir,
  exchangeApiKeyForCredential,
  getProjectDir,
  refreshTmpToken,
  resolveCredential,
} from "@cloudbase/toolbox";
import { debug } from "./utils/logger.js";
import { normalizeEnvIdValue, sanitizeCredentialEnvId } from "./utils/env-id.js";
import { requireProjectRoot } from "./utils/project-config.js";
import {
  resolveApiKeyExchangeRegion,
  resolveSite,
  resolveSiteAndRegion,
  SITE_REGION_MAP,
  type SiteId,
} from "./utils/site-map.js";
import { validateSafeRemoteUrlSyntax } from "./utils/remote-url-safety.js";

const auth = AuthSupervisor.getInstance({});

export type AuthFlowMode = "web" | "device";

export interface AuthOptions {
  authMode?: AuthFlowMode;
  clientId?: string;
  oauthEndpoint?: string;
  oauthCustom?: boolean;
}

export interface ResolvedAuthOptions {
  authMode: AuthFlowMode;
  clientId?: string;
  oauthEndpoint?: string;
  oauthCustom: boolean;
  usesToolboxDefaults: boolean;
}

export interface EnsureLoginOptions extends AuthOptions {
  fromCloudBaseLoginPage?: boolean;
  ignoreEnvVars?: boolean;
  region?: string;
  site?: string;
  /** 本次登录希望授权页预选的环境；只写进授权页 URL，不改变登录凭证范围 */
  envId?: string;
  serverAuthOptions?: AuthOptions;
  onDeviceCode?: (info: DeviceFlowAuthInfo) => void;
  /** web 流程等待本地回调的超时，默认与 toolbox 一致（600000ms） */
  callbackTimeoutMs?: number;
}

export interface DeviceFlowAuthInfo {
  user_code: string;
  verification_uri?: string;
  verification_uri_complete?: string;
  device_code: string;
  expires_in: number;
}

export type AuthProgressStatus =
  | "IDLE"
  | "PENDING"
  | "READY"
  | "DENIED"
  | "EXPIRED"
  | "ERROR";

export interface AuthProgressState {
  status: AuthProgressStatus;
  authMode?: AuthFlowMode;
  authChallenge?: DeviceFlowAuthInfo;
  /** web 授权没有 device challenge，用它单独记超时时刻 */
  expiresAt?: number;
  lastError?: string;
  updatedAt: number;
}

const authProgressState: AuthProgressState = {
  status: "IDLE",
  updatedAt: Date.now(),
};

function normalizeOptionalString(value?: string | null) {
  if (typeof value !== "string") {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function buildVerificationUriComplete(
  deviceAuthInfo?: Pick<
    DeviceFlowAuthInfo,
    "verification_uri" | "verification_uri_complete" | "user_code"
  >,
) {
  const explicitComplete = normalizeOptionalString(
    deviceAuthInfo?.verification_uri_complete,
  );
  if (explicitComplete) {
    return explicitComplete;
  }

  const verificationUri = normalizeOptionalString(deviceAuthInfo?.verification_uri);
  const userCode = normalizeOptionalString(deviceAuthInfo?.user_code);
  if (!verificationUri || !userCode) {
    return undefined;
  }

  try {
    const url = new URL(verificationUri);
    const hash = url.hash.startsWith("#") ? url.hash.slice(1) : url.hash;

    if (hash) {
      const [hashPath, hashQuery = ""] = hash.split("?");
      const hashParams = new URLSearchParams(hashQuery);
      if (!hashParams.has("user_code")) {
        hashParams.set("user_code", userCode);
      }
      url.hash = hashParams.toString()
        ? `#${hashPath}?${hashParams.toString()}`
        : `#${hashPath}`;
      return url.toString();
    }

    if (!url.searchParams.has("user_code")) {
      url.searchParams.set("user_code", userCode);
    }
    return url.toString();
  } catch {
    if (verificationUri.includes("user_code=")) {
      return verificationUri;
    }

    const separator = verificationUri.includes("?") ? "&" : "?";
    return `${verificationUri}${separator}user_code=${encodeURIComponent(userCode)}`;
  }
}

function isHttpProtocolUrl(value: string | undefined): value is string {
  if (!value) {
    return false;
  }
  try {
    const protocol = new URL(value).protocol;
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}

export function buildDeviceAuthChallengePayload(deviceAuthInfo?: DeviceFlowAuthInfo) {
  if (!deviceAuthInfo) {
    return undefined;
  }

  const verificationUri = isHttpProtocolUrl(deviceAuthInfo.verification_uri)
    ? deviceAuthInfo.verification_uri
    : undefined;
  const explicitComplete = isHttpProtocolUrl(deviceAuthInfo.verification_uri_complete)
    ? deviceAuthInfo.verification_uri_complete
    : undefined;
  const verificationUriComplete = explicitComplete ?? (
    verificationUri
      ? buildVerificationUriComplete({
          ...deviceAuthInfo,
          verification_uri: verificationUri,
          verification_uri_complete: undefined,
        })
      : undefined
  );

  return {
    user_code: deviceAuthInfo.user_code,
    verification_uri: verificationUri,
    verification_uri_complete: isHttpProtocolUrl(verificationUriComplete)
      ? verificationUriComplete
      : undefined,
    expires_in: deviceAuthInfo.expires_in,
  };
}

function normalizeAuthMode(value?: string | null): AuthFlowMode | undefined {
  return value === "web" || value === "device" ? value : undefined;
}

function normalizeOptionalBoolean(value?: boolean | string | null) {
  if (typeof value === "boolean") {
    return value;
  }

  if (typeof value !== "string") {
    return undefined;
  }

  const normalized = value.trim().toLowerCase();
  if (normalized === "true") {
    return true;
  }
  if (normalized === "false") {
    return false;
  }
  return undefined;
}

function updateAuthProgressState(
  partial: Partial<AuthProgressState>,
): AuthProgressState {
  Object.assign(authProgressState, partial, {
    updatedAt: Date.now(),
  });
  return getAuthProgressStateSync();
}

/**
 * Resolve CloudBase API Key from env.
 * Prefer CLOUDBASE_API_KEY; fall back to CLOUDBASE_APIKEY (js-sdk / node-sdk convention).
 */
export function getCloudBaseApiKeyFromEnv(): string | undefined {
  return process.env.CLOUDBASE_API_KEY || process.env.CLOUDBASE_APIKEY || undefined;
}

function normalizeLoginStateFromEnvVars(options?: {
  ignoreEnvVars?: boolean;
}) {
  if (options?.ignoreEnvVars) {
    return null;
  }

  // Prefer CloudBase API Key over TENCENTCLOUD_*
  const apiKey = getCloudBaseApiKeyFromEnv();
  const CLOUDBASE_ENV = process.env.CLOUDBASE_ENV_ID;

  if (apiKey && CLOUDBASE_ENV) {
    return {
      _type: 'api_key' as const,
      apiKey,
      envId: CLOUDBASE_ENV,
    };
  }

  // 然后检查腾讯云密钥环境变量
  const {
    TENCENTCLOUD_SECRETID,
    TENCENTCLOUD_SECRETKEY,
    TENCENTCLOUD_SESSIONTOKEN,
  } = process.env;

  if (TENCENTCLOUD_SECRETID && TENCENTCLOUD_SECRETKEY) {
    return {
      secretId: TENCENTCLOUD_SECRETID,
      secretKey: TENCENTCLOUD_SECRETKEY,
      token: TENCENTCLOUD_SESSIONTOKEN,
      envId: process.env.CLOUDBASE_ENV_ID,
    };
  }

  return null;
}

function mapAuthErrorStatus(error: unknown): Extract<AuthProgressStatus, "DENIED" | "EXPIRED" | "ERROR"> {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (message.includes("拒绝") || message.includes("denied")) {
    return "DENIED";
  }
  if (message.includes("过期") || message.includes("expired")) {
    return "EXPIRED";
  }
  // 只把网页授权的回调超时归为 EXPIRED，device 的普通网络超时仍是 ERROR
  if (
    message.includes("等待浏览器授权回调超时") ||
    message.includes("网页授权等待超时")
  ) {
    return "EXPIRED";
  }
  return "ERROR";
}

export function getAuthProgressStateSync(): AuthProgressState {
  return {
    ...authProgressState,
    authChallenge: authProgressState.authChallenge
      ? { ...authProgressState.authChallenge }
      : undefined,
  };
}

export async function getAuthProgressState(): Promise<AuthProgressState> {
  const loginState = await peekLoginState();
  if (loginState && authProgressState.status === "PENDING") {
    updateAuthProgressState({
      status: "READY",
      expiresAt: undefined,
      lastError: undefined,
    });
  }

  if (authProgressState.status === "PENDING") {
    const expiresAt =
      authProgressState.expiresAt ??
      (authProgressState.authChallenge?.expires_in
        ? authProgressState.updatedAt + authProgressState.authChallenge.expires_in * 1000
        : authProgressState.authChallenge
          ? undefined
          : authProgressState.updatedAt + 600_000);
    if (expiresAt && Date.now() > expiresAt) {
      updateAuthProgressState({
        status: "EXPIRED",
        lastError: authProgressState.authChallenge
          ? "设备码已过期，请重新发起授权"
          : "网页授权等待超时，请重新发起授权",
        expiresAt: undefined,
      });
    }
  }

  return getAuthProgressStateSync();
}

export function resolveAuthOptions(options?: AuthOptions & {
  ignoreEnvVars?: boolean;
  serverAuthOptions?: AuthOptions;
}): ResolvedAuthOptions {
  const envAuthMode = options?.ignoreEnvVars
    ? undefined
    : normalizeAuthMode(process.env.TCB_AUTH_MODE);
  const envClientId = options?.ignoreEnvVars
    ? undefined
    : normalizeOptionalString(process.env.TCB_AUTH_CLIENT_ID);
  const envOAuthEndpoint = options?.ignoreEnvVars
    ? undefined
    : normalizeOptionalString(process.env.TCB_AUTH_OAUTH_ENDPOINT);
  const envOAuthCustom = options?.ignoreEnvVars
    ? undefined
    : normalizeOptionalBoolean(process.env.TCB_AUTH_OAUTH_CUSTOM);

  const explicitAuthMode =
    normalizeAuthMode(options?.authMode) ??
    normalizeAuthMode(options?.serverAuthOptions?.authMode) ??
    envAuthMode;
  const clientId =
    normalizeOptionalString(options?.clientId) ??
    normalizeOptionalString(options?.serverAuthOptions?.clientId) ??
    envClientId;
  const oauthEndpoint =
    normalizeOptionalString(options?.oauthEndpoint) ??
    normalizeOptionalString(options?.serverAuthOptions?.oauthEndpoint) ??
    envOAuthEndpoint;
  const explicitOAuthCustom =
    normalizeOptionalBoolean(options?.oauthCustom) ??
    normalizeOptionalBoolean(options?.serverAuthOptions?.oauthCustom) ??
    envOAuthCustom;
  const oauthCustom = explicitOAuthCustom ?? (oauthEndpoint ? true : false);
  const authMode = explicitAuthMode ?? "device";

  return {
    authMode,
    clientId,
    oauthEndpoint,
    oauthCustom,
    usesToolboxDefaults:
      explicitAuthMode === undefined &&
      clientId === undefined &&
      oauthEndpoint === undefined &&
      oauthCustom === false,
  };
}

export function getAuthConfigValidationError(options: ResolvedAuthOptions): string | null {
  if (
    options.authMode === "web" &&
    (options.clientId !== undefined ||
      options.oauthEndpoint !== undefined ||
      options.oauthCustom)
  ) {
    return "自定义 device 登录参数仅支持 authMode=device。";
  }

  if (options.oauthCustom && !options.oauthEndpoint) {
    return "oauthCustom=true 时必须同时提供 oauthEndpoint。";
  }

  // oauthEndpoint + 显式 oauthCustom=false 放行：resolveAuthOptions 对"只配 endpoint
  // 未配 custom"已默认 custom=true，走到这里的 endpoint+false 只可能是用户显式指定——
  // 即标准 {code,result} 包装格式的自定义端点（如国际站 tcb-api.tencentcloud.com），
  // 拦截会导致标准格式端点在工具层永远不可用。
  if (options.oauthEndpoint && validateSafeRemoteUrlSyntax(options.oauthEndpoint, { requireHttps: true })) {
    return "oauthEndpoint 必须是公网 https 地址，不能指向本机、内网、链路本地或元数据服务。";
  }

  return null;
}

export function buildAuthConfigSummary(options: ResolvedAuthOptions) {
  return {
    auth_mode: options.authMode,
    client_id: options.clientId ?? null,
    oauth_endpoint: options.oauthEndpoint ?? null,
    oauth_custom: options.oauthCustom,
    uses_toolbox_defaults: options.usesToolboxDefaults,
  };
}

/**
 * Resolve the site for this login (explicit site, then TCB_SITE, then region).
 * The result selects the OAuth endpoint and authorization page only.
 * The stored credential stays one flat record.
 */
export function resolveDeviceLoginSite(
  siteHints: { region?: string; site?: string } = {},
): SiteId {
  return resolveSite(siteHints.region, siteHints.site ?? process.env.TCB_SITE);
}

/**
 * 授权页的「没有环境也能完成授权」开关。
 *
 * web 与 device 是同一个授权页的两个入口，两边都要带这个参数，否则账号下没有环境时
 * 授权走不完（device 不比 web 更容易，它同样要人点授权、同样要先有环境）。
 *
 * device 的 verification_uri 形如
 * `https://tcb.cloud.tencent.com/dev#/cli-auth?user_code=..&from=cli&flow=device`，
 * 页面入参都在 hash 路由的 query 里，所以参数挂在 hash 上；hash 里没有 query 时退回顶层 query。
 * 只对 CloudBase 授权页生效——custom OAuth 端点返回的 verification_uri 原样透传。
 */
export function appendAllowNoEnvParam(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }

  const authHosts = new Set([
    SITE_REGION_MAP.domestic.authHost,
    SITE_REGION_MAP.intl.authHost,
  ]);
  if (!authHosts.has(parsed.hostname)) {
    return url;
  }

  const hash = parsed.hash.startsWith("#") ? parsed.hash.slice(1) : parsed.hash;
  if (hash.includes("?")) {
    const [hashPath, hashQuery = ""] = hash.split("?");
    const hashParams = new URLSearchParams(hashQuery);
    if (!hashParams.has("allowNoEnv")) {
      hashParams.set("allowNoEnv", "true");
    }
    parsed.hash = `#${hashPath}?${hashParams.toString()}`;
    return parsed.toString();
  }

  if (!parsed.searchParams.has("allowNoEnv")) {
    parsed.searchParams.set("allowNoEnv", "true");
  }
  return parsed.toString();
}

/**
 * 让授权页预选调用方指定的环境。
 *
 * 授权页（dev-platform）在顶层 `location.search` 读 `envId` 作为初始环境，
 * `user_code` / `flow` / `allowNoEnv` 等则挂在 hash 路由 query 里。因此这里只写
 * **顶层** query，不能塞进 hash——否则页面仍按账号第一个环境初始化，用户得手动切。
 *
 * 与 allowNoEnv 一样只对官方授权页生效；web 流程的 `_redirect_uri` 里包着真正的
 * 授权页，需要同时改写内外两层。已有 envId（页面/CLI 自己指定）不覆盖。
 */
export function appendEnvIdParam(url: string, envId?: string): string {
  const normalized = normalizeEnvIdValue(envId);
  if (!normalized) {
    return url;
  }

  const authHosts = new Set([
    SITE_REGION_MAP.domestic.authHost,
    SITE_REGION_MAP.intl.authHost,
  ]);
  const upsert = (raw: string): string => {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      return raw;
    }
    if (!authHosts.has(parsed.hostname) || parsed.searchParams.has("envId")) {
      return raw;
    }
    parsed.searchParams.set("envId", normalized);
    return parsed.toString();
  };

  const updated = upsert(url);
  try {
    const redirect = new URL(updated).searchParams.get("_redirect_uri");
    if (!redirect) {
      return updated;
    }
    const updatedRedirect = upsert(redirect);
    if (updatedRedirect === redirect) {
      return updated;
    }
    const outer = new URL(updated);
    outer.searchParams.set("_redirect_uri", updatedRedirect);
    return outer.toString();
  } catch {
    return updated;
  }
}

/**
 * 构造 device flow 的 loginByWebAuth 基础参数（onDeviceCode 由调用方按需注入）。
 *
 * 所有 device 登录路径（ensureLogin 与 auth 工具 start_auth 的 device 分支）必须
 * 共享本函数：TCB_SITE=intl 时的 getOAuthEndpoint 覆写与 getAuthUrl 授权页改写
 * 只在 ensureLogin 生效，会导致工具层直连路径仍打国内站端点/授权页，国际站账号
 * 无法完成授权（device-code 注册表国内外隔离，国内授权页对国际站账号无效）。
 */
export function buildDeviceLoginOptions(
  resolvedAuthOptions: ResolvedAuthOptions,
  siteHints: { region?: string; site?: string; envId?: string } = {},
): Record<string, unknown> {
  const resolvedSite = resolveDeviceLoginSite(siteHints);
  const loginOptions: Record<string, unknown> = { flow: "device" };

  if (resolvedAuthOptions.clientId) {
    loginOptions.client_id = resolvedAuthOptions.clientId;
  }
  if (resolvedAuthOptions.oauthEndpoint) {
    loginOptions.getOAuthEndpoint = () => resolvedAuthOptions.oauthEndpoint!;
  } else if (resolvedSite === "intl") {
    // 国际站 OAuth 后端独立部署（2026-09-01 实测 device/code+token 可用，注册表与国内站隔离）；
    // 不覆写时 toolbox 默认打国内站端点，国际站账号无法完成授权
    loginOptions.getOAuthEndpoint = () => SITE_REGION_MAP.intl.oauthEndpoint!;
  }
  // device 模式的 verification_uri 标准模式下由客户端拼接，指向国内站授权页。
  // 两个站点都要过一遍：国际站先把 host 切过去，再统一补 allowNoEnv。
  loginOptions.getAuthUrl = (url: string) => {
    const siteUrl =
      resolvedSite === "intl"
        ? url
            .replace(
              `${SITE_REGION_MAP.domestic.authHost}/dev`,
              `${SITE_REGION_MAP.intl.authHost}/dev`,
            )
            .replace(
              SITE_REGION_MAP.domestic.authHost,
              SITE_REGION_MAP.intl.authHost,
            )
        : url;
    return appendEnvIdParam(appendAllowNoEnvParam(siteUrl), siteHints.envId);
  };
  if (resolvedAuthOptions.oauthCustom) {
    loginOptions.custom = true;
  }
  return loginOptions;
}

export function setPendingAuthProgressState(
  challenge?: DeviceFlowAuthInfo,
  authMode: AuthFlowMode = "device",
  expiresAt?: number,
) {
  return updateAuthProgressState({
    status: "PENDING",
    authMode,
    authChallenge: challenge,
    expiresAt,
    lastError: undefined,
  });
}

export function resolveAuthProgressState() {
  return updateAuthProgressState({
    status: "READY",
    expiresAt: undefined,
    lastError: undefined,
  });
}

export function rejectAuthProgressState(error: unknown) {
  const message = error instanceof Error ? error.message : String(error ?? "unknown error");
  return updateAuthProgressState({
    status: mapAuthErrorStatus(error),
    expiresAt: undefined,
    lastError: message,
  });
}

export function resetAuthProgressState() {
  return updateAuthProgressState({
    status: "IDLE",
    authMode: undefined,
    authChallenge: undefined,
    expiresAt: undefined,
    lastError: undefined,
  });
}

export interface LoginState {
  secretId: string;
  secretKey: string;
  token?: string;
  envId?: string;
  /**
   * 主账号 uin。本地凭证（`~/.config/.cloudbase/auth.json`）自带，
   * 由 `@cloudbase/toolbox` 的 `resolveCredential()` 透传。
   * 注意：临时密钥续期响应里没有 uin，须由调用方保留旧值（见 resolveFlatLoginState）。
   */
  uin?: string | number;
}

/**
 * 本轮生效的凭据从哪来。只回答「来源」，不改变权限范围——
 * 范围仍由 `credential_scope`（account / single_env）表达。
 *
 * - `env`：进程环境变量。宿主按工作区注入，或 `login_by_api_key` 显式传入。
 * - `project`：项目级文件 `~/.config/.cloudbase/projects/<项目根>/auth.json`，
 *   按工作目录自动采纳。
 * - `global`：全局 `~/.config/.cloudbase/auth.json`（账号级登录态）。
 */
export type CredentialSource = "env" | "project" | "global";

let credentialSource: CredentialSource | null = null;
/**
 * 从项目级凭据回填进进程 env 的那一份 key/envId。
 * 用来区分「宿主注入的 env」与「我们自己回填的 env」——否则
 * `peekLoginState` 第二次调用会走 env 分支，把项目级来源报成 `env`。
 */
let adoptedProjectApiKey: string | null = null;
let adoptedProjectEnvId: string | null = null;

export function getCredentialSource(): CredentialSource | null {
  return credentialSource;
}

/**
 * 本轮生效凭据的范围与绑定环境。只回答「这把凭据属于哪个环境」，
 * 不换证、不改登录态。判据是凭据文件里的 `authSource`：只有 `api_key`
 * 来源才是环境级；device / web 登录态即使带 `envId`，那也只是「上次
 * 绑定的环境」，不是权限边界。读不到或字段不明时保守返回 `account`，
 * 宁可漏拦，也不能把账号级登录的多环境切换误判成越权。
 *
 * 只补旧护栏看不见的那条来源：全局 auth.json 里的 API Key 凭据（进程里
 * 没有 CLOUDBASE_API_KEY）。环境变量、项目级文件、宿主注入这三条路径都会
 * 写下 CLOUDBASE_API_KEY + CLOUDBASE_ENV_ID，仍由 env.ts 的兼容分支识别。
 *
 * 与 `getCredentialSource()` 约定一致：由 `peekLoginState()` 解析链赋值，
 * 同步读取，避免把 `isApiKeyCredentialMode()` 改成异步波及多个调用点。
 */
export type CredentialBinding = {
  scope: "env" | "account";
  envId?: string;
  authSource?: string;
};

let credentialBinding: CredentialBinding = { scope: "account" };

export function getCredentialBinding(): CredentialBinding {
  return credentialBinding;
}

/**
 * 从凭据文件原文判范围。导出供单测直接覆盖三种输入；运行时只由
 * `peekLoginState()` 调用，外部请读 `getCredentialBinding()`。
 */
export function deriveCredentialBinding(raw: unknown): CredentialBinding {
  const record = raw as Record<string, unknown> | null;
  if (!record || typeof record !== "object") {
    return { scope: "account" };
  }
  // 兼容 legacy slotted credential { domestic, intl }：按「槽内确有凭据字段」
  // 择优，而不是固定取 domestic；intl 站点下 domestic 可能是空对象。
  const slotCandidates = [record.domestic, record.intl].filter(
    (item): item is Record<string, unknown> =>
      Boolean(item) && typeof item === "object",
  );
  const usableSlot = slotCandidates.find((item) =>
    Boolean(item.secretId || item.authSource || item.apiKey || item.envId),
  );
  const flat = usableSlot ?? record;
  const envId =
    typeof flat.envId === "string" && flat.envId.length > 0
      ? (flat.envId as string)
      : undefined;
  if (!envId) return { scope: "account" };
  // apiKey 字段是凭据文件没写 authSource 时的兜底：device / web 登录态带
  // refreshToken 但没有 apiKey，即使也带 envId 仍是账号级。
  const hasApiKey =
    typeof flat.apiKey === "string" && (flat.apiKey as string).length > 0;
  if (flat.authSource === "api_key" || hasApiKey) {
    return { scope: "env", envId, authSource: "api_key" };
  }
  return { scope: "account" };
}

// One flat credential in auth.json, shared with the CLI. Legacy slotted
// files ({ domestic, intl }) are collapsed once on read; the other site is dropped.

function isSlottedCredential(value: unknown): value is { domestic?: unknown; intl?: unknown } {
  if (!value || typeof value !== "object") {
    return false;
  }
  return "domestic" in value || "intl" in value;
}

function hasResolvableSecrets(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object") {
    return false;
  }
  const credential = resolveCredential(value as Parameters<typeof resolveCredential>[0]);
  return Boolean(credential?.secretId && credential?.secretKey);
}

/** Read CLI config.json isIntl. Missing or non-boolean values are ignored. Never writes the file. */
function readCliIsIntl(): boolean | undefined {
  try {
    const text = readFileSync(join(cloudbaseConfigDir, "config.json"), "utf8");
    const parsed = JSON.parse(text) as { isIntl?: unknown };
    return typeof parsed.isIntl === "boolean" ? parsed.isIntl : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Collapse a legacy slotted credential to one flat record.
 * The rewritten file is the completion marker; a crash leaves the slotted file for the next read.
 */
async function migrateSlottedCredentialToFlat(options?: {
  site?: string;
  region?: string;
}): Promise<void> {
  const raw = await authStore.get("credential");
  if (!isSlottedCredential(raw)) {
    return;
  }
  const domestic = hasResolvableSecrets(raw.domestic) ? raw.domestic : undefined;
  const intl = hasResolvableSecrets(raw.intl) ? raw.intl : undefined;
  const isIntl = readCliIsIntl();
  let site: SiteId;
  if (isIntl === true && intl) {
    site = "intl";
  } else if (isIntl === false && domestic) {
    site = "domestic";
  } else {
    site = resolveSiteAndRegion(options).site;
  }
  const chosen = site === "intl" ? (intl ?? domestic) : (domestic ?? intl);
  await authStore.set("credential", chosen ?? {});
  tightenCredentialFilePermissions(globalCredentialFile);
}

function isTempTokenExpired(
  credential: { accessTokenExpired?: number | string },
  gap = 120,
): boolean {
  return (
    !!credential.accessTokenExpired &&
    Number(credential.accessTokenExpired) < Date.now() + gap * 1000
  );
}

/**
 * Read the single flat credential and renew it when the temp token is expired.
 * Refresh responses omit uin, so the previous uin is copied back onto the stored record.
 *
 * Every credential source is checked. A credential without refreshToken used to
 * be returned unchanged here, which handed an expired STS token to the API client
 * while the local state still looked valid — the cloud then reported
 * "Token verification failed".
 */
let forcedRenewalRequestedAt = 0;
const FORCED_RENEWAL_WINDOW_MS = 5_000;
let forcedRenewalInFlight: Promise<LoginState | null> | null = null;

async function resolveFlatLoginState(): Promise<LoginState | null> {
  const raw = await authStore.get("credential");
  if (!hasResolvableSecrets(raw)) {
    return null;
  }
  const credential = resolveCredential(raw as Parameters<typeof resolveCredential>[0]);
  if (!credential?.secretId || !credential?.secretKey) {
    return null;
  }

  // A renewal requested after a cloud-side token rejection bypasses the local
  // expiry check. The flag is consumed once so concurrent callers share one renewal.
  const forced = Date.now() - forcedRenewalRequestedAt < FORCED_RENEWAL_WINDOW_MS;
  if (forced) {
    forcedRenewalRequestedAt = 0;
  }
  // A permanent key has no accessTokenExpired and is never treated as expired.
  if (!forced && !isTempTokenExpired(credential)) {
    return credential as LoginState;
  }

  // API Key credentials have no refreshToken: exchange the key again. This also
  // covers the shared global file, which the CLI can write with an api_key source.
  if (credential.authSource === "api_key" && credential.apiKey && credential.envId) {
    try {
      const exchanged = await exchangeApiKeyForCredential({
        apiKey: credential.apiKey,
        envId: credential.envId,
      });
      const renewed = {
        ...exchanged,
        authSource: "api_key" as const,
        apiKey: credential.apiKey,
        ...(credential.uin !== undefined ? { uin: credential.uin } : {}),
      };
      await authStore.set("credential", renewed);
      tightenCredentialFilePermissions(globalCredentialFile);
      const resolved = resolveCredential(renewed as Parameters<typeof resolveCredential>[0]);
      return resolved?.secretId ? (resolved as LoginState) : null;
    } catch {
      return null;
    }
  }

  if (credential.refreshToken && Date.now() < Number(credential.expired)) {
    try {
      const refreshed = await refreshTmpToken(credential);
      const refreshedCredential =
        refreshed &&
        (refreshed as { uin?: unknown }).uin === undefined &&
        credential.uin !== undefined
          ? { ...refreshed, uin: credential.uin }
          : refreshed;
      await authStore.set("credential", refreshedCredential ?? {});
      tightenCredentialFilePermissions(globalCredentialFile);
      const resolved = resolveCredential((refreshedCredential ?? {}) as Parameters<typeof resolveCredential>[0]);
      return resolved?.secretId ? (resolved as LoginState) : null;
    } catch (e) {
      const code = (e as { code?: string })?.code;
      if (code === "AUTH_FAIL" || code === "InternalError.GetRoleError") {
        return null;
      }
      throw e;
    }
  }

  // Expired with no way to renew: report "not logged in" instead of handing a
  // dead token to the API client.
  return null;
}

/**
 * Renew the temporary credential after the cloud rejected a token that still
 * looked valid locally. Concurrent rejections share one in-flight renewal, so a
 * burst of failed tool calls does not trigger one exchange per call.
 *
 * Returns the renewed login state, or null when the credential cannot be renewed.
 */
export async function forceRefreshCredential(): Promise<LoginState | null> {
  if (forcedRenewalInFlight) {
    return forcedRenewalInFlight;
  }
  forcedRenewalRequestedAt = Date.now();
  forcedRenewalInFlight = peekLoginState().finally(() => {
    forcedRenewalInFlight = null;
  });
  return forcedRenewalInFlight;
}

/**
 * 读项目级凭据文件 `~/.config/.cloudbase/projects/<项目根>/auth.json` 的原始内容。
 *
 * 只读、不建目录——没绑定的项目不该因为我们探一下就多出一个空目录。
 * 判据与 `@cloudbase/toolbox` 的 `getProjectApiKeyCredential()` 一致：必须同时有
 * 密钥与 `authSource`，也就是只有 API Key 来源的凭据会落到项目级（web/device
 * 登录态永远进全局），这样两边的判据不会分叉。
 */
function readProjectCredentialFile(projectRoot: string): Record<string, unknown> | null {
  try {
    const projectAuthFile = join(getProjectDir(projectRoot), "auth.json");
    tightenCredentialFilePermissions(projectAuthFile);
    const raw = readFileSync(projectAuthFile, "utf8");
    const parsed = JSON.parse(raw) as { credential?: Record<string, unknown> };
    const stored = parsed?.credential;
    if (!stored || typeof stored !== "object") {
      return null;
    }
    if (!stored.secretId || !stored.authSource) {
      return null;
    }
    return stored;
  } catch {
    return null;
  }
}

/**
 * 删掉项目级凭据文件。只删这一个文件，目录留着——删目录会顺带清掉同在里面的
 * `project.json` 等项目配置。
 *
 * 不走 toolbox 的 `logout({cwd})`：那个接口会**无条件先删全局凭据**，而「退出本项目」
 * 不该把用户的账号级登录一起注销掉。
 */
function deleteProjectCredentialFile(projectRoot: string): void {
  try {
    unlinkSync(join(getProjectDir(projectRoot), "auth.json"));
  } catch {
    // 文件本来就不在：登出是幂等的，不报错
  }
}

/**
 * 项目级凭据优先于账号级全局登录态。
 *
 * 与 `readProjectEnvId()`「项目配置优先于账号级登录态」保持同一原则：项目级凭据是
 * API Key 登录按 cwd 落下的那一份，随仓库走、跨进程存活，新起的 stdio 进程不必重复登录。
 *
 * 命中后把 apiKey/envId 回填进进程 env（与 `login_by_api_key` 同一做法），
 * 让下游的 credential_scope / auth_mode / 环境候选 / 绑定校验保持同一套判断，
 * 不必各自再认一遍项目级文件。
 *
 * 过期与续期交给 toolbox 的 `checkAndGetCredential()`：API Key 凭据用 apiKey 重换，
 * 换取结果回写项目级（refreshToken 续期仍写全局——项目级凭据只有 API Key 一种来源）。
 * 不可用（换取失败、密钥失效）时返回 null，由调用方回落全局登录态。
 */
async function resolveProjectLoginState(): Promise<LoginState | null> {
  let projectRoot: string;
  try {
    projectRoot = requireProjectRoot();
  } catch {
    // 宿主配置目录等非法项目根：不参与项目级凭据
    return null;
  }
  if (!readProjectCredentialFile(projectRoot)) {
    return null;
  }
  const credential = sanitizeCredentialEnvId(
    (await checkAndGetCredential({ cwd: projectRoot })) as
      | (LoginState & { apiKey?: string; authSource?: string })
      | null,
  );
  if (!credential?.secretId) {
    debug("peekLoginState: project credential unusable, falling back to global", {
      projectRoot,
    });
    return null;
  }
  if (credential.authSource === "api_key" && credential.apiKey && credential.envId) {
    process.env.CLOUDBASE_API_KEY = credential.apiKey;
    process.env.CLOUDBASE_ENV_ID = credential.envId;
    adoptedProjectApiKey = credential.apiKey;
    adoptedProjectEnvId = credential.envId;
  }
  return credential as LoginState;
}

/** 清掉我们回填进 env 的那一份，别把已失效的 key 留在进程里。 */
function clearAdoptedProjectEnv(): void {
  if (adoptedProjectApiKey !== null && process.env.CLOUDBASE_API_KEY === adoptedProjectApiKey) {
    delete process.env.CLOUDBASE_API_KEY;
    delete process.env.CLOUDBASE_ENV_ID;
  }
  adoptedProjectApiKey = null;
  adoptedProjectEnvId = null;
}

/**
 * env 里的这一份 key 是不是我们自己从项目级回填的。
 * 是的话来源报 `project`，别报成 `env`——否则第二次调用就会把来源说反。
 */
function isAdoptedProjectCredential(apiKey: string, envId: string): boolean {
  return adoptedProjectApiKey !== null && apiKey === adoptedProjectApiKey && envId === adoptedProjectEnvId;
}

/**
 * env 里的这一份凭据能不能被 `logout()` 清掉。
 *
 * 能清掉的只有两种情况：是我们从项目级凭据文件回填的，或者它与当前项目级凭据文件里
 * 那一份相同（`auth(login_by_api_key)` 写进程 env 的同时也把同一个 key 落到项目级）。
 * 这两种都能沿 `logout()` 清掉：删项目级文件、再清 env。
 *
 * 其余情况是用户自己在 shell 或宿主配置里设的变量，进程删不掉，只能提示他去源头改。
 */
export function isEnvCredentialRemovableByLogout(): boolean {
  const apiKey = getCloudBaseApiKeyFromEnv();
  const envId = process.env.CLOUDBASE_ENV_ID;
  if (!apiKey || !envId) {
    return false;
  }
  if (isAdoptedProjectCredential(apiKey, envId)) {
    return true;
  }
  try {
    const stored = readProjectCredentialFile(requireProjectRoot()) as
      | { apiKey?: unknown; envId?: unknown }
      | null;
    return stored?.apiKey === apiKey && stored?.envId === envId;
  } catch {
    return false;
  }
}

/**
 * 全局凭据文件 `~/.config/.cloudbase/auth.json` 与 CloudBase CLI 共用一份：用户会在终端里
 * `tcb login`，宿主连接器的登录按钮执行的也是 `tcb login --flow web --yes`，两者都在
 * **另一个进程**里重写这个文件。
 *
 * 而 `@cloudbase/toolbox` 的 `LocalStore` 把文件解析结果缓存在实例字段上、生命周期内不失效
 * （`lib/localstore.js`：`getDB() { const db = this.db || await getAsyncDB(...) }`），
 * 于是这里有两个方向的问题：
 *
 * 1. 外部刚写入的凭据读不到——本进程仍按启动时那份快照判断登录态；
 * 2. 更危险：本进程后续任何一次写回（临时密钥续期、logout）都会把**陈旧快照整个序列化回盘**，
 *    直接覆盖外部刚写入的凭据。
 *
 * 因此把检查放在两个凭据入口上——`peekLoginState()`（登录态读取，以及它之后发生的续期写回）
 * 与 `logout()`（删除）——比对文件 mtime，变了就丢弃缓存强制重读。
 * MCP 内没有绕过这两个入口的凭据读写路径，所以二者覆盖了全部读写。
 */
const globalCredentialFile = join(cloudbaseConfigDir, "auth.json");
let lastSeenCredentialMtimeMs: number | undefined;

/**
 * 收紧本地凭据文件（auth.json）权限到 0600，防止多用户机器上同机其他本地账号读取 refresh token。
 * Windows 不支持 POSIX mode 位，直接跳过；任何文件系统错误均静默忽略，不阻断主流程。
 */
export function tightenCredentialFilePermissions(filePath: string): boolean {
  if (process.platform === "win32") {
    return false;
  }
  try {
    const mode = statSync(filePath).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      chmodSync(filePath, 0o600);
      return true;
    }
  } catch {
    // 文件不存在或只读文件系统：忽略，不阻断认证流程
  }
  return false;
}

function dropStaleCredentialStoreCache(): void {
  let mtimeMs: number | undefined;
  try {
    const stats = statSync(globalCredentialFile);
    mtimeMs = stats.mtimeMs;
    if (process.platform !== "win32" && (stats.mode & 0o077) !== 0) {
      tightenCredentialFilePermissions(globalCredentialFile);
    }
  } catch {
    // 文件不存在（或不可读）：外部可能刚清空凭据，同样要让缓存失效
    mtimeMs = undefined;
  }
  if (mtimeMs === lastSeenCredentialMtimeMs) {
    return;
  }
  lastSeenCredentialMtimeMs = mtimeMs;
  // `db` 是 @cloudbase/toolbox LocalStore 的私有缓存字段，没有公开的失效接口；
  // 清掉它，下一次 get/set/delete 就会重新读盘。字段若被上游改名，
  // 这里退化为旧行为（缓存不失效），不会抛错。
  delete (authStore as unknown as { db?: unknown }).db;
}

async function resolveLoginState(options?: {
  ignoreEnvVars?: boolean;
  site?: string;
  region?: string;
}): Promise<LoginState | null> {
  dropStaleCredentialStoreCache();
  credentialSource = null;
  const envVarLoginState = normalizeLoginStateFromEnvVars(options);
  // 回填的那份 key 换不出临时密钥时置位：项目级文件里是同一份，不必再试一次
  let projectCredentialSkipped = false;

  if (envVarLoginState) {
    // API Key 模式：需要先用 API Key 换取临时密钥
    if ('_type' in envVarLoginState && envVarLoginState._type === 'api_key') {
      debug("peekLoginState: detected CLOUDBASE_API_KEY env var");
      try {
        const projectCwd = requireProjectRoot();
        // 换取网关按站点选型：显式 intl → ap-singapore；domestic/歧义 → toolbox 默认
        // ap-shanghai（国内站多地域环境均经其全局路由，详见 resolveApiKeyExchangeRegion）
        const exchangeRegion = resolveApiKeyExchangeRegion({
          site: options?.site,
          region: options?.region,
        });
        const credential = await auth.loginByApiKey(
          envVarLoginState.apiKey,
          envVarLoginState.envId,
          { cwd: projectCwd, ...(exchangeRegion ? { region: exchangeRegion } : {}) }
        );
        // 这一份 env 如果是我们上一轮从项目级回填的，来源仍算 project
        credentialSource = isAdoptedProjectCredential(
          envVarLoginState.apiKey,
          envVarLoginState.envId,
        )
          ? "project"
          : "env";
        return sanitizeCredentialEnvId(credential);
      } catch (e) {
        debug("peekLoginState: API Key login failed", { error: e instanceof Error ? e.message : String(e) });
        // 我们回填的那份失效（密钥被撤、环境被删）：先清掉残留，别让它一直占着 env
        // 把状态查询、登出、重新登录全堵死；项目文件本身不动，用户重新登录会覆盖它。
        // 清完继续往下走，让账号级登录态接上。
        if (isAdoptedProjectCredential(envVarLoginState.apiKey, envVarLoginState.envId)) {
          clearAdoptedProjectEnv();
          projectCredentialSkipped = true;
        } else {
          // 用户自己在 shell / 宿主配置里设的变量，登不登得上由他那边决定
          return null;
        }
      }
    }

    if (!projectCredentialSkipped) {
      // 腾讯云密钥模式：直接返回
      debug("loginByApiSecret");
      credentialSource = "env";
      return sanitizeCredentialEnvId(envVarLoginState as LoginState);
    }
  }

  // 项目级凭据优先于账号级登录态（与 readProjectEnvId 同一原则）
  const projectLoginState = projectCredentialSkipped ? null : await resolveProjectLoginState();
  if (projectLoginState) {
    credentialSource = "project";
    return sanitizeCredentialEnvId(projectLoginState);
  }

  // Site selects endpoints, not which credential is stored. One flat record is shared.
  await migrateSlottedCredentialToFlat(options);
  const flatLoginState = await resolveFlatLoginState();
  credentialSource = flatLoginState ? "global" : null;
  return sanitizeCredentialEnvId(flatLoginState);
}

/**
 * 对外入口：解析完成后按「本轮真正生效的那份凭据」重算绑定。
 * 旧实现在函数开头读一次全局 auth.json，但下面五个出口分别用 env API Key、
 * 长期密钥、项目级文件、迁移后的 flat、无凭据，范围会对不上；slotted 凭据
 * 更是在迁移之前就算，intl 站会读错 slot。现在统一从最终 LoginState 判。
 */
export async function peekLoginState(options?: {
  ignoreEnvVars?: boolean;
  site?: string;
  region?: string;
}): Promise<LoginState | null> {
  const state = await resolveLoginState(options);
  let binding = deriveCredentialBinding(state);
  // 环境变量 / 项目级 API Key 路径会回填进程变量，但解析后的 state 未必保留
  // authSource；用「来源 + 进程里确有 API Key」补齐。长期密钥路径没有
  // CLOUDBASE_API_KEY，即使全局文件残留 api_key 凭据也不会被误判成环境级。
  if (
    binding.scope === "account" &&
    state?.envId &&
    (credentialSource === "env" || credentialSource === "project") &&
    getCloudBaseApiKeyFromEnv()
  ) {
    binding = { scope: "env", envId: state.envId, authSource: "api_key" };
  }
  credentialBinding = binding;
  return state;
}

/**
 * web 授权参数：ensureLogin 与 auth 工具 start_auth 的 web 分支共用。
 * 与 device 同理，避免工具层直连路径绕过国际站授权页改写。
 */
export function buildWebLoginOptions(
  siteHints: {
    region?: string;
    site?: string;
    envId?: string;
    fromCloudBaseLoginPage?: boolean;
  } = {},
  hooks: {
    /** toolbox 拉起浏览器后触发（0.9.3+），工具层据此提前返回 */
    onAwaitingCallback?: () => void;
    callbackTimeoutMs?: number;
  } = {},
): Record<string, unknown> {
  const resolvedSite: SiteId = resolveSite(
    siteHints.region,
    siteHints.site ?? process.env.TCB_SITE,
  );
  // MCP 是 stdio 协议：toolbox 的 console.log 会写进 JSON-RPC 流，
  // 授权链接（含设备标识）也不该回显到模型上下文，这里统一静默。
  const loginOptions: Record<string, unknown> = { flow: "web", silent: true };
  const rewrite = (url: string): string => {
    if (siteHints.fromCloudBaseLoginPage && resolvedSite === "domestic") {
      const urlWithParam = appendEnvIdParam(
        appendAllowNoEnvParam(url),
        siteHints.envId,
      );
      return `https://${SITE_REGION_MAP.domestic.authHost}/login?_redirect_uri=${encodeURIComponent(urlWithParam)}`;
    }
    let finalUrl = url;
    if (resolvedSite === "intl") {
      try {
        const parsed = new URL(url);
        parsed.host = SITE_REGION_MAP.intl.authHost;
        finalUrl = parsed.toString();
      } catch {
        finalUrl = url.replace("cloud.tencent.com", "tencentcloud.com");
      }
    }
    return appendEnvIdParam(appendAllowNoEnvParam(finalUrl), siteHints.envId);
  };

  loginOptions.getAuthUrl = (url: string) => rewrite(url);
  if (hooks.onAwaitingCallback) {
    loginOptions.onAwaitingCallback = hooks.onAwaitingCallback;
  }
  if (hooks.callbackTimeoutMs) {
    loginOptions.callbackTimeout = hooks.callbackTimeoutMs;
  }
  return loginOptions;
}

export async function ensureLogin(options?: EnsureLoginOptions) {
  debug("TENCENTCLOUD_SECRETID", { hasSecretId: !!process.env.TENCENTCLOUD_SECRETID });
  debug("CLOUDBASE_API_KEY", { hasApiKey: !!getCloudBaseApiKeyFromEnv() });

  const loginState = await peekLoginState({
    ignoreEnvVars: options?.ignoreEnvVars,
    site: options?.site,
    region: options?.region,
  });
  if (!loginState) {
    const resolvedAuthOptions = resolveAuthOptions({
      authMode: options?.authMode,
      clientId: options?.clientId,
      oauthEndpoint: options?.oauthEndpoint,
      oauthCustom: options?.oauthCustom,
      ignoreEnvVars: options?.ignoreEnvVars,
      serverAuthOptions: options?.serverAuthOptions,
    });
    const validationError = getAuthConfigValidationError(resolvedAuthOptions);
    if (validationError) {
      throw new Error(validationError);
    }

    const mode = resolvedAuthOptions.authMode;
    const loginOptions: Record<string, unknown> = { flow: mode };

    if (mode === "web") {
      Object.assign(
        loginOptions,
        buildWebLoginOptions(
          {
            region: options?.region,
            site: options?.site,
            envId: options?.envId,
            fromCloudBaseLoginPage: options?.fromCloudBaseLoginPage,
          },
          {
            callbackTimeoutMs: options?.callbackTimeoutMs,
          },
        ),
      );
    } else {
      // device 模式：与 auth 工具 start_auth device 分支共享 intl 端点覆写与授权页改写
      Object.assign(
        loginOptions,
        buildDeviceLoginOptions(resolvedAuthOptions, {
          region: options?.region,
          site: options?.site,
          envId: options?.envId,
        }),
      );
      if (options?.onDeviceCode) {
        loginOptions.onDeviceCode = (info: DeviceFlowAuthInfo) => {
          setPendingAuthProgressState(info, mode);
          options.onDeviceCode?.(info);
        };
      }
    }
    debug("beforeloginByWebAuth", { loginOptions });
    try {
      // toolbox writes the new credential as flat auth.json. Leave that shape unchanged.
      await auth.loginByWebAuth(
        loginOptions as Parameters<typeof auth.loginByWebAuth>[0],
      );
      tightenCredentialFilePermissions(globalCredentialFile);
      resolveAuthProgressState();
    } catch (error) {
      rejectAuthProgressState(error);
      throw error;
    }
    const loginState = await peekLoginState({
      ignoreEnvVars: options?.ignoreEnvVars,
      site: options?.site,
      region: options?.region,
    });
    debug("loginByWebAuth", { mode, hasLoginState: !!loginState });
    return loginState;
  } else {
    resolveAuthProgressState();
    return loginState;
  }
}

export async function getLoginState(options?: EnsureLoginOptions) {
  return ensureLogin(options);
}

/**
 * 退出登录：只清「当前生效的那一份」。
 *
 * 项目级凭据优先于账号级登录态，所以项目里有 API Key 时，登出只删项目文件、清掉
 * 回填的环境变量，账号登录原样保留（删完它自动接上）。再调一次才轮到全局。
 *
 * 不把 cwd 交给 toolbox 的 `logout()`：那个接口会**无条件先删全局凭据**，
 * 「退出本项目」不该把用户的账号级登录一起注销掉。
 */
export async function logout(_options?: { site?: string }): Promise<{
  removed: Array<"project" | "global">;
}> {
  // 先同步缓存再删：否则 toolbox 会把本进程启动时的陈旧快照写回盘，
  // 把外部（CLI / 宿主登录按钮）刚写入的凭据一起抹掉。
  dropStaleCredentialStoreCache();

  const removed: Array<"project" | "global"> = [];
  let projectRoot: string | undefined;
  try {
    projectRoot = requireProjectRoot();
  } catch {
    // 宿主配置目录等非法项目根：没有项目级凭据
    projectRoot = undefined;
  }

  const envApiKey = getCloudBaseApiKeyFromEnv();
  const hasProjectCredential = !!(projectRoot && readProjectCredentialFile(projectRoot));
  // env 里那份是用户自己设的（进程删不掉）时，既不算项目级生效，也不该顺手注销账号登录
  const projectInEffect =
    hasProjectCredential && (!envApiKey || isEnvCredentialRemovableByLogout());

  if (projectInEffect && projectRoot) {
    deleteProjectCredentialFile(projectRoot);
    clearAdoptedProjectEnv();
    removed.push("project");
  } else if (!envApiKey) {
    await auth.logout();
    removed.push("global");
  }

  credentialSource = null;
  // 登出后清掉上一次的环境绑定，避免显式凭据短路路径读到陈旧的 scope。
  credentialBinding = { scope: "account" };
  resetAuthProgressState();
  return { removed };
}
