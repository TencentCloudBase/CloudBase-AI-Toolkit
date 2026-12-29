# Environment — CloudBase CLI

Full lifecycle for CloudBase environments (环境): create, inspect, change package, renew, destroy —
plus the per-environment sub-resources the CLI exposes under `tcb env`.

> The login → `tcb env use` → confirm envId basics live in `core.md`. That is the flow you run
> **before every task**. This reference is for everything that **changes** an environment.

## When to Use

- Creating a new environment (all newly created environments are PostgreSQL mode since 3.9.5)
- Changing an environment's package (套餐变更) or renewing it
- Inspecting environment detail / resource configuration / usage
- Managing environment API Keys (`tcb env apikey`)
- Configuring network access and VPC whitelist (`tcb env access`)
- Configuring login methods and MFA (`tcb env login` — legacy auth_v2/v3 only; auth_v4 uses `tcb config * auth`)
- Managing environment safe domains (`tcb env domain`) — this is the **same capability** as `tcb gateway cors` (preferred; old `tcb cors` is deprecated since 3.10.1)

## Do NOT use for

- Picking / switching the working environment → `core.md`
- Resource-level operations inside an env (functions, storage, database) → their own references
- Custom domain binding, routing rules, cache, security protection, CORS via `tcb gateway …` → `access.md`
- Migrating data out of a database → `mysql.md` / `nosql.md`

---

## `--platform-id`: environment vs platform pool

`--platform-id <platformId>` selects platform mode. Only `env create` targets the pool itself.
For platform `modify`, `delete` and `usage`, pass the member environment explicitly with `-e <envId>`.
Verify its membership in the intended pool first: the CLI sends the envId, not the pool ID, to those
APIs. Even the platform delete preview echoes the supplied IDs; it does not verify membership.

| Command | Without `--platform-id` | With `--platform-id` |
|---------|------------------------|----------------------|
| `env create` | Create an environment (needs `--package` etc.) | Create an environment under the pool — **mutually exclusive** with `--package/--region/--duration/--auto-renew` |
| `env modify` | Change the environment package | Change **platform environment status** (`--status` / `--storage-status` / `--flexdb-status`) — mutually exclusive with `--package` |
| `env delete` | Destroy the environment | Destroy a platform-pool environment (the pool and its other environments are untouched) |
| `env usage` | Environment usage details | One member environment's usage by resource type, including credit consumption |

> ⚠️ Never mix the two modes: passing `--platform-id` together with `--package` is rejected.

---

## Workflow 1: Inspect

```bash
tcb env list --limit 20 --offset 0
tcb env list --all                       # list ALL envs under the account (incl. platform/CloudRun)
tcb env detail --env-id <envId>          # resource configuration detail
tcb env detail --env-id <envId> --json

# Resource metric usage (module-filtered)
tcb env info --env-id <envId>
tcb env info --env-id <envId> --type FLEXDB,SCF,COS
tcb env info --env-id <envId> --type SCF --start 2026-10-01 --end 2026-10-16
```

Use `env info --type` to filter the displayed rows by comma-separated module identifiers from the API response.
Omit it to show all modules returned by the service.

