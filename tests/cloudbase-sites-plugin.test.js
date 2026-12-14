import fs from 'fs';
import net from 'node:net';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';
import { afterEach, describe, expect, test } from 'vitest';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const PLUGIN_DIR = path.join(ROOT_DIR, 'plugin', 'cloudbase-sites');
const BIN = path.join(PLUGIN_DIR, 'bin', 'cloudbase-sites');
const BASH_LAUNCHER = path.join(PLUGIN_DIR, 'hooks', 'run-bash-hook.mjs');
const SESSION_COMMAND = [BASH_LAUNCHER, 'on-session-start.sh'];
// SessionStart emits the absolute path as seen by Git Bash.
const SESSION_BIN = process.platform === 'win32'
  ? BIN.replaceAll('\\', '/').replace(/^([a-z]):\//i, (_, drive) => `/${drive.toLowerCase()}/`)
  : BIN;
const USER_PROMPT_HOOK = path.join(PLUGIN_DIR, 'hooks', 'on-user-prompt-submit.mjs');

const tempDirs = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    // Background installs and restarts can still hold the cwd on Windows.
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudbase-sites-test-'));
  const realDir = fs.realpathSync(dir);
  tempDirs.push(realDir);
  return realDir;
}

function writeAppJson(cwd, app) {
  const stateDir = path.join(cwd, '.cloudbase-sites');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'app.json'), JSON.stringify(app, null, 2));
}

async function importPluginModule(relativePath, cwd) {
  const previous = process.cwd();
  process.chdir(cwd);
  try {
    const url = pathToFileURL(path.join(PLUGIN_DIR, relativePath));
    url.search = `?t=${Date.now()}-${Math.random()}`;
    return await import(url.href);
  } finally {
    process.chdir(previous);
  }
}

describe('CloudBase Sites Codex plugin packaging', () => {
  test('provides a Codex plugin manifest that references skills and MCP config', () => {
    const manifestPath = path.join(PLUGIN_DIR, '.codex-plugin', 'plugin.json');
    expect(fs.existsSync(manifestPath)).toBe(true);

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    expect(manifest.name).toBe('cloudbase-sites');
    expect(manifest.skills).toBe('./skills/');
    expect(manifest.mcpServers).toBe('./.mcp.json');
    expect(manifest.interface.displayName).toBe('CloudBase Sites');
    expect(manifest.interface.defaultPrompt.length).toBeLessThanOrEqual(3);
  });

  test('post-tool hook matcher includes Codex apply_patch edits', () => {
    const hooksPath = path.join(PLUGIN_DIR, 'hooks', 'hooks.json');
    const hooks = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
    const matcher = hooks.hooks.PostToolUse[0].matcher;

    expect(matcher).toContain('Edit');
    expect(matcher).toContain('Write');
    expect(matcher).toContain('MultiEdit');
    expect(matcher).toContain('apply_patch');
  });

  test('registers a prompt intent hook for user-submitted Sites requests', () => {
    const hooksPath = path.join(PLUGIN_DIR, 'hooks', 'hooks.json');
    const hooks = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
    const command = hooks.hooks.UserPromptSubmit[0].hooks[0].command;

    expect(command).toContain('on-user-prompt-submit.mjs');
  });

  test('quotes plugin paths and uses one portable root for all three hooks', () => {
    const { hooks } = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'hooks', 'hooks.json'), 'utf8'));
    const root = '${CLAUDE_PLUGIN_ROOT}';

    expect(hooks.SessionStart[0].hooks[0].command)
      .toBe('node "' + root + '/hooks/run-bash-hook.mjs" on-session-start.sh');
    expect(hooks.UserPromptSubmit[0].hooks[0].command)
      .toBe('node "' + root + '/hooks/on-user-prompt-submit.mjs"');
    expect(hooks.PostToolUse[0].hooks[0].command)
      .toBe('node "' + root + '/hooks/run-bash-hook.mjs" on-file-change.sh');
  });

  test('resolves Git Bash on Windows even when the WSL launcher is first on PATH', async () => {
    const { findWindowsGitBash } = await import('../plugin/cloudbase-sites/hooks/run-bash-hook.mjs');
    const launcher = 'C:\\Windows\\System32\\bash.exe';
    const customBash = 'D:\\Dev Tools\\Git\\bin\\bash.exe';
    const defaultBash = 'C:\\Program Files\\Git\\bin\\bash.exe';
    const files = new Set([launcher, 'D:\\Dev Tools\\Git\\cmd\\git.exe', customBash, defaultBash]);
    const exists = (file) => files.has(file);

    expect(findWindowsGitBash({
      Path: 'C:\\Windows\\System32;"D:\\Dev Tools\\Git\\cmd"',
      ProgramFiles: 'C:\\Program Files',
    }, exists)).toBe(customBash);
    expect(findWindowsGitBash({ Path: 'C:\\Windows\\System32', ProgramFiles: 'C:\\Program Files' }, exists))
      .toBe(defaultBash);
    expect(findWindowsGitBash({ Path: 'C:\\Windows\\System32' }, exists)).toBeUndefined();
  });

  test('falls back to the MSYS2-style usr/bin layout', async () => {
    const { findWindowsGitBash } = await import('../plugin/cloudbase-sites/hooks/run-bash-hook.mjs');
    const msysBash = 'C:\\Program Files\\Git\\usr\\bin\\bash.exe';
    const files = new Set([msysBash]);
    const exists = (file) => files.has(file);

    expect(findWindowsGitBash({ ProgramFiles: 'C:\\Program Files' }, exists)).toBe(msysBash);
  });

  test('derives the Git root from either bash layout', async () => {
    const { gitRootOf } = await import('../plugin/cloudbase-sites/hooks/run-bash-hook.mjs');

    expect(gitRootOf('C:\\Program Files\\Git\\bin\\bash.exe')).toBe('C:\\Program Files\\Git');
    expect(gitRootOf('C:\\Program Files\\Git\\usr\\bin\\bash.exe')).toBe('C:\\Program Files\\Git');
  });
});

