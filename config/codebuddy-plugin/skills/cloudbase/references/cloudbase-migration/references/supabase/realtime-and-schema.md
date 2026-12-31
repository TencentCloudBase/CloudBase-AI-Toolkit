# Supabase Realtime Publications & Non-`public` Schemas

> ⚠️ **Realtime Maturity Gate**: CloudBase PostgreSQL Realtime is **Private Alpha, invite-only, and has NO SLA** (<https://docs.cloudbase.net/database/postgresql/realtime>). **Do NOT rely on CloudBase Realtime for production cutover.** Use the Realtime steps below only in invited non-production / staging environments; production workloads requiring real-time delivery must retain an alternative or dedicated real-time path.

## When to use

Use when rebuilding Supabase `supabase_realtime` Postgres Changes publications on CloudBase, diagnosing `CHANNEL_ERROR` or silent missing events, or migrating and querying tables outside the `public` schema (`PGRST106` / `DATABASE_PGRST205`).

Does NOT cover `public` schema import ([data-migration.md](./data-migration.md)) or generic Realtime SDK usage ([`../../../postgresql-development-cloudbase/references/realtime.md`](../../../postgresql-development-cloudbase/references/realtime.md)).

## Prerequisites

- Complete [`../_shared/prerequisites.md`](../_shared/prerequisites.md).
- Probe live Realtime availability on the target environment first (`managePgDatabase(action="describeRealtime")` + `pg_namespace` for `realtime`, and `tcb/DescribeEnvInfo` for `TenantType`). While official docs list a **dedicated PostgreSQL instance** as the standard prerequisite (`supabase-compat#realtime`), certain editions (e.g. Platform Edition) may enable Realtime directly; if Realtime is unavailable on a `SHARED` instance, upgrade first via `tcb/UpgradePGInstanceToDedicated` ([`../../../cloud-api-operations/references/recipes/pg-instance-spec.md`](../../../cloud-api-operations/references/recipes/pg-instance-spec.md)).
- Read [`../../../postgresql-development-cloudbase/references/realtime.md`](../../../postgresql-development-cloudbase/references/realtime.md) and [`../../../postgresql-development-cloudbase/references/auth-and-rls.md`](../../../postgresql-development-cloudbase/references/auth-and-rls.md).

## API & Execution Sequence

### Cloud API & Equivalent Control Channels

- **Two-state Realtime control model (`Suspend: false` = enabled, `Suspend: true` = disabled)**: Users only need to care about **enabled** vs **disabled** — the first enable call (`Suspend: false`) silently runs backend provisioning and is idempotent on already-enabled environments.
  - **Cloud API (`tcb` / `2018-06-08`)**:
    - Read state & settings: `tcb/DescribePGRealtimeSettings` `{"EnvId":"<envId>"}` (`Suspend: false` = enabled, `Suspend: true` = disabled).
    - Enable / disable / tune: `tcb/ModifyPGRealtimeSettings` `{"EnvId":"<envId>","Suspend":false}` (or `Suspend: true` to suspend; note these two Actions are callable via Cloud API / SDK / MCP / CLI even if not yet listed in the public `876/34809` overview).
  - **Equivalent interactive channels** (always require explicit user confirmation before enabling/modifying):
    - MCP: `managePgDatabase(action="describeRealtime")` (read-only) / `managePgDatabase(action="enableRealtime")` / `managePgDatabase(action="modifyRealtime")`
    - CLI: `tcb db pg realtime enable -e <envId>`
    - Console: CloudBase Console -> **PostgreSQL > Realtime**
- **Database-side SQL setup & readback (Cloud API first-class)**:

| Step | service / Action / Version | Minimal Request Payload (Placeholders) | Success / Failure Criteria | Read-Only Readback |
| --- | --- | --- | --- | --- |
| 1. Check `realtime` schema & existing publications | `tcb` / `ExecutePGSql` / `2018-06-08` | `{"EnvId":"<envId>","Sql":"SELECT pubname FROM pg_publication;"}` | Success: returns active publication name(s) (publication name is tenant-configurable; default is `cloudbase_realtime`, distinct from system `cloudbase_realtime_messages_publication`). | Same call + `SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname='realtime');` |
| 2. Add triaged tables & grant permissions | `tcb` / `ExecutePGSql` / `2018-06-08` (equivalent MCP `managePgDatabase(action="execute")` / CLI `tcb db execute`) | `{"EnvId":"<envId>","Sql":"ALTER PUBLICATION <pubname> ADD TABLE <schema>.<table>;"}` + `GRANT SELECT ON <schema>.<table> TO "cloudbase_realtime_admin";` + `GRANT SELECT` & RLS for `anon`/`authenticated` | Success: table appears in `pg_publication_tables` for `<pubname>` and grants exist. Fail: `42501` permission denied or wrong publication name. | `tcb/ExecutePGSql` querying `pg_publication_tables` and `information_schema.role_table_grants`. |
| 3. Migrate non-`public` schema | `cloudbase-migrate` (`modules.schema.includeSchemas`) or `tcb` / `PushPGUserMigrations` / `2018-06-08` (equivalent MCP `applyMigration` / CLI `tcb db pg migration`) + `tcb` / `ExecutePGSql` / `2018-06-08` | Include `<name>` in `modules.schema.includeSchemas` (or apply cleaned SQL via `PushPGUserMigrations` without `OWNER TO` / superuser statements — no `pg_dump` orchestration), then run `GRANT USAGE ON SCHEMA <name> TO <role>;` | Success: migration `Succeed` and role-scoped SQL query returns authorized rows (`public`-only REST boundary still applies). Fail: `42501 permission denied for schema <name>`. | `tcb/ListPGUserMigrations` + `tcb/ExecutePGSql` (`pg_namespace`, `pg_class`, `pg_policy`). |

### Realtime Publication Triage & Client Rules

Official refs: <https://docs.cloudbase.net/database/postgresql/realtime> and <https://docs.cloudbase.net/api-reference/webv3/realtime/postgres-cdc>.

1. **Triage source publication members before migrating**: Classify tables in source `supabase_realtime` into three buckets — **confirmed active** (observed client subscriptions/events), **config-only** (registered in publication with no confirmed traffic), and **insufficient evidence** — and re-add only confirmed/approved tables to target `<pubname>` to avoid unnecessary WAL replication overhead.
2. **Client bind order, `DELETE` old values & CDC filter limits**: Bind `channel.on("postgres_changes", ...)` **before** calling `subscribe()`; wait ~10 seconds after adding a table to the publication before testing. For `UPDATE`/`DELETE` old values, preserve `ALTER TABLE <schema>.<table> REPLICA IDENTITY FULL;` where needed — do **not** assume full deleted-row payloads under RLS without live verification (Supabase returns primary-key columns only for RLS-enabled `DELETE` events even with `REPLICA IDENTITY FULL`, and CloudBase compatible-endpoint payload behavior for `DELETE`, filters, and column projections MUST be verified live by capturing actual event payloads on the target environment). Native CDC supports **single-table filters only** (no relation embeds or `or()` grouping); test filters and reconnection compensation explicitly.
3. **Non-`public` client access**: Supabase-compatible REST endpoints expose **`public` only** (`supabase.md#manual`: other schemas return `PGRST106` / `DATABASE_PGRST205`). Expose needed operations via `public` views/RPC functions or server-side Cloud Functions / CloudRun.

## Pitfalls

- **Do NOT hardcode publication name**: The publication name is **tenant-configurable** (`realtime.md`). MUST run `SELECT pubname FROM pg_publication;` first to confirm the target publication name (default `cloudbase_realtime`) before running `CREATE PUBLICATION` / `ALTER PUBLICATION`.
- **Do NOT add business tables to `cloudbase_realtime_messages_publication`**: That system publication serves Broadcast/Presence (`realtime.messages` only); adding business tables there breaks Postgres Changes CDC.
- **Service config ≠ database readiness**: `describeRealtime` returning `Suspend=false` does NOT prove `realtime` schema, publication membership, connector `GRANT`, or business-table RLS are configured.
- **Additional centralized state outside PG schema**: Verify whether Realtime subscription/authorization state depends on any centralized metadata outside PostgreSQL schema/catalog objects — any such state is NOT migrated with schema migration and MUST be rebuilt or re-authorized separately.
- **Do not touch `realtime` system tables**: MUST NOT run `ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY` or alter system tables inside the protected `realtime` schema.
- **Two opposite failure modes**:
  - `CHANNEL_ERROR` -> table missing from `<pubname>` or subscribing/connector role lacks `SELECT`.
  - `SUBSCRIBED` but zero events arrive -> business table RLS denies the subscriber's role, or <10s elapsed since `ALTER PUBLICATION`.
- **Realtime maturity notice**: CloudBase PG Realtime is **Private Alpha / invite-only / no SLA** — do NOT gate production cutover on it.
- **Missing `GRANT USAGE ON SCHEMA`**: Migrating a non-`public` schema with table `GRANT SELECT` alone fails under `authenticated` with `permission denied for schema <name> (SQLSTATE 42501)`.
- **Degenerate RLS fallback expressions**: Avoid `col = coalesce(nullif(current_setting(...), ''), col)` — when claim is empty and `col` is non-null, `col = col` evaluates true and exposes all rows. Always verify with empty claim, matching claim, and mismatched claim.

## Verification

1. Read back via `tcb/ExecutePGSql`: `pg_publication`, `pg_publication_tables` for `<pubname>`, and `information_schema.role_table_grants` for `cloudbase_realtime_admin` and `authenticated`.
2. For non-`public` schemas, verify role-scoped execution (`managePgDatabase(action="execute", role="authenticated")`) returns authorized rows only and 0 rows on unauthorized/empty claims; confirm compatible REST returns expected `public`-only boundary behavior.
3. Close out via [`../_shared/acceptance.md`](../_shared/acceptance.md).
