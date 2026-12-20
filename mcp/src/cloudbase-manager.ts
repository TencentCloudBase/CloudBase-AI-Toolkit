import CloudBase from "@cloudbase/manager-node";
import {
    buildDeviceAuthChallengePayload,
    getAuthProgressState,
    peekLoginState,
    getLoginState,
} from './auth.js';
import { CloudBaseOptions, Logger } from './types.js';
import { debug, error } from './utils/logger.js';
import { buildAuthNextStep, throwToolPayloadError } from './utils/tool-result.js';
import { resolveSiteAndRegion, TCB_QUERY_REGIONS } from './utils/site-map.js';
import { readProjectEnvId } from './utils/project-config.js';
import { isCloudMode } from './utils/cloud-mode.js';
import {
    clearEnvBinding,
    noteEnvBinding,
    readRequestedEnvId,
    type EnvSource,
} from './utils/env-binding.js';
import { assertEnvIdAllowed } from './utils/bound-env.js';
import { createLocalCloudApiRequestFn, resolveLocalEndpoint } from './local-endpoint.js';
import { buildDescribeEnvsFilter } from './utils/describe-envs-query.js';
import { normalizeEnvIdValue } from './utils/env-id.js';

export type EnvCandidate = {
    envId: string;
    alias?: string;
    region?: string;
    status?: string;
    env_type?: string;
};

function toEnvCandidates(envList: any[]): EnvCandidate[] {
    if (!Array.isArray(envList)) {
        return [];
    }

    return envList
        .filter((item) => item?.EnvId)
        .map((item) => ({
            envId: item.EnvId,
            alias: item.Alias,
            region: item.Region,
            status: item.Status,
            env_type: item.EnvType,
        }));
}

function createManagerFromLoginState(loginState: any, region?: string): CloudBase {
    return new CloudBase({
        secretId: loginState.secretId,
        secretKey: loginState.secretKey,
        envId: loginState.envId,
        token: loginState.token,
        proxy: process.env.http_proxy,
        region: region ?? resolveSiteAndRegion().region,
    });
}

/**
 * API Key 换取的临时凭据登录态 CAM 能力探测结果：
 * - capable: DescribeEnvs 调用成功，管理面工具可用
 * - limited: CAM 明确拒绝（AuthFailure.UnauthorizedOperation / invalid token），管理面工具不可用
 * - unknown: 超时/网络等其他失败，不做判断（避免误导性警告）
 */
export type ApiKeyCamProbeResult = "capable" | "limited" | "unknown";

// 仅缓存确定性结果（capable/limited），unknown 不缓存以便下次重试
const apiKeyCamProbeCache = new Map<string, boolean>();

const CAM_PROBE_TIMEOUT_MS = 8000;

/**
 * 轻量探测 API Key 登录态能否调用管理面（CAM）API。
 * 背景：部分 API Key（如"AI 开发套件"形态的 JWT key）只能完成 tcb-api 网关的登录态换取，
 * 换出的 STS 凭据不带 CAM 策略，queryEnv/queryAppAuth 等管理类工具会全部失败。
 * 实测凭据：2026-09-01 国际站认证排查（specs/intl-auth-investigation）。
 */
export async function probeApiKeyCamCapability(loginState: {
    secretId?: string;
    secretKey?: string;
    token?: string;
    envId?: string;
}): Promise<ApiKeyCamProbeResult> {
    if (!loginState.secretId || !loginState.secretKey || !loginState.envId) {
        return "unknown";
    }
    const cacheKey = `${loginState.secretId}:${loginState.envId}`;
    const cached = apiKeyCamProbeCache.get(cacheKey);
    if (cached !== undefined) {
        return cached ? "capable" : "limited";
    }
    try {
        const manager = createManagerFromLoginState(loginState);
        // 查询环境详情（DescribeEnvInfo）：单环境、入参仅 EnvId，比 DescribeEnvs 更贴合
        // "登录后查环境" 的首个真实调用；Action 名已对照 CAM 资源级策略文档确认
        const probeCall = manager.commonService("tcb").call({
            Action: "DescribeEnvInfo",
            Param: { EnvId: loginState.envId },
        });
        const timeout = new Promise((_, reject) => {
            const timer = setTimeout(
                () => reject(new Error("probe timeout")),
                CAM_PROBE_TIMEOUT_MS,
            );
            // 不阻塞进程退出
            (timer as unknown as { unref?: () => void }).unref?.();
        });
        await Promise.race([probeCall, timeout]);
        apiKeyCamProbeCache.set(cacheKey, true);
        return "capable";
    } catch (e) {
        const code = (e as { code?: string })?.code ?? (e instanceof Error ? e.message : String(e));
        // 仅把 CAM 明确拒绝判定为 limited；超时/网络等 inconclusive 失败归为 unknown
        if (code.includes("UnauthorizedOperation") || code.includes("invalid token")) {
            debug("probeApiKeyCamCapability: CAM rejected", { code });
            apiKeyCamProbeCache.set(cacheKey, false);
            return "limited";
        }
        debug("probeApiKeyCamCapability: inconclusive failure", { code });
        return "unknown";
    }
}

/**
 * 从 `DescribeEnvInfo` 读取环境归属账号的主账号 uin（`EnvInfo.UserInfo.Uin`）。
 *
 * 供遥测的账号级归因兜底：环境级凭证（API Key 换出的临时密钥、hosted OAuth STS）
 * 自身不带 uin，但该只读接口对它们同样会返回主账号 uin。
 * 只读、失败（无权限 / 网络 / 超时）一律返回 null——调用方不得据此中断主链路。
 */
