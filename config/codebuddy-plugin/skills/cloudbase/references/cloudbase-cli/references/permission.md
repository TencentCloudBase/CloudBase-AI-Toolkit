# Permission — CloudBase CLI

CloudBase access control has **four independent layers** — know which one to use before running any command.
Resource authorization itself is split in two, and conflating them is the most common mistake:

| Layer | Command | Controls |
|-------|---------|----------|
| **Resource Authorization — OPA Rego** | `tcb gateway policy get` / `tcb gateway policy set` / `tcb gateway policy reset` | `authz.user.rego` + `authz.platform.extension.rego` — the layers the OPA engine actually evaluates |
| **Resource Authorization — legacy gateway entries** | `tcb gateway policy get` on an `authpolicy` environment | Old `authpolicy` per-resource entries; **only meaningful while the environment still runs the `authpolicy` engine** |
| **Resource Permission (legacy)** | `tcb permission get/set` — ⚠️ **offline** | Prints a migration notice and performs nothing. Do not use. |
| **Role** | `tcb role ...` | Policy bundles + member assignments (identity dimension) |
| **User** (legacy auth_v2/v3) | `tcb user ...` — ⚠️ deprecated since 3.11.0, removeIn 5.0.0 | Account attributes only (name, email, status) — NOT role binding. On **auth_v4** use `tcb auth users` (`auth.md`) |

> ⚠️ **`tcb user *` is deprecated (since 3.11.0, removeIn 5.0.0) and rejected on auth_v4.**
> On auth_v2 / auth_v3 it still works (prints a deprecation warning) and has no `--role` parameter.
> On auth_v4 use `tcb auth users list/get/create/update/delete` — see `auth.md`. Assigning roles is
> separate and stays on `tcb role ...`.

> ⚠️ **Old authorization commands are deprecated (since 3.10.1, removed in 4.0.0).** Use
> `tcb gateway policy` instead; the old commands still run but print a deprecation warning to stderr:
>
> | Old command | Replacement |
> |---|---|
> | `tcb policy list` | `tcb gateway policy get` (on an `authpolicy` env it returns the legacy entries) |
> | `tcb policy get` / `tcb policy get --extension` | `tcb gateway policy get --scope custom` / `--scope extension` |
> | `tcb policy set '<rego>'` | `tcb gateway policy set '<rego>'` |
> | `tcb permission get/set` (offline / retired) | `tcb gateway policy get` / `tcb gateway policy set` |

> ⚠️ **On PG or OPA environments, an empty legacy list does NOT mean "this environment has no
> authorization policy".** On PG (PostgreSQL) environments, and on environments whose `authz_engine`
> is `opa`, the SDK short-circuits the legacy-entries query and returns an empty list **plus
> `SkippedReason`** (`postgresql_env` / `opa_authz_engine`). The effective policy lives in the Rego
> layers — read it with `tcb gateway policy get` (or legacy `tcb policy get`). Reading the empty list
> as "no policy" is exactly how a real OPA `deny` gets misdiagnosed as "the route isn't opened".

> ⚠️ **`tcb permission get/set` has been taken offline.** These commands now only print
> "{{cmd}} 命令已下线，不再执行实际操作" and execute no operation — they are not deprecated aliases,
> they do nothing. Any task that used to be done with `tcb permission` must go through
> `tcb gateway policy`.

> ⚠️ Saving a Rego policy with `tcb gateway policy set` **immediately disables legacy gateway
> authorization** — after that, the role/gateway policies no longer decide access. Role policies and
> the Rego policy are **two parallel systems with NO automatic sync**: audit both separately.

---

## When to Use

- Managing resource-level authorization (now: `tcb gateway policy` — Rego on OPA/PG environments,
  legacy entry view on `authpolicy` environments)
- Creating, updating, or deleting roles with policies and user assignments
- Managing user accounts (create, update status, delete) — legacy auth_v2/v3; on auth_v4 use `tcb auth users` (`auth.md`)
- Auditing authorization state across policies and roles

