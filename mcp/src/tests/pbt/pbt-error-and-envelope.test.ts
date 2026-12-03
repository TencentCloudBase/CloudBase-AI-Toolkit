/**
 * Historical-bug Property-Based Tests: Tool Result Envelopes, Error Guidance,
 * Credential Failure Classification, RequestId Extraction, and Repeat-Error Guard.
 *
 * Historical commits covered:
 * - 684862be (harden hosted tool contracts and error signalling / isError on { success: false })
 * - 0e6fbc42 (hosted MCP defect batch: isError semantics)
 * - 257a2919 (unify credential-failure classification and boundary receipts)
 * - 80320623 (separate credential scope rejections from expired tokens)
 * - 0b0e7d82 (centralize error guidance by Code instead of per-tool message regex)
 * - 5717eaa0 (explain InsufficientBalance without misleading recharge advice)
 * - a772d6d6 (include RequestId in error logs and tool responses)
 * - 820a425a (always install the shared tool pipeline regardless of telemetry toggle)
 */
import { describe, expect, it } from "vitest";
import { arb, assertProperty } from "./pbt-engine.js";
import {
  buildJsonToolResult,
  buildTextErrorResult,
  isBusinessFailureToolResult,
  ToolPayloadError,
  toolPayloadErrorToResult,
  withBusinessFailureIsError,
} from "../../utils/tool-result.js";
import {
  classifyCredentialFailure,
  enhanceErrorMessage,
  findErrorGuidance,
  isCredentialExpiredError,
  isCredentialScopeLimitedError,
  resolveErrorCode,
  resolveRequestId,
  type CredentialFailureKind,
} from "../../utils/error-guidance.js";
import {
  __resetRepeatGuardForTests,
  applyRepeatGuardToPayload,
  getRepeatGuardSnapshot,
  REPEAT_GUARD_THRESHOLD,
  resetRepeatGuard,
} from "../../utils/repeat-error-guard.js";

const VALID_CREDENTIAL_KINDS = new Set<CredentialFailureKind>([
  "expired",
  "scope_limited",
  "invalid",
  "cam_denied",
  "other",
]);

describe("PBT: Tool Result Envelopes & Business-Failure Signalling (commits 684862be, 0e6fbc42)", () => {
  /**
   * Property P1 (commits 684862be, 0e6fbc42):
   * Any structured tool result carrying `{ success: false }` — whether at top level,
   * inside `structuredContent`, or serialized inside any text content item — MUST be
   * detected by `isBusinessFailureToolResult`, and `withBusinessFailureIsError` MUST
   * set `isError: true` idempotently without mutating the original object.
   */
  it("P1: detects business failures across all envelope shapes and sets isError idempotently", () => {
    const payloadArb = arb.record({
      success: arb.boolean(),
      code: arb.option(arb.string({ minLength: 1, maxLength: 24 })),
      message: arb.unicode({ minLength: 0, maxLength: 64 }),
      placement: arb.constantFrom("textJson", "structuredContent", "topLevel", "mixedText"),
      extraMeta: arb.option(arb.record({ panel: arb.string({ minLength: 1, maxLength: 12 }) })),
    });

    assertProperty("business-failure-isError-envelope", payloadArb, (input) => {
      const payload: Record<string, unknown> = {
        success: input.success,
        message: input.message,
        ...(input.code !== undefined ? { code: input.code } : {}),
      };

      let envelope: Record<string, unknown>;
      if (input.placement === "textJson") {
        envelope = buildJsonToolResult(payload, input.extraMeta);
      } else if (input.placement === "structuredContent") {
        envelope = {
          content: [{ type: "text", text: "plain non-json summary" }],
          structuredContent: payload,
        };
      } else if (input.placement === "topLevel") {
        envelope = { ...payload, content: [] };
      } else {
        envelope = {
          content: [
            { type: "text", text: "not valid json {{{" },
            { type: "text", text: JSON.stringify(payload) },
          ],
        };
      }

      const expectedFailure = input.success === false;
      expect(isBusinessFailureToolResult(envelope)).toBe(expectedFailure);

      const snapshotBefore = JSON.stringify(envelope);
      const wrapped = withBusinessFailureIsError(envelope);
      const wrappedTwice = withBusinessFailureIsError(wrapped);

      // Original input is never mutated
      expect(JSON.stringify(envelope)).toBe(snapshotBefore);
      // Idempotence: wrapping twice yields identical shape
      expect(wrappedTwice).toEqual(wrapped);
      if (expectedFailure) {
        expect((wrapped as Record<string, unknown>).isError).toBe(true);
      } else {
        expect((wrapped as Record<string, unknown>).isError).not.toBe(true);
      }
    });
  });

  /**
   * Property P2 (commits 684862be, 0e6fbc42):
   * `buildTextErrorResult(text)` MUST always set `isError: true` and preserve
   * exact text for arbitrary Unicode strings; `isBusinessFailureToolResult` MUST
   * never throw on arbitrary malformed JSON values or primitives.
   */
  it("P2: buildTextErrorResult always marks isError=true and detector never throws on fuzz inputs", () => {
    assertProperty("text-error-result-contract", arb.unicode({ minLength: 0, maxLength: 120 }), (text) => {
      const res = buildTextErrorResult(text);
      expect(res.isError).toBe(true);
      expect(res.content).toEqual([{ type: "text", text }]);
    });

    assertProperty("detector-total-safety", arb.jsonValue(3), (val) => {
      const res = isBusinessFailureToolResult(val);
      expect(typeof res).toBe("boolean");
      const wrapped = withBusinessFailureIsError(val);
      expect(wrapped).toEqual(val && typeof val === "object" && res ? { ...(val as object), isError: true } : val);
    });

    assertProperty(
      "tool-payload-error-roundtrip",
      arb.record({
        success: arb.constant(false),
        code: arb.string({ minLength: 1, maxLength: 20 }),
        message: arb.unicode({ minLength: 1, maxLength: 60 }),
      }),
      (payload) => {
        const err = new ToolPayloadError(payload);
        const result = toolPayloadErrorToResult(err);
        expect(result).not.toBeNull();
        expect(isBusinessFailureToolResult(result)).toBe(true);
        const marked = withBusinessFailureIsError(result);
        expect((marked as Record<string, unknown>).isError).toBe(true);
      },
    );
  });
});

