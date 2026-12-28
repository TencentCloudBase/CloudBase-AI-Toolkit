# Supabase Data, Users, Storage & Cutover

## When to use

Use when importing `auth.users`, `public` tables/data/RLS/functions, or `storage` buckets/objects/policies from Supabase into CloudBase PG, issuing target API Keys, or switching `@supabase/supabase-js` `createClient` to CloudBase.

Does NOT cover Edge Functions ([function-migration.md](./function-migration.md)), `pg_cron`/`pg_net` ([scheduled-tasks.md](./scheduled-tasks.md)), non-`public` schemas/Realtime ([realtime-and-schema.md](./realtime-and-schema.md)), or DTS execution details (see [通用 DTS 流程](../_shared/dts.md)).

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

Equivalent HTTP API 3.0: `POST /`, `Host: tcb.intl.tencentcloudapi.com`, `X-TC-Action`, `X-TC-Version: 2018-06-08`, TC3-HMAC-SHA256 signing (keys in signature only, never in body). All `tcb` writes MUST pass explicit `EnvId`.

| Step | service / Action / Version | Minimal Request Payload (Placeholders) | Success / Failure Criteria | Read-Only Readback |
| --- | --- | --- | --- | --- |
| 0. Verify env backend | `tcb` / `DescribeEnvInfo` / `2018-06-08` | `{"EnvId":"<envId>"}` | Success: returns `EnvBaseInfo` with PostgreSQL enabled, `Functions[].Backend` (`cbf`/`scf`), and `Auth` metadata. Fail: non-PG env -> stop and provision new PG + Auth v4 env. | Same call + `GET /supabase/auth/v1/health`. |
| 1. Issue API Key | `tcb` / `CreateApiKey` / `2018-06-08` | `{"EnvId":"<envId>","KeyType":"api_key","KeyName":"<name>","ExpireIn":86400}` | Success: returns `KeyId` and one-time plaintext `ApiKey` whose JWT `iss`/`aud`/`project_id` = `<envId>` and `kid` is in target JWKS. Fail: `[CreateApiKey] apikey token limited 5` (per-env quota 5). | `tcb` / `DescribeApiKeyList` / `2018-06-08` `{"EnvId":"<envId>"}` (metadata only; `ApiKey` is masked). |
| 2. Run SQL / inspect extensions & RLS | `tcb` / `ExecutePGSql` / `2018-06-08` | `{"EnvId":"<envId>","Sql":"<single-sql-statement>"}` | Success: returns `Columns`/`Rows`/`AffectedRows` without SQL error. Fail: `42501` permission denied or syntax error. | Same call (`ExecutePGSql` read-only `SELECT`). |
| 3. Preview & apply schema/data migration | `tcb` / `PreviewPGUserMigrations` & `PushPGUserMigrations` / `2018-06-08` (equivalent MCP `planMigration` / `applyMigration`, CLI `tcb db pg migration up -e <envId>`) | Explicit `EnvId` + 14-digit `migrationVersion` + `migrationName` + cleaned SQL | Success: preview succeeds, async task reaches `Succeed`, and migration appears in history. Fail: `MIGRATION_TASK_FAILED` (e.g. `42501` on `OWNER TO` or `COPY` unsupported). | `tcb` / `ListPGUserMigrations` / `2018-06-08` & `tcb` / `DescribeTaskResult` / `2018-06-08` (equivalent MCP `listMigrations` / `describeMigrationTask`). |

### Track Selection by Data Scale & Source Topology

1. 先推荐 [DTS](../_shared/dts.md) 并确认规模、停机窗口、复制权限与网络（启动前务必按该文档跑完 T-0 `pg_class` 物理表校对、动态 `CHECK(now())` 预扫与超大表拆批；任意中断/单表补迁后必须执行全库序列 `setval` 对齐）。不默认启动任务；用户明确不用时选择 COPY，目标无直连时 SQL API 小量兜底。
2. 统一工具使用 pg_catalog 自省 schema、源快照 COPY、状态续跑和 verify；不编排 pg_dump。DTS 与工具之间明确对象所有权，避免重复写入。

