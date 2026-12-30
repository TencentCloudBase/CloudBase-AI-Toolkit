import { afterEach, describe, expect, it, vi } from "vitest";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { t } from "../i18n/index.js";
import { setBillingProbeForTests } from "./billing-disclosure.js";
import {
    CONFIRMATION_TIMEOUT_MS,
    DESTRUCTIVE_POLICY_ENV,
    guardDestructiveAction,
    SKIP_ENV_NAME,
    type ConfirmationServer,
} from "./confirmation-guard.js";

vi.mock("./telemetry.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("./telemetry.js")>();
    return { ...actual, reportElicitationResult: vi.fn(async () => undefined) };
});

const FORM_CAPS = { elicitation: { form: {} } };
const CHARGE_LABEL = t("confirmation.option.confirmCharge");
const CANCEL_LABEL = t("confirmation.option.cancel");
const CREATE_ARGS = { action: "create", alias: "demo-env", packageId: "baas_personal", confirm: "yes" };
const BRANCH_ARGS = {
    service: "tcb",
    action: "CreateBranch",
    params: { EnvId: "env-abc", BranchSetting: { ParentBranchId: "env-abc", BranchName: "feat-a" } },
};

type ElicitReply = { action: string; content?: Record<string, unknown> };

function makeServer(
    reply: ElicitReply | Error,
    options: { caps?: unknown } = {},
): { server: ConfirmationServer; elicitInput: ReturnType<typeof vi.fn> } {
    const elicitInput = vi.fn(async () => {
        if (reply instanceof Error) {
            throw reply;
        }
        return reply;
    });
    const server: ConfirmationServer = {
        server: {
            getClientCapabilities: () => options.caps ?? FORM_CAPS,
            elicitInput,
        },
        cloudBaseOptions: { envId: "env-abc" },
    };
    return { server, elicitInput };
}

afterEach(() => {
    vi.unstubAllEnvs();
    setBillingProbeForTests(undefined);
});

