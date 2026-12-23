# Migrate from Supabase

## Official Reference URLs (Do Not Copy Bodies)

- Import guide (Agent-readable raw markdown): <https://docs.cloudbase.net/quick-start/migration/supabase.md>
- Supabase-compatible endpoint (Public Beta): <https://docs.cloudbase.net/quick-start/migration/supabase-compat.md>
- PG Storage migration from Supabase: <https://docs.cloudbase.net/storage/pg/migrate-from-supabase>
- PG Storage TUS resumable upload (>200 MB): <https://docs.cloudbase.net/storage/pg/tus-upload>
- Cloud Functions V2 quotas & limits: <https://docs.cloudbase.net/cloud-function/v2/limits>
- Migration overview: <https://docs.cloudbase.net/quick-start/migration/> (EN: <https://docs.cloudbase.net/en/quick-start/migration/>)
- Official CloudBase Cloud API index: <https://docs.cloudbase.net/ai/cloudbase-ai-toolkit/api-reference.md>

## Scope Declaration (Align Explicitly at Stage 0)

- **In-scope**: 6-anchor Supabase import orchestration (`#prepare` -> `#switch`), small/medium SQL migration-file import (`public` schema), Cloud API first-class control-plane actions, manual-handling dispatch, and staged E2E verification + cleanup.
- **Out-of-scope**: Large/production full-volume DTS replication (separate DTS track), automated bulk Edge Function code-conversion toolchains, and non-Supabase migration sources (Phase 1 is Supabase only).
- **Workflow vs data-volume boundary**: Completing the 6-anchor workflow on a representative subset does **not** equal full-estate sign-off; explicitly declare in Stage 0 whether the active run covers full data/functions/policies or a defined subset.

## Day-0 Environment Provisioning Checklist

### Irreversible at Creation (Set Correctly Once)

- **PostgreSQL + Auth v4**: Provision a new PG-enabled Auth v4 env for `/supabase` compatibility, `pgstore`, and UUID `auth.uid()` (legacy non-PG or Auth v3 envs cannot upgrade in place).
- **Site & Region**: Confirm domestic vs international site and choose a region matching target VPC, PG, and container registries (TCR).
- **PG Instance Form (`SHARED` vs `DEDICATED`) & Storage Type**: Check live capabilities on the target env rather than assuming static tier limits — `DescribeEnvInfo` (`TenantType`), `DescribeDBInstanceNetInfo` (TCP `5432` availability), `DescribeDBInstanceParameters` (`shared_preload_libraries` / `pg_cron`), and `describeRealtime` (some editions such as Platform Edition may enable Realtime directly). Dedicated PG is confirmed to support `pg_cron`, Realtime, private `5432` TCP, and kernel tuning; if upgrading `SHARED -> DEDICATED` later via [`../../../cloud-api-operations/references/recipes/pg-instance-spec.md`](../../../cloud-api-operations/references/recipes/pg-instance-spec.md), note the three reversibility rules: **dedicated cannot revert to shared**, **dedicated storage only grows (cannot shrink)**, while **dedicated CPU/memory can scale both up and down**. Confirm storage type (`PHYSICAL_LOCAL_SSD` vs `CLOUD_HSSD`) at purchase time if `tencentdb_scf` is required.
- **Function Backend & Quota Plan**: Confirm V2 (`Backend=cbf`) and compare source Edge Function count against per-env limits (50 trial / 200 paid — see [function-migration.md](./function-migration.md)); if exceeding quota, decide upfront between domain-level HTTP router consolidation, support-ticket quota increase, CloudRun, or multi-env split.

### Verify & Enable Before First Write (While DB Is Empty)