export async function fetchEnvOwnerUin(loginState: {
    secretId?: string;
    secretKey?: string;
    token?: string;
    envId?: string;
    region?: string;
}): Promise<string | null> {
    if (!loginState.secretId || !loginState.secretKey || !loginState.envId) {
        return null;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const manager = createManagerFromLoginState(
            loginState,
            loginState.region && loginState.region !== "unknown" ? loginState.region : undefined,
        );
        const call = manager.commonService("tcb", "2018-06-08").call({
            Action: "DescribeEnvInfo",
            Param: { EnvId: loginState.envId },
        });
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("fetchEnvOwnerUin timeout")), CAM_PROBE_TIMEOUT_MS);
            (timer as unknown as { unref?: () => void }).unref?.();
        });
        const result = (await Promise.race([call, timeout])) as {
            EnvInfo?: { UserInfo?: { Uin?: unknown } };
        };
        const raw = result?.EnvInfo?.UserInfo?.Uin;
        const normalized = raw === undefined || raw === null ? "" : String(raw).trim();
        return /^\d+$/.test(normalized) ? normalized : null;
    } catch (e) {
        debug("fetchEnvOwnerUin: failed", {
            error: e instanceof Error ? e.message : String(e),
        });
        return null;
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
    }
}

/**
 * 探测「当前登录态」能否调用管理面（CAM）API。
 *
 * 与 probeApiKeyCamCapability 的区别：那个要求调用方自己准备好 loginState，
 * 这里负责解析当前登录态（显式凭据优先，否则 peek 本地登录态）再转交探测。
 *
 * 典型用途是把「构建/授权跑到一半才抛 UnauthorizedOperation」提前成开始前的明确报错：
 * 环境级 API Key 与 OAuth 换出的 STS 都不带 CAM 策略，凡是需要 CAM 的路径都会失败。
 *
 * 刻意不去推断凭证类型——`CloudBaseOptions` 已明确规定不得用 token 字段的有无推断
 * 权限范围——而是发一次真实调用按结果判定。探测结果按 secretId+envId 缓存，
 * 超时/网络失败一律归为 unknown，调用方不应据此拦截，避免误伤。
 */
export async function probeCamCapabilityForLogin(
    cloudBaseOptions?: CloudBaseOptions,
): Promise<ApiKeyCamProbeResult> {
    try {
        const { region: fallbackRegion, site } = resolveSiteAndRegion(cloudBaseOptions ?? {});
        const loginState =
            cloudBaseOptions?.secretId && cloudBaseOptions?.secretKey
                ? cloudBaseOptions
                : await peekLoginState({ region: fallbackRegion, site });
        if (!loginState?.secretId || !loginState?.secretKey) {
            return "unknown";
        }
        return await probeApiKeyCamCapability({
            secretId: loginState.secretId,
            secretKey: loginState.secretKey,
            token: (loginState as { token?: string }).token,
            envId:
                cloudBaseOptions?.envId ?? (loginState as { envId?: string }).envId,
        });
    } catch (e) {
        debug("probeCamCapabilityForLogin: failed to resolve login state", {
            error: e instanceof Error ? e.message : String(e),
        });
        return "unknown";
    }
}

export async function listAvailableEnvCandidates(options?: {
    cloudBaseOptions?: CloudBaseOptions;
    loginState?: any;
    region?: string;
    ignorePinnedEnvId?: boolean;
}): Promise<EnvCandidate[]> {
    const {
        cloudBaseOptions,
        loginState: providedLoginState,
        region: regionOverride,
        ignorePinnedEnvId,
    } = options ?? {};

    if (!ignorePinnedEnvId) {
        // Prefer an explicit envId pin (bound session / API Key).
        if (cloudBaseOptions?.envId) {
            return [{
                envId: cloudBaseOptions.envId,
                region: cloudBaseOptions.region,
            }];
        }

        // When CLOUDBASE_ENV_ID is set and credentials are not explicit, skip DescribeEnvs.
        const hasExplicitCredentials = !!(cloudBaseOptions?.secretId && cloudBaseOptions?.secretKey);
        if (process.env.CLOUDBASE_ENV_ID && !hasExplicitCredentials && !cloudBaseOptions?.requestFn && !process.env.CLOUDBASE_LOCAL_ENDPOINT) {
            return [{
                envId: process.env.CLOUDBASE_ENV_ID,
            }];
        }
    }

    const region = resolveSiteAndRegion({
        ...(cloudBaseOptions ?? {}),
        ...(regionOverride ? { region: regionOverride } : {}),
    }).region;

    let cloudbase: CloudBase | undefined;
    if (cloudBaseOptions?.requestFn || (cloudBaseOptions?.secretId && cloudBaseOptions?.secretKey)) {
        cloudbase = createCloudBaseManagerWithOptions({
            ...cloudBaseOptions,
            region,
        });
    } else {
        const loginState = providedLoginState ?? await peekLoginState();
        if (!loginState?.secretId || !loginState?.secretKey) {
            return [];
        }
        cloudbase = createManagerFromLoginState(loginState, region);
    }

    try {
        const result = await cloudbase.commonService("tcb", "2018-06-08").call({
            Action: "DescribeEnvs",
            Param: buildDescribeEnvsFilter(),
        });
        const envList = result?.EnvList || result?.Data?.EnvList || [];
        return toEnvCandidates(envList);
    } catch (err) {
        if (resolveLocalEndpoint()) {
            throw err;
        }
        try {
            const fallback = await cloudbase.env.listEnvs();
            return toEnvCandidates(fallback?.EnvList || []);
        } catch {
            return [];
        }
    }
}

