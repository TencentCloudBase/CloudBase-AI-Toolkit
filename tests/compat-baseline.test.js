import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, test } from "vitest";
import { buildCompatConfig } from "../scripts/build-compat-config.mjs";
import {
  buildCompatBaselineManifest,
  compareCompatBaseline,
} from "../scripts/compat-baseline-lib.mjs";

const tempDirs = [];

function createCompatDir() {
  const compatDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "cloudbase-compat-baseline-"),
  );
  tempDirs.push(compatDir);
  buildCompatConfig({ outputDir: compatDir });
  return compatDir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("compat baseline tiers", () => {
  const COMPAT_TEST_TIMEOUT_MS = 30_000;

  test("迁移工具脚本随 skill 分发且不污染 rules 目录，内容漂移必须阻断", () => {
    const compatDir = createCompatDir();
    const manifest = buildCompatBaselineManifest(compatDir);
    const relative = '.agents/skills/cloudbase-migration/scripts/cloudbase-migrate.mjs';
    expect(manifest.groups.machine.files[relative]).toBeTruthy();
    expect(manifest.groups.machine.files['rules/cloudbase-migration/scripts/cloudbase-migrate.mjs']).toBeUndefined();
    expect(manifest.groups.machine.files['.cursor/rules/cloudbase-migration/scripts/cloudbase-migrate.mjs']).toBeUndefined();
    expect(fs.existsSync(path.join(compatDir, '.cursor/rules/cloudbase-migration/scripts'))).toBe(false);
    fs.appendFileSync(path.join(compatDir, relative), '\n// 测试漂移\n');
    const result = compareCompatBaseline(manifest, compatDir);
    expect(result.hasBlockingDiff).toBe(true);
    expect(result.groups.machine.blockingChanged).toContain(relative);
  }, COMPAT_TEST_TIMEOUT_MS);

  test("machine config drift remains blocking", () => {
    const compatDir = createCompatDir();
    const manifest = buildCompatBaselineManifest(compatDir);

    const machineFile = path.join(compatDir, ".vscode", "settings.json");
    const original = fs.readFileSync(machineFile, "utf8");
    fs.writeFileSync(machineFile, `${original}\n// test drift\n`, "utf8");

    const result = compareCompatBaseline(manifest, compatDir);

    expect(result.hasBlockingDiff).toBe(true);
    expect(result.groups.machine.blockingChanged).toContain(
      ".vscode/settings.json",
    );
    expect(result.groups.textSurface.advisoryChanged).toHaveLength(0);
  }, COMPAT_TEST_TIMEOUT_MS);

  test("text surface content drift is advisory only", () => {
    const compatDir = createCompatDir();
    const manifest = buildCompatBaselineManifest(compatDir);

    const textFile = path.join(compatDir, ".cursor", "rules", "auth-web-cloudbase", "rule.mdc");
    fs.appendFileSync(textFile, "\n<!-- advisory drift -->\n", "utf8");

    const result = compareCompatBaseline(manifest, compatDir);

    expect(result.hasBlockingDiff).toBe(false);
    expect(result.hasAdvisoryDiff).toBe(true);
    expect(result.groups.textSurface.advisoryChanged).toContain(
      ".cursor/rules/auth-web-cloudbase/rule.mdc",
    );
  }, COMPAT_TEST_TIMEOUT_MS);

  test("text surface file loss is still blocking", () => {
    const compatDir = createCompatDir();
    const manifest = buildCompatBaselineManifest(compatDir);

    const textFile = path.join(compatDir, ".codebuddy", "skills", "auth-web-cloudbase", "SKILL.md");
    fs.rmSync(textFile);

    const result = compareCompatBaseline(manifest, compatDir);

    expect(result.hasBlockingDiff).toBe(true);
    expect(result.groups.textSurface.blockingMissing).toContain(
      ".codebuddy/skills/auth-web-cloudbase/SKILL.md",
    );
  }, COMPAT_TEST_TIMEOUT_MS);
});
