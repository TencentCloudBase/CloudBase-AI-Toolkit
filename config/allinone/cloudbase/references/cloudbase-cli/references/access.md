# Access — CloudBase CLI

HTTP gateway access is managed by the `tcb gateway` command family (CLI 3.10.x+):

| Module | Commands | Purpose |
|--------|----------|---------|
| **Domains** | `tcb gateway domain list/add/update/delete` | Bind/unbind custom domains with TLS, protocol, domain-level headers |
| **Routes** | `tcb gateway route list/add/update/delete` | Map request paths to backend services (**environment level only**) |
| **CORS / safe domains** | `tcb gateway cors list/add/delete` — or `tcb env domain list/create/delete` | Security domains for cross-origin access |
| **Cache** | `tcb gateway cache get/set/purge/task` | Domain cache rules + CDN / EdgeOne cache purge |
| **Security** | `tcb gateway security get/set` | Access-control rules: BASIC (IP / Referer / UA) and PRECISE (HOST / METHOD / URL_PATH / FULL_URI / …) |
| **Auth policy** | `tcb gateway policy get/set/reset` | Rego authorization policy (see `permission.md`) |
| **Platform pool** | `--platform-id` flag on `tcb gateway domain *` only | Target a platform resource pool instead of one environment |

> ⚠️ **Old command families are deprecated — use `tcb gateway`.** Deprecated commands still run
> but print a deprecation warning to stderr and will be removed in 4.0.0:
>
> | Deprecated since | Old command | Replacement |
> |---|---|---|
> | 3.10.0 | `tcb routes list/add/edit/delete` | `tcb gateway route list/add/update/delete` |
> | 3.10.0 | `tcb domains ls/add/edit/rm` | `tcb gateway domain list/add/update/delete` |
> | 3.10.0 | `tcb domains cache purge/task` | `tcb gateway cache purge/task` |
> | 3.10.0 | `tcb service *` | `tcb gateway route *` / `tcb gateway domain *` (see Workflow 7) |
> | 3.10.1 | `tcb cors list/add/rm` | `tcb gateway cors list/add/delete` |
> | 3.10.1 | `tcb policy list/get/set` | `tcb gateway policy get/set/reset` |
>
> Version floor: `gateway domain/route/cache` since 3.10.0; `gateway cors/security/policy` since
> 3.10.1. On older CLI these subcommands do not exist — check `tcb --version` if a command is unknown.

> ⚠️ **Routes require the domain to exist first** — use the system default domain (omit `-d`), bind a
> custom domain via `tcb gateway domain add`, or let `tcb deploy` bind it from `cloudbaserc.json`
> `gateway.routes`.

> ⚠️ **Platform-pool mode: only `tcb gateway domain *` supports `--platform-id`.** Route, cache,
> CORS, security and policy commands are environment-scoped and have no `--platform-id`. Platform
> domain `add` only accepts wildcard domains (`*.example.com`) and does not support `NONE`
> (inherit wildcard).
>
> In platform mode pass `--platform-id` **instead of** `-e/--env-id` — the two are mutually exclusive
> (`-e <envId> 与 --platform-id <platformId> 不能同时使用`). Confirm with the user which one they mean.

> ⚠️ `tcb gateway cors` and `tcb env domain` are the **same capability** (both manage 环境安全域名)
> but take multiple values differently: `tcb gateway cors add "a.com,b.com"` accepts **comma or
> space** separated values, while `tcb env domain create "a.com/b.com"` uses a **slash**. Pick one
> pair and stay consistent. `tcb env domain` is **not** deprecated.

---

## When to Use

- Configuring CORS security domains for cross-origin access
- Binding, editing, or unbinding custom domains (incl. TLS, protocol, domain-level headers)
- Creating, editing, or deleting routing rules (path -> service mapping)
- Configuring domain cache rules, purging, and checking CDN/EdgeOne purge tasks
- Configuring HTTP gateway security protection rules (IP / Referer / UA / path / method access control)
- Managing OPA authorization policy (see `permission.md`)
- Setting up a complete domain + routing + CORS workflow
- Doing the **domain** part against a platform resource pool (`tcb gateway domain * --platform-id`)

## Do NOT use for

