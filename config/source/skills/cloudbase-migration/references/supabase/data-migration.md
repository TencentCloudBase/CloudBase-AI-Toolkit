# Supabase Data, Users, Storage & Cutover

## When to use

Use when importing `auth.users`, `public` tables/data/RLS/functions, or `storage` buckets/objects/policies from Supabase into CloudBase PG, issuing target API Keys, or switching `@supabase/supabase-js` `createClient` to CloudBase.

Does NOT cover Edge Functions ([function-migration.md](./function-migration.md)), `pg_cron`/`pg_net` ([scheduled-tasks.md](./scheduled-tasks.md)), non-`public` schemas/Realtime ([realtime-and-schema.md](./realtime-and-schema.md)), or large-volume DTS execution details (see [`../_shared/dts-postgresql.md`](../_shared/dts-postgresql.md)).

## Prerequisites

- Complete [`../_shared/prerequisites.md`](../_shared/prerequisites.md) (including `sts/GetCallerIdentity` `2018-08-13`) and the Stage 0 capability probe in [index.md](./index.md) (`tcb/DescribeEnvInfo` + `GET /supabase/auth/v1/health` + JWKS).
- Keys (see <https://docs.cloudbase.net/quick-start/migration/supabase-compat.md#get-key>):
  - **Publishable Key** -> maps to Supabase `anon` key (client-safe).
  - **API Key** -> maps to `service_role` key (bypasses RLS; MUST stay in local/server scripts via env vars only).
- Official storage migration & resumable upload refs:
  - <https://docs.cloudbase.net/storage/pg/migrate-from-supabase>
  - <https://docs.cloudbase.net/storage/pg/tus-upload>
  - <https://docs.cloudbase.net/http-api/storage-pg/%E5%88%9B%E5%BB%BA%E5%8F%AF%E7%BB%AD%E4%BC%A0%E4%B8%8A%E4%BC%A0%E4%BC%9A%E8%AF%9D>

## API & Execution Sequence

### Cloud API First-Class Control-Plane Actions (`tcb` / `2018-06-08`)

Equivalent HTTP API 3.0: `POST /`, `Host: tcb.tencentcloudapi.com`, `X-TC-Action`, `X-TC-Version: 2018-06-08`, TC3-HMAC-SHA256 signing (keys in signature only, never in body). All `tcb` writes MUST pass explicit `EnvId`.

| Step | service / Action / Version | Minimal Request Payload (Placeholders) | Success / Failure Criteria | Read-Only Readback |
| --- | --- | --- | --- | --- |
| 0. Verify env backend | `tcb` / `DescribeEnvInfo` / `2018-06-08` | `{"EnvId":"<envId>"}` | Success: returns `EnvBaseInfo` with PostgreSQL enabled, `Functions[].Backend` (`cbf`/`scf`), and `Auth` metadata. Fail: non-PG env -> stop and provision new PG + Auth v4 env. | Same call + `GET /supabase/auth/v1/health`. |
| 1. Issue API Key | `tcb` / `CreateApiKey` / `2018-06-08` | `{"EnvId":"<envId>","KeyType":"api_key","KeyName":"<name>","ExpireIn":86400}` | Success: returns `KeyId` and one-time plaintext `ApiKey` whose JWT `iss`/`aud`/`project_id` = `<envId>` and `kid` is in target JWKS. Fail: `[CreateApiKey] apikey token limited 5` (per-env quota 5). | `tcb` / `DescribeApiKeyList` / `2018-06-08` `{"EnvId":"<envId>"}` (metadata only; `ApiKey` is masked). |
| 2. Run SQL / inspect extensions & RLS | `tcb` / `ExecutePGSql` / `2018-06-08` | `{"EnvId":"<envId>","Sql":"<single-sql-statement>"}` | Success: returns `Columns`/`Rows`/`AffectedRows` without SQL error. Fail: `42501` permission denied or syntax error. | Same call (`ExecutePGSql` read-only `SELECT`). |
| 3. Preview & apply schema/data migration | `tcb` / `PreviewPGUserMigrations` & `PushPGUserMigrations` / `2018-06-08` (equivalent MCP `planMigration` / `applyMigration`, CLI `tcb db pg migration up -e <envId>`) | Explicit `EnvId` + 14-digit `migrationVersion` + `migrationName` + cleaned SQL | Success: preview succeeds, async task reaches `Succeed`, and migration appears in history. Fail: `MIGRATION_TASK_FAILED` (e.g. `42501` on `OWNER TO` or `COPY` unsupported). | `tcb` / `ListPGUserMigrations` / `2018-06-08` & `tcb` / `DescribeTaskResult` / `2018-06-08` (equivalent MCP `listMigrations` / `describeMigrationTask`). |

### Track Selection by Data Scale & Source Topology

1. **Choose database migration track first** (4-criterion table in [index.md](./index.md)):
   - **Large / production-scale databases**: **start with database migration via DTS** and follow [`../_shared/dts-postgresql.md`](../_shared/dts-postgresql.md) for T-0 `pg_class` physical-table verification, volatile `CHECK` (`now()`) pre-scan + `NOT VALID` recreation, oversized-table isolation, targeted failure triage, and mandatory full-database `setval` sequence alignment. Confirm target PG readiness, table owner/role grants, extensions, and `auth.users` / business-table FK ordering under the DTS plan before cutover.
   - **Small / medium databases (standard official guide path)**: follow exact scripts and SQL from <https://docs.cloudbase.net/quick-start/migration/supabase.md> in order below.

### Import Execution Order (Small / Medium Track — Official URLs Only, Do Not Copy Scripts)

1. **Users (`#users`)**: Export `auth.users` to `users.json` -> import via `admin.auth.admin.createUser` preserving `id` and `password_hash`. On the SQL-file track this MUST run before business tables because `public` foreign keys reference `auth.users`. If `/supabase` returns `403 ENV_FEATURE_NOT_SUPPORTED`, check whether `tcb/CreateAuthUser` (`2018-06-08`) or provisioning an Auth v4 env fits requirements before marking `blocked`.
2. **Database (`#database`)**: Export `public` with `pg_dump --schema=public --no-owner --column-inserts` -> clean the 4 platform-managed statement classes -> enable matching extensions in `extensions` schema + `GRANT USAGE ON SCHEMA extensions TO anon, authenticated, service_role` -> preview (`PreviewPGUserMigrations` / `planMigration`) -> apply migration ([`../../../postgresql-development-cloudbase/SKILL.md`](../../../postgresql-development-cloudbase/SKILL.md) or [`../../../cloudbase-cli/SKILL.md`](../../../cloudbase-cli/SKILL.md)). For self-hosted sources with extra schemas or superuser-owned objects, also check [realtime-and-schema.md](./realtime-and-schema.md).
3. **Storage (`#storage`) — Stream via SDK / PG Storage HTTP API First**:
   - **Keep object bytes and `storage.objects` metadata coupled**: MUST NOT `pg_dump` `storage.objects` rows separately or upload raw bytes directly to COS bypassing Storage APIs (otherwise bytes and metadata diverge and clients see 404 or missing rows).
   - **Priority 1 (Auth v4 compat, streaming)**: Use `@supabase/supabase-js` `source.storage.from(bucket).download()` -> `target.storage.from(bucket).upload(..., { upsert: true })` (<https://docs.cloudbase.net/quick-start/migration/supabase.md#storage>).
   - **Priority 2 (Native CloudBase PG Storage HTTP API — works even without `/supabase` compat)**: Base `https://<envId>.api.tcloudbasegateway.com` with `Authorization: Bearer <API Key>` (`service_role`):
     - Create bucket: `POST /v1/storages/bucket/` (or `INSERT INTO storage.buckets`)
     - Stream objects ≤ 200 MB: `POST` / `PUT /v1/storages/object/{bucket}/{name}`
     - Large files (> 200 MB up to 100 GiB, or unknown-length streams): **TUS resumable upload** `POST /v1/storages/upload/resumable` (`Tus-Resumable: 1.0.0`, `Upload-Length` or `Upload-Defer-Length: 1` for streaming, `Upload-Metadata` with `bucketName` and `objectName`, followed by `PATCH` chunks until `Tus-Complete: 1`; JS SDK `bucket.uploadResumable()` ≥ `3.11.1`; Manager Node `app.storage.uploadObjectResumable()` ≥ `5.10.6` for local files).
   - **Priority 3 (CLI equivalent for already-local files)**: `tcb storage objects upload <localPath> <key> -b <bucket> -e <envId>` (auto-resumable for ≥ 200 MB; `@cloudbase/cli` ≥ `3.9.5`). Do **not** use legacy `tcb storage upload` (rejected on PG envs because it targets legacy NoSQL COS).
   - **Recreate storage RLS policies**: `storage.objects` and `storage.buckets` policies are NOT included in dumps; recreate via SQL ([`../../../postgresql-development-cloudbase/references/storage-pg.md`](../../../postgresql-development-cloudbase/references/storage-pg.md), [`../../../cloud-storage-web/SKILL.md`](../../../cloud-storage-web/SKILL.md)).
4. **Manual items (`#manual`)**: Dispatch to [index.md](./index.md) before cutover where required for go-live.
5. **Cutover (`#switch`)**: Enter a brief maintenance freeze (verify writes and scheduled jobs fail closed during cutover so no split-brain writes occur), then replace `createClient` URL & Key (<https://docs.cloudbase.net/quick-start/migration/supabase-compat.md#replace>).

## Pitfalls

- **Supabase Cloud direct DB connect fails (`db.<ref>.supabase.co`)**: Direct hosts may require IPv6; switch to the **Transaction Pooler** connection string from Supabase Connect, and **percent-encode** special password characters (`@`, `#`, `%`, `&`, etc.) before passing via environment variables.
- **`COPY` format fails**: Default `pg_dump` emits `COPY FROM stdin`, which SQL-string migration channels reject. MUST use `--column-inserts`.
- **`ALTER ... OWNER TO` fails with `SQLSTATE 42501`**: Migration execution role is non-superuser (`must be able to SET ROLE "postgres"`). Always pass `--no-owner` AND strip residual `ALTER ... OWNER TO` and `\restrict`/`\unrestrict` lines before pushing migrations.
- **Repeat-import conflicts & wrong key errors**: `relation "..._seq" already exists` indicates an unclean/duplicate migration target (preserve existing tables by default; never `TRUNCATE` without explicit confirmation); `permission denied for schema auth` usually means `anon`/Publishable Key was passed instead of `service_role`/API Key.
- **`DROP POLICY IF EXISTS` safety gate**: Some MCP clients reject destructive `DROP POLICY` inside `applyMigration`; prefer `ALTER POLICY` for in-place policy updates.
- **Failed migration retry rule**: If a migration reaches terminal failure and `ListPGUserMigrations` / `listMigrations` confirms the version did not land, switch to a **new** 14-digit `migrationVersion` and resubmit the full SQL (migrations are non-incremental; if timed out/pending, poll `DescribeTaskResult` / `describeMigrationTask` first).
- **`auth.uid()` return type conflict (register — do NOT unilaterally guess)**: Official `supabase-compat.md#database` documents `auth.uid()` returning **`uuid`** (`user_id uuid NOT NULL DEFAULT auth.uid()`), whereas legacy Auth v3 PG envs return **`text`** (`varchar(64)`/`text`). MUST run `SELECT pg_typeof(auth.uid());` via `tcb/ExecutePGSql` on the live target environment before modifying migrated table column types or RLS expressions.
- **Missing `extensions` schema grant**: Forgetting `GRANT USAGE ON SCHEMA extensions` causes `permission denied for schema extensions` when writing `citext`/`vector` columns via compatible endpoints.
- **`storage.buckets.public = true` does NOT bypass RLS**: In CloudBase PG storage, `public` is metadata only; public-read buckets MUST still define an explicit `SELECT` Policy on `storage.objects` (see <https://docs.cloudbase.net/storage/pg/migrate-from-supabase>).
- **Business-table file URLs & TUS fragment cleanup**: Migrate hardcoded source file URLs in business tables to stable `<bucket>/<key>` paths and generate public/signed URLs at render time. For TUS resumable uploads (Public Beta, no SLA), configure COS bucket lifecycle rules to purge aborted fragments and incomplete `Tus-Complete=false` objects (not auto-cleaned by the platform).
- **Legacy `tcb storage upload` rejected on PG envs**: `tcb storage upload` targets legacy NoSQL COS and fails when `postgres=true`; use `tcb storage objects upload <localPath> <key> -b <bucket> -e <envId>` for local CLI uploads.
- **Masked `DescribeApiKeyList` output & explicit `EnvId` verification**: `DescribeApiKeyList` / `listApiKeys` return masked `ApiKey` values (~18 chars with `*`) that MUST NOT be reused; only the one-time plaintext from `tcb/CreateApiKey` is usable. Always verify issued JWT `iss`/`aud`/`kid` matches target JWKS (older MCP builds prior to `2.39.2` could ignore per-call `envId` on `manageAppAuth(createApiKey)` and sign for a previously bound env).
- **API Key quota**: Per-env `api_key` quota is 5 (6th fails with `[CreateApiKey] apikey token limited 5`, and deletion may not release quota instantaneously).

## Verification

1. **Database readback (`tcb/ExecutePGSql`)**: Compare table list, row counts, sequence `last_value`, and RLS policy definitions between source and target.
2. **Role-scoped RLS & Storage verification**: Test reads/writes as `anon` and `authenticated` (owner, non-owner, anonymous public/private, cross-tenant negative cases) — privileged `ExecutePGSql` bypasses RLS.
3. **Compatible endpoint / native API smoke test**: Verify login + `from("<table>").select("*")` + storage upload/download/signed URL against target gateway.
4. Close out via [`../_shared/acceptance.md`](../_shared/acceptance.md) (CP1–CP4 + cleanup obligations).