describe('CloudBase Sites runtime state paths', () => {
  test('uses .cloudbase-sites for project-local state', async () => {
    const cwd = makeTempDir();
    const state = await importPluginModule('lib/preview-state.mjs', cwd);

    expect(state.STATE_DIR).toBe(path.join(cwd, '.cloudbase-sites'));
    expect(state.LOG_DIR).toBe(path.join(cwd, '.cloudbase-sites', 'logs'));
    expect(state.PREVIEW_JSON).toBe(path.join(cwd, '.cloudbase-sites', 'preview.json'));
  });

  test('uses ~/.cloudbase-sites for machine-level registry state', async () => {
    const cwd = makeTempDir();
    const registry = await importPluginModule('lib/registry.mjs', cwd);

    expect(registry.GLOBAL_DIR).toBe(path.join(os.homedir(), '.cloudbase-sites'));
    expect(registry.REGISTRY_PATH).toBe(path.join(os.homedir(), '.cloudbase-sites', 'registry.json'));
    expect(registry.SUPERVISOR_STATE_PATH).toBe(path.join(os.homedir(), '.cloudbase-sites', 'supervisor.json'));
  });
});

describe('CloudBase Sites CLI behavior', () => {
  test('status is a non-recursive alias for preview --status', () => {
    const cwd = makeTempDir();
    const result = spawnSync(process.execPath, [BIN, 'status'], {
      cwd,
      encoding: 'utf8',
      timeout: 5000,
    });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(5);
    const payload = JSON.parse(result.stdout.trim().split('\n')[0]);
    expect(payload.ok).toBe(true);
    expect(payload.running).toBe(false);
    expect(result.stderr).toContain('no preview');
  });
});

describe('CloudBase Sites SessionStart hook guidance', () => {
  test('stays passive in empty directories by default', () => {
    const cwd = makeTempDir();

    const result = spawnSync(process.execPath, SESSION_COMMAND, {
      cwd,
      encoding: 'utf8',
      timeout: 5000,
      env: { ...process.env, CLOUDBASE_SITES_AUTO_INIT: '' },
      input: '',
    });

    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout);
    const context = payload.hookSpecificOutput.additionalContext;
    expect(context).toContain('hook result:** passive');
    expect(context).toContain(`${SESSION_BIN} init --start`);
    expect(context).toContain('CLOUDBASE_SITES_AUTO_INIT=1');
    expect(fs.existsSync(path.join(cwd, 'package.json'))).toBe(false);
    expect(fs.existsSync(path.join(cwd, 'src'))).toBe(false);
  });

  test('injects absolute CLI fallback when cwd is a Vite project', () => {
    const cwd = makeTempDir();
    fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({
      dependencies: {
        react: '1.0.0',
        vite: '1.0.0',
      },
    }, null, 2));
    fs.mkdirSync(path.join(cwd, 'node_modules'), { recursive: true });

    const result = spawnSync(process.execPath, SESSION_COMMAND, {
      cwd,
      encoding: 'utf8',
      timeout: 5000,
      env: { ...process.env },
      input: '',
    });

    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout);
    const context = payload.hookSpecificOutput.additionalContext;
    expect(context).toContain('CLI availability fallback');
    expect(context).toContain(SESSION_BIN);
    expect(context).toContain(`${SESSION_BIN} preview --status`);
  });

  test('explains non-Vite skip and gives next action for later template downloads', () => {
    const cwd = makeTempDir();
    fs.writeFileSync(path.join(cwd, 'notes.txt'), 'not a Vite project yet');

    const result = spawnSync(process.execPath, SESSION_COMMAND, {
      cwd,
      encoding: 'utf8',
      timeout: 5000,
      input: '',
    });

    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout);
    const context = payload.hookSpecificOutput.additionalContext;
    expect(context).toContain('hook result:** skipped');
    expect(context).toContain('SessionStart runs only once');
    expect(context).toContain(`${SESSION_BIN} preview --status`);
    expect(context).toContain(`${SESSION_BIN} preview`);
  });
});

