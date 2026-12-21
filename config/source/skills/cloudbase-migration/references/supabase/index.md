# Migrate from Supabase

## Official Reference URLs (Do Not Copy Bodies)

- Import guide (Agent-readable raw markdown): <https://docs.cloudbase.net/quick-start/migration/supabase.md>
- Supabase-compatible endpoint (Public Beta): <https://docs.cloudbase.net/quick-start/migration/supabase-compat.md>
- Migration overview: <https://docs.cloudbase.net/quick-start/migration/> (EN: <https://docs.cloudbase.net/en/quick-start/migration/>)
- Official CloudBase Cloud API index: <https://docs.cloudbase.net/ai/cloudbase-ai-toolkit/api-reference.md>

## Stage 0 Gates (Run Before Choosing the Migration Track)

Start with [`../_shared/prerequisites.md`](../_shared/prerequisites.md) and verify target env via `tcb/DescribeEnvInfo` (`2018-06-08`) is **PostgreSQL + Auth v4** (see `supabase-compat#get-key`), then classify two upfront dimensions:

### 1. Source Topology: Supabase Cloud vs Self-Hosted

| Dimension | Supabase Cloud (Hosted) | Self-Hosted Supabase (Docker / K8s) |
| --- | --- | --- |
| **DB & Schema Scope** | Managed `public` + `auth` + `storage`; export via SQL Editor / `pg_dump` | Direct PG access; frequently contains custom non-`public` schemas, superuser-owned objects, or extra extensions |
| **Auth & Keys** | Dashboard Signing Keys (`ES256`/`RS256` + JWKS) and `sb_publishable_*`/`sb_secret_*` (or legacy HS256) | Often legacy `JWT_SECRET` (HS256), self-managed JWKS, or custom SSO / self-minted JWTs |
| **Edge Function Calls** | Public `https://<project>.supabase.co/functions/v1/<fn>` + `verify_jwt` | Often internal non-TLS gateway aliases (e.g. internal gateway port `8000`) and custom reverse-proxy routing |
| **Storage Backend** | Managed Storage API (`storage.download` / `upload`) | Local / S3 / MinIO backend; verify bucket & object sync path accordingly |

### 2. Data Scale: Migration-File Track vs DTS Track

Decide the database migration track using these four observable criteria (do not guess "small" vs "large"):

| Decision Criterion | Standard SQL Migration-File Track (`supabase.md`) | Production / Large-Scale DTS Track |
| --- | --- | --- |
| **Cutover downtime & incremental sync** | Brief write-freeze offline dump is acceptable (one-shot snapshot, no incremental CDC) | Production workload requires continuous online replication (full + incremental) and minimal cutover window |
| **SQL payload size & 10-min task ceiling** | `--column-inserts` SQL fits comfortably within `applyMigration`'s non-incremental payload and **10-minute** async task limit (`taskPollTimeoutMs` ≤ `600000`) | High row counts / large `--column-inserts` dumps (tens of MB+ or hundreds of thousands of rows) where row-by-row `INSERT` risks timing out |
| **Schema & object complexity** | Primarily `public` schema with manageable tables, functions, and policies | Many non-`public` schemas, cross-schema dependency closures, or large object/policy estates needing database-level consistency checks |
| **Network & logical-replication prerequisites** | Source DB only needs `pg_dump` access (no DTS connectivity or `wal_level=logical` required) | Source DB is network-reachable by Tencent Cloud DTS and supports logical replication privileges |