- Storage ACL permissions (use `references/storage.md`)
- Resource authorization policies / roles / users (use `references/permission.md`)
- Static file hosting deployment (use `references/hosting.md`)
- Web app deployment (use `references/app.md`)
- Environment API keys / login policy / env lifecycle (use `references/env.md`)

---

## Workflow 1: CORS / safe domains

```bash
# 1. List current security domains
tcb gateway cors list -e <envId> --json

# 2. Add domains (positional; comma or space separated; no protocol prefix)
tcb gateway cors add api.example.com -e <envId> --yes
tcb gateway cors add localhost:3000,dev.example.com,app.example.com -e <envId> --yes
tcb gateway cors add 'example.com,*.example.com' --dry-run -e <envId>

# 3. Remove custom domains (SYSTEM default domains cannot be deleted)
tcb gateway cors delete old.example.com -e <envId> --yes

# 4. Verify
tcb gateway cors list -e <envId> --json
```

Rules:

- Bare domains only: no `https://`, no path/query; optional `:port` (1-65535).
- Wildcard only in the left-most form `*.example.com` (one `*`).
- Max **50** security domains per environment; duplicates are rejected (SYSTEM domains are reported
  as already present).
- CORS domains do NOT auto-include subdomains — each subdomain must be added separately.
- `add` / `delete` accept `--dry-run`; `delete` refuses SYSTEM (default) domains.
- Use the kebab-case `--env-id`. `--envId` still resolves as a hidden deprecated alias but prints a
  deprecation warning on every call.

Equivalent via `tcb env domain` (not deprecated, slash-separated — see `env.md`):

```bash
tcb env domain list --env-id <envId>
tcb env domain create "example.com/example.cn" --env-id <envId>
tcb env domain delete --env-id <envId>
```

---

## Workflow 2: Custom domains

### List

```bash
tcb gateway domain list -e <envId> --json
tcb gateway domain list -e <envId> --limit 50 --offset 0
tcb gateway domain list -e <envId> --domain api.example.com
tcb gateway domain list --platform-id pf-xxx --json
```

`--limit` 1-1000 (default 20), `--offset` defaults to 0.

### Bind a custom domain

Runs a pre-check first; the domain must have ICP filing and a valid SSL certificate.

```bash
# Default access type DIRECT; --certid omitted -> search usable certificates by domain
# (exactly one match is auto-selected; multiple matches prompt interactively; none -> error)
tcb gateway domain add api.example.com --certid <certId> -e <envId>

# EdgeOne acceleration (after creation, TXT ownership verification may be required)
tcb gateway domain add api.example.com --access-type EO --certid <certId> -e <envId>

# Custom CNAME access (point your own CNAME record at the gateway; --certid resolves as usual)
tcb gateway domain add api.example.com --access-type CUSTOM -e <envId>

# Pre-check only
tcb gateway domain add api.example.com --certid <certId> --dry-run -e <envId>

# Return right after creation without waiting for provisioning
tcb gateway domain add api.example.com --certid <certId> --no-wait -e <envId>
```

- `--access-type`: `DIRECT` (default), `EO`, `CUSTOM`, `NONE` (inherit a wildcard domain).
- `--protocol`: `HTTP_AND_HTTPS` (default), `HTTP_TO_HTTPS`, `HTTPS_TO_HTTP`.
- After binding, set a CNAME record pointing the domain to the endpoint returned in the response.

### Inherit a wildcard domain (`--access-type NONE`)

When a platform or the current environment already has a wildcard domain such as `*.example.com`,
bind a precise subdomain without configuring a second certificate:

```bash
tcb gateway domain add api.example.com --access-type NONE -e <envId>
```

- With `NONE`, `--certid` and `--protocol` are ignored (and warned about) — do not look up a
  certificate ID.
- The subdomain must be inside the wildcard's coverage; otherwise the command reports that the parent
  wildcard domain was not found.
- `--platform-id` does not support `NONE`. Bind the wildcard itself in the platform pool instead.

### Update a domain

