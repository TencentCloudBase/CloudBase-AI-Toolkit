# Schema & PostgreSQL — CloudBase CLI

Schema-definition tooling and PostgreSQL management exposed by the CLI: the low-code **data model**
sync (`tcb db model`), generated TypeScript types (`tcb sync-model-dts`), and the **PostgreSQL**
command tree under `tcb postgres` (alias `tcb pg`) — `query`, `migration`, `realtime`, `backup`,
`instance`, `task` and `pgdoc enable`.

## When to Use

- Syncing data-model definitions between local files and the cloud
- Generating TypeScript type definitions from the data model
- Running SQL against a PostgreSQL environment (`tcb postgres query`)
- Managing PostgreSQL migrations from the terminal or CI
- Managing PostgreSQL Realtime (`enable` / `get` / `set`)
- Backing up / restoring a PostgreSQL instance, inspecting the instance, resizing / restarting / upgrading it
- Tracking asynchronous PostgreSQL tasks, enabling the pgdoc (Document) extension

## Do NOT use for

- **Designing** a data model (ER diagrams, multi-entity modelling) → `../postgresql-development-cloudbase/SKILL.md`
  (deprecated; for new work prefer PostgreSQL DDL)
- **PostgreSQL schema design, RLS, queries workflow** → `../postgresql-development-cloudbase/SKILL.md`
- MySQL instance / backup operations → `mysql.md`
- NoSQL collection data operations → `nosql.md`
- Function config in `cloudbaserc.json` → `config.md` / `functions.md`

---

## Environment guards (read first)

| Command family | Allowed environment | Otherwise |
|---|---|---|
| `tcb postgres …` (`tcb pg …`) | **PostgreSQL mode only** (`RequirePgEnv`, fail-closed) | Rejected with a "PostgreSQL only" capability error |
| `tcb db model …` / `db nosql …` / MySQL `db backup|instance|monitor` | **Traditional (non-PG) only** | Rejected with a "traditional mode only" capability error |

`tcb db pg migration *` and `tcb db pg realtime *` are **deprecated** (since 4.0.0, removeIn 5.0.0)
and only work on PG environments. Always use the newer `tcb postgres` equivalents in scripts,
examples and agent output.

---

## Data model (`tcb db model`)

Local definitions live in `database-schemas/` by default. Traditional (non-PG) environments only.

```bash
tcb db model list                        # list all cloud-side data models
tcb db model list --json

tcb db model pull                        # choose models interactively; use -n in scripts
tcb db model pull -n user,order          # only the named models (comma-separated)
tcb db model pull -d ./database-schemas  # custom local directory

tcb db model push                        # local -> cloud (all models in the dir)
tcb db model push -n user,order
tcb db model push -d ./database-schemas
```

| Flag | Meaning |
|------|---------|
| `-d, --dir <dir>` | Local directory holding model definitions, default `database-schemas` |
| `-n, --name <name>` | Comma-separated model identifiers; without this flag, pull prompts for a selection and push reads all local model JSON files |

> ⚠️ `tcb db list` / `tcb db pull` / `tcb db push` are **deprecated aliases** of
> `tcb db model list` / `pull` / `push`. They still run but print a migration warning — use the
> `db model` form so the user is not told about a soon-to-be-removed command.

> ⚠️ `db model push` writes model definitions to the cloud. Run `db model list` and show the diff
> intent to the user first; a wrong push changes the live model.

### Generate TypeScript types

```bash
tcb sync-model-dts --env-id <envId>
```

Writes type-definition files for the cloud data model so application code can import them.
It needs a real envId (`requiredEnvId: true`).

> ℹ️ Still available in 3.11.0 (primary command). A later 4.0 cleanup folds this command into
> `tcb db model pull` — if `sync-model-dts` is rejected on a newer CLI, use `tcb db model pull`.

---

## PostgreSQL (`tcb postgres`, alias `tcb pg`)

> ⚠️ **PostgreSQL is a different data plane.** Do not drive a PG environment through `mysql.md` /
> `nosql.md`. This reference only covers the CLI surface; for the migration *workflow*, conflict
> handling, RLS and application patterns, read `../postgresql-development-cloudbase/SKILL.md`.

### Command map

| Subcommand | Purpose |
|---|---|
| `tcb postgres query --sql <sql> [--role <role>]` | Execute SQL on the PG instance |
| `tcb postgres migration new\|list\|fetch\|up\|repair` | Migration lifecycle (default: `cloudbase/migrations/`) |
| `tcb postgres realtime enable\|get\|set` | Realtime (Supabase-style) service and config |
| `tcb postgres backup list\|restore` | Data backups and restore |
| `tcb postgres instance describe\|resize\|restart\|upgrade` | PG instance lifecycle |
| `tcb postgres task list\|get` | Async PostgreSQL task tracking |
| `tcb postgres pgdoc enable` | Enable the Document (pgdoc) extension |