describe('CloudBase Sites UserPromptSubmit intent hook', () => {
  function runPromptHook(cwd, prompt, extraEnv = {}) {
    return spawnSync(process.execPath, [USER_PROMPT_HOOK], {
      cwd,
      encoding: 'utf8',
      timeout: 5000,
      env: {
        ...process.env,
        CLOUDBASE_SITES_INTENT_DRY_RUN: '1',
        ...extraEnv,
      },
      input: JSON.stringify({ cwd, prompt }),
    });
  }

  test('detects Chinese create-site intent in an empty directory', () => {
    const cwd = makeTempDir();
    const result = runPromptHook(cwd, '帮我做个 todo 网站看看');

    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout);
    const context = payload.hookSpecificOutput.additionalContext;
    expect(context).toContain('detected intent:** create a Sites web app');
    expect(context).toContain('confirmation required');
    expect(context).toContain(`${BIN} init --start`);
    expect(fs.existsSync(path.join(cwd, 'package.json'))).toBe(false);
    expect(fs.existsSync(path.join(cwd, 'src'))).toBe(false);
    expect(fs.existsSync(path.join(cwd, '.cloudbase-sites'))).toBe(false);
  });

  test('detects English create-site intent in an empty directory', () => {
    const cwd = makeTempDir();
    const result = runPromptHook(cwd, 'Build a React dashboard website for my sales team');

    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout);
    expect(payload.hookSpecificOutput.additionalContext).toContain(`${BIN} init --start`);
    expect(payload.hookSpecificOutput.additionalContext).toContain('confirmation required');
  });

  test('does not touch the project for analysis or review prompts', () => {
    const cwd = makeTempDir();
    fs.writeFileSync(path.join(cwd, 'README.md'), '# Notes\n');
    const result = runPromptHook(cwd, '分析这个 README，看看有什么问题');

    expect(result.status).toBe(0);
    // kind=none emits a clarification instead of exiting silently.
    expect(JSON.parse(result.stdout).hookSpecificOutput.additionalContext).toContain('detected intent:** none');
    expect(fs.existsSync(path.join(cwd, '.cloudbase-sites'))).toBe(false);
  });

  test.each([
    '不要创建网站，只解释创建网站的流程。',
    '请分析如何创建一个 React 网站，先不要动手。',
    '别帮我搭建网站',
    '请解释如何创建网站',
    '帮我看看怎么创建网站',
    '我想了解如何搭建网站',
    'Do not build a website.',
    "Don't create a React app.",
    'Can you explain how to build a site?',
    'How do I create a website?',
    'Please show me how to build a React site.',
  ])('ignores non-action requests even with a create verb: %s', (prompt) => {
    const cwd = makeTempDir();
    const result = runPromptHook(cwd, prompt);

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.additionalContext).toContain('detected intent:** none');
    expect(fs.readdirSync(cwd)).toEqual([]);
  });

  test.each([
    '帮我做个数据分析网站，不要部署',
    'Build a review website without publishing it',
  ])('keeps explicit build requests with unrelated qualifiers: %s', (prompt) => {
    const result = runPromptHook(makeTempDir(), prompt);

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.additionalContext).toContain(`${BIN} init --start`);
  });

  test('does not start a preview when the user declines it in a Vite project', () => {
    const cwd = makeTempDir();
    fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({
      dependencies: { react: '1.0.0', vite: '1.0.0' },
    }));
    const result = runPromptHook(cwd, '不要启动这个 React 项目');

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.additionalContext).toContain('detected intent:** none');
    expect(fs.existsSync(path.join(cwd, '.cloudbase-sites'))).toBe(false);
  });

  test('does not initialize non-empty non-Vite projects without user confirmation', () => {
    const cwd = makeTempDir();
    fs.writeFileSync(path.join(cwd, 'notes.txt'), 'existing work');
    const result = runPromptHook(cwd, '帮我创建一个官网');

    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout);
    const context = payload.hookSpecificOutput.additionalContext;
    expect(context).toContain('non-empty and not a Vite React/Vue project');
    expect(context).toContain('no files changed');
    expect(fs.existsSync(path.join(cwd, '.cloudbase-sites'))).toBe(false);
  });

  // The hook is a detached command process: no host permission prompt can
  // intercept it. Prove that a create intent leaves the cwd untouched by
  // stubbing pnpm/npm (which would otherwise be the observable side effect).
  function stubInstallers(cwd) {
    // Keep the stub outside cwd: extra entries would make it look "foreign"
    // and we want to exercise the empty-enough (would-have-initialized) branch.
    const bin = path.join(makeTempDir(), '.stub-bin');
    fs.mkdirSync(bin, { recursive: true });
    for (const name of ['pnpm', 'npm']) {
      const file = path.join(bin, name);
      fs.writeFileSync(file, `#!/usr/bin/env bash\necho "${name}" >> "${path.join(cwd, 'install-ran.txt')}"\nexit 0\n`);
      fs.chmodSync(file, 0o755);
    }
    return bin;
  }

  test('never downloads, extracts or installs before explicit confirmation', async () => {
    const cwd = makeTempDir();
    const stubBin = stubInstallers(cwd);

    const result = spawnSync(process.execPath, [USER_PROMPT_HOOK], {
      cwd,
      encoding: 'utf8',
      timeout: 5000,
      env: {
        ...process.env,
        // Dry-run off: this is the real path where init used to be spawned.
        CLOUDBASE_SITES_INTENT_DRY_RUN: '',
        PATH: [stubBin, process.env.PATH].join(path.delimiter),
      },
      input: JSON.stringify({ cwd, prompt: '帮我做个 todo 网站看看' }),
    });

    expect(result.status).toBe(0);
    const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
    expect(context).toContain('confirmation required');
    expect(context).not.toContain('started in background');
    expect(fs.readdirSync(cwd)).toEqual([]);
    expect(fs.existsSync(path.join(cwd, 'install-ran.txt'))).toBe(false);
    expect(fs.existsSync(path.join(cwd, 'package.json'))).toBe(false);
    expect(fs.existsSync(path.join(cwd, '.cloudbase-sites'))).toBe(false);
  });

  test('startCli refuses the init verb even outside dry-run', async () => {
    const source = fs.readFileSync(USER_PROMPT_HOOK, 'utf8');
    expect(source).toMatch(/args\[0\] === "init"/);
    expect(source).not.toMatch(/startCli\(cwd, \["init"/);
  });

  test('starts preview for matching existing Vite project prompts', () => {
    const cwd = makeTempDir();
    fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({
      dependencies: {
        react: '1.0.0',
        vite: '1.0.0',
      },
    }, null, 2));
    const result = runPromptHook(cwd, 'Please preview this React app');

    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout);
    const context = payload.hookSpecificOutput.additionalContext;
    expect(context).toContain('cwd state:** Vite React/Vue project');
    expect(context).toContain(`${BIN} preview`);
  });
});

describe('CloudBase Sites save git setup', () => {
  test('save initializes git automatically for CloudBase Sites projects', () => {
    const cwd = makeTempDir();
    fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({
      scripts: {
        build: 'echo build',
      },
      dependencies: {
        react: '1.0.0',
        vite: '1.0.0',
      },
    }, null, 2));
    fs.writeFileSync(path.join(cwd, 'src.txt'), 'first version');

    const result = spawnSync(process.execPath, [BIN, 'save', '-m', 'first'], {
      cwd,
      encoding: 'utf8',
      timeout: 5000,
    });

    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout.trim().split('\n')[0]);
    expect(payload.ok).toBe(true);
    expect(payload.version.n).toBe(1);
    expect(fs.existsSync(path.join(cwd, '.git'))).toBe(true);
    const gitStatus = spawnSync('git', ['status', '--short'], { cwd, encoding: 'utf8' });
    expect(gitStatus.status).toBe(0);
    expect(fs.readFileSync(path.join(cwd, '.gitignore'), 'utf8')).toContain('.cloudbase-sites/');
  });

  test('save preserves a failing exit code when automatic git init fails', () => {
    const cwd = makeTempDir();
    fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({
      dependencies: {
        react: '1.0.0',
        vite: '1.0.0',
      },
    }, null, 2));
    const emptyPathDir = path.join(cwd, 'empty-path');
    fs.mkdirSync(emptyPathDir);

    const result = spawnSync(process.execPath, [BIN, 'save', '-m', 'first'], {
      cwd,
      encoding: 'utf8',
      timeout: 5000,
      env: { ...process.env, PATH: emptyPathDir },
    });

    expect(result.status).toBe(1);
    const payload = JSON.parse(result.stdout.trim().split('\n')[0]);
    expect(payload.ok).toBe(false);
    expect(payload.message).toContain('automatic `git init` failed');
    expect(payload.nextActions[0]).toMatchObject({
      tool: 'shell',
      action: 'git init',
    });
  });
});

