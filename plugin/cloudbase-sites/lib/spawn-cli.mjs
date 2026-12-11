import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { extname } from "node:path";

// Entry points the OS can execute directly. Everything else is a script the
// current Node binary has to run.
const NATIVE_ENTRY_POINTS = new Set([".cmd", ".bat", ".com", ".exe", ".ps1"]);

/**
 * Spawn the plugin CLI.
 *
 * `bin/cloudbase-sites` is an extension-less JS file with a `#!/usr/bin/env node`
 * shebang. POSIX shells execute that directly, but Windows `spawn()` cannot
 * resolve an extension-less file and fails with ENOENT — a silent no-op for
 * every caller that ignores the child. Script entry points therefore run
 * through the Node binary already running this process; native wrappers
 * (`.cmd`, `.exe`, …) are executed as-is.
 */
export function spawnCli(binPath, args = [], options = {}) {
  return NATIVE_ENTRY_POINTS.has(extname(binPath).toLowerCase())
    ? spawn(binPath, args, options)
    : spawn(process.execPath, [binPath, ...args], options);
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
