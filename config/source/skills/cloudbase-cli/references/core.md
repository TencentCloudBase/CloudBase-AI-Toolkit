# Core — CloudBase CLI

> Core foundation for all CloudBase CLI operations (云开发 CLI 核心基础).
> Covers authentication (incl. site selection), picking the working environment, documentation
> queries, `cloudbaserc.json`, and error diagnosis.

## When to Use

- **Any** CloudBase CLI operation (always start here)
- Authenticating with `tcb login` or selecting a target environment with `-e <envId>`
- Choosing between the domestic site and the international site
- Querying CLI docs with `tcb docs` or checking command help
- Diagnosing CLI errors via exit codes
- **First-session fallback:** CloudBase MCP tools are not in this conversation yet (not installed, or installed but session not restarted) — use `tcb login` + the matching domain command now while MCP is configured for next time (do **not** use `tcb deploy`; see guideline `tooling-fallback.md` if npm/npx is missing)

## Do NOT use for

- CloudBase SDK development (use matching SDK skills)
- CloudBase MCP server operations when MCP tools are already available (prefer MCP unless the user asked for CLI)
- Tencent Cloud console-only operations (this reference is CLI-only)

## Route elsewhere

| Task | Read |
|------|------|
| Create / modify / renew / destroy an environment, API Keys, access control, login policy, safe domains | `env.md` |
| CORS / custom domains / routes / cache / security protection (`tcb gateway …`) | `access.md` |
| Authorization policy (`tcb gateway policy`), roles, users | `permission.md` |
| auth_v4 identity providers / users / email templates, auth config sync | `auth.md` |
| `tcb config` (CLI settings, `cloudbaserc.json` sync), `tcb init --without-template` / `validate` / `self-update` | `config.md` |
| Log search | `logs.md` |
| Metric monitoring | `monitor.md` |
| Data model / PostgreSQL management (`tcb postgres`) | `schema.md` |
| Cloud functions (`tcb function` / `fn`) | `functions.md` |
| Sandbox / Agent / Integration instances | `sandbox.md` / `agent.md` / `integration.md` |

## First-session + MCP coexistence

1. If MCP is missing: install/configure it (plugin / `mcp.json` / mcporter) so the **next** session gets tools.
2. Immediately continue with CLI in **this** session: confirm the site → `tcb login` → confirm envId with the user → run the matching domain command (`functions` / `hosting` / `cloudrun` / …) and its read-back with the same `-e <envId>`. Do **not** use `tcb deploy` as a shortcut.
3. Tell the user briefly that after restart/reload, MCP becomes the preferred path.
4. Do not hard-code SecretId/SecretKey into MCP config as the default path.
5. If `npm`/`npx`/`node` are missing, stop and follow guideline `tooling-fallback.md` (“No npm/npx”) before retrying installs.

---

## Workflow 1: Authentication

### Quick Commands

```bash
tcb login                      # Interactive login (device code, recommended; has Tencent Cloud account)
tcb login --flow web           # Web authorization (same-machine only)
tcb login --cloudbase-api-key <cloudbaseApiKey> -e <envId>  # Env API Key (no Tencent Cloud account)
tcb login --apiKeyId <Id> --apiKey <Key>            # CI / Tencent Cloud SecretId+SecretKey
tcb login --apiKeyId <Id> --apiKey <Key> --token <T> # Temp token (CI, more secure)
tcb login --intl true          # Use the international site now and save it for later commands
tcb login --intl false         # Use the domestic site now and save it for later commands
tcb login -k                   # Interactive secret-key input mode (permanent key)
tcb login --endpoint <url>     # Custom device-authorization endpoint
tcb logout                     # Clear account-level credentials (account-login mode only)
```

### Site selection (国内站 / 国际站) — read this before debugging "invalid token"

`tcb` talks to **one** site at a time. A credential issued on one site does not work on the other, and
the failure looks like an auth problem rather than a site problem.

| Task | How |
|------|-----|
| Choose the site at login | `tcb login --intl true` (international) or `tcb login --intl false` (domestic). The flag takes effect for this login and writes the persistent `isIntl` setting. |
| Change the saved site without logging in | `tcb config set isIntl true` or `tcb config set isIntl false` (see `config.md`). Use credentials issued for the chosen site. |
| Supply an environment default | `TCB_IS_INTL=true` selects international when the saved setting is not true. `TCB_IS_INTL=false` does **not** override a saved `isIntl=true`. |

> ⚠️ `--cloudbase-api-key` is a CloudBase **environment** API Key; `--apiKeyId` / `--apiKey` are Tencent
> Cloud **account** credentials. Do not confuse them (see the table above).