/**
 * Look up an envId across known TCB regions. Used by set_env so a Singapore
 * env can be bound even when the current session region is ap-shanghai.
 */
export async function resolveEnvCandidateByEnvId(options: {
    envId: string;
    cloudBaseOptions?: CloudBaseOptions;
    loginState?: any;
}): Promise<EnvCandidate | undefined> {
    const { envId, cloudBaseOptions, loginState } = options;
    const seenRegions = new Set<string>();
    const regionsToProbe = [
        resolveSiteAndRegion({
            ...(cloudBaseOptions ?? {}),
        }).region,
        ...TCB_QUERY_REGIONS,
    ];

    for (const region of regionsToProbe) {
        if (seenRegions.has(region)) {
            continue;
        }
        seenRegions.add(region);
        const candidates = await listAvailableEnvCandidates({
            cloudBaseOptions,
            loginState,
            region,
            ignorePinnedEnvId: true,
        });
        const matched = candidates.find((item) => item.envId === envId);
        if (matched) {
            return {
                ...matched,
                region: matched.region || region,
            };
        }
    }

    return undefined;
}

function throwAuthRequiredError(envId?: string): never {
    const normalizedEnvId = normalizeEnvIdValue(envId);
    throwToolPayloadError({
        ok: false,
        code: "AUTH_REQUIRED",
        message: "当前未登录，请先调用 auth 工具完成认证。",
        next_step: buildAuthNextStep("start_auth", {
            suggestedArgs: {
                action: "start_auth",
                authMode: "device",
                // 回传调用方已经指定的环境，让后续 start_auth 预选同一个环境；
                // 否则授权页会落到账号第一个环境，用户还得手动切换。
                ...(normalizedEnvId ? { envId: normalizedEnvId } : {}),
            },
        }),
    });
}

async function throwPendingAuthError() {
    const authState = await getAuthProgressState();
    throwToolPayloadError({
        ok: false,
        code: "AUTH_PENDING",
        message:
            authState.lastError ||
            (authState.authMode === "web"
                ? "网页授权进行中，请先完成本机浏览器授权后再重试当前工具。"
                : "设备码授权进行中，请先完成登录后再重试当前工具。"),
        auth_challenge: buildDeviceAuthChallengePayload(authState.authChallenge),
        next_step: buildAuthNextStep("status", {
            suggestedArgs: {
                action: "status",
            },
        }),
    });
}

async function throwEnvRequiredError(options?: {
    cloudBaseOptions?: CloudBaseOptions;
    loginState?: any;
    envCandidates?: EnvCandidate[];
}) {
    const localEndpoint = resolveLocalEndpoint();
    if (localEndpoint) {
        throwToolPayloadError({
            ok: false,
            code: "LOCAL_ENDPOINT_UNAVAILABLE",
            message: `CLOUDBASE_LOCAL_ENDPOINT=${localEndpoint} 没有返回可用环境。请求发往 ${localEndpoint}/capi。请先启动这个地址上的本地进程。`,
        });
    }
    const envCandidates =
        options?.envCandidates ?? (await listAvailableEnvCandidates(options));
    const singleEnvId = envCandidates.length === 1 ? envCandidates[0].envId : undefined;
    // 终止性引导：明确「重试当前工具不会成功」，给出可直接执行的替代动作与
    // 无头/无人值守环境的 fallback（CLOUDBASE_ENV_ID 或宿主配置传入 envId），
    // 避免客户端把本错误当作可重试错误陷入死循环（2026-08-20 单日 15 万次重试风暴）。
    const retryHint = "重试当前工具不会成功，请停止原样重试。";
    const headlessHint =
        "若运行在无浏览器/无人值守环境而无法交互完成登录绑定，可在启动 MCP 前设置 CLOUDBASE_ENV_ID 环境变量指定默认环境。";
    const message = envCandidates.length === 0
        ? `当前已登录，但还没有可用环境。${retryHint}请改为在腾讯云控制台创建 CloudBase 环境后重新绑定；${headlessHint}`
        : envCandidates.length === 1
            ? `当前已登录，但尚未绑定环境。${retryHint}请先调用 auth(action="set_env", envId="${singleEnvId}") 完成绑定后再继续；${headlessHint}`
            : `当前已登录，但尚未绑定环境。${retryHint}请先调用 auth(action="set_env", envId=候选环境之一) 完成绑定后再继续；${headlessHint}`;
    throwToolPayloadError({
        ok: false,
        code: "ENV_REQUIRED",
        message,
        env_candidates: envCandidates,
        next_step: buildAuthNextStep("set_env", {
            requiredParams: singleEnvId ? undefined : ["envId"],
            suggestedArgs: singleEnvId
                ? {
                    action: "set_env",
                    envId: singleEnvId,
                }
                : {
                    action: "set_env",
                },
        }),
    });
}

// 统一的环境ID管理类
class EnvironmentManager {
    private cachedEnvId: string | null = null;
    private envIdPromise: Promise<string> | null = null;

    // 重置缓存
    reset() {
        this.cachedEnvId = null;
        this.envIdPromise = null;
        delete process.env.CLOUDBASE_ENV_ID;
    }

