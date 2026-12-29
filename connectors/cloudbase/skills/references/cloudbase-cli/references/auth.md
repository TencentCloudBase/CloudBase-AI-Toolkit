# Auth — CloudBase CLI

CloudBase authentication configuration for **auth_v4** environments (new-generation auth,
`AuthKind = supabase-auth`): identity providers, end users, email templates, and
`cloudbaserc.json` auth config sync (`tcb config init/pull/diff/update auth`).

## Auth version decides which commands work

| Auth version | Meaning | Commands |
|---|---|---|
| `auth_v2` | Legacy auth, non-PG environment | `tcb user *` / `tcb env login *` (legacy) |
| `auth_v3` | Legacy auth, PG environment | `tcb user *` / `tcb env login *` (legacy) |
| `auth_v4` | New-generation auth (`supabase-auth`) | **`tcb auth *` / `tcb config * auth`** |
| `unknown` | `Auth` config missing / unrecognized `AuthKind` | Rejected with `ENV_TYPE_UNKNOWN` (exit 5) |

- On `auth_v2` / `auth_v3`, the auth_v4 guard returns `CAPABILITY_UNAVAILABLE` (exit 3);
  an unrecognized version returns `ENV_TYPE_UNKNOWN` (exit 5). Neither proceeds to the auth operation.
- Legacy commands have the reverse guard (`assertLegacyCommandAllowed`): on **auth_v4**, `tcb user *`
  and `tcb env login *` are rejected with a pointer to `tcb auth users *` / `tcb config * auth`.
  On `auth_v2` / `auth_v3` they keep working (with a deprecation warning).
- `tcb auth *` can prompt for an environment in a TTY. For `config pull/diff/update auth`, use a
  declared config envId or explicit `-e <envId>`; do not rely on an interactive picker.

## When to Use

- Managing auth_v4 identity providers (`tcb auth providers`)
- Managing auth_v4 end users (`tcb auth users`)
- Viewing / resetting auth_v4 email templates (`tcb auth email-template`)
- Synchronizing auth config and providers between `cloudbaserc.json` and the cloud
  (`tcb config init/pull/diff/update auth`)
- Understanding where legacy `tcb user` / `tcb env login` went

## Do NOT use for

- Legacy auth_v2 / auth_v3 user management and login policy → `tcb user *` / `tcb env login *`
  (see `permission.md` and `env.md`; both deprecated)
- CloudBase IAM roles / gateway authorization policy → `permission.md` (`tcb role`, `tcb gateway policy`)
- Data-model / database user accounts → `schema.md`, `nosql.md`

---

## Command map

| Command | Purpose |
|---|---|
| `tcb auth providers list [--type <type>]` | List identity providers |
| `tcb auth providers get <id> [--type <type>]` | Show one provider (secrets masked) |
| `tcb auth providers set <id> --enable \| --disable` | Enable / disable a provider |
| `tcb auth providers delete <id> [--type <type>] [--yes]` | Delete a provider (built-ins are disable-only) |
| `tcb auth users list [--limit] [--offset] [--email]` | List end users |
| `tcb auth users get <id>` | Show one user |
| `tcb auth users create --email … \| --phone … [flags]` | Create a user |
| `tcb auth users update <id> [flags]` | Update profile / status / ban / metadata |
| `tcb auth users delete <id...> [--soft] [--yes]` | Delete or soft-delete users |
| `tcb auth email-template list` | List email templates and current config |
| `tcb auth email-template get <type>` | Show one template |
| `tcb auth email-template reset --template <type>` | Restore a template to its default |
| `tcb config init auth` | Add an `auth` skeleton to `cloudbaserc.json` |
| `tcb config pull auth [--stdout] [--export-templates]` | Pull remote auth config into `cloudbaserc.json` |
| `tcb config diff auth [--exit-code]` | Compare local, `.env`-rendered auth config with the cloud |
| `tcb config update auth [--yes] [--prune] [--dry-run] [bool flags]` | Push local auth config / providers to the cloud |