- **DTS Track (Database First)**: **Database migration comes first via DTS (Data Transmission Service)** — do NOT push high-volume production dumps through `--column-inserts` SQL migration files. Treat DTS replication, table owner/role alignment, and cutover freeze as a dedicated DTS track (out of scope for this skill's SQL-file workflow), then reuse the topic files below for Auth, Edge Functions, Cron, Realtime, Network, and Acceptance.
- **Standard Official Guide Track (Small / Medium)**: Follow the 6 official `supabase.md` anchors in order (`#prepare` -> `#users` -> `#database` -> `#storage` -> `#manual` -> `#switch`). On this track, `#users` runs before `#database` specifically because `public` business tables have foreign keys referencing `auth.users`.

## Standard Track Order (`supabase.md`, Small / Medium Scale)

1. `#prepare` — Provision PG + Auth v4 env; issue Publishable Key & API Key via `tcb/CreateApiKey` (API Key for local/server scripts only); gather source connection details.
2. `#users` — Export `auth.users` -> import via `admin.auth.admin.createUser` preserving IDs and password hashes (precedes `#database` on the SQL-file track to satisfy `auth.users` FKs).
3. `#database` — Export `public` schema with `--column-inserts` -> clean non-SQL/platform statements -> enable extensions in `extensions` schema + grant usage -> push migration (`tcb/PushPGUserMigrations` or equivalent MCP `managePgDatabase` / CLI `tcb db pg migration`).
4. `#storage` — Copy bucket objects -> recreate `storage.objects` Policies.
5. `#manual` — Dispatch the 6 manual-handling items using the table below.
6. `#switch` — Freeze writes/cron (maintenance fail-closed check), replace `createClient` URL & Key (`supabase-compat#replace`), then run [`../_shared/acceptance.md`](../_shared/acceptance.md).

## Topic Files & Six Manual-Handling Items Dispatch

Every path below resolves to a local sibling file in this skill pack:

- **Core data, scale branching (DTS vs SQL file), storage & cutover** -> [data-migration.md](./data-migration.md)
- **PG direct TCP, VPC subnet network access (`CreateDBInstanceNetworkAccess`), CAM & egress** -> [network.md](./network.md)

| # | Official `#manual` Item | Migration Topic File | Sibling Capability Skill(s) |
| --- | --- | --- | --- |
| 1 | Edge Functions (`supabase.functions` unsupported) | [function-migration.md](./function-migration.md) | [`../../../cloud-functions/SKILL.md`](../../../cloud-functions/SKILL.md), [`../../../cloud-functions/references/http-functions.md`](../../../cloud-functions/references/http-functions.md), [`../../../cloud-functions/references/http-function-credentials.md`](../../../cloud-functions/references/http-function-credentials.md) |
| 2 | Scheduled tasks (`pg_cron`) | [scheduled-tasks.md](./scheduled-tasks.md) | [`../../../postgresql-development-cloudbase/SKILL.md`](../../../postgresql-development-cloudbase/SKILL.md), [`../../../cloud-api-operations/SKILL.md`](../../../cloud-api-operations/SKILL.md), [`../../../cloudrun-development/SKILL.md`](../../../cloudrun-development/SKILL.md) |
| 3 | Database Webhooks (`pg_net` unsupported) | [scheduled-tasks.md](./scheduled-tasks.md) | [`../../../cloud-functions/SKILL.md`](../../../cloud-functions/SKILL.md), [`../../../cloudrun-development/SKILL.md`](../../../cloudrun-development/SKILL.md) |
| 4 | Third-party login & custom auth | [auth-migration.md](./auth-migration.md) | [`../../../auth-tool-cloudbase/SKILL.md`](../../../auth-tool-cloudbase/SKILL.md), [`../../../auth-nodejs-cloudbase/SKILL.md`](../../../auth-nodejs-cloudbase/SKILL.md), [`../../../auth-web-cloudbase/SKILL.md`](../../../auth-web-cloudbase/SKILL.md), [`../../../http-api-cloudbase/SKILL.md`](../../../http-api-cloudbase/SKILL.md) |
| 5 | Non-`public` schemas | [realtime-and-schema.md](./realtime-and-schema.md) | [`../../../postgresql-development-cloudbase/SKILL.md`](../../../postgresql-development-cloudbase/SKILL.md), [`../../../postgresql-development-cloudbase/references/auth-and-rls.md`](../../../postgresql-development-cloudbase/references/auth-and-rls.md) |
| 6 | Realtime (`supabase_realtime` -> publication rebuild) | [realtime-and-schema.md](./realtime-and-schema.md) | [`../../../postgresql-development-cloudbase/references/realtime.md`](../../../postgresql-development-cloudbase/references/realtime.md), [`../../../cloud-api-operations/references/recipes/pg-instance-spec.md`](../../../cloud-api-operations/references/recipes/pg-instance-spec.md) |