describe("PBT: Unified Credential Failure Classification & Error Guidance (commits 257a2919, 80320623, 0b0e7d82, 5717eaa0, a772d6d6)", () => {
  const authCodeArb = arb.constantFrom(
    "AuthFailure.TokenFailure",
    "AuthFailure.SignatureFailure",
    "AuthFailure.UnauthorizedOperation",
    "UnauthorizedOperation",
    "InvalidCredential",
    "11014",
    "213",
  );

  const nonAuthCodeArb = arb.constantFrom(
    "InvalidParameter",
    "InvalidParameterValue",
    "ResourceNotFound",
    "EXCEED_REQUEST_LIMIT",
    "InsufficientBalance",
    "InternalError",
    "LimitExceeded",
  );

  const messageArb = arb.constantFrom(
    "Token verification failed",
    "tmp secret key expire",
    "token expired",
    "signature is expired",
    "invalid token",
    "invalid token format in config",
    "token is invalid",
    "invalid credential supplied",
    "UnauthorizedOperation: CAM denied",
    "Forbidden by policy",
    "JWT token expired during local validation",
    "ECONNRESET: token expired on socket",
    "ETIMEDOUT waiting for token",
    "OutOfWriteRequestQuota write request overrun",
    "ordinary server failure",
    "",
  );

  /**
   * Property P3 (commits 257a2919, 80320623):
   * Mutual exclusion and single-source-of-truth classification invariant:
   * For ANY combination of code + message + error shape:
   * 1. `classifyCredentialFailure(e)` returns one of the 5 canonical kinds.
   * 2. `isCredentialExpiredError(e)` and `isCredentialScopeLimitedError(e)` are NEVER both true.
   * 3. Both booleans match `classifyCredentialFailure(e)` strictly.
   * 4. If `findErrorGuidance(e)` returns a credential guidance, its code matches the classification.
   */
  it("P3: expired and scope_limited are strictly mutually exclusive and agree with classifyCredentialFailure", () => {
    const errorArb = arb.record({
      code: arb.option(arb.oneOf(authCodeArb, nonAuthCodeArb), 0.35),
      message: messageArb,
      useErrorInstance: arb.boolean(),
      codeSlot: arb.constantFrom("code", "Code", "errorCode", "Response.Error", "meta.upstreamCode", "eCode"),
    });

    assertProperty("credential-failure-mutual-exclusion", errorArb, (spec) => {
      const base: Record<string, unknown> = spec.useErrorInstance
        ? (new Error(spec.message) as unknown as Record<string, unknown>)
        : { message: spec.message };

      if (spec.code !== undefined) {
        if (spec.codeSlot === "Response.Error") {
          base.Response = { Error: { Code: spec.code, Message: spec.message } };
        } else if (spec.codeSlot === "meta.upstreamCode") {
          base.meta = { upstreamCode: spec.code };
        } else {
          base[spec.codeSlot] = spec.code;
        }
      }

      const kind = classifyCredentialFailure(base);
      const isExpired = isCredentialExpiredError(base);
      const isScopeLimited = isCredentialScopeLimitedError(base);

      expect(VALID_CREDENTIAL_KINDS.has(kind)).toBe(true);
      // Mutual exclusion
      expect(isExpired && isScopeLimited).toBe(false);
      // Strict agreement with classifier
      expect(isExpired).toBe(kind === "expired");
      expect(isScopeLimited).toBe(kind === "scope_limited");

      // Guidance consistency when not matched by specific non-auth code registry
      const guidance = findErrorGuidance(base);
      if (spec.code !== "EXCEED_REQUEST_LIMIT" && spec.code !== "InsufficientBalance") {
        if (kind === "expired") {
          expect(guidance?.code).toBe("AuthFailure.TokenFailure");
        } else if (kind === "scope_limited") {
          expect(guidance?.code).toBe("AuthFailure.UnauthorizedOperation");
        } else {
          expect(guidance).toBeNull();
        }
      }
    });
  });

  /**
   * Property P4 (commits 257a2919, 80320623, 0b0e7d82):
   * Structured non-auth error codes ALWAYS dominate incidental token phrases in message:
   * an error with a non-auth Code MUST classify as "other" even if its message says
   * "invalid token" or "token expired".
   */
  it("P4: structured non-auth code dominates incidental auth/token phrases in message", () => {
    const inputArb = arb.record({
      code: nonAuthCodeArb,
      message: messageArb,
    });

    assertProperty("non-auth-code-dominance", inputArb, ({ code, message }) => {
      const err = { code, message };
      expect(resolveErrorCode(err)).toBe(code);
      expect(classifyCredentialFailure(err)).toBe("other");
      expect(isCredentialExpiredError(err)).toBe(false);
      expect(isCredentialScopeLimitedError(err)).toBe(false);
    });
  });

  /**
   * Property P5 (commit 257a2919):
   * Codeless errors carrying local/network token context (JWT / ECONNRESET / ETIMEDOUT /
   * ENOTFOUND / network / timeout / local validation) MUST NOT be misclassified as
   * cloud STS expiration or scope limitation.
   */
  it("P5: codeless local/network errors are never misclassified as cloud credential expiry", () => {
    const localContextArb = arb.constantFrom(
      "JWT",
      "ECONNRESET",
      "ETIMEDOUT",
      "ENOTFOUND",
      "network",
      "timeout",
      "local validation",
      "format in",
    );
    const tokenPhraseArb = arb.constantFrom(
      "token expired",
      "invalid token",
      "Token verification failed",
      "tmp secret key expire",
      "token is invalid",
    );

    assertProperty(
      "local-network-token-suppression",
      arb.tuple(localContextArb, tokenPhraseArb, arb.ascii({ minLength: 0, maxLength: 16 })),
      ([ctx, phrase, noise]) => {
        const err = new Error(`${ctx}: ${phrase} (${noise})`);
        expect(classifyCredentialFailure(err)).toBe("other");
        expect(isCredentialExpiredError(err)).toBe(false);
        expect(isCredentialScopeLimitedError(err)).toBe(false);
      },
    );
  });

  /**
   * Property P6 (commits 0b0e7d82, 5717eaa0, a772d6d6):
   * `enhanceErrorMessage(err, message)` MUST always preserve `message` as an exact prefix
   * (protecting telemetry error-message aggregation) and `resolveRequestId` MUST normalize
   * all four RequestId casing locations without throwing on arbitrary objects.
   */
  it("P6: enhanceErrorMessage preserves prefix and resolveRequestId normalizes all 4 locations", () => {
    const reqIdArb = arb.stringFromCharset("abcdef0123456789-", { minLength: 6, maxLength: 36 });
    const slotArb = arb.constantFrom("requestId", "RequestId", "requestID", "Response.RequestId");

    assertProperty(
      "enhance-prefix-and-request-id",
      arb.record({
        code: arb.option(arb.oneOf(authCodeArb, nonAuthCodeArb), 0.3),
        message: arb.unicode({ minLength: 0, maxLength: 80 }),
        reqId: reqIdArb,
        slot: slotArb,
      }),
      ({ code, message, reqId, slot }) => {
        const err: Record<string, unknown> = { message, ...(code ? { code } : {}) };
        if (slot === "Response.RequestId") {
          err.Response = { RequestId: reqId };
        } else {
          err[slot] = reqId;
        }

        const enhanced = enhanceErrorMessage(err, message);
        expect(enhanced.startsWith(message)).toBe(true);
        expect(resolveRequestId(err)).toBe(reqId);
      },
    );

    assertProperty("resolve-request-id-total-safety", arb.jsonValue(2), (val) => {
      const id = resolveRequestId(val);
      expect(typeof id).toBe("string");
    });
  });
});