## Do NOT use for

- Storage ACL rules (use `tcb-storage` `rules get/update`)
- CORS / domain / routing access (use `references/access.md`)
- auth_v4 identity providers / users / email templates / auth config sync (use `auth.md`)
- CloudBase console access control (CLI-managed permissions only)

---

## Workflow 1: Manage Resource Authorization (`tcb gateway policy`)

### Step 0 — Which output answers the question

`tcb gateway policy get` auto-detects the authorization engine and routes output accordingly:

| Environment engine | What decides access | Read it with | What `get` shows there |
|---|---|---|---|
| `authpolicy` (legacy gateway) | gateway entries, per resource × role | `tcb gateway policy get` | the legacy entry table (`engine: "authpolicy"`) |
| `opa` | `authz.user.rego` (custom) + `authz.platform.extension.rego` (platform-injected, read-only) | `tcb gateway policy get --scope custom` / `--scope extension` / `--scope all` | Rego content (`engine: "opa"`) |
| PostgreSQL (any engine) | the same Rego layers (PG is always treated as `opa`) | `tcb gateway policy get --scope ...` | Rego content (`engine: "opa"`) |

Writing `authz.user.rego` on an `authpolicy` environment **flips the engine to `opa` for good** — the legacy
entries stop deciding access and do not come back. `tcb gateway policy reset` clears the custom layer and
rolls authorization back to the platform default, but **does not roll the engine back to the legacy gateway**
(old entries stay inactive).

### Step 1 — `tcb gateway policy get`

```bash
tcb gateway policy get --env-id <envId>                        # custom Rego layer (default scope)
tcb gateway policy get --scope extension --env-id <envId>      # platform-injected Rego layer (read-only)
tcb gateway policy get --scope all --env-id <envId>            # both Rego layers in one call
tcb gateway policy get --json --env-id <envId>

# Redirect OPA Rego content straight to a file (raw output)
tcb gateway policy get --env-id <envId> > policy.rego
```

**Legacy (`authpolicy`) environment** — prints the old gateway policy entries (same table as the
deprecated `tcb policy list`):

| Situation | Text output |
|---|---|
| real query, no entries | `未查询到旧网关鉴权策略` |
| real query with entries | `本环境使用旧网关鉴权，共 N 条策略` + 10-column table (策略ID / 资源类型 / 资源ID / 资源标题 / 资源名称 / 效果 / 可访问 / 角色标识 / 角色名称 / 安全规则) |
| engine just flipped / skipped | `当前环境已启用 OPA 鉴权引擎，旧网关鉴权策略不再生效` / `当前为 PG（PostgreSQL）环境，无旧网关鉴权策略` |

```jsonc
// tcb gateway policy get --json (legacy environment)
{
  "data": {
    "engine": "authpolicy",
    "policies": [],          // legacy entry list; proves nothing if skippedReason is present
    "total": "0",
    "skippedReason": "postgresql_env"   // 'postgresql_env' | 'opa_authz_engine' | absent
  }
}
```

**OPA / PG environment** — prints the requested Rego layers (bare Rego in text mode; safe to redirect):

```jsonc
// tcb gateway policy get --json (OPA environment)
{
  "data": {
    "engine": "opa",
    "scope": "custom",       // custom | extension | all
    "scopes": {
      "custom": {
        "configured": true,
        "rego": "package authz.user ...",
        "source": "custom",
        "writable": true
      }
      // "extension": { "configured": ..., "rego": "...", "source": "platform", "writable": false }
    }
  },
  "meta": { "requestIds": { "custom": "<id>" } }
}
```

- `--scope` only affects OPA / PG environments; on a legacy environment `get` always shows the legacy
  entries.
- `--scope all` prints both layers with section headers; **do not redirect `--scope all` to a file**
  (two `package` declarations concatenated are not valid Rego) — use `--scope custom` or
  `--scope extension` when saving.
