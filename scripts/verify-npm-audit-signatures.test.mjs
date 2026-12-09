import test from "node:test";
import assert from "node:assert/strict";
import {
  evaluateNpmAuditSignatures,
  runSelfTest,
} from "./verify-npm-audit-signatures.mjs";

test("npm audit signature self-test passes", () => {
  assert.doesNotThrow(() => runSelfTest());
});

test("a broad decompress match does not hide a second missing signature", () => {
  const result = evaluateNpmAuditSignatures({
    stdout: JSON.stringify({
      invalid: [],
      missing: [
        { name: "decompress", version: "11.1.4" },
        { name: "ws", version: "8.0.0" },
      ],
    }),
    exitCode: 1,
    allowedSpecs: ["decompress@11.1.4"],
  });
  assert.equal(result.ok, false);
  assert.ok(result.problems.some((problem) => problem.includes("ws@8.0.0")));
});