describe('CloudBase Sites deploy version isolation', () => {
  test('deploy stashes dirty edits even when HEAD already matches the saved version', () => {
    const cwd = makeTempDir();
    spawnSync('git', ['init'], { cwd, encoding: 'utf8' });
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd, encoding: 'utf8' });
    spawnSync('git', ['config', 'user.name', 'CloudBase Sites Test'], { cwd, encoding: 'utf8' });
    fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({
      scripts: {
        build: 'node -e "require(\'fs\').mkdirSync(\'dist\', { recursive: true }); require(\'fs\').copyFileSync(\'src.txt\', \'dist/index.html\')"',
      },
      dependencies: {
        react: '1.0.0',
        vite: '1.0.0',
      },
    }, null, 2));
    fs.writeFileSync(path.join(cwd, 'src.txt'), 'saved version');
    fs.writeFileSync(path.join(cwd, '.gitignore'), '.cloudbase-sites/\ndist/\n');
    spawnSync('git', ['add', '.'], { cwd, encoding: 'utf8' });
    spawnSync('git', ['commit', '-m', 'initial'], { cwd, encoding: 'utf8' });
    const commitSha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).stdout.trim();
    writeAppJson(cwd, {
      siteName: 'demo-site',
      cwd,
      versions: [{ n: 1, commitSha, label: 'saved', savedAt: 'now', status: 'saved' }],
      deployments: [],
      currentVersion: 1,
      currentDeploy: null,
    });

    fs.writeFileSync(path.join(cwd, 'src.txt'), 'unsaved edit');
    fs.mkdirSync(path.join(cwd, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'dist', 'index.html'), 'previous build');
    const result = spawnSync(
      process.execPath,
      [BIN, 'deploy', '--version', '1', '--skip-build'],
      { cwd, encoding: 'utf8', timeout: 5000 },
    );

    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout.trim().split('\n')[0]);
    expect(payload.ok).toBe(true);
    expect(payload.checkout).toMatchObject({
      checked: true,
      dirty: true,
      stashed: true,
      commitSha,
    });
    expect(fs.readFileSync(path.join(cwd, 'src.txt'), 'utf8')).toBe('saved version');
    const stashList = spawnSync('git', ['stash', 'list'], { cwd, encoding: 'utf8' }).stdout;
    expect(stashList).toContain('cloudbase-sites pre-deploy version 1');
  });
});

describe('CloudBase Sites deployment metadata', () => {
  test('deploy --post rejects guessed CloudBase service domains', async () => {
    const cwd = makeTempDir();
    writeAppJson(cwd, {
      siteName: 'demo-site',
      cwd,
      versions: [{ n: 1, commitSha: 'abc1234', label: 'first', savedAt: 'now', status: 'saved' }],
      deployments: [],
      currentVersion: 1,
      currentDeploy: null,
    });

    const result = spawnSync(
      process.execPath,
      [BIN, 'deploy', '--post', '--version', '1', '--access-url', 'https://demo-site.service.tcloudbase.com', '--build-id', 'build-123'],
      { cwd, encoding: 'utf8', timeout: 5000 },
    );

    expect(result.status).toBe(1);
    const payload = JSON.parse(result.stdout.trim().split('\n')[0]);
    expect(payload.ok).toBe(false);
    expect(payload.message).toContain('queryApps(action="getApp")');
    expect(payload.message).toContain('.webapps.tcloudbase.com');
  });

  test('deploy --post accepts CloudBase Sites app domains', async () => {
    const cwd = makeTempDir();
    writeAppJson(cwd, {
      siteName: 'demo-site',
      cwd,
      versions: [{ n: 1, commitSha: 'abc1234', label: 'first', savedAt: 'now', status: 'saved' }],
      deployments: [],
      currentVersion: 1,
      currentDeploy: null,
    });

    const result = spawnSync(
      process.execPath,
      [BIN, 'deploy', '--post', '--version', '1', '--access-url', 'https://demo-site-env.webapps.tcloudbase.com/', '--build-id', 'build-123'],
      { cwd, encoding: 'utf8', timeout: 5000 },
    );

    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout.trim().split('\n')[0]);
    expect(payload.ok).toBe(true);
    expect(payload.accessUrl).toBe('https://demo-site-env.webapps.tcloudbase.com');
  });

  test('records CloudBase build metadata in deployment entries', async () => {
    const cwd = makeTempDir();
    const appStore = await importPluginModule('lib/app-store.mjs', cwd);
    appStore.writeApp({
      siteName: 'demo-site',
      cwd,
      versions: [{ n: 1, commitSha: 'abc1234', label: 'first', savedAt: 'now', status: 'saved' }],
      deployments: [],
      currentVersion: 1,
      currentDeploy: null,
    });

    const deployment = appStore.appendDeployment({
      version: 1,
      accessUrl: 'https://demo.example.com',
      buildId: 'build-123',
      versionName: 'v-001',
      buildStatus: 'SUCCESS',
      finalUrl: 'https://demo.example.com?v=abc123',
    });

    expect(deployment.buildId).toBe('build-123');
    expect(deployment.versionName).toBe('v-001');
    expect(deployment.buildStatus).toBe('SUCCESS');

    const saved = appStore.readApp();
    expect(saved.deployments[0]).toMatchObject({
      buildId: 'build-123',
      versionName: 'v-001',
      buildStatus: 'SUCCESS',
    });
  });
});

