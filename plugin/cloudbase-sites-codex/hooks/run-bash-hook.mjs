import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SHELL_HOOKS = new Set(["on-session-start.sh", "on-file-change.sh"]);

export function findWindowsGitBash(env, exists = existsSync) {
  const win = path.win32;
  const gitRoots = [];
  for (const entry of (env.PATH ?? env.Path ?? "").split(win.delimiter)) {
    const dir = entry.trim().replace(/^"(.*)"$/, "$1");
    if (win.isAbsolute(dir) && /^(cmd|bin)$/i.test(win.basename(dir)) && exists(win.join(dir, "git.exe"))) {
      gitRoots.push(win.dirname(dir));
    }
  }

  const installDirs = [env.ProgramW6432, env.ProgramFiles, env["ProgramFiles(x86)"]];
  if (env.LOCALAPPDATA) installDirs.push(win.join(env.LOCALAPPDATA, "Programs"));
  for (const dir of installDirs) {
    if (dir && win.isAbsolute(dir)) gitRoots.push(win.join(dir, "Git"));
  }
  return gitRoots.map((root) => win.join(root, "bin", "bash.exe")).find(exists);
}

function runHook(name) {
  if (!SHELL_HOOKS.has(name)) {
    console.error("CloudBase Sites: unknown Bash hook.");
    return 1;
  }

  const script = fileURLToPath(new URL(name, import.meta.url));
  const windows = process.platform === "win32";
  const bash = windows ? findWindowsGitBash(process.env) : "bash";
  if (!bash) {
    console.error("CloudBase Sites: this hook requires Git for Windows. Add Git's cmd or bin directory to PATH.");
    return 1;
  }

  const env = { ...process.env };
  if (windows) {
    const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "Path";
    const gitRoot = path.dirname(path.dirname(bash));
    env[pathKey] = [path.join(gitRoot, "usr", "bin"), env[pathKey]].filter(Boolean).join(path.delimiter);
  }

  const result = spawnSync(bash, [windows ? script.replaceAll("\\", "/") : script], {
    stdio: "inherit",
    windowsHide: true,
    env,
  });
  if (result.error) console.error("CloudBase Sites: " + result.error.message);
  return result.status ?? 1;
}

if (process.argv[1] && existsSync(process.argv[1]) && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  process.exitCode = runHook(process.argv[2]);
}