All of these are guarded by `RequirePgEnv` — run against a non-PG environment and they fail with a
"PostgreSQL only" capability error. Async write commands wait for the terminal state by default and
exit non-zero on failure/timeout; `--no-wait` skips only the final wait (env checks, prechecks and
confirmation still run).

### `tcb postgres query`

```bash
tcb postgres query -e <envId> --sql "select id, name from public.orders limit 10"
tcb postgres query -e <envId> --sql "select 1" --json

# Run as another role (e.g. to author an RLS policy as postgres)
tcb postgres query -e <envId> --role postgres \
  --sql "create policy p_owner on public.orders for select to authenticated using (user_id = auth.uid())"
```

| Flag | Meaning |
|------|---------|
| `-s, --sql <sql>` | **Required** SQL statement |
| `--role <role>` | Execute as the given PG role (default: service role) |

> ⚠️ Mutations (`INSERT` / `UPDATE` / `DELETE` / DDL) take effect immediately. Show the SQL to the
> user before executing; there is no `--dry-run` / `--read-only` flag on this command.

### Migrations

Migration files are named `<YYYYMMDDHHMMSS>_<name>.sql`. The CLI uses the first non-empty string in
`cloudbaserc.json` → `database.migrations`: a `.sql` entry selects its parent directory; otherwise the
entry is the directory. Paths resolve from the project root. The fallback is `cloudbase/migrations/`.
Check the configured directory before moving files or mixing CLI and MCP.

```bash
tcb postgres migration new add_user_table     # scaffold a new migration file
tcb postgres migration list                   # local + remote status
tcb postgres migration list --remote-only     # remote-applied only
tcb postgres migration list --remote-only --limit 100 --offset 0

tcb postgres migration fetch                  # remote history -> local files
tcb postgres migration fetch 20261016120000   # one version
tcb postgres migration fetch --force          # overwrite existing local files
tcb postgres migration fetch --dry-run        # preview only

tcb postgres migration up                     # apply pending migrations (waits for completion)
tcb postgres migration up --dry-run           # preview pending migrations
tcb postgres migration up --include-all       # allow out-of-order (backfill) versions
tcb postgres migration up --no-wait           # submit and return accepted status immediately

tcb postgres migration repair <version> --status applied  --reason "manual fix"
tcb postgres migration repair <version> --status reverted --reason "manual fix" --dry-run
```

| Command | Flags |
|---------|-------|
| `new <name>` | — (creates `<version>_<name>.sql` in the resolved migration directory) |
| `list` | `--remote-only`, `--limit <n>` (1-500, default 100), `--offset <n>` — `--limit/--offset` are **only** valid together with `--remote-only` |
| `fetch [version]` | `-f/--force` (overwrite local), `--dry-run` |
| `up` | `--dry-run`, `--include-all`, `--no-wait` |
| `repair <version>` | `--status applied\|reverted` (**required**), `--reason <text>` (**required**), `--dry-run` |

> ⚠️ `--include-all` applies versions **older** than the latest applied one. Use it only for branch
> merges / backfills the user explicitly asked for — never for routine work.

> ⚠️ `repair` rewrites recorded migration state, not the database. It does **not** run SQL. Always
> `--dry-run` first and get the user's approval, because it can desynchronise history from reality.

### Realtime (`tcb postgres realtime`)

```bash
tcb postgres realtime enable -e <envId>              # enable (waits for schema ready)
tcb postgres realtime enable -e <envId> --no-wait
tcb postgres realtime get -e <envId>
tcb postgres realtime get -e <envId> --json

# set only sends explicitly passed items (partial update)
tcb postgres realtime set -e <envId> \
  --max-concurrent-users 500 --max-payload-size-in-kb 1024 \
  --no-presence --yes
tcb postgres realtime set -e <envId> --suspend --yes
tcb postgres realtime set -e <envId> --no-suspend --yes
```

| Flag | Meaning |
|------|---------|
| `--suspend` / `--no-suspend` | Suspend (drop all connections, reject new ones) / resume service |
| `--private-only` / `--no-private-only` | Private channels only / allow public + private channels |
| `--presence` / `--no-presence` | Enable / disable Presence |
| `--max-concurrent-users <n>` | Max concurrent users (server cap 15000) |
| `--max-events-per-second <n>` / `--max-joins-per-second <n>` / `--max-bytes-per-second <n>` | Rate limits |
| `--max-channels-per-client <n>` / `--max-presence-events-per-second <n>` / `--max-payload-size-in-kb <n>` | Per-client / payload limits |
| `--connection-pool <n>` / `--postgres-changes-pool <n>` | DB / Postgres Changes connection pool sizes |
| `--no-wait` (on `set`) | Return accepted immediately instead of waiting for config convergence |

