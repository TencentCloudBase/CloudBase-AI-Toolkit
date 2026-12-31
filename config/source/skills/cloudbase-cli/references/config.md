# Config & Project — CloudBase CLI

`tcb config` is **two different things** — know which half you are in:

| Half | Subcommands | Operates on |
|------|-------------|-------------|
| **CLI local settings** | `config get / set / list / delete` | The CLI's own local store (site, language) |
| **Project config sync** | `config init / pull / diff / update` | `cloudbaserc.json` ↔ the cloud (`fn`, `integration`, `auth`) |

Plus the project / tooling bootstrap commands: `init --without-template`, `new`, `open`, `validate`,
`self-update`, `rollback`, and the **`tcb ai` setup wizard**. (`pull` and the template branch of
`init` / `new` are retired — see Workflow 3.)

## When to Use

- Switching the CLI between the **domestic site and the international site** persistently
- Changing the CLI language
- Generating / pulling / pushing `cloudbaserc.json` instead of hand-writing it
- Diffing local config against what is actually deployed
- Bootstrapping a new project from a template
- Validating that a project matches CloudBase application standards
- Upgrading the CLI itself

## Do NOT use for

- `cloudbaserc.json` field-by-field reference → `core.md`
- Function config fields (timeout / memory / runtime) → `functions.md`
- Data model definitions and DB migrations → `schema.md`
- Integration instance lifecycle → `integration.md`

---

## Workflow 1: CLI local settings (`config get/set/list/delete`)

This half touches the CLI's **local store only** — no envId, no auth needed.

```bash
tcb config list
tcb config list --json

tcb config get isIntl
tcb config set isIntl true          # switch to the international site
tcb config set lang en
tcb config delete isIntl            # fall back to env var / default
```

Only two keys exist:

| Key | Type | Meaning | Env var fallback |
|-----|------|---------|------------------|
| `isIntl` | boolean | Whether to use the international site | `TCB_IS_INTL` |
| `lang` | string | Language: `zh` (中文) / `en` (English) | `TCB_LANG` |

Resolution order for `get`: local store → env var → default.

> ⚠️ **Site confusion is the #1 cause of "invalid token" / "env not found".** `isIntl` decides which
> site the CLI talks to. A credential issued on one site does not work on the other.
> `tcb login --intl true` / `--intl false` selects the site for this login **and saves `isIntl` for
> subsequent commands**. To change it without logging in, use `tcb config set isIntl true` or
> `tcb config set isIntl false`. Check `tcb config get isIntl` against the target environment's site.

---

## Workflow 2: `cloudbaserc.json` sync (`config init/pull/diff/update`)

Supported modules: **`fn`** (云函数), **`integration`** (集成) and **`auth`** (鉴权配置, **auth_v4 envs only**).
`auth` has its own reference — see `auth.md` for the full auth sync workflow and flags.

### Initialize a template

```bash
tcb config init                              # common all-in-one template + directory skeleton
tcb config init --no-directory               # config file only, no skeleton
tcb config init fn myFunc                    # function module config
tcb config init integration stripe-test      # positional = integration name (keyId auto-generated)
tcb config init integration stripe-test --type stripe-pay
tcb config init integration stripe-test --keyid stripe-test-a1b2  # explicit keyId (immutable)
tcb config init auth                         # auth_v4 auth section template
tcb config init -o ./config/cloudbaserc.json # custom output path
```

### Pull cloud state into the config file

```bash
tcb config pull fn                           # pull function config
tcb config pull fn myFunc workFn             # only the listed functions (comma-separated also works)
tcb config pull fn --all
tcb config pull integration key-xxx
tcb config pull fn --stdout                  # print instead of writing the file
tcb config pull fn -o cloudbaserc.json
tcb config pull fn --dir ./functions         # infer config when the function does not exist in the cloud
tcb config pull fn --code-secret <secret>    # for code-encrypted functions

# auth_v4 config sync
tcb config pull auth                         # pull auth.config + auth.providers
tcb config pull auth --stdout                # print JSON instead of writing
tcb config pull auth --export-templates      # export email templates to templates/<type>.html + @./templates/... refs
```

