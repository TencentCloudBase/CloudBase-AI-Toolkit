import { z } from "zod";
import { getCloudBaseManager, getEnvId, logCloudBaseResult } from "../cloudbase-manager.js";
import type { ExtendedMcpServer } from "../server-contract.js";
import { jsonContent } from "../utils/json-content.js";
import { isToolPayloadError } from "../utils/tool-result.js";
import { t, type MessageKey } from "../i18n/index.js";

const QUERY_APP_AUTH_ACTIONS = [
  "getLoginConfig",
  "listProviders",
  "getProvider",
  "getClientConfig",
  "getPublishableKey",
  "getStaticDomain",
  "listApiKeys",
  "listEmailTemplates",
  "getEmailTemplate",
] as const;

const MANAGE_APP_AUTH_ACTIONS = [
  "patchLoginStrategy",
  "addProvider",
  "updateProvider",
  "deleteProvider",
  "updateClientConfig",
  "ensurePublishableKey",
  "createApiKey",
  "deleteApiKey",
  "createCustomLoginKey",
  "resetEmailTemplate",
] as const;

const AUTH_USER_ACTIONS = ["list", "get", "create", "update", "delete"] as const;
const AUTH_USER_STATUSES = ["ACTIVE", "BLOCKED"] as const;
const EMAIL_TEMPLATE_TYPES = [
  "confirmation",
  "invite",
  "magic_link",
  "email_change",
  "recovery",
  "reauthentication",
] as const;

const COMMON_EMAIL_TEMPLATE_VARIABLES = [
  "ConfirmationURL",
  "Token",
  "TokenHash",
  "SiteURL",
  "Email",
  "Data",
  "RedirectTo",
];

const EMAIL_TEMPLATE_DEFINITIONS: Record<
  (typeof EMAIL_TEMPLATE_TYPES)[number],
  {
    subjectField: string;
    contentField: string;
    urlPathField?: string;
    variables: string[];
  }
> = {
  confirmation: {
    subjectField: "mailerSubjectsConfirmation",
    contentField: "mailerTemplatesConfirmationContent",
    urlPathField: "mailerUrlPathsConfirmation",
    variables: COMMON_EMAIL_TEMPLATE_VARIABLES,
  },
  invite: {
    subjectField: "mailerSubjectsInvite",
    contentField: "mailerTemplatesInviteContent",
    urlPathField: "mailerUrlPathsInvite",
    variables: COMMON_EMAIL_TEMPLATE_VARIABLES,
  },
  magic_link: {
    subjectField: "mailerSubjectsMagicLink",
    contentField: "mailerTemplatesMagicLinkContent",
    variables: COMMON_EMAIL_TEMPLATE_VARIABLES,
  },
  email_change: {
    subjectField: "mailerSubjectsEmailChange",
    contentField: "mailerTemplatesEmailChangeContent",
    urlPathField: "mailerUrlPathsEmailChange",
    variables: [...COMMON_EMAIL_TEMPLATE_VARIABLES, "NewEmail"],
  },
  recovery: {
    subjectField: "mailerSubjectsRecovery",
    contentField: "mailerTemplatesRecoveryContent",
    urlPathField: "mailerUrlPathsRecovery",
    variables: COMMON_EMAIL_TEMPLATE_VARIABLES,
  },
  reauthentication: {
    subjectField: "mailerSubjectsREAUTHENTICATION",
    contentField: "mailerTemplatesREAUTHENTICATIONContent",
    variables: COMMON_EMAIL_TEMPLATE_VARIABLES,
  },
};

const EMAIL_TEMPLATE_LABEL_KEYS: Record<
  (typeof EMAIL_TEMPLATE_TYPES)[number],
  MessageKey
> = {
  confirmation: "appAuth.emailTemplateLabels.confirmation",
  invite: "appAuth.emailTemplateLabels.invite",
  magic_link: "appAuth.emailTemplateLabels.magicLink",
  email_change: "appAuth.emailTemplateLabels.emailChange",
  recovery: "appAuth.emailTemplateLabels.recovery",
  reauthentication: "appAuth.emailTemplateLabels.reauthentication",
};

const AUTH_USER_COMMAND_HINTS: Record<
  (typeof AUTH_USER_ACTIONS)[number],
  { command: string; legacyCommand: string }
> = {
  list: { command: "tcb auth users list", legacyCommand: "tcb user list" },
  get: { command: "tcb auth users get", legacyCommand: "tcb user list --uids <id>" },
  create: { command: "tcb auth users create", legacyCommand: "tcb user create" },
  update: { command: "tcb auth users update", legacyCommand: "tcb user update" },
  delete: { command: "tcb auth users delete", legacyCommand: "tcb user delete" },
};

const APP_AUTH_KEY_TYPES = ["publish_key", "api_key"] as const;
const APP_AUTH_PROVIDER_TYPES = [
  "OAUTH",
  "OIDC",
  "SAML",
  "WX_MICRO_APP",
  "WX_QRCODE_MICRO_APP",
  "WX_CLOUDBASE_MICRO_APP",
  "WX_MP",
  "WX_OPEN",
  "WX_WORK_INTERNAL",
  "WX_WORK_AGENT",
  "WX_WORK_THIRD_PARTY",
  "WX_WORK_THIRD_PARTY_ASSOCIATION",
  "CUSTOM",
  "EMAIL",
] as const;

type QueryAppAuthAction = (typeof QUERY_APP_AUTH_ACTIONS)[number];
type ManageAppAuthAction = (typeof MANAGE_APP_AUTH_ACTIONS)[number];
type AuthUserAction = (typeof AUTH_USER_ACTIONS)[number];
type AuthUserStatus = (typeof AUTH_USER_STATUSES)[number];
type EmailTemplateType = (typeof EMAIL_TEMPLATE_TYPES)[number];
type AppAuthKeyType = (typeof APP_AUTH_KEY_TYPES)[number];
type AppAuthProviderType = (typeof APP_AUTH_PROVIDER_TYPES)[number];

const SUPABASE_LIKE_SDK_HINTS = {
  phoneOtp: "auth.signInWithOtp({ phone })",
  emailOtp: "auth.signInWithOtp({ email })",
  password: "auth.signInWithPassword({ username|email|phone, password })",
  signup: "auth.signUp({ phone|email, ... })",
  verifyOtp:
    "const { data, error } = await auth.signInWithOtp({ email })\nconst { data: loginData, error: loginError } = await data.verifyOtp({ token })",
  anonymous: "auth.signInAnonymously()",
} as const;

/** 输出用 SDK 提示：调用时经 t() 解析 caution，避免把词典 key 直接写入 JSON 输出 */
function buildSdkHints() {
  return {
    ...SUPABASE_LIKE_SDK_HINTS,
    caution: t("appAuth.sdkHintCaution"),
  };
}