> ℹ️ `tcb env list` default scope matches the console: only `baas` / `weda` environments (platform /
> CloudRun / hidden-channel envs are excluded). Use `--all` to list every environment under the account.
> `--skip-probe` is deprecated and is a no-op (kept only so old scripts don't get an unknown-option error).
>
> Status column is three-state, aligned with the console: `ACTIVE` (生效中) / `ISOLATED` (已隔离) /
> `UNAVAILABLE` (暂不可用). `--json` no longer contains `IsolationProbeStatus` / `ResourceExpired`.

> ⚠️ `tcb env list` may return incomplete results under sub-account permissions. Prefer asking the
> user for the envId instead of auto-discovering it (see `core.md`).

> ⚠️ **Account-level vs environment-level credentials.** With an environment-level credential
> (environment API Key, or `tcb login -e <envId>`), `env list` works but only shows the bound env
> (it uses `DescribeEnvInfo`), and account-level commands — `env list --all`, `env create`,
> `env modify`, `env renew`, `env delete`, ordinary `env usage`, `env info` — are rejected with
> `ACCOUNT_SCOPE_UNAVAILABLE` (exit 2). Platform-mode `env usage` can query the credential's bound
> environment; it does not grant access to the rest of the pool.

### Usage / billing

```bash
# Environment mode — resource usage / billing summary
tcb env usage --env-id <envId>

# Platform mode — usage and resource-point consumption for this environment only
tcb env usage --platform-id <platformId> -e <envId> \
  --start-date 2026-10-01 --end-date 2026-10-16 \
  --resource-types Database,Function,Storage --need-details
```

`env usage` flags: `-e/--env-id`, `--platform-id`, `--start-date <YYYY-MM-DD>`, `--end-date <YYYY-MM-DD>`,
`--resource-types <types>`, `--need-details`. The last four are **platform-mode only**.

`--resource-types` values: `Database | Function | Storage | HOSTING | Log | Gateway | Cloudrun | Token | EO` (comma-separated, default = all).

> ⚠️ `--type <modules>` is **NOT** a flag of `env usage` — it belongs to `tcb env info` (per-module metric
> detail, using module ids like `FLEXDB,SCF,COS`). Passing `--type` to `env usage` fails as an unknown option.
> The two commands answer different questions: `env info` = resource metrics per module, `env usage` = billing / consumption.

Query resource points for all modules supported by the service:

```bash
tcb api tcb DescribeCreditsUsageDetail --api-version 2018-06-08 --body '{
  "EnvId":"<envId>",
  "StartDate":"2026-11-01","EndDate":"2026-11-30","NeedUsageDetails":false
}' --json
```

Omitting `Modules` uses the server's default set. For an explicit API filter, pass a short list such as
`"Modules": ["SCF"]`. Module rows report total consumption. For billed in-plan usage over the full billing
cycle, use the `tcb env usage` summary.

---

## Workflow 2: Create

```bash
# Interactive: omit --package to pick from the printed package list
tcb env create

# Non-interactive / CI
tcb env create --alias staging --package baas_pf_standard --region ap-shanghai --yes
```

`--package` values: `baas_personal` (个人版) | `baas_pf_standard` (标准版) | `baas_pf_enterprise` (企业版)

Other flags:

| Flag | Meaning |
|------|---------|
| `--alias <alias>` | Environment alias |
| `-r, --region <region>` | With `--yes` and no configured region, defaults to `ap-shanghai` (domestic) or `ap-singapore` (international) |
| `--duration <duration>` | Purchase duration in months: `1-12`, `24` (default `1`) |
| `--auto-renew` | Enable auto-renewal (default off) |
| `--platform-id <platformId>` | Create under a platform resource pool |

### PG mode (now the only create mode)

```bash
tcb env create --alias pg-demo --package baas_personal --yes
```

> ⚠️ **Since 3.9.5 `tcb env create` always creates a PostgreSQL-mode environment
> (`Resources` = `storage` / `function` / `postgresql`).** The old `--postgresql` / `--no-postgresql`
> flags were removed — passing `--postgresql` now fails as an unknown option. Older scripts that
> relied on creating a document-DB environment will now create a PG environment.
>
> ⚠️ PG mode is a different data plane, not "one more database". Auth, storage, permissions and
> migrations all change (RLS, `pgstore`, `cloudbase/migrations/`). After creating a PG environment,
> switch to the `postgresql-development-cloudbase` skill — do not drive a PG environment through the
> NoSQL / MySQL references in this skill. See also `../postgresql-development-cloudbase/SKILL.md`.

### Shared COS bucket (cloud storage only)

```bash
tcb env create --alias tenant-a --package baas_personal --yes \
  --external-storage-bucket my-bucket-1250000000 \
  --external-storage-region ap-shanghai \
  --external-storage-base-path tenant-a
```

All three `--external-storage-*` flags must be passed together. They apply to **cloud storage only** —
the static hosting bucket is chosen by the platform and has no CLI flag. Use them only when the user
provides the bucket.

---

## Workflow 3: Change package / renew

```bash
# Change the environment package (套餐变更)
tcb env modify --package baas_pf_enterprise --env-id <envId>

# Renew
tcb env renew --duration 12 --env-id <envId>

# Platform-pool mode: enable/disable the environment and its services
tcb env modify --platform-id <platformId> -e <envId> \
  --status ENABLE --storage-status READONLY --flexdb-status ENABLE
```

`--status`: `ENABLE` | `DISABLE`
`--storage-status` / `--flexdb-status`: `ENABLE` (正常) | `DISABLE` (彻底禁用) | `READONLY` (只读)

> ⚠️ `--storage-status DISABLE` is "彻底禁用", not "read-only" — for a soft stop use `READONLY`.

---

## Workflow 4: Destroy

```bash
# 1. Preview first (ALWAYS)
tcb env delete --env-id <envId> --dry-run

# 2. Show the preview to the user, wait for explicit confirmation

# 3. Destroy
tcb env delete --env-id <envId> --yes

# Platform member: verify pool membership first, then preview this exact environment.
tcb env delete --platform-id <platformId> -e <envId> --dry-run
# Only after explicit approval:
tcb env delete --platform-id <platformId> -e <envId> --yes
```

> ⚠️ Destroying an environment removes its resources. There is no undo. The `--dry-run` preview is
> mandatory — show it and wait for the user to say yes.

> ⚠️ `tcb env rename <newAlias> --env-id <envId>` only changes the alias, not the envId.

---

## Workflow 5: Environment API Keys (`tcb env apikey`)

```bash
tcb env apikey list --env-id <envId>
tcb env apikey list --env-id <envId> --type publish_key --limit 10 --offset 0

tcb env apikey create my-key --env-id <envId> --type api_key --expire 0
tcb env apikey delete <keyId> --env-id <envId>
tcb env apikey delete --key-id <keyId> --env-id <envId>   # use this form for ids starting with "-"
```

| Flag | Meaning |
|------|---------|
| `--type <type>` | `api_key` (default) or `publish_key` |
| `--expire <expire>` | Validity in **seconds**; `0` / omitted = never expires. Nonzero values below `7200` trigger a warning but are sent to the service for validation. |
| `--limit` / `--offset` | Pagination for `list` (defaults 10 / 0) |
| `--key-id <keyId>` | Alternative to the positional arg for `delete` |

> ⚠️ An environment API Key grants **env-scoped privileges**. Never commit it, never paste it into a
> screenshot, never hardcode it. Prefer environment variables. See `core.md` for using it to log in
> (`tcb login --cloudbase-api-key <key> -e <envId>`).

---

## Workflow 6: Login methods & MFA (`tcb env login` — legacy auth_v2/v3 only)

> ⚠️ **Auth version decides which commands work.** `tcb env login` only supports **auth_v2 / auth_v3**
> environments. On **auth_v4** (new-generation auth) every `env login` subcommand is rejected with
> `CAPABILITY_UNAVAILABLE` (exit 3); use `tcb config pull auth --stdout` / `tcb config update auth`
> and `tcb auth providers …` instead — see `auth.md`.
>
> Deprecation status: `env login list/create/update` are deprecated since **3.1.0** (removeIn 4.0.0);
> `env login get/set` are deprecated since **3.11.0** (removeIn 5.0.0). Replacements on auth_v4:
> `tcb config pull auth --stdout` (get) / `tcb config update auth` (set).

```bash
tcb env login list --env-id <envId>
tcb env login get --env-id <envId>              # current login policy config
tcb env login create --env-id <envId>
tcb env login update --env-id <envId>

# Configure the login policy (partial-friendly: only pass what you change)
tcb env login set --env-id <envId> \
  --phone-number-login true \
  --email-login true \
  --anonymous-login false \
  --mfa-on TRUE --mfa-sms TRUE
```

`env login set` flags:

| Flag | Meaning |
|------|---------|
| `--phone-number-login <v>` | SMS phone login on/off (`true`/`false`) |
| `--email-login <v>` | Email login on/off |
| `--username-login <v>` | Username+password login on/off |
| `--anonymous-login <v>` | Anonymous login on/off |
| `--sms-type <type>` | SMS channel type (e.g. `default`) |
| `--sms-name <name>` / `--sms-method <method>` | Custom APIs SMS data source / method |
| `--sms-day-limit <n>` | Daily send cap (`-1` = unlimited) |
| `--mfa-on` / `--mfa-sms` / `--mfa-email` | MFA switches (`TRUE`/`FALSE`) |
| `--mfa-required-bind-phone <v>` | Force binding a phone number (`TRUE`/`FALSE`) |
| `--first-login-update <v>` | Force password change on first login (`true`/`false`) |
| `--period-update <v>` / `--period-value <v>` / `--period-type <v>` | Periodic password rotation |

> ⚠️ Note the inconsistent casing the CLI accepts: login switches are `true`/`false`, MFA switches are
> `TRUE`/`FALSE`. Do not assume one form works for the other.

> ⚠️ Turning on `--anonymous-login` opens the environment to unauthenticated access. Confirm with the
> user before enabling it, and make sure the `tcb gateway policy` authorization policy (see
> `permission.md`; old `tcb policy` is deprecated since 3.10.1) is reviewed at the same time.

---

## Workflow 7: Environment safe domains (`tcb env domain`)

```bash
tcb env domain list --env-id <envId>
tcb env domain create "example.com/example.cn" --env-id <envId>   # multiple split by SLASH
tcb env domain delete --env-id <envId>
```

> ⚠️ **`tcb env domain` and `tcb gateway cors` (old `tcb cors`) are the same capability** (both call
> `getEnvAuthDomains` / `createEnvDomain` / `deleteEnvDomain`) — they only split multiple domains
> differently:
> - `tcb gateway cors add "a.com,b.com"` (or space-separated) → **comma or space**
> - `tcb env domain create "a.com/b.com"` → **slash**
>
> Pick one pair and stay consistent; do not mix the separator. `tcb env domain` is **not** deprecated,
> but for CORS flows and local-dev whitelisting, prefer `tcb gateway cors` (see `access.md`); old
> `tcb cors` is deprecated since 3.10.1 (removeIn 4.0.0).

---

## Workflow 8: Access control & VPC whitelist (`tcb env access`)

Supported on **enterprise / platform packages only** (3.9.4+).

```bash
# Inspect current access sources + VPC whitelist
tcb env access get --env-id <envId>
tcb env access get --env-id <envId> --json

# Disable public access (block requests from the public internet)
tcb env access set --env-id <envId> --disable-public-access --yes

# Enable VPC access + set VPC whitelist (overall replace; vpcId@region, comma or repeated)
tcb env access set --env-id <envId> \
  --enable-vpc-access \
  --enable-vpc-whitelist \
  --vpc-whitelist vpc-aaa@ap-shanghai,vpc-bbb@ap-guangzhou

# Disable the whitelist but keep the saved list (allow all VPCs)
tcb env access set --env-id <envId> --disable-vpc-whitelist
```

`env access set` flags (each pair is mutually exclusive):

| Flag | Meaning |
|------|---------|
| `--enable-public-access` / `--disable-public-access` | Allow / block public-internet requests |
| `--enable-vpc-access` / `--disable-vpc-access` | Allow / block VPC-originated requests |
| `--enable-vpc-whitelist` / `--disable-vpc-whitelist` | Turn VPC IP whitelist on/off (list is kept when disabled) |
| `--vpc-whitelist <vpcs...>` | Overall-replace VPC whitelist; format `vpcId@region`, comma-separated or repeated; setting it implies the list is being changed |

> ⚠️ Every `set` shows a "current → target" preview and asks for confirmation; pass `--yes` in CI /
> non-interactive runs. Disabling public access can take your service offline if clients only use
> the public endpoint — confirm with the user before running it.

---

## Command Quick Reference

```bash
tcb env list [--limit N] [--offset N] [--all] # List environments (--all = whole account)
tcb env detail --env-id <id>                 # Resource configuration detail
tcb env info --env-id <id> [--type M1,M2]    # Resource metric usage
tcb env usage --env-id <id>                  # Usage / billing
tcb env use <envId> | --unset                # Set / clear the global default env
tcb env create [...]                         # Create (always PostgreSQL mode; --package/--region/...)
tcb env modify --package <pkg> -e <id>       # Change package
tcb env renew --duration <months> -e <id>    # Renew
tcb env rename <alias> --env-id <id>         # Change alias
tcb env delete --env-id <id> [--dry-run]     # Destroy
tcb env apikey list|create|delete            # Environment API Keys
tcb env access get|set                       # Network access control + VPC whitelist (3.9.4+)
tcb env login list|get|create|update|set     # Login methods / MFA (legacy auth_v2/v3 only)
tcb env domain list|create|delete            # Safe domains (same as tcb gateway cors; tcb cors deprecated)
```

**Global flags:** `-e/--env-id <envId>`, `--json`, `--yes`. `--platform-id` applies only to the four commands above; `--dry-run` is available on `env delete`.

---

## Common Errors

| Error | Cause | Fix |
|-------|-------|-----|
| "环境不存在" / env not found | Wrong envId, or wrong site (国内站 vs 国际站) | Confirm envId with the user; check the site with `tcb config get isIntl` |
| `ENV_ID_MISMATCH` (exit 3) | `-e/--env-id` disagrees with the env bound to the current environment-level credential | Use the bound envId, or log in with an account-level session for other envs |
| `ACCOUNT_SCOPE_UNAVAILABLE` (exit 2) | Used an account-level command such as `env create` or ordinary `env usage` with an environment-level credential | Log in with an account-level session; platform usage for the bound env is an exception |
| `unknown option '--postgresql'` | `env create` no longer accepts `--postgresql` (removed in 3.9.5) | Drop the flag — all new environments are PostgreSQL mode |
| `--package` rejected on `env create` | Passed together with `--platform-id` | They are mutually exclusive — pick one mode |
| Package change not applied | Used `env create` flags on `env modify` | `env modify` takes `--package`, not the create-only flags |
| `env usage` returns nothing | Sub-account lacks billing permission, or wrong date range | Use platform mode dates, or ask the user |
| API Key expiry warning | Nonzero `--expire` below 7200 s | The CLI forwards it; check the service response or request at least 7200 seconds |
| Safe domain add silently partial | Mixed separators (`,` vs `/`) | `tcb gateway cors` splits on `,`/space; `tcb env domain` splits on `/` |
| `env login` fails on an auth_v4 env with `CAPABILITY_UNAVAILABLE` | `env login` only supports auth_v2 / auth_v3 | Use `tcb config pull auth --stdout` / `tcb config update auth` (see `auth.md`) |
| `env access` rejected | Package is not enterprise / platform | `env access` is only available on enterprise / platform packages |

---

## Self-Check

- [ ] Confirmed the target envId with the user (never auto-picked)?
- [ ] For platform `modify` / `delete` / `usage`: verified pool membership and passed the member's envId with `-e`?
- [ ] For `env delete`: ran `--dry-run` and showed the preview before executing?
- [ ] For PG environments: handed over to the `postgresql-development-cloudbase` skill?
- [ ] For API Keys: never echoed the key into logs / commits?
- [ ] For login-policy changes: confirmed the env is auth_v2/v3 (on auth_v4 use `tcb config * auth`)?
- [ ] For login-policy changes: used the right casing (`true`/`false` vs `TRUE`/`FALSE`)?
- [ ] For `env access set`: worked on enterprise/platform package and confirmed public-access changes?
- [ ] For safe domains: used one separator style consistently?
