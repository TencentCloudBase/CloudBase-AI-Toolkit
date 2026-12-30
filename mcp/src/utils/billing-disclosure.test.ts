import { afterEach, describe, expect, it, vi } from "vitest";
import { t } from "../i18n/index.js";
import {
    defaultBillingProbe,
    resolveBillingDisclosure,
    resolveCreateBillingRegion,
    setBillingProbeForTests,
} from "./billing-disclosure.js";

const calculatePackageCreatePrice = vi.hoisted(() => vi.fn());

vi.mock("../cloudbase-manager.js", () => ({
    getCloudBaseManager: vi.fn(async () => ({
        env: { calculatePackageCreatePrice },
    })),
}));

const mockReadProjectConfig = vi.hoisted(() => vi.fn());
const mockReadCloudbaseRcBinding = vi.hoisted(() => vi.fn());

vi.mock("./project-config-reader.js", () => ({
    readProjectConfig: mockReadProjectConfig,
}));

vi.mock("./project-config.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("./project-config.js")>();
    return { ...actual, readCloudbaseRcBinding: mockReadCloudbaseRcBinding };
});

afterEach(() => {
    setBillingProbeForTests(undefined);
    vi.unstubAllEnvs();
    mockReadProjectConfig.mockReturnValue(undefined);
    mockReadCloudbaseRcBinding.mockReturnValue(undefined);
});

describe("resolveBillingDisclosure", () => {
    it("uses the console fallback when the probe returns no quote", async () => {
        setBillingProbeForTests(async () => ({}));
        const disclosure = await resolveBillingDisclosure({
            actionKey: "manageEnv.create",
            args: { action: "create", alias: "demo" },
        });
        expect(disclosure.resourceType).toBe(t("confirmation.billing.resourceType.env"));
        expect(disclosure.pricing).toBe("费用以控制台为准");
        expect(disclosure.billingCycle).toBe("费用以控制台为准");
    });

    it("keeps a quoted price and a duration-derived cycle when the probe succeeds", async () => {
        setBillingProbeForTests(async () => ({
            pricing: "预计 ￥19.9",
            billingCycle: "1 个月",
        }));
        const disclosure = await resolveBillingDisclosure({
            actionKey: "manageEnv.create",
            args: { action: "create", duration: 1 },
        });
        expect(disclosure.pricing).toBe("预计 ￥19.9");
        expect(disclosure.billingCycle).toBe("1 个月");
    });

    it("falls back independently when the probe throws", async () => {
        setBillingProbeForTests(async () => {
            throw new Error("quote unavailable");
        });
        const disclosure = await resolveBillingDisclosure({
            actionKey: "callCloudApi.tcb.CreateBranch",
            args: { service: "tcb", action: "CreateBranch" },
        });
        expect(disclosure.resourceType).toBe(t("confirmation.billing.resourceType.branch"));
        expect(disclosure.pricing).toBe(t("confirmation.billing.consoleFallback"));
        expect(disclosure.billingCycle).toBe(t("confirmation.billing.consoleFallback"));
    });

    it("uses args duration for the cycle when the probe omits it", async () => {
        setBillingProbeForTests(async () => ({ pricing: "预计 ￥9" }));
        const disclosure = await resolveBillingDisclosure({
            actionKey: "manageEnv.renew",
            args: { action: "renew", duration: 3 },
        });
        expect(disclosure.pricing).toBe("预计 ￥9");
        expect(disclosure.billingCycle).toBe(t("confirmation.billing.cycleMonths", { months: 3 }));
    });
});

describe("resolveCreateBillingRegion", () => {
    it("uses session region when manageEnv(create) omits region", () => {
        expect(
            resolveCreateBillingRegion(
                { action: "create", alias: "demo" },
                { region: "ap-guangzhou" },
            ),
        ).toBe("ap-guangzhou");
    });

    it("uses TCB_REGION when create omits region and the session has none", () => {
        vi.stubEnv("TCB_REGION", "ap-guangzhou");
        expect(resolveCreateBillingRegion({ action: "create" })).toBe("ap-guangzhou");
    });

    it("uses the international site default when create omits region", () => {
        vi.stubEnv("TCB_SITE", "intl");
        expect(resolveCreateBillingRegion({ action: "create" })).toBe("ap-singapore");
        expect(
            resolveCreateBillingRegion({ action: "create" }, { site: "intl" }),
        ).toBe("ap-singapore");
    });

    it("lets an explicit create region win over session and site defaults", () => {
        vi.stubEnv("TCB_SITE", "intl");
        expect(
            resolveCreateBillingRegion(
                { action: "create", region: "ap-shanghai" },
                { site: "intl", region: "ap-singapore" },
            ),
        ).toBe("ap-shanghai");
    });

    it("quotes manageEnv(create) with the resolved region when region is omitted", async () => {
        calculatePackageCreatePrice.mockResolvedValue({
            RealTotalCost: 100,
            TimeSpan: 1,
            TimeUnit: "m",
        });
        vi.stubEnv("TCB_SITE", "intl");
        await defaultBillingProbe({
            actionKey: "manageEnv.create",
            args: { action: "create", packageId: "baas_personal" },
        });
        expect(calculatePackageCreatePrice).toHaveBeenCalledWith(
            expect.objectContaining({ region: "ap-singapore" }),
        );
    });
});