> ⚠️ `realtime set` in `--json` / non-interactive mode must pass `--yes`. `enable` waits for the
> schema to finish initializing unless `--no-wait` is given.

### Backup & restore (`tcb postgres backup`)

```bash
# List backups (newest first by default)
tcb postgres backup list -e <envId> --json
tcb postgres backup list -e <envId> --backup-id <id>
tcb postgres backup list -e <envId> --range 7d
tcb postgres backup list -e <envId> \
  --start-date "2026-11-01 00:00:00" --end-date "2026-11-30 23:59:59" \
  --order-by StartTime --order desc --limit 50 --offset 0

# Check the restorable time window first
tcb postgres backup restore -e <envId> --show-recovery-window

# Preview one source: a backup set OR a point in time
tcb postgres backup restore -e <envId> --backup-id <backupId> --dry-run
tcb postgres backup restore -e <envId> --time "2026-11-17 09:30:00" --dry-run

# After approval, repeat the chosen command without --dry-run. Add --no-wait to return the task ID.
```

`backup restore` rules:
- `--backup-id` and `--time` are **mutually exclusive and exactly one is required** (unless `--show-recovery-window`).
- `--time` is UTC+8, format `YYYY-MM-DD` or `YYYY-MM-DD HH:mm:ss` (date-only = `00:00:00`).
- `--show-recovery-window` cannot be combined with `--backup-id`, `--time`, `--dry-run` or `--no-wait`.
- `--dry-run` and `--no-wait` are mutually exclusive.
- Only submission needs confirmation (`--yes` for JSON / non-interactive runs), not the preview or recovery-window query.

Restore copies the instance's **default database** to a new database named `<default_db>_bak_<timestamp>`.
It does **not** overwrite the original database or rewind the instance. Both `backup list` and `restore`
require a dedicated instance with local SSD storage (`PHYSICAL_LOCAL_SSD`).

### Instance management (`tcb postgres instance`)

```bash
tcb postgres instance describe -e <envId>
tcb postgres instance describe -e <envId> --json

# Resize (dedicated instances only)
tcb postgres instance resize -e <envId> --list-specs          # read-only: list available specs
tcb postgres instance resize -e <envId> --spec "2 core 4 GiB" --storage 100 --dry-run
tcb postgres instance resize -e <envId> --spec "2 core 4 GiB" --storage 100 --yes
tcb postgres instance resize -e <envId> --storage 200 --yes   # storage-only change

# Scheduled switch (UTC+8 same day; 30 minutes ~ 2 hours window)
tcb postgres instance resize -e <envId> --spec "2 core 4 GiB" --storage 100 \
  --switch-tag scheduled --switch-start 01:00:00 --switch-end 02:00:00 --yes

# Upgrade shared (tenant) instance to dedicated
tcb postgres instance upgrade -e <envId> --yes
tcb postgres instance upgrade -e <envId> --spec "1 core 2 GiB" --storage 20 --yes

# Restart (waits for task end by default)
tcb postgres instance restart -e <envId> --yes
tcb postgres instance restart -e <envId> --no-wait --yes --json
```

| Command | Key flags / rules |
|---------|-------------------|
| `describe` | No extra flags; shows status / version / kernel / spec / storage / network / switch window |
| `resize` | `--list-specs` (read-only, mutually exclusive with all write flags); `--spec <name>` (match by spec name or `SpecCode`, e.g. `"2 core 4 GiB"` / `pg.it.medium4`); `--storage <n>` GB in steps of 10 within the spec range; `--switch-tag immediate\|scheduled` (default `immediate`); `--switch-start/--switch-end HH:mm:ss` only with `scheduled`; `--dry-run` and `--no-wait` mutually exclusive. **Shared instances are not supported — use `upgrade`.** |
| `upgrade` | Shared → dedicated only. Defaults: 1 core 2 GiB / 20 GB. `--spec`, `--storage`, `--switch-tag`, `--switch-start`, `--switch-end`, `--no-wait`. No precheck (`--dry-run` not available). |
| `restart` | `--no-wait`. Confirm with the user (brief service interruption). |

> ⚠️ `resize` and `upgrade` are billed at the target spec and cause a brief (seconds) disconnect at
> switch time. Operations require the instance to be `running` / `limited run`; transitional states
> are rejected. Scheduled switch does not poll for completion (acts like `--no-wait`).
>
> ⚠️ `--switch-tag scheduled` requires both `--switch-start` and `--switch-end`; passing either time
> without `scheduled` is rejected rather than ignored.

### Task tracking (`tcb postgres task`)

