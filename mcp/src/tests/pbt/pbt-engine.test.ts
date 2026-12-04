/**
 * Meta-tests for the zero-dependency PBT & Rose-Tree Delta-Shrinking engine.
 * Verifies PRNG determinism, reproducible seeds, and shrinking to minimal
 * counterexamples across ints, strings, arrays, tuples, records, and async checks.
 */
import { describe, expect, it } from "vitest";
import {
  arb,
  assertAsyncProperty,
  assertProperty,
  checkAsyncProperty,
  checkProperty,
  createPRNG,
} from "./pbt-engine.js";

describe("PBT engine meta-tests: determinism and delta-shrinking", () => {
  it("produces identical sequences for the same seed and diverges for different seeds", () => {
    const rngA = createPRNG(42);
    const rngB = createPRNG(42);
    const rngC = createPRNG(43);

    const seqA = Array.from({ length: 50 }, () => rngA.nextInt(-1000, 1000));
    const seqB = Array.from({ length: 50 }, () => rngB.nextInt(-1000, 1000));
    const seqC = Array.from({ length: 50 }, () => rngC.nextInt(-1000, 1000));

    expect(seqA).toEqual(seqB);
    expect(seqA).not.toEqual(seqC);
  });

  it("shrinks failing integers to the exact minimal threshold", () => {
    const result = checkProperty(
      "int-threshold",
      arb.int(0, 10000),
      (n) => n < 42,
      { seed: 101, trials: 200 },
    );

    expect(result.passed).toBe(false);
    if (!result.passed) {
      expect(result.shrunkCounterexample).toBe(42);
      expect(result.shrinkSteps).toBeGreaterThan(0);
    }
  });

  it("shrinks failing strings via delta-debugging to the minimal offending substring", () => {
    const result = checkProperty(
      "string-substring",
      arb.stringFromCharset("abc", { minLength: 0, maxLength: 30 }),
      (s) => !s.includes("bc"),
      { seed: 202, trials: 300 },
    );

    expect(result.passed).toBe(false);
    if (!result.passed) {
      expect(result.shrunkCounterexample).toBe("bc");
      expect(result.shrunkCounterexample.length).toBeLessThanOrEqual(
        result.initialCounterexample.length,
      );
    }
  });

  it("shrinks failing arrays via delta-debugging to minimal length and minimal elements", () => {
    const result = checkProperty(
      "array-sum-limit",
      arb.array(arb.int(0, 100), { minLength: 0, maxLength: 15 }),
      (arr) => arr.reduce((a, b) => a + b, 0) < 50,
      { seed: 303, trials: 200 },
    );

    expect(result.passed).toBe(false);
    if (!result.passed) {
      const sum = result.shrunkCounterexample.reduce((a, b) => a + b, 0);
      expect(sum).toBe(50);
      expect(result.shrunkCounterexample.length).toBe(1);
      expect(result.shrunkCounterexample).toEqual([50]);
    }
  });

  it("shrinks failing records across independent fields", () => {
    const result = checkProperty(
      "record-shrink",
      arb.record({
        count: arb.int(0, 500),
        flag: arb.boolean(),
        tag: arb.stringFromCharset("xyz", { minLength: 0, maxLength: 12 }),
      }),
      ({ count, flag, tag }) => !(flag && count >= 10 && tag.includes("z")),
      { seed: 404, trials: 400 },
    );

    expect(result.passed).toBe(false);
    if (!result.passed) {
      expect(result.shrunkCounterexample).toEqual({
        count: 10,
        flag: true,
        tag: "z",
      });
    }
  });

  it("shrinks chained (monadic) arbitraries cleanly", () => {
    const pairedArb = arb
      .int(1, 50)
      .chain((limit) => arb.int(0, limit * 2).map((val) => ({ limit, val })));

    const result = checkProperty(
      "chain-shrink",
      pairedArb,
      ({ limit, val }) => val <= limit,
      { seed: 505, trials: 200 },
    );

    expect(result.passed).toBe(false);
    if (!result.passed) {
      expect(result.shrunkCounterexample.val).toBeGreaterThan(
        result.shrunkCounterexample.limit,
      );
      expect(result.shrunkCounterexample.limit).toBeLessThanOrEqual(
        result.initialCounterexample.limit,
      );
    }
  });

  it("supports async property checks and shrinks async counterexamples", async () => {
    const pass = await assertAsyncProperty(
      "async-pass",
      arb.int(0, 100),
      async (n) => {
        await Promise.resolve();
        return n >= 0;
      },
      { trials: 50 },
    );
    expect(pass.passed).toBe(true);

    const fail = await checkAsyncProperty(
      "async-fail",
      arb.int(0, 1000),
      async (n) => {
        await Promise.resolve();
        expect(n).toBeLessThan(17);
      },
      { seed: 606, trials: 200 },
    );
    expect(fail.passed).toBe(false);
    if (!fail.passed) {
      expect(fail.shrunkCounterexample).toBe(17);
    }
  });

  it("reports reproducible seed and minimal counterexample when assertProperty throws", () => {
    expect(() =>
      assertProperty("diagnostic-format", arb.int(0, 1000), (n) => n < 5, {
        seed: 707,
        trials: 200,
      }),
    ).toThrow(/PBT_SEED=707[\s\S]*Minimal shrunk counterexample: 5/);
  });
});
