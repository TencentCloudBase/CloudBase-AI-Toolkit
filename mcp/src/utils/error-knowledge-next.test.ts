import { describe, expect, it } from "vitest";
import {
  appendKnowledgeHint,
  buildKnowledgeNext,
  formatKnowledgeHint,
} from "./error-knowledge-next.js";

describe("error-knowledge-next", () => {
  it.each([
    "DDL_USE_APPLY_MIGRATION", // invalid_argument
    "PG_NOT_READY", // precondition
    "MIGRATION_TASK_TIMEOUT", // unavailable
    "DEPLOY_FAILED", // internal
  ])("offers knowledge lookups for %s", (code) => {
    expect(buildKnowledgeNext(code).length).toBe(2);
  });

  it.each([
    "AUTH_REQUIRED", // action_required：需要人确认
    "AuthFailure.TokenFailure", // permission：凭据指引已有 next_step
    "OBJECT_NOT_FOUND", // not_found：查文档不改变下一步
    "NOT_REGISTERED_CODE", // 未登记的错误码
    undefined,
  ])("leaves %s to its existing guidance", (code) => {
    expect(buildKnowledgeNext(code)).toEqual([]);
  });

  it("never hardcodes a skillName that may be missing at runtime", () => {
    const next = buildKnowledgeNext("MIGRATION_TASK_TIMEOUT");
    expect(next[0]).toMatchObject({
      tool: "searchKnowledgeBase",
      action: "skill",
      suggested_args: { mode: "skill" },
    });
    expect(next[0].suggested_args).not.toHaveProperty("skillName");
    expect(next[1]).toMatchObject({
      tool: "searchKnowledgeBase",
      action: "searchDocs",
      suggested_args: {
        mode: "docs",
        action: "searchDocs",
        query: "MIGRATION_TASK_TIMEOUT",
      },
    });
  });

  it("keeps the original message as the prefix and embeds callable args", () => {
    const hinted = appendKnowledgeHint("boom", "PG_NOT_READY");
    expect(hinted.startsWith("boom")).toBe(true);
    expect(hinted).toContain('searchKnowledgeBase(mode="skill")');
    expect(hinted).toContain('query="PG_NOT_READY"');
    expect(hinted).toContain("不要原样重试");
  });

  it("leaves unrelated errors untouched", () => {
    expect(appendKnowledgeHint("boom", "AUTH_REQUIRED")).toBe("boom");
    expect(appendKnowledgeHint("boom", "NOT_REGISTERED_CODE")).toBe("boom");
    expect(appendKnowledgeHint("boom")).toBe("boom");
    expect(formatKnowledgeHint("PG_NOT_READY")).toContain("searchKnowledgeBase");
  });
});