> ⚠️ `tcb logout` clears **account-level** logins only. In **environment API Key** mode the CLI refuses it (`LOGOUT_NOT_ALLOWED`) — there is no account session to clear; remove the credential file instead (see *Where credentials are read from* below).

### Choosing a login method

| Situation | Method |
|-----------|--------|
| User has a Tencent Cloud account | Device code (`tcb login`) — default / recommended |
| Same machine + local browser OK | Web flow (`tcb login --flow web`) |
| No Tencent Cloud account; only an environment API Key | `--cloudbase-api-key` **with** `-e` / `--env-id` |
| Only an API Key, and you do not want the AI to see it | `tcb login --flow web`, then choose **Use API Key** on the authorization page (same machine only) |
| CI / automation with SecretId + SecretKey | `--apiKeyId` + `--apiKey` (+ optional `--token`) |

> Do **not** confuse `--cloudbase-api-key` (CloudBase **environment** API Key) with `--apiKeyId` / `--apiKey` (Tencent Cloud **account** credentials).

### Login Methods

**1. Device Code Authorization (default, recommended)**

Use when the user **has a Tencent Cloud account**. Typical IDE path (e.g. CodeBuddy): start chatting and complete Device login when prompted — no pre-login required.

```bash
tcb login
# Prints a device code + verification URL.
# Open URL in any browser (can be a different machine), enter code to authorize.
```

> Works in remote SSH, headless servers, WSL. Browser and CLI need **not** be on the same machine.

**2. Web Authorization (same-machine only)**

```bash
tcb login --flow web
# Opens browser on local machine; CLI receives token via local callback.
```

> ⚠️ Requires browser and CLI on the same machine. Falls back to key-based login if browser cannot open.

**3. CloudBase Environment API Key (no Tencent Cloud account)**

Use when the user **does not** have a Tencent Cloud account and only holds an environment-level API Key (e.g. issued by a partner/admin). Must specify the target envId via global `-e` / `--env-id`.

```bash
# Install CLI if needed
npm i -g @cloudbase/cli

# Environment API Key login (envId is required)
tcb login --cloudbase-api-key <cloudbaseApiKey> -e <cloudbaseEnvId>
# Equivalent long flag:
# tcb login --cloudbase-api-key <cloudbaseApiKey> --env-id <cloudbaseEnvId>
```

