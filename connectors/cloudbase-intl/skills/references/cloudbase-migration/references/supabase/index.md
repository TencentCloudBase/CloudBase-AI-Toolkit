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

- **In-scope**：六步迁移编排、schema/data/auth/storage（字节与计数校验）/realtime/cron/functions 工具自动化、可选 DTS 文档流程、Storage RLS 策略与权限/网络/登录人工分派与 CP1–CP4 验收。
- **Out-of-scope**：非 Supabase 来源的具体实现、DTS API 自动编排、任意 Deno 能力的无损自动转换。不做 pg_dump 编排。
- **Workflow vs data-volume boundary**: Completing the 6-anchor workflow on a representative subset does **not** equal full-estate sign-off; explicitly declare in Stage 0 whether the active run covers full data/functions/policies or a defined subset.
- **Source routing fence (P0 / P1 / P2)**: Only **Supabase (Hosted Cloud / Self-Hosted)** is automated under `source.provider: supabase`. Do **not** pass generic PG sources (`Postgres`, `Neon`, `Vercel Postgres`, `Amazon RDS`, `Heroku`, `Render` -> P1 deferred, use [`../_shared/dts.md`](../_shared/dts.md)) or out-of-scope non-Supabase sources (`Auth0`, `Firebase Auth`, `Firestore Data`, `Firebase Storage`, `MySQL`, `Microsoft SQL Server`, `InstantDB` -> P2/out-of-scope) into the `supabase` provider, and do not copy "Migrate to Supabase" guides as CloudBase steps. A Vercel-hosted app is a multi-plane router, not a provider: start at [`../vercel/index.md`](../vercel/index.md); use this Supabase guide only when Stage 0 proves the Vercel backend is actually Supabase. See the full routing table in [`../README.md`](../README.md) and object storage routing in [`../_shared/storage-boundary.md`](../_shared/storage-boundary.md).
- **Public-docs drift caveat**: Public overview pages under <https://docs.cloudbase.net/quick-start/migration/> may still map Supabase relational databases to MySQL or show manual `pg_dump` / `createUser` steps; treat this skill pack and `cloudbase-migrate` as the authoritative **PostgreSQL + Auth v4** execution path.

## Day-0 Environment Provisioning Checklist

### Irreversible at Creation (Set Correctly Once)

- **PostgreSQL + Auth v4**: Provision a new PG-enabled Auth v4 env for `/supabase` compatibility and `pgstore` (legacy non-PG or Auth v3 envs cannot upgrade in place). Do **not** assume `auth.uid()` always returns `uuid`: return type depends on target `AuthKind` (default `pg-auth` returns `text`, while `supabase-auth` returns `uuid` — always verify via `SELECT pg_typeof(auth.uid());` on the live target).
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
2. `GET https://<envId>.api.intl.tcloudbasegateway.com/supabase/auth/v1/health` -> expect `200` (GoTrue health). **`403 ENV_FEATURE_NOT_SUPPORTED`** means `/supabase` compatible endpoints are unavailable (requires an **Auth v4** PG environment — legacy environments cannot be upgraded in place and need a new Auth v4 PG env). Stop early on `/supabase`-only steps and evaluate native CloudBase channels (`tcb/CreateAuthUser`, `/v1/storages/*`, `/v1/rdb/rest/*`) before marking any stage `blocked`.
3. `GET https://<envId>.api.intl.tcloudbasegateway.com/auth/v1/.well-known/jwks.json` -> expect `200` with active RS256 `kid` (`404` confirms non-v4 auth).

```mermaid
flowchart TD
    P0["Stage 0 Probes: DescribeEnvInfo + GET /supabase/auth/v1/health + JWKS"] --> P1{"Compat endpoint 200?"}
    P1 -->|"403 ENV_FEATURE_NOT_SUPPORTED"| STOP["Early stop on /supabase compat;<br/>provision Auth v4 PG env or evaluate native CloudBase APIs"]
    P1 -->|"200 OK (Auth v4 + PG)"| P2{"优先推荐 DTS，用户确认数据路径"}
    P2 -->|"选择 DTS"| DTS["按 DTS 文档执行数据库迁移<br/>再处理 Auth / Functions / Cron / Realtime / Network"]
    P2 -->|"明确不用 DTS"| SQL["COPY 或 SQL API 工具路径<br/>schema / data / auth 与后置验收"]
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

### 数据路径决策

先推荐 [DTS](../_shared/dts.md)，确认规模、停机窗口、逻辑复制权限与可达性，但不默认购买或启动。用户明确不用时再选工具 COPY / SQL API。

| 条件 | 工具回退路径 | DTS 路径 |
| --- | --- | --- |
| 一次性/增量 | 快照 + COPY；无目标直连时 SQL API 适合小数据，不提供 CDC | 全量 + 增量，切换前确认复制追平 |
| SQL 限制 | DDL migration API 需考虑 10 分钟任务限制；大数据勿逐行 SQL 导入 | 按服务容量与源负载评估 |
| 多 schema/依赖 | pg_catalog 自省与对象改写，逐项记录 gap | 确认角色、RLS、扩展与复制范围，勿覆盖平台管理对象 |
| 网络 | 源库直连必需；目标直连或 AK/SK API | 源/目标双方对 DTS 可达，具备复制前提 |

## 六步迁移顺序（对应官方主题，不复制脚本）

1. `#prepare` — Provision PG + Auth v4 env; issue Publishable Key & API Key via `tcb/CreateApiKey` (API Key for local/server scripts only); gather source connection details via env vars.
2. `#users` — 工具 auth 模块保留受支持密码哈希与 ID，重写 aud；或按官方用户导入 API 执行。会话/第三方登录另行处理。
3. `#database` — 用工具自省 schema 并执行 pre/data/auth/post（确保外键收口在用户导入后），或按 DTS 范围迁移。扩展/角色权限另核验。目标无直连时 schema 使用 migration API，数据 SQL API 仅小量兜底。
4. `#storage` — Confirm target plane via [`../_shared/storage-boundary.md`](../_shared/storage-boundary.md) (`pgstore` vs Legacy COS vs Direct Tencent COS; `rclone` banned for `pgstore`). For `pgstore`, run `cloudbase-migrate` `--modules storage` (`migrate` / `resume` / `verify`) to list buckets & objects, stream-copy bytes (auto-TUS > `200,000,000` bytes), and verify counts/sizes via PG Storage HTTP API (do NOT split `storage.objects` SQL from object bytes) -> then inspect and recreate `storage.objects` / `storage.buckets` RLS Policies via skill guidance (the tool never rewrites policies).
5. `#manual` — Dispatch the 6 manual-handling items using the table below.
6. `#switch` — Freeze writes/cron (maintenance fail-closed check), replace `createClient` URL & Key (`supabase-compat#replace`), run [`../_shared/acceptance.md`](../_shared/acceptance.md) CP1–CP4 & cleanup.

