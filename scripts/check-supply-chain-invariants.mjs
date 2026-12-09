#!/usr/bin/env node
/**
 * Zero-dependency supply-chain and workflow invariant check.
 *
 * Fails when:
 * - a GitHub Action `uses:` ref is not a 40-character commit SHA
 * - root `.npmrc` drops `ignore-scripts=true`
 * - `pnpm-workspace.yaml` drops a positive `minimumReleaseAge`
 * - mcp runtime dependencies `@cloudbase/*`, `@modelcontextprotocol/sdk`,
 *   `express`, `ws`, or `zod` use a floating range
 * - a workflow `run:` script interpolates `${{ github.event.* }}`,
 *   `${{ github.event_name }}`, `${{ inputs.* }}`, or `${{ github.head_ref }}`
 * - the pnpm `decompress` alias and the mcp package override disagree
 *
 *   node scripts/check-supply-chain-invariants.mjs
 *   node scripts/check-supply-chain-invariants.mjs --self-test
 */

import { readdirSync, readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { resolveAllowedDecompressSpecs } from "./verify-npm-audit-signatures.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const SHA_REF = /^[0-9a-f]{40}$/;
const SENSITIVE_NAME = /^(?:@cloudbase\/[^/]+|@modelcontextprotocol\/sdk|express|ws|zod)$/;
const EXACT_VERSION =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const EXPRESSION = /\$\{\{([\s\S]*?)\}\}/g;

function activeLines(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
}

export function listRunScriptLines(workflowText) {
  const lines = String(workflowText || "").split(/\r?\n/);
  const scriptLines = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^\s*#/.test(line)) continue;
    const match = line.match(/^(\s*)(?:-\s*)?run:\s*(.*)$/);
    if (!match) continue;

    const indent = match[1].length;
    const rest = match[2].trim();
    const block = rest === ""
      || rest === "|"
      || rest === "|-"
      || rest === "|+"
      || rest === ">"
      || rest === ">-"
      || rest === ">+";

    if (!block) {
      scriptLines.push({ line: index + 1, text: match[2] });
      continue;
    }

    for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
      const next = lines[cursor];
      if (next.trim() === "") {
        scriptLines.push({ line: cursor + 1, text: next });
        continue;
      }
      const nextIndent = next.match(/^\s*/)[0].length;
      if (nextIndent <= indent) break;
      scriptLines.push({ line: cursor + 1, text: next });
    }
  }

  return scriptLines;
}

export function expressionIsDangerous(expression) {
  const normalized = String(expression || "").replace(/\s+/g, " ");
  if (/\bgithub\.event\./.test(normalized)) return true;
  if (/\bgithub\.event_name\b/.test(normalized)) return true;
  if (/\bgithub\.head_ref\b/.test(normalized)) return true;
  if (/\binputs\b/.test(normalized)) return true;
  return false;
}

export function findDangerousRunExpressions(workflowText) {
  const findings = [];
  for (const scriptLine of listRunScriptLines(workflowText)) {
    for (const match of scriptLine.text.matchAll(EXPRESSION)) {
      if (!expressionIsDangerous(match[1])) continue;
      findings.push({
        line: scriptLine.line,
        message: `untrusted expression interpolated into a run script: \${{ ${match[1].trim()} }}`,
      });
    }
  }
  return findings;
}

