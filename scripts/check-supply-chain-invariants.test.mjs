import test from "node:test";
import assert from "node:assert/strict";
import {
  findDangerousRunExpressions,
  findUnpinnedActions,
  runSelfTest,
} from "./check-supply-chain-invariants.mjs";

test("supply-chain invariant self-test passes", () => {
  assert.doesNotThrow(() => runSelfTest());
});

test("floating action tags are rejected and commit SHAs are accepted", () => {
  const sha = "34e114876b0b11c390a56381ad16ebd13914f8d5";
  assert.equal(findUnpinnedActions(`uses: actions/checkout@${sha}\n`).length, 0);
  assert.equal(findUnpinnedActions("uses: actions/setup-node@v4\n").length, 1);
});

test("env indirection is allowed and direct run interpolation is not", () => {
  const workflow = [
    "steps:",
    "  - env:",
    "      REF: ${{ github.head_ref }}",
    "    run: echo \"$REF\"",
    "  - run: echo ${{ inputs.tag }}",
  ].join("\n");
  const findings = findDangerousRunExpressions(workflow);
  assert.equal(findings.length, 1);
  assert.match(findings[0].message, /inputs\.tag/);
});