## Topic Files & Six Manual-Handling Items Dispatch

Every path below resolves to a local sibling file in this skill pack:

- **Object storage 3-plane boundary (`pgstore` / Legacy COS / Direct COS), external tool routing & platform limits** -> [`../_shared/storage-boundary.md`](../_shared/storage-boundary.md)
- **数据库工具、DTS 数据路径、storage (SDK/HTTP API/TUS) & cutover** -> [data-migration.md](./data-migration.md)
- **PostgreSQL DTS 云 API 全流程、T-0 物理表/动态 `CHECK` 预检、失败定界、`NOT VALID` 与全库 `setval` 序列对齐** -> [`../_shared/dts.md`](../_shared/dts.md)
- **PG direct TCP, VPC subnet network access (`CreateDBInstanceNetworkAccess`), SSL (`CAUrl` / IP SAN), CAM & egress** -> [network.md](./network.md)

| # | Official `#manual` Item | Migration Topic File | Sibling Capability Skill(s) |
| --- | --- | --- | --- |
| 1 | Edge Functions (`supabase.functions` unsupported) | [function-migration.md](./function-migration.md) | [`../../../cloud-functions/SKILL.md`](../../../cloud-functions/SKILL.md), [`../../../cloud-functions/references/http-functions.md`](../../../cloud-functions/references/http-functions.md), [`../../../cloud-functions/references/http-function-credentials.md`](../../../cloud-functions/references/http-function-credentials.md) |
| 2 | Scheduled tasks (`pg_cron`) | [scheduled-tasks.md](./scheduled-tasks.md) | [`../../../postgresql-development-cloudbase/SKILL.md`](../../../postgresql-development-cloudbase/SKILL.md), [`../../../cloud-api-operations/SKILL.md`](../../../cloud-api-operations/SKILL.md), [`../../../cloudrun-development/SKILL.md`](../../../cloudrun-development/SKILL.md) |
| 3 | Database Webhooks (`pg_net` unsupported) | [scheduled-tasks.md](./scheduled-tasks.md) | [`../../../cloud-functions/SKILL.md`](../../../cloud-functions/SKILL.md), [`../../../cloudrun-development/SKILL.md`](../../../cloudrun-development/SKILL.md) |
| 4 | Third-party login & custom auth | [auth-migration.md](./auth-migration.md) | [`../../../auth-tool-cloudbase/SKILL.md`](../../../auth-tool-cloudbase/SKILL.md), [`../../../auth-nodejs-cloudbase/SKILL.md`](../../../auth-nodejs-cloudbase/SKILL.md), [`../../../auth-web-cloudbase/SKILL.md`](../../../auth-web-cloudbase/SKILL.md), [`../../../http-api-cloudbase/SKILL.md`](../../../http-api-cloudbase/SKILL.md) |
| 5 | Non-`public` schemas | [realtime-and-schema.md](./realtime-and-schema.md) | [`../../../postgresql-development-cloudbase/SKILL.md`](../../../postgresql-development-cloudbase/SKILL.md), [`../../../postgresql-development-cloudbase/references/auth-and-rls.md`](../../../postgresql-development-cloudbase/references/auth-and-rls.md) |
| 6 | Realtime (`supabase_realtime` -> publication rebuild) | [realtime-and-schema.md](./realtime-and-schema.md) | [`../../../postgresql-development-cloudbase/references/realtime.md`](../../../postgresql-development-cloudbase/references/realtime.md), [`../../../cloud-api-operations/references/recipes/pg-instance-spec.md`](../../../cloud-api-operations/references/recipes/pg-instance-spec.md) |