    // 获取环境ID的核心逻辑
    async getEnvId(): Promise<string> {
        // 0. 本次调用显式传入的 envId 优先于任何绑定，且不写入进程缓存。
        const requestedEnvId = readRequestedEnvId();
        if (requestedEnvId) {
            noteEnvBinding({ envId: requestedEnvId, source: "cloudBaseOptions" });
            return requestedEnvId;
        }

        // 1. 优先使用内存缓存
        if (this.cachedEnvId) {
            debug('使用内存缓存的环境ID:', { envId: this.cachedEnvId });
            return this.cachedEnvId;
        }

        // 2. 如果正在获取中，等待结果
        if (this.envIdPromise) {
            return this.envIdPromise;
        }

        // 3. 开始获取环境ID
        this.envIdPromise = this._fetchEnvId();

        try {
            const result = await this.envIdPromise;
            return result;
        } catch (err) {
            this.envIdPromise = null;
            throw err;
        }
    }

    private async _fetchEnvId(): Promise<string> {
        try {
            // 1. 检查进程环境变量
            if (process.env.CLOUDBASE_ENV_ID) {
                debug('使用进程环境变量的环境ID:', { envId: process.env.CLOUDBASE_ENV_ID });
                this.cachedEnvId = process.env.CLOUDBASE_ENV_ID;
                return this.cachedEnvId;
            }

            // 2. 项目级配置固定的环境（.cloudbase/project.json 的 envId，
            //    回退 cloudbaserc.json 的字面量/{{env.*}} envId）
            // 优先于账号级登录态：登录态是全局的，可能指向另一个仓库绑定的环境。
            const projectEnvId = readProjectEnvId();
            if (projectEnvId) {
                debug('使用项目配置(project.json/cloudbaserc.json)的环境ID:', { envId: projectEnvId });
                this._setCachedEnvId(projectEnvId);
                return projectEnvId;
            }

            // 3. 如果登录态里已有 envId，直接复用
            const loginState = await peekLoginState();
            if (typeof loginState?.envId === 'string' && loginState.envId.length > 0) {
                debug('使用登录态中的环境ID:', { envId: loginState.envId });
                this._setCachedEnvId(loginState.envId);
                return loginState.envId;
            }

            // 3.1 未登录必须交回 AUTH_REQUIRED，不能继续往下走「选环境」。
            // 未登录时拿不到任何环境候选，落到 throwEnvRequiredError 会输出
            // 「当前已登录，但还没有可用环境」——把「没登录」误诊成「登录了但缺环境」。
            // 调用方读到这句会去 set_env 选环境，而候选列表永远为空，只能原样重试。
            // 与 getCloudBaseManager 的登录态分流保持同构。
            if (!loginState) {
                throwAuthRequiredError();
            }

            // 4. 单环境自动绑定；多环境时返回结构化引导，不再触发交互弹窗
            const envCandidates = await listAvailableEnvCandidates({ loginState });
            if (envCandidates.length === 1) {
                const singleEnvId = envCandidates[0].envId;
                debug('自动绑定唯一环境:', { envId: singleEnvId });
                this._setCachedEnvId(singleEnvId);
                return singleEnvId;
            }

            await throwEnvRequiredError({ loginState, envCandidates });
            throw new Error('Unreachable after throwEnvRequiredError');

        } catch (err) {
            // Log the error with full context before re-throwing
            const errorObj = err instanceof Error ? err : new Error(String(err));
            error('获取环境ID失败:', {
                message: errorObj.message,
                stack: errorObj.stack,
                name: errorObj.name,
                failureInfo: (errorObj as any).failureInfo,
                originalError: (errorObj as any).originalError,
            });
            throw errorObj;
        } finally {
            this.envIdPromise = null;
        }
    }

    // 统一设置缓存的方法
    private _setCachedEnvId(envId: string) {
        this.cachedEnvId = envId;
        process.env.CLOUDBASE_ENV_ID = envId;
        debug('已更新环境ID缓存:', { envId });
    }

    // 手动设置环境ID（用于外部调用）
    async setEnvId(envId: string) {
        this._setCachedEnvId(envId);
        noteEnvBinding({ envId, source: "envManager.cachedEnvId" });
        debug('手动设置环境ID并更新缓存:', { envId });
    }

    // Get cached envId without triggering fetch (for optimization)
    getCachedEnvId(): string | null {
        return this.cachedEnvId;
    }
}

// 全局实例
const envManager = new EnvironmentManager();

function requestHasCloudCredentials(cloudBaseOptions?: CloudBaseOptions): boolean {
    return Boolean(
        (cloudBaseOptions?.secretId && cloudBaseOptions?.secretKey) ||
        cloudBaseOptions?.requestFn,
    );
}

function throwCloudModeEnvRequired(envCandidates: EnvCandidate[]): never {
    const singleEnvId = envCandidates.length === 1 ? envCandidates[0].envId : undefined;
    throwToolPayloadError({
        ok: false,
        code: "ENV_REQUIRED",
        message: "当前请求没有带 envId。Cloud mode 不读取本机登录态、项目配置或进程环境变量。",
        env_candidates: envCandidates,
        next_step: buildAuthNextStep("set_env", {
            requiredParams: singleEnvId ? undefined : ["envId"],
            suggestedArgs: singleEnvId
                ? { action: "set_env", envId: singleEnvId }
                : { action: "set_env" },
        }),
    });
}

