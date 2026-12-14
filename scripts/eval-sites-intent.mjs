#!/usr/bin/env node
// scripts/eval-sites-intent.mjs
// Evaluates the CloudBase Sites UserPromptSubmit intent hook against
// tests/hooks/eval/sites-intent-prompts.jsonl. Same shape as
// scripts/eval-skill-inject.mjs: JSONL fixture in, metrics + error lists out.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = join(__dirname, "..");
const datasetPath = join(projectRoot, "tests", "hooks", "eval", "sites-intent-prompts.jsonl");
const hookPath = join(projectRoot, "plugin", "cloudbase-sites", "hooks", "on-user-prompt-submit.mjs");

function loadDataset(path) {
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

function classify(prompt, cwd) {
  const result = spawnSync(process.execPath, [hookPath], {
    cwd,
    encoding: "utf8",
    timeout: 5000,
    env: { ...process.env, CLOUDBASE_SITES_INTENT_DRY_RUN: "1" },
    input: JSON.stringify({ cwd, prompt }),
  });
  if (result.status !== 0) return "none";
  try {
    const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
    if (context.includes("detected intent:** create")) return "create";
    if (context.includes("detected intent:** preview")) return "preview";
    return "none";
  } catch {
    return "none";
  }
}

function computeMetrics(dataset, actual) {
  let tp = 0, fp = 0, fn = 0, tn = 0;
  const byCategory = {};
  for (let i = 0; i < dataset.length; i++) {
    const item = dataset[i];
    const cat = item.category;
    byCategory[cat] ??= { tp: 0, fp: 0, fn: 0, tn: 0, total: 0 };
    byCategory[cat].total++;
    const hit = actual[i] !== "none";
    const expected = item.expected !== "none";
    if (hit && expected) { tp++; byCategory[cat].tp++; }
    else if (hit && !expected) { fp++; byCategory[cat].fp++; }
    else if (!hit && expected) { fn++; byCategory[cat].fn++; }
    else { tn++; byCategory[cat].tn++; }
  }
  const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  const falseTriggerRate = tn + fp > 0 ? fp / (tn + fp) : 0;
  const missRate = tp + fn > 0 ? fn / (tp + fn) : 0;
  return { tp, fp, fn, tn, precision, recall, f1, falseTriggerRate, missRate, byCategory };
}

function main() {
  const dataset = loadDataset(datasetPath);
  console.log("=== CloudBase Sites 意图识别评估报告 ===");
  console.log(`数据集: ${datasetPath}`);
  console.log(`Prompt 数量: ${dataset.length}`);
  console.log();

  // An empty-enough cwd is the branch where a create intent used to trigger
  // init. Use a fresh empty dir so the fixture measures classifyIntent alone.
  const cwd = mkdtempSync(join(tmpdir(), "cloudbase-sites-intent-eval-"));
  let actual;
  try {
    actual = dataset.map((item) => classify(item.prompt, cwd));
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  const m = computeMetrics(dataset, actual);
  console.log("总体指标:");
  console.log(`  Precision:      ${m.precision.toFixed(4)} (${m.tp}/${m.tp + m.fp})`);
  console.log(`  Recall:         ${m.recall.toFixed(4)} (${m.tp}/${m.tp + m.fn})`);
  console.log(`  F1:             ${m.f1.toFixed(4)}`);
  console.log(`  误触发率 (FPR): ${m.falseTriggerRate.toFixed(4)} (${m.fp}/${m.tn + m.fp})`);
  console.log(`  漏触发率 (FNR): ${m.missRate.toFixed(4)} (${m.fn}/${m.tp + m.fn})`);
  console.log(`  TP=${m.tp} TN=${m.tn} FP=${m.fp} FN=${m.fn}`);
  console.log();
  console.log("按类别统计:");
  for (const [cat, d] of Object.entries(m.byCategory).sort()) {
    console.log(`  ${cat.padEnd(18)} n=${d.total} tp=${d.tp} tn=${d.tn} fp=${d.fp} fn=${d.fn}`);
  }
  console.log();

  const fps = dataset.filter((_, i) => actual[i] !== "none" && dataset[i].expected === "none");
  console.log(`误触发清单 (${fps.length} 条):`);
  if (fps.length === 0) console.log("  (无)");
  else fps.forEach((item, i) => console.log(`  [${i + 1}] "${item.prompt}" → ${actual[dataset.indexOf(item)]} (${item.note})`));
  console.log();

  const fns = dataset.filter((_, i) => actual[i] === "none" && dataset[i].expected !== "none");
  console.log(`漏触发清单 (${fns.length} 条):`);
  if (fns.length === 0) console.log("  (无)");
  else fns.forEach((item, i) => console.log(`  [${i + 1}] "${item.prompt}" → none, expected ${item.expected} (${item.note})`));
  console.log();

  // Report only: no CI gating, no required check, no merge-blocking exit code.
  const exitCode = m.f1 >= 0.5 ? 0 : 1;
  console.log(exitCode === 0 ? `✓ F1=${m.f1.toFixed(4)} 达到阈值 0.5` : `⚠ F1=${m.f1.toFixed(4)} 低于阈值 0.5`);
  process.exit(exitCode);
}

main();