describe("PBT: Repeat-Error Guard State Machine & Multi-Tenant Isolation", () => {
  /**
   * Property P7:
   * Across arbitrary interleaved streams of `(tenant, event)` across distinct credentials:
   * - Each tenant maintains an independent streak count.
   * - `repeat_guard` attaches if and only if the SAME tenant sees >= REPEAT_GUARD_THRESHOLD
   *   consecutive errors with identical `(code, message.slice(0, 200))`.
   * - Any success (`resetRepeatGuard`) resets only that tenant's streak to 0.
   * - `payload.message` is NEVER mutated.
   */
  it("P7: repeat guard enforces exact threshold per credential without cross-tenant leakage", () => {
    const eventArb = arb.record({
      tenant: arb.constantFrom(0, 1, 2),
      kind: arb.constantFrom("error", "error", "error", "success"),
      code: arb.constantFrom("ENV_REQUIRED", "AUTH_REQUIRED", "INVALID_PARAM"),
      message: arb.constantFrom("missing env", "login required", "bad arg"),
    });

    assertProperty(
      "repeat-guard-state-machine",
      arb.array(eventArb, { minLength: 1, maxLength: 35 }),
      (events) => {
        __resetRepeatGuardForTests();
        const servers = [0, 1, 2].map((idx) => ({
          cloudBaseOptions: {
            secretId: `AKID_TENANT_${idx}`,
            token: `tok_${idx}`,
            site: "domestic",
          },
        }));
        const model = [0, 1, 2].map(() => ({ lastKey: null as string | null, count: 0 }));

        for (const ev of events) {
          const server = servers[ev.tenant];
          const state = model[ev.tenant];

          if (ev.kind === "success") {
            resetRepeatGuard(server);
            state.lastKey = null;
            state.count = 0;
            expect(getRepeatGuardSnapshot(server).consecutiveCount).toBe(0);
          } else {
            const key = `${ev.code}|${ev.message.slice(0, 200)}`;
            if (state.lastKey === key) {
              state.count += 1;
            } else {
              state.lastKey = key;
              state.count = 1;
            }

            const inputPayload = { success: false, code: ev.code, message: ev.message };
            const output = applyRepeatGuardToPayload(inputPayload, server);

            expect(output.message).toBe(ev.message);
            expect(getRepeatGuardSnapshot(server).consecutiveCount).toBe(state.count);

            if (state.count >= REPEAT_GUARD_THRESHOLD) {
              expect(output.repeat_guard).toBeDefined();
              expect((output.repeat_guard as { consecutive_count: number }).consecutive_count).toBe(
                state.count,
              );
              expect((output.repeat_guard as { code: string }).code).toBe(ev.code);
            } else {
              expect(output.repeat_guard).toBeUndefined();
            }
          }
        }
        __resetRepeatGuardForTests();
      },
      { trials: 200 },
    );
  });
});