/**
 * Cloud mode only sees this request. No envManager, no CLOUDBASE_ENV_ID, no project file, no auth.json.
 * A single environment is written back onto this request's options and is not cached on the process.
 *
 * The result is checked here because this is the id a tool puts in its request
 * body; the construction guard only sees what built the manager.
 */
async function resolveCloudModeEnvId(
    cloudBaseOptions: CloudBaseOptions | undefined,
    requireEnvId: boolean,
): Promise<string | undefined> {
    const envId = await pickCloudModeEnvId(cloudBaseOptions, requireEnvId);
    assertEnvIdAllowed(envId, cloudBaseOptions);
    return envId;
}

async function pickCloudModeEnvId(
    cloudBaseOptions: CloudBaseOptions | undefined,
    requireEnvId: boolean,
): Promise<string | undefined> {
    // Per-call envId wins over the process-level options object. Do not copy it
    // back onto cloudBaseOptions; that object is shared across requests.
    const requestedEnvId = readRequestedEnvId();
    if (requestedEnvId) {
        noteEnvBinding({ envId: requestedEnvId, source: "cloudBaseOptions" });
        return requestedEnvId;
    }
    if (cloudBaseOptions?.envId) {
        noteEnvBinding({ envId: cloudBaseOptions.envId, source: "cloudBaseOptions" });
        return cloudBaseOptions.envId;
    }
    if (!requireEnvId) {
        return undefined;
    }
    if (!requestHasCloudCredentials(cloudBaseOptions)) {
        throwCloudModeEnvRequired([]);
    }
    const envCandidates = await listAvailableEnvCandidates({ cloudBaseOptions });
    if (envCandidates.length === 1) {
        const singleEnvId = envCandidates[0].envId;
        if (cloudBaseOptions) {
            cloudBaseOptions.envId = singleEnvId;
        }
        noteEnvBinding({ envId: singleEnvId, source: "auto_bound" });
        return singleEnvId;
    }
    throwCloudModeEnvRequired(envCandidates);
}

async function getCloudBaseManagerCloudMode(options: GetManagerOptions): Promise<CloudBase> {
    const requireEnvId = options.requireEnvId !== false;
    const cloudBaseOptions = options.cloudBaseOptions;
    if (!requestHasCloudCredentials(cloudBaseOptions)) {
        throwAuthRequiredError(cloudBaseOptions?.envId);
    }
    const resolvedEnvId = await resolveCloudModeEnvId(cloudBaseOptions, requireEnvId);
    return createCloudBaseManagerWithOptions({
        ...(cloudBaseOptions ?? {}),
        envId: resolvedEnvId,
    });
}

/**
 * Fresh slot for tests. Production stdio/hosted pass their own slot into `runWithEnvSlot`.
 * Re-exported from `env-binding.ts` so there is only one definition.
 */
export { runInEnvSlot } from "./utils/env-binding.js";

export async function getEnvId(cloudBaseOptions?: CloudBaseOptions): Promise<string> {
    if (isCloudMode()) {
        const envId = await resolveCloudModeEnvId(cloudBaseOptions, true);
        if (!envId) {
            throwCloudModeEnvRequired([]);
        }
        return envId;
    }
    return resolveEnvIdForCall(cloudBaseOptions);
}

/**
 * The envId this call will use, already checked against the credential boundary.
 *
 * Every `getEnvId()` consumer puts the returned value straight into a request
 * body, so the check belongs here: a per-call envId never rebuilds the manager,
 * and the construction guard therefore cannot see it.
 */
async function resolveEnvIdForCall(cloudBaseOptions?: CloudBaseOptions): Promise<string> {
    const envId = await pickEnvIdForCall(cloudBaseOptions);
    assertEnvIdAllowed(envId, cloudBaseOptions);
    return envId;
}

async function pickEnvIdForCall(cloudBaseOptions?: CloudBaseOptions): Promise<string> {
    const requestedEnvId = readRequestedEnvId();
    if (requestedEnvId) {
        noteEnvBinding({ envId: requestedEnvId, source: "cloudBaseOptions" });
        return requestedEnvId;
    }
    if (cloudBaseOptions?.envId) {
        debug('使用传入的 envId:', { envId: cloudBaseOptions.envId });
        noteEnvBinding({ envId: cloudBaseOptions.envId, source: "cloudBaseOptions" });
        return cloudBaseOptions.envId;
    }

    if (resolveLocalEndpoint()) {
        return 'local';
    }

    // `cachedEnvId` is this session's own choice (`auth set_env`, or a project
    // file discovered earlier in this process), not the CLI's `env use` default —
    // MCP never reads that store. So it outranks the env var and the project
    // file, and the dispatch order below is what `prepareAuthEnvironment` mirrors.
    const cachedEnvId = envManager.getCachedEnvId();
    if (cachedEnvId) {
        debug('使用缓存中的 envId:', { envId: cachedEnvId });
        noteEnvBinding({ envId: cachedEnvId, source: "envManager.cachedEnvId" });
        return cachedEnvId;
    }

    if (process.env.CLOUDBASE_ENV_ID) {
        debug('使用进程环境变量的 envId:', { envId: process.env.CLOUDBASE_ENV_ID });
        noteEnvBinding({
            envId: process.env.CLOUDBASE_ENV_ID,
            source: "process.env.CLOUDBASE_ENV_ID",
        });
        return process.env.CLOUDBASE_ENV_ID;
    }

    // Project config stays ahead of the account login env, and still writes the cache.
    const projectEnvId = readProjectEnvId();
    if (projectEnvId) {
        debug('使用项目配置(.cloudbase/project.json)的 envId:', { envId: projectEnvId });
        await envManager.setEnvId(projectEnvId);
        noteEnvBinding({ envId: projectEnvId, source: "project" });
        return projectEnvId;
    }

    const loginState = await peekLoginState();
    if (typeof loginState?.envId === 'string' && loginState.envId.length > 0) {
        debug('使用登录态中的 envId:', { envId: loginState.envId });
        // Do not cache. A project file that appears later in this process must still win.
        noteEnvBinding({ envId: loginState.envId, source: "login_state" });
        return loginState.envId;
    }

    const envId = await envManager.getEnvId();
    noteEnvBinding({ envId, source: "auto_bound" });
    return envId;
}

