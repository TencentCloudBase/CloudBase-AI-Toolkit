#!/usr/bin/env node
/**
 * Verify `npm audit signatures` without masking unrelated failures.
 *
 * pnpm aliases `decompress` to `npm:@xhmikosr/decompress@<pinned>`. npm then
 * looks up the unscoped name `decompress@<pinned>`, which is not a published
 * version (the public `decompress` line is 4.x). That single ETARGET / missing
 * signature is an allowlisted false positive. Every other invalid signature,
 * missing signature, or registry error still fails the command.
 *
 *   node scripts/verify-npm-audit-signatures.mjs
 *   node scripts/verify-npm-audit-signatures.mjs --self-test
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const ALIAS_PATTERN = /^npm:@xhmikosr\/decompress@(\d+\.\d+\.\d+)$/;
const NOTARGET_PATTERN = /No matching version found for ([^\s'"]+)/g;
const INVALID_TEXT_PATTERN =
  /invalid registry signature|invalid attestation|EINTEGRITYSIGNATURE|EATTESTATIONVERIFY/i;
const NPM_CODE_PATTERN = /npm ERR! code (\S+)/g;

function stripAnsi(text) {
  return String(text || "").replace(/\u001b\[[0-9;]*m/g, "");
}

function activeLines(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
}

export function specFromAliasValue(value) {
  if (typeof value !== "string") return null;
  const match = value.trim().match(ALIAS_PATTERN);
  return match ? `decompress@${match[1]}` : null;
}

export function readWorkspaceDecompressAlias(workspaceText) {
  for (const line of activeLines(workspaceText)) {
    const match = line.match(/^decompress:\s*(\S+)/);
    if (!match) continue;
    return specFromAliasValue(match[1]);
  }
  return null;
}

export function readPackageDecompressAlias(packageJsonText) {
  const parsed = JSON.parse(packageJsonText);
  const value = parsed && parsed.overrides ? parsed.overrides.decompress : undefined;
  return specFromAliasValue(value);
}

/**
 * Allow only the exact aliased package when both manifests agree.
 * A missing override means there is nothing to allow. A disagreement fails closed.
 */
export function resolveAllowedDecompressSpecs({ workspaceYaml = "", packageJson = "" } = {}) {
  const problems = [];
  let workspaceSpec = null;
  let packageSpec = null;

  try {
    workspaceSpec = readWorkspaceDecompressAlias(workspaceYaml);
  } catch (error) {
    problems.push(`Unable to read pnpm decompress alias: ${error.message}`);
  }

  if (packageJson.trim()) {
    try {
      packageSpec = readPackageDecompressAlias(packageJson);
    } catch (error) {
      problems.push(`Unable to read mcp package decompress override: ${error.message}`);
    }
  }

  if (workspaceSpec && packageSpec && workspaceSpec !== packageSpec) {
    problems.push(
      `decompress alias drift: pnpm-workspace.yaml allows ${workspaceSpec} but mcp/package.json allows ${packageSpec}`,
    );
  }

  const spec = workspaceSpec || packageSpec;
  return {
    ok: problems.length === 0,
    specs: spec ? [spec] : [],
    problems,
  };
}

function extractJsonObject(text) {
  const source = stripAnsi(text);
  const start = source.indexOf("{");
  const end = source.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(source.slice(start, end + 1));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    return null;
  }
  return null;
}

export function signatureSpec(item) {
  if (typeof item === "string") return item.trim().replace(/[.,]+$/, "");
  if (item && typeof item === "object" && item.name && item.version) {
    return `${item.name}@${item.version}`;
  }
  return "";
}

function collectNotargets(text) {
  const specs = [];
  for (const match of stripAnsi(text).matchAll(NOTARGET_PATTERN)) {
    specs.push(match[1].replace(/[.,]+$/, ""));
  }
  return specs;
}

function collectNpmCodes(text) {
  return [...stripAnsi(text).matchAll(NPM_CODE_PATTERN)].map((match) => match[1]);
}

/**
 * Classify an `npm audit signatures` result.
 * Allowlisted entries may be missing or an ETARGET. Invalid signatures are never ignored.
 */