```bash
# Inspect first
tcb gateway domain list -e <envId> --domain api.example.com

# Preview the change
tcb gateway domain update api.example.com --certid <newCertId> --dry-run -e <envId>

# Apply (only explicit fields are submitted)
tcb gateway domain update api.example.com --certid <newCertId> -e <envId>
tcb gateway domain update api.example.com --protocol HTTP_TO_HTTPS -e <envId>
tcb gateway domain update api.example.com --disable -e <envId>
tcb gateway domain update api.example.com --access-type NONE -e <envId>

# Domain-level headers (custom domains): each supplied array replaces its entire group.
# Include entries you want to keep. Use [] to clear one group; omitted groups stay unchanged.
tcb gateway domain update api.example.com --add-response-header '[{"key":"X-Frame-Options","value":"DENY"}]' -e <envId>
tcb gateway domain update api.example.com --remove-request-header '["X-Debug"]' -e <envId>
```

`update` flags: `--certid`, `--access-type DIRECT|EO|CUSTOM|NONE`, `--protocol`,
`--enable` / `--disable`, `--add-request-header <json>`, `--remove-request-header <json>`,
`--add-response-header <json>`, `--remove-response-header <json>`, `--dry-run`, `--platform-id`.

> ⚠️ `--enable` and `--disable` are mutually exclusive final states, not toggles — pass exactly the one
> you mean.

### Unbind a domain

```bash
# Check for routes on this domain
tcb gateway route list -e <envId> -d api.example.com --json

# Delete routes first (if any)
tcb gateway route delete api.example.com -e <envId> -p /api/users --yes

# Preview and unbind domain
tcb gateway domain delete api.example.com --dry-run -e <envId>
tcb gateway domain delete api.example.com -e <envId>
```

- `domain delete` refuses while routes still exist (`域名 [x] 下仍有 N 条路由，无法解绑`).
- Platform mode: `tcb gateway domain add/update/delete/list --platform-id pf-xxx`; `add` only
  accepts wildcard domains (`*.example.com`), and `-e` / `--platform-id` are mutually exclusive.

---

## Workflow 3: Routing rules

### List routes

```bash
tcb gateway route list -e <envId> --json
tcb gateway route list -e <envId> -d api.example.com --json
tcb gateway route list -e <envId> -d api.example.com --path /api     # single-route detail
tcb gateway route list -e <envId> --target-type function --json
```

`--target-type`: `function` / `cloudrun` / `hosting` / `storage`; `--limit` 1-1000 (default 20,
paginated by domain), `--offset` defaults to 0.

### Create a route

```bash
# On the environment default domain (omit -d)
tcb gateway route add -e <envId> --path /api --target function:api

# On a bound custom domain, with route-level auth
tcb gateway route add -e <envId> -d api.example.com --path /v1/orders --target cloudrun:order-svc --auth

# Function version
tcb gateway route add -e <envId> --path /func-v2 --target function:order:2

# Static hosting with a static path prefix
tcb gateway route add -e <envId> --path /web --target hosting:staticstore --static-path /site

# Pre-check only
tcb gateway route add -e <envId> --path /api --target function:api --dry-run
```

- `--path` (required): must start with `/`; no wildcards.
- `--target` (required): `<type>:<name>[:<version>]`
  - `function:<name>[:<version>]` — cloud function (HTTP functions become `WEB_SCF`, event functions
    become `SCF`); version segment only for `function`.
  - `cloudrun:<serviceName>` — CloudBase Run service.
  - `hosting[:<name>]` — static hosting (name defaults to `staticstore`).
  - `storage[:<name>]` — cloud storage (always uses default name); at most one storage route per domain.
- `-d, --domain <domain>`: bound domain; omit to use the environment default domain. `-d '*'` is
  rejected (`* 泛域名不支持路由操作`).
- `--static-path <prefix>`: forwarding prefix inside static hosting (hosting only).
- `--auth`: enable route-level authentication (default off); `--no-cors-check`: disable route-level
  safe-domain check (default on); `--path-transmission`: enable path transmission (default off).
- `--disable`: create the route in disabled state (default enabled).
- Route-level auth is a per-path switch, not an environment-wide login mode.

### Update a route (incremental)

Locate the route with `--path` (+ `-d`; omitted domain = default domain). The path itself cannot be
changed; only flags you pass are submitted.