### Import Execution Order（工具与人工步骤）

1. **Users (`#users`)**：工具 auth 模块迁移 users/identities、保留支持的 bcrypt 哈希、设置 aud=目标 EnvId；或按官方用户导入 API 手工执行。旧会话不迁移。导入必须先于依赖 auth.users 的外键收口。
2. **Database (`#database`)**：工具自省真实 catalog 后执行 schema pre → data/auth → schema post；目标直连优先，AK/SK migration API 兜底（携带全部已应用历史摘要）。扩展与角色权限单独核对，不复制平台 auth/storage 内部对象。非 public schema 见 [realtime-and-schema](./realtime-and-schema.md)。
3. **Storage (`#storage`) — Target-Plane Gate + Tool-Automated Byte Copy + Skill-Guided Policies**:
   - **Lock the target plane first**: See [`../_shared/storage-boundary.md`](../_shared/storage-boundary.md) for the full 3-plane matrix (`pgstore` vs Legacy CloudBase COS vs Direct Tencent COS), external tool routing (`* -> COS` goes to COS Migration Service / `coscli` / `rclone copy` with env-var creds, never `cloudbase-migrate`; `rclone` is strictly banned for `pgstore`), and verified platform limits.
   - **Keep object bytes and `storage.objects` metadata coupled**: MUST NOT `pg_dump` `storage.objects` rows separately or upload raw bytes directly to COS bypassing Storage APIs (otherwise bytes and metadata diverge and clients see 404 or missing rows).
   - **Priority 1 (Recommended for `Supabase Storage -> pgstore` — `cloudbase-migrate` `storage` module)**: Run the bundled tool with the **required** target API Key (`CLOUDBASE_API_KEY`, `--target-api-key`, or `target.auth.apiKeyEnv` — omitted key skips `storage` in default full-module runs, and fails with a non-zero exit when `--modules storage` is explicitly requested) and source `apiUrl` + `serviceRoleKey` (no DB URL required):
     - `node "$SKILL_DIR/scripts/cloudbase-migrate.mjs" migrate --config migration.yaml --modules storage`
     - `node "$SKILL_DIR/scripts/cloudbase-migrate.mjs" resume --config migration.yaml --modules storage` (skips completed objects via SQLite state and resumes interrupted TUS sessions from server `Upload-Offset` via `HEAD` + `Range`)
     - `node "$SKILL_DIR/scripts/cloudbase-migrate.mjs" verify --config migration.yaml --modules storage` (checks bucket presence, object counts, and per-object / total byte sizes; does **not** prove `owner_id` ownership, full byte content hashes, or business-table FK/URL integrity)
     - **Gateway URL priority**: `modules.storage.gatewayUrl` → `target.gatewayUrl` / `CLOUDBASE_GATEWAY_URL` → `modules.functions.gatewayUrl` → domestic default `https://<envId>.api.intl.tcloudbasegateway.com`. **International sites MUST set the gateway explicitly** (e.g. `https://<envId>.api.intl.tcloudbasegateway.com`); otherwise requests target the domestic host.
     - What the tool automates via native CloudBase PG Storage HTTP API (`<gateway>/v1/storages/*`, works even without `/supabase` compat): lists source buckets & nested/paginated objects, creates missing target buckets (passing required `id` + `name`), stream-copies known-length objects `<= tusThresholdBytes` (default `200,000,000` bytes) preserving `Content-Type` and `Cache-Control`, switches to **TUS resumable upload** (`POST /v1/storages/upload/resumable`, `Tus-Resumable: 1.0.0`, `Upload-Length` or `Upload-Defer-Length: 1`, `Upload-Metadata` with numeric-seconds `cacheControl`, `PATCH` chunks confirmed by `204` `Upload-Offset` and server response header `Tus-Complete: 1`) for `> 200,000,000` bytes or unknown-length streams, and keeps secrets out of logs and state files.
   - **Priority 2 (Manual SDK / HTTP API / CLI alternatives when custom transforms or local files are needed)**:
     - Auth v4 compat streaming via `@supabase/supabase-js`: `source.storage.from(bucket).download()` -> `target.storage.from(bucket).upload(..., { upsert: true })` (<https://docs.cloudbase.net/quick-start/migration/supabase.md#storage>).
     - Native CloudBase PG Storage HTTP API direct calls: `POST /v1/storages/bucket/` (`id` required), `POST` / `PUT /v1/storages/object/{bucket}/{name}` (≤ 200 MB), `POST /v1/storages/upload/resumable` (TUS up to 100 GiB & 10,000 parts; JS SDK `bucket.uploadResumable()` ≥ `3.11.1`; Manager Node `app.storage.uploadObjectResumable()` ≥ `5.10.6`).
     - CLI for already-local files: `tcb storage objects upload <localPath> <key> -b <bucket> -e <envId>` (auto-resumable for `>= 200 MB`; `@cloudbase/cli` ≥ `3.9.5`). Do **not** use legacy `tcb storage upload` (rejected on PG envs because it targets legacy NoSQL COS).
   - **Storage policies & permissions stay skill-guided (tool MUST NOT auto-rewrite)**:
     - `cloudbase-migrate --modules storage` intentionally **does NOT create, copy, or rewrite** `storage.buckets` / `storage.objects` RLS policies (and emits a `storage-policy` reminder gap).
     - Agents MUST inspect source `storage.buckets` / `storage.objects` policies, verify target `pg_typeof(auth.uid())` and `owner_id` column types, recreate explicit RLS policies via SQL ([`../../../postgresql-development-cloudbase/references/storage-pg.md`](../../../postgresql-development-cloudbase/references/storage-pg.md), [`../../../cloud-storage-web/SKILL.md`](../../../cloud-storage-web/SKILL.md)), and run role-scoped `anon` / `authenticated` / cross-tenant tests. **For `public = true` buckets**, object reads execute as `service_role` bypassing RLS (matching Supabase), while **`list` and writes still enforce RLS** — do **not** add a blanket `FOR SELECT` policy just for direct reads (doing so exposes anonymous `list()` enumeration); verify direct-link read, `list`, overwrite, and delete separately by actual visible objects and side effects.
     - When TUS uploads were used, configure COS bucket lifecycle rules to purge aborted fragments and incomplete `Tus-Complete=false` objects.
4. **Manual items (`#manual`)**: Dispatch to [index.md](./index.md) before cutover where required for go-live.
5. **Cutover (`#switch`)**: Enter a brief maintenance freeze (verify writes and scheduled jobs fail closed during cutover so no split-brain writes occur), then replace `createClient` URL & Key (<https://docs.cloudbase.net/quick-start/migration/supabase-compat.md#replace>).

## Pitfalls

- **Supabase Cloud direct DB connect fails (`db.<ref>.supabase.co`)**: Direct hosts may require IPv6; switch to the **Transaction Pooler** connection string from Supabase Connect, and **percent-encode** special password characters (`@`, `#`, `%`, `&`, etc.) before passing via environment variables.
- **COPY 与 SQL API 不同**：COPY 仅走 PG 协议直连；`ExecutePGSql` 不接受 `COPY FROM stdin`。工具已生成 SQL 或使用 COPY 流，不要把 dump 命令塞进 API。
- **OWNER/平台语句权限失败**：目标迁移账号不是 superuser，用户自带 SQL 需先审查 OWNER/角色/扩展语句；本工具不生成 OWNER TO，也不编排 pg_dump。
- **Repeat-import conflicts & wrong key errors**: `relation "..._seq" already exists` indicates an unclean/duplicate migration target (preserve existing tables by default; never `TRUNCATE` without explicit confirmation); `permission denied for schema auth` usually means `anon`/Publishable Key was passed instead of `service_role`/API Key.
- **`DROP POLICY IF EXISTS` safety gate**: Some MCP clients reject destructive `DROP POLICY` inside `applyMigration`; prefer `ALTER POLICY` for in-place policy updates.
- **Failed migration retry rule**: If a migration reaches terminal failure and `ListPGUserMigrations` / `listMigrations` confirms the version did not land, switch to a **new** 14-digit `migrationVersion` and resubmit the full SQL (migrations are non-incremental; if timed out/pending, poll `DescribeTaskResult` / `describeMigrationTask` first).
- **`auth.uid()` return type depends on target `AuthKind` (verify live — do NOT guess)**: Default `pg-auth` returns **`text`** (`varchar(64)`/`text`), whereas `supabase-auth` returns **`uuid`** (do not attribute this solely to Auth v3 vs Auth v4). MUST run `SELECT pg_typeof(auth.uid());` via `tcb/ExecutePGSql` on the live target environment before modifying migrated table column types or RLS expressions.
- **Missing `extensions` schema grant**: Forgetting `GRANT USAGE ON SCHEMA extensions` causes `permission denied for schema extensions` when writing `citext`/`vector` columns via compatible endpoints.
- **Public bucket RLS (`storage.buckets.public = true`)**: Object downloads on a `public = true` bucket (public direct URLs and public download routes) execute as `service_role` bypassing RLS (matching Supabase), while **`list`, metadata `info`, and writes (`INSERT`/`UPDATE`/`DELETE`) should be treated as RLS-governed** (keep owner-scoped `SELECT` where needed for user-owned `UPDATE`/`DELETE`/upsert). **Never** add a blanket `FOR SELECT` policy on `storage.objects` just to enable public direct downloads — doing so unintentionally leaks anonymous `list()` enumeration of the whole bucket. Verify direct-link download, `list`, `info`, overwrite, and delete separately against the live target.
- **PG Storage runtime limits (see [`../_shared/storage-boundary.md`](../_shared/storage-boundary.md))**: Compat `remove()` batch limit is **20** (vs Supabase 1,000); signed download `200` responses set **`Expires`** only and **omit `Cache-Control: no-store`** (proxy through a trusted backend if strict `no-store` is required); OpenAPI `createBucket` requires **`id`**; **no Image Transformation (`/render/image`)** and **no PG Storage S3 protocol endpoint** (route S3/CI/>100 GiB workloads to Direct Tencent COS).
- **Business-table file URLs & TUS fragment cleanup**: Migrate hardcoded source file URLs in business tables to stable `<bucket>/<key>` paths and generate public/signed URLs at render time. For TUS resumable uploads (Public Beta, no SLA; max 100 GiB & 10,000 parts), configure COS bucket lifecycle rules to purge aborted fragments and incomplete `Tus-Complete=false` objects (not auto-cleaned by the platform).
- **Legacy `tcb storage upload` rejected on PG envs**: `tcb storage upload` targets legacy NoSQL COS and fails when `postgres=true`; use `tcb storage objects upload <localPath> <key> -b <bucket> -e <envId>` for local CLI uploads.
- **Masked `DescribeApiKeyList` output & explicit `EnvId` verification**: `DescribeApiKeyList` / `listApiKeys` return masked `ApiKey` values (~18 chars with `*`) that MUST NOT be reused; only the one-time plaintext from `tcb/CreateApiKey` is usable. Always verify issued JWT `iss`/`aud`/`kid` matches target JWKS (older MCP builds prior to `2.39.2` could ignore per-call `envId` on `manageAppAuth(createApiKey)` and sign for a previously bound env).
- **API Key quota**: Per-env `api_key` quota is 5 (6th fails with `[CreateApiKey] apikey token limited 5`, and deletion may not release quota instantaneously).

## Verification

1. **Database readback (`tcb/ExecutePGSql`)**: Compare table list, row counts, sequence `last_value`, and RLS policy definitions between source and target.
2. **Role-scoped RLS & Storage verification**: Test reads/writes as `anon` and `authenticated` (owner, non-owner, anonymous public/private, cross-tenant negative cases) — privileged `ExecutePGSql` bypasses RLS.
3. **Compatible endpoint / native API smoke test**: Verify login + `from("<table>").select("*")` + storage upload/download/signed URL against target gateway.
4. Close out via [`../_shared/acceptance.md`](../_shared/acceptance.md) (CP1–CP4 + cleanup obligations).