function buildErrorEnvelope(error: unknown) {
  return {
    success: false,
    data: {},
    message: error instanceof Error ? error.message : String(error),
  };
}

function buildShortError(error: string) {
  return {
    success: false,
    error,
  };
}

function buildShortErrorWithCode(error: string, code: string) {
  return {
    success: false,
    error,
    code,
  };
}

/**
 * 后端在「应用认证模块未初始化」时返回的是
 * `[DescribeLoginConfig] PG环境 xxx 当前状态为 pending，请稍后重试`。
 *
 * 这句话把「模块没开」说成了「环境 pending」，并建议重试——实测有环境照着重试了
 * 11 小时、12 次调用全失败（同环境的 queryPgDatabase / manageHosting 均正常，
 * 说明环境本身是好的）。这里把它改写成可执行的两条路，并明确去掉「重试」动作。
 */
export function isAuthModulePendingError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /状态为\s*pending|status\s+is\s+pending|currently\s+pending/i.test(error.message);
}

function extractEnvIdFromMessage(message: string): string {
  const matched = message.match(/(?:PG)?环境\s+([A-Za-z0-9_-]{4,})/);
  return matched?.[1] ?? t("appAuth.unknownEnv");
}

export function buildAuthModulePendingEnvelope(error: Error) {
  const envId = extractEnvIdFromMessage(error.message);
  // 保留原始错误便于排查，但要摘掉「请稍后重试」——agent 会照这句话循环调用。
  const cause = error.message
    .replace(/[，,]\s*(请稍后重试|please try again later)\.?/gi, "")
    .trim();
  return {
    success: false,
    data: {},
    message: t("appAuth.authModulePending", { envId, cause }),
    next_step: t("appAuth.authModulePendingNextStep"),
  };
}
function normalizePlainObject(
  value: unknown,
  label: string,
): Record<string, unknown> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(t("appAuth.mustBeObject", { label }));
  }
  return value as Record<string, unknown>;
}

function normalizeLocalizedMessage(
  value: unknown,
  label: string,
  fallback?: string,
): Record<string, unknown> {
  if (typeof value === "string") {
    return { Message: value };
  }

  const normalized = normalizePlainObject(value, label);
  if (normalized) {
    return normalized;
  }

  if (fallback) {
    return { Message: fallback };
  }

  throw new Error(t("appAuth.mustBeStringOrObject", { label }));
}

function omitKeys(
  value: Record<string, unknown> | undefined,
  keys: string[],
): Record<string, unknown> | undefined {
  if (!value) {
    return undefined;
  }

  return Object.fromEntries(
    Object.entries(value).filter(([key]) => !keys.includes(key)),
  );
}

function extractLoginStrategyState(value: unknown): Record<string, unknown> {
  const source = normalizePlainObject(value, "loginStrategy") ?? {};
  const data = normalizePlainObject(source.Data, "loginStrategy.Data") ?? source;

  return {
    PhoneNumberLogin: Boolean(data.PhoneNumberLogin ?? data.PhoneLogin ?? false),
    EmailLogin: Boolean(data.EmailLogin ?? false),
    AnonymousLogin: Boolean(data.AnonymousLogin ?? false),
    UserNameLogin: Boolean(data.UserNameLogin ?? data.UsernameLogin ?? false),
    ...(data.SmsVerificationConfig ? { SmsVerificationConfig: data.SmsVerificationConfig } : {}),
    ...(typeof data.Mfa === "boolean" ? { Mfa: data.Mfa } : {}),
    ...(data.MfaConfig ? { MfaConfig: data.MfaConfig } : {}),
    ...(data.PwdUpdateStrategy ? { PwdUpdateStrategy: data.PwdUpdateStrategy } : {}),
  };
}

function normalizeLoginConfigPatch(value: Record<string, unknown>) {
  const {
    PhoneLogin,
    UsernameLogin,
    usernamePassword,
    email,
    anonymous,
    phone,
    ...rest
  } = value;

  return {
    ...rest,
    ...(typeof PhoneLogin === "boolean" ? { PhoneNumberLogin: PhoneLogin } : {}),
    ...(typeof UsernameLogin === "boolean" ? { UserNameLogin: UsernameLogin } : {}),
    ...(typeof usernamePassword === "boolean" ? { UserNameLogin: usernamePassword } : {}),
    ...(typeof email === "boolean" ? { EmailLogin: email } : {}),
    ...(typeof anonymous === "boolean" ? { AnonymousLogin: anonymous } : {}),
    ...(typeof phone === "boolean" ? { PhoneNumberLogin: phone } : {}),
  };
}

function buildLoginMethods(value: unknown) {
  const state = extractLoginStrategyState(value);
  return {
    usernamePassword: Boolean(state.UserNameLogin),
    email: Boolean(state.EmailLogin),
    anonymous: Boolean(state.AnonymousLogin),
    phone: Boolean(state.PhoneNumberLogin),
  };
}

function buildWebSdkHint(loginMethods: ReturnType<typeof buildLoginMethods>) {
  if (!loginMethods.usernamePassword) {
    return {
      blocked: true,
      reason: t("appAuth.webSdkBlockedReason"),
      nextStep: 'manageAppAuth({ action: "patchLoginStrategy", patch: { usernamePassword: true } })',
      accountInputType: "text",
      avoidEmailHelpers: true,
    };
  }

  return {
    blocked: false,
    register: t("appAuth.webSdkRegisterHint"),
    login: "auth.signInWithPassword({ username, password })",
    accountInputType: "text",
    avoidEmailHelpers: true,
  };
}

function buildLoginConfigNextStep(loginMethods: ReturnType<typeof buildLoginMethods>) {
  if (loginMethods.usernamePassword) {
    return undefined;
  }

  return {
    tool: "manageAppAuth",
    action: "patchLoginStrategy",
    patch: {
      usernamePassword: true,
    },
  };
}

/**
 * 短信验证码通道提示：开启 phone 登录只打开登录开关，验证码仍需用户自行接入短信服务商后才能发出。
 * 默认引导先用邮箱验证码跑通登录流程；需要短信时给出官方文档指引，不代填通道参数。
 */
function buildSmsHint(loginMethods: ReturnType<typeof buildLoginMethods>) {
  if (!loginMethods.phone) {
    return undefined;
  }

  return {
    defaultChannelReady: false,
    requiresCustomSmsProvider: true,
    message: t("appAuth.smsHint"),
  };
}

function extractProviders(value: unknown): Array<Record<string, unknown>> {
  const payload = normalizePlainObject(value, "providersResult");
  const providers = payload?.Providers ?? payload?.ProviderList ?? payload?.Data ?? [];
  return Array.isArray(providers) ? (providers as Array<Record<string, unknown>>) : [];
}

