import { isCloudMode } from "./cloud-mode.js";

/**
 * Declarative local-only capabilities.
 *
 * Cloud mode denies these before any host filesystem or process access.
 * Local mode allows every entry, so existing local workflows stay unchanged.
 * Wave 3 replaces this targeted list with a full fail-closed matrix.
 */
export const CLOUD_MODE_UNSUPPORTED_ACTION = "CLOUD_MODE_UNSUPPORTED_ACTION";

export type RuntimeCapability = "cloud-safe" | "local-only";

export interface LocalOnlyCapability {
  tool: string;
  /** Omit to deny the whole tool. Set to deny one action inside a mixed tool. */
  action?: string;
  capability: "local-only";
}

export const LOCAL_ONLY_CAPABILITIES: readonly LocalOnlyCapability[] = [
  // applyMigration is cloud-safe: the handler skips every local file branch in
  // cloud mode (see handleApplyMigration), so remote history stays the truth.
  // fetchMigration writes remote SQL back to local files and stays local-only.
  { tool: "managePgDatabase", action: "fetchMigration", capability: "local-only" },
  // Changing remote migration history state needs the same explicit local
  // session as fetchMigration; cloud sessions must not rewrite history ad hoc.
  { tool: "managePgDatabase", action: "repairMigration", capability: "local-only" },
];

export interface CloudModeDenial {
  code: typeof CLOUD_MODE_UNSUPPORTED_ACTION;
  message: string;
}

function matchesLocalOnly(tool: string, action: string | undefined, entry: LocalOnlyCapability): boolean {
  if (entry.tool !== tool) {
    return false;
  }
  if (entry.action === undefined) {
    return true;
  }
  return entry.action === action;
}

/**
 * Pure policy check. `mode` is explicit so tests do not have to mutate process env.
 */
export function isLocalOnlyCapability(
  tool: string,
  action: string | undefined,
  mode: "local" | "cloud",
): boolean {
  if (mode !== "cloud") {
    return false;
  }
  return LOCAL_ONLY_CAPABILITIES.some((entry) => matchesLocalOnly(tool, action, entry));
}

/**
 * Returns a denial when the current process is in cloud mode and the tool or
 * action is local-only. Returns null in local mode.
 */
export function getCloudModeDenial(tool: string, action?: string): CloudModeDenial | null {
  const mode = isCloudMode() ? "cloud" : "local";
  if (!isLocalOnlyCapability(tool, action, mode)) {
    return null;
  }
  const target = action ? `${tool} action "${action}"` : tool;
  return {
    code: CLOUD_MODE_UNSUPPORTED_ACTION,
    message:
      `Cloud mode does not allow ${target} because it uses the local filesystem. ` +
      "Run this action from a local MCP session.",
  };
}