```bash
tcb gateway route update -e <envId> --path /api --qps 100
tcb gateway route update -e <envId> --path /api --qps 100 --qps-by client-ip --qps-value 10
tcb gateway route update -e <envId> -d api.example.com --path /api --target cloudrun:order-svc
tcb gateway route update -e <envId> --path /api --no-auth
tcb gateway route update -e <envId> --path /api --disable
tcb gateway route update -e <envId> --path /api --no-qps
tcb gateway route update -e <envId> --path /api --qps 100 --dry-run
```

Flags:

| Flag | Effect |
|------|--------|
| `--target <target>` | Replace the upstream resource; a missing version resets it to `$DEFAULT` |
| `--static-path <prefix>` | Hosting only: set/overwrite `PathRewrite` (cannot be cleared) |
| `--auth` / `--no-auth` | Enable / disable route-level auth (mutually exclusive) |
| `--cors-check` / `--no-cors-check` | Enable / disable route-level safe-domain check |
| `--path-transmission` / `--no-path-transmission` | Enable / disable path transmission |
| `--qps <qps>` | Total QPS limit, 100-100000 |
| `--qps-by client-ip\|user-id` + `--qps-value <n>` | Per-client limit (0-30), must be paired |
| `--no-qps` / `--no-qps-per-client` | Clear total / per-client QPS limit |
| `--add-request-header` / `--remove-request-header` / `--add-response-header` / `--remove-response-header` | Route-level headers (custom domains only). Each array replaces that group's entries, not individual keys; `[]` clears the group. |
| `--enable` / `--disable` | Enable / disable the route (mutually exclusive) |
| `--dry-run` | Show the before/after diff without submitting |

### Delete routes

```bash
tcb gateway route delete api.example.com -e <envId> -p /api/users --yes
tcb gateway route delete api.example.com -e <envId> -p /api,/v1/orders --dry-run
```

> ⚠️ `-p <paths>` is **required** and comma-separated for multiple paths; the domain is positional.
> Deleting a route keeps the domain binding.

---

## Workflow 4: Cache rules and cache purge

### View / set cache rules (domain level)

```bash
tcb gateway cache get -d static.example.com -e <envId>
tcb gateway cache get -d static.example.com --json

# Full replace
tcb gateway cache set -d static.example.com --rules '[
  {
    "description": "静态资源",
    "condition": { "target": "url_path", "matchType": "prefix", "values": ["/static/"] },
    "actions": [{ "type": "Cache", "cache": { "cacheTime": 86400, "maxAgeTime": 3600 } }]
  }
]' -e <envId> --yes

# Clear all custom rules
tcb gateway cache set -d static.example.com --rules '[]' -e <envId> --yes
```

Rule structure:

| Field | Meaning |
|-------|---------|
| `description` | Rule description (required) |
| `enable` | Whether enabled, default `true` |
| `condition` | `{ target: url_path \| file_extension \| full_uri, matchType: prefix \| suffix \| contains \| exact, values: string[] }` |
| `actions` | At least 1 action; at most one `Cache` and one `CacheKey` |

- `Cache`: `{ followOrigin: true }` | `{ noCache: true }` | `{ cacheTime, maxAgeTime }`
  (the three forms are mutually exclusive; custom time max `31536000` s).
- `CacheKey`: `{ fullURLCache: "on"|"off", queryStringSwitch: "on"|"off", queryStringAction: "includeCustom"|"excludeCustom", queryStringValues: string[] }`
  — EO domains only, max 30 params; `fullURLCache: "on"` and `queryStringSwitch: "on"` are mutually
  exclusive.
- `cache set` **replaces all** rules for the domain; rules run in array order and later rules have
  higher priority. `--dry-run` previews the diff.

### Purge cache and check tasks

```bash
# Purge exact URLs (default granularity)
tcb gateway cache purge https://static.example.com/a.js https://static.example.com/b.css -d static.example.com -e <envId>

# EdgeOne only: purge a directory prefix (a trailing / is auto-detected as prefix)
tcb gateway cache purge https://static.example.com/assets/ -d static.example.com -e <envId>

# EdgeOne only: purge an entire host; CI: block until finished
tcb gateway cache purge https://static.example.com -d static.example.com -t host -w -e <envId>

# Check tasks: without taskId lists the last 7 days; with taskId shows one task
tcb gateway cache task -d static.example.com -e <envId>
tcb gateway cache task task-abc123 -d static.example.com -e <envId>
tcb gateway cache task -d static.example.com -t prefix --limit 20 --offset 0 -e <envId>
```