function extractStaticStores(value: unknown): Array<Record<string, unknown>> {
  const payload = normalizePlainObject(value, "staticStoreResult");
  const stores = payload?.Data ?? [];
  return Array.isArray(stores) ? (stores as Array<Record<string, unknown>>) : [];
}

function getNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function resolveStaticStoreDomain(store: Record<string, unknown> | undefined): string | null {
  return getNonEmptyString(store?.CdnDomain) ?? getNonEmptyString(store?.StaticDomain) ?? null;
}

function extractApiKeyList(value: unknown): Array<Record<string, unknown>> {
  const payload = normalizePlainObject(value, "apiKeyResult");
  const items = payload?.ApiKeyList ?? payload?.Data ?? [];
  return Array.isArray(items) ? (items as Array<Record<string, unknown>>) : [];
}

function findPublishableKey(value: unknown): Record<string, unknown> | null {
  const apiKeys = extractApiKeyList(value);
  return (
    apiKeys.find(
      (item) =>
        item.Name === "publish_key" ||
        item.KeyName === "publish_key" ||
        item.KeyType === "publish_key",
    ) ?? null
  );
}

function buildPublishableKeyResponse(
  envId: string,
  record: Record<string, unknown> | null,
  options?: { created?: boolean },
) {
  return {
    success: true,
    envId,
    sdkStyle: "supabase-like",
    sdkHints: buildSdkHints(),
    publishableKey:
      typeof record?.ApiKey === "string" ? record.ApiKey : null,
    keyId: typeof record?.KeyId === "string" ? record.KeyId : null,
    keyName:
      typeof record?.Name === "string"
        ? record.Name
        : typeof record?.KeyName === "string"
          ? record.KeyName
          : record
            ? "publish_key"
            : null,
    expireAt: typeof record?.ExpireAt === "string" ? record.ExpireAt : null,
    createdAt: typeof record?.CreateAt === "string" ? record.CreateAt : null,
    ...(typeof options?.created === "boolean" ? { created: options.created } : {}),
  };
}

function buildSupabaseLikeAuthResponse(payload: Record<string, unknown>) {
  return {
    ...payload,
    sdkStyle: "supabase-like",
    sdkHints: buildSdkHints(),
  };
}

function buildClientConfigResponse(
  envId: string,
  clientId: string,
  clientConfig: unknown,
) {
  return {
    success: true,
    envId,
    clientId,
    clientConfig,
  };
}

function formatAuthVersionLabel(version: string, authKind: string): string {
  if (version === "auth_v2") return t("appAuth.authVersionLabelV2");
  if (version === "auth_v3") return t("appAuth.authVersionLabelV3");
  if (version === "auth_v4") return t("appAuth.authVersionLabelV4");
  return authKind
    ? t("appAuth.authVersionLabelUnknownKind", { kind: authKind })
    : t("appAuth.authVersionLabelUnknown");
}

async function resolveEnvAuthVersion(
  cloudbase: Awaited<ReturnType<typeof getCloudBaseManager>>,
): Promise<{ version: string; authKind: string }> {
  const env = cloudbase.env as unknown as {
    getAuthVersion?: () => Promise<string | undefined>;
    getAuthKernel?: () => Promise<"legacy" | "v4">;
    getAuthKind?: () => string;
  };
  let version = "unknown";
  if (typeof env.getAuthVersion === "function") {
    const resolved = await env.getAuthVersion();
    if (resolved === "auth_v2" || resolved === "auth_v3" || resolved === "auth_v4") {
      version = resolved;
    }
  } else if (typeof env.getAuthKernel === "function") {
    version = (await env.getAuthKernel()) === "v4" ? "auth_v4" : "unknown";
  }
  const rawAuthKind =
    typeof env.getAuthKind === "function" ? env.getAuthKind() : "";
  const authKind = typeof rawAuthKind === "string" ? rawAuthKind : "";
  return { version, authKind };
}

/**
 * auth_v4 入口守卫：非 auth_v4（含无法判定）环境返回 CAPABILITY_UNAVAILABLE，
 * 并复用 CLI getAuthApp 的版本判定与 legacy 命令引导口径。
 */
async function buildAuthV4GuardPayload(
  cloudbase: Awaited<ReturnType<typeof getCloudBaseManager>>,
  envId: string,
  options: { command: string; legacyCommand?: string },
): Promise<Record<string, unknown> | null> {
  const { version, authKind } = await resolveEnvAuthVersion(cloudbase);
  if (version === "auth_v4") {
    return null;
  }

  if (version === "unknown") {
    const reason = authKind
      ? t("appAuth.authVersionUnknownKindReason", { kind: authKind })
      : t("appAuth.authVersionUnknownMissingReason");
    const solution = [
      t("appAuth.authV4UnknownSolutionConfirmEnv", { envId }),
      t("appAuth.authV4UnknownSolutionCheckConfig"),
    ];
    return {
      success: false,
      errorCode: "CAPABILITY_UNAVAILABLE",
      message: t("appAuth.authV4UnknownMessage", {
        envId,
        reason,
        command: options.command,
      }),
      next_step: solution.join(" / "),
      solution,
      data: {
        envId,
        authVersion: version,
        ...(authKind ? { authKind } : {}),
        command: options.command,
      },
    };
  }

  const versionLabel = formatAuthVersionLabel(version, authKind);
  const solution = options.legacyCommand
    ? [
        t("appAuth.authV4LegacySolution", {
          version: versionLabel,
          command: options.legacyCommand,
        }),
      ]
    : [t("appAuth.authV4ConsoleSolution", { version: versionLabel })];

  return {
    success: false,
    errorCode: "CAPABILITY_UNAVAILABLE",
    message: t("appAuth.authV4UnsupportedMessage", {
      version: versionLabel,
      command: options.command,
    }),
    next_step: solution.join(" / "),
    solution,
    data: {
      envId,
      authVersion: version,
      ...(authKind ? { authKind } : {}),
      command: options.command,
      ...(options.legacyCommand ? { legacyCommand: options.legacyCommand } : {}),
    },
  };
}

function normalizeAuthConfigForTemplates(value: unknown): Record<string, unknown> {
  const source = normalizePlainObject(value, "authConfig") ?? {};
  const normalized: Record<string, unknown> = {};
  for (const [key, fieldValue] of Object.entries(source)) {
    normalized[key.toLowerCase()] = fieldValue;
  }
  return normalized;
}