### Diff local vs cloud

```bash
tcb config diff fn                           # function diff
tcb config diff fn myFunc
tcb config diff fn --all
tcb config diff auth                         # auth diff (auth_v4 envs)
tcb config diff auth --exit-code             # exit code 2 when differences exist
```

> ⚠️ `config diff` supports **`fn` and `auth` only**. `pull` / `update` / `init` also accept
> `integration`. Do not assume `diff integration` works.
>
> ℹ️ `config diff auth` compares `auth.config` and (when declared) `auth.providers`; if
> `auth.providers` is absent from `cloudbaserc.json` it only compares `auth.config` and reports
> `providersCompared: false` in JSON.

### Push the config file to the cloud

> ⚠️ In CLI 3.11.0, `config update fn` and `config update integration` **accept `--dry-run` but can still write to the cloud**. Do not use it to preview either module.
> - Functions: run `tcb config diff fn <name> -e <envId>`; review command-line overrides separately.
> - Existing integrations: compare `tcb integration get <keyId> -e <envId> --json` with the local entry (sensitive fields are masked).
>
> Show the changes and get confirmation before updating.

```bash
tcb config update fn myFunc                  # push one function's config (no code upload)
tcb config update fn myFunc --timeout 30 --memory 512
tcb config update fn --all
tcb config update integration key-xxx

# auth_v4 config sync (see auth.md)
tcb config update auth --dry-run             # reads cloud auth state to build the preview; no cloud writes
tcb config update auth --yes                 # push auth.config (+ auth.providers)
tcb config update auth --prune --yes         # also delete extra cloud identity providers
tcb config update auth --custom-oauth-enabled true --yes
tcb config update auth --external-email-enabled false --external-phone-enabled true --yes
tcb config update auth --disable-signup false --mailer-autoconfirm false --yes
```

`config update fn` per-field overrides: `--timeout <seconds>`, `--memory <MB>`, `--runtime <runtime>`,
`--handler <handler>`, `--vpc <vpcId/subnetId>`.

`config update auth` boolean overrides: `--custom-oauth-enabled`, `--disable-signup`,
`--external-anonymous-users-enabled`, `--external-email-enabled`, `--external-phone-enabled`,
`--security-manual-linking-enabled`, `--mailer-autoconfirm`; plus `--prune`, `--dry-run`;
`--prune` requires `auth.providers` to be declared (use `[]` to clear all). Non-interactive writes
need `--yes`; a dry run does not.

> ⚠️ `tcb function config update <name>` (legacy `tcb fn config update`) is deprecated — this is its replacement. See `functions.md`.

---

## Workflow 3: Scaffold a project

```bash
# Initialize the current directory as a project (no template download)
tcb init --without-template

# Example code: clone the examples repo, then cd into the matching directory
git clone --depth 1 https://github.com/TencentCloudBase/awesome-cloudbase-examples

# Templates are delivered by `tcb ai` now, not by pull/init/new.
# Run the wizard once (AI tool + MCP + Skills config), then you can drop a
# built-in template into the current project:
tcb ai --setup
tcb ai --template vue        # miniprogram | react | vue | uniapp | rules
```

> ⛔ **Old template commands retired (2026-11).** `tcb pull`, `tcb init` without `--without-template`
> (including `--template <name>`), and `tcb new <appName>` without a Git URL only print a migration
> notice and exit with code `1`. They cannot succeed — do not suggest them, and do not report them as
> broken: template distribution was consolidated into the examples repo and `tcb ai`. `tcb ai
> --template <name>` is **still supported** and downloads the same built-in templates; it runs the AI
> setup wizard first if the toolkit is not configured yet.