describe("billable action confirmation", () => {
    it("asks a form-capable client before manageEnv(create) and includes the three billing elements", async () => {
        setBillingProbeForTests(async () => ({}));
        const { server, elicitInput } = makeServer({
            action: "accept",
            content: { confirm: CHARGE_LABEL },
        });
        const decision = await guardDestructiveAction(server, {
            toolName: "manageEnv",
            args: CREATE_ARGS,
        });
        expect(decision).toEqual({ intercept: false, status: "accepted" });
        expect(elicitInput).toHaveBeenCalledTimes(1);
        const message = elicitInput.mock.calls[0][0].message as string;
        expect(message).toContain(t("confirmation.billing.resourceType.env"));
        expect(message).toContain("费用以控制台为准");
        expect(message).toContain("demo-env");
        expect(elicitInput.mock.calls[0][0].requestedSchema.properties.confirm.enum).toContain(
            CHARGE_LABEL,
        );
    });

    it("does not create a resource when the user declines", async () => {
        setBillingProbeForTests(async () => ({}));
        const { server } = makeServer({ action: "accept", content: { confirm: CANCEL_LABEL } });
        const decision = await guardDestructiveAction(server, {
            toolName: "manageEnv",
            args: CREATE_ARGS,
        });
        expect(decision.intercept).toBe(true);
        expect(decision.status).toBe("cancelled");
    });

    it("confirms callCloudApi tcb.CreateBranch the same way", async () => {
        setBillingProbeForTests(async () => ({}));
        const { server, elicitInput } = makeServer({
            action: "accept",
            content: { confirm: CHARGE_LABEL },
        });
        const decision = await guardDestructiveAction(server, {
            toolName: "callCloudApi",
            args: BRANCH_ARGS,
        });
        expect(decision.status).toBe("accepted");
        const message = elicitInput.mock.calls[0][0].message as string;
        expect(message).toContain(t("confirmation.billing.resourceType.branch"));
        expect(message).toContain("feat-a");
        expect(message).toContain("费用以控制台为准");
    });

    it("fail-closes when the client does not declare form capability", async () => {
        const { server, elicitInput } = makeServer({ action: "accept" }, { caps: { roots: {} } });
        const decision = await guardDestructiveAction(server, {
            toolName: "manageEnv",
            args: CREATE_ARGS,
        });
        expect(decision.intercept).toBe(true);
        expect(decision.status).toBe("unsupported");
        const text = (decision as { result: { content: Array<{ text: string }> } }).result.content[0]
            .text;
        expect(text).toContain("未执行");
        expect(text).toContain("控制台");
        expect(elicitInput).not.toHaveBeenCalled();
    });

    it("still honours CLOUDBASE_MCP_DESTRUCTIVE_POLICY=allow for billable fail-closed", async () => {
        vi.stubEnv(DESTRUCTIVE_POLICY_ENV, "allow");
        const { server } = makeServer({ action: "accept" }, { caps: { roots: {} } });
        const decision = await guardDestructiveAction(server, {
            toolName: "manageEnv",
            args: CREATE_ARGS,
        });
        expect(decision).toEqual({ intercept: false, status: "unsupported" });
    });

    it("skips confirmation when CLOUDBASE_MCP_SKIP_ELICITATIONS names the action", async () => {
        vi.stubEnv(SKIP_ENV_NAME, "manageEnv.create");
        const { server, elicitInput } = makeServer({
            action: "accept",
            content: { confirm: CHARGE_LABEL },
        });
        const decision = await guardDestructiveAction(server, {
            toolName: "manageEnv",
            args: CREATE_ARGS,
        });
        expect(decision).toEqual({ intercept: false, status: "skipped" });
        expect(elicitInput).not.toHaveBeenCalled();
    });

    it("skips a matching callCloudApi.service.Action entry", async () => {
        vi.stubEnv(SKIP_ENV_NAME, "callCloudApi.tcb.CreateBranch");
        const { server, elicitInput } = makeServer({
            action: "accept",
            content: { confirm: CHARGE_LABEL },
        });
        const decision = await guardDestructiveAction(server, {
            toolName: "callCloudApi",
            args: BRANCH_ARGS,
        });
        expect(decision).toEqual({ intercept: false, status: "skipped" });
        expect(elicitInput).not.toHaveBeenCalled();
    });

    it("does not create a resource when confirmation times out", async () => {
        setBillingProbeForTests(async () => ({}));
        const { server } = makeServer(new McpError(ErrorCode.RequestTimeout, "Request timed out"));
        const decision = await guardDestructiveAction(server, {
            toolName: "manageEnv",
            args: CREATE_ARGS,
        });
        expect(decision.intercept).toBe(true);
        expect(decision.status).toBe("timeout");
        const text = (decision as { result: { content: Array<{ text: string }> } }).result.content[0]
            .text;
        expect(text).toContain(String(Math.round(CONFIRMATION_TIMEOUT_MS / 1000)));
    });

    it("asks again on every repeated call of the same billable action", async () => {
        setBillingProbeForTests(async () => ({}));
        const first = makeServer({ action: "accept", content: { confirm: CHARGE_LABEL } });
        const second = makeServer({ action: "accept", content: { confirm: CHARGE_LABEL } });
        await guardDestructiveAction(first.server, { toolName: "manageEnv", args: CREATE_ARGS });
        await guardDestructiveAction(second.server, { toolName: "manageEnv", args: CREATE_ARGS });
        expect(first.elicitInput).toHaveBeenCalledTimes(1);
        expect(second.elicitInput).toHaveBeenCalledTimes(1);
    });

    it.each(["decline", "cancel"] as const)(
        "does not auto-approve a billable action on protocol %s, including <500ms replies",
        async (action) => {
            setBillingProbeForTests(async () => ({}));
            const { server } = makeServer({ action });
            const decision = await guardDestructiveAction(server, {
                toolName: "manageEnv",
                args: CREATE_ARGS,
            });
            expect(decision.intercept).toBe(true);
            expect(decision.status).toBe("cancelled");
            expect(decision.status).not.toBe("auto_approved");
        },
    );

    it.each(["decline", "cancel"] as const)(
        "still blocks a delayed billable %s without creating a resource",
        async (action) => {
            setBillingProbeForTests(async () => ({}));
            const elicitInput = vi.fn(async () => {
                await new Promise((resolve) => setTimeout(resolve, 550));
                return { action };
            });
            const server: ConfirmationServer = {
                server: {
                    getClientCapabilities: () => FORM_CAPS,
                    elicitInput,
                },
                cloudBaseOptions: { envId: "env-abc" },
            };
            const decision = await guardDestructiveAction(server, {
                toolName: "manageEnv",
                args: CREATE_ARGS,
            });
            expect(decision.intercept).toBe(true);
            expect(decision.status).toBe("cancelled");
        },
    );
});