async function loadAuthEmailTemplateConfig(
  cloudbase: Awaited<ReturnType<typeof getCloudBaseManager>>,
): Promise<Record<string, unknown>> {
  const result = normalizePlainObject(
    await cloudbase.env.describeAuthConfig(),
    "describeAuthConfigResult",
  );
  const rawConfig = result?.Config ?? result?.config ?? result ?? {};
  return normalizeAuthConfigForTemplates(rawConfig);
}

function readEmailTemplateStringField(
  config: Record<string, unknown>,
  field: string | undefined,
): string | null {
  if (!field) {
    return null;
  }
  const value = config[field.toLowerCase()];
  return typeof value === "string" ? value : null;
}

function buildEmailTemplateSummary(
  type: EmailTemplateType,
  config: Record<string, unknown>,
) {
  const definition = EMAIL_TEMPLATE_DEFINITIONS[type];
  const content = readEmailTemplateStringField(config, definition.contentField);
  return {
    type,
    label: t(EMAIL_TEMPLATE_LABEL_KEYS[type]),
    subject: readEmailTemplateStringField(config, definition.subjectField),
    urlPath: readEmailTemplateStringField(config, definition.urlPathField),
    contentLength: content?.length ?? 0,
    resetSupported: true,
    supportedVariables: definition.variables.map((name) => `{{ .${name} }}`),
    configFields: {
      subject: definition.subjectField,
      content: definition.contentField,
      urlPath: definition.urlPathField ?? null,
    },
  };
}

function buildEmailTemplateDetail(
  type: EmailTemplateType,
  config: Record<string, unknown>,
) {
  const definition = EMAIL_TEMPLATE_DEFINITIONS[type];
  return {
    ...buildEmailTemplateSummary(type, config),
    content: readEmailTemplateStringField(config, definition.contentField),
  };
}

function normalizeBanDuration(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(t("appAuth.invalidBanDurationEmpty"));
  }
  const value = raw.trim();
  if (value.length > 32) {
    throw new Error(t("appAuth.invalidBanDurationLength"));
  }
  const lower = value.toLowerCase();
  if (lower === "none") return "none";
  if (lower === "permanent") return "876000h";
  const matched = /^(\d+)([hd])$/i.exec(value);
  if (!matched) {
    throw new Error(t("appAuth.invalidBanDuration", { value }));
  }
  const amount = Number(matched[1]);
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error(t("appAuth.invalidBanDurationPositive"));
  }
  const hours = matched[2].toLowerCase() === "d" ? amount * 24 : amount;
  const normalized = `${hours}h`;
  if (!Number.isSafeInteger(hours) || normalized.length > 32) {
    throw new Error(t("appAuth.invalidBanDurationLength"));
  }
  return normalized;
}

function normalizeUserMetadataValue(
  value: unknown,
): Record<string, unknown> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === "string") {
    const raw = value.trim();
    if (!raw) {
      return undefined;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(t("appAuth.invalidUserMetadata"));
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(t("appAuth.invalidUserMetadata"));
    }
    return parsed as Record<string, unknown>;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(t("appAuth.invalidUserMetadata"));
  }
  return value as Record<string, unknown>;
}

function isSensitiveAuthUserField(key: string): boolean {
  const normalized = key.replace(/[_-]/g, "").toLowerCase();
  return (
    normalized.includes("password") ||
    normalized.includes("passwd") ||
    normalized.includes("secret") ||
    normalized.endsWith("token")
  );
}

function stripSensitiveAuthUserFields(user: unknown): Record<string, unknown> {
  const record = normalizePlainObject(user, "authUser") ?? {};
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (!isSensitiveAuthUserField(key)) {
      rest[key] = value;
    }
  }
  return rest;
}

function readUpdatedAuthUserString(
  value: unknown,
  labelKey: MessageKey,
  maxLength?: number,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed) {
    throw new Error(t(labelKey));
  }
  if (typeof maxLength === "number" && trimmed.length > maxLength) {
    throw new Error(t(labelKey));
  }
  return trimmed;
}

async function getActiveEnvId(cloudBaseOptions?: Record<string, unknown>) {
  try {
    return await getEnvId(cloudBaseOptions as any);
  } catch (error) {
    const payload =
      isToolPayloadError(error)
        ? error.payload
        : normalizePlainObject((error as any)?.payload, "error.payload");
    if (payload?.code === "ENV_REQUIRED") {
      const nextError = new Error(t("appAuth.noActiveEnv"));
      (nextError as Error & { code?: string }).code = "ENV_REQUIRED";
      throw nextError;
    }
    if (payload?.code === "AUTH_REQUIRED") {
      const nextError = new Error(t("appAuth.authRequired"));
      (nextError as Error & { code?: string }).code = "AUTH_REQUIRED";
      throw nextError;
    }
    throw error;
  }
}

