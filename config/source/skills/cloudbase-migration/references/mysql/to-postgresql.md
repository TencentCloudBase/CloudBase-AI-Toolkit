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

`pgloader` reads MySQL, creates PostgreSQL tables/indexes, casts types, loads with `COPY`, and resets sequences. Official reference: <https://pgloader.readthedocs.io/en/latest/ref/mysql.html>. That page currently shows newer JDBC/`v4` examples; do not assume a distro package matches those docs.

### Packaged `pgloader` vs MySQL 8 (required preflight)

A live MySQL **8.0.46** → PostgreSQL **17.12** run showed that Ubuntu 24.04 / PGDG `pgloader` **3.6.10** (`3.6.10~devel`, package `3.6.10-7`) is **not** enough for current MySQL 8:

- Default MySQL 8 auth (`caching_sha2_password`) fails with `QMYND:MYSQL-UNSUPPORTED-AUTHENTICATION`.
- `ALTER USER ... IDENTIFIED WITH mysql_native_password` is **not** sufficient while the server handshake still advertises `caching_sha2_password`. A server default/plugin restart was required before packaged `pgloader` could even connect. `mysql_native_password` is **disabled by default in MySQL 8.4** and **removed in MySQL 9.0**; it is not removed in 8.4.
- After native auth, packaged `pgloader` still failed metadata fetch with `76 fell through ECASE expression` (MySQL 8 `information_schema` collation id 76 / `utf8_tolower_ci`).

Required binary:

1. Prefer a **source-built** `v3.6.10` (`pgloader version "3.6.af8c3c1"` from `git clone --branch v3.6.10 https://github.com/dimitri/pgloader.git` then `make pgloader`), or a verified Docker/newer build that has been proven against the same MySQL 8 source.
2. Record `pgloader --version` in the Stage 0 ledger. Distro/PGDG `3.6.10` alone is a stop condition for MySQL 8.
3. If a verified `pgloader` build is unavailable, **stop** the online path and use the `mysqldump` + dialect-rewrite hatch below.

Do **not** treat switching the MySQL user to `mysql_native_password` as a substitute for a verified `pgloader` build.

### Target safety gate (required before any load)

Complete **one** of these before writing:

1. **Verified empty isolated target.** Confirm the destination database has **no** user tables that collide with the MySQL source names. Check **both** `public` **and** the schema named after the MySQL database (`pgloader` writes there by default). Prefer an empty database or a non-production `EnvId`. Record the probe output in the Stage 0 ledger.
2. **Reviewed `include no drop` load.** If the target is not proven empty, the `.load` file **must** use `WITH include no drop` (and must not use `truncate` unless the user explicitly approved truncation). Run a collision check first: list MySQL table names and target tables in `public` plus the MySQL-named schema; stop on any overlap until the user chooses rename, skip, or an approved drop.

`include drop` is allowed **only** on a verified empty isolated target **and** after the user explicitly approved dropping same-name tables. A failed or partial load is **not** permission to retry with `include drop`. Destructive retries need a fresh explicit approval.

Preserve existing target objects by default, matching [`../_shared/prerequisites.md`](../_shared/prerequisites.md).

### Credentials stay off argv

Pass MySQL and PostgreSQL URLs through the environment. Write them into a private load file; do **not** pass the URLs as `pgloader` arguments.

URL / password notes from the live run:

