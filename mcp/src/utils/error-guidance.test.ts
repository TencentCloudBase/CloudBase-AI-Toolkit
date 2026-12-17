import { describe, expect, it } from "vitest";
import {
  enhanceErrorMessage,
  errorMessageOf,
  findErrorGuidance,
  resolveErrorCode,
  resolveRequestId,
} from "./error-guidance.js";

// issue #994 的真实报错形态：SDK CloudBaseError 的 message 为 `[${action}] ${Message}`，
// 结构化错误码挂在 error.code 上（云 API Response.Error.Code）。
// 注意：客户端拿到的 Message 里没有 OutOfWriteRequestQuota 子码，那是后端日志里的形态。
const WRITE_OVERRUN_MESSAGE =
  "[PutItem] Write request overrun. Please improve write specifications, but if the problem cannot be solved, contact us.";

function apiError(message: string, fields: Record<string, unknown> = {}) {
  return Object.assign(new Error(message), fields);
}

describe("error-guidance", () => {
  describe("errorMessageOf", () => {
    it("keeps code, status and request id when a plain object is thrown", () => {
      const message = errorMessageOf({
        statusCode: 404,
        Code: "NoSuchKey",
        RequestId: "req-1",
      });
      expect(message).toContain("NoSuchKey");
      expect(message).toContain("statusCode=404");
      expect(message).toContain("req-1");
      expect(message).not.toContain("[object Object]");
    });

    it("still prefers an Error message", () => {
      expect(errorMessageOf(new Error("file not found"))).toBe("file not found");
    });
  });

  describe("findErrorGuidance", () => {
    it("never guesses from the Message alone", () => {
      // 关键回归：Message 是云 API 声明「可能随时变更、不应依赖」的字段。
      // 仅有英文文案、没有结构化 Code 时不得触发任何指引。
      expect(findErrorGuidance(apiError(WRITE_OVERRUN_MESSAGE))).toBeNull();
      expect(findErrorGuidance(apiError(WRITE_OVERRUN_MESSAGE, { code: "" }))).toBeNull();
    });

    it("matches the structured Code", () => {
      const guidance = findErrorGuidance(
        apiError(WRITE_OVERRUN_MESSAGE, { code: "EXCEED_REQUEST_LIMIT" }),
      );
      expect(guidance).not.toBeNull();
      expect(guidance?.docsUrl).toContain("EXCEED_REQUEST_LIMIT");
    });

    it("degrades to the generic entry instead of passing raw English through", () => {
      // Message 文案变更导致细分正则失配时的降级路径：结论仍然正确，只是不那么具体。
      const guidance = findErrorGuidance(
        apiError("Some brand new wording", { code: "EXCEED_REQUEST_LIMIT" }),
      );
      expect(guidance).not.toBeNull();
      expect(guidance?.summary).not.toContain("数据库写入配额");
      expect(guidance?.docsUrl).toContain("EXCEED_REQUEST_LIMIT");
    });

    it("does not mislabel read-quota as write-quota", () => {
      const guidance = findErrorGuidance(
        apiError("Read request overrun", { code: "EXCEED_REQUEST_LIMIT" }),
      );
      expect(guidance?.summary).not.toContain("数据库写入配额");
    });

    it("reads the Code from SDK/legacy mount points", () => {
      expect(resolveErrorCode({ code: "A.B" })).toBe("A.B");
      expect(resolveErrorCode({ Code: "A.B" })).toBe("A.B");
      expect(resolveErrorCode({ Response: { Error: { Code: "A.B" } } })).toBe("A.B");
      expect(resolveErrorCode(new Error("no code"))).toBeUndefined();
    });

    it("guides InsufficientBalance away from the 'just top up' reading", () => {
      // 云函数 410 的官方释义是「账号余额不足，请充值」，但云开发环境的可用量由
      // 环境资源点与套餐状态决定，与账户余额是两个独立维度。只按 Code 命中即可，
      // 不依赖 Message 措辞。
      const guidance = findErrorGuidance(
        apiError("Function invoke failed", { code: "InsufficientBalance" }),
      );
      expect(guidance).not.toBeNull();
      expect(guidance?.summary).toContain("不一定是账户欠费");
      expect(guidance?.summary).toContain("不会恢复环境资源点");
      expect(guidance?.summary).toContain("环境删除");
      expect(guidance?.summary).toContain("AvailableStatus");
      expect(guidance?.summary).toContain("不能判定");
      expect(guidance?.summary).toContain("删除记录和隔离状态证据");
    });

    it("matches InsufficientBalance case-insensitively", () => {
      expect(
        findErrorGuidance(apiError("boom", { code: "insufficientbalance" })),
      ).not.toBeNull();
    });
  });

  describe("enhanceErrorMessage", () => {
    it("appends guidance and the official docs link when matched", () => {
      const enhanced = enhanceErrorMessage(
        apiError(WRITE_OVERRUN_MESSAGE, { code: "EXCEED_REQUEST_LIMIT" }),
        WRITE_OVERRUN_MESSAGE,
      );

      expect(enhanced).toContain(WRITE_OVERRUN_MESSAGE);
      expect(enhanced).toContain("与单次写入的文档条数、文档大小无关");
      expect(enhanced).toContain("https://docs.cloudbase.net/error-code/EXCEED_REQUEST_LIMIT");
    });

    it("links to the dedicated error-code page, not the generic basic page", () => {
      // 实测：/error-code/basic/<CODE> 会退回 basic 通用页（只泛泛提及该码），
      // /error-code/<CODE> 才是专属页（同一错误码出现次数 17 vs 4）。
      const enhanced = enhanceErrorMessage(
        apiError(WRITE_OVERRUN_MESSAGE, { code: "EXCEED_REQUEST_LIMIT" }),
        WRITE_OVERRUN_MESSAGE,
      );
      expect(enhanced).not.toContain("/error-code/basic/");
    });

    it("keeps the Code in the output so error-code troubleshooting can hit the docs", () => {
      // #991 的错误码排障协议要求消息里含 `Category.Code`，否则 agent 无法检索官方文档。
      const enhanced = enhanceErrorMessage(
        apiError(WRITE_OVERRUN_MESSAGE, { code: "EXCEED_REQUEST_LIMIT" }),
        WRITE_OVERRUN_MESSAGE,
      );
      expect(enhanced).toMatch(/EXCEED_REQUEST_LIMIT/);
    });

    it("does not hardcode plan-specific numbers", () => {
      // 阈值随套餐变化，指引正文不得写死某个环境查到的数字。
      const enhanced = enhanceErrorMessage(
        apiError(WRITE_OVERRUN_MESSAGE, { code: "EXCEED_REQUEST_LIMIT" }),
        WRITE_OVERRUN_MESSAGE,
      );
      expect(enhanced).not.toMatch(/30,000|30000/);
    });

    it("passes unrelated errors through untouched", () => {
      const error = apiError("[PutItem] Collection does not exist", {
        code: "ResourceNotFound.Collection",
      });
      expect(enhanceErrorMessage(error, error.message)).toBe(error.message);
    });

    it("appends the plan/billing doc link for InsufficientBalance", () => {
      const enhanced = enhanceErrorMessage(
        apiError("[InvokeFunction] InsufficientBalance", { code: "InsufficientBalance" }),
        "[InvokeFunction] InsufficientBalance",
      );

      expect(enhanced).toContain("[InvokeFunction] InsufficientBalance");
      expect(enhanced).toContain("不一定是账户欠费");
      expect(enhanced).toContain("https://cloud.tencent.com/document/product/876/136006");
      // 体验版额度、资源包价格这类阈值随套餐变化，指引正文不得写死。
      expect(enhanced).not.toMatch(/3000|3,000/);
    });
  });

  describe("resolveRequestId", () => {
    it("normalizes the mount points used by SDK and requestFn paths", () => {
      expect(resolveRequestId({ requestId: "r1" })).toBe("r1");
      expect(resolveRequestId({ RequestId: "r2" })).toBe("r2");
      expect(resolveRequestId({ requestID: "r3" })).toBe("r3");
      expect(resolveRequestId({ Response: { RequestId: "r4" } })).toBe("r4");
      expect(resolveRequestId(new Error("no id"))).toBe("");
    });
  });
});
