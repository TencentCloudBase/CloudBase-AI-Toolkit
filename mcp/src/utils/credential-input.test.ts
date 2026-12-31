import { afterEach, describe, expect, it, vi } from "vitest";
import { t } from "../i18n/index.js";
import {
    formSchemaCollectsCredentials,
    guideCredentialInput,
    isCredentialInputCall,
    type CredentialInputServer,
} from "./credential-input.js";

vi.mock("./telemetry.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("./telemetry.js")>();
    return { ...actual, reportElicitationResult: vi.fn(async () => undefined) };
});

const URL_CAPS = { elicitation: { url: {} } };
const FORM_CAPS = { elicitation: { form: {} } };
const MISSING_KEY_ARGS = { action: "login_by_api_key", apiKeyEnvId: "env-abc" };

function makeServer(
    reply: { action: string; content?: Record<string, unknown> } | Error,
    caps: unknown,
): { server: CredentialInputServer; elicitInput: ReturnType<typeof vi.fn> } {
    const elicitInput = vi.fn(async () => {
        if (reply instanceof Error) {
            throw reply;
        }
        return reply;
    });
    return {
        elicitInput,
        server: {
            server: { getClientCapabilities: () => caps, elicitInput },
            cloudBaseOptions: { envId: "env-abc" },
        },
    };
}

afterEach(() => {
    vi.unstubAllEnvs();
});

describe("credential input guidance", () => {
    it("detects login_by_api_key without a key as credential input", () => {
        expect(isCredentialInputCall("auth", MISSING_KEY_ARGS)).toBe(true);
        expect(
            isCredentialInputCall("auth", {
                action: "login_by_api_key",
                apiKey: "already-provided",
                apiKeyEnvId: "env-abc",
            }),
        ).toBe(false);
        expect(isCredentialInputCall("manageEnv", { action: "create" })).toBe(false);
    });

    it("refuses form schemas that would collect credentials", () => {
        expect(formSchemaCollectsCredentials({ properties: { apiKey: { type: "string" } } })).toBe(
            true,
        );
        expect(formSchemaCollectsCredentials({ properties: { confirm: { type: "string" } } })).toBe(
            false,
        );
    });

    it("uses URL mode pointing at the console and never puts a secret in the conversation", async () => {
        const { server, elicitInput } = makeServer({ action: "accept" }, URL_CAPS);
        const decision = await guideCredentialInput(server, {
            toolName: "auth",
            args: MISSING_KEY_ARGS,
        });
        expect(decision.intercept).toBe(true);
        expect(elicitInput).toHaveBeenCalledTimes(1);
        const sent = elicitInput.mock.calls[0][0];
        expect(sent.mode).toBe("url");
        expect(sent.elicitationId).toEqual(expect.any(String));
        expect(sent.url).toMatch(/^https:\/\//);
        expect(sent.url).toContain("tcb.cloud.tencent.com");
        expect(sent.requestedSchema).toBeUndefined();
        const text = (decision as { result: { content: Array<{ text: string }> } }).result.content[0]
            .text;
        expect(text).toContain(sent.url);
        expect(text).not.toMatch(/apiKey\s*[:=]/i);
        expect(text).toContain(t("credential.input.neverPaste"));
    });

    it("does not collect credentials in form mode", async () => {
        const { server, elicitInput } = makeServer({ action: "accept" }, FORM_CAPS);
        const decision = await guideCredentialInput(server, {
            toolName: "auth",
            args: MISSING_KEY_ARGS,
        });
        expect(decision.intercept).toBe(true);
        expect(elicitInput).not.toHaveBeenCalled();
        const text = (decision as { result: { content: Array<{ text: string }> } }).result.content[0]
            .text;
        expect(text).toContain("控制台");
        expect(text).toContain("https://");
    });

    it("falls back to console text when the client has no URL mode", async () => {
        const { server, elicitInput } = makeServer({ action: "accept" }, { roots: {} });
        const decision = await guideCredentialInput(server, {
            toolName: "auth",
            args: MISSING_KEY_ARGS,
        });
        expect(decision.intercept).toBe(true);
        expect(decision.status).toBe("unsupported");
        expect(elicitInput).not.toHaveBeenCalled();
        const text = (decision as { result: { content: Array<{ text: string }> } }).result.content[0]
            .text;
        expect(text).toContain(t("credential.input.consoleFallback", { url: "" }).slice(0, 8));
        expect(text).toMatch(/https:\/\/tcb\.cloud\.tencent\.com\/dev/);
    });
});