- The platform default layer (`authz.platform.rego`) is **not readable**; only the extension layer is.
- Nothing configured → `当前无自定义策略内容` / `当前无平台注入策略内容` (here the emptiness IS meaningful
  per scope).

> ⚠️ Parse `data.scopes.<name>.rego` (OPA) or `data.policies` + `data.skippedReason` (legacy). If
> `skippedReason` is present, no legacy request was sent — read the Rego layers before concluding
> anything (least of all "403 = route not opened"). Do **not** use `RequestId` as the signal.

### Step 2 — `tcb gateway policy set` (write `authz.user.rego`)

```bash
# Inline Rego
tcb gateway policy set 'package authz.user

default allow := false

# 放通匿名用户访问云函数
allow if {
  input.cloudbase.resource_type == "functions"
  input.subject.auth_type == "anonymous"
}' --env-id <envId> --yes

# From a file (mutually exclusive with the positional regoContent)
tcb gateway policy set -f policy.rego --env-id <envId> --yes

# Shell substitution also works
tcb gateway policy set "$(cat policy.rego)" --env-id <envId> --yes
```

- Provide the Rego content either positionally **or** with `-f/--file <path>` — passing both fails
  (`regoContent 与 -f/--file 不能同时使用`); neither / whitespace-only fails with `MISSING_PARAM`
  (`请提供 Rego 策略内容`).
- `-f` with a missing file → `策略文件不存在：<file>`; other read failures → `读取策略文件失败：<file>`.
- Non-interactive runs (CI / pipes / `--json`) **must pass `--yes`** (`当前环境无法交互确认，请添加 --yes 参数`).
- The CLI prints the target environment (`目标环境：<envId>`) and an engine-aware confirmation:
  - legacy env: `当前环境使用旧网关鉴权。保存后本环境将切换到 OPA 鉴权引擎，旧网关策略立即失效，且不可回退。确认继续？`
  - OPA env: `即将写入自定义 Rego 策略。新策略即时生效并覆盖当前策略，影响本环境全部 HTTP API 与 HTTP 网关请求。确认继续？`
- `--json` → `{ "data": { "requestId": "<id>", "affectedRows": 1, "engine": "authpolicy" } }`
  (`engine` is the engine **before** writing, omitted if the probe failed; after a successful write
  the engine is `opa` regardless).
- After success the CLI hints `tcb gateway policy get` and `tcb gateway policy reset`.
- Writing does **not** print an engine switch — verify with `tcb gateway policy get --json`
  (`engine: "opa"` / `engine: "authpolicy"`).

> ⚠️ Show the policy to the user and get explicit approval before writing: it takes effect immediately, and on a
> legacy environment it permanently retires the gateway entries.

**Rego entry points seen in the CLI's own examples:**
- `package authz.user` + `default allow := false` — the rule set is the user policy
- `input.cloudbase.resource_type` — e.g. `"functions"` (resource type being accessed)
- `input.subject.auth_type` — e.g. `"anonymous"` (caller identity type)

> ⚠️ Verify field names against `tcb gateway policy get` output and the official docs before authoring a
> non-trivial policy — an incorrect Rego policy takes effect immediately.

### Step 3 — `tcb gateway policy reset` (clear the custom layer)

```bash
# After saving the current policy and obtaining approval:
tcb gateway policy reset --env-id <envId> --yes --json
```

- Clears `authz.user.rego`, falling back to platform default authorization.
- Idempotent when no custom policy exists: `当前无自定义策略，无需重置` (`--json` → `{ "data": { "cleared": false } }`).
- Before clearing it prints the current line count and suggests saving first:
  `tcb gateway policy get > policy.rego`.
- Confirmation message: `即将清空自定义 Rego 策略（共 N 行）。清空后回退为平台默认鉴权；鉴权引擎不会回退到旧网关（旧网关策略仍不生效）。确认继续？`
- Non-interactive runs must pass `--yes`; `--json` → `{ "data": { "requestId": "<id>", "affectedRows": 1, "cleared": true } }`.