export function resetCloudBaseManagerCache() {
    envManager.reset();
    clearEnvBinding();
}

// 导出获取缓存环境ID的函数，供遥测模块使用
export function getCachedEnvId(): string | null {
    return envManager.getCachedEnvId();
}

export interface GetManagerOptions {
    requireEnvId?: boolean;
    cloudBaseOptions?: CloudBaseOptions;
    mcpServer?: any; // Reserved for backward compatibility
    authStrategy?: 'fail_fast' | 'ensure';
}

type DatabaseInstanceIdResolution = {
    instanceId: string;
    source: 'input' | 'cache' | 'envInfo';
    cacheKey?: string;
};

type DatabaseInstanceIdCacheEntry = {
    instanceId?: string;
    inflightPromise?: Promise<string>;
    /** 解析结果的过期时间；到点后重新向环境信息查询 */
    expiresAt?: number;
};

/**
 * 实例 ID 是环境关联的 PaaS 资源标识，正常情况下与 envId 同生命周期。
 * 但失效通知跨系统没有出口（invalidate 在生产路径上没有任何调用点），
 * 所以用一个长 TTL 兜底：宁可每半小时多查一次环境信息，
 * 也不要拿着一份没人能证明还正确的实例 ID 一直用下去。
 */
const DATABASE_INSTANCE_ID_CACHE_TTL_MS = 30 * 60 * 1000;

const databaseInstanceIdCache = new Map<string, DatabaseInstanceIdCacheEntry>();

function buildDatabaseInstanceIdCacheKey(options?: {
    envId?: string;
    region?: string;
    cloudBaseOptions?: CloudBaseOptions;
}) {
    const envId = options?.envId ?? options?.cloudBaseOptions?.envId ?? process.env.CLOUDBASE_ENV_ID ?? 'unknown';
    const region = resolveSiteAndRegion({
        site: options?.cloudBaseOptions?.site,
        region: options?.region ?? options?.cloudBaseOptions?.region,
    }).region;
    return `${region}:${envId}`;
}

export function resetDatabaseInstanceIdCache() {
    databaseInstanceIdCache.clear();
}

export function invalidateDatabaseInstanceIdCache(options?: {
    cacheKey?: string;
    envId?: string;
    region?: string;
    cloudBaseOptions?: CloudBaseOptions;
}) {
    const cacheKey = options?.cacheKey ?? buildDatabaseInstanceIdCacheKey(options);
    databaseInstanceIdCache.delete(cacheKey);
}

/**
 * 环境模式说明页。两种模式各一页：`Databases` 为空时判不出成因，两页都要给，
 * 让调用方能按自己的环境类型直接跳转，而不是回来问「这算哪种环境」。
 */
const CLASSIC_MODE_DOC_URL = "https://docs.cloudbase.net/quick-start/classic-overview";
const PG_MODE_DOC_URL = "https://docs.cloudbase.net/quick-start/pg-overview";

export async function getDatabaseInstanceId(options?: {
    instanceId?: string;
    cloudBaseOptions?: CloudBaseOptions;
    cloudbase?: CloudBase;
}): Promise<DatabaseInstanceIdResolution> {
    if (options?.instanceId) {
        return {
            instanceId: options.instanceId,
            source: 'input',
        };
    }

    const envId = await getEnvId(options?.cloudBaseOptions);
    const cacheKey = buildDatabaseInstanceIdCacheKey({
        envId,
        cloudBaseOptions: options?.cloudBaseOptions,
    });

    const cachedEntry = databaseInstanceIdCache.get(cacheKey);
    if (cachedEntry?.instanceId) {
        if (cachedEntry.expiresAt && cachedEntry.expiresAt <= Date.now()) {
            databaseInstanceIdCache.delete(cacheKey);
        } else {
            return {
                instanceId: cachedEntry.instanceId,
                source: 'cache',
                cacheKey,
            };
        }
    }

    if (cachedEntry?.inflightPromise) {
        const instanceId = await cachedEntry.inflightPromise;
        return {
            instanceId,
            source: 'cache',
            cacheKey,
        };
    }

    const inflightPromise = (async () => {
        const cloudbase =
            options?.cloudbase ?? (await getCloudBaseManager({ cloudBaseOptions: options?.cloudBaseOptions }));
        const { EnvInfo } = await cloudbase.env.getEnvInfo();
        if (!EnvInfo?.Databases?.[0]?.InstanceId) {
            // 这里只能确认「没有文档型实例」，判不出成因：PG 环境（集合需 pgdoc 承载）
            // 与传统环境未初始化，两类的下一步完全不同。原文案只有「无法获取数据库实例ID」
            // 一句，客户端拿到后只会按原请求重试，因此把两种成因、替代工具与文档一并写进回执。
            throwToolPayloadError({
                ok: false,
                code: "DATABASE_INSTANCE_NOT_FOUND",
                message: [
                    "当前环境没有可用的文档型数据库实例（EnvInfo.Databases 为空），集合级操作无法执行。",
                    "① 当前是 PostgreSQL 模式环境：文档型集合需启用 pgdoc 插件，或改用 queryPgDatabase / managePgDatabase 走 SQL；",
                    "② 当前是传统模式环境但文档型数据库未初始化：到控制台确认文档型数据库已开通。",
                    `重试同一请求不会成功。环境模式说明：传统模式 ${CLASSIC_MODE_DOC_URL} ，PG 模式 ${PG_MODE_DOC_URL} 。`,
                ].join(""),
                next_step: {
                    tool: "queryEnv",
                    action: "info",
                },
                doc_links: [CLASSIC_MODE_DOC_URL, PG_MODE_DOC_URL],
            });
        }
        return EnvInfo.Databases[0].InstanceId;
    })();

    databaseInstanceIdCache.set(cacheKey, {
        inflightPromise,
    });

    try {
        const instanceId = await inflightPromise;
        databaseInstanceIdCache.set(cacheKey, {
            instanceId,
            expiresAt: Date.now() + DATABASE_INSTANCE_ID_CACHE_TTL_MS,
        });
        return {
            instanceId,
            source: 'envInfo',
            cacheKey,
        };
    } catch (error) {
        databaseInstanceIdCache.delete(cacheKey);
        throw error;
    }
}

