import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, relative, resolve } from "node:path";

const PROJECT_ROOT_ENV_KEYS = [
  "WORKSPACE_FOLDER_PATHS",
  "PROJECT_ROOT",
  // Host-injected workspace directories (CodeBuddy / WorkBuddy / Claude Code).
  // process.cwd() alone drops a workspace the host already told us about.
  "CODEBUDDY_PROJECT_DIR",
  "CLAUDE_PROJECT_DIR",
  "GITHUB_WORKSPACE",
  "CI_PROJECT_DIR",
  "BUILD_SOURCESDIRECTORY",
] as const;

/** JSON shape of `.cloudbase/project.json`. */
export interface ProjectConfig {
  site?: string;
  region?: string;
  envId?: string;
  /** Output language (zh/en), persisted next to site/region. */
  lang?: string;
}

/** Thrown when the resolved directory is a host config root, not a project. */
export class ProjectRootError extends Error {
  readonly dir: string;

  constructor(dir: string) {
    super("setup.projectRoot.hostConfigDir");
    this.name = "ProjectRootError";
    this.dir = dir;
  }
}

function firstPathSegment(value: string): string | undefined {
  return value
    .split(delimiter)
    .map((segment) => segment.trim())
    .find((segment) => segment.length > 0);
}

function isUnderHostConfig(candidate: string): boolean {
  const hostRoot = resolve(homedir(), ".dsh");
  const resolved = resolve(candidate);
  const rel = relative(hostRoot, resolved);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Project directory for reads and writes.
 *
 * Explicit path, then host-injected workspace env vars, then process.cwd().
 * A result under ~/.dsh is refused so tools do not treat the host profile as a project.
 */
export function resolveProjectRoot(explicit?: string): string {
  const trimmed = explicit?.trim();
  let chosen: string;
  if (trimmed) {
    chosen = resolve(trimmed);
  } else {
    let fromEnv: string | undefined;
    for (const key of PROJECT_ROOT_ENV_KEYS) {
      const raw = process.env[key];
      if (!raw?.trim()) continue;
      const first = firstPathSegment(raw);
      if (first) {
        fromEnv = resolve(first);
        break;
      }
    }
    chosen = fromEnv ?? resolve(process.cwd());
  }
  if (isUnderHostConfig(chosen)) {
    throw new ProjectRootError(chosen);
  }
  return chosen;
}

export function projectRootForConfig(cwd?: string): string | undefined {
  try {
    return resolveProjectRoot(cwd);
  } catch (error) {
    if (error instanceof ProjectRootError) return undefined;
    throw error;
  }
}

/**
 * Read `.cloudbase/project.json`.
 *
 * Missing files and parse errors return undefined and never throw.
 * This module does not import i18n, so language resolution can call it
 * without a cycle through translated project-root errors.
 */
export function readProjectConfig(cwd?: string): ProjectConfig | undefined {
  try {
    const projectRoot = projectRootForConfig(cwd);
    if (!projectRoot) return undefined;
    const configPath = join(projectRoot, ".cloudbase", "project.json");
    if (!existsSync(configPath)) {
      return undefined;
    }
    const raw = readFileSync(configPath, "utf-8");
    const parsed = JSON.parse(raw) as ProjectConfig;
    if (!parsed || typeof parsed !== "object") {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}
