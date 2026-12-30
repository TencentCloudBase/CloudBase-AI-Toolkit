import { afterEach, describe, expect, it, vi } from "vitest";
import { t } from "../i18n/index.js";
import {
    resolveBillingDisclosure,
    setBillingProbeForTests,
} from "./billing-disclosure.js";

afterEach(() => {
    setBillingProbeForTests(undefined);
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
