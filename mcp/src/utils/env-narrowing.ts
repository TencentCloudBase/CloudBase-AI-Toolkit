import { getCachedEnvId } from "../cloudbase-manager.js";
import { queryEnvRuntimeBackends, type EnvRuntimeBackendSnapshot } from "../tools/env.js";
import type { CloudBaseOptions } from "../types.js";
import { isCloudMode } from "./cloud-mode.js";
import { peekLocalEnvBinding } from "./env-binding.js";
import { warn } from "./logger.js";

/**
 * Plugins that only exist on classic ("non-PostgreSQL") environments. On PG,
 * disabling them removes at most four tools: `queryMysqlDatabase`,
 * `manageMysqlDatabase`, `queryStorage`, `manageStorage` (the extra
 * `database-sql` entry is not default-enabled and registers the same MySQL
 * tools when explicitly enabled).
 */
export const ENV_TYPE_NARROWED_PLUGINS = ["mysql_database", "database-sql", "storage"] as const;

const MYSQL_NARROWED_PLUGINS = new Set<string>(["mysql_database", "database-sql"]);

/** Cap the startup/request-time probe so a slow env query cannot stall the handshake. */
const ENV_TYPE_PROBE_TIMEOUT_MS = 2_000;
/** Environment type rarely changes; cache per envId so hosted requests do not re-probe. */
const ENV_TYPE_CACHE_TTL_MS = 5 * 60 * 1000;

const narrowedPluginsCache = new Map<string, { expiresAt: number; plugins: string[] }>();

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

function pickNarrowedPlugins(snapshot: EnvRuntimeBackendSnapshot): string[] {
  if (snapshot.runtimeMode !== "postgresql") {
    return [];
  }
  // MySQL tools stay when the PG environment also has a MySQL instance
  // provisioned; classic storage is always hidden on PG.
  return ENV_TYPE_NARROWED_PLUGINS.filter(
    (plugin) => !snapshot.runtimeBackends.mysql || !MYSQL_NARROWED_PLUGINS.has(plugin),
  );
}

async function probeEnvRuntimeBackends(
  cloudBaseOptions: CloudBaseOptions | undefined,
  envId: string,
): Promise<EnvRuntimeBackendSnapshot | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      queryEnvRuntimeBackends(cloudBaseOptions, envId),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ENV_TYPE_PROBE_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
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
  const cached = narrowedPluginsCache.get(envId);
  if (cached && cached.expiresAt > Date.now()) {
    return [...cached.plugins];
  }

  let plugins: string[] = [];
  try {
    const snapshot = await probeEnvRuntimeBackends(cloudBaseOptions, envId);
    if (!snapshot) {
      warn(
        `Environment type probe timed out after ${ENV_TYPE_PROBE_TIMEOUT_MS}ms; keeping the full tool surface`,
        { envId },
      );
    } else {
      plugins = pickNarrowedPlugins(snapshot);
    }
  } catch (error) {
    warn(
      "Failed to resolve environment type for tool narrowing; keeping the full tool surface",
      error instanceof Error ? error : new Error(String(error)),
    );
  }
  // Cache fail-open results too, with the same TTL, so a broken/slow env query
  // cannot add a probe to every hosted request.
  narrowedPluginsCache.set(envId, {
    expiresAt: Date.now() + ENV_TYPE_CACHE_TTL_MS,
    plugins: [...plugins],
  });
  return [...plugins];
}