---

## Identity providers (`tcb auth providers`)

### Provider types and IDs

| Type (`--type`) | Family | Notes |
|---|---|---|
| `google`, `apple`, `github` | Built-in OAuth | ID is `external:<type>`; `google` shorthand normalizes to `external:google` |
| `oauth2`, `oidc` | Custom | ID starts with `custom:`; toggling preserves the full provider config |
| `saml` | Custom | ID starts with `sso:`; `--type saml` is required for `delete`, optional for `get` |
| `cas` | Custom | ID starts with `cas:`; `--type cas` is required for `delete`, optional for `get` |
| `WX_OPEN`, `WX_MP`, `WX_MICRO_APP` | WeChat | Use the `wechat_app:` ID; `set` resolves the existing provider by ID |
| `custom-login` | Console-only | Cannot be enabled/disabled/deleted via CLI — use the console |
| `WX_CLOUDBASE_MICRO_APP`, `WX_WORK_*` | Unmanaged | Read-only / unsupported for CLI mutations |

- Provider IDs allow only `[A-Za-z0-9._:@-]`, max 128 chars.
- `get` / `set` / `delete` accept either the full ID (`external:google`, `custom:my-oauth`,
  `sso:my-saml`, `cas:my-cas`) or a shorthand that can be inferred from the prefix.
  `get` accepts an optional `--type`; `delete` requires it for SAML/CAS. `set` does **not** accept `--type`.
- `--type` accepts only the values above; anything else fails with `无效的 --type` and lists the legal values.
- Secret fields (client secret, app secret, token, private key, metadata XML, …) are stripped or
  masked in `list` / `get` output — never expect plaintext secrets back from the CLI.

### Commands

```bash
tcb auth providers list -e <envId>
tcb auth providers list --type oauth2 -e <envId> --json

tcb auth providers get google -e <envId>             # -> external:google
tcb auth providers get custom:my-oauth -e <envId>

# Enable / disable (exactly one of --enable / --disable)
tcb auth providers set external:google --disable -e <envId>
tcb auth providers set custom:my-oauth --enable -e <envId>

# Delete (saml / cas need explicit --type; non-interactive needs --yes)
tcb auth providers delete custom:my-oauth --yes -e <envId>
tcb auth providers delete sso:my-saml --type saml --yes -e <envId>
```

Rules:

- `tcb auth providers set` requires **one** of `--enable` / `--disable`; both together is rejected.
- Built-in providers (`google` / `apple` / `github`) are **disable-only** from the CLI for deletion —
  `delete` on them just disables; credentials are configured in the console / auth config.
- `custom-login` cannot be enabled, disabled or deleted from the CLI (console only).
- Enabling a built-in OAuth provider without `External<Pascal>ClientId` / `External<Pascal>Secret`
  configured prints a warning asking you to configure Client ID / Secret first.
- A custom OAuth2 / OIDC provider is updated with its **full** config payload so toggling does not
  wipe DisplayName / endpoints / scopes.

---

## End users (`tcb auth users`)

### List / get

```bash
tcb auth users list -e <envId>                              # default limit 20, offset 0
tcb auth users list --limit 10 --offset 20 -e <envId>
tcb auth users list --email user@example.com -e <envId>     # fuzzy filter on email or nickname
tcb auth users get <id> -e <envId> --json
```

- `--limit` is an integer `1-100` (default `20`); `--offset` is a non-negative integer (default `0`).
- `--email` is a fuzzy filter (≤ 320 chars).
- Phone numbers are masked in text output.

### Create

```bash
tcb auth users create --email user@example.com --email-confirm --password-stdin < pass.txt -e <envId>
tcb auth users create --phone 13800138000 --phone-confirm --nickname Alice -e <envId>
tcb auth users create --name alice --email a@b.com \
  --user-metadata '{"department":"eng"}' --password-stdin < pass.txt -e <envId>
```

