import { t } from "../i18n/index.js";
import { debug } from "./logger.js";
import { resolveSiteAndRegion } from "./site-map.js";

/**
 * Billing disclosure for pre-charge confirmation.
 *
 * Confirmation copy must always include three elements: resource type, pricing
 * basis/rate, and billing cycle. When a live quote cannot be fetched, both the
 * rate and the cycle fall back to the console-price phrase and confirmation is
 * still required.
 */

export const BILLING_PROBE_TIMEOUT_MS = 2_500;

export type BillingDisclosure = {
    resourceType: string;
    pricing: string;
    billingCycle: string;
};

export type BillingProbeInput = {
    actionKey: string;
    args: Record<string, unknown>;
    envId?: string;
    /** Session options used by manageEnv(create) region resolution. */
    cloudBaseOptions?: { site?: string; region?: string; envId?: string };
};

export type BillingProbeResult = {
    pricing?: string;
    billingCycle?: string;
};

export type BillingProbe = (input: BillingProbeInput) => Promise<BillingProbeResult>;

const RESOURCE_TYPE_KEYS: Record<string, Parameters<typeof t>[0]> = {
    "manageEnv.create": "confirmation.billing.resourceType.env",
    "manageEnv.modifyPlan": "confirmation.billing.resourceType.envPlan",
    "manageEnv.renew": "confirmation.billing.resourceType.envRenew",
    "manageLogs.createLogService": "confirmation.billing.resourceType.logService",
    "manageCloudRun.initEnv": "confirmation.billing.resourceType.cloudRun",
    "callCloudApi.tcb.CreateEnv": "confirmation.billing.resourceType.env",
    "callCloudApi.tcb.ModifyEnvPlan": "confirmation.billing.resourceType.envPlan",
    "callCloudApi.tcb.RenewEnv": "confirmation.billing.resourceType.envRenew",
    "callCloudApi.tcb.CreateBranch": "confirmation.billing.resourceType.branch",
    "callCloudApi.tcb.CreateEnvResource": "confirmation.billing.resourceType.envResource",
    "callCloudApi.tcbr.InitializeCloudRunResource": "confirmation.billing.resourceType.cloudRun",
    "callCloudApi.tcbr.CreateCloudRunServer": "confirmation.billing.resourceType.cloudRunServer",
};

function asText(value: unknown): string | undefined {
    if (typeof value === "string" && value.trim().length > 0) {
        return value.trim();
    }
    if (typeof value === "number" && Number.isFinite(value)) {
        return String(value);
    }
    return undefined;
}

function capiParams(args: Record<string, unknown>): Record<string, unknown> {
    const params = args.params;
    if (params !== null && typeof params === "object" && !Array.isArray(params)) {
        return params as Record<string, unknown>;
    }
    return {};
}

/**
 * Region used to quote manageEnv(create) / CreateEnv.
 * Matches env creation: explicit args.region, otherwise the same
 * resolveSiteAndRegion chain as the session manager (cloudBaseOptions →
 * TCB_REGION → project config → site default).
 */
export function resolveCreateBillingRegion(
    args: Record<string, unknown>,
    cloudBaseOptions?: { site?: string; region?: string },
): string {
    const explicit = asText(args.region) ?? asText(capiParams(args).Region);
    if (explicit) {
        return explicit;
    }
    return resolveSiteAndRegion({
        site: cloudBaseOptions?.site,
        region: cloudBaseOptions?.region,
    }).region;
}

function readDurationMonths(args: Record<string, unknown>): number | undefined {
    const params = capiParams(args);
    const raw = args.duration ?? args.period ?? params.Period ?? params.period;
    const value = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
    if (!Number.isFinite(value) || value <= 0) {
        return undefined;
    }
    return value;
}

function fallbackPhrase(): string {
    return t("confirmation.billing.consoleFallback");
}

function cycleFromMonths(months: number): string {
    return t("confirmation.billing.cycleMonths", { months });
}

function fenToYuan(value: unknown): number {
    const amount = Number(value);
    return Number.isFinite(amount) ? amount / 100 : NaN;
}

function formatQuotedPrice(priceResult: unknown): string | undefined {
    if (!priceResult || typeof priceResult !== "object") {
        return undefined;
    }
    const result = priceResult as Record<string, unknown>;
    const currency = result.Currency === "USD" ? "$" : "￥";
    const realTotal = fenToYuan(result.RealTotalCost);
    const total = fenToYuan(result.TotalCost);
    const amount = Number.isFinite(realTotal) && realTotal > 0 ? realTotal : total;
    if (!Number.isFinite(amount) || amount <= 0) {
        return undefined;
    }
    return t("confirmation.billing.quotedPrice", { currency, amount });
}

