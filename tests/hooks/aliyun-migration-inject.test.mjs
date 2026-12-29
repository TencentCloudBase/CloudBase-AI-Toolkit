// tests/hooks/aliyun-migration-inject.test.mjs
// Hook-level ranking for Aliyun migration prompts. Product names alone must
// not inject cloudbase-migration; migrate/迁 intent must.
import { describe, it, expect } from "vitest";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { execFileSync } from "child_process";

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = join(__dirname, "..", "..");

const HOOKS = [
  join(projectRoot, "plugin", "cloudbase", "hooks", "user-prompt-submit-skill-inject.mjs"),
  join(projectRoot, "plugin", "cloudbase-codex", "hooks", "user-prompt-submit-skill-inject.mjs"),
];

const POSITIVE_PROMPTS = [
  "迁阿里云 RDS PostgreSQL 和 OSS 到 CloudBase，先按产品盘点",
  "迁阿里云 RDS PG + OSS",
  "迁函数计算",
  "Migrate from Aliyun",
  "迁 PolarDB MySQL",
];

function runHook(hookPath, prompt, sessionId) {
  const result = execFileSync("node", [hookPath], {
    input: JSON.stringify({ prompt, sessionId }),
    encoding: "utf-8",
    timeout: 10000,
    env: {
      ...process.env,
      CLOUDBASE_PLUGIN_AUDIT_LOG_FILE: "off",
      CLOUDBASE_PLUGIN_TEST_MODE: "1",
    },
  });
  return JSON.parse(result || "{}");
}

function additionalContext(result) {
  return (
    result?.additionalContext ||
    result?.additional_context ||
    result?.hookSpecificOutput?.additionalContext ||
    ""
  );
}

function injectedSkills(result) {
  const ctx = additionalContext(result);
  const match = ctx.match(/skillInjection: (\{.*\})/);
  if (!match) return [];
  return JSON.parse(match[1]).injectedSkills || [];
}

describe("Aliyun migration skill-inject ranking", () => {
  for (const hookPath of HOOKS) {
    const variant = hookPath.includes("cloudbase-codex") ? "codex" : "cloudbase";

    it.each(POSITIVE_PROMPTS)(`${variant} injects cloudbase-migration first for: %s`, (prompt) => {
      const result = runHook(hookPath, prompt, `aliyun-pos-${variant}-${Buffer.from(prompt).toString("hex").slice(0, 16)}`);
      const skills = injectedSkills(result);
      expect(skills.length).toBeGreaterThan(0);
      expect(skills[0]).toBe("cloudbase-migration");
    });

    it(`${variant} does not inject cloudbase-migration for PolarDB slow-query tuning`, () => {
      const prompt = "PolarDB 慢查询怎么优化";
      const result = runHook(hookPath, prompt, `aliyun-neg-${variant}-slow-query`);
      const skills = injectedSkills(result);
      expect(skills).not.toContain("cloudbase-migration");
      expect(skills[0]).not.toBe("cloudbase-migration");
    });
  }
});