- **CLS Log Service**: Check current status first (`DescribeEnvInfo.EnvBaseInfo.LogServices` or `queryLogs(action="checkLogService")` — some editions such as Platform Edition may have CLS pre-enabled). If disabled and needed, enable before deploying functions (`tcb/CreateEnvResource` `Resources: ["log"]` or `manageLogs(createLogService)`); CLS is async, billed separately, and does not backfill prior logs.
- **PG `shared_preload_libraries` & `extensions` Schema**: Append needed preload libraries (`pg_cron,tencentdb_polaris,tencentdb_scf`) while the database is empty so the automatic parameter reboot does not impact live traffic; enable required extensions in `extensions` schema and run `GRANT USAGE ON SCHEMA extensions TO anon, authenticated, service_role`.
- **Keys & Quota Allocation**: Generate the Publishable Key and budget the 5 `api_key` slots per env (e.g. migration script, function runtime, `tencentdb_scf`) before running debug scripts.
- **Auth Providers & Custom Login**: Configure required login methods / email-confirmation settings (`DescribeLoginConfig`) and mint custom-login keys early if needed (creating a new key starts a 2-hour expiry window on older non-expiring keys).
- **Conditional Services**: Initialize CloudRun (`manageCloudRun(action="initEnv")` -> `Status=normal`) before any container deploy; enable Realtime & verify tenant publication name early if using CDC; whitelist frontend security domains and add COS lifecycle rules for TUS fragments (`Tus-Complete=false`) if migrating >200 MB objects.

## Stage 0 Executable Capability Probe & Decision Flow

Start with [`../_shared/prerequisites.md`](../_shared/prerequisites.md), then run these three read-only probes **before any write**:

1. `tcb/DescribeEnvInfo` (`2018-06-08`, `{"EnvId":"<envId>"}`) -> record `Functions[].Backend` (`cbf` = V2 / `scf` = V1), `Auth.AuthKind`, and PostgreSQL availability.
2. `GET https://<envId>.api.tcloudbasegateway.com/supabase/auth/v1/health` -> expect `200` (GoTrue health). **`403 ENV_FEATURE_NOT_SUPPORTED`** means `/supabase` compatible endpoints are unavailable (requires an **Auth v4** PG environment — legacy environments cannot be upgraded in place and need a new Auth v4 PG env). Stop early on `/supabase`-only steps and evaluate native CloudBase channels (`tcb/CreateAuthUser`, `/v1/storages/*`, `/v1/rdb/rest/*`) before marking any stage `blocked`.
3. `GET https://<envId>.api.tcloudbasegateway.com/auth/v1/.well-known/jwks.json` -> expect `200` with active RS256 `kid` (`404` confirms non-v4 auth).

```mermaid
flowchart TD
    P0["Stage 0 Probes: DescribeEnvInfo + GET /supabase/auth/v1/health + JWKS"] --> P1{"Compat endpoint 200?"}
    P1 -->|"403 ENV_FEATURE_NOT_SUPPORTED"| STOP["Early stop on /supabase compat;<br/>provision Auth v4 PG env or evaluate native CloudBase APIs"]
    P1 -->|"200 OK (Auth v4 + PG)"| P2{"Data Scale & Downtime Gate"}
    P2 -->|"Large / online sync / >10min SQL / multi-schema"| DTS["Database first via DTS (separate track)<br/>then dispatch Auth / Functions / Cron / Realtime / Network"]
    P2 -->|"Small/medium / brief freeze OK"| SQL["supabase.md 6-anchor track:<br/>#prepare -> #users -> #database -> #storage -> #manual -> #switch"]
    DTS --> E2E["Staged E2E Checkpoints CP1-CP4 + Cleanup (_shared/acceptance.md)"]
    SQL --> E2E
```

### Target Backend Compatibility Matrix

Use `DescribeEnvInfo` (`Functions[].Backend`, `Auth`) and the probe above to place the target environment in one row instead of inferring capabilities across files:

| Target Profile | `/supabase` Compat | Function `TCB_ENV` / `CLOUDBASE_APIKEY` | Function HTTP Header / Query | Function Timer Trigger | Scheduled Tasks Path |
| --- | --- | --- | --- | --- | --- |
| **V2 (`Backend=cbf`) + Auth v4 PG** (recommended) | Supported (`200`) | `TCB_ENV` auto-injected; `CLOUDBASE_APIKEY` via `Environment.Variables` (`@cloudbase/node-sdk` 4.x) | Direct `/v1/functions/<fn>` (`headers := '{}'::jsonb` in `tencentdb_scf`) | Unsupported | Dedicated `PHYSICAL_LOCAL_SSD` PG `pg_cron` + `tencentdb_scf`, or CloudRun |
| **V1 (`Backend=scf`) + Auth v3 PG** (legacy) | Unsupported (`403 ENV_FEATURE_NOT_SUPPORTED`) | Not auto-injected; inject custom env vars (e.g. `API_BASE`) explicitly | `tencentdb_scf`: `headers := '{"X-Tcb-Webfn":"true"}'::jsonb`; external HTTP API: `?webfn=true` | 7-field cron (not 5-field) | `pg_cron` + `tencentdb_scf` (with `X-Tcb-Webfn: true` on `PHYSICAL_LOCAL_SSD`) or 7-field timer |

### Source Topology: Supabase Cloud vs Self-Hosted

| Dimension | Supabase Cloud (Hosted) | Self-Hosted Supabase (Docker / K8s) |
| --- | --- | --- |
| **DB & Schema Scope** | Managed `public` + `auth` + `storage`; use **Transaction Pooler** if `db.<ref>.supabase.co` IPv6 direct connect fails | Direct PG access; frequently contains custom non-`public` schemas, superuser-owned objects, or extra extensions |
| **Auth & Keys** | Dashboard Signing Keys (`ES256`/`RS256` + JWKS) and `sb_publishable_*`/`sb_secret_*` (or legacy HS256) | Often legacy `JWT_SECRET` (HS256), self-managed JWKS, or custom SSO / self-minted JWTs |
| **Edge Function Calls** | Public `https://<project>.supabase.co/functions/v1/<fn>` + `verify_jwt` | Often internal non-TLS gateway aliases (e.g. internal gateway port `8000`) and custom reverse-proxy routing |
| **Storage Backend** | Managed Storage API (stream via SDK / HTTP API / TUS) | Local / S3 / MinIO backend; verify bucket & object sync path accordingly |

### Data Scale: Migration-File Track vs DTS Track

Decide the database migration track using these four observable criteria:

| Decision Criterion | Standard SQL Migration-File Track (`supabase.md`) | Production / Large-Scale DTS Track |
| --- | --- | --- |
| **Cutover downtime & incremental sync** | Brief write-freeze offline dump is acceptable (one-shot snapshot, no incremental CDC) | Production workload requires continuous online replication (full + incremental) and minimal cutover window |
| **SQL payload size & 10-min task ceiling** | `--column-inserts` SQL fits comfortably within `applyMigration`'s non-incremental payload and **10-minute** async task limit (`taskPollTimeoutMs` ≤ `600000`) | High row counts / large `--column-inserts` dumps (tens of MB+ or hundreds of thousands of rows) where row-by-row `INSERT` risks timing out |
| **Schema & object complexity** | Primarily `public` schema with manageable tables, functions, and policies | Many non-`public` schemas, cross-schema dependency closures, or large object/policy estates needing database-level consistency checks |
| **Network & logical-replication prerequisites** | Source DB only needs `pg_dump` access (no DTS connectivity or `wal_level=logical` required) | Source DB is network-reachable by Tencent Cloud DTS and supports logical replication privileges |

## Standard Track Order (`supabase.md`, Small / Medium Scale)