> ⚠️ No local Rego syntax validation is performed before submitting — the server decides. Verify
> with `tcb gateway policy get` right after writing.

### Step 4 — Verify

```bash
tcb gateway policy get --env-id <envId>                 # custom layer (or legacy entries on authpolicy)
tcb gateway policy get --scope extension --env-id <envId>  # platform layer untouched
tcb gateway policy get --json --env-id <envId>          # check data.engine
```

### Legacy level model (historical reference only — NOT settable via CLI)

The old `tcb permission set --level <level>` model used these levels. **`tcb permission` is offline**,
so these values can no longer be applied through the CLI — express the equivalent intent as Rego.

| Resource | Old levels |
|----------|--------|
| `table` | `readonly`, `private`, `adminwrite`, `adminonly` |
| `collection` | `readonly`, `private`, `adminwrite`, `adminonly`, `custom` |
| `function` | `custom` only |
| `storage` | `readonly`, `private`, `adminwrite`, `adminonly`, `custom` |

---

## Workflow 2: Manage Roles (`tcb role`)

### Step 1 — List and inspect

```bash
tcb role list --env-id <envId>
tcb role list --type custom --detail --env-id <envId>
tcb role get --id <roleId> --detail --env-id <envId>
```

> ⚠️ `role get` query conditions `--id` / `--identity` / `--name` are **mutually exclusive** — pass exactly one.

### Step 2 — Create or update (parameter sets differ!)

| Action | Policies param | Members param |
|--------|---------------|---------------|
| `role create` | `--policies` | `--users` |
| `role update` | `--add-policies` / `--remove-policies` | `--add-users` / `--remove-users` |

> ⚠️ Do NOT use `--add-policies` with `create`, or `--policies` with `update` — they will fail.

```bash
# Create with preset policy codes
tcb role create --name "developer" --identity dev_role \
  --policies '["FunctionsAccess","StoragesAccess"]' \
  --users "u1001,u1002" --env-id <envId>

# Update: add policies + members
tcb role update --id <roleId> \
  --add-policies '["CloudrunAccess"]' \
  --add-users "u1003" --yes --env-id <envId>

# Update: remove
tcb role update --id <roleId> \
  --remove-policies '["StoragesDeny"]' \
  --remove-users "u1002" --yes --env-id <envId>
```

**Preset policy codes:** `AdministratorAccess`, `FunctionsAccess`, `StoragesAccess`, `CloudrunAccess`, `FunctionsDeny`, `StoragesDeny`, `CloudrunDeny`

### Step 3 — Custom policy objects

Policies array can mix preset codes (strings) and custom objects:

```bash
tcb role update --id <roleId> --add-policies '[
  "FunctionsAccess",
  {
    "code": "api_guard",
    "name": "API Guard",
    "description": "Allow /api, deny /api/admin",
    "effect": "deny",
    "expression": {
      "version": "1.0",
      "statement": [
        {"action": "functions:/api/*", "resource": "*", "effect": "allow"},
        {"action": "functions:/api/admin/*", "resource": "*", "effect": "deny"}
      ]
    }
  }
]' --yes --env-id <envId>
```

**Policy object fields:** `code` (required), `name` (required), `description`, `effect` (`allow`|`deny`), `expression` (JSON object, NOT string) with `version` ("1.0") and `statement` array.

> ⚠️ `expression` must be a JSON **object**, not a string. When `allow` and `deny` both match, **deny wins**.

### Step 4 — System role constraints

| Role Type | Modify users | Modify policies | Modify name |
|-----------|:---:|:---:|:---:|
| 管理员 (Admin) | ✅ | ❌ | ❌ |
| 注册用户/组织成员/匿名用户/所有用户 | ❌ | ✅ | ❌ |
| Custom roles | ✅ | ✅ | ✅ |