- Special characters in passwords belong in the environment URL. **Do not assume percent-encoding is decoded.** Encoding `!` as `%21` caused PostgreSQL `28P01` password authentication failed, while the unencoded `!` authenticated. Test the exact URL form against both engines before the load.
- Do **not** run `pgloader --debug` against production credentials. Debug mode printed the full source and target URIs, including passwords.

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
    printf '%s\n' ' WITH include no drop, create tables, create indexes, reset sequences'
    # Optional: remap the MySQL database schema to public BEFORE the load.
    # This is a pgloader .load clause, not post-load PostgreSQL SQL.
    # printf '%s\n' " ALTER SCHEMA '${MYSQL_DB}' RENAME TO 'public'"
    printf '%s\n' ';'
  } > "$LOAD_FILE"
  pgloader "$LOAD_FILE"
)
```

Do **not** append a trailing `rm -f "$LOAD_FILE"` after `pgloader`: in default Bash that masks a non-zero `pgloader` status, while `bash -e` can exit before `rm` and leave the credential file behind. After the run, confirm the load file is gone. Never commit `.load` files, never print `MYSQL_URL` / `PG_URL`, and never put passwords in git, logs, or process arguments.

### Exit code 0 is not success

The live run showed packaged `pgloader` exiting **`0`** after `QMYND:MYSQL-UNSUPPORTED-AUTHENTICATION` and after `76 fell through ECASE`, while the target database stayed **completely empty**. **Never trust exit code 0 alone.**

After every load, query PostgreSQL and record the evidence:

1. Confirm the expected tables **exist**.
2. Compare **row counts** for every migrated table against MySQL.
3. Treat a missing table, a zero-row target when MySQL is non-empty, or a count mismatch as a failed load, even if `pgloader` printed a summary and exited 0.

A matching count is still not CP3/CP4.

### Schema placement is not `public`

`pgloader` loads tables into a PostgreSQL schema named after the **MySQL database** (live example: MySQL `shop_app` → schema `shop_app`), **not** `public`, unless the load file remaps it. After the live load, `public` had 0 tables and `shop_app` held all 5 migrated tables. `pgloader` may also set `search_path` to `public, <mysql-db>`.

Choose placement **before** the load and record it:

- To land tables in `public`, put this **`pgloader` `.load` clause in the load file before the load**:
  `ALTER SCHEMA '<mysql-db>' RENAME TO 'public'`
  This is **not** post-load PostgreSQL SQL. PostgreSQL already has a `public` schema by default, so a post-load `ALTER SCHEMA ... RENAME TO public` fails.
- Or keep the MySQL-named schema. `search_path` / qualified names (`<mysql-db>.users`) apply only to **direct SQL**. They do **not** make PostgREST / CloudBase REST / `app.rdb()` see non-`public` tables. For REST clients, expose `public` views/RPC or use a server-side fallback as in [`../supabase/realtime-and-schema.md`](../supabase/realtime-and-schema.md).

CloudBase PG / PostgREST / `app.rdb()` workflows that assume `public.users` will miss the migrated data until tables are in `public` or exposed through that public-view/RPC/server path.

Operator checklist:

1. Confirm the target environment is CloudBase PostgreSQL and that a reachable TCP endpoint exists. Use [`../supabase/network.md`](../supabase/network.md) for PG network/SSL facts; do not invent hostnames.
2. Confirm a verified `pgloader` build (source-built `v3.6.10` / `3.6.af8c3c1`, or a proven Docker/newer build). Distro/PGDG `3.6.10` is not enough for MySQL 8.
3. Pass the target safety gate above.
4. Run the verified `pgloader` against the `chmod 600` load file only.
5. Ignore exit code 0 by itself. Verify table existence and row counts in PostgreSQL, then confirm schema placement (`public` vs the MySQL database name). If REST clients need `public`, the remap must already have been a pre-load `.load` clause.
6. Review `pgloader` output for table errors before cutover. A zero-error summary is still not CP3/CP4.

## Offline escape hatch: `mysqldump` + dialect rewrite

Use this when the source cannot stay online for `pgloader`, or when the operator must review SQL by hand.

1. Dump schema and data from MySQL (`mysqldump` or DMC SQL export for CloudBase-hosted MySQL). Pass dump credentials through a defaults file or environment, not argv. A non-admin dump user may need `--no-tablespaces` (or `PROCESS`); without it the live run failed with `Access denied ... PROCESS privilege`.
2. Rewrite MySQL dialect to PostgreSQL **before** applying it to CloudBase PG. Do not feed raw MySQL dump SQL to `psql`.
3. Load the rewritten SQL into the target PG only after the same empty-target / collision gate, then run the same table-existence, row-count, and schema-placement checks as the `pgloader` path.

This hatch is operator-driven. The skill does not orchestrate dump binaries.

## Type, charset, and object review

Inspect and rewrite at least:

| MySQL | PostgreSQL handling |
| --- | --- |
| `utf8` / `utf8mb4` | Target `UTF8`; confirm emoji and supplementary characters survived |
| `ENUM` / `SET` | `CHECK` constraint, lookup table, or native enum — pick one and document it. Live `pgloader` created native enums such as `shop_app.users_role` |
| `AUTO_INCREMENT` | `GENERATED ... AS IDENTITY` or `serial`; then align sequences. Live `pgloader` used `bigint` + `nextval('..._id_seq')`, not identity |
| `DATETIME` / `TIMESTAMP` | Live `pgloader` mapped both to `timestamp with time zone` (`timestamptz`). Verify timezone semantics with the application: MySQL `DATETIME` has no zone, so a silent `timestamptz` conversion can shift displayed local times. Also convert zero dates (`0000-00-00`) to `NULL` or a documented sentinel; PostgreSQL rejects zero dates |
| `JSON` | Live `pgloader` kept `json`, not `jsonb`. Confirm query/index expectations |
| `TINYINT(1)` | `boolean` only when the column is truly boolean |
| Stored procedures, functions, triggers, events, definers | Rewrite or drop; MySQL routines are not portable as-is |
| `_openid` + MySQL security rules | Do **not** copy as the PG auth model. Recreate access with PostgreSQL RLS |

Freeze writes (or accept a documented lag window) before the final load. After load, audit every owned sequence (`last_value >= max(pk)`), matching the spirit of [`../_shared/acceptance.md`](../_shared/acceptance.md) even though tool `verify` is out of scope.

## After the load

- Application queries, RLS, `app.rdb()`, and PG Storage routing go to [`../../../postgresql-development-cloudbase/SKILL.md`](../../../postgresql-development-cloudbase/SKILL.md). Direct SQL may use `search_path` or qualified names; PostgREST / `app.rdb()` still need `public` tables or the public-view/RPC/server fallback in [`../supabase/realtime-and-schema.md`](../supabase/realtime-and-schema.md).
- Do not use `queryMysqlDatabase` / `manageMysqlDatabase` / `tcb db` MySQL commands on the PG target.
- Record ledger rows: tool `verify` = `out-of-scope` for the MySQL source; table existence, row counts, schema placement, sample queries, app smoke (CP3), and cutover freeze (CP4) = `manual` until evidenced. Exit code 0 from `pgloader` is not evidence.
- Public overview pages may still describe CloudBase relational targets as MySQL. This skill pack is authoritative: new relational work and PG-mode environments use PostgreSQL.