describe('CloudBase Sites dev-server bind policy', () => {
  const HOST_ENV_VARS = [
    'CLOUDBASE_SITES_HOST',
    'CLOUDBASE_SITES_REMOTE',
    'REMOTE_CONTAINERS',
    'CODESPACES',
    'GITPOD_WORKSPACE_ID',
    'CLAUDE_CODE_REMOTE',
  ];

  // The resolver reads process.env at call time; isolate each case.
  function isolateHostEnv(overrides = {}) {
    const saved = new Map();
    for (const name of HOST_ENV_VARS) {
      saved.set(name, process.env[name]);
      delete process.env[name];
    }
    Object.assign(process.env, overrides);
    return () => {
      for (const name of HOST_ENV_VARS) {
        const value = saved.get(name);
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    };
  }

  async function loadPreviewModule() {
    return importPluginModule('lib/verbs/preview.mjs', makeTempDir());
  }

  test('binds loopback when nothing asks for exposure', async () => {
    const restore = isolateHostEnv();
    try {
      const { resolveHost } = await loadPreviewModule();
      expect(resolveHost({})).toEqual({ host: '127.0.0.1', source: 'default' });
    } finally {
      restore();
    }
  });

  test('honours CLOUDBASE_SITES_HOST and lets --host win over it', async () => {
    const restore = isolateHostEnv({ CLOUDBASE_SITES_HOST: '0.0.0.0' });
    try {
      const { resolveHost } = await loadPreviewModule();
      expect(resolveHost({})).toEqual({ host: '0.0.0.0', source: 'env' });
      expect(resolveHost({ host: '127.0.0.1' })).toEqual({ host: '127.0.0.1', source: 'flag' });
    } finally {
      restore();
    }
  });

  test('opts into all interfaces on remote/container hosts', async () => {
    const restore = isolateHostEnv({ CODESPACES: 'true' });
    try {
      const { resolveHost } = await loadPreviewModule();
      expect(resolveHost({})).toEqual({ host: '0.0.0.0', source: 'remote:CODESPACES' });
    } finally {
      restore();
    }
  });

  test('treats loopback aliases as local and skips network URLs for them', async () => {
    const { isLoopbackHost, networkUrls } = await loadPreviewModule();

    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('::1')).toBe(true);
    expect(isLoopbackHost('0.0.0.0')).toBe(false);
    expect(networkUrls(17173, '/', '127.0.0.1')).toEqual([]);
  });

  function writeFakeViteProject(cwd) {
    fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({
      name: 'fake-site',
      dependencies: { vite: '5.0.0', react: '18.0.0' },
    }, null, 2));
    const viteDir = path.join(cwd, 'node_modules', 'vite');
    fs.mkdirSync(path.join(viteDir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(viteDir, 'package.json'), JSON.stringify({ name: 'vite', version: '5.0.0' }));
    fs.writeFileSync(path.join(viteDir, 'bin', 'vite.js'), [
      "const http = require('http');",
      'const argv = process.argv.slice(2);',
      "const val = (flag, fallback) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : fallback; };",
      "const host = process.env.HOST || val('--host', '127.0.0.1');",
      "const port = Number(process.env.PORT || val('--port', 5173));",
      "http.createServer((req, res) => res.end('ok')).listen(port, host);",
    ].join('\n'));
  }

  function runPreviewCli(cwd, args, extraEnv = {}) {
    return spawnSync(process.execPath, [BIN, 'preview', ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 20000,
      env: {
        ...process.env,
        CLOUDBASE_SITES_PORT_START: '19011',
        CLOUDBASE_SITES_PORT_END: '19040',
        ...extraEnv,
      },
    });
  }

  test('starts Vite through its JavaScript entry even with a Windows command shim', () => {
    const cwd = makeTempDir();
    writeFakeViteProject(cwd);
    const binDir = path.join(cwd, 'node_modules', '.bin');
    fs.mkdirSync(binDir);
    fs.writeFileSync(path.join(binDir, 'vite.cmd'), '@echo off\r\nexit /b 42\r\n');

    const profile = path.join(cwd, 'isolated home');
    const stateDir = path.join(profile, '.cloudbase-sites');
    fs.mkdirSync(stateDir, { recursive: true });
    // Use this test process as the supervisor to avoid leaving a daemon behind.
    fs.writeFileSync(path.join(stateDir, 'supervisor.json'), JSON.stringify({ pid: process.pid }));
    const env = { HOME: profile, USERPROFILE: profile };

    try {
      const result = runPreviewCli(cwd, ['--host', '127.0.0.1'], env);
      expect(result.status, result.stderr).toBe(0);
      const preview = JSON.parse(result.stdout);
      expect(preview.command).toContain(path.join('vite', 'bin', 'vite.js'));
    } finally {
      runPreviewCli(cwd, ['--stop'], env);
    }
  });

  test('starting the dev server keeps it on loopback and reports no exposure', () => {
    const cwd = makeTempDir();
    writeFakeViteProject(cwd);
    try {
      const result = runPreviewCli(cwd, []);
      expect(result.status).toBe(0);

      const state = JSON.parse(fs.readFileSync(path.join(cwd, '.cloudbase-sites', 'preview.json'), 'utf8'));
      expect(state.host).toBe('127.0.0.1');
      expect(state.exposed).toBe(false);
      expect(state.networkUrls).toEqual([]);
      expect(state.command).toContain('--host 127.0.0.1');
      expect(state.command).not.toContain('0.0.0.0');
      expect(state.internalUrl).toBe(`http://127.0.0.1:${state.port}/`);
      expect(result.stderr).not.toContain('EXPOSED');
    } finally {
      runPreviewCli(cwd, ['--stop']);
    }
  });

  test('exposing the dev server announces the reachable addresses', () => {
    const cwd = makeTempDir();
    writeFakeViteProject(cwd);
    try {
      const result = runPreviewCli(cwd, ['--host', '0.0.0.0']);
      expect(result.status).toBe(0);
      expect(result.stderr).toContain('reachable from other hosts');
      expect(result.stderr).toContain('EXPOSED');

      const state = JSON.parse(fs.readFileSync(path.join(cwd, '.cloudbase-sites', 'preview.json'), 'utf8'));
      expect(state.host).toBe('0.0.0.0');
      expect(state.exposed).toBe(true);
      expect(Array.isArray(state.networkUrls)).toBe(true);

      const status = runPreviewCli(cwd, ['--status']);
      const payload = JSON.parse(status.stdout.trim().split('\n')[0]);
      expect(payload.host).toBe('0.0.0.0');
      expect(payload.exposed).toBe(true);
    } finally {
      runPreviewCli(cwd, ['--stop']);
    }
  });

  test('an exposed server left behind is restarted on loopback', () => {
    const cwd = makeTempDir();
    writeFakeViteProject(cwd);
    try {
      expect(runPreviewCli(cwd, ['--host', '0.0.0.0']).status).toBe(0);
      const exposedPid = JSON.parse(fs.readFileSync(path.join(cwd, '.cloudbase-sites', 'preview.json'), 'utf8')).pid;

      const result = runPreviewCli(cwd, []);
      expect(result.status).toBe(0);
      const state = JSON.parse(fs.readFileSync(path.join(cwd, '.cloudbase-sites', 'preview.json'), 'utf8'));
      expect(state.host).toBe('127.0.0.1');
      expect(state.pid).not.toBe(exposedPid);
    } finally {
      runPreviewCli(cwd, ['--stop']);
    }
  });
});

