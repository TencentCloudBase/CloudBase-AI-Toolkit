#!/usr/bin/env node
/**
 * 把 GitHub Releases 写成站内版本流水：doc/changelog.md 与 doc/en/changelog.md。
 *
 * 两棵树输出相同数量、相同顺序的 `## [版本] (日期)` 小节，避免本仓
 * check-i18n-docs 的「## 标题数量差 >= 2」拦下同步 MR。英文页不搬运中文
 * 条目原文（Release Notes 只有中文），只给版本、日期与完整说明的直达链接。
 *
 * 用法：
 *   node scripts/releases/generate-doc-changelog.mjs
 *   node scripts/releases/generate-doc-changelog.mjs --limit 30 --check
 *   node scripts/releases/generate-doc-changelog.mjs --source /tmp/releases.json
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const REPO = "TencentCloudBase/CloudBase-AI-Toolkit";
const RELEASES_URL = `https://github.com/${REPO}/releases`;
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const arg = (n, fallback) => {
  const i = argv.indexOf(n);
  return i === -1 ? fallback : argv[i + 1];
};
const LIMIT = Number(arg("--limit", "30"));
const SOURCE = arg("--source", "");
const OUT_ZH = path.join(ROOT, "doc/changelog.md");
const OUT_EN = path.join(ROOT, "doc/en/changelog.md");
// Release Notes 只有中文；英文页的一句摘要由维护者（或 agent）按版本补在这里。
const EN_SUMMARIES = JSON.parse(
  fs.readFileSync(path.join(ROOT, "scripts/releases/release-summaries.en.json"), "utf8"),
);
const EN_HIGHLIGHTS = JSON.parse(
  fs.readFileSync(path.join(ROOT, "scripts/releases/release-highlights.en.json"), "utf8"),
);

async function loadReleases() {
  if (SOURCE) return JSON.parse(fs.readFileSync(SOURCE, "utf8"));
  const endpoint = `repos/${REPO}/releases`;
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  try {
    const all = [];
    for (let page = 1; page <= 5; page += 1) {
      const res = await fetch(
        `https://api.github.com/${endpoint}?per_page=100&page=${page}`,
        {
          headers: {
            Accept: "application/vnd.github+json",
            "User-Agent": "cloudbase-ai-toolkit-doc-changelog",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
        },
      );
      if (!res.ok) throw new Error(`GitHub API ${res.status}: ${await res.text()}`);
      const batch = await res.json();
      all.push(...batch);
      if (batch.length < 100) break;
    }
    return all;
  } catch (err) {
    // 未认证的直连容易被限流（403）。本地开发机上 gh CLI 已登录，走它更稳。
    const { execFileSync } = await import("node:child_process");
    console.warn(`直连 API 失败（${err.message}），改用 gh CLI`);
    return JSON.parse(
      execFileSync("gh", ["api", `${endpoint}?per_page=100`, "--paginate"], {
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
      }),
    );
  }
}

// Docusaurus v3 用 MDX 编译 .md：裸尖括号会被当成 JSX。
// 占位符（<name> 形式）进反引号，其余尖括号一律实体化，不做多字符删除式清洗。
function safe(text) {
  const OPEN = "\u0001";
  const CLOSE = "\u0002";
  return String(text)
    .replace(/\\/g, "\\\\")
    .replace(/<([A-Za-z_][A-Za-z0-9_.\-/ ]*)>/g, `${OPEN}$1${CLOSE}`)
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\|/g, "\\|")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .replace(/\s+/g, " ")
    .replaceAll(OPEN, "`<")
    .replaceAll(CLOSE, ">`")
    .trim();
}

function clip(text, max) {
  const s = safe(text);
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function summary(body) {
  for (const line of body.split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#") || t.startsWith("**完整变更") || t.startsWith("@")) continue;
    if (t.startsWith("- ") || t.startsWith("**贡献者")) continue;
    return clip(t, 140);
  }
  return "";
}

function highlights(body) {
  const out = [];
  let inNew = false;
  for (const line of body.split("\n")) {
    if (line.startsWith("## ")) inNew = /新功能|核心亮点|重点升级|What's New/.test(line);
    else if (inNew && line.startsWith("- ")) out.push(clip(line.slice(2), 120));
    if (out.length >= 3) break;
  }
  return out;
}

function build(releases) {
  const missingEn = [];
  const missingEnHl = [];
  const picked = releases
    .filter((r) => !r.draft && r.published_at)
    .sort((a, b) => b.published_at.localeCompare(a.published_at))
    .slice(0, LIMIT);
  const zh = [
    "# 更新日志",
    "",
    "CloudBase AI Toolkit 的版本流水，按发布时间倒序。每个版本点标题可查看完整发布说明。",
    "",
  ];
  const en = [
    "# Changelog",
    "",
    "CloudBase AI Toolkit release history, newest first. Each heading links to the full release notes on GitHub.",
    "",
  ];
  for (const r of picked) {
    const tag = r.tag_name;
    const date = r.published_at.slice(0, 10);
    const url = `${RELEASES_URL}/tag/${tag}`;
    const head = `## [${tag}](${url}) (${date})`;
    zh.push(head, "");
    en.push(head, "");
    const zhHl = highlights(r.body || "");
    const enHl = EN_HIGHLIGHTS[tag];
    const sum = summary(r.body || "");
    if (sum) zh.push(sum, "");
    const enSum = EN_SUMMARIES[tag];
    if (enSum) en.push(clip(enSum, 220), "");
    else missingEn.push(tag);
    for (const h of zhHl) zh.push(`- ${h}`);
    if (zhHl.length) zh.push("");
    if (enHl && enHl.length === zhHl.length) {
      for (const h of enHl) en.push(`- ${safe(h)}`);
      if (enHl.length) en.push("");
    } else if (zhHl.length) {
      missingEnHl.push(tag);
    }
    zh.push(`查看[完整发布说明](${url})。`, "");
    en.push(`See [full release notes](${url}).`, "");
  }
  zh.push("---", "", `完整历史见 [GitHub Releases](${RELEASES_URL})。`, "");
  en.push("---", "", `For the full history, see [GitHub Releases](${RELEASES_URL}).`, "");
  return {
    zh: `${zh.join("\n")}\n`,
    en: `${en.join("\n")}\n`,
    count: picked.length,
    missingEn,
    missingEnHl,
  };
}

const releases = await loadReleases();
const { zh, en, count, missingEn, missingEnHl } = build(releases);
if (missingEn.length) {
  console.warn(`缺英文摘要 ${missingEn.length} 个版本：${missingEn.join(", ")}`);
}
if (missingEnHl.length) {
  console.warn(`缺英文要点或数量与中文不符 ${missingEnHl.length} 个版本：${missingEnHl.join(", ")}`);
}
const zhCount = (zh.match(/^## /gm) || []).length;
const enCount = (en.match(/^## /gm) || []).length;
if (zhCount !== enCount) throw new Error(`中英 ## 数量不一致：${zhCount} / ${enCount}`);

if (flag("--check")) {
  const drift = [OUT_ZH, OUT_EN].filter(
    (p, i) => !fs.existsSync(p) || fs.readFileSync(p, "utf8") !== (i === 0 ? zh : en),
  );
  if (drift.length) {
    console.error(`版本流水已过期：${drift.map((p) => path.relative(ROOT, p)).join(", ")}`);
    process.exit(1);
  }
  console.log(`版本流水已是最新（${count} 个版本，中英各 ${zhCount} 个小节）`);
} else {
  fs.writeFileSync(OUT_ZH, zh, "utf8");
  fs.writeFileSync(OUT_EN, en, "utf8");
  console.log(`已写入 ${count} 个版本，中英各 ${zhCount} 个小节`);
}