### Step 5 — Delete roles

```bash
tcb role delete <roleId1> <roleId2> --yes --env-id <envId>   # max 100, custom only
```

---

## Workflow 3: Manage Users (`tcb user` — legacy auth_v2/v3 only)

> ⚠️ Deprecated since 3.11.0 (removeIn 5.0.0); on **auth_v4** these commands are rejected. Use
> `tcb auth users …` there — see `auth.md`.

```bash
# List (filters combinable)
tcb user list --name alice --email a@example.com --env-id <envId>

# Create
tcb user create alice --uid u1001 --type internalUser --status ACTIVE --env-id <envId>

# Update (NO --role parameter!)
tcb user update u1001 --status BLOCKED --env-id <envId>

# Delete (max 100)
tcb user delete u1001 u1002 --yes --env-id <envId>
```

> ⚠️ `tcb user update` has NO `--role` param. To assign roles, use `tcb role create --users` or `tcb role update --add-users`.

---

## Workflow 4: Audit & Revoke

```bash
# 1) Full role inventory
tcb role list --detail --env-id <envId> --json

# 2) Read the effective resource authorization policy (both Rego layers)
tcb gateway policy get --scope custom --env-id <envId>
tcb gateway policy get --scope extension --env-id <envId>

# 2b) Legacy gateway entries — ONLY if this environment still runs `authpolicy`.
#     On PG / OPA environments this prints a guide instead of entries (see skippedReason).
tcb gateway policy get --json --env-id <envId>

# 3) Revoke temporary access
tcb role update --id <roleId> --remove-users "u_temp" --yes --env-id <envId>

# 4) Optional: block account (legacy auth_v2/v3; auth_v4 -> tcb auth users update <id> --status BLOCKED)
tcb user update u_temp --status BLOCKED --env-id <envId>
```

---

## Decision Guide

| Goal | Command |
|------|---------|
| Change a resource's authorization | `tcb gateway policy set` (OPA Rego, inline or `-f`) |
| Read the effective authorization | `tcb gateway policy get` (auto engine routing) / `--scope custom` + `--scope extension` |
| Clear custom Rego policy | `tcb gateway policy reset` |
| See the old gateway entries (authpolicy env only) | `tcb gateway policy get` (engine `authpolicy`) |
| Explain a 403 / "permission denied" | `tcb gateway policy get --json` first; an empty legacy list proves nothing |
| Manage access policies for an identity group | `role create/update` |
| Assign user to a role | `role create --users` (new) or `role update --add-users` (existing) |
| Change user profile/status | auth_v2/v3: `tcb user update` (deprecated); auth_v4: `tcb auth users update` (`auth.md`) |
| Full audit | `role list --detail` + `gateway policy get --scope all --json` |

---

## Command Quick Reference

```bash
# Resource authorization (3.10.1+; replaces deprecated tcb policy list/get/set)
tcb gateway policy get [--scope custom|extension|all]    # auto-detects engine: legacy entries vs Rego layers
tcb gateway policy set '<regoContent>'                   # write authz.user.rego; immediate effect
tcb gateway policy set -f policy.rego                    # read Rego from file (mutually exclusive with inline)
tcb gateway policy reset                                 # clear custom Rego, fall back to platform default

# Deprecated (since 3.10.1, removed in 4.0.0) — do not use for new work:
#   tcb policy list|get|set    tcb permission get|set (offline since 3.5.10)

tcb role list                          # List roles
tcb role get                           # Get single role (--id/--identity/--name, pick ONE)
tcb role create                        # Create role (--policies, --users)
tcb role update                        # Update role (--add-*/-remove-*, --id required)
tcb role delete <roleIds...>           # Delete roles (custom only, max 100)

# Legacy auth_v2/v3 only — deprecated since 3.11.0 (removeIn 5.0.0), rejected on auth_v4
tcb user list                          # List users
tcb user create <name>                 # Create user
tcb user update <uid>                  # Update user (NO --role!)
tcb user delete <uids...>             # Delete users (max 100)
# On auth_v4 use: tcb auth users list|get|create|update|delete (see auth.md)
```