describe('CloudBase Sites dev-server port probe', () => {
  function writeViteProject(cwd) {
    fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({
      name: 'probe-site',
      dependencies: { vite: '5.0.0', react: '18.0.0' },
    }, null, 2));
    const viteDir = path.join(cwd, 'node_modules', 'vite');
    fs.mkdirSync(path.join(viteDir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(viteDir, 'package.json'), JSON.stringify({ name: 'vite', version: '5.0.0' }));
    fs.writeFileSync(path.join(viteDir, 'bin', 'vite.js'), "require('http').createServer(() => {});\n");
  }

  test('detects a port already held on loopback', async () => {
    const cwd = makeTempDir();
    writeViteProject(cwd);

    const holder = net.createServer();
    await new Promise((resolve, reject) => {
      holder.once('error', reject);
      holder.listen(0, '127.0.0.1', resolve);
    });
    const { port } = holder.address();

    try {
      const result = spawnSync(process.execPath, [BIN, 'preview', '--port', String(port)], {
        cwd,
        encoding: 'utf8',
        timeout: 20000,
        env: { ...process.env, CLOUDBASE_SITES_HEALTH_TIMEOUT_MS: '2000' },
      });
      expect(result.status).not.toBe(0);
      expect(`${result.stdout}${result.stderr}`).toContain('occupied');
    } finally {
      await new Promise((resolve) => holder.close(resolve));
    }
  });

  test('the readiness probe never widens to every interface', () => {
    // The probe decides which port the dev server may use. Binding it to the
    // wildcard briefly exposed the port to the network for no reason; it has to
    // follow the address the caller asked for.
    const source = fs.readFileSync(path.join(PLUGIN_DIR, 'lib', 'verbs', 'preview.mjs'), 'utf8');
    expect(source).not.toMatch(/listen\(port,\s*["']0\.0\.0\.0["']\)/);
    expect(source).toMatch(/\.listen\(port,\s*bindHost\)/);
    expect(source).toContain('DEFAULT_PORT_RANGE_END, bindHost');
  });
});

describe('CloudBase Sites dependency install policy', () => {
  function writeViteProjectWithoutDeps(cwd) {
    fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({
      name: 'needs-install',
      scripts: { dev: 'vite' },
      dependencies: { vite: '5.0.0', react: '18.0.0' },
    }, null, 2));
  }

  // A stand-in for pnpm/npm that records being run, so "no install happened"
  // is observable instead of inferred.
  function stubInstallers(cwd) {
    const bin = path.join(cwd, '.stub-bin');
    fs.mkdirSync(bin, { recursive: true });
    for (const name of ['pnpm', 'npm']) {
      const file = path.join(bin, name);
      fs.writeFileSync(file, `#!/usr/bin/env bash\necho "${name}" >> "${path.join(cwd, 'install-ran.txt')}"\nexit 0\n`);
      fs.chmodSync(file, 0o755);
    }
    return bin;
  }

  function runHook(cwd, env) {
    return spawnSync(process.execPath, SESSION_COMMAND, {
      cwd,
      encoding: 'utf8',
      timeout: 20000,
      input: '',
      env: { ...process.env, ...env },
    });
  }

  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  test('does not install dependencies just because a session opened', async () => {
    const cwd = makeTempDir();
    const stubBin = stubInstallers(cwd);
    writeViteProjectWithoutDeps(cwd);

    const result = runHook(cwd, {
      PATH: [stubBin, process.env.PATH].join(path.delimiter),
      CLOUDBASE_SITES_AUTO_INSTALL: '',
    });
    expect(result.status).toBe(0);

    const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
    expect(context).toContain('dependencies are not installed');
    expect(context).toContain('CLOUDBASE_SITES_AUTO_INSTALL=1');
    expect(context).not.toContain('installing dependencies in background');

    await wait(600);
    expect(fs.existsSync(path.join(cwd, 'install-ran.txt'))).toBe(false);
  });

  test('installs only when CLOUDBASE_SITES_AUTO_INSTALL=1 asks for it', async () => {
    const cwd = makeTempDir();
    const stubBin = stubInstallers(cwd);
    writeViteProjectWithoutDeps(cwd);

    const result = runHook(cwd, {
      PATH: [stubBin, process.env.PATH].join(path.delimiter),
      CLOUDBASE_SITES_AUTO_INSTALL: '1',
    });
    expect(result.status).toBe(0);

    const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
    expect(context).toContain('installing dependencies in background');
    expect(context).toContain('CLOUDBASE_SITES_AUTO_INSTALL=1');

    const marker = path.join(cwd, 'install-ran.txt');
    for (let i = 0; i < 20 && !fs.existsSync(marker); i += 1) await wait(100);
    expect(fs.existsSync(marker)).toBe(true);
  });
});

describe('CloudBase Sites Windows portability', () => {
  test('the CLI never hands a filesystem path to import()', () => {
    const source = fs.readFileSync(BIN, 'utf8');

    // import() resolves a URL. A Windows absolute path is parsed as a URL whose
    // protocol is the drive letter (`c:`), so every such import fails with
    // ERR_UNSUPPORTED_ESM_URL_SCHEME before the CLI reads its arguments.
    expect(source).not.toMatch(/import\(\s*join\(/);
    expect(source).toContain('pathToFileURL');
  });

  test.each(['init', 'preview', 'save', 'deploy', 'rollback', 'versions', 'supervisor'])(
    'loads the %s verb module',
    (verb) => {
      const result = spawnSync(process.execPath, [BIN, verb, '--help'], {
        cwd: makeTempDir(),
        encoding: 'utf8',
        timeout: 15000,
      });

      expect(result.status).toBe(0);
      expect(result.stdout).toContain(`cloudbase-sites ${verb}`);
    },
  );

  test('spawnCli runs the extension-less CLI through Node', async () => {
    const { spawnCli } = await import(pathToFileURL(path.join(PLUGIN_DIR, 'lib', 'spawn-cli.mjs')).href);
    const child = spawnCli(BIN, ['status'], {
      cwd: makeTempDir(),
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const stdout = await new Promise((resolve) => {
      let buffer = '';
      child.stdout.on('data', (chunk) => { buffer += chunk.toString(); });
      child.on('exit', () => resolve(buffer));
    });

    expect(JSON.parse(stdout.trim().split('\n')[0]).ok).toBe(true);
  });

  test('spawnCliAndWait reports a CLI that could not start', async () => {
    const { spawnCliAndWait } = await import(pathToFileURL(path.join(PLUGIN_DIR, 'lib', 'spawn-cli.mjs')).href);
    const result = await spawnCliAndWait(path.join(makeTempDir(), 'no-such-cli'), ['status'], { stdio: 'ignore' });

    expect(result.started).toBe(false);
    expect(result.reason).toBe('ENOENT');
  });

  test('spawnCliAndWait reports a CLI that dies on startup', async () => {
    const cwd = makeTempDir();
    const broken = path.join(cwd, 'broken-cli');
    fs.writeFileSync(broken, '#!/usr/bin/env node\nprocess.exit(1);\n');

    const { spawnCliAndWait } = await import(pathToFileURL(path.join(PLUGIN_DIR, 'lib', 'spawn-cli.mjs')).href);
    const result = await spawnCliAndWait(broken, [], { stdio: 'ignore' });

    expect(result.started).toBe(false);
    expect(result.reason).toContain('exited with code 1');
  });

  test('spawnCliAndWait confirms a CLI that ran', async () => {
    const { spawnCliAndWait } = await import(pathToFileURL(path.join(PLUGIN_DIR, 'lib', 'spawn-cli.mjs')).href);
    const result = await spawnCliAndWait(BIN, ['--help'], { cwd: makeTempDir(), stdio: 'ignore' });

    expect(result.started).toBe(true);
  });

  test('the prompt hook never claims a background init even without a CLI', () => {
    const root = makeTempDir();
    const plugin = path.join(root, 'plugin');
    fs.cpSync(PLUGIN_DIR, plugin, { recursive: true });
    fs.rmSync(path.join(plugin, 'bin', 'cloudbase-sites'));

    const cwd = path.join(root, 'project');
    fs.mkdirSync(cwd);
    const result = spawnSync(process.execPath, [path.join(plugin, 'hooks', 'on-user-prompt-submit.mjs')], {
      cwd,
      encoding: 'utf8',
      timeout: 15000,
      env: { ...process.env, CLOUDBASE_SITES_INTENT_DRY_RUN: '' },
      input: JSON.stringify({ cwd, prompt: '帮我做个 todo 网站看看' }),
    });

    expect(result.status).toBe(0);
    const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
    expect(context).toContain('confirmation required');
    expect(context).not.toContain('started in background');
    expect(context).not.toContain('could not start');
    expect(fs.readdirSync(cwd)).toEqual([]);
  });

  test('the Bash launcher bounds a hung hook with a timeout', () => {
    const source = fs.readFileSync(BASH_LAUNCHER, 'utf8');
    expect(source).toMatch(/timeout:\s*HOOK_TIMEOUT_MS/);
    expect(source).toMatch(/CLOUDBASE_SITES_HOOK_TIMEOUT_MS/);
    expect(source).toMatch(/ETIMEDOUT/);
  });

  test('a hung Bash hook is killed instead of blocking the host', () => {
    const cwd = makeTempDir();
    const fakeBin = path.join(cwd, 'fake-bin');
    fs.mkdirSync(fakeBin);
    const fakeBash = path.join(fakeBin, 'bash');
    fs.writeFileSync(fakeBash, '#!/usr/bin/env bash\nsleep 30\n');
    fs.chmodSync(fakeBash, 0o755);

    const started = Date.now();
    const result = spawnSync(process.execPath, [BASH_LAUNCHER, 'on-file-change.sh'], {
      cwd,
      encoding: 'utf8',
      timeout: 10000,
      env: {
        ...process.env,
        PATH: [fakeBin, process.env.PATH].join(path.delimiter),
        HOME: cwd,
        CLOUDBASE_SITES_HOOK_TIMEOUT_MS: '500',
      },
      input: '',
    });

    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('timed out');
    expect(Date.now() - started).toBeLessThan(10000);
  });

  test('entry points are classified by what Windows can actually start', async () => {
    const { resolveEntryPointKind } = await import(pathToFileURL(path.join(PLUGIN_DIR, 'lib', 'spawn-cli.mjs')).href);

    // CreateProcess starts these on its own.
    expect(resolveEntryPointKind('C:\\tools\\git.exe')).toBe('native');
    expect(resolveEntryPointKind('C:\\tools\\thing.COM')).toBe('native');
    // Node refuses these without a shell (EINVAL, CVE-2024-27980).
    expect(resolveEntryPointKind('C:\\project\\node_modules\\.bin\\vite.cmd')).toBe('shell');
    expect(resolveEntryPointKind('C:\\project\\node_modules\\.bin\\vite.BAT')).toBe('shell');
    // Extension-less scripts have to run through the Node binary.
    expect(resolveEntryPointKind('/plugin/bin/cloudbase-sites')).toBe('node');
    expect(resolveEntryPointKind('C:\\plugin\\bin\\cloudbase-sites')).toBe('node');
    expect(resolveEntryPointKind('C:\\plugin\\lib\\emit.mjs')).toBe('node');
  });

  test('a bare command name needs a shell only on Windows', async () => {
    const { bareCommandNeedsShell } = await import(pathToFileURL(path.join(PLUGIN_DIR, 'lib', 'spawn-cli.mjs')).href);

    // spawn() resolves names through libuv, which tries the exact name, .com
    // and .exe — never PATHEXT. `npm` on Windows is `npm.cmd`, so a bare
    // spawn("npm") fails with ENOENT even though `where npm` finds it.
    expect(bareCommandNeedsShell('win32')).toBe(true);
    expect(bareCommandNeedsShell('linux')).toBe(false);
    expect(bareCommandNeedsShell('darwin')).toBe(false);
  });

  test('package-manager steps go through the shell-aware launcher', () => {
    // `which`/`where` resolves PATHEXT, spawn() does not — so a guard that
    // says "pnpm exists" and a launch that cannot find pnpm disagree on
    // Windows. Both files must launch through spawnCommandSync.
    for (const verb of ['init', 'deploy']) {
      const source = fs.readFileSync(path.join(PLUGIN_DIR, 'lib', 'verbs', `${verb}.mjs`), 'utf8');
      expect(source).toContain('spawnCommandSync');
      expect(source).not.toMatch(/spawnSync\(\s*cmd\s*,/);
    }
  });

  test('the preview subprocess is not looked up on PATH', () => {
    // A `.cmd` shim on PATH would need a shell to start, and that shell would
    // also parse the caller-supplied --host.
    const source = fs.readFileSync(path.join(PLUGIN_DIR, 'lib', 'verbs', 'init.mjs'), 'utf8');
    expect(source).not.toContain('which("cloudbase-sites")');
    expect(source).toContain('join(__dirname, "..", "..", "bin", "cloudbase-sites")');
  });
});

describe('CloudBase Sites PostToolUse restart hook', () => {
  const FILE_CHANGE_HOOK = path.join(PLUGIN_DIR, 'hooks', 'on-file-change.sh');

  function makePreviewProject() {
    const cwd = makeTempDir();
    fs.mkdirSync(path.join(cwd, '.cloudbase-sites'), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, '.cloudbase-sites', 'preview.json'),
      JSON.stringify({ internalUrl: 'http://127.0.0.1:17173/' }, null, 2),
    );
    return cwd;
  }

  function runFileChangeHook(cwd, payload) {
    return spawnSync(process.execPath, [BASH_LAUNCHER, 'on-file-change.sh'], {
      cwd,
      encoding: 'utf8',
      timeout: 15000,
      env: { ...process.env, HOME: makeTempDir() },
      input: JSON.stringify(payload),
    });
  }

  function restartRequested(cwd) {
    return fs.existsSync(path.join(cwd, '.cloudbase-sites', 'restart.lock'));
  }

  test('does not depend on jq', () => {
    // jq is missing from most Windows Git Bash installs; the hook used to exit
    // silently there, so no edit ever reached the dev server.
    const source = fs.readFileSync(FILE_CHANGE_HOOK, 'utf8');

    expect(source).not.toMatch(/command -v jq/);
    expect(source).not.toMatch(/\bjq\s+-/);
  });

  test('returns without a restart when no ancestor has a preview', () => {
    const cwd = makeTempDir();
    const result = runFileChangeHook(cwd, {
      cwd,
      tool_name: 'apply_patch',
      tool_input: { command: '*** Begin Patch\n*** Update File: vite.config.ts\n*** End Patch' },
    });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(fs.readdirSync(cwd)).toEqual([]);
  });

  test('stops at a stable dirname for a relative edit without a cwd', () => {
    const cwd = makeTempDir();
    const result = runFileChangeHook(cwd, {
      tool_name: 'Edit',
      tool_input: { file_path: 'package.json' },
    });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(fs.readdirSync(cwd)).toEqual([]);
  });

  // #1449 only covered a POSIX temp dir and a relative path. Windows roots and
  // UNC shares are where dirname() stops making progress in Git Bash.
  test.each([
    ['C:\\', 'Windows drive root'],
    ['C:/', 'Windows drive root with forward slashes'],
    ['//server/share', 'UNC share root'],
    ['//server', 'UNC server root'],
    ['//', 'UNC prefix'],
  ])('stops at a stable dirname for %s (%s)', (root) => {
    const cwd = makeTempDir();
    const result = runFileChangeHook(cwd, {
      tool_name: 'Edit',
      tool_input: { file_path: `${root}vite.config.ts` },
    });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(fs.readdirSync(cwd)).toEqual([]);
    expect(restartRequested(cwd)).toBe(false);
  });

  test.each([
    ['C:\\Users\\me\\project', 'C:\\Users\\me\\project\\vite.config.ts'],
    ['C:/Users/me/project', 'C:/Users/me/project/vite.config.ts'],
  ])('normalizes backslash cwd for %s', (normalizedCwd, filePath) => {
    const cwd = makeTempDir();
    const result = runFileChangeHook(cwd, {
      cwd: normalizedCwd,
      tool_name: 'Edit',
      tool_input: { file_path: filePath },
    });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(fs.readdirSync(cwd)).toEqual([]);
    expect(restartRequested(cwd)).toBe(false);
  });

  test('restarts for a config file reported as tool_input.file_path', () => {
    const cwd = makePreviewProject();
    const result = runFileChangeHook(cwd, {
      cwd,
      tool_name: 'Edit',
      tool_input: { file_path: path.join(cwd, 'vite.config.ts') },
    });

    expect(result.status).toBe(0);
    expect(restartRequested(cwd)).toBe(true);
  });

  test('restarts for a Codex apply_patch that edits a config file', () => {
    const cwd = makePreviewProject();
    const result = runFileChangeHook(cwd, {
      cwd,
      tool_name: 'apply_patch',
      tool_input: {
        command: [
          '*** Begin Patch',
          '*** Update File: src/App.tsx',
          '@@',
          '-const a = 1;',
          '+const a = 2;',
          '*** Update File: vite.config.ts',
          '@@',
          '-export default {};',
          '+export default { server: {} };',
          '*** End Patch',
        ].join('\n'),
      },
    });

    expect(result.status).toBe(0);
    expect(restartRequested(cwd)).toBe(true);
  });

  test('leaves ordinary source edits to Vite HMR', () => {
    const cwd = makePreviewProject();
    const result = runFileChangeHook(cwd, {
      cwd,
      tool_name: 'apply_patch',
      tool_input: {
        command: ['*** Begin Patch', '*** Update File: src/App.tsx', '@@', '-const a = 1;', '+const a = 2;', '*** End Patch'].join('\n'),
      },
    });

    expect(result.status).toBe(0);
    expect(restartRequested(cwd)).toBe(false);
  });
});

describe('CloudBase Sites plugin twins stay in sync', () => {
  const TWIN_DIR = path.join(ROOT_DIR, 'plugin', 'cloudbase-sites-codex');
  // plugin.json is the only intentional difference (Claude vs Codex manifest).
  const ALLOWED_DIFFERENCES = new Set(['plugin.json', '.codex-plugin/plugin.json', '.claude-plugin/plugin.json']);

  function listFiles(root, relative = '') {
    const out = [];
    const dir = relative ? path.join(root, relative) : root;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) out.push(...listFiles(root, rel));
      else out.push(rel);
    }
    return out.sort();
  }

  test('runtime files are byte-identical', () => {
    const source = path.join(PLUGIN_DIR);
    const sourceFiles = listFiles(source).filter((f) => !ALLOWED_DIFFERENCES.has(f));
    const twinFiles = listFiles(TWIN_DIR).filter((f) => !ALLOWED_DIFFERENCES.has(f));

    expect(twinFiles).toEqual(sourceFiles);
    for (const rel of sourceFiles) {
      expect(fs.readFileSync(path.join(TWIN_DIR, rel), 'utf8')).toBe(fs.readFileSync(path.join(source, rel), 'utf8'));
    }
  });
});