```bash
tcb postgres task list -e <envId> --json
tcb postgres task list -e <envId> --type <taskType> --limit 20 --offset 0
tcb postgres task get <taskId> -e <envId>
```

`task list` supports `--type <type>`, `--limit <n>` (1-100), `--offset <n>`. Use this to inspect
backup / restore / resize / restart tasks when a command was run with `--no-wait`.

### Document extension (`tcb postgres pgdoc enable`)

```bash
tcb postgres pgdoc enable -e <envId> --dry-run   # read the environment and current plugin status only
```

`--dry-run` does not submit enablement, so it cannot predict a coexistence conflict or a required
restart. Export and verify a backup of any existing document data first. Enable pgdoc on the target
before importing into `pgdoc_data`, then validate the migrated data; see `../../postgresql-development-cloudbase/references/pgdoc.md`.

> ⚠️ With an existing document database, accepting the switch clears its data without migrating it.
> On a dedicated instance, enablement may also change `shared_preload_libraries` and restart the
> instance, briefly interrupting connections. **Even without `--force`, `--yes` can approve both
> prompts automatically** (`CLOUDBASE_CI=1` has the same effect). Obtain explicit approval for data
> loss and any restart before running without `--dry-run`; do not add `--yes` just to avoid a prompt.

---

## Command Quick Reference

```bash
tcb db model list                         # List cloud data models (non-PG envs)
tcb db model pull [-n a,b] [-d <dir>]     # Model definitions: cloud -> local
tcb db model push [-n a,b] [-d <dir>]     # Model definitions: local -> cloud
tcb sync-model-dts --env-id <id>          # Generate TS type definitions

tcb postgres query -e <id> --sql "<sql>" [--role <role>]

tcb postgres migration new <name>         # Scaffold a migration
tcb postgres migration list [--remote-only]
tcb postgres migration fetch [version] [--force] [--dry-run]
tcb postgres migration up [--dry-run] [--include-all] [--no-wait]
tcb postgres migration repair <version> --status <s> --reason <r> [--dry-run]

tcb postgres realtime enable|get|set
tcb postgres backup list|restore
tcb postgres instance describe|resize|restart|upgrade
tcb postgres task list|get
tcb postgres pgdoc enable [--dry-run]
```

---

## Common Errors

| Error | Cause | Fix |
|-------|-------|-----|
| `db pull` prints a deprecation warning | Old alias | Use `tcb db model pull` |
| `--limit` rejected on `migration list` | Used without `--remote-only` | Add `--remote-only`, or drop the pagination flags |
| `migration up` skips a version | Version older than latest applied | Intentional; pass `--include-all` only if the user asked for a backfill |
| Migration file not found | Files outside the CLI's migration directory | Check `database.migrations` first; if unset, look in `cloudbase/migrations/` |
| PG commands behave oddly / RLS denies / "traditional mode only" errors | PG environment driven like a NoSQL/MySQL env (or vice versa) | Use `tcb postgres …` on PG; `tcb db model/nosql/mysql` only on traditional envs; see `../postgresql-development-cloudbase/SKILL.md` |
| Deprecation warning for `db pg migration` / `db pg realtime` | Old path | Switch to `tcb postgres migration …` / `tcb postgres realtime …` |
| `resize` fails on a shared instance | Shared (tenant) instances cannot be resized | Use `tcb postgres instance upgrade` |
| `resize --switch-start` rejected | Missing `--switch-tag scheduled`, or wrong format/window | Add `--switch-tag scheduled`, use `HH:mm:ss`, 30 min ~ 2 h same-day window |
| `backup restore` validation error | Both or neither of `--backup-id` / `--time`, or `--show-recovery-window` mixed with restore flags | Pick exactly one source; use `--show-recovery-window` alone |
| `sync-model-dts` says envId missing | It requires `-e/--env-id` | Pass an explicit envId |

---

## Self-Check

- [ ] Confirmed the environment's data plane (traditional vs PostgreSQL) before choosing a command?
- [ ] Used `tcb postgres …` (not deprecated `tcb db pg …`) for PG operations?
- [ ] For model pushes: showed the user what will change?
- [ ] For mutations in `postgres query`: showed the SQL and confirmed with the user?
- [ ] For `migration up`: ran `--dry-run` first?
- [ ] For `--include-all`: confirmed with the user that an out-of-order apply is intended?
- [ ] For `migration repair`: `--dry-run` + explicit approval (it rewrites recorded state only)?
- [ ] For backup restore or instance resize: previewed with `--dry-run`? For upgrade, restart or realtime set: reviewed the target and impact, then obtained approval?
- [ ] Before enabling pgdoc: verified the export and obtained approval for a possible destructive switch and restart? After enabling: imported and validated the data?
- [ ] For PG design / migration workflow: handed over to the PostgreSQL skill instead of improvising?