1. `#prepare` — Provision PG + Auth v4 env; issue Publishable Key & API Key via `tcb/CreateApiKey` (API Key for local/server scripts only); gather source connection details via env vars.
2. `#users` — Export `auth.users` -> import via `admin.auth.admin.createUser` preserving IDs and password hashes (precedes `#database` on the SQL-file track to satisfy `auth.users` FKs).
3. `#database` — Export `public` schema with `--column-inserts` -> clean non-SQL/platform statements -> enable extensions in `extensions` schema + grant usage -> preview (`PreviewPGUserMigrations` / `planMigration`) -> push migration (`tcb/PushPGUserMigrations` or equivalent MCP `managePgDatabase` / CLI `tcb db pg migration`).
4. `#storage` — Stream bucket objects via SDK or native PG Storage HTTP API / TUS (do NOT split `storage.objects` SQL from object bytes) -> recreate `storage.objects` / `storage.buckets` Policies.
5. `#manual` — Dispatch the 6 manual-handling items using the table below.
6. `#switch` — Freeze writes/cron (maintenance fail-closed check), replace `createClient` URL & Key (`supabase-compat#replace`), run [`../_shared/acceptance.md`](../_shared/acceptance.md) CP1–CP4 & cleanup.

## Topic Files & Six Manual-Handling Items Dispatch

Every path below resolves to a local sibling file in this skill pack:

- **Core data, scale branching (DTS vs SQL file), storage (SDK/HTTP API/TUS) & cutover** -> [data-migration.md](./data-migration.md)
- **Large-scale PostgreSQL DTS pre-flight, failure triage, `NOT VALID` `CHECK` constraints & full-DB sequence alignment** -> [`../_shared/dts-postgresql.md`](../_shared/dts-postgresql.md)
- **PG direct TCP, VPC subnet network access (`CreateDBInstanceNetworkAccess`), CAM & egress** -> [network.md](./network.md)

| # | Official `#manual` Item | Migration Topic File | Sibling Capability Skill(s) |
| --- | --- | --- | --- |
| 1 | Edge Functions (`supabase.functions` unsupported) | [function-migration.md](./function-migration.md) | [`../../../cloud-functions/SKILL.md`](../../../cloud-functions/SKILL.md), [`../../../cloud-functions/references/http-functions.md`](../../../cloud-functions/references/http-functions.md), [`../../../cloud-functions/references/http-function-credentials.md`](../../../cloud-functions/references/http-function-credentials.md) |
| 2 | Scheduled tasks (`pg_cron`) | [scheduled-tasks.md](./scheduled-tasks.md) | [`../../../postgresql-development-cloudbase/SKILL.md`](../../../postgresql-development-cloudbase/SKILL.md), [`../../../cloud-api-operations/SKILL.md`](../../../cloud-api-operations/SKILL.md), [`../../../cloudrun-development/SKILL.md`](../../../cloudrun-development/SKILL.md) |
| 3 | Database Webhooks (`pg_net` unsupported) | [scheduled-tasks.md](./scheduled-tasks.md) | [`../../../cloud-functions/SKILL.md`](../../../cloud-functions/SKILL.md), [`../../../cloudrun-development/SKILL.md`](../../../cloudrun-development/SKILL.md) |
| 4 | Third-party login & custom auth | [auth-migration.md](./auth-migration.md) | [`../../../auth-tool-cloudbase/SKILL.md`](../../../auth-tool-cloudbase/SKILL.md), [`../../../auth-nodejs-cloudbase/SKILL.md`](../../../auth-nodejs-cloudbase/SKILL.md), [`../../../auth-web-cloudbase/SKILL.md`](../../../auth-web-cloudbase/SKILL.md), [`../../../http-api-cloudbase/SKILL.md`](../../../http-api-cloudbase/SKILL.md) |
| 5 | Non-`public` schemas | [realtime-and-schema.md](./realtime-and-schema.md) | [`../../../postgresql-development-cloudbase/SKILL.md`](../../../postgresql-development-cloudbase/SKILL.md), [`../../../postgresql-development-cloudbase/references/auth-and-rls.md`](../../../postgresql-development-cloudbase/references/auth-and-rls.md) |
| 6 | Realtime (`supabase_realtime` -> publication rebuild) | [realtime-and-schema.md](./realtime-and-schema.md) | [`../../../postgresql-development-cloudbase/references/realtime.md`](../../../postgresql-development-cloudbase/references/realtime.md), [`../../../cloud-api-operations/references/recipes/pg-instance-spec.md`](../../../cloud-api-operations/references/recipes/pg-instance-spec.md) |
