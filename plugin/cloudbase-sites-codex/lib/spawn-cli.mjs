import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { extname } from "node:path";

// What CreateProcess can start on its own.
const NATIVE_ENTRY_POINTS = new Set([".exe", ".com"]);
// Batch files Windows can only run through cmd.exe.
const BATCH_ENTRY_POINTS = new Set([".cmd", ".bat"]);

/**
 * How an entry point has to be started: `native`, `shell`, or `node`.
 *
 * Three different Windows rules meet here, and each one fails differently:
 *   - `.exe` / `.com` — CreateProcess starts these directly.
 *   - `.cmd` / `.bat` — Node refuses to spawn these without a shell and fails
 *     with EINVAL (CVE-2024-27980). `shell: true` hands them to cmd.exe.
 *   - anything else — an extension-less file with a `#!/usr/bin/env node`
 *     shebang is not executable to CreateProcess, so the current Node binary
 *     runs it.
 */
export function resolveEntryPointKind(binPath) {
  const ext = extname(binPath).toLowerCase();
  if (NATIVE_ENTRY_POINTS.has(ext)) return "native";
  if (BATCH_ENTRY_POINTS.has(ext)) return "shell";
  return "node";
}

/**
 * Whether a bare command name needs a shell to be found.
 *
 * `spawn()` resolves names through libuv, which tries the exact name, then
 * `.com`, then `.exe` — it never consults PATHEXT. `npm` on Windows is
 * `npm.cmd`, so a bare `spawn("npm")` fails with ENOENT even though `where npm`
 * finds it. A shell resolves names the way `where` does, so the guard and the
 * launch agree. POSIX keeps `shell: false`: npm there is a shebang script Node
 * finds directly, and a shell would only add quoting and signal differences.
 */
export function bareCommandNeedsShell(platform = process.platform) {
  return platform === "win32";
}

/**
 * Spawn the plugin CLI.
 *
 * `bin/cloudbase-sites` is an extension-less JS file with a `#!/usr/bin/env node`
 * shebang. POSIX shells execute that directly, but Windows `spawn()` cannot
 * resolve an extension-less file and fails with ENOENT — a silent no-op for
 * every caller that ignores the child. Script entry points therefore run
 * through the Node binary already running this process.
 */
export function spawnCli(binPath, args = [], options = {}) {
  const kind = resolveEntryPointKind(binPath);
  if (kind === "native") return spawn(binPath, args, options);
  if (kind === "shell") return spawn(binPath, args, { ...options, shell: true });
  return spawn(process.execPath, [binPath, ...args], options);
}

/**
 * Spawn a command resolved from PATH (`pnpm`, `npm`, `npx`).
 *
 * Args must be hardcoded. With a shell they are joined into one command line,
 * so a caller-supplied value would be injectable.
 */
export function spawnCommand(command, args = [], options = {}) {
  return spawn(command, args, { ...options, shell: bareCommandNeedsShell() });
}

/** Synchronous `spawnCommand`, for the install and build steps. */
export function spawnCommandSync(command, args = [], options = {}) {
  return spawnSync(command, args, { ...options, shell: bareCommandNeedsShell() });
}

/**
 * Start the CLI in the background and resolve once we know whether it ran.
 *
 * `spawn()` reports a launch failure asynchronously through the `error` event,
 * so a caller that returns immediately cannot tell whether anything started.
 * Three outcomes are distinguished here:
 *   - the entry point is missing, or the OS refuses to launch it → not started
 *   - the child exits within `graceMs` → started only if it exited cleanly
 *   - the child is still running after `graceMs` → started
 *
 * The grace window is what makes a broken CLI visible: Node itself always
 * launches, so "the process spawned" says nothing about the plugin.
 */
export function spawnCliAndWait(binPath, args = [], options = {}, graceMs = 500) {
  if (!existsSync(binPath)) {
    return Promise.resolve({ started: false, reason: "ENOENT", pid: null });
  }

  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const settle = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    const child = spawnCli(binPath, args, options);

    timer = setTimeout(() => {
      // Still running past the grace window: the CLI owns the work from here.
      child.unref?.();
      settle({ started: true, reason: null, pid: child.pid ?? null });
    }, graceMs);
    timer.unref?.();

    child.once("error", (err) => settle({ started: false, reason: err.code || err.message, pid: null }));
    child.once("exit", (code) => {
      if (code === 0) {
        child.unref?.();
        settle({ started: true, reason: null, pid: child.pid ?? null });
        return;
      }
      settle({ started: false, reason: `exited with code ${code}`, pid: null });
    });
  });
}