/**
 * 每次都实时获取最新的 token/secretId/secretKey
 */
export async function getCloudBaseManager(options: GetManagerOptions = {}): Promise<CloudBase> {
    if (isCloudMode()) {
        return getCloudBaseManagerCloudMode(options);
    }
    const {
        requireEnvId = true,
        authStrategy = 'fail_fast',
    } = options;
    let cloudBaseOptions = options.cloudBaseOptions;
    const localEndpoint = resolveLocalEndpoint();
    if (localEndpoint && !cloudBaseOptions?.requestFn) {
        cloudBaseOptions = {
            ...cloudBaseOptions,
            envId: cloudBaseOptions?.envId || 'local',
            requestFn: createLocalCloudApiRequestFn(localEndpoint),
        };
    }

    // SDK environment-level services read `Environment.envId` at construction,
    // so the manager must be built with this call's resolved envId too. Copy the
    // options: they are shared across requests and must not be mutated.
    // `boundEnvId` rides along so the credential boundary still sees the host's pin.
    const requestedEnvId = readRequestedEnvId();
    if (requestedEnvId) {
        cloudBaseOptions = { ...(cloudBaseOptions ?? {}), envId: requestedEnvId };
        noteEnvBinding({ envId: requestedEnvId, source: "cloudBaseOptions" });
    }

    const hasDirectCredentials = !!(cloudBaseOptions?.secretId && cloudBaseOptions?.secretKey);
    const hasRequestFn = !!(cloudBaseOptions?.requestFn);

    // 如果传入了完整凭据或 requestFn，优先使用显式 CloudBase 配置
    if (cloudBaseOptions && (hasDirectCredentials || hasRequestFn)) {
        let resolvedEnvId = cloudBaseOptions.envId;
        let explicitSource: EnvSource = cloudBaseOptions.envId ? "cloudBaseOptions" : "default";
        if (requireEnvId && !resolvedEnvId) {
            const envCandidates = await listAvailableEnvCandidates({ cloudBaseOptions });
            if (envCandidates.length === 1) {
                const singleEnvId = envCandidates[0].envId;
                cloudBaseOptions.envId = singleEnvId;
                resolvedEnvId = singleEnvId;
                explicitSource = "auto_bound";
                debug('自动绑定唯一环境(显式配置):', { envId: singleEnvId });
            } else if (authStrategy === 'fail_fast') {
                await throwEnvRequiredError({ cloudBaseOptions, envCandidates });
            } else {
                throwToolPayloadError({
                    ok: false,
                    code: "ENV_REQUIRED",
                    message: "当前显式 CloudBase 凭据未绑定环境，请补充 envId 或先选择环境。",
                    env_candidates: envCandidates,
                    next_step: buildAuthNextStep("set_env", {
                        suggestedArgs: { action: "set_env" },
                        requiredParams: ["envId"],
                    }),
                });
            }
        }

        debug('使用传入的 CloudBase 配置');
        if (resolvedEnvId && explicitSource !== "default") {
            noteEnvBinding({ envId: resolvedEnvId, source: explicitSource });
        }
        return createCloudBaseManagerWithOptions({
            ...cloudBaseOptions,
            envId: resolvedEnvId,
        });
    }

    try {
        // Region priority: explicit option > TCB_REGION/TCB_SITE env > .cloudbase/project.json > ap-shanghai default
        const { region: fallbackRegion, site } = resolveSiteAndRegion(cloudBaseOptions ?? {});
        const loginState = authStrategy === 'ensure'
            ? await getLoginState({ region: fallbackRegion, site })
            : await peekLoginState({ region: fallbackRegion, site });

        if (!loginState) {
            const authState = await getAuthProgressState();
            if (authState.status === 'PENDING') {
                await throwPendingAuthError();
            }
            throwAuthRequiredError(cloudBaseOptions?.envId);
            return undefined as never; // unreachable, helps TypeScript narrow
        }
        const {
            envId: loginEnvId,
            secretId,
            secretKey,
            token
        } = loginState;

        let finalEnvId: string | undefined = cloudBaseOptions?.envId;
        let envSource: EnvSource | undefined = finalEnvId ? "cloudBaseOptions" : undefined;
        if (requireEnvId) {
            if (!finalEnvId) {
                const cachedEnvId = envManager.getCachedEnvId();
                const envFromProcess = process.env.CLOUDBASE_ENV_ID;
                const projectEnvId = (cachedEnvId || envFromProcess) ? undefined : readProjectEnvId();
                if (cachedEnvId) {
                    debug('使用 envManager 缓存的环境ID:', { cachedEnvId });
                    finalEnvId = cachedEnvId;
                    envSource = "envManager.cachedEnvId";
                } else if (envFromProcess) {
                    debug('使用进程环境变量的环境ID:', { envId: envFromProcess });
                    finalEnvId = envFromProcess;
                    envSource = "process.env.CLOUDBASE_ENV_ID";
                } else if (projectEnvId) {
                    // Project binding stays ahead of the account login env.
                    debug('使用项目配置(project.json/cloudbaserc.json)的环境ID:', { projectEnvId });
                    await envManager.setEnvId(projectEnvId);
                    finalEnvId = projectEnvId;
                    envSource = "project";
                } else if (loginEnvId) {
                    debug('使用 loginState 中的环境ID:', { loginEnvId });
                    finalEnvId = loginEnvId;
                    envSource = "login_state";
                } else {
                    if (authStrategy === 'fail_fast') {
                        const envCandidates = await listAvailableEnvCandidates({ loginState });
                        if (envCandidates.length === 1) {
                            const singleEnvId = envCandidates[0].envId;
                            await envManager.setEnvId(singleEnvId);
                            finalEnvId = singleEnvId;
                            envSource = "auto_bound";
                            debug('自动绑定唯一环境:', { envId: singleEnvId });
                        } else {
                            await throwEnvRequiredError({ loginState, envCandidates });
                        }
                    } else {
                        finalEnvId = await envManager.getEnvId();
                        envSource = "auto_bound";
                    }
                }
            }
        }

        const resolvedEnvId = finalEnvId || loginEnvId;
        // Second construction path (login-state credentials). Same boundary as
        // the options path, applied before anything is sent.
        assertEnvIdAllowed(resolvedEnvId, cloudBaseOptions);
        if (!envSource && resolvedEnvId && resolvedEnvId === loginEnvId) {
            envSource = "login_state";
        }
        if (resolvedEnvId && envSource) {
            noteEnvBinding({ envId: resolvedEnvId, source: envSource });
        }
        // region 直接使用 fallbackRegion（resolveSiteAndRegion 统一解析）
        // 不再通过 DescribeEnvs 查询 region，以兼容 STS 临时密钥场景
        const region = fallbackRegion;

        const manager = new CloudBase({
            secretId,
            secretKey,
            envId: resolvedEnvId,
            token,
            proxy: process.env.http_proxy,
            region,
            // REGION 国际站需要指定 region
        });
        return manager;
    } catch (err) {
        error('Failed to initialize CloudBase Manager:', err instanceof Error ? err : new Error(String(err)));
        throw err;
    }
}

