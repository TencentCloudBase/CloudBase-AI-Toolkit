import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Check if MCP is running in cloud mode
 * Cloud mode is enabled by:
 * 1. Command line argument --cloud-mode
 * 2. Environment variable CLOUDBASE_MCP_CLOUD_MODE=true
 * 3. Environment variable MCP_CLOUD_MODE=true
 *
 * Intentionally does not import logger. logger.ts calls isCloudMode() on the
 * first log write, so importing logger here can still cycle while this module
 * is initializing and crash `node dist/cli.cjs --cloud-mode`.
 */
/**
 * Host-supplied mode. Kept in this module instead of `process.env` so creating
 * a server never mutates the process environment (shared hosted processes and
 * tests both read those variables afterwards).
 */
let configuredCloudMode: boolean | undefined;

/**
 * Per-server / per-request cloudMode scope so concurrent MCP instances in the
 * same Node.js process never overwrite each other's cloudMode setting.
 */
const cloudModeContext = new AsyncLocalStorage<{ enabled: boolean | undefined }>();

export function setCloudMode(enabled?: boolean): void {
  configuredCloudMode = enabled;
}

export function runWithCloudMode<T>(enabled: boolean | undefined, fn: () => T): T {
  return cloudModeContext.run({ enabled }, fn);
}

function readProcessCloudMode(): boolean {
  // Check for CLI argument first
  const hasCloudModeArg = process.argv.includes('--cloud-mode');

  // Check environment variables
  const cloudModeEnabled = process.env.CLOUDBASE_MCP_CLOUD_MODE === 'true' ||
                          process.env.MCP_CLOUD_MODE === 'true';

  return hasCloudModeArg || cloudModeEnabled;
}

export function isCloudMode(): boolean {
  const scoped = cloudModeContext.getStore();
  if (scoped !== undefined) {
    if (scoped.enabled !== undefined) {
      return scoped.enabled;
    }
    return readProcessCloudMode();
  }
  if (configuredCloudMode !== undefined) {
    return configuredCloudMode;
  }
  return readProcessCloudMode();
}

/**
 * Enable cloud mode for this process without mutating process.env.
 * Kept for hosts that import the entry package directly.
 */
export function enableCloudMode(): void {
  setCloudMode(true);
}

/**
 * Get cloud mode status for logging/debugging
 */
export function getCloudModeStatus(): {
  enabled: boolean;
  source: string | null;
} {
  const scoped = cloudModeContext.getStore();
  if (scoped !== undefined) {
    if (scoped.enabled !== undefined) {
      return { enabled: scoped.enabled, source: 'SERVER_OPTION' };
    }
  } else if (configuredCloudMode !== undefined) {
    return { enabled: configuredCloudMode, source: 'SERVER_OPTION' };
  }
  // Check CLI argument first
  if (process.argv.includes('--cloud-mode')) {
    return { enabled: true, source: 'CLI_ARG' };
  }

  if (process.env.CLOUDBASE_MCP_CLOUD_MODE === 'true') {
    return { enabled: true, source: 'CLOUDBASE_MCP_CLOUD_MODE' };
  }
  if (process.env.MCP_CLOUD_MODE === 'true') {
    return { enabled: true, source: 'MCP_CLOUD_MODE' };
  }
  return { enabled: false, source: null };
}

/**
 * Tools that are incompatible with cloud mode because they read from or write to
 * the local filesystem (uploads, downloads, config files, or building an upload
 * artifact from `process.cwd()`). In cloud mode these top-level tools are not
 * registered at all; where a tool has both cloud-safe and local-only actions,
 * gating happens at the action level inside the tool instead (see
 * `ensureActionAllowedInCloudMode` in functions.ts / hosting.ts).
 *
 * IMPORTANT: keep this list in sync with the tools actually registered. Entries
 * that no longer match a registered tool name are dead (they silently gate
 * nothing). `CLOUD_INCOMPATIBLE_TOOLS.test.ts` asserts every entry here maps to
 * a known tool or a documented action-level exception to prevent silent rot.
 */
export const CLOUD_INCOMPATIBLE_TOOLS = [
  // Auth tools - local file uploads
  'auth',

  // Storage tools - local file uploads / downloads.
  // NOTE: `uploadFile` is not a top-level tool name (storage upload is exposed
  // via `manageStorage`); kept here as a documented action-level exception.
  'uploadFile',
  'manageStorage',

  // Function tools - local code uploads.
  // NOTE: createFunction / updateFunctionCode are now actions of `manageFunctions`,
  // not top-level tools, so gating them here is a no-op kept for documentation.
  // The real cloud-mode guard for those actions lives in
  // functions.ts#ensureActionAllowedInCloudMode. Left here intentionally so the
  // sync test flags them as "action-level exceptions" rather than removing the
  // record of why they are not top-level tools.
  'updateFunctionCode',
  'createFunction',

  // Declarative deploy tools - read local cloudbaserc and build the upload
  // artifact from cwd (process.cwd() when no cwd is passed). Same class as the
  // function/upload tools above: they have no meaning without a local project.
  'deployBuild',
  'deployApply',
  'deployPlan',

  // Download tools - local file downloads
  'downloadTemplate',

  // Setup tools - local config file operations.
  // NOTE: `setupEnvironmentId` is not a top-level tool name; kept as a documented
  // action-level exception (env binding is handled via `auth`/setup flows).
  'setupEnvironmentId',

  // manageCloudRun is intentionally NOT listed: cloud-mode gating is action-level now
  // (cloudrun.ts#ensureCloudRunActionAllowedInCloudMode). Only actions that read or write
  // the local project directory are rejected, so initEnv / traffic / delete / updateConfig
  // and two-phase deploy stay available in cloud mode.



  // manageApps is intentionally NOT listed: deployApp with localPath/filePath is
  // blocked per-action in apps.ts (CLOUD_MODE_UNSUPPORTED_ACTION) so cloud mode
  // can still use getUploadUrl + cosTimestamp, deleteApp, and deleteAppVersion.
] as const;

/**
 * Tool names that appear in CLOUD_INCOMPATIBLE_TOOLS for documentation but are no
 * longer registered as top-level tools (their cloud gating is enforced at the
 * action level instead). The sync test treats these as expected, everything else
 * must resolve to a registered tool.
 */
export const CLOUD_INCOMPATIBLE_ACTION_LEVEL_EXCEPTIONS = [
  'createFunction',
  'updateFunctionCode',
  'uploadFile',
  'setupEnvironmentId',
] as const;

/**
 * Check if a tool should be registered in cloud mode
 * @param toolName - The name of the tool
 * @returns true if the tool should be registered in current mode
 */
export function shouldRegisterTool(toolName: string): boolean {
  // If not in cloud mode, register all tools
  if (!isCloudMode()) {
    return true;
  }

  return !CLOUD_INCOMPATIBLE_TOOLS.includes(toolName as (typeof CLOUD_INCOMPATIBLE_TOOLS)[number]);
}