| Flag | Meaning |
|---|---|
| `--email <email>` / `--phone <phone>` | At least **one** is required |
| `--name <username>` | Username, stored in `UserMetadata.username` |
| `--nickname <nickname>` | Nickname, stored in `UserMetadata.full_name` |
| `--password-stdin` | Read password from stdin — plaintext password flags are not accepted |
| `--email-confirm` / `--phone-confirm` | Mark the email / phone as confirmed (default: unconfirmed) |
| `--user-metadata <json>` | JSON object merged into user metadata (key `null` deletes the key) |

### Update

```bash
tcb auth users update <id> --nickname Alice --email a@b.com -e <envId>
tcb auth users update <id> --password-stdin < pass.txt -e <envId>
tcb auth users update <id> --status BLOCKED -e <envId>
tcb auth users update <id> --ban-duration 24h -e <envId>
tcb auth users update <id> --ban-duration 7d -e <envId>
tcb auth users update <id> --ban-duration permanent -e <envId>
tcb auth users update <id> --ban-duration none -e <envId>      # unban
tcb auth users update <id> --user-metadata '{"department":"eng"}' -e <envId>
```

- At least one update field is required (`--email`, `--phone`, `--password-stdin`, `--nickname`,
  `--status`, `--ban-duration`, `--user-metadata`).
- `--status` accepts `ACTIVE` or `BLOCKED` only.
- `--ban-duration` accepts `<n>h` (e.g. `24h`), `<n>d` (e.g. `7d`), `permanent`, `none`.
  **It is mutually exclusive with `--status`** — pick one.

### Delete

```bash
tcb auth users delete <id1> <id2> --soft --yes -e <envId>
```

- Requires confirmation; non-interactive runs must pass `--yes`.
- `--soft` performs a soft delete. Partial failures are reported (success/failed counts) in output.

---

## Email templates (`tcb auth email-template`)

```bash
tcb auth email-template list -e <envId>
tcb auth email-template get confirmation -e <envId> --json
tcb auth email-template reset --template confirmation -e <envId>
```

- Template types (`--template`): `confirmation`, `invite`, `magic_link`, `email_change`,
  `recovery`, `reauthentication`.
- `reset` restores that template to the platform default; missing/invalid `--template` lists legal values.
- Template variables include `ConfirmationURL`, `Token`, `TokenHash`, `SiteURL`, `Email`, `Data`,
  `RedirectTo` (and `NewEmail` for `email_change`).
- To export current templates as editable HTML files, use `tcb config pull auth --export-templates`
  (see below).

---

## Config sync (`tcb config * auth`)

Local auth config lives in `cloudbaserc.json` under `auth: { config, providers }`, or per-mode in
`envOverrides.<mode>.auth`. All `config * auth` commands are auth_v4-only.

```jsonc
{
  "$schema": "...",
  "envId": "env-xxxx",
  "auth": {
    "config": {
      "externalEmailEnabled": true,
      "smtpPass": "{{env.SMTP_PASS_SECRET}}"
    },
    "providers": []
  },
  "envOverrides": {
    "staging": { "envId": "env-stage", "auth": { "config": {}, "providers": [] } }
  }
}
```

### 1. `tcb config init auth`

```bash
tcb config init auth                  # writes { auth: { config: {}, providers: [] } }
tcb config init auth -o ./cloudbaserc.json
```

- Requires an auth_v4 target env (`-e`, config `envId`, or interactive selection).
- If `auth` already exists in the file it warns and makes **no** change.
- Target file: `-o/--output`, or the config file resolved from `--cwd` (default `cloudbaserc.json`).

### 2. `tcb config pull auth`

```bash
tcb config pull auth                        # write into cloudbaserc.json (or envOverrides.<mode>.auth)
tcb config pull auth --stdout               # print { envId, auth: { config, providers } } JSON, no file write
tcb config pull auth --export-templates     # also export mailer templates to templates/<type>.html
tcb config pull auth --mode staging -e env-stage  # write envOverrides.staging.auth
tcb config pull auth -o ./cloudbaserc.json
```