| Flag | Meaning |
|------|---------|
| `-d, --domain <domain>` | Target domain (required) |
| `-t, --type <type>` | Granularity: `url` (exact, default) / `prefix` (directory) / `host` (whole domain) |
| `-c, --cache-type <cacheType>` | `cdn` / `eo` — auto-detected from how the domain is bound; normally omit |
| `-w, --wait` | (`purge` only) block until the refresh completes — use in CI |

> ⚠️ Purge targets are **positional**, the domain comes from `-d`. The domain must be bound with the
> CDN or EdgeOne access type.

---

## Workflow 5: Security protection (`tcb gateway security`)

Access-control rules per **custom domain** (BASIC / PRECISE). CLI 3.10.1+.

### View rules

```bash
tcb gateway security get -e <envId>                          # environment overview
tcb gateway security get -e <envId> -d api.example.com       # single domain detail
tcb gateway security get -e <envId> -d api.example.com --rule-type basic --json
tcb gateway security get -e <envId> -d api.example.com -o rules.json
tcb gateway security get -e <envId> -d api.example.com --rule-type precise -o precise.json
```

- `--rule-type` and `-o` require `-d`; `-o` exports the bare rules array (BASIC first, then
  PRECISE) and is mutually exclusive with `--json`.
- Rules containing `HEADER` conditions are skipped on export with a warning (`HEADER` is not open in
  this release; conditions are AND, so the whole rule is skipped rather than trimmed).

### Set rules

```bash
# Full replace: array is the complete rule set; each rule must declare ruleType
tcb gateway security set -d test.example.com -f rules.json -e <envId> --yes

# Scoped replace: only replaces that type; the other type is preserved
tcb gateway security set -d test.example.com --rule-type precise -f precise.json -e <envId> --yes

# Clear one type / all rules
tcb gateway security set -d test.example.com --rule-type basic --rules '[]' -e <envId> --yes

# Preview diff without submitting
tcb gateway security set -d test.example.com -f rules.json --dry-run -e <envId>

# Inline JSON (--rules and -f are mutually exclusive and one is required)
tcb gateway security set -d test.example.com --rules '[{"ruleType":"BASIC","description":"IP 黑名单","action":"DENY","conditions":[{"target":"CLIENT_IP","matchType":"EQ","values":["1.2.3.4"]}]}]' -e <envId> --yes
```

Rule object:

| Field | Required | Meaning |
|-------|:--------:|---------|
| `ruleType` | full mode: yes | `BASIC` (基础访问管控) / `PRECISE` (精准匹配规则); may be omitted with `--rule-type` |
| `description` | yes | Rule name, <= 128 bytes; duplicate names within the same type only warn |
| `enable` | no | Default `true` |
| `action` | no | `DENY` (拦截, default) / `OBSERVE` (观察) / `ALLOW` (放行) |
| `priority` | no | `PRECISE` only, 0-100 (smaller = higher priority); omitted in BASIC |
| `conditions` | yes | Array of conditions combined with AND |

Condition: `{ target, matchType, values }` — `target` / `matchType` are case-insensitive on input.

| Rule type | Conditions per rule | Max rules per domain | Targets | Priority |
|-----------|--------------------|----------------------|---------|----------|
| `BASIC` | exactly 1 | 50 | `CLIENT_IP` / `REFERER` / `UA` | not supported; array tail has highest priority |
| `PRECISE` | 1-20 | 5 | `HOST` / `CLIENT_IP` / `METHOD` / `UA` / `URL_PATH` / `FULL_URI` / `REFERER` | `priority` 0-100, default 0; same priority order `OBSERVE` > `ALLOW` > `DENY` |

Allowed `matchType` per target:

