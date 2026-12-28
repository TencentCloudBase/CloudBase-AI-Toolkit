import { getCachedEnvId } from "../cloudbase-manager.js";
import { queryEnvRuntimeBackends } from "../tools/env.js";
import type { CloudBaseOptions } from "../types.js";
import { isCloudMode } from "./cloud-mode.js";
import { peekLocalEnvBinding } from "./env-binding.js";

/**
 * Plugins that only exist on classic ("non-PostgreSQL") environments. Disabling
 * them on PG removes exactly four tools: `queryMysqlDatabase`,
 * `manageMysqlDatabase`, `queryStorage`, `manageStorage`.
 */
export const ENV_TYPE_NARROWED_PLUGINS = ["mysql_database", "storage"] as const;

function resolveEnvIdForNarrowing(cloudBaseOptions?: CloudBaseOptions): string | undefined {
  if (cloudBaseOptions?.envId) {
    return cloudBaseOptions.envId;
  }
  // Cloud mode must not read host-local bindings (env var / project file /
  // manager cache); without a request-bound envId there is nothing to narrow.
  if (isCloudMode()) {
    return undefined;
  }
  return peekLocalEnvBinding({ cachedEnvId: getCachedEnvId() }).envId ?? undefined;
}

/**
 * Resolve the extra plugins to disable when the caller explicitly asked to
 * narrow the tool surface by environment type.
 *
 * Only PG environments are narrowed. Classic environments keep the full tool
 * surface, and an unreadable/unknown environment type fails open (no
 * narrowing): hiding tools is worse than keeping one extra tool visible,
 * especially because the per-call capability guard already redirects misuse.
 */
export async function resolveEnvTypeNarrowedPlugins(
  cloudBaseOptions?: CloudBaseOptions,
): Promise<string[]> {
  const envId = resolveEnvIdForNarrowing(cloudBaseOptions);
  if (!envId) {
    return [];
  }
  try {
    // ponytail: probes the environment when the server is created, at most once
    // per server instance. The hosted path is stateless (one server per
    // request), so if narrowing is enabled broadly there, cache this per envId.
    const snapshot = await queryEnvRuntimeBackends(cloudBaseOptions, envId);
    return snapshot.runtimeMode === "postgresql" ? [...ENV_TYPE_NARROWED_PLUGINS] : [];
  } catch {
    return [];
  }
}
