#!/usr/bin/env bash
# on-file-change.sh — Claude Code / OpenClaw / CodeBuddy / Codex PostToolUse hook
#
# Reads the hook event payload from stdin (JSON). Restarts the daemonized
# Vite dev server iff an edited file is one Vite HMR cannot handle (config
# files, tsconfig, .env, package.json).
#
# Constraints:
#   - exit fast (one Node start, no jq)
#   - debounce: 1.5s lockfile so a rapid burst of edits restart only once
#   - background restart so the hook returns immediately
#   - exit code is always 0 — never block the user's tool call

set -u

# Read hook payload from stdin.
PAYLOAD="$(cat)"

# --- Parse the payload with Node --------------------------------------------
# jq is not guaranteed on Windows Git Bash, and this hook already runs under
# Node (hooks.json invokes run-bash-hook.mjs with it), so Node is the one
# dependency we can rely on. It prints: cwd, Date.now(), then one edited path
# per line.
PARSED="$(printf '%s' "$PAYLOAD" | node -e '
  let raw = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => { raw += chunk; });
  process.stdin.on("end", () => {
    let payload = {};
    try { payload = JSON.parse(raw || "{}"); } catch { process.exit(0); }

    const input = payload.tool_input || {};
    // Windows hosts report backslash paths; normalize so basename/case below
    // behave the same on every platform.
    const push = (value, into) => {
      if (typeof value !== "string") return;
      const path = value.trim().replaceAll("\\", "/");
      if (path) into.push(path);
    };

    const paths = [];
    push(input.file_path, paths);
    push(input.path, paths);

    // Codex apply_patch carries the patch text in tool_input.command; the
    // edited files are the "*** <Verb> File:" headers inside it.
    const command = Array.isArray(input.command) ? input.command.join("\n") : input.command;
    if (typeof command === "string") {
      for (const match of command.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)) push(match[1], paths);
      for (const match of command.matchAll(/^\*\*\* Move to: (.+)$/gm)) push(match[1], paths);
    }

    process.stdout.write([String(payload.cwd || ""), String(Date.now()), ...paths].join("\n"));
  });
' 2>/dev/null || true)"

[ -z "$PARSED" ] && exit 0

CWD="$(printf '%s\n' "$PARSED" | sed -n '1p')"
NOW="$(printf '%s\n' "$PARSED" | sed -n '2p')"
CANDIDATES="$(printf '%s\n' "$PARSED" | sed -n '3,$p')"

[ -z "$CANDIDATES" ] && exit 0

# --- Decide if any edited file warrants a dev-server restart -----------------
# Vite HMR handles src/*.tsx / *.css / public/* etc. We only restart for
# changes Vite cannot hot-swap.
FILE_PATH=""
while IFS= read -r candidate; do
  [ -n "$candidate" ] || continue
  case "$(basename "$candidate")" in
    package.json | tsconfig.json | tsconfig.*.json) FILE_PATH="$candidate"; break ;;
    vite.config.* | tailwind.config.* | postcss.config.*) FILE_PATH="$candidate"; break ;;
    .env | .env.* ) FILE_PATH="$candidate"; break ;;
  esac
  case "$candidate" in
    */vite.config.* | */tailwind.config.* | */postcss.config.*) FILE_PATH="$candidate"; break ;;
    */.env | */.env.*) FILE_PATH="$candidate"; break ;;
  esac
done <<EOF
$CANDIDATES
EOF

[ -n "$FILE_PATH" ] || exit 0

# --- Resolve target cwd (where preview.json lives) --------------------------
TARGET_CWD="${CWD:-$(dirname "$FILE_PATH")}"

find_preview_root() {
  local d="$1" parent
  while [ "$d" != "/" ] && [ -n "$d" ]; do
    if [ -f "$d/.cloudbase-sites/preview.json" ]; then
      printf '%s' "$d"
      return 0
    fi
    # Git Bash returns the drive prefix itself at a Windows root. Relative
    # paths also stop making progress at "." when the host omits cwd.
    parent="$(dirname -- "$d")" || return 1
    [ "$parent" != "$d" ] || return 1
    d="$parent"
  done
  return 1
}

PROJECT_ROOT="$(find_preview_root "$TARGET_CWD" || true)"
[ -z "$PROJECT_ROOT" ] && exit 0

# --- Debounce: 1.5s lockfile -------------------------------------------------
LOCK="$PROJECT_ROOT/.cloudbase-sites/restart.lock"
if [ -f "$LOCK" ]; then
  LAST="$(cat "$LOCK" 2>/dev/null || echo 0)"
  case "$NOW$LAST" in *[!0-9]*) ;; *)
    DELTA=$(( NOW - LAST ))
    if [ "$DELTA" -lt 1500 ]; then
      exit 0
    fi
  ;; esac
fi
mkdir -p "$(dirname "$LOCK")"
printf '%s' "$NOW" > "$LOCK"

# --- Async restart -----------------------------------------------------------
SITES_BIN="$(command -v cloudbase-sites || true)"
if [ -z "$SITES_BIN" ]; then
  HOOK_DIR="$(cd "$(dirname "$0")" && pwd)"
  SITES_BIN="$HOOK_DIR/../bin/cloudbase-sites"
  [ -x "$SITES_BIN" ] || exit 0  # give up silently — never block the user
fi

# bin/cloudbase-sites is an extension-less script: POSIX shells run it through
# its shebang, Windows cannot. Go through Node explicitly when it is available.
NODE_BIN="$(command -v node || true)"

HOOK_LOG_DIR="$HOME/.cloudbase-sites/logs"
mkdir -p "$HOOK_LOG_DIR"
HOOK_LOG="$HOOK_LOG_DIR/hook-restart.log"
(
  cd "$PROJECT_ROOT" || exit 0
  printf '\n[%s] restart trigger: %s\n' "$(date -Iseconds 2>/dev/null || date)" "$FILE_PATH" >> "$HOOK_LOG"
  if [ -n "$NODE_BIN" ]; then
    "$NODE_BIN" "$SITES_BIN" preview --restart >> "$HOOK_LOG" 2>&1 || true
  else
    "$SITES_BIN" preview --restart >> "$HOOK_LOG" 2>&1 || true
  fi
) </dev/null >/dev/null 2>&1 &
disown 2>/dev/null || true

exit 0