function cycleFromPriceResult(priceResult: unknown): string | undefined {
    if (!priceResult || typeof priceResult !== "object") {
        return undefined;
    }
    const result = priceResult as Record<string, unknown>;
    const span = Number(result.TimeSpan);
    const unit = typeof result.TimeUnit === "string" ? result.TimeUnit.toLowerCase() : "";
    if (!Number.isFinite(span) || span <= 0) {
        return undefined;
    }
    if (unit === "m" || unit === "month" || unit === "months" || unit === "") {
        return cycleFromMonths(span);
    }
    return t("confirmation.billing.cycleSpan", { span, unit: String(result.TimeUnit) });
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<T>((_, reject) => {
                timer = setTimeout(() => reject(new Error("billing_probe_timeout")), timeoutMs);
            }),
        ]);
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
    }
}

/**
 * Best-effort live quote. Any failure returns empty fields so the caller can
 * apply the console fallback. Never throws.
 */
export async function defaultBillingProbe(input: BillingProbeInput): Promise<BillingProbeResult> {
    try {
        const { getCloudBaseManager } = await import("../cloudbase-manager.js");
        const manager = await withTimeout(
            getCloudBaseManager({ requireEnvId: false }),
            BILLING_PROBE_TIMEOUT_MS,
        );
        const args = input.args;
        const params = capiParams(args);
        const packageId = asText(args.packageId) ?? asText(params.PackageId);
        const envId = asText(args.envId) ?? asText(params.EnvId) ?? asText(input.envId);
        const duration = readDurationMonths(args) ?? 1;
        const region = resolveCreateBillingRegion(args, input.cloudBaseOptions);

        if (
            (input.actionKey === "manageEnv.create" || input.actionKey === "callCloudApi.tcb.CreateEnv") &&
            packageId
        ) {
            const priceResult = await withTimeout(
                manager.env.calculatePackageCreatePrice({ packageId, region, period: duration }),
                BILLING_PROBE_TIMEOUT_MS,
            );
            return {
                pricing: formatQuotedPrice(priceResult),
                billingCycle: cycleFromPriceResult(priceResult) ?? cycleFromMonths(duration),
            };
        }

        if (
            (input.actionKey === "manageEnv.renew" || input.actionKey === "callCloudApi.tcb.RenewEnv") &&
            envId
        ) {
            const priceResult = await withTimeout(
                manager.env.calculatePackageRenewPrice({ envId, period: duration }),
                BILLING_PROBE_TIMEOUT_MS,
            );
            return {
                pricing: formatQuotedPrice(priceResult),
                billingCycle: cycleFromPriceResult(priceResult) ?? cycleFromMonths(duration),
            };
        }

        if (
            (input.actionKey === "manageEnv.modifyPlan" ||
                input.actionKey === "callCloudApi.tcb.ModifyEnvPlan") &&
            envId &&
            packageId
        ) {
            const priceResult = await withTimeout(
                manager.env.calculatePackageModifyPrice({ envId, newPackageId: packageId }),
                BILLING_PROBE_TIMEOUT_MS,
            );
            return {
                pricing: formatQuotedPrice(priceResult),
                billingCycle: cycleFromPriceResult(priceResult),
            };
        }

        return {};
    } catch (error) {
        debug("billing probe failed; confirmation will use the console fallback", {
            action: input.actionKey,
            error: error instanceof Error ? error.message : String(error),
        });
        return {};
    }
}

let probeImpl: BillingProbe = defaultBillingProbe;

/** Test hook: replace the live quote probe. Pass undefined to restore the default. */
export function setBillingProbeForTests(probe: BillingProbe | undefined): void {
    probeImpl = probe ?? defaultBillingProbe;
}

export function billingResourceType(actionKey: string): string {
    const key = RESOURCE_TYPE_KEYS[actionKey];
    return key ? t(key) : t("confirmation.billing.resourceType.generic");
}

/**
 * Resolve the three disclosure elements. Missing rate or cycle always becomes
 * the console fallback; confirmation is never skipped because a quote failed.
 */
export async function resolveBillingDisclosure(input: BillingProbeInput): Promise<BillingDisclosure> {
    const fallback = fallbackPhrase();
    const duration = readDurationMonths(input.args);
    let probed: BillingProbeResult = {};
    try {
        probed = await probeImpl(input);
    } catch (error) {
        debug("billing probe threw; confirmation will use the console fallback", {
            action: input.actionKey,
            error: error instanceof Error ? error.message : String(error),
        });
    }

    const pricing = probed.pricing?.trim() ? probed.pricing.trim() : fallback;
    const billingCycle = probed.billingCycle?.trim()
        ? probed.billingCycle.trim()
        : duration
          ? cycleFromMonths(duration)
          : fallback;

    return {
        resourceType: billingResourceType(input.actionKey),
        pricing,
        billingCycle,
    };
}