export function evaluateNpmAuditSignatures({
  stdout = "",
  stderr = "",
  exitCode = 0,
  allowedSpecs = [],
} = {}) {
  const allowed = new Set(allowedSpecs);
  const combined = stripAnsi(`${stdout}\n${stderr}`);
  const parsed = extractJsonObject(stdout) || extractJsonObject(combined);
  const problems = [];
  const notargets = collectNotargets(combined);
  const codes = collectNpmCodes(combined);
  const hasAuditArrays = Boolean(
    parsed && (Array.isArray(parsed.invalid) || Array.isArray(parsed.missing)),
  );

  if (hasAuditArrays) {
    for (const item of parsed.invalid || []) {
      problems.push(`invalid signature: ${signatureSpec(item) || JSON.stringify(item)}`);
    }
    for (const item of parsed.missing || []) {
      const spec = signatureSpec(item);
      if (!spec || !allowed.has(spec)) {
        problems.push(`missing signature: ${spec || JSON.stringify(item)}`);
      }
    }
  } else if (parsed && parsed.error) {
    const summary = String(
      parsed.error.summary || parsed.error.message || parsed.error.code || "npm error",
    );
    const onlyAllowedTarget = notargets.length > 0 && notargets.every((spec) => allowed.has(spec));
    if (!onlyAllowedTarget || INVALID_TEXT_PATTERN.test(summary)) {
      problems.push(summary);
    }
  }

  for (const spec of notargets) {
    if (!allowed.has(spec)) problems.push(`no matching version: ${spec}`);
  }

  if (INVALID_TEXT_PATTERN.test(combined)) {
    const alreadyRecorded = problems.some((problem) => problem.startsWith("invalid signature:"));
    if (!alreadyRecorded) {
      problems.push("output reports an invalid registry signature or attestation");
    }
  }

  for (const code of codes) {
    if (code !== "ETARGET") problems.push(`npm error code ${code}`);
  }

  const allowlistedNotarget = notargets.length > 0 && notargets.every((spec) => allowed.has(spec));
  const allowlistedMissingOnly = hasAuditArrays
    && (parsed.invalid || []).length === 0
    && (parsed.missing || []).length > 0
    && (parsed.missing || []).every((item) => allowed.has(signatureSpec(item)));

  if (problems.length === 0 && exitCode !== 0 && !allowlistedNotarget && !allowlistedMissingOnly) {
    problems.push(`npm audit signatures exited ${exitCode} without an allowlisted decompress alias failure`);
  }

  return { ok: problems.length === 0, problems };
}

function loadAllowlist() {
  const workspaceYaml = readFileSync(path.join(REPO_ROOT, "pnpm-workspace.yaml"), "utf8");
  const packageJson = readFileSync(path.join(REPO_ROOT, "mcp", "package.json"), "utf8");
  return resolveAllowedDecompressSpecs({ workspaceYaml, packageJson });
}

function resolveAuditCwd() {
  const cwdPackage = path.join(process.cwd(), "package.json");
  try {
    const parsed = JSON.parse(readFileSync(cwdPackage, "utf8"));
    if (parsed.name === "@cloudbase/cloudbase-mcp") return process.cwd();
  } catch {
    // Fall through to the mcp package directory.
  }
  return path.join(REPO_ROOT, "mcp");
}

function main() {
  const allowlist = loadAllowlist();
  if (!allowlist.ok) {
    for (const problem of allowlist.problems) console.error(`::error::${problem}`);
    return 1;
  }

  const audit = spawnSync("npm", ["audit", "signatures", "--json"], {
    cwd: resolveAuditCwd(),
    encoding: "utf8",
    env: process.env,
  });

  if (audit.error) {
    console.error(`::error::Failed to run npm audit signatures: ${audit.error.message}`);
    return 1;
  }

  const stdout = audit.stdout || "";
  const stderr = audit.stderr || "";
  if (stdout.trim()) process.stdout.write(stdout.endsWith("\n") ? stdout : `${stdout}\n`);
  if (stderr.trim()) process.stderr.write(stderr.endsWith("\n") ? stderr : `${stderr}\n`);

  const result = evaluateNpmAuditSignatures({
    stdout,
    stderr,
    exitCode: audit.status ?? 1,
    allowedSpecs: allowlist.specs,
  });

  if (result.ok) {
    if ((audit.status ?? 1) !== 0) {
      const allowed = allowlist.specs.join(", ") || "(none)";
      console.error(`::warning::Ignoring known pnpm alias signature gap for ${allowed}`);
    }
    return 0;
  }

  for (const problem of result.problems) console.error(`::error::${problem}`);
  return 1;
}