| Rule type | Target | Allowed matchType |
|-----------|--------|-------------------|
| `BASIC` | `CLIENT_IP` | `EQ` / `NE` |
| `BASIC` | `REFERER` / `UA` | all 8: `EQ` / `NE` / `WILDCARD_MATCH` / `WILDCARD_NOT_MATCH` / `EMPTY` / `NOT_EMPTY` / `EXISTS` / `NOT_EXISTS` |
| `PRECISE` | `CLIENT_IP` / `METHOD` | `EQ` / `NE` |
| `PRECISE` | `HOST` / `UA` / `URL_PATH` | `EQ` / `NE` / `WILDCARD_MATCH` / `WILDCARD_NOT_MATCH` |
| `PRECISE` | `FULL_URI` / `REFERER` | `EQ` / `NE` / `WILDCARD_MATCH` / `WILDCARD_NOT_MATCH` / `EMPTY` / `NOT_EXISTS` |

Values:

- Value-match types (`EQ` / `NE` / `WILDCARD_MATCH` / `WILDCARD_NOT_MATCH`): `values` required, <= 30
  values, each 1-1024 bytes.
- Empty-match types (`EMPTY` / `NOT_EMPTY` / `EXISTS` / `NOT_EXISTS`): do not pass `values`.
- `METHOD`: `GET` / `POST` / `HEAD` / `PUT` / `DELETE` / `TRACE` / `OPTIONS` / `CONNECT`
  (case-insensitive, normalized to uppercase).
- `CLIENT_IP`: IPv4 / IPv6 / CIDR; `0.0.0.0/0` and all-zero addresses are rejected.
- `URL_PATH` / `FULL_URI`: absolute path starting with `/`, no `//`; `FULL_URI` also allows query
  string and anchor.

Notes:

- Custom domains only — default domains are rejected (`默认域名不支持安全防护配置`), and domains in
  `PROCESSING` status are rejected.
- Validation reports all errors at once; array is stored BASIC first, PRECISE second.
- Submission asks for confirmation; non-interactive runs must pass `--yes`. Changes take 10-20
  minutes to become effective.

---

## Workflow 6: Auth policy (`tcb gateway policy`)

Rego authorization policy management (CLI 3.10.1+, replaces deprecated `tcb policy`). See
`permission.md` for details.

```bash
tcb gateway policy get -e <envId>                      # custom scope (default)
tcb gateway policy get --scope extension -e <envId>    # platform-injected policy
tcb gateway policy get --scope all -e <envId>
tcb gateway policy set -f policy.rego -e <envId> --yes # write custom Rego, takes effect immediately
tcb gateway policy reset -e <envId> --yes              # clear custom Rego, fall back to platform default
```

---

## Workflow 7: Legacy `tcb service` — deprecated (use `tcb gateway`)

`tcb service` targets the legacy API-gateway layer. It carries `deprecated` metadata since **3.10.0**
(`removeIn: 4.0.0`) and prints a deprecation warning; it still runs, but do not propose it for new
work.

| `tcb service` (deprecated) | Preferred equivalent |
|---|---|
| `service create -p <path> -f <fn>` | `tcb gateway route add --path <path> --target function:<fn>` |
| `service list` | `tcb gateway route list` |
| `service delete -p <path>` | `tcb gateway route delete <domain> -p <path>` |
| `service domain list` | `tcb gateway domain list` |
| `service domain unbind <domain>` | `tcb gateway domain delete <domain>` |
| `service auth switch` | `tcb gateway route update --path <path> --auth` / `--no-auth` |
| `service switch` | No env-level equivalent — toggle per route with `tcb gateway route update --enable` / `--disable` |

> ⚠️ **`tcb service domain bind` does not exist.** The command is declared in the CLI source but has no
> `@ICommand()` decorator (`// 暂时无法支持`), so it never registers. Use `tcb gateway domain add`.
>
> ⚠️ `tcb service switch` / `service auth switch` change the on/off state of a live access path or its
> authentication. Toggling auth off can expose an endpoint publicly — confirm with the user first.

---

## Complete Scenario: Domain + Routes + CORS + Security

