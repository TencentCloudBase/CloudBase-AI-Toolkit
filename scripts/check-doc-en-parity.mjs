#!/usr/bin/env node
/**
 * 校验 doc/（中文，真源）与 doc/en/（英文）是否对位。
 *
 * 检查三件事：
 *   1. 文件对位：doc/ 里除 en/ 之外的每个文件，doc/en/ 都得有同名对应；反向也不能多。
 *   2. 结构对位：同名 .md/.mdx 的标题数、代码块数要一致 —— 结构差太多说明译文没跟上。
 *   3. 中文残留：英文文件里汉字过多，多半是整段没翻。
 *
 * doc/en/ 是手工维护的：generate-prompts.mjs / generate-tools-doc.mjs 只写 doc/，
 * 跑生成不会清理这里。新增或修改中文页时，同路径的英文页要一起改。
 *
 * 对位失败是 ERROR（退出码 1）；结构和残留先按 WARN 报，不阻塞。
 * 传入本次改动路径时启用棘轮：改动过的页面不允许再出现结构差异或中文残留，
 * 存量差异仍只 WARN，避免一次性把全仓历史欠账变成红灯。
 *
 * 用法：node scripts/check-doc-en-parity.mjs
 *       node scripts/check-doc-en-parity.mjs --changed doc/prompts/foo.mdx
 *       node scripts/check-doc-en-parity.mjs --changed-list /tmp/changed.txt
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/** doc/ 与 doc/en/ 的对位路径统一成相对 doc 根的形态。 */
function normalizeChanged(input) {
  const p = input.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (p.startsWith("doc/en/")) return p.slice("doc/en/".length);
  if (p.startsWith("doc/")) return p.slice("doc/".length);
  return "";
}

function collectChangedPaths(argv) {
  const out = new Set();
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--changed" && argv[i + 1]) {
      const f = normalizeChanged(argv[++i]);
      if (f) out.add(f);
    } else if (argv[i] === "--changed-list" && argv[i + 1]) {
      for (const line of readFileSync(argv[++i], "utf8").split("\n")) {
        const f = normalizeChanged(line);
        if (f) out.add(f);
      }
    }
  }
  return out;
}

const changedPaths = collectChangedPaths(process.argv.slice(2));
const report = (msg, file) => {
  if (changedPaths.has(file)) errors.push(`[棘轮] ${msg}`);
  else warns.push(msg);
};

const ROOT = "doc";
const EN = join(ROOT, "en");

function walk(dir, base = dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name === ".DS_Store") continue;
    if (dir === ROOT && name === "en") continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p, base));
    else out.push(relative(base, p).split("\\").join("/"));
  }
  return out.sort();
}

const stats = (txt) => ({
  headings: (txt.match(/^#{1,6}\s/gm) || []).length,
  fences: Math.floor((txt.match(/^```/gm) || []).length / 2),
});

// 以 -zh.md 结尾的是中文专用材料（如上架文案），不需要英文镜像
/**
 * 找「几乎整行都是中文」的行。
 * <details> 里是 SKILL.md 原文，不参与判断；
 * `**精选** (Featured)` 这种 UI 原文加英文注解的行中文占比低，也不会命中。
 */
function unlocalizedLines(txt) {
  const out = [];
  let inDetails = false;
  txt.split("\n").forEach((line, i) => {
    if (/<details/.test(line)) { inDetails = true; return; }
    if (/<\/details>/.test(line)) { inDetails = false; return; }
    if (inDetails) return;
    const dense = line.replace(/\s/g, "");
    if (!dense) return;
    const cjk = (line.match(/[\u4e00-\u9fa5]/g) || []).length;
    if (cjk / dense.length > 0.5) out.push({ line: i + 1, text: line.trim().slice(0, 60) });
  });
  return out;
}

const zhFiles = walk(ROOT).filter((f) => !/-zh.md$/.test(f));
const enFiles = walk(EN);
const enSet = new Set(enFiles);
const zhSet = new Set(zhFiles);
const errors = [];
const warns = [];

for (const f of zhFiles) if (!enSet.has(f)) errors.push(`缺英文对应：doc/en/${f}`);
for (const f of enFiles) if (!zhSet.has(f)) errors.push(`doc/en/${f} 在 doc/ 里没有对应文件`);

for (const f of zhFiles) {
  if (!/\.mdx?$/.test(f) || !enSet.has(f)) continue;
  const zh = readFileSync(join(ROOT, f), "utf8");
  const en = readFileSync(join(EN, f), "utf8");
  const a = stats(zh);
  const b = stats(en);
  if (a.headings !== b.headings) {
    report(`标题数不一致 ${f}：中 ${a.headings} / 英 ${b.headings}`, f);
  }
  if (a.fences !== b.fences) {
    report(`代码块数不一致 ${f}：中 ${a.fences} / 英 ${b.fences}`, f);
  }
  const left = unlocalizedLines(en);
  if (left.length) {
    const sample = left.slice(0, 3).map((x) => `L${x.line} ${x.text}`).join(" | ");
    report(`英文文件有 ${left.length} 行几乎全中文 ${f}：${sample}`, f);
  }
}

console.log(`doc 文件数 ${zhFiles.length} / doc/en 文件数 ${enFiles.length}`);
if (changedPaths.size) console.log(`棘轮范围：${changedPaths.size} 个本次改动路径`);

if (errors.length) {
  console.error(`\n✗ ${errors.length} 处问题（对位或棘轮）：`);
  for (const e of errors) console.error("  " + e);
}
if (warns.length) {
  console.warn(`\n⚠ ${warns.length} 处待跟进（不阻塞）：`);
  for (const w of warns.slice(0, 40)) console.warn("  " + w);
  if (warns.length > 40) console.warn(`  ...另有 ${warns.length - 40} 处`);
}

if (errors.length) {
  console.error("\n检查未通过。补齐 doc/en/ 对位，或同步本次改动页面的中英结构后重试。");
  process.exit(1);
}
console.log("\n✓ doc/en 与 doc 对位检查通过");