> 💡 API Keys can be created in the [CloudBase console](https://tcb.cloud.tencent.com/dev) environment settings (when you have admin access).
>
> ⚠️ Environment API Keys grant env-scoped privileges. Never commit them to git or paste into screenshots.
> ⚠️ **Never hardcode credentials.** Prefer env vars / secrets injection when scripting.
>
> If the user already has a Tencent Cloud account, prefer Device login instead — do **not** ask them to use `--cloudbase-api-key`.

**4. CI / Non-Interactive Login (Tencent Cloud SecretId / SecretKey)**

```bash
# Permanent credentials
tcb login --apiKeyId $SECRET_ID --apiKey $SECRET_KEY

# Temporary token (shorter TTL, more secure for CI)
tcb login --apiKeyId $TMP_SECRET_ID --apiKey $TMP_SECRET_KEY --token $SESSION_TOKEN
```

> ⚠️ **Never hardcode credentials.** Always inject via environment variables.
> 不要把密钥硬编码在命令里，通过环境变量注入。
>
> This is **not** the same as `--cloudbase-api-key`. Use SecretId/SecretKey for CI with a Tencent Cloud account/sub-account.

### Checking Login Status

```bash
tcb login
# If already logged in: prints "您已登录，无需再次登录！" and exits.
```

> ⚠️ Do **not** use `tcb env list` to check login status — sub-accounts may lack list permissions, causing misleading errors.

### Sub-account Policies (子账号策略)

Sub-accounts need these CAM policies to use the CLI:

| Policy | Purpose |
|--------|---------|
| `QcloudAccessForTCBRole` | TCB access to cloud resources |
| `QcloudAccessForTCBRoleInAccessCloudBaseRun` | TCB access to VPC/CVM for CloudRun |
| `QcloudCamReadOnlyAccess` | Required for web/device code login; without it, only API key login works |

> ⚠️ If sub-account device/web login fails, grant `QcloudCamReadOnlyAccess` or switch to `--apiKeyId / --apiKey`.

### Auth Troubleshooting

| Issue | Solution |
|-------|----------|
| `Not logged in` | Run `tcb login` |
| Cannot open browser / browser loop | Use default device code flow (no `--flow` flag) |
| No Tencent Cloud account; only env API Key | `tcb login --cloudbase-api-key <key> -e <envId>` |
| `--cloudbase-api-key` without envId | Always pass `-e` / `--env-id` (required by CLI) |
| Device code not working in CI | Use `--apiKeyId / --apiKey` credential login |
| Sub-account web/device login fails | Grant `QcloudCamReadOnlyAccess`, or use key login |
| Permission denied on resources | Check sub-account CAM policies for the specific TCB resource |
| Logged in, but only one environment (or none) is visible | The project slot holds an environment credential — see *Where credentials are read from* below |
| `tcb logout` rejected with `LOGOUT_NOT_ALLOWED` | API Key mode has no account session; remove the credential file instead |

---

### Where credentials are read from

`tcb` does **not** hold a single global login. Before each call it picks one credential, in this order:

```
1. project slot   ~/.config/.cloudbase/projects/<escaped-project-root>/auth.json   — only if it holds a real credential
2. global slot    ~/.config/.cloudbase/auth.json
3. environment    CLOUDBASE_API_KEY + CLOUDBASE_ENV_ID, else TENCENTCLOUD_SECRETID / TENCENTCLOUD_SECRETKEY / TENCENTCLOUD_SESSIONTOKEN
```

1. **The slot belongs to the project root, not to the directory you happen to be in.** The root is found by walking up from `cwd` for `cloudbaserc.json` / `cloudbaserc.js` / `.cloudbaserc` / `.git`, stopping at `$HOME`; if none of them is found, `cwd` itself is the root. The slot name is that absolute path with every non-alphanumeric character replaced by `-` (over 200 chars: truncated + first 16 hex of sha256). ⇒ `cd`-ing into a subdirectory of the same repo does **not** give you a different slot.
2. **The project slot only wins when it actually holds a credential.** An empty `{}` slot — what a first run leaves behind — does **not** shadow anything; the call falls through to the global slot (verified). A slot holding an **environment API Key** does win, and then the global login is never consulted.
3. ⇒ *"I logged in with another account, but this directory still shows only one environment"* is this, **not** a missing CAM policy. Check `~/.config/.cloudbase/projects/<escaped-project-root>/auth.json` first. For a genuinely clean resolution use a directory **outside any project** (or clear that project's slot) — a new folder inside the same repo is still the same slot.

To see who the current directory is actually authenticating as (works before any product call, so the identity has not been swapped yet):

```bash
# account-level login → CAMUser / federated-user/<id>
# env API Key        → CAMUser / <uin>:TCB-CAPI-Configured-idaas-apikey
tcb api sts GetCallerIdentity --api-version 2018-08-13 --json
```

The identity can change **within one session**: calling a CloudBase product API swaps the credential to the `TCB_QcsRole` service role, which reaches only the CloudBase-owned resources and **cannot touch CAM**. So when a task also needs CAM or CloudAudit, do that part **first**, from a directory holding an account-level login.

### Environment-level credentials (API Key / `tcb login -e`)

- The bound env becomes the default target with precedence:
  **`--env-id` > `cloudbaserc.json` > credential-bound environment > `tcb env use`**.
  Non-`--json` runs print one extra line showing where the target came from.
- Explicitly passing a different `-e/--env-id` than the credential's bound env fails early with
  **`ENV_ID_MISMATCH`** (exit 3) instead of a raw `AuthFailure.UnauthorizedOperation`.
- `env list --all`, `env create`, `env modify`, `env renew`, `env delete`, `env info` and ordinary `env usage` require an account credential; an environment credential gets **`ACCOUNT_SCOPE_UNAVAILABLE`** (exit 2).
- An environment credential can use `tcb env list` to see its bound environment. For a platform environment, it can also query usage for **that environment only**: `tcb env usage --platform-id <platformId> -e <boundEnvId>`.

---

## Workflow 2: Environment Setup

### Core Principle

> 操作任何云开发资源前，必须先确认 envId。优先让用户明确告知 envId。

⚠️ **Always confirm envId before any operation** to avoid accidentally modifying production.
Ask the user to provide the envId directly — do not auto-discover.

### Login -> Environment Flow

```
tcb login
    |
Ask user: "Which environment? (please provide the envId)"
    |
User knows envId?
    +-- YES --> Use the confirmed ID via -e <envId> on the operation and its read-back
    +-- NO  --> Offer tcb env list (sub-accounts may see limited results)
                    |
                User selects --> Use that ID via -e <envId> on both commands
```

### Basic Operations

```bash
tcb env use <envId>                          # Optional: save the lowest-priority environment default
tcb env use --unset                          # Clear that default
tcb env detail -e <envId>                    # View the confirmed environment
tcb env rename <newAlias> -e <envId>          # Rename its alias after confirmation
tcb env list                                 # List environments (pagination: --limit / --offset)
tcb env list --all                           # List ALL account envs (incl. platform/CloudRun)
```

> ⚠️ `tcb env list` may return incomplete results under sub-account permissions. Use only when user explicitly asks.
> Default scope is console-visible `baas` / `weda` envs; use `--all` for the whole account (account-level credential required).

Creating, changing the package, renewing, destroying an environment, plus **API Keys / login policy /
safe domains**, are all covered in `env.md`. Do not improvise those flags here — the create-only and
modify-only flags differ and mixing them is rejected.

### Per-Command Override

```bash
tcb app deploy my-app -e <envId>  # Cloud-build and deploy this one app; does not change the default env
tcb app info my-app -e <envId>    # Verify the app in the same environment
```

### Multi-Environment Best Practices

- Use **separate envIds** for dev / staging / production — never share
- Pass the confirmed `-e <envId>` on writes, production or multi-environment operations, and their read-backs. `tcb env use` is a fallback, not a safety check.
- Before a production change, verify the target and impact using a supported preview or read-only inspection. Show the user what will change and wait for confirmation.

---

## Workflow 3: Documentation Query (tcb docs)

> **When in doubt, query first. Never guess command signatures.**
> 不确定参数时，先查，不要猜。猜错在生产环境上可能触发你不想要的操作。

### Commands

```bash
tcb docs list                    # List all top-level documentation modules
tcb docs read <module|path>      # Read module structure or specific document
tcb docs search "keyword"        # Search documents by keyword
```

### Standard Query Flow

```
tcb docs list
    |
Identify relevant module
    |
tcb docs read <moduleName>
    |
Browse document tree, find target path
    |
tcb docs read <path>             # e.g. "MySQL数据库.数据操作.字段类型"
    |
Read content --> construct command
```

Or shortcut: `tcb docs search "关键词"` --> review results --> `tcb docs read <path>`

### Decision Tree

```
User describes a task
    |
Know exact command + all flags?
    +-- NO  --> tcb docs list --> tcb docs read --> confirm flags
    +-- YES --> Destructive operation?
                    +-- YES --> Supported preview or read-only impact check; get user confirmation
                    +-- NO  --> Run against the confirmed target
```

### Query docs when

- Unsure about subcommands or flags
- A command returned an error and you don't know why
- The user mentions a feature you haven't used before
- Combining multiple flags and want to verify compatibility
- About to perform a destructive or irreversible operation

### Skip docs when

- Simple read operation you've already run this session
- User provided all parameters and you've verified the syntax

### Anti-patterns

| Anti-pattern | Do instead |
|-------------|-----------|
| Guessing a flag name | `tcb docs list` -> `tcb docs read <module>` first |
| Running a deploy to test it | Preview only if that deploy command implements a preview; otherwise inspect the target and intended changes without deploying. |
| Repeating same failed command with same flags | Re-read docs, change flags |
| Assuming v2.x flag names still work | Query docs after version upgrade |
| Jumping to `tcb docs read <path>` without listing | Start with `tcb docs list` |

### --help First Rule (MANDATORY)

**Before using ANY `tcb` command for the first time, run `<command> --help` to check:**
- Parameter names and formats
- Required vs optional parameters
- Official API doc URLs (many commands include Tencent Cloud API links)
- Examples and usage patterns

```
Unsure about usage?
    |
tcb <command> --help
    |
Help shows API doc link?
    +-- YES --> web_fetch the doc --> understand data structure --> construct correctly
    +-- NO  --> tcb docs search "<keyword>" --> construct from docs
```

> ⚠️ **Real lesson**: `tcb db nosql execute --help` shows `MgoCommandParam` structure doc link.
> Without reading it, agents construct wrong `Command` field format (should be a JSON-encoded
> string of MongoDB shell syntax, NOT a raw array). **This mistake cost 10+ minutes. Don't repeat it.**

> Ask for help on the **full command path**. CLI 3.11.0 supports `tcb docs list --help`, `tcb cloudrun traffic --help`, `tcb db nosql -h` and `tcb help env create`. If help fails on an older installation, check `tcb --version`, try `-h` or `tcb help <command path>`, then `tcb docs search "<keyword>"`. A help error alone does not establish that the command is missing.

> ⚠️ **`tcb --help` lists only the primary commands generated from the CLI registry**
> (`src/constants/command-visibility.ts`, since 3.9.5), not an enumeration of what exists. `tcb gateway`,
> `tcb postgres` (`pg`), `tcb function` (`fn`), `tcb auth`, `tcb validate`, `tcb docs` and
> `tcb sync-model-dts` are primary commands and appear there; deprecated families (`routes`,
> `domains`, `cors`, `service`, `policy`, `permission`, `user`, `run`, `framework`, `pull`) are
> `legacy` and are not listed. Commands absent from `tcb --help` are **not** automatically
> deprecated — hidden-but-supported commands include `tcb init --without-template`, `tcb new`,
> `tcb open`, `tcb rollback`, `tcb self-update`, `tcb monitor`, `tcb integration`, `tcb ai`,
> `tcb lowcode` and `tcb sandbox` (still available via `tcb help --all`).
>
> **Two different things must not be conflated:**
>
> - *Absence from `tcb --help`* says **nothing** about lifecycle. Never call a command removed/obsolete
>   because it is missing there.
> - *A `[已废弃]` / `[已下线]` / `[Retired]` prefix in the command description* is a **sufficient** signal
>   of deprecation — but its **absence is NOT proof of endorsement**. Some commands are "not recommended"
>   purely by **product decision** and carry no marker at all.
>
> Read the marker to *find* deprecation; do **not** read "no marker" as "still endorsed". The authoritative
> status list follows.

### Command lifecycle (authoritative)

Absence/presence in `tcb --help` is **not** the criterion — the table below is.

| Command | In `tcb --help` | Code marker | Status |
|---------|:---:|---|---|
| `tcb monitor` | ✗ | — | ✅ **Officially supported** (hidden) — recommend it normally |
| `tcb integration` | ✗ | — | ✅ **Officially supported** (hidden) — recommend it normally |
| `tcb init --without-template` / `new` / `open` / `rollback` / `self-update` | ✗ | — | ✅ Normal commands, hidden from first-screen help |
| `tcb ai` / `lowcode` / `sandbox` | ✗ | — | ✅ Normal, hidden from first-screen help (use `tcb help --all`) |
| `tcb validate` / `tcb docs` / `tcb sync-model-dts` | ✓ | — | ✅ Normal (primary commands) |
| `tcb postgres` (`pg`) / `tcb function` (`fn`) / `tcb auth` | ✓ | — | ✅ **Officially supported** — primary; `postgres` is PG-only, `auth` is auth_v4-only |
| `tcb env access` (`get` / `set`) | ✓ | — | ✅ Supported since 3.9.4 (enterprise/platform packages only) |
| `tcb gateway` (`domain` / `route` / `cache` / `cors` / `security` / `policy`) | ✓ | — | ✅ **Officially supported** — `domain`/`route`/`cache` since 3.10.0; `cors`/`security`/`policy` since 3.10.1 |
| `tcb routes` (list/add/edit/delete) | ✗ | `deprecated` since 3.10.0, removeIn 4.0.0 | ⚠️ Deprecated → `tcb gateway route list/add/update/delete` |
| `tcb domains` (ls/add/edit/rm + `domains cache purge/task`) | ✗ | `deprecated` since 3.10.0, removeIn 4.0.0 | ⚠️ Deprecated → `tcb gateway domain list/add/update/delete` / `tcb gateway cache purge/task` |
| `tcb cors` (list/add/rm) | ✗ | `deprecated` since 3.10.1, removeIn 4.0.0 | ⚠️ Deprecated → `tcb gateway cors list/add/delete` |
| `tcb policy` (list/get/set) | ✗ | `deprecated` since 3.10.1, removeIn 4.0.0 | ⚠️ Deprecated → `tcb gateway policy get/set/reset` |
| `tcb service` (create/delete/list/switch/auth switch/domain list/unbind) | ✗ | `deprecated` since 3.10.0, removeIn 4.0.0 | ⚠️ Deprecated → `tcb gateway route` / `tcb gateway domain` (no env-level switch; toggle per route) |
| `tcb user` (list/get/create/update/delete) | ✗ | `deprecated` since 3.11.0, removeIn 5.0.0 (legacy) | ⚠️ Deprecated — still works on auth_v2/auth_v3; auth_v4 rejects it → `tcb auth users …` |
| `tcb env login get/set` | ✓ | `deprecated` since 3.11.0, removeIn 5.0.0 | ⚠️ Deprecated — auth_v4 rejects it → `tcb config pull auth` / `tcb config update auth` |
| `tcb env login list/create/update` | ✓ | `deprecated` since 3.1.0, removeIn 4.0.0 | ⚠️ Deprecated → `tcb config pull auth` / `tcb config update auth` (auth_v2/v3 still work) |
| `tcb db pg migration *` / `tcb db pg realtime *` | ✓ | `deprecated` since 4.0.0, removeIn 5.0.0 | ⚠️ Deprecated → `tcb postgres migration *` / `tcb postgres realtime *` |
| `tcb function publish-version` / `list-function-versions` / `delete-version` | ✓ | `deprecated` since 3.11.0, removeIn 4.0.0 | ⚠️ Deprecated → `tcb function version publish/list/delete` |
| `tcb function get-route` / `config-route` | ✓ | `deprecated` since 3.11.0, removeIn 4.0.0 | ⚠️ Deprecated → `tcb function traffic get/set` |
| `tcb function get-provisioned-concurrency` / `set-provisioned-concurrency` / `delete-provisioned-concurrency` | ✓ | `deprecated` since 3.11.0, removeIn 4.0.0 | ⚠️ Deprecated → `tcb function concurrency get/set/delete` |
| `tcb permission` (get/set) | ✗ | `[已下线]` (retired since 3.5.10; deprecated removeIn 4.0.0) | ⛔ Offline — calling it only prints a migration notice → `tcb gateway policy get/set` |
| `tcb pull` | ✗ | `已废弃` / retired | ⛔ Offline since 2026-11 — only prints a migration notice, exits `1` → `tcb ai --template <name>` or clone the examples repo |
| `tcb init` without `--without-template`, and `tcb init --template <name>` | ✗ | `--template` 标 `已废弃` | ⛔ Template branch offline — exits `1` → `tcb ai --template <name>`, or `tcb init --without-template` for an empty project |
| `tcb new <appName>` with no Git URL | ✗ | — | ⛔ Built-in template branch offline — exits `1` → `tcb new <appName> <git-url>`, or `tcb ai --template <name>` |
| `tcb framework` / `tcb run` / `tcb run:deprecated` | ✗ | `deprecated` since 3.6.2, removeIn 4.0.0 | ⚠️ Deprecated, will be removed → `tcb app deploy` / `tcb cloudrun` |
| `tcb cloudfunction` / `tcb cloudrunfunction` | ✗ | legacy aliases | ⚠️ Old aliases, removed in 4.0.0 → `tcb function` |
| `tcb function config` / `tcb function log` (`fn` alias) | ✓ | `deprecated` since 3.0.0 / 3.8.7, removeIn 4.0.0 | ⚠️ Deprecated → `tcb config update fn` / `tcb logs search` |

> ⚠️ The states are distinct — do not merge them:
> **deprecated** (marked, still works, will be removed in 4.0.0) vs **offline** (retired: the command
> body does nothing) vs **not recommended** (still works, no code marker; product decision — none in
> the table currently, legacy `tcb service` is now properly deprecated).
>
> ⚠️ "Not recommended" status cannot be derived from code. If you hit a command whose status is
> unclear, **ask** rather than inferring from source or `--help`.

### --dry-run Safety Mechanism

> `--dry-run` is not a global flag. Verify that the **exact subcommand and module** implement a non-writing preview in your CLI version. Do not test support by adding the flag to a write.

For a destructive change, use the supported preview, or inspect the target and impact with read-only commands if there is no preview. Show the user the affected environment and resources; wait for explicit confirmation before writing.

| Area | Examples with a `--dry-run` mode |
|------|----------------------------------|
| Deletes | `agent delete`, `app delete`, `cloudrun delete`, `env delete`, `function delete`, `hosting delete`, `storage rm` |
| HTTP gateway | `gateway domain add/update/delete`, `gateway route add/update/delete`, `gateway cache set`, `gateway cors add/delete`, `gateway security set` (deprecated equivalents: `domains edit/rm`, `cors rm`, `routes delete`) |
| PostgreSQL | `postgres migration fetch/up/repair`, `postgres backup restore`, `postgres instance resize`, `postgres pgdoc enable` (deprecated aliases: `db pg migration fetch/up/repair`) |
| Config | `config update auth` reads cloud auth state to preview changes but does not write them. |
| Other | `tcb deploy` (plan for resources declared in `cloudbaserc.json`; no build), `cloudrun run` (validate code loads, do not start the service) |

```bash
tcb function delete my-function -e <envId> --dry-run  # Preview which function would be removed
tcb storage rm "temp/**" -e <envId> --dry-run         # Preview matched files in non-PG storage
tcb env delete -e <envId> --dry-run                   # Preview environment destruction
tcb postgres migration up -e <envId> --dry-run        # Preview pending migrations
tcb postgres pgdoc enable -e <envId> --dry-run
tcb cloudrun delete --service-name my-service -e <envId> --dry-run
```

**Config trap (CLI 3.11.0):** `config update fn` and `config update integration` accept `--dry-run` but ignore it and can write to the cloud. Do not use either as a preview. For functions, run `tcb config diff fn <name> -e <envId>`. For integrations, compare `tcb integration get <keyId> -e <envId>` with the intended local configuration; secret values in the response are masked.

**Deploy trap:** `tcb function deploy`, `tcb app deploy` and `tcb hosting deploy` have no deploy preview. Inspect the local inputs and the existing target first (e.g. `tcb app list -e <envId>`). The top-level `tcb deploy --dry-run` plans a **different**, declarative deployment; it is not a preview or shorthand for a single-app cloud build.

---

## cloudbaserc.json Quick Reference

> Project config file in project root. Defines environment, functions, servers, and app settings.

### File Location

```
project-root/
+-- cloudbaserc.json          <-- Default
+-- .cloudbaserc.json         <-- Alternative (hidden)
+-- custom-config.json        <-- Use with --config-file flag
```

```bash
tcb app deploy my-app --config-file config/staging.json -e <stagingEnvId>
```

### Root Structure (`ICloudBaseConfig`)

```json
{
  "envId": "env-xxxxx",
  "functionRoot": "functions",
  "functions": [],
  "servers": [],
  "app": {}
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `envId` | string | **Yes** | CloudBase environment ID (`env-` prefix). Override with `--env-id` |
| `functionRoot` | string | No | Base directory for cloud functions. Default: `"functions"` |
| `functions` | array | No | Cloud function configs (see below) |
| `servers` | array | No | CloudRun service configs (see below) |
| `app` | object | No | Web app hosting config (see below) |

### `functions` Array — Essential Fields

Each entry is an `ICloudFunction`:

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `name` | string | (required) | Function name, unique in env |
| `handler` | string | — | Entry point, e.g. `"index.main"` |
| `runtime` | string | Backend-specific | For Node.js defaults and supported runtimes, see `functions.md` |
| `timeout` | number | `3` | Seconds; limits depend on the function type |
| `memorySize` | number | SCF: `256`; CBF: `1024` | Memory in MB; validate against the target backend |
| `type` | string | `"Event"` | `"Event"` (background) or `"HTTP"` (web-accessible) |
| `envVariables` | object | `{}` | Runtime env vars (`process.env.*` / `os.environ[]`) |
| `triggers` | array | `[]` | Timer, COS, API Gateway triggers |
| `installDependency` | boolean | `true` | Auto-install deps before deploy |
| `vpc` | object | — | `{ vpcId, subnetId }` for VPC access |
| `dir` | string | `functionRoot/name` | Custom code directory |
| `ignore` | string[] | `[]` | Glob patterns to exclude from deploy |

> ⚠️ For sensitive values, use `tcb secrets` instead of `envVariables`.

**Minimal function example:**

```json
{
  "functions": [{
    "name": "my-function",
    "handler": "index.main",
    "runtime": "Nodejs18.15",
    "timeout": 30,
    "envVariables": { "NODE_ENV": "production" }
  }]
}
```

> For full function config (triggers, image deployment, concurrency, WebSocket, VPC) see `tcb-functions` skill.

### `servers` Array

```json
{
  "servers": [
    { "type": "node", "name": "api-service", "path": "services/api" }
  ]
}
```

> Only `"node"` type currently supported. For full CloudRun config see `tcb-cloudrun` skill.

### `app` Object — `ICloudAppConfig`

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `serviceName` | string | (required) | Service name, unique in env, used in URLs |
| `framework` | string | auto-detected | `react`, `vue`, `nextjs`, `nuxt`, `static`, etc. |
| `root` | string | `"."` | App code directory (relative to project root) |
| `installCommand` | string | framework-dependent | Empty string `""` = skip |
| `buildCommand` | string | framework-dependent | Empty string `""` = skip build |
| `outputDir` | string | `"dist"` | Build output dir. For static hosting: `"./"` |
| `deployPath` | string | `/<serviceName>` | URL path. Only non-default values are saved to config |
| `envVariables` | object | `{}` | Build-time environment variables |
| `ignore` | string[] | `[]` | Files/dirs to exclude from deploy |

**Minimal app example:**

```json
{
  "app": {
    "serviceName": "web-app",
    "framework": "react",
    "buildCommand": "npm run build",
    "outputDir": "dist"
  }
}
```

### Selecting the target in CI/CD

For environment-scoped commands, `-e/--env-id` takes precedence over `cloudbaserc.json`, then the credential-bound environment, then the `tcb env use` fallback. An environment credential cannot target a different environment.

`TCB_ENV_ID` and `TCB_FRAMEWORK` are not global CLI overrides. Pass the confirmed values explicitly, using options supported by the chosen command:

```bash
tcb app deploy my-app -e "${ENV_ID:?set the confirmed envId}" --framework vue
tcb app info my-app -e "$ENV_ID" --json
```

### Config Best Practices

- **Commit** `cloudbaserc.json` to git for team consistency; **never** add secrets
- Use separate config files per environment (`cloudbaserc.production.json`)
- Add `cloudbaserc.*.json` to `.gitignore`
- Validate the local project config with `tcb validate --config-file cloudbaserc.json --json`; inspect a deployed app separately with `tcb app info <serviceName> -e <envId> --json`.

---

## Error Diagnosis (Exit Codes)

CloudBase CLI uses structured exit codes for CI/CD and agent error handling.

| Code | Meaning | Typical Scenario | Recovery |
|------|---------|-----------------|----------|
| 0 | Success | — | — |
| 1 | General error | Uncategorized exception | Check message, investigate |
| 2 | Auth failed | Not logged in, token expired | `tcb login` |
| 3 | Invalid input | Missing/malformed params | Check `--help`, fix params |
| 4 | Resource not found | Wrong envId, missing function/collection | Verify the target with `tcb env detail -e <envId>`, then the resource (e.g. `tcb function list -e <envId>`) |
| 5 | Cloud API error | Network timeout, SDK error | Retry with backoff |
| 6 | Local file error | `cloudbaserc.json` missing/corrupt | Check config, `tcb init --without-template` |
| 7 | Service not enabled | Product not activated for the account (CloudBase, log service, static hosting) | Enable it in the console — retrying or changing params won't help |

> ℹ️ The retired template commands (`tcb pull`, `tcb init` without `--without-template`,
> `tcb new <appName>` without a Git URL) exit `1` with `code: COMMAND_DEPRECATED` in `--json`.
> Exit `1` alone cannot tell them apart from a generic error — read the `code` field before
> deciding whether a retry makes sense (for these it never does).

### Response-level errors (not exit codes)

Exit codes classify the CLI's own outcome. The response body tells you **where** the call died:

| Response shape | Meaning | Example |
|----------------|---------|---------|
| Structured body with `errorCode` + a real `RequestId` | Reached the service; the service refused it | `AuthFailure.UnauthorizedOperation` |
| `invalid token`, an HTML fallback page, or `RequestId: "0"` | Rejected by an **edge layer** before reaching the service | credential from the wrong site, or an empty/stale slot |

Do not read the second shape as a permission problem — no CAM policy fixes it. Check the credential itself (right site, right directory slot, not expired) instead.

### Agent Error Handling Strategy

1. **Read exit code** (`$?`) to categorize
2. **Parse error message** for details (envId, param name, etc.)
3. **Targeted recovery:**
   - Code 2 -> `tcb login`
   - Code 3 -> Fix params (check docs, ask user)
   - Code 4 -> Verify resource exists
   - Code 5 -> Retry with exponential backoff
   - Code 6 -> Check/repair config
4. **Escalate to user** if recovery fails after 2-3 attempts

### CI/CD Script Pattern

```bash
# After confirming the environment and deployment with the user:
: "${ENV_ID:?set the confirmed envId}"
tcb function deploy my-function -e "$ENV_ID" || {
  code=$?
  case $code in
    2) echo "Check the CI credential and site" >&2 ;;
    5) echo "Cloud API error; check deployment state before retrying" >&2 ;;
    *) echo "Deploy failed (code $code)" >&2 ;;
  esac
  exit "$code"
}
tcb function detail my-function -e "$ENV_ID" --json
```

> ⚠️ `tcb help exit-codes` no longer exists in current CLI versions (`exit-codes is not a valid command`).
> Treat the table above as the authoritative mapping — it matches the CLI's structured exit codes
> (0 success, 1 generic, 2 auth, 3 invalid input, 4 not found, 5 cloud API, 6 local file/config).

---

## Self-Check

> 每次 CLI 操作前的核心检查清单

### Environment Setup
- [ ] Checked `tcb --version`; the examples here target CLI 3.11.0
- [ ] Confirmed the site and completed `tcb login` with credentials for that site
- [ ] Target envId confirmed with user; writes, production/multi-env operations and read-backs explicitly use that same `-e <envId>`

### Before Any Command
- [ ] Run `<command> --help` for any new command
- [ ] Check API doc links in help output (use `web_fetch` if available)
- [ ] Verify parameter names/formats match help

### Destructive Operations
- [ ] Checked whether this specific subcommand/module implements a non-writing preview
- [ ] Used that preview if supported; otherwise verified the target and impact with read-only commands
- [ ] Showed the affected environment and resources and received explicit confirmation before writing
- [ ] Verified the result in the same environment

### Error Handling
- [ ] Check exit code (`$?`)
- [ ] Apply targeted recovery per exit code table above
- [ ] Escalate to user after 2-3 failed attempts

### Common Global Flags

```bash
-e, --env-id <envId>     # Temporarily override env (does not change `env use` setting)
-r, --region <region>    # Specify the environment region
--cwd <path>             # Project directory: config search base, and base for relative paths, `.env` and credentials
--workdir <path>         # Alias of --cwd
--mode <mode>            # Which `.env` file set to load
--config-file <path>     # Use a specific cloudbaserc file (resolved from the run cwd, NOT from --cwd)
--verbose                # Verbose logging (add when debugging)
--json                   # Machine-readable output (per command)
--yes                    # Skip confirmation prompts (CI)
--version                # Print tcb version
```