- `--stdout` and `--export-templates` are **mutually exclusive**.
- Secret fields in `auth.config` and provider entries are **never written as plaintext**. The file gets
  `{{env.<FIELD>_SECRET}}` placeholders (e.g. `smtpPass` → `{{env.SMTP_PASS_SECRET}}`), and the CLI
  prints on stderr which secret fields need values. Fill `.env` / `.env.<mode>` / process env before
  `tcb config update auth`.
- `--export-templates` writes each mailer template body to `templates/<type>.html` and replaces the
  config value with `@./templates/<type>.html`.
- With `--mode`, check the resolved envId before pulling: an override without `envId` uses the root environment.
- With `--json`, outputs `{ envId, path, config, providers, exportedTemplates? }`.

### 3. `tcb config diff auth`

```bash
tcb config diff auth                          # human-readable differences
tcb config diff auth --json                   # { module, envId, differences, providerDifferences, providersCompared }
tcb config diff auth --exit-code              # exit 2 when differences exist
```

- Compares the local auth config (after resolving `{{env.X}}` references) with the remote config.
- Providers are compared **only if** `cloudbaserc.json` declares `auth.providers`; when absent the JSON
  carries `providersCompared: false` and text mode notes that providers were not compared.
- `--exit-code` sets exit code **2** when differences exist (useful in CI). Same flag works on `config diff fn`.

### 4. `tcb config update auth`

```bash
tcb config update auth --dry-run             # validate + preview, submit nothing
tcb config update auth --yes                 # non-interactive sync
tcb config update auth --prune --dry-run      # preview which managed providers would be removed
tcb config update auth --custom-oauth-enabled true --yes
tcb config update auth --external-email-enabled false --external-phone-enabled true --yes
tcb config update auth --disable-signup false --mailer-autoconfirm false --yes
tcb config update auth --mode staging -e env-stage --dry-run
```

Boolean flags override file values for this update; they do not rewrite `cloudbaserc.json`:

`--custom-oauth-enabled`, `--disable-signup`, `--external-anonymous-users-enabled`,
`--external-email-enabled`, `--external-phone-enabled`, `--security-manual-linking-enabled`,
`--mailer-autoconfirm` — each takes `<boolean>` (`true`/`false`).

Rules:

- **No `--yes` and no TTY** → the CLI errors asking for `--yes`; in a TTY it asks for confirmation.
- `--prune` requires an explicit `auth.providers` array. With `[]`, the CLI targets only remote
  providers it can represent in config and identify; it does **not** disable every login method.
  Review `config update auth --prune --dry-run` before authorizing the changes.
- Secret fields must be `{{env.X}}` references or `null` (explicit clear). Writing a plaintext secret in
  `auth.config` / `auth.providers` is rejected.
- Non-secret fields with `{{env.X}}` are resolved from `.env` / `.env.<mode>` / process env; missing
  variables fail before any API request.
- Switching SMS BYO auth type is validated against the remote config; warnings are printed when enabling
  login methods whose prerequisites are not configured.
- `auth.config` with no syncable fields fails with `auth.config 中没有可同步的字段`.
- `--dry-run` is supported on `config update` (auth) only; it prints the planned changes and exits.

### cloudbaserc + `--mode` resolution

- For `pull` / `diff` / `update`, `--mode <mode>` requires an existing `envOverrides.<mode>` block.
  Its `envId` selects the environment; if omitted, the CLI falls back to the root `envId`. Pass the
  **intended** `-e <envId>` as a guard: a mismatch with the declared target fails rather than overriding it.
- The environment fallback does **not** inherit root `auth`. `diff` / `update` read the mode's own
  `auth`; switching to a different declared environment without that section is rejected. `pull` can
  populate a missing mode `auth` section. Omit `--mode` to sync root `auth`.
