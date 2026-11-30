import { describe, expect, it } from "vitest";
import { readRequestedEnvId, withRequestedEnvId } from "./env-binding.js";

describe("per-call envId slot", () => {
  it("is visible inside the call and gone afterwards", async () => {
    expect(readRequestedEnvId()).toBeUndefined();
    const inside = await withRequestedEnvId("env-a", () => readRequestedEnvId());
    expect(inside).toBe("env-a");
    expect(readRequestedEnvId()).toBeUndefined();
  });

  it("restores an outer value after a nested call", async () => {
    const seen = await withRequestedEnvId("env-outer", async () => {
      const inner = await withRequestedEnvId("env-inner", () => readRequestedEnvId());
      return { inner, afterInner: readRequestedEnvId() };
    });
    expect(seen.inner).toBe("env-inner");
    expect(seen.afterInner).toBe("env-outer");
  });

  it("does not leak across concurrent calls", async () => {
    const run = (envId: string) =>
      withRequestedEnvId(envId, async () => {
        await Promise.resolve();
        return readRequestedEnvId();
      });
    const [a, b] = await Promise.all([run("env-a"), run("env-b")]);
    expect(a).toBe("env-a");
    expect(b).toBe("env-b");
  });

  it("leaves the bound env alone when no per-call envId is given", async () => {
    await expect(withRequestedEnvId(undefined, () => readRequestedEnvId())).resolves.toBeUndefined();
  });
});