```bash
ENV_ID="env-xxx"
DOMAIN="api.example.com"
CERT_ID="cert-abc123"

# 1. Add CORS for frontend
tcb gateway cors add app.example.com -e "$ENV_ID" --yes

# 2. Bind custom domain (pre-check + bind)
tcb gateway domain add "$DOMAIN" --certid "$CERT_ID" -e "$ENV_ID" --yes

# 3. Configure DNS CNAME (manual step)

# 4. Create routes
tcb gateway route add -e "$ENV_ID" -d "$DOMAIN" --path /api/users --target cloudrun:user-service
tcb gateway route add -e "$ENV_ID" -d "$DOMAIN" --path /api/fn --target function:my-function --auth

# 5. Block an IP with a BASIC security rule
tcb gateway security set -d "$DOMAIN" -e "$ENV_ID" --yes --rules '[
  {"ruleType":"BASIC","description":"IP 黑名单","action":"DENY","conditions":[{"target":"CLIENT_IP","matchType":"EQ","values":["1.2.3.4"]}]}
]'

# 6. Verify. The domain above uses DIRECT; cache purge is only available on CDN / EO domains.
tcb gateway cors list -e "$ENV_ID" --json
tcb gateway domain list -e "$ENV_ID" --domain "$DOMAIN" --json
tcb gateway route list -e "$ENV_ID" -d "$DOMAIN" --json
tcb gateway security get -e "$ENV_ID" -d "$DOMAIN" --json
```

### Teardown (reverse order)

```bash
# Delete routes first
tcb gateway route delete "$DOMAIN" -e "$ENV_ID" -p /api/users,/api/fn --yes

# Unbind domain
tcb gateway domain delete "$DOMAIN" -e "$ENV_ID" --yes

# Remove CORS entry
tcb gateway cors delete app.example.com -e "$ENV_ID" --yes
```

---

## Command Quick Reference

```bash
# Domains (supports --platform-id; platform add requires *.wildcard, no NONE)
tcb gateway domain list -e <envId> [--domain <domain>] [--limit N] [--offset N] [--json]
tcb gateway domain add <domain> [--certid <certId>] [--access-type DIRECT|EO|CUSTOM|NONE]
    [--protocol HTTP_AND_HTTPS|HTTP_TO_HTTPS|HTTPS_TO_HTTP] [--dry-run] [--no-wait]
tcb gateway domain update <domain> [--certid <id>] [--access-type ...] [--protocol ...]
    [--enable|--disable] [--add-request-header <json>] [--remove-request-header <json>]
    [--add-response-header <json>] [--remove-response-header <json>] [--dry-run]
tcb gateway domain delete <domain> [--dry-run]

# Routes (environment only; omit -d for the environment default domain)
tcb gateway route list -e <envId> [-d <domain>] [--path <path>] [--target-type function|cloudrun|hosting|storage] [--limit N] [--offset N] [--json]
tcb gateway route add -e <envId> --path <path> --target <type>:<name>[:<version>] [-d <domain>]
    [--static-path <prefix>] [--auth] [--no-cors-check] [--path-transmission] [--disable] [--dry-run]
tcb gateway route update -e <envId> --path <path> [-d <domain>] [--target ...] [--auth|--no-auth]
    [--cors-check|--no-cors-check] [--path-transmission|--no-path-transmission]
    [--qps N] [--qps-by client-ip|user-id --qps-value N] [--no-qps] [--no-qps-per-client]
    [--add-request-header <json>] [--remove-request-header <json>]
    [--add-response-header <json>] [--remove-response-header <json>] [--enable|--disable] [--dry-run]
tcb gateway route delete <domain> -p <paths> [--dry-run]        # paths comma-separated

# Cache (environment only)
tcb gateway cache get -d <domain>
tcb gateway cache set -d <domain> --rules '<json>' [--dry-run]   # full replace; '[]' clears
tcb gateway cache purge <targets...> -d <domain> [-t url|prefix|host] [-c cdn|eo] [-w]
tcb gateway cache task [taskId] -d <domain> [-t <type>] [-c cdn|eo] [--limit N] [--offset N]

# CORS / safe domains (same capability as tcb env domain)
tcb gateway cors list -e <envId> [--json]
tcb gateway cors add <domains...> -e <envId> [--dry-run]         # comma or space separated
tcb gateway cors delete <domains...> -e <envId> [--dry-run]      # SYSTEM domains cannot be deleted
tcb env domain list|create|delete --env-id <envId>               # slash-separated; NOT deprecated

# Security protection (3.10.1+, custom domains only)
tcb gateway security get [-d <domain>] [--rule-type basic|precise] [-o <file>] [--json]
tcb gateway security set -d <domain> (--rules <json> | -f <path>) [--rule-type basic|precise] [--dry-run]

# Auth policy (3.10.1+)
tcb gateway policy get [--scope custom|extension|all] -e <envId>
tcb gateway policy set [-f <path> | <regoContent>] -e <envId>
tcb gateway policy reset -e <envId>

# Platform resource pool (instead of -e; domain commands only)
tcb gateway domain list|add|update|delete ... --platform-id <platformId>

# Deprecated (still run, stderr warning, removed in 4.0.0) — do not use for new work:
#   tcb routes * (3.10.0), tcb domains * + domains cache * (3.10.0),
#   tcb service * (3.10.0), tcb cors * (3.10.1), tcb policy * (3.10.1)
```