- `{{env.X}}` in config values resolves from `.env` / `.env.<mode>` / process env (base dir = `--cwd`).

---

## Legacy commands (auth_v2 / auth_v3) — deprecated

| Legacy command | Status | Replacement on auth_v4 |
|---|---|---|
| `tcb user list/get/create/update/delete` | deprecated since **3.11.0**, removeIn **5.0.0** (legacy) | `tcb auth users list/get/create/update/delete` |
| `tcb env login get/set` | deprecated since **3.11.0**, removeIn **5.0.0** | `tcb config pull auth [--stdout]` / `tcb config update auth` |
| `tcb env login list/create/update` | deprecated since **3.1.0**, removeIn **4.0.0** | `tcb config pull auth` / `tcb config update auth` |

- On auth_v4 these are **rejected** (not silently ignored) with a solution pointing to the new command.
- On auth_v2 / auth_v3 they still work unchanged; `tcb user update` still has no `--role` parameter
  (roles are assigned via `tcb role create --users` / `tcb role update --add-users`, see `permission.md`).
- `tcb env login set` legacy flags include `--anonymous-login`, `--email-login`,
  `--phone-number-login`, `--username-login`, `--first-login-update`, `--mfa-on`, `--mfa-sms`,
  `--mfa-email`, `--mfa-required-bind-phone`, `--period-type/--period-value/--period-update`,
  `--sms-day-limit/--sms-method/--sms-name/--sms-type`.

---

## Command Quick Reference

```bash
# Providers
tcb auth providers list [--type <type>] [-e <envId>] [--json]
tcb auth providers get <id> [--type <type>] [-e <envId>]
tcb auth providers set <id> --enable|--disable [-e <envId>]
tcb auth providers delete <id> [--type <type>] [--yes] [-e <envId>]

# Users
tcb auth users list [--limit 1-100] [--offset N] [--email <q>] [-e <envId>]
tcb auth users get <id> [-e <envId>]
tcb auth users create (--email <e> | --phone <p>) [--name <u>] [--nickname <n>] \
  [--password-stdin] [--email-confirm] [--phone-confirm] [--user-metadata <json>] [-e <envId>]
tcb auth users update <id> [--email <e>] [--phone <p>] [--password-stdin] [--nickname <n>] \
  [--status ACTIVE|BLOCKED] | [--ban-duration 24h|7d|permanent|none] \
  [--user-metadata <json>] [-e <envId>]
tcb auth users delete <id...> [--soft] [--yes] [-e <envId>]

# Email templates
tcb auth email-template list [-e <envId>]
tcb auth email-template get <type> [-e <envId>]
tcb auth email-template reset --template <type> [-e <envId>]

# Config sync
tcb config init auth [-o <path>]
tcb config pull auth [--stdout | --export-templates] [--mode <m>] [-o <path>]
tcb config diff auth [--exit-code] [--mode <m>]
tcb config update auth [--yes] [--prune] [--dry-run] [--mode <m>] [boolean flags]
```

---

## Common Errors