export function findUnpinnedActions(workflowText) {
  const findings = [];
  const lines = String(workflowText || "").split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index];
    if (/^\s*#/.test(raw)) continue;
    const match = raw.match(/^\s*(?:-\s*)?uses:\s*(.+?)\s*$/);
    if (!match) continue;

    let value = match[1];
    if (!value.startsWith("\"") && !value.startsWith("'")) {
      value = value.replace(/\s+#.*$/, "");
    }
    value = value.replace(/^["']|["']$/g, "").trim();
    if (!value) continue;

    if (value.startsWith("./")) continue;

    if (value.startsWith("docker://")) {
      if (!value.includes("@sha256:")) {
        findings.push({
          line: index + 1,
          message: `docker action is not pinned by digest: ${value}`,
        });
      }
      continue;
    }

    const at = value.lastIndexOf("@");
    if (at <= 0) {
      findings.push({
        line: index + 1,
        message: `action is not pinned to a commit SHA: ${value}`,
      });
      continue;
    }

    const ref = value.slice(at + 1);
    if (!SHA_REF.test(ref)) {
      findings.push({
        line: index + 1,
        message: `action ref must be a 40-character commit SHA: ${value}`,
      });
    }
  }

  return findings;
}

export function hasIgnoreScripts(npmrcText) {
  return activeLines(npmrcText).some((line) => /^ignore-scripts=true$/.test(line));
}

export function hasMinimumReleaseAge(workspaceText) {
  return activeLines(workspaceText).some((line) => /^minimumReleaseAge:\s*[1-9]\d*(?:\s+#.*)?$/.test(line));
}

export function checkSensitiveDependencies(packageJson) {
  const dependencies = packageJson && packageJson.dependencies ? packageJson.dependencies : {};
  const findings = [];
  const present = [];

  for (const [name, version] of Object.entries(dependencies)) {
    if (!SENSITIVE_NAME.test(name)) continue;
    present.push(name);
    if (typeof version !== "string" || !EXACT_VERSION.test(version)) {
      findings.push(`${name} must use an exact version, found ${JSON.stringify(version)}`);
    }
  }

  return { findings, present };
}

function workflowFiles(rootDir) {
  const directory = path.join(rootDir, ".github", "workflows");
  return readdirSync(directory)
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .sort()
    .map((name) => path.join(directory, name));
}

export function checkRepository(rootDir) {
  const findings = [];
  let actionCount = 0;
  let workflowCount = 0;

  let files = [];
  try {
    files = workflowFiles(rootDir);
  } catch (error) {
    findings.push(`.github/workflows: ${error.message}`);
  }

  for (const file of files) {
    workflowCount += 1;
    const relative = path.relative(rootDir, file);
    const text = readFileSync(file, "utf8");
    const unpinned = findUnpinnedActions(text);
    const usesCount = (text.match(/^\s*(?:-\s*)?uses:/gm) || []).length;
    actionCount += usesCount - unpinned.length;
    for (const finding of unpinned) {
      findings.push(`${relative}:${finding.line}: ${finding.message}`);
    }
    for (const finding of findDangerousRunExpressions(text)) {
      findings.push(`${relative}:${finding.line}: ${finding.message}`);
    }
  }

  const npmrcPath = path.join(rootDir, ".npmrc");
  let npmrcOk = false;
  try {
    npmrcOk = hasIgnoreScripts(readFileSync(npmrcPath, "utf8"));
  } catch (error) {
    findings.push(`.npmrc: ${error.message}`);
  }
  if (!npmrcOk && findings.every((item) => !item.startsWith(".npmrc:"))) {
    findings.push(".npmrc must keep ignore-scripts=true");
  }

  const workspacePath = path.join(rootDir, "pnpm-workspace.yaml");
  let workspaceText = "";
  try {
    workspaceText = readFileSync(workspacePath, "utf8");
  } catch (error) {
    findings.push(`pnpm-workspace.yaml: ${error.message}`);
  }
  if (workspaceText && !hasMinimumReleaseAge(workspaceText)) {
    findings.push("pnpm-workspace.yaml must keep a positive minimumReleaseAge");
  }

  const packagePath = path.join(rootDir, "mcp", "package.json");
  let packageText = "";
  let sensitive = { findings: [], present: [] };
  try {
    packageText = readFileSync(packagePath, "utf8");
    sensitive = checkSensitiveDependencies(JSON.parse(packageText));
  } catch (error) {
    findings.push(`mcp/package.json: ${error.message}`);
  }
  for (const finding of sensitive.findings) {
    findings.push(`mcp/package.json: ${finding}`);
  }

  if (workspaceText && packageText) {
    const alias = resolveAllowedDecompressSpecs({
      workspaceYaml: workspaceText,
      packageJson: packageText,
    });
    for (const problem of alias.problems) findings.push(problem);
  }

  return {
    ok: findings.length === 0,
    findings,
    workflowCount,
    actionCount,
    sensitivePresent: sensitive.present,
  };
}

function printReport(rootDir, result) {
  if (result.ok) {
    console.log(`Supply-chain invariants ok (${result.workflowCount} workflows, ${result.actionCount} pinned actions).`);
    console.log("OK: .npmrc ignore-scripts=true");
    console.log("OK: pnpm-workspace.yaml minimumReleaseAge");
    console.log(`OK: exact runtime versions: ${result.sensitivePresent.join(", ") || "(none)"}`);
    for (const name of ["express", "ws"]) {
      if (!result.sensitivePresent.includes(name)) {
        console.log(`OK: ${name} is not a direct runtime dependency`);
      }
    }
    console.log("OK: run scripts do not interpolate github.event, inputs, or github.head_ref");
    return;
  }

  console.error(`Supply-chain invariant check failed for ${rootDir}:`);
  for (const finding of result.findings) console.error(`- ${finding}`);
}

export function runSelfTest() {
  const pinned = "actions/checkout@34e114876b0b11c390a56381ad16ebd13914f8d5 # v4.2.2";
  assert.equal(findUnpinnedActions(`- uses: ${pinned}`).length, 0);
  assert.equal(findUnpinnedActions("- uses: actions/checkout@v4\n").length, 1);
  assert.equal(findUnpinnedActions("- uses: actions/checkout@beta\n").length, 1);
  assert.equal(findUnpinnedActions("- uses: actions/checkout@latest\n").length, 1);
  assert.equal(findUnpinnedActions("- uses: ./.github/actions/local\n").length, 0);

  const safeWorkflow = [
    "jobs:",
    "  sync:",
    "    if: github.event.inputs.commit_changes == 'true'",
    "    steps:",
    `      - uses: ${pinned}`,
    "        env:",
    "          SOURCE_BRANCH: ${{ github.event.inputs.source_branch }}",
    "        run: |",
    "          echo \"$SOURCE_BRANCH\"",
  ].join("\n");
  assert.deepEqual(findDangerousRunExpressions(safeWorkflow), []);

  const unsafeWorkflow = [
    "jobs:",
    "  sync:",
    "    steps:",
    "      - run: git push origin ${{ github.event.inputs.target_branch }}",
    "      - run: echo ${{ inputs.version }}",
    "      - run: echo ${{ github.head_ref }}",
    "      - run: echo ${{ github.event_name }}",
  ].join("\n");
  assert.equal(findDangerousRunExpressions(unsafeWorkflow).length, 4);

  assert.equal(hasIgnoreScripts("# ignore-scripts=true\nfund=false\n"), false);
  assert.equal(hasIgnoreScripts("ignore-scripts=true\n"), true);
  assert.equal(hasMinimumReleaseAge("# minimumReleaseAge: 4320\n"), false);
  assert.equal(hasMinimumReleaseAge("minimumReleaseAge: 0\n"), false);
  assert.equal(hasMinimumReleaseAge("minimumReleaseAge: 4320   # 3 days\n"), true);

  const floating = checkSensitiveDependencies({
    dependencies: { "@cloudbase/mcp": "^1.0.0", zod: "~4.0.0", express: "4.18.2", leftpad: "^1.0.0" },
  });
  assert.equal(floating.findings.length, 2);
  assert.equal(floating.present.includes("express"), true);

  const exact = checkSensitiveDependencies({
    dependencies: { "@cloudbase/mcp": "1.0.0-beta.25", zod: "4.6.6" },
  });
  assert.deepEqual(exact.findings, []);

  const dir = mkdtempSync(path.join(os.tmpdir(), "supply-chain-invariants-"));
  try {
    mkdirSync(path.join(dir, ".github", "workflows"), { recursive: true });
    mkdirSync(path.join(dir, "mcp"), { recursive: true });
    writeFileSync(path.join(dir, ".npmrc"), "ignore-scripts=true\n");
    writeFileSync(path.join(dir, "pnpm-workspace.yaml"), "minimumReleaseAge: 4320\n");
    writeFileSync(path.join(dir, "mcp", "package.json"), JSON.stringify({
      dependencies: { zod: "4.6.6", "@modelcontextprotocol/sdk": "1.32.2" },
    }));
    writeFileSync(path.join(dir, ".github", "workflows", "ok.yml"), safeWorkflow);
    assert.equal(checkRepository(dir).ok, true);

    writeFileSync(
      path.join(dir, ".github", "workflows", "bad.yml"),
      "jobs:\n  bad:\n    steps:\n      - run: echo ${{ github.head_ref }}\n",
    );
    assert.equal(checkRepository(dir).ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

if (isDirectRun()) {
  if (process.argv.includes("--self-test")) {
    runSelfTest();
    console.log("check-supply-chain-invariants self-test: ok");
  } else {
    const result = checkRepository(REPO_ROOT);
    printReport(REPO_ROOT, result);
    process.exit(result.ok ? 0 : 1);
  }
}
