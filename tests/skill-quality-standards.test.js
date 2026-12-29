import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, test } from 'vitest';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const SOURCE_SKILLS_DIR = path.join(ROOT_DIR, 'config', 'source', 'skills');
const SKILL_AUTHORING_DIR = path.join(ROOT_DIR, 'skills', 'skill-authoring');

function readFile(...segments) {
  return fs.readFileSync(path.join(ROOT_DIR, ...segments), 'utf8');
}

function readSourceSkill(skillName) {
  return readFile('config', 'source', 'skills', skillName, 'SKILL.md');
}

describe('skill quality standards', () => {
  test('every source skill declares a normalized version field', () => {
    const skillDirs = fs
      .readdirSync(SOURCE_SKILLS_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);

    for (const skillName of skillDirs) {
      const raw = readSourceSkill(skillName);
      expect(raw).toMatch(/^version:\s+\d+\.\d+\.\d+(?:-[^\s]+)?$/m);
      expect(raw).not.toMatch(/^version:\s+v/m);
    }
  });

  test('auth-web stays web-only and fixes the known snippet issues', () => {
    const raw = readSourceSkill('auth-web-cloudbase');
    const extended = readFile(
      'config',
      'source',
      'skills',
      'auth-web-cloudbase',
      'references',
      'extended-guide.md',
    );
    const combined = `${raw}\n${extended}`;

    expect(raw).toMatch(/const\s+auth\s*=\s*app\.auth/);
    expect(raw).not.toContain('const { data, error } = const { data, error } =');
    expect(combined).not.toContain('## WeChat Mini Program');
    expect(combined).not.toContain('auth.signInWithOpenId');
    expect(combined).not.toContain('auth.signInWithPhoneAuth');
    expect(combined).toMatch(/auth\.signUp\(\{\s*username,\s*password\s*\}\)/);
    expect(combined).toMatch(/auth\.signInWithPassword\(\{\s*username,\s*password\s*\}\)/);
    expect(combined).toMatch(/type="text"|type='text'/);
    expect(combined).toMatch(/username-style identifier|plain username string|username-style account/i);
    expect(combined).toMatch(/do not switch to email otp or phone otp unless/i);
  });

  test('cloudbase-cli 3.11 examples do not issue writes with ignored safety or target flags', () => {
    const refs = path.join(SOURCE_SKILLS_DIR, 'cloudbase-cli', 'references');
    for (const file of fs.readdirSync(refs).filter((name) => name.endsWith('.md'))) {
      const markdown = fs.readFileSync(path.join(refs, file), 'utf8').replace(/^> ?/gm, '');
      for (const [, block] of markdown.matchAll(/^```(?:bash|sh|shell)[ \t]*\r?\n([\s\S]*?)^```/gm)) {
        const commands = block.replace(/\\\r?\n\s*/g, ' ').split('\n');
        for (const command of commands.map((line) => line.split(/\s+#/)[0].trim())) {
          if (!command.startsWith('tcb ')) continue;
          expect(command, file).not.toMatch(/^tcb config update (?:fn|integration)\b.*--dry-run\b/);
          expect(command, file).not.toMatch(/^tcb (?:function|fn) copy\b.*\s(?:-t|--target)\b/);
          expect(command, file).not.toMatch(/^tcb deploy\s+(?!\[?-)[^\s]/);
          if (/^tcb env (?:modify|delete|usage)\b.*--platform-id\b/.test(command)) {
            expect(command, file).toMatch(/\s(?:-e|--env-id)(?:\s|=)/);
          }
        }
      }
    }
  });

  test('cloud-storage-web documents exact-origin security-domain setup for local uploads', () => {
    const raw = readSourceSkill('cloud-storage-web');

    expect(raw).toContain('queryEnv');
    expect(raw).toContain('envDomainManagement');
    expect(raw).toContain('127.0.0.1:4173');
    expect(raw).toContain('localhost:5173');
    expect(raw).toContain('app.uploadFile()');
    expect(raw).toContain('Browser origin `http://127.0.0.1:4173` -> whitelist entry `127.0.0.1:4173`');
  });

  test('cloudrun-development explains the MinNum cold-start tradeoff with a default of 1', () => {
    const raw = readSourceSkill('cloudrun-development');

    expect(raw).toContain('"MinNum": 1');
    expect(raw).toMatch(/cold start/i);
    expect(raw).toMatch(/cost/i);
  });

  test('cloudbase env guidance resolves aliases to canonical EnvId before binding or init', () => {
    const guideline = readFile('config', 'source', 'guideline', 'cloudbase', 'SKILL.md');
    const platform = readSourceSkill('cloudbase-platform');
    const editorGuide = readFile(
      'config',
      'source',
      'editor-config',
      'guides',
      'cloudbase-rules.mdc',
    );

    expect(guideline).toContain('aliasExact=true');
    expect(guideline).toMatch(/do not pass it directly/i);
    expect(guideline).toMatch(/canonical full `EnvId`/);

    expect(platform).toContain('aliasExact=true');
    expect(platform).toMatch(/short form/i);
    expect(platform).toMatch(/use the returned full `EnvId`/);

    expect(editorGuide).toContain('aliasExact=true');
    expect(editorGuide).toMatch(/Do not pass alias-like short forms directly/i);
  });

  test('cloud-functions http reference stays compatible with Express 5 wildcard syntax', () => {
    const raw = readFile(
      'config',
      'source',
      'skills',
      'cloud-functions',
      'references',
      'http-functions.md',
    );

    expect(raw).not.toContain('app.all("*")');
    expect(raw).not.toContain("app.all('/*')");
    expect(raw).toContain('app.all("/{*splat}", (req, res) => {');
    expect(raw).toMatch(/Express 5 note:/);
    expect(raw).toMatch(/path-to-regexp/);
  });

  test('skill-authoring documents the repo-managed CloudBase skill review rules', () => {
    const mainSkill = readFile('skills', 'skill-authoring', 'SKILL.md');
    const reviewReference = readFile(
      'skills',
      'skill-authoring',
      'references',
      'cloudbase-skill-review.md',
    );

    expect(mainSkill).toContain('repo-managed CloudBase skill review');
    expect(reviewReference).toContain('frontmatter completeness');
    expect(reviewReference).toContain('examples stay in scope');
    expect(reviewReference).toContain('shared rules should have a single canonical source');
    expect(reviewReference).toContain('auth-nodejs-cloudbase');
  });
});