| Error | Cause | Fix |
|------|-------|-----|
| `CAPABILITY_UNAVAILABLE` (exit 3): 当前环境是 auth_v2/auth_v3，… 仅支持 auth_v4 | Ran `tcb auth *` / `tcb config * auth` against a legacy-auth env | Use legacy commands (`tcb user *`, `tcb env login *`) on auth_v2/v3, or pick an auth_v4 env |
| `ENV_TYPE_UNKNOWN` (exit 5): 无法判定环境 … 的认证版本 | Remote `Auth` field missing or `AuthKind` unrecognized | Confirm envId exists and auth config is readable in the console |
| Legacy `tcb user` / `tcb env login` rejected on auth_v4 | auth_v4 guard | Use `tcb auth users *` / `tcb config pull auth` / `tcb config update auth` |
| `请指定身份源 ID` / `请指定用户 ID` | Missing positional argument | Pass `<id>` (and `--type` when it cannot be inferred) |
| `无效的 --type` | Unsupported provider type | Use one of `google/apple/github/oauth2/oidc/saml/cas/WX_OPEN/WX_MP/WX_MICRO_APP/custom-login` |
| `删除 saml/cas 类型身份源时必须显式指定 --type` | `delete` cannot infer saml/cas type reliably | Add `--type saml` / `--type cas` |
| `custom-login` unsupported / 不可删除 | Custom login is console-only | Manage it in the console (identity auth → login methods → custom login) |
| `--enable 与 --disable 不能同时使用` | Both flags passed to `providers set` | Pass exactly one |
| `WX_CLOUDBASE_MICRO_APP … 不支持通过 CLI 启停或删除` | Auto-created WeChat micro-app source | Read-only via CLI; manage in console |
| `--email 与 --phone 至少指定一个` | `users create` without either | Add `--email` or `--phone` |
| `--status 与 --ban-duration 不能同时使用` | Both passed to `users update` | Choose one |
| `无效的 --ban-duration` | Unsupported format | Use `<n>h`, `<n>d`, `permanent`, or `none` |
| `当前环境无法交互确认，请添加 --yes 参数` | Non-interactive `users delete` / `config update auth` | Add `--yes` |
| `无效的 --limit，必须为 1-100 的正整数` | Out-of-range `users list --limit` | Use 1-100 |
| `无效的 --template` / `请指定 --template` | Missing or invalid email template type | Use `confirmation/invite/magic_link/email_change/recovery/reauthentication` |
| `--stdout 与 --export-templates 不能同时使用` | Both flags on `config pull auth` | Pick one |
| `cloudbaserc 中未声明 auth.providers，--prune 不会生效` | `--prune` without declared providers | Declare the intended provider list and review `--prune --dry-run` |
| `… 是密钥字段，只接受 {{env.X}} 引用或 null` | Plaintext secret in `auth.config` / `auth.providers` | Move the secret to `.env` and reference `{{env.X}}` |
| `… 变量未定义` / unresolved `{{env.X}}` | Missing env var for a placeholder | Add the variable to `.env` / `.env.<mode>` / process env |
| `envOverrides.<mode> 未声明 auth，不能将根 auth 配置应用到环境 …` | The mode declares a different envId but lacks `auth` for diff/update | Pull into that mode using the intended `-e` or declare its own `auth` |
| `config diff auth` / `config pull auth` fails with auth_v4-only | Env is auth_v2/auth_v3 | Use legacy `tcb env login get/set` (deprecated) |
| `auth 配置已存在…未做修改` | `config init auth` on file that already has `auth` | Edit existing `auth` directly or use `config pull auth` |
| `auth.config 中没有可同步的字段` | `config update auth` with empty config and no providers | Pull first (`config pull auth`) or add fields/providers |
| `config init/pull/diff/update auth` says config missing | No `cloudbaserc.json` or no `auth` section | Run `tcb config init auth` (new) or `tcb config pull auth` (existing file) |

---

## Self-Check

- [ ] Confirmed the env is **auth_v4** before running `tcb auth *` / `tcb config * auth`?
- [ ] On auth_v2 / auth_v3, used legacy `tcb user *` / `tcb env login *` (deprecated) instead?
- [ ] Passed `--type` for SAML/CAS deletion, not for `providers set`?
- [ ] For destructive provider / user changes: confirmed with the user (`--yes` only after approval)?
- [ ] Never passed plaintext passwords — used `--password-stdin`?
- [ ] For config sync: updated `.env` values for every `{{env.*}}` placeholder before `config update auth`?
- [ ] Previewed with `config diff auth` / `config update auth --dry-run` before pushing?
- [ ] For `config update auth --prune`: reviewed the exact provider IDs in `--prune --dry-run`?
- [ ] For mode-based sync, checked the target with explicit `-e <envId>` rather than assuming the mode selects another env?
- [ ] `{{env.X}}` references are only for non-secret fields or valid secret placeholders — no plaintext secrets committed?
