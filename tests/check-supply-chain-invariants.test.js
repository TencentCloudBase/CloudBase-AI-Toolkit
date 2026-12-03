import { expect, test } from "vitest";
import { runSelfTest } from "../scripts/check-supply-chain-invariants.mjs";
import { runSelfTest as runAuditSelfTest } from "../scripts/verify-npm-audit-signatures.mjs";

test("supply-chain invariant self-test passes", () => {
  expect(() => runSelfTest()).not.toThrow();
});

test("npm audit signature allowlist self-test passes", () => {
  expect(() => runAuditSelfTest()).not.toThrow();
});