export function runSelfTest() {
  const allowed = ["decompress@11.1.4"];

  const clean = evaluateNpmAuditSignatures({
    stdout: JSON.stringify({ invalid: [], missing: [] }),
    exitCode: 0,
    allowedSpecs: allowed,
  });
  assert.equal(clean.ok, true);

  const allowlistedMissing = evaluateNpmAuditSignatures({
    stdout: JSON.stringify({
      invalid: [],
      missing: [{ name: "decompress", version: "11.1.4", registry: "https://registry.npmjs.org" }],
    }),
    exitCode: 1,
    allowedSpecs: allowed,
  });
  assert.equal(allowlistedMissing.ok, true);

  const otherMissing = evaluateNpmAuditSignatures({
    stdout: JSON.stringify({
      invalid: [],
      missing: [
        { name: "decompress", version: "11.1.4" },
        { name: "left-pad", version: "1.0.0" },
      ],
    }),
    exitCode: 1,
    allowedSpecs: allowed,
  });
  assert.equal(otherMissing.ok, false);

  const invalidAlias = evaluateNpmAuditSignatures({
    stdout: JSON.stringify({
      invalid: [{ name: "decompress", version: "11.1.4", code: "EINTEGRITYSIGNATURE" }],
      missing: [],
    }),
    exitCode: 1,
    allowedSpecs: allowed,
  });
  assert.equal(invalidAlias.ok, false);

  const exactNotarget = evaluateNpmAuditSignatures({
    stdout: "",
    stderr: "npm ERR! code ETARGET\nnpm ERR! notarget No matching version found for decompress@11.1.4.\n",
    exitCode: 1,
    allowedSpecs: allowed,
  });
  assert.equal(exactNotarget.ok, true);

  const masked = evaluateNpmAuditSignatures({
    stdout: "",
    stderr: [
      "npm ERR! code ETARGET",
      "npm ERR! notarget No matching version found for decompress@11.1.4.",
      "left-pad@1.0.0 has an invalid registry signature",
    ].join("\n"),
    exitCode: 1,
    allowedSpecs: allowed,
  });
  assert.equal(masked.ok, false);

  const wrongVersion = evaluateNpmAuditSignatures({
    stderr: "npm ERR! code ETARGET\nnpm ERR! notarget No matching version found for decompress@11.1.3.\n",
    exitCode: 1,
    allowedSpecs: allowed,
  });
  assert.equal(wrongVersion.ok, false);

  const unexplained = evaluateNpmAuditSignatures({
    stdout: "",
    stderr: "npm ERR! code ECONNRESET\nnpm ERR! network failure\n",
    exitCode: 1,
    allowedSpecs: allowed,
  });
  assert.equal(unexplained.ok, false);

  const aligned = resolveAllowedDecompressSpecs({
    workspaceYaml: "decompress: npm:@xhmikosr/decompress@11.1.4\n",
    packageJson: JSON.stringify({ overrides: { decompress: "npm:@xhmikosr/decompress@11.1.4" } }),
  });
  assert.deepEqual(aligned.specs, ["decompress@11.1.4"]);
  assert.equal(aligned.ok, true);

  const drifted = resolveAllowedDecompressSpecs({
    workspaceYaml: "decompress: npm:@xhmikosr/decompress@11.1.4\n",
    packageJson: JSON.stringify({ overrides: { decompress: "npm:@xhmikosr/decompress@11.1.3" } }),
  });
  assert.equal(drifted.ok, false);

  const commented = readWorkspaceDecompressAlias(
    "# decompress: npm:@xhmikosr/decompress@1.0.0\nminimumReleaseAge: 4320\n",
  );
  assert.equal(commented, null);
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

if (isDirectRun()) {
  if (process.argv.includes("--self-test")) {
    runSelfTest();
    console.log("verify-npm-audit-signatures self-test: ok");
  } else {
    process.exit(main());
  }
}