| Built-in template | Example repo directory (if you want the plain code) |
| --- | --- |
| `miniprogram` | `miniprogram/cloudbase-miniprogram-template` |
| `react` | `web/cloudbase-react-template` |
| `vue` | `web/cloudbase-vue-template` |
| `uniapp` | `universal/cloudbase-uniapp-template` |

> ℹ️ `tcb init --without-template` and `tcb new` are implemented but **not listed in `tcb --help`**.
> They are valid commands — do not tell the user they do not exist.

### Create a new app / open the console

```bash
# Create a new CloudBase app by cloning a Git repo (a bare built-in template name is retired)
tcb new my-app https://github.com/user/repo
tcb new my-app https://github.com/user/repo --clone    # clone the whole repo, not just the template

# Open the CloudBase console / docs in the browser
tcb open
tcb open <link>          # a specific console or doc link
```

> ℹ️ `tcb new` differs from `tcb init --without-template`: `init` initializes the **current**
> directory, `new` creates a **new** one by cloning a repo. `tcb open` is a convenience wrapper —
> headless/CI environments have no browser, so do not use it there.

---

## Workflow 4: Validate a project

```bash
tcb validate
tcb validate --json
tcb validate --mode dev                  # validate a specific mode (applies envOverrides)
tcb validate --config-file /path/to/cloudbaserc.json
```

Checks whether the project meets CloudBase application standards (config shape, structure, required
fields). Run it before a first deploy of an unfamiliar project.

> ℹ️ `validate` is **local-only**: it needs no login and no envId (`withoutAuth: true`, `localOnly: true`),
> and has **no command-specific flags** — only the global `--mode`, `--config-file` and `--cwd`.
> It exits **1** when validation fails (`[FAIL] 项目校验失败`), 0 when it passes.
> Since 3.11.0 it accepts CBF 4096 MB memory and WS 7200-second timeouts; validation contracts emit
> warnings and pass through backend error codes/docs instead of failing client-side.

---

## Workflow 5: Upgrade the CLI

```bash
tcb self-update
tcb self-update --target-version <x.y.z>   # pin a version (NOT --version!)
tcb self-update --channel beta             # stable (default) | beta
tcb self-update --download-base <url>      # override the download base
tcb rollback                               # roll back to the previous CLI version
tcb --version                              # confirm the version afterwards
```

`self-update` flags: `--target-version`, `--channel`, `--download-base`, `--json`. `rollback` takes `--json` only.

> ⚠️ **`tcb self-update --version` is a trap** — `--version` is the *global* "print the CLI version"
> flag, so it prints the version and does nothing else. Use `--target-version` to pin.

> ⚠️ Prefer asking the user before running `self-update` in a shared/CI environment — it replaces the
> installed CLI. In CI pin the version explicitly instead.

> ℹ️ `self-update` / `rollback` only apply to the **standalone binary distribution**. If the CLI was
> installed through npm (`npm i -g @cloudbase/cli`), upgrade through the package manager instead.

---

## Workflow 6: Configure AI tools / MCP / Skills (`tcb ai`)

`tcb ai` is the CloudBase AI Toolkit entry point — it launches an AI coding tool and writes the
MCP + Skills configuration for it.

```bash
tcb ai                                  # launch / configure interactively
tcb ai -a claude                        # launch a specific agent
tcb ai --setup                          # run the MCP/Skills configuration wizard
tcb ai --setup --scope project          # write config into the current project
tcb ai --setup --scope global           # write config into the user home directory
tcb ai --setup --scope custom --dir <path>
tcb ai --config                         # show the current configuration
tcb ai --reset                          # reset it
```

| Flag | Meaning |
|------|---------|
| `-a, --agent <agent>` | Which AI tool to launch/configure |
| `--template <template>` | Template type |
| `--setup` | Run the MCP + Skills configuration wizard |
| `--scope <project\|global\|custom>` | Where the config is written (used with `--setup`) |
| `--dir <path>` | Target dir — **required** when `--scope custom` |
| `--config` | Print the current configuration |
| `--reset` | Reset the configuration |