**Global flags:** `--env-id <envId>` (required), `--json` (machine output), `--yes` (skip confirmation for CI)

---

## Common Errors

| Error | Cause | Fix |
|-------|-------|-----|
| "请且仅传入一个查询条件" | `role get` with multiple or zero query conditions | Use exactly one of `--id`/`--identity`/`--name` |
| "permission set 命令已下线，不再执行实际操作" | `tcb permission set` is offline (retired) | Use `tcb gateway policy set '<regoContent>'` |
| "permission get 命令已下线，不再执行实际操作" | `tcb permission get` is offline (retired) | Use `tcb gateway policy get` |
| "当前为 PG（PostgreSQL）环境，无旧网关鉴权策略" | Legacy entry query on a PG env (no request sent) | Read the Rego layers: `tcb gateway policy get --scope custom` / `--scope extension` |
| "当前环境已启用 OPA 鉴权引擎，旧网关鉴权策略不再生效" | Legacy entry query on an OPA env (`skippedReason: opa_authz_engine`) | Read the Rego layers with `tcb gateway policy get --scope ...` |
| "未查询到旧网关鉴权策略" | A real query returned zero legacy entries | Fine on `authpolicy`; on PG/OPA you end up in the guide branches instead |
| "当前无自定义策略内容" / "当前无平台注入策略内容" | That Rego layer has no value | Expected — `data.scopes.<name>.configured` is false; other layers may still apply |
| "查询网关鉴权策略列表失败：响应缺少策略数据" | SDK response carried no `Data` | Retry; if it persists upgrade `CloudBase CLI` — do not report "no policy" |
| "请提供 Rego 策略内容" | `gateway policy set` called with empty/whitespace content | Pass Rego inline or `-f <path>` |
| "regoContent 与 -f/--file 不能同时使用" | Both inline Rego and `-f` passed | Keep exactly one source |
| "策略文件不存在：<file>" | `-f` points to a missing file | Check the path |
| "当前环境无法交互确认，请添加 --yes 参数" | Non-interactive run without `--yes` | Add `--yes` |
| "当前无自定义策略，无需重置" | `gateway policy reset` with no custom Rego | Nothing to clear (`cleared: false`) |
| "设置 Rego 策略失败" / "读取鉴权策略失败" / "重置鉴权策略失败" | Invalid Rego syntax, wrong envId, or API error | Validate the Rego policy; confirm `--env-id` and login |
| JSON parse error | `--policies`/`--add-policies` not valid JSON array | Validate JSON before execution |
| Role update silently fails | Violating system role constraints | Check system role table — admin can't change policies, etc. |
| Legacy `tcb user` rejected on auth_v4 | auth_v4 guard (`CAPABILITY_UNAVAILABLE`, exit 3) | Use `tcb auth users …` (`auth.md`); `tcb user` remains for auth_v2/v3 only |

---

## Real-World Scenarios

### Scenario 1: Team Onboarding

```bash
tcb role list --type custom --env-id <envId>                           # confirm role exists
tcb role update --id <devRoleId> --add-users "<newUid>" --yes --env-id <envId>
tcb role get --id <devRoleId> --detail --env-id <envId>                # verify
```

### Scenario 2: Contractor Temporary Access + Revocation

```bash
# Grant
tcb role create --name "contractor-ro" --identity contractor_ro \
  --policies '["StoragesAccess"]' --env-id <envId>
tcb role update --id <roleId> --add-users "<contractorUid>" --yes --env-id <envId>

# Revoke on contract end
tcb role update --id <roleId> --remove-users "<contractorUid>" --yes --env-id <envId>
# legacy auth_v2/v3 (auth_v4: tcb auth users update <contractorUid> --status BLOCKED)
tcb user update <contractorUid> --status BLOCKED --env-id <envId>
```