function isResourceInUseError(error: unknown) {
  if (!error || typeof error !== "object") {
    return false;
  }

  const candidate = error as { code?: unknown; message?: unknown; name?: unknown };
  const code = typeof candidate.code === "string" ? candidate.code : "";
  const name = typeof candidate.name === "string" ? candidate.name : "";
  const message = typeof candidate.message === "string" ? candidate.message : "";
  const haystack = `${code} ${name} ${message}`;

  return /ResourceInUse/i.test(haystack);
}
export function registerAppAuthTools(server: ExtendedMcpServer) {
  const cloudBaseOptions = server.cloudBaseOptions;
  const getManager = () => getCloudBaseManager({ cloudBaseOptions });

  const withEnvelope = async (handler: () => Promise<Record<string, unknown>>) => {
    try {
      return jsonContent(await handler());
    } catch (error) {
      // 先于其它分支：后端把「认证模块未初始化」说成「环境 pending，请稍后重试」，
      // 原样透出会让 agent 无限重试（见 isAuthModulePendingError 注释）。
      if (isAuthModulePendingError(error)) {
        return jsonContent(buildAuthModulePendingEnvelope(error as Error));
      }
      if (error instanceof Error && (error.message === t("appAuth.noActiveEnv") || error.message === t("appAuth.authRequired"))) {
        const code = (error as Error & { code?: string }).code;
        if (code) {
          return jsonContent(buildShortErrorWithCode(error.message, code));
        }
        return jsonContent(buildShortError(error.message));
      }
      return jsonContent(buildErrorEnvelope(error));
    }
  };

  // Best-effort inventory read used to verify whether CreateApiKey really produced a new key.
  // A failure here must not block key creation, so it returns null to mark "unknown"
  // rather than an empty list, which would be indistinguishable from "no keys exist".
  const listApiKeyRecords = async (
    cloudbase: Awaited<ReturnType<typeof getManager>>,
    keyType: AppAuthKeyType,
  ): Promise<Array<Record<string, unknown>> | null> => {
    try {
      const result = await cloudbase.env.describeApiKeyList({
        KeyType: keyType,
        PageNumber: 1,
        PageSize: 50,
      });
      return extractApiKeyList(result);
    } catch {
      return null;
    }
  };

  const listApiKeyIds = async (
    cloudbase: Awaited<ReturnType<typeof getManager>>,
    keyType: AppAuthKeyType,
  ) => {
    const records = await listApiKeyRecords(cloudbase, keyType);
    if (records === null) {
      return null;
    }
    return new Set(
      records
        .map((item) => (typeof item.KeyId === "string" ? item.KeyId : null))
        .filter((item): item is string => item !== null),
    );
  };

  const describePublishableKey = async (cloudbase: Awaited<ReturnType<typeof getManager>>, envId: string) => {
    const result = await cloudbase.env.describeApiKeyList({ KeyType: "publish_key", PageNumber: 1, PageSize: 10 });

    return {
      result,
      record: findPublishableKey(result),
    };
  };

  server.registerTool?.(
    "queryAppAuth",
    {
      title: "appAuth.queryTitle",
      description: "appAuth.queryDescription",
      inputSchema: {
        action: z.enum(QUERY_APP_AUTH_ACTIONS),
        providerId: z.string().optional().describe("appAuth.schema.queryProviderId"),
        clientId: z
          .string()
          .optional()
          .describe("appAuth.schema.queryClientId"),
        keyType: z
          .enum(APP_AUTH_KEY_TYPES)
          .optional()
          .describe("appAuth.schema.queryKeyType"),
        pageNumber: z.number().int().positive().optional().describe("appAuth.schema.pageNumber"),
        pageSize: z.number().int().positive().optional().describe("appAuth.schema.pageSize"),
        template: z
          .enum(EMAIL_TEMPLATE_TYPES)
          .optional()
          .describe("appAuth.schema.template"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
        category: "auth",
      },
    },
    async ({
      action,
      providerId,
      clientId,
      keyType,
      pageNumber,
      pageSize,
      template,
    }: {
      action: QueryAppAuthAction;
      providerId?: string;
      clientId?: string;
      keyType?: AppAuthKeyType;
      pageNumber?: number;
      pageSize?: number;
      template?: EmailTemplateType;
    }) =>
      withEnvelope(async () => {
        const envId = await getActiveEnvId(cloudBaseOptions as Record<string, unknown>);
        const cloudbase = await getManager();

        switch (action) {
          case "getLoginConfig": {
            const result = await cloudbase.env.getLoginConfig();
            logCloudBaseResult(server.logger, result);
            const loginMethods = buildLoginMethods(result);
            const nextStep = buildLoginConfigNextStep(loginMethods);
            const webSdkHint = buildWebSdkHint(loginMethods);
            const smsHint = buildSmsHint(loginMethods);
            return buildSupabaseLikeAuthResponse({
              success: true,
              envId,
              loginMethods,
              ...(nextStep ? { next_step: nextStep } : {}),
              ...(webSdkHint ? { webSdkHint } : {}),
              ...(smsHint ? { smsHint } : {}),
            });
          }
          case "listProviders": {
            const result = await cloudbase.env.getProviders();
            return {
              success: true,
              envId,
              providers: extractProviders(result),
            };
          }
          case "getProvider": {
            if (!providerId) {
              throw new Error(t("appAuth.paramRequired", { action: "getProvider", param: "providerId" }));
            }

            const result = await cloudbase.env.getProviders();
            const provider =
              extractProviders(result).find(
                (item) => item.Id === providerId || item.id === providerId,
              ) ?? null;

            return {
              success: true,
              envId,
              providerId,
              provider,
            };
          }
          case "getClientConfig": {
            const clientRecordId = clientId ?? envId;
            const result = await cloudbase.env.describeClient(clientRecordId);
            return buildClientConfigResponse(envId, clientRecordId, result);
          }
          case "getPublishableKey": {
            const { record } = await describePublishableKey(cloudbase, envId);
            return buildPublishableKeyResponse(envId, record);
          }
          case "getStaticDomain": {
            const service = cloudbase.commonService("tcb", "2018-06-08");
            const result = await service.call({
              Action: "DescribeStaticStore",
              Param: { EnvId: envId },
            });
            logCloudBaseResult(server.logger, result);
            const stores = extractStaticStores(result);
            const primaryDomain = resolveStaticStoreDomain(stores[0]);

            return {
              success: true,
              envId,
              cdnDomain: primaryDomain,
              staticDomain: primaryDomain,
              staticStores: stores,
            };
          }
          case "listApiKeys": {
            const currentPageNumber = pageNumber ?? 1;
            const currentPageSize = pageSize ?? 20;
            const result = await cloudbase.env.describeApiKeyList({
              ...(keyType ? { KeyType: keyType } : {}),
              PageNumber: currentPageNumber,
              PageSize: currentPageSize,
            });
            logCloudBaseResult(server.logger, result);
            const apiKeys = extractApiKeyList(result);

            return {
              success: true,
              envId,
              ...(keyType ? { keyType } : {}),
              apiKeys,
              total: typeof (result as { Total?: unknown }).Total === "number"
                ? (result as { Total: number }).Total
                : apiKeys.length,
              pageNumber: currentPageNumber,
              pageSize: currentPageSize,
            };
          }
          case "listEmailTemplates": {
            const guard = await buildAuthV4GuardPayload(cloudbase, envId, {
              command: "tcb auth email-template list",
            });
            if (guard) {
              return guard;
            }
            const config = await loadAuthEmailTemplateConfig(cloudbase);
            return {
              success: true,
              envId,
              templates: EMAIL_TEMPLATE_TYPES.map((type) =>
                buildEmailTemplateSummary(type, config),
              ),
            };
          }
          case "getEmailTemplate": {
            if (!template) {
              throw new Error(
                t("appAuth.paramRequired", { action: "getEmailTemplate", param: "template" }),
              );
            }
            const guard = await buildAuthV4GuardPayload(cloudbase, envId, {
              command: "tcb auth email-template get",
            });
            if (guard) {
              return guard;
            }
            const config = await loadAuthEmailTemplateConfig(cloudbase);
            return {
              success: true,
              envId,
              emailTemplate: buildEmailTemplateDetail(template, config),
            };
          }
        }
      }),
  );

  server.registerTool?.(
    "manageAppAuth",
    {
      title: "appAuth.manageTitle",
      description: "appAuth.manageDescription",
      inputSchema: {
        action: z.enum(MANAGE_APP_AUTH_ACTIONS),
        patch: z
          .record(z.string(), z.any())
          .optional()
          .describe("appAuth.schema.patch"),
        providerId: z.string().optional().describe("appAuth.schema.manageProviderId"),
        providerType: z
          .enum(APP_AUTH_PROVIDER_TYPES)
          .optional()
          .describe("appAuth.schema.providerType"),
        displayName: z
          .union([z.string(), z.record(z.string(), z.any())])
          .optional()
          .describe("appAuth.schema.displayName"),
        clientId: z
          .string()
          .optional()
          .describe("appAuth.schema.manageClientId"),
        config: z.record(z.string(), z.any()).optional().describe("appAuth.schema.config"),
        keyType: z
          .enum(APP_AUTH_KEY_TYPES)
          .optional()
          .describe("appAuth.schema.manageKeyType"),
        keyName: z
          .string()
          .optional()
          .describe("appAuth.schema.keyName"),
        expireIn: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("appAuth.schema.expireIn"),
        keyId: z.string().optional().describe("appAuth.schema.keyId"),
        template: z
          .enum(EMAIL_TEMPLATE_TYPES)
          .optional()
          .describe("appAuth.schema.template"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
        category: "auth",
      },
    },
    async ({
      action,
      patch,
      providerId,
      providerType,
      displayName,
      clientId,
      config,
      keyType,
      keyName,
      expireIn,
      keyId,
      template,
    }: {
      action: ManageAppAuthAction;
      patch?: Record<string, unknown>;
      providerId?: string;
      providerType?: AppAuthProviderType;
      displayName?: string | Record<string, unknown>;
      clientId?: string;
      config?: Record<string, unknown>;
      keyType?: AppAuthKeyType;
      keyName?: string;
      expireIn?: number;
      keyId?: string;
      template?: EmailTemplateType;
    }) =>
      withEnvelope(async () => {
        const envId = await getActiveEnvId(cloudBaseOptions as Record<string, unknown>);
        const cloudbase = await getManager();

        switch (action) {
          case "patchLoginStrategy": {
            const input = normalizePlainObject(patch, "patch");
            const normalized = input ? normalizeLoginConfigPatch(input) : undefined;
            if (!normalized) {
              throw new Error(t("appAuth.paramRequired", { action: "patchLoginStrategy", param: "patch" }));
            }

            const current = await cloudbase.env.getLoginConfig();
            const merged = {
              ...extractLoginStrategyState(current),
              ...normalized,
            };
            const result = await cloudbase.env.modifyLoginConfig(merged as any);
            logCloudBaseResult(server.logger, result);

            const confirmed = await cloudbase.env.getLoginConfig();
            logCloudBaseResult(server.logger, confirmed);
            const loginMethods = buildLoginMethods(confirmed);
            const nextStep = buildLoginConfigNextStep(loginMethods);
            const webSdkHint = buildWebSdkHint(loginMethods);
            const smsHint = buildSmsHint(loginMethods);
            return buildSupabaseLikeAuthResponse({
              success: true,
              envId,
              loginMethods,
              ...(nextStep ? { next_step: nextStep } : {}),
              ...(webSdkHint ? { webSdkHint } : {}),
              ...(smsHint ? { smsHint } : {}),
            });
          }
          case "addProvider": {
            const normalized = omitKeys(normalizePlainObject(config, "config"), ["EnvId"]);
            if (!providerType) {
              throw new Error(t("appAuth.paramRequired", { action: "addProvider", param: "providerType" }));
            }

            const localizedDisplayName = normalizeLocalizedMessage(
              displayName,
              "displayName",
              providerId ?? providerType,
            );
            const result = await cloudbase.env.addProvider({
              ...(providerId ? { Id: providerId } : {}),
              Name: localizedDisplayName as any,
              ProviderType: providerType,
              ...(normalized ? { Config: normalized as any } : {}),
            } as any);
            logCloudBaseResult(server.logger, result);
            const addProviderResult = normalizePlainObject(result, "addProviderResult") ?? {};

            return {
              success: true,
              envId,
              providerId:
                providerId ??
                (typeof addProviderResult.Id === "string" ? addProviderResult.Id : null),
              providerType,
            };
          }
          case "updateProvider": {
            const normalized = omitKeys(normalizePlainObject(config, "config"), ["EnvId", "Id"]);
            if (!providerId) {
              throw new Error(t("appAuth.paramRequired", { action: "updateProvider", param: "providerId" }));
            }
            if (!normalized) {
              throw new Error(t("appAuth.paramRequired", { action: "updateProvider", param: "config" }));
            }

            await cloudbase.env.modifyProvider({ Id: providerId, ...normalized });

            return {
              success: true,
              envId,
              providerId,
            };
          }
          case "deleteProvider": {
            if (!providerId) {
              throw new Error(t("appAuth.paramRequired", { action: "deleteProvider", param: "providerId" }));
            }

            const result = await cloudbase.env.deleteProvider(providerId);
            logCloudBaseResult(server.logger, result);

            return {
              success: true,
              envId,
              providerId,
              deleted: true,
            };
          }
          case "updateClientConfig": {
            const normalized = omitKeys(normalizePlainObject(config, "config"), ["EnvId", "Id"]);
            if (!normalized) {
              throw new Error(t("appAuth.paramRequired", { action, param: "config" }));
            }

            const clientRecordId = clientId ?? envId;
            await cloudbase.env.modifyClient({ Id: clientRecordId, ...normalized });
            const confirmed = await cloudbase.env.describeClient(clientRecordId);

            return buildClientConfigResponse(envId, clientRecordId, confirmed);
          }
          case "ensurePublishableKey": {
            const existing = await describePublishableKey(cloudbase, envId);
            if (existing.record) {
              return buildPublishableKeyResponse(envId, existing.record, { created: false });
            }

            let created: unknown;
            try {
              created = await cloudbase.env.createApiKey({ KeyType: "publish_key" });
            } catch (error) {
              if (!isResourceInUseError(error)) {
                throw error;
              }

              const reread = await describePublishableKey(cloudbase, envId);
              if (!reread.record) {
                throw error;
              }
              return buildPublishableKeyResponse(envId, reread.record, { created: false });
            }

            return buildPublishableKeyResponse(envId, normalizePlainObject(created, "createdApiKey") ?? null, {
              created: true,
            });
          }
          case "createApiKey": {
            const effectiveKeyType = keyType ?? "publish_key";
            const before = await listApiKeyIds(cloudbase, effectiveKeyType);

            const result = await cloudbase.env.createApiKey({
              KeyType: effectiveKeyType,
              ...(keyName ? { KeyName: keyName } : {}),
              ...(typeof expireIn === "number" ? { ExpireIn: expireIn } : {}),
            });
            logCloudBaseResult(server.logger, result);
            const createApiKeyResult = normalizePlainObject(result, "createApiKeyResult") ?? {};

            const resultKeyId =
              typeof createApiKeyResult.KeyId === "string" ? createApiKeyResult.KeyId : null;
            const created =
              before === null || resultKeyId === null ? null : !before.has(resultKeyId);

            // The backend is the only source of truth for the stored name / expiry:
            // re-read the key record instead of echoing back the request parameters.
            const serverRecord = resultKeyId
              ? (await listApiKeyRecords(cloudbase, effectiveKeyType))?.find(
                  (item) => item.KeyId === resultKeyId,
                ) ?? null
              : null;

            const keyNameSource = serverRecord ?? createApiKeyResult;
            const resolvedKeyName =
              getNonEmptyString(keyNameSource.Name) ??
              getNonEmptyString(keyNameSource.KeyName) ??
              null;
            const resolvedExpireAt =
              getNonEmptyString(serverRecord?.ExpireAt) ??
              getNonEmptyString(createApiKeyResult.ExpireAt) ??
              null;
            const resolvedCreatedAt =
              getNonEmptyString(serverRecord?.CreateAt) ??
              getNonEmptyString(createApiKeyResult.CreateAt) ??
              null;

            const warnings: string[] = [];
            if (created === false) {
              warnings.push(
                t("appAuth.warnKeyReused", { keyType: effectiveKeyType, keyId: resultKeyId ?? "unknown" }),
              );
            }
            if (keyName && resolvedKeyName !== null && resolvedKeyName !== keyName) {
              warnings.push(
                t("appAuth.warnKeyNameIgnored", { keyName, resolvedKeyName }),
              );
            }
            if (typeof expireIn === "number" && created === false) {
              warnings.push(
                t("appAuth.warnExpireInIgnored", {
                  expireIn,
                  expireAt: resolvedExpireAt ?? "unknown",
                }),
              );
            }

            return {
              success: true,
              envId,
              keyType: effectiveKeyType,
              keyId: resultKeyId,
              keyName: resolvedKeyName,
              apiKey:
                typeof createApiKeyResult.ApiKey === "string" ? createApiKeyResult.ApiKey : null,
              expireAt: resolvedExpireAt,
              createdAt: resolvedCreatedAt,
              ...(typeof created === "boolean" ? { created } : {}),
              ...(warnings.length > 0 ? { warnings } : {}),
            };
          }
          case "deleteApiKey": {
            if (!keyId) {
              throw new Error(t("appAuth.paramRequired", { action: "deleteApiKey", param: "keyId" }));
            }

            const result = await cloudbase.env.deleteApiKey(keyId);
            logCloudBaseResult(server.logger, result);

            return {
              success: true,
              envId,
              keyId,
              deleted: true,
            };
          }
          case "createCustomLoginKey": {
            const result = await cloudbase.env.createCustomLoginKey();
            logCloudBaseResult(server.logger, result);
            return {
              success: true,
              envId,
              privateKey: result.PrivateKey,
              keyId: result.KeyID,
            };
          }
          case "resetEmailTemplate": {
            if (!template) {
              throw new Error(
                t("appAuth.paramRequired", { action: "resetEmailTemplate", param: "template" }),
              );
            }
            const guard = await buildAuthV4GuardPayload(cloudbase, envId, {
              command: "tcb auth email-template reset",
            });
            if (guard) {
              return guard;
            }
            const result = await cloudbase.env.modifyAuthEmailTemplate({ Template: template });
            logCloudBaseResult(server.logger, result);
            const requestId = normalizePlainObject(result, "emailTemplateReset")?.RequestId;
            return {
              success: true,
              envId,
              template,
              reset: true,
              ...(typeof requestId === "string" ? { requestId } : {}),
            };
          }
        }
      }),
  );

  server.registerTool?.(
    "manageAuthUsers",
    {
      title: "appAuth.authUsersTitle",
      description: "appAuth.authUsersDescription",
      inputSchema: {
        action: z.enum(AUTH_USER_ACTIONS),
        userId: z.string().optional().describe("appAuth.schema.userId"),
        ids: z
          .array(z.string())
          .max(100)
          .optional()
          .describe("appAuth.schema.ids"),
        email: z.string().optional().describe("appAuth.schema.email"),
        phone: z.string().optional().describe("appAuth.schema.phone"),
        username: z.string().optional().describe("appAuth.schema.username"),
        nickname: z.string().optional().describe("appAuth.schema.nickname"),
        password: z.string().optional().describe("appAuth.schema.password"),
        status: z
          .enum(AUTH_USER_STATUSES)
          .optional()
          .describe("appAuth.schema.userStatus"),
        banDuration: z.string().optional().describe("appAuth.schema.banDuration"),
        soft: z.boolean().optional().describe("appAuth.schema.soft"),
        userMetadata: z
          .union([z.record(z.string(), z.any()), z.string()])
          .optional()
          .describe("appAuth.schema.userMetadata"),
        emailFilter: z.string().optional().describe("appAuth.schema.emailFilter"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("appAuth.schema.limit"),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("appAuth.schema.offset"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
        category: "auth",
      },
    },
    async ({
      action,
      userId,
      ids,
      email,
      phone,
      username,
      nickname,
      password,
      status,
      banDuration,
      soft,
      userMetadata,
      emailFilter,
      limit,
      offset,
    }: {
      action: AuthUserAction;
      userId?: string;
      ids?: string[];
      email?: string;
      phone?: string;
      username?: string;
      nickname?: string;
      password?: string;
      status?: AuthUserStatus;
      banDuration?: string;
      soft?: boolean;
      userMetadata?: Record<string, unknown> | string;
      emailFilter?: string;
      limit?: number;
      offset?: number;
    }) =>
      withEnvelope(async () => {
        const envId = await getActiveEnvId(cloudBaseOptions as Record<string, unknown>);
        const cloudbase = await getManager();
        const guard = await buildAuthV4GuardPayload(
          cloudbase,
          envId,
          AUTH_USER_COMMAND_HINTS[action],
        );
        if (guard) {
          return guard;
        }

        switch (action) {
          case "list": {
            const currentLimit = limit ?? 20;
            const currentOffset = offset ?? 0;
            if (!Number.isInteger(currentLimit) || currentLimit < 1 || currentLimit > 100) {
              throw new Error(t("appAuth.invalidLimit"));
            }
            if (!Number.isInteger(currentOffset) || currentOffset < 0) {
              throw new Error(t("appAuth.invalidOffset"));
            }
            const trimmedFilter = typeof emailFilter === "string" ? emailFilter.trim() : "";
            if (trimmedFilter.length > 320) {
              throw new Error(t("appAuth.invalidEmailFilter"));
            }
            const result = await cloudbase.env.authUsers.list({
              limit: currentLimit,
              offset: currentOffset,
              ...(trimmedFilter ? { email: trimmedFilter } : {}),
            });
            const record = normalizePlainObject(result, "authUsersList") ?? {};
            const users = Array.isArray(record.users)
              ? record.users.map(stripSensitiveAuthUserFields)
              : [];
            return {
              success: true,
              envId,
              users,
              total: typeof record.total === "number" ? record.total : users.length,
              limit: currentLimit,
              offset: currentOffset,
            };
          }
          case "get": {
            const normalizedUserId = typeof userId === "string" ? userId.trim() : "";
            if (!normalizedUserId) {
              throw new Error(
                t("appAuth.paramRequired", { action: "get", param: "userId" }),
              );
            }
            const user = await cloudbase.env.authUsers.get({ id: normalizedUserId });
            return {
              success: true,
              envId,
              userId: normalizedUserId,
              user: stripSensitiveAuthUserFields(user),
            };
          }
          case "create": {
            const normalizedEmail = typeof email === "string" ? email.trim() : "";
            const normalizedPhone = typeof phone === "string" ? phone.trim() : "";
            if (!normalizedEmail && !normalizedPhone) {
              throw new Error(t("appAuth.emailPhoneRequired"));
            }
            if (normalizedEmail.length > 320) {
              throw new Error(t("appAuth.invalidEmail"));
            }
            if (normalizedPhone.length > 32) {
              throw new Error(t("appAuth.invalidPhone"));
            }
            if (
              password !== undefined &&
              (password.trim().length === 0 || password.length > 128)
            ) {
              throw new Error(t("appAuth.invalidPassword"));
            }
            if (nickname !== undefined && (nickname.length < 2 || nickname.length > 64)) {
              throw new Error(t("appAuth.invalidNickname"));
            }
            if (username !== undefined && (username.length < 1 || username.length > 64)) {
              throw new Error(t("appAuth.invalidUsername"));
            }
            const metadata = normalizeUserMetadataValue(userMetadata);
            const user = await cloudbase.env.authUsers.create({
              ...(normalizedEmail ? { email: normalizedEmail } : {}),
              ...(normalizedPhone ? { phone: normalizedPhone } : {}),
              ...(password !== undefined ? { password } : {}),
              ...(username ? { username } : {}),
              ...(nickname ? { nickname } : {}),
              ...(metadata !== undefined ? { userMetadata: metadata } : {}),
            });
            return {
              success: true,
              envId,
              user: stripSensitiveAuthUserFields(user),
            };
          }
          case "update": {
            const normalizedUserId = typeof userId === "string" ? userId.trim() : "";
            if (!normalizedUserId) {
              throw new Error(
                t("appAuth.paramRequired", { action: "update", param: "userId" }),
              );
            }
            const statusRaw = typeof status === "string" ? status.trim().toUpperCase() : "";
            const hasStatus = statusRaw.length > 0;
            const hasBanDuration = banDuration !== undefined;
            if (hasStatus && hasBanDuration) {
              throw new Error(t("appAuth.statusBanDurationConflict"));
            }
            if (hasStatus && statusRaw !== "ACTIVE" && statusRaw !== "BLOCKED") {
              throw new Error(t("appAuth.invalidStatus"));
            }
            const effectiveStatus = hasStatus ? (statusRaw as AuthUserStatus) : undefined;
            const normalizedEmail = readUpdatedAuthUserString(
              email,
              "appAuth.invalidEmail",
              320,
            );
            const normalizedPhone = readUpdatedAuthUserString(
              phone,
              "appAuth.invalidPhone",
              32,
            );
            const normalizedNickname = readUpdatedAuthUserString(
              nickname,
              "appAuth.invalidNickname",
            );
            if (
              normalizedNickname !== undefined &&
              (normalizedNickname.length < 2 || normalizedNickname.length > 64)
            ) {
              throw new Error(t("appAuth.invalidNickname"));
            }
            if (
              password !== undefined &&
              (password.trim().length === 0 || password.length > 128)
            ) {
              throw new Error(t("appAuth.invalidPassword"));
            }
            const normalizedBanDuration = hasBanDuration
              ? normalizeBanDuration(banDuration)
              : undefined;
            const metadata = normalizeUserMetadataValue(userMetadata);
            const hasAny =
              normalizedEmail !== undefined ||
              normalizedPhone !== undefined ||
              normalizedNickname !== undefined ||
              password !== undefined ||
              hasStatus ||
              hasBanDuration ||
              metadata !== undefined;
            if (!hasAny) {
              throw new Error(t("appAuth.updateFieldsRequired"));
            }
            const user = await cloudbase.env.authUsers.update({
              id: normalizedUserId,
              ...(normalizedEmail !== undefined ? { email: normalizedEmail } : {}),
              ...(normalizedPhone !== undefined ? { phone: normalizedPhone } : {}),
              ...(password !== undefined ? { password } : {}),
              ...(normalizedNickname !== undefined ? { nickname: normalizedNickname } : {}),
              ...(metadata !== undefined ? { userMetadata: metadata } : {}),
              ...(effectiveStatus ? { status: effectiveStatus } : {}),
              ...(normalizedBanDuration !== undefined
                ? { banDuration: normalizedBanDuration }
                : {}),
            });
            return {
              success: true,
              envId,
              userId: normalizedUserId,
              user: stripSensitiveAuthUserFields(user),
            };
          }
          case "delete": {
            const normalizedIds = Array.isArray(ids)
              ? ids.map((id) => (typeof id === "string" ? id.trim() : ""))
              : [];
            if (normalizedIds.length === 0 || normalizedIds.some((id) => !id)) {
              throw new Error(
                t("appAuth.paramRequired", { action: "delete", param: "ids" }),
              );
            }
            if (normalizedIds.length > 100) {
              throw new Error(t("appAuth.idsTooMany"));
            }
            const effectiveSoft = Boolean(soft);
            const result = await cloudbase.env.authUsers.delete({
              ids: normalizedIds,
              soft: effectiveSoft,
            });
            const record = normalizePlainObject(result, "authUsersDelete") ?? {};
            const failedCount =
              typeof record.failedCount === "number" ? record.failedCount : 0;
            const successCount =
              typeof record.successCount === "number"
                ? record.successCount
                : Math.max(normalizedIds.length - failedCount, 0);
            return {
              success: true,
              envId,
              ids: Array.isArray(record.ids) ? record.ids : normalizedIds,
              soft: effectiveSoft,
              successCount,
              failedCount,
              ...(failedCount > 0
                ? {
                    warnings: [
                      t("appAuth.authUsersDeletePartial", {
                        successCount,
                        failedCount,
                      }),
                    ],
                  }
                : {}),
            };
          }
        }
      }),
  );
}
