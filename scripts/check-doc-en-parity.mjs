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
 * 对位失败是 ERROR（退出码 1）。结构对位按目录分级：
 *   - plugins/ 手工维护、没有 <details> 里 SKILL.md 原文的噪声，标题数或代码块数
 *     不一致直接判 ERROR。#1415 删中文页两节没同步删英文页，就是这样漏过 13 天。
 *   - prompts/ 是生成产物，<details> 中英混排会让统计有偏差，仍按 WARN 报。
 * 中文残留一律 WARN。
 *
 * 用法：node scripts/check-doc-en-parity.mjs
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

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

function checkPluginDocs() {
  const serverPath = join(ROOT, "..", "mcp/src/server.ts");
  const source = readFileSync(serverPath, "utf8");
  const defaultsBlock = /const DEFAULT_PLUGINS\s*=\s*\[([\s\S]*?)\];/.exec(source);
  const availableBlock = /const AVAILABLE_PLUGINS[^=]*=\s*\{([\s\S]*?)\n\};/.exec(source);
  if (!defaultsBlock || !availableBlock) {
    errors.push("无法从 mcp/src/server.ts 解析 DEFAULT_PLUGINS / AVAILABLE_PLUGINS");
    return;
  }
  const defaults = new Set([...defaultsBlock[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]));
  const available = new Set(
    [...availableBlock[1].matchAll(/^\s*(?:"([^"]+)"|([A-Za-z0-9_-]+))\s*:\s*\{/gm)].map(
      (m) => m[1] || m[2],
    ),
  );
  if (available.size === 0 || defaults.size === 0) {
    errors.push("mcp/src/server.ts 的插件清单解析结果为空");
    return;
  }
  for (const name of defaults) {
    if (!available.has(name)) {
      errors.push(`DEFAULT_PLUGINS 包含未在 AVAILABLE_PLUGINS 登记的插件：${name}`);
    }
  }

  const checkSet = (label, names) => {
    for (const name of available) {
      if (!names.includes(name)) errors.push(`${label}缺少插件：${name}`);
    }
    for (const name of names) {
      if (!available.has(name)) errors.push(`${label}包含未知插件：${name}`);
    }
    if (new Set(names).size !== names.length) errors.push(`${label}存在重复插件名`);
  };

  for (const file of ["connection-modes.mdx", "en/connection-modes.mdx"]) {
    const text = readFileSync(join(ROOT, file), "utf8");
    const canonicalLines = text
      .split("\n")
      .filter((line) => /canonical\s*(?:名称|names?)/i.test(line) && line.includes("`"));
    const canonicalLine = canonicalLines.sort(
      (a, b) => [...b.matchAll(/`/g)].length - [...a.matchAll(/`/g)].length,
    )[0];
    if (!canonicalLine) {
      errors.push(`${file} 缺少 canonical 插件名列表`);
    } else {
      const listPart = canonicalLine.split(/canonical\s*(?:名称|names?)\s*[：:]/i)[1] || canonicalLine;
      const canonicalNames = [...listPart.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
      checkSet(`${file} canonical 列表`, canonicalNames);
    }

    const headingIndex = text.search(/^##\s+(?:支持的插件|Supported Plugins)[^\n]*$/m);
    if (headingIndex < 0) {
      errors.push(`${file} 缺少 Supported Plugins 章节`);
      continue;
    }
    const rest = text.slice(headingIndex);
    const afterFirstLine = rest.slice(rest.indexOf("\n") + 1);
    const nextHeading = afterFirstLine.search(/^##\s/m);
    const section = nextHeading === -1
      ? rest
      : rest.slice(0, rest.indexOf("\n") + 1 + nextHeading);
    const rows = [...section.matchAll(/^\|\s*`([^`]+)`\s*\|\s*(是|否|Yes|No)\s*\|/gm)].map((m) => ({
      name: m[1],
      enabled: m[2] === "是" || m[2] === "Yes",
    }));
    checkSet(`${file} 支持的插件表`, rows.map((row) => row.name));
    for (const row of rows) {
      if (!available.has(row.name)) continue;
      const expected = defaults.has(row.name);
      if (row.enabled !== expected) {
        errors.push(
          `${file} 插件 ${row.name} 默认启用标记与 DEFAULT_PLUGINS 不一致：文档 ${row.enabled ? "是" : "否"} / server.ts ${expected ? "是" : "否"}`,
        );
      }
    }
  }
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
  // plugins/ 是手工维护页，结构差异就是中文改了英文没跟，直接阻断。
  const bucket = f.startsWith("plugins/") ? errors : warns;
  if (a.headings !== b.headings) {
    bucket.push(`标题数不一致 ${f}：中 ${a.headings} / 英 ${b.headings}`);
  }
  if (a.fences !== b.fences) {
    bucket.push(`代码块数不一致 ${f}：中 ${a.fences} / 英 ${b.fences}`);
  }
  const left = unlocalizedLines(en);
  if (left.length) {
    const sample = left.slice(0, 3).map((x) => `L${x.line} ${x.text}`).join(" | ");
    warns.push(`英文文件有 ${left.length} 行几乎全中文 ${f}：${sample}`);
  }
}

console.log(`doc 文件数 ${zhFiles.length} / doc/en 文件数 ${enFiles.length}`);
checkPluginDocs();

if (errors.length) {
  console.error(`\n✗ ${errors.length} 处对位问题：`);
  for (const e of errors) console.error("  " + e);
}
if (warns.length) {
  console.warn(`\n⚠ ${warns.length} 处待跟进（不阻塞）：`);
  for (const w of warns.slice(0, 40)) console.warn("  " + w);
  if (warns.length > 40) console.warn(`  ...另有 ${warns.length - 40} 处`);
}

if (errors.length) {
  console.error("\n对位检查未通过。补齐 doc/en/ 后重试。");
  process.exit(1);
}
console.log("\n✓ doc/en 与 doc 对位检查通过");