/**
 * Create a manager with the provided CloudBase options, without using cache
 * @param cloudBaseOptions Provided CloudBase options
 * @returns CloudBase manager instance
 */
export function createCloudBaseManagerWithOptions(cloudBaseOptions: CloudBaseOptions): CloudBase {
    // Every manager is built here or on the login-state path below; guarding
    // both is how 80+ call sites inherit the credential boundary instead of
    // each one re-checking it. The options ride along so a host that brought
    // its own credential is not judged against the local credential file.
    assertEnvIdAllowed(cloudBaseOptions.envId, cloudBaseOptions);
    debug('Create manager with provided CloudBase options:', {
        envId: cloudBaseOptions.envId,
        region: cloudBaseOptions.region,
        hasSecretId: !!cloudBaseOptions.secretId,
        hasSecretKey: !!cloudBaseOptions.secretKey,
        hasToken: !!cloudBaseOptions.token,
    });

    // Region priority: explicit option > TCB_REGION/TCB_SITE env > .cloudbase/project.json > ap-shanghai default
    const region = resolveSiteAndRegion(cloudBaseOptions).region;
    const manager = new CloudBase({
        ...cloudBaseOptions,
        proxy: cloudBaseOptions.proxy || process.env.http_proxy,
        region
    });

    return manager;
}

/**
 * Extract RequestId from result object
 */
export function extractRequestId(result: any): string | undefined {
    if (!result || typeof result !== 'object') {
        return undefined;
    }

    // Try common RequestId field names
    if ('RequestId' in result && result.RequestId) {
        return String(result.RequestId);
    }
    if ('requestId' in result && result.requestId) {
        return String(result.requestId);
    }
    if ('request_id' in result && result.request_id) {
        return String(result.request_id);
    }

    return undefined;
}

/**
 * Log CloudBase manager call result with RequestId
 */
export function logCloudBaseResult(logger: Logger | undefined, result: any): void {
    if (!logger) {
        return;
    }

    const requestId = extractRequestId(result);
    logger({
        type: 'capiResult',
        requestId,
        result,
    });
}

// 导出环境管理器实例供其他地方使用
export { envManager };