> ⚠️ Writing MCP/Skills config modifies the user's IDE/tool setup. `--scope global` touches the user's
> home directory — confirm the scope and directory with the user before running it.
>
> ℹ️ `tcb ai` is hidden from default `tcb --help`, but appears in `tcb help --all`.

---

## Command Quick Reference

```bash
tcb config list                                  # dump all CLI local settings
tcb config get <key>                             # isIntl | lang
tcb config set <key> <value>
tcb config delete <key>

tcb config init [module] [keyId|name]           # write cloudbaserc.json template (+ skeleton)
tcb config pull <module> [keyId...]             # cloud -> local config file (fn / integration / auth)
tcb config diff <module> [name]                 # local vs cloud (fn / auth; --exit-code = 2 on diff)
tcb config update <module> [keyId]              # local config file -> cloud (fn / integration / auth)

tcb init --without-template                      # initialize the CURRENT directory (no template)
tcb new <appName> <git-url> [--clone]            # create a NEW app by cloning a repo
tcb open [link]                                  # open the console / a doc link in a browser
tcb validate                                     # project standards check
tcb ai [--setup] [--scope project|global|custom] # configure AI tool + MCP + Skills
tcb self-update [--target-version <v>] [--channel stable|beta]
tcb rollback                                     # revert the standalone CLI one version
```

**Common flags:** `-o/--output <path>`, `-s/--source <t>`, `-f/--force`, `--stdout`, `--all`, `--json`, `--yes`, `--mode`, `--config-file`, `--cwd <path>` / `--workdir <path>` (project directory: config search root and base for relative paths / `.env` / credentials).

---

## Common Errors

| Error | Cause | Fix |
|-------|-------|-----|
| `invalid token` / env not found | CLI pointed at the wrong site | Check `tcb config get isIntl`; align with the env's site |
| "未知的配置项" | `config get/set` only accepts `isIntl` / `lang` | Do not pass `cloudbaserc.json` keys here |
| `config diff integration` not supported | `diff` is `fn` / `auth` only | Compare the local entry with `tcb integration get <keyId> -e <envId> --json` |
| `config diff auth` fails with "auth_v4 only" | Env is auth_v2/auth_v3 | Use legacy `tcb env login get` / `set` (deprecated) instead |
| `config update auth --prune` rejected | `auth.providers` not declared in `cloudbaserc.json` | Declare `auth.providers` (use `[]` to clear all) or drop `--prune` |
| Config pushed but function unchanged | `config update` only pushes config, not code | Use `tcb function code update` / `tcb function deploy` for code |
| `tcb pull` / `tcb init` exit `1` with `已下线` | Old template commands retired in 2026-11 | `tcb ai --template <name>` for a built-in template, or clone the examples repo |
| "not a valid command" for `init --without-template` / `ai` / `new` | These are hidden from `tcb --help` | They are valid — the help list is incomplete |
| `validate` exits 1 | Project config has validation errors | Read the printed errors/warnings and fix the config |
| `self-update --version` printed a version and did nothing | `--version` is the global "print version" flag | Use `--target-version <x.y.z>` to pin |
| `--dir` rejected | `--dir` needs `--scope custom` | Pass `tcb ai --setup --scope custom --dir <path>` |

---

## Self-Check

- [ ] Did I use the right half of `tcb config` (local settings vs project sync)?
- [ ] For site changes: is `isIntl` consistent with the target envId's site?
- [ ] Before a config update, reviewed the function/auth diff or compared the existing integration by keyId?
- [ ] For `config * auth`: confirmed the env is auth_v4 (see `auth.md`) and passed `--yes` for non-interactive writes?
- [ ] For `validate`: remembered it is local-only and exits 1 on failure?
- [ ] Did I avoid the retired `tcb pull` / `tcb init <template>` / `tcb new <appName>` and point the user to `tcb ai --template <name>` or the examples repo instead?
- [ ] For `self-update`: got user approval (or pinned a version in CI instead)?
