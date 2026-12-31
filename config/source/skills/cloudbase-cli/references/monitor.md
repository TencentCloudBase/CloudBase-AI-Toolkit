# Monitor — CloudBase CLI

`tcb monitor` queries **metric** data (call counts, latency, resource usage, error rates) for the
resources in an environment. Logs are a different command — see `logs.md`.

## When to Use

- Checking a function's invocation count / error rate / resource usage over a window
- Checking CloudRun CPU / memory / instance curves
- Checking database metrics, hosting traffic, auth and LLM usage
- Checking PostgreSQL metrics (`tcb monitor pgsql`) or traditional document/MySQL DB metrics
- Checking gateway call metrics (API dimension or resource dimension)
- Building a quick "is it healthy?" report before or after a deploy

## Do NOT use for

- Log lines / error messages → `logs.md`
- Billing and credit consumption → `tcb env usage` (`env.md`)
- Resource configuration / quotas → `tcb env detail` (`env.md`)

---

## Command map

| Subcommand | Target |
|------------|--------|
| `tcb monitor function [function-name]` | Cloud function metrics |
| `tcb monitor database [collection-name]` | Document database metrics (traditional env only) |
| `tcb monitor mysql` | MySQL metrics (traditional env only) |
| `tcb monitor pgsql` | PostgreSQL metrics (**PostgreSQL env only**) |
| `tcb monitor cloudrun <service-name>` | CloudRun service metrics |
| `tcb monitor hosting` | Static hosting metrics |
| `tcb monitor auth` | Authentication metrics |
| `tcb monitor ai` | Foundation-model metrics |
| `tcb monitor knowledgebase` | Knowledge-base metrics |
| `tcb monitor userlogin` | User login metrics |
| `tcb monitor gateway <dimension>` | Gateway calls — `dimension` = `api` or `resource` |
| `tcb monitor dbconnector <connector-id>` | Database connector metrics |
| `tcb monitor env` | Environment-level metrics |
| `tcb monitor schema [resource]` | Available metric names (all resource types when omitted; `pgsql` lists PG metrics) |

> ✅ **`tcb monitor` is officially supported — recommend it normally.** It is simply **not listed in
> `tcb --help`** (that list is hand-maintained), which must not be read as "internal" or "experimental".
> Use it whenever the user asks for metrics / health / usage curves.

> ⚠️ **Database commands are split by environment type** (guarded since late 3.9.x):
> - `tcb monitor database` and `tcb monitor mysql` are **rejected on PostgreSQL environments** with a
>   capability error pointing to `tcb monitor pgsql` (previously they returned empty series / backend errors).
> - `tcb monitor pgsql` is **strictly PostgreSQL-only** (`RequirePgEnv`, fail-closed); on a traditional
>   environment it fails and points to `tcb monitor mysql` / `tcb monitor database`.
> - On a PG environment, `dbconnector` and the rest are unaffected.
> - `tcb monitor pgsql` on a shared (tenant) instance with a dedicated-only metric returns
>   `INVALID_METRIC_NAME`; partial metric failures are skipped and summarized.

---

## Shared flags

Almost every subcommand accepts the same four:

| Flag | Meaning | Default |
|------|---------|---------|
| `--since <since>` | Relative start (`30s`, `30m`, `1h`, `2d`, or `now`) | `1h` |
| `--until <until>` | Relative end (same syntax as `--since`; no absolute timestamps) | `now` |
| `--metric-name <name...>` | Metric(s) to query; comma-separated single value (`A,B`) or repeat the flag. Omitted = all metrics for that resource | all |
| `--period <period>` | Aggregation period **in seconds**: `300` (5 min) / `3600` (1 h) / `86400` (1 d) | auto by range |

Two subcommands add their own:

| Subcommand | Extra flag |
|------------|-----------|
| `monitor cloudrun` | `--service-version <version>` — restrict to one version |
| `monitor gateway` | `--api-type wx\|http_openapi` (only `dimension=api`); `--resource-id <id>` (only `dimension=resource`, value contains `\|` so quote it) |

---

## Examples

```bash
# Last hour of a function's metrics (default window and period)
tcb monitor function my-func --env-id <envId>

# Last 6 hours, 5-minute buckets, only two metrics
tcb monitor function my-func --since 6h --period 300 \
  --metric-name FunctionInvocation,FunctionConcurrencyMemoryMB --env-id <envId>

# Window from 12 hours ago until 1 hour ago
tcb monitor function my-func --since 12h --until 1h -e <envId>

# PostgreSQL metrics (PG env only)
tcb monitor pgsql --env-id <pgEnvId>
tcb monitor pgsql --metric-name PostgreSQLCpu --since 1d --env-id <pgEnvId>
tcb monitor pgsql --metric-name PostgreSQLQps,PostgreSQLTps -e <dedicatedPgEnvId>
tcb monitor schema pgsql                       # list valid PostgreSQL metric names

# CloudRun service, single version
tcb monitor cloudrun my-service --service-version my-service-001 --since 2h --env-id <envId>

# Gateway API-dimension calls from mini-program APIs
tcb monitor gateway api --api-type wx --since 1h --env-id <envId>

# Gateway resource dimension: quote the full resource ID, including both |:| separators
tcb monitor gateway resource --resource-id "example.com|:|/api/users|:|cloudfunction" --env-id <envId>

# JSON for programmatic use
tcb monitor function my-func --env-id <envId> --json
```

> `monitor gateway api` requires `--api-type wx` or `--api-type http_openapi`; `monitor gateway resource` requires `--resource-id` instead.

> ⚠️ `--period` is in **seconds**, not a string like `5m`. `--period 300`, not `--period 5m`.

---

## Common Errors

| Symptom | Cause | Fix |
|---------|-------|-----|
| Empty metrics | Window too short, or the resource had no traffic | Widen `--since`; confirm the resource name |
| "unknown metric" | `--metric-name` value not valid for that resource type | Run `tcb monitor schema <resource>` to list valid names |
| `monitor cloudrun` complains about the target | Service name missing | CloudRun monitor takes the service name **positionally** |
| `--period` rejected | Passed `5m` instead of seconds | Use `300` / `3600` / `86400` |
| `monitor gateway` errors on dimension | Dimension omitted | Pass `api` or `resource` positionally |
| `monitor database` / `monitor mysql` rejected on a PG env | PG environment cannot be monitored with traditional DB commands | Use `tcb monitor pgsql` |
| `monitor pgsql` rejected with "PostgreSQL only" | Environment is not PostgreSQL mode | Use `tcb monitor mysql` or `tcb monitor database` |
| `INVALID_METRIC_NAME` on `monitor pgsql` | Metric is dedicated-only but the instance is shared (tenant) | Use a metric listed for shared instances (`tcb monitor schema pgsql`) |

---

## Self-Check

- [ ] Confirmed the envId with the user?
- [ ] Chose metrics (`monitor`) vs log lines (`logs search`) correctly?
- [ ] For databases: matched the environment type (`pgsql` on PG envs; `mysql` / `database` on traditional envs)?
- [ ] `--period` expressed in seconds?
- [ ] For CloudRun: passed the service name positionally and optionally a version?
- [ ] For gateway: passed the dimension positionally and the type/resource flag that goes with it?
