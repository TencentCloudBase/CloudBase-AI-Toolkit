# Supabase Data, Users, Storage & Cutover

## When to use

Use when importing `auth.users`, `public` tables/data/RLS/functions, or `storage` buckets/policies from Supabase into CloudBase PG, issuing target API Keys, or switching `@supabase/supabase-js` `createClient` to CloudBase.

Does NOT cover Edge Functions ([function-migration.md](./function-migration.md)), `pg_cron`/`pg_net` ([scheduled-tasks.md](./scheduled-tasks.md)), non-`public` schemas/Realtime ([realtime-and-schema.md](./realtime-and-schema.md)), or large-volume DTS full-database replication (out of scope for the migration-file path).

## Prerequisites

- Complete [`../_shared/prerequisites.md`](../_shared/prerequisites.md) (including `sts/GetCallerIdentity` `2018-08-13` for control-plane identity).
- Target env MUST have **PostgreSQL enabled** and **Auth v4**; verify via `tcb/DescribeEnvInfo` (`2018-06-08`).
- Keys (see <https://docs.cloudbase.net/quick-start/migration/supabase-compat.md#get-key>):
  - **Publishable Key** -> maps to Supabase `anon` key (client-safe).
  - **API Key** -> maps to `service_role` key (bypasses RLS; MUST stay in local/server scripts only).
- Source credentials needed from user (never persisted): Supabase DB connection string and `service_role` key.

## API & Execution Sequence

### Cloud API First-Class Control-Plane Actions (`tcb` / `2018-06-08`)

Equivalent HTTP API 3.0: `POST /`, `Host: tcb.tencentcloudapi.com`, `X-TC-Action`, `X-TC-Version: 2018-06-08`, TC3-HMAC-SHA256 signing (keys in signature only, never in body). All `tcb` writes MUST pass explicit `EnvId`.

| Step | service / Action / Version | Minimal Request Payload (Placeholders) | Success / Failure Criteria | Read-Only Readback |
| --- | --- | --- | --- | --- |
| 0. Verify env backend | `tcb` / `DescribeEnvInfo` / `2018-06-08` | `{"EnvId":"<envId>"}` | Success: returns `EnvBaseInfo` with PostgreSQL enabled & Auth v4 (`Functions[].Backend` notes `cbf`/`scf`). Fail: non-PG or non-v4 env -> stop and provision new PG + Auth v4 env. | Same call (`DescribeEnvInfo`). |
| 1. Issue API Key | `tcb` / `CreateApiKey` / `2018-06-08` | `{"EnvId":"<envId>","KeyType":"api_key","KeyName":"<name>","ExpireIn":86400}` | Success: returns `KeyId` and one-time plaintext `ApiKey` whose JWT `iss`/`aud`/`project_id` = `<envId>` and `kid` is in target JWKS. Fail: `[CreateApiKey] apikey token limited 5` (per-env quota 5). | `tcb` / `DescribeApiKeyList` / `2018-06-08` `{"EnvId":"<envId>"}` (metadata only; `ApiKey` is masked). |
| 2. Run SQL / inspect extensions & RLS | `tcb` / `ExecutePGSql` / `2018-06-08` | `{"EnvId":"<envId>","Sql":"<single-sql-statement>"}` | Success: returns `Columns`/`Rows`/`AffectedRows` without SQL error. Fail: `42501` permission denied or syntax error. | Same call (`ExecutePGSql` read-only `SELECT`). |
| 3. Apply schema/data migration | `tcb` / `PushPGUserMigrations` / `2018-06-08` (see API index for exact param schema; equivalent MCP `managePgDatabase(action="applyMigration")` / CLI `tcb db pg migration up -e <envId>`) | Explicit `EnvId` + 14-digit `migrationVersion` + `migrationName` + cleaned SQL | Success: async task reaches `Succeed` and migration appears in history. Fail: `MIGRATION_TASK_FAILED` (e.g. `42501` on `OWNER TO` or `COPY` unsupported). | `tcb` / `ListPGUserMigrations` / `2018-06-08` & `tcb` / `DescribeTaskResult` / `2018-06-08` (equivalent MCP `listMigrations` / `describeMigrationTask`). |

### Track Selection by Data Scale & Source Topology

1. **Choose database migration track first**:
   - **Large / production-scale databases** (or multi-schema self-hosted clusters where `--column-inserts` SQL files are impractical): **start with database migration via DTS** (separate DTS replication track; out of scope for this skill's SQL-file workflow). Confirm target PG readiness, table owner/role grants, extensions, and `auth.users` / business-table FK ordering under the DTS plan before cutover.
   - **Small / medium databases (standard official guide path)**: follow exact scripts and SQL from <https://docs.cloudbase.net/quick-start/migration/supabase.md> in order below.

### Import Execution Order (Small / Medium Track — Official URLs Only, Do Not Copy Scripts)

1. **Users (`#users`)**: Export `auth.users` to `users.json` -> import via `admin.auth.admin.createUser` preserving `id` and `password_hash`. On the SQL-file track this MUST run before business tables because `public` foreign keys reference `auth.users`.
2. **Database (`#database`)**: Export `public` with `pg_dump --schema=public --no-owner --column-inserts` -> clean the 4 platform-managed statement classes -> enable matching extensions in `extensions` schema + `GRANT USAGE ON SCHEMA extensions TO anon, authenticated, service_role` -> apply migration (Cloud API `PushPGUserMigrations` / equivalent MCP `managePgDatabase` in [`../../../postgresql-development-cloudbase/SKILL.md`](../../../postgresql-development-cloudbase/SKILL.md) / CLI `tcb db pg migration` in [`../../../cloudbase-cli/SKILL.md`](../../../cloudbase-cli/SKILL.md)). For self-hosted sources with extra schemas or superuser-owned objects, also check [realtime-and-schema.md](./realtime-and-schema.md).
3. **Storage (`#storage`)**: Copy objects -> recreate `storage.objects` (and `storage.buckets` if clients call `listBuckets`) RLS policies; see [`../../../postgresql-development-cloudbase/references/storage-pg.md`](../../../postgresql-development-cloudbase/references/storage-pg.md) and [`../../../cloud-storage-web/SKILL.md`](../../../cloud-storage-web/SKILL.md).
4. **Manual items (`#manual`)**: Dispatch to [index.md](./index.md) before cutover where required for go-live.
5. **Cutover (`#switch`)**: Enter a brief maintenance freeze (verify writes and scheduled jobs fail closed during cutover so no split-brain writes occur), then replace `createClient` URL & Key (<https://docs.cloudbase.net/quick-start/migration/supabase-compat.md#replace>).

## Pitfalls

- **`COPY` format fails**: Default `pg_dump` emits `COPY FROM stdin`, which SQL-string migration channels reject. MUST use `--column-inserts`.
- **`ALTER ... OWNER TO` fails with `SQLSTATE 42501`**: Migration execution role is non-superuser (`must be able to SET ROLE "postgres"`). Always pass `--no-owner` AND strip residual `ALTER ... OWNER TO` and `\restrict`/`\unrestrict` lines before pushing migrations.
- **`DROP POLICY IF EXISTS` safety gate**: Some MCP clients reject destructive `DROP POLICY` inside `applyMigration`; prefer `ALTER POLICY` for in-place policy updates.
- **Failed migration retry rule**: If a migration reaches terminal failure and `ListPGUserMigrations` / `listMigrations` confirms the version did not land, switch to a **new** 14-digit `migrationVersion` and resubmit the full SQL (migrations are non-incremental; if timed out/pending, poll `DescribeTaskResult` / `describeMigrationTask` first).
- **`auth.uid()` return type conflict (register — do NOT unilaterally guess)**: Official `supabase-compat.md#database` documents `auth.uid()` returning **`uuid`** (`user_id uuid NOT NULL DEFAULT auth.uid()`), whereas sibling `postgresql-development-cloudbase/SKILL.md` documents `auth.uid()` returning **`text`** (`varchar(64)`/`text`). MUST run `SELECT pg_typeof(auth.uid());` (or inspect `pg_proc.prorettype` for `auth.uid`) on the live target environment via `tcb/ExecutePGSql` before modifying migrated table column types or RLS expressions, and record any mismatch against the source schema explicitly rather than unilaterally rewriting types.
- **Missing `extensions` schema grant**: Forgetting `GRANT USAGE ON SCHEMA extensions` causes `permission denied for schema extensions` when writing `citext`/`vector` columns via compatible endpoints.
- **Masked `DescribeApiKeyList` output & explicit `EnvId` verification**: `DescribeApiKeyList` / `listApiKeys` return masked `ApiKey` values (~18 chars with `*`) that MUST NOT be reused; only the one-time plaintext from `tcb/CreateApiKey` is usable. Always verify issued JWT `iss`/`aud`/`kid` matches target JWKS (older MCP builds prior to `2.39.2` could ignore per-call `envId` on `manageAppAuth(createApiKey)` and sign for a previously bound env).
- **API Key quota**: Per-env `api_key` quota is 5 (6th fails with `[CreateApiKey] apikey token limited 5`, and deletion may not release quota instantaneously).
- **DTS is out of scope**: For very large databases where `pg_dump --column-inserts` + migration files are impractical, use a separate DTS track rather than treating migration files as a bulk replication channel.

## Verification

1. **Database readback (`tcb/ExecutePGSql`)**: Compare table list, row counts, sequence `last_value`, and RLS policy definitions between source and target.
2. **Role-scoped RLS verification**: Test reads/writes as `anon` and `authenticated` (valid, mismatched, and absent claims) — privileged `ExecutePGSql` bypasses RLS and cannot prove policy correctness.
3. **Compatible endpoint smoke test**: Verify login + `from("<table>").select("*")` + storage access against `https://<envId>.api.tcloudbasegateway.com/supabase`.
4. Close out via [`../_shared/acceptance.md`](../_shared/acceptance.md).
