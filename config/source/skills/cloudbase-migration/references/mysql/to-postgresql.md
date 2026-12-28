# Convert MySQL to CloudBase PostgreSQL

Use this file only after Stage 0 recorded `convert-to-pg` in [`index.md`](./index.md). Target is CloudBase **PostgreSQL 17**. This is a heterogeneous conversion. It is **not** a `cloudbase-migrate` provider and **not** PostgreSQL DTS.

Supabase and Neon document the same split: MySQL → PostgreSQL uses external **`pgloader`**, while `pg_dump` / DTS-style replication stay on PostgreSQL sources.

## Forbidden paths

- Do **not** run `cloudbase-migrate` with a MySQL URL, `--source-provider mysql`, or `source.provider: supabase`.
- Do **not** apply [`../_shared/dts.md`](../_shared/dts.md). Those templates set `SrcDatabaseType` / `DstDatabaseType` / `DatabaseType` to `postgresql`. DTS data migration **into PostgreSQL** is PostgreSQL → PostgreSQL only ([571/58686](https://cloud.tencent.com/document/product/571/58686)).
- Do **not** treat DTS sync MySQL → TDSQL PostgreSQL V2 ([571/58366](https://cloud.tencent.com/document/product/571/58366)) as the default CloudBase path. That mode is ticket-gated, DML-only, requires a pre-created schema, and lists TencentDB MySQL → TDSQL PostgreSQL V2. CloudBase PG 17 is not documented as that target.
- Do **not** wrap `pgloader` or `mysqldump` inside `@cloudbase/migration-tool`. The skill documents the external tools; the operator runs them.
- Do **not** run a bare `pgloader "$MYSQL_URL" "$PG_URL"` (or any two-URL CLI form). MySQL defaults include `include drop`, which `DROP ... CASCADE`s same-name target tables and dependent objects. Expanding credential URLs into argv also leaks secrets into process lists and shell history.

## Primary online path: `pgloader`

`pgloader` reads MySQL, creates PostgreSQL tables/indexes, casts types, loads with `COPY`, and resets sequences. Official reference: <https://pgloader.readthedocs.io/en/latest/ref/mysql.html>.

### Target safety gate (required before any load)

Complete **one** of these before writing:

1. **Verified empty isolated target.** Confirm the destination database/schema has **no** user tables that collide with the MySQL source names. Prefer an empty database or a non-production `EnvId`. Record the probe output in the Stage 0 ledger.
2. **Reviewed `include no drop` load.** If the target is not proven empty, the `.load` file **must** use `WITH include no drop` (and must not use `truncate` unless the user explicitly approved truncation). Run a collision check first: list MySQL table names and target `pg_class` / `information_schema.tables` names; stop on any overlap until the user chooses rename, skip, or an approved drop.

`include drop` is allowed **only** on a verified empty isolated target **and** after the user explicitly approved dropping same-name tables. A failed or partial load is **not** permission to retry with `include drop`. Destructive retries need a fresh explicit approval.

Preserve existing target objects by default, matching [`../_shared/prerequisites.md`](../_shared/prerequisites.md).

### Credentials stay off argv

Pass MySQL and PostgreSQL URLs through the environment. Write them into a private load file; do **not** pass the URLs as `pgloader` arguments.

```bash
# MYSQL_URL and PG_URL are already in the environment. Do not echo them.
# printf is a shell builtin, so the URLs stay off external argv.
# The subshell EXIT trap always removes the credential file and keeps pgloader's status.
(
  umask 077
  LOAD_FILE="$(mktemp "${TMPDIR:-/tmp}/cloudbase-mysql-pgloader.XXXXXX")"
  trap 'rm -f "$LOAD_FILE"' EXIT
  chmod 600 "$LOAD_FILE"
  {
    printf '%s\n' 'LOAD DATABASE'
    printf '     FROM %s\n' "$MYSQL_URL"
    printf '     INTO %s\n' "$PG_URL"
    # Default to include no drop. Switch to include drop only after the safety gate above.
    printf '%s\n' ' WITH include no drop, create tables, create indexes, reset sequences;'
  } > "$LOAD_FILE"
  pgloader "$LOAD_FILE"
)
```

Do **not** append a trailing `rm -f "$LOAD_FILE"` after `pgloader`: in default Bash that masks a non-zero `pgloader` status, while `bash -e` can exit before `rm` and leave the credential file behind. After the run, confirm the load file is gone. Never commit `.load` files, never print `MYSQL_URL` / `PG_URL`, and never put passwords in git, logs, or process arguments.

Operator checklist:

1. Confirm the target environment is CloudBase PostgreSQL and that a reachable TCP endpoint exists. Use [`../supabase/network.md`](../supabase/network.md) for PG network/SSL facts; do not invent hostnames.
2. Pass the target safety gate above.
3. Run `pgloader` against the `chmod 600` load file only.
4. Review `pgloader` output for table errors before cutover. A zero-error summary is still not CP3/CP4.

## Offline escape hatch: `mysqldump` + dialect rewrite

Use this when the source cannot stay online for `pgloader`, or when the operator must review SQL by hand.

1. Dump schema and data from MySQL (`mysqldump` or DMC SQL export for CloudBase-hosted MySQL). Pass dump credentials through a defaults file or environment, not argv.
2. Rewrite MySQL dialect to PostgreSQL **before** applying it to CloudBase PG. Do not feed raw MySQL dump SQL to `psql`.
3. Load the rewritten SQL into the target PG only after the same empty-target / collision gate, then run the post-load checks below.

This hatch is operator-driven. The skill does not orchestrate dump binaries.

## Type, charset, and object review

Inspect and rewrite at least:

| MySQL | PostgreSQL handling |
| --- | --- |
| `utf8` / `utf8mb4` | Target `UTF8`; confirm emoji and supplementary characters survived |
| `ENUM` / `SET` | `CHECK` constraint, lookup table, or native enum — pick one and document it |
| `AUTO_INCREMENT` | `GENERATED ... AS IDENTITY` or `serial`; then align sequences |
| `DATETIME` / `TIMESTAMP` zero dates (`0000-00-00`) | Convert to `NULL` or a documented sentinel; PostgreSQL rejects zero dates |
| `TINYINT(1)` | `boolean` only when the column is truly boolean |
| Stored procedures, functions, triggers, events, definers | Rewrite or drop; MySQL routines are not portable as-is |
| `_openid` + MySQL security rules | Do **not** copy as the PG auth model. Recreate access with PostgreSQL RLS |

Freeze writes (or accept a documented lag window) before the final load. After load, audit every owned sequence (`last_value >= max(pk)`), matching the spirit of [`../_shared/acceptance.md`](../_shared/acceptance.md) even though tool `verify` is out of scope.

## After the load

- Application queries, RLS, `app.rdb()`, and PG Storage routing go to [`../../../postgresql-development-cloudbase/SKILL.md`](../../../postgresql-development-cloudbase/SKILL.md).
- Do not use `queryMysqlDatabase` / `manageMysqlDatabase` / `tcb db` MySQL commands on the PG target.
- Record ledger rows: tool `verify` = `out-of-scope` for the MySQL source; row counts, sample queries, app smoke (CP3), and cutover freeze (CP4) = `manual` until evidenced.
- Public overview pages may still describe CloudBase relational targets as MySQL. This skill pack is authoritative: new relational work and PG-mode environments use PostgreSQL.