---

## Common Errors

| Error | Cause | Fix |
|-------|-------|-----|
| `域名 [x] 尚未接入` | Domain is not bound to the HTTP gateway | `tcb gateway domain add` first, or omit `-d` to use the default domain |
| `域名 [x] 下仍有 N 条路由，无法解绑` | Unbinding a domain with routes | Delete all routes first (`tcb gateway route delete <domain> -p <paths>`) |
| `域名 [x] 下已存在路径 <path> 的路由` | Duplicate route path on `route add` | Use `tcb gateway route update --path <path>` |
| `请通过 -p, --path 指定要删除的路由路径` | `route delete` missing path | Pass `-p <path>` (comma-separated for multiple) |
| `* 泛域名不支持路由操作` | `-d '*'` passed to route commands | Pass a concrete domain or omit `-d` |
| `域名 [x] 不存在` | Domain not bound in this env/pool | `tcb gateway domain list` to verify |
| `默认域名不支持安全防护配置` | Security rules on the default domain | Bind a custom domain first |
| `域名 [x] 正在配置下发中，请稍后重试` | Domain status is `PROCESSING` | Wait until status is normal |
| `平台版资源池仅支持泛域名接入` | Platform `domain add` with a non-wildcard domain | Use a `*.example.com` wildcard |
| `平台版资源池不支持继承泛域名` | `--access-type NONE` with `--platform-id` | Use `DIRECT` / `EO` / `CUSTOM` or drop `--platform-id` |
| `-e <envId> 与 --platform-id <platformId> 不能同时使用` | Both target flags supplied | Pass exactly one |
| `以下安全域名不合法` | Protocol prefix / path / bad wildcard | Bare domain only; wildcard only `*.example.com` |
| `证书 xxx 不存在` | Invalid cert ID | Get the correct ID from the Tencent Cloud SSL console |
| `域名未备案` | Domain lacks ICP filing | Complete ICP filing first |
| `error: unknown option '--platform-id'` | Platform mode on route/cache (not supported) | Use `tcb gateway domain * --platform-id` only for domain operations |
| User asks whether `tcb service` is still OK | Deprecated since 3.10.0 | Recommend `tcb gateway route` / `tcb gateway domain` equivalents |

---

## Self-Check

- [ ] `tcb` >= 3.10.0 for `gateway domain/route/cache`; >= 3.10.1 for `gateway cors/security/policy`
- [ ] Used `tcb gateway *` commands, not deprecated `tcb routes` / `tcb domains` / `tcb cors` / `tcb service` / `tcb policy`
- [ ] CORS: domain format has no protocol prefix (`api.example.com`, not `https://api.example.com`); wildcard only `*.example.com`
- [ ] Domains: SSL certificate ID is ready (`--certid`) unless `--access-type NONE`
- [ ] Domains: domain has ICP filing completed
- [ ] Routes: target domain exists (default or bound); `--target` uses `<type>:<name>[:<version>]`; `-d '*'` not used
- [ ] Routes: use `route add` for new paths, `route update` for existing paths
- [ ] Unbind sequence: delete routes first, then unbind domain
- [ ] Security: custom domain only; `condition.target`/`matchType` allowed by rule type; `values` only for value-match types
- [ ] Cache: `cache set --rules` replaces all rules (`[]` clears); purge targets positional, `-d <domain>` set
- [ ] For platform pools: used `tcb gateway domain * --platform-id` and passed exactly one of `-e` / `--platform-id`
- [ ] Added `--yes` for CI; `--json` for programmatic parsing