### Scenario 3: Store RBAC (Owner / Manager / Clerk)

```bash
# Owner: full access + admin console
tcb role create --name "owner" --identity shop_owner \
  --policies '["FunctionsAccess",{"code":"owner_admin","name":"Admin Access","effect":"allow","expression":{"version":"1.0","statement":[{"action":"functions:/shop/admin/*","resource":"*","effect":"allow"}]}}]' \
  --env-id <envId>

# Clerk: POS only, deny refund
tcb role create --name "clerk" --identity shop_clerk \
  --policies '[{"code":"clerk_pos","name":"POS Only","effect":"allow","expression":{"version":"1.0","statement":[{"action":"functions:/shop/pos/*","resource":"*","effect":"allow"},{"action":"functions:/shop/pos/refund/*","resource":"*","effect":"deny"}]}}]' \
  --env-id <envId>

# Resource authorization baseline (separate from role policies!)
tcb gateway policy get --scope custom --env-id <envId>     # read custom Rego before changing anything
tcb gateway policy get --scope extension --env-id <envId>  # plus the platform-injected layer
```

> ⚠️ `tcb permission set --level ...` no longer works (offline). To change the resource baseline,
> author a Rego policy and apply it with `tcb gateway policy set` — and review it with the user first,
> because saving disables the legacy gateway authorization immediately.

### Scenario 4: A 403 That "Has No Policy"

```bash
# 1) The trap: an empty legacy list on a PG / OPA environment proves nothing
tcb gateway policy get --json --env-id <envId>
#    {"data":{"engine":"authpolicy","policies":[],"total":"0","skippedReason":"opa_authz_engine"}}
#    ← skippedReason present = no legacy request was sent

# 2) Read the layers that actually decide access
tcb gateway policy get --scope custom --json --env-id <envId>
tcb gateway policy get --scope extension --json --env-id <envId>

# 3) Only then attribute the 403 — to a Rego rule, not to "the route isn't open"
```

> ⚠️ Never answer "this environment has no authorization policy" from the legacy entries alone. Empty
> list + `skippedReason` present means the legacy API was skipped, not that nothing is enforced.
> In JSON, look for `data.engine` and `data.skippedReason` explicitly instead of inferring a skip from
> `RequestId` being absent.

---

## Self-Check

- [ ] `tcb` >= 3.10.1 for `tcb gateway policy`; used it instead of deprecated `tcb policy list/get/set`
- [ ] Did NOT use `tcb permission get/set` — those commands are **offline** and only print a migration notice
- [ ] Did NOT read an empty legacy entry list as "no policy" — checked `skippedReason` / `engine` explicitly
- [ ] On PG / OPA environments, read authorization via `tcb gateway policy get --scope custom|extension|all`
- [ ] `--json` parsed at `data.scopes.<name>.rego` / `data.scopes.<name>.configured` (`get` OPA), `data.engine` / `data.policies` / `data.skippedReason` (`get` legacy)
- [ ] For `gateway policy set`: Rego passed inline **or** `-f <path>` (not both), valid syntax, engine flips to `opa` one-way, user confirmed
- [ ] For `gateway policy reset`: confirmed with user; engine does not roll back to legacy gateway; saved current policy first if needed
- [ ] Non-interactive authorization writes passed `--yes`
- [ ] For `role create`: using `--policies`/`--users` (NOT `--add-*`)
- [ ] For `role update`: using `--add-*`/`--remove-*` (NOT `--policies`), `--id` is set
- [ ] For `role get`: exactly ONE of `--id`/`--identity`/`--name`
- [ ] System role constraints checked before update
- [ ] Policy JSON: `expression` is object (not string), has `version` + `statement`
- [ ] `--yes` added for CI; `--json` added for programmatic parsing
- [ ] Audited BOTH role policies AND the Rego resource policy (they are independent)
