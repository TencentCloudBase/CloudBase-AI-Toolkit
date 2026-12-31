# Vercel Migration Router (Thin Split, Not a Provider)

Vercel is a **multi-plane hosting stack**, not a database. This file is a Stage 0 router only: inventory the planes a project actually uses, then send each plane to an existing CloudBase skill or shared contract.

Human overview (may drift): <https://docs.cloudbase.net/quick-start/migration/vercel.md>. Treat this skill pack as the authoritative Toolkit path. Do **not** copy public-page recipes listed under [Hard bans](#hard-bans).

## Scope

- **In scope**: read-only inventory, plane classification, sibling-skill routing, compute/cron/KV/env/domain limits, and cutover items the migration tool cannot prove.
- **Out of scope**: a `cloudbase-migrate` Vercel provider, Blob/Redis copy modules, a `vercel.json` compiler, Auth hash import, and one-click “move the whole Vercel project”.
- `cloudbase-migrate` currently automates **`source.provider: supabase` only**. Generic PostgreSQL (including Neon and Vercel Postgres) is **not** a registered provider on this skill pack. Do not pass those sources into `supabase`.

If a sibling skill file is missing, ask the user to install the full CloudBase plugin. Do **not** HTTP-fetch remote skill markdown.

## Stage 0 Preflight (Read-Only, Fail Closed)

Complete [`../_shared/prerequisites.md`](../_shared/prerequisites.md) first. Then inventory **before any write**. Output env **names** only; never print secret values.

1. Confirm intent, canonical `EnvId`, region, and PG vs non-PG target. Default new relational work is **CloudBase PostgreSQL**.
2. Inventory the repo: `vercel.json`, `next.config.*`, `nuxt.config.*`, `middleware.ts` / `middleware.js`, `api/`, `app/api`, `export const runtime = 'edge'`, lockfile, Dockerfile.
3. Inventory env names: `POSTGRES_URL`, `DATABASE_URL`, `BLOB_READ_WRITE_TOKEN`, `KV_*`, `UPSTASH_*`, `NEXT_PUBLIC_*`, Clerk/Auth0/NextAuth keys.
4. Classify the database plane (Neon vs Supabase vs MySQL vs none). Unresolved → `unknown`; stop that plane.
5. Classify Blob / object storage with [`../_shared/storage-boundary.md`](../_shared/storage-boundary.md) **before** any copy.
6. Classify KV as REST vs TCP. Function V2 has no VPC.
7. Probe live function backend before mapping cron. Prefer MCP `queryEnv(action="info")`: that response adds derived `EnvInfo.FunctionBackend` (`function_v2` or `scf`) and `EnvInfo.FunctionRuntimes`. `queryFunctions(action="getFunctionRuntimes")` does **not** return those `EnvInfo` fields; it returns `data.backend` (`function_v2` or `scf`) and `data.supportedRuntimes`. Raw Cloud API `tcb/DescribeEnvInfo` does **not** return `FunctionBackend`; read `Functions[].Backend` instead (`cbf` maps to `function_v2`, `scf` is V1).
8. Flag handlers, uploads, or streams that will exceed CloudRun **65s** or **21 MiB**.
9. List sibling skills to load for the planes that exist. Missing sibling → ask to install the full plugin.

Produce a plane table with **no unresolved `unknown` rows** before rewriting code or copying data. A sample Next.js + Neon + Blob + KV app must split at least: compute, database, blob, KV, cron (if present), env, domain.

## Plane Routing Table

Route **per plane**, not per repository name. One Vercel project can mix several rows.

| Detected Vercel surface | CloudBase target | Load next |
| --- | --- | --- |
| Static / `output: 'export'` / Vite / CRA / Nuxt `ssr: false` | CloudBase Static Hosting (+ CDN). History-mode SPA needs 404 document = `index.html`. First frontend deploy prefers `manageApps deployApp`; prebuilt files use `manageHosting` / `tcb hosting deploy`. Confirm **no** SSR, Route Handlers, or Middleware before choosing static hosting. | [`../../../web-development/SKILL.md`](../../../web-development/SKILL.md), [`../../../cloudbase-cli/references/hosting.md`](../../../cloudbase-cli/references/hosting.md), [`../../../cloudbase-declarative-deploy/SKILL.md`](../../../cloudbase-declarative-deploy/SKILL.md) |
| Next.js / Nuxt / SvelteKit SSR, ISR, App Router, `app/api` | **CloudRun Container mode**. Keep the Node server. Listen on injected `PORT`, bind `0.0.0.0`. Call `manageCloudRun(action="initEnv")` before the first deploy. `MinNum>=1` if cold start is unacceptable. ISR/cache/uploads must leave container disk. Do **not** send Next SSR to static hosting or rewrite it into Event Functions. | [`../../../cloudrun-development/SKILL.md`](../../../cloudrun-development/SKILL.md) |
| `api/*` Node Serverless Functions | Few short JSON routes, no VPC, no long stream → HTTP Cloud Function (`scf_bootstrap`, port `9000`). Five or more routes, Next co-located APIs, TCP DB/Redis, or SSE → CloudRun. Prefer one CloudRun service over function explosion. Rewrite `VercelRequest` / `VercelResponse` only when landing on Functions. | [`../../../cloud-functions/SKILL.md`](../../../cloud-functions/SKILL.md) vs [`../../../cloudrun-development/SKILL.md`](../../../cloudrun-development/SKILL.md) |
| Edge Functions / `middleware.ts` / Edge Config | CloudBase has **no Vercel Edge isolate**. Run middleware and rewrite logic inside the CloudRun Next process or an Express gateway. Map Edge Config to env vars or a PG/config table. Flag `runtime = 'edge'`, `@vercel/edge`, and Edge-only APIs as `manual` rewrite gaps. | [`../../../cloudrun-development/SKILL.md`](../../../cloudrun-development/SKILL.md) |
| Vercel Postgres / Neon / `POSTGRES_URL` / Neon `DATABASE_URL` | Generic PostgreSQL → CloudBase PostgreSQL. Use the DTS **document** path in [`../_shared/dts.md`](../_shared/dts.md) plus [`../../../postgresql-development-cloudbase/SKILL.md`](../../../postgresql-development-cloudbase/SKILL.md). Do **not** run `cloudbase-migrate` `schema` / `copy` / `sql-api` / `verify`: those modules currently serve only `source.provider: supabase`. Apps that keep TCP / `pg` / Prisma need **DEDICATED** PG. Hosts containing `-pooler.` must not be used for dump/replication snapshots. Neon Auth (`neon_auth`) is vendor-internal, not CloudBase Auth. Do **not** map Neon to MySQL. | DTS + PG development skill |
| Marketplace **Supabase** behind a Vercel app | Existing `supabase` provider (Auth / Storage / Realtime / functions), not generic PG. | [`../supabase/index.md`](../supabase/index.md) |
| Vercel Blob | Lock the target plane in [`../_shared/storage-boundary.md`](../_shared/storage-boundary.md). **Default: Direct Tencent COS** via COS Migration Service / `coscli` / `rclone copy` (never `rclone sync`; no plaintext keys in `rclone.conf`). Use `pgstore` only if the migrated app will call Storage API + RLS, and then write through PG Storage HTTP API / TUS. Do **not** use `cloudbase-migrate --modules storage` for Vercel Blob; that module is implemented only for **Supabase Storage → `pgstore`**. Legacy COS only for leftover non-PG envs. Rewrite `@vercel/blob` `put` / `del` / `list`. Objects larger than **21 MiB** must not proxy through CloudRun. | storage-boundary + [`../../../postgresql-development-cloudbase/references/storage-pg.md`](../../../postgresql-development-cloudbase/references/storage-pg.md) + [`../../../cloud-storage-web/SKILL.md`](../../../cloud-storage-web/SKILL.md) + [`../../../cloudrun-development/references/storage-mount.md`](../../../cloudrun-development/references/storage-mount.md) |
| Vercel KV / Upstash Redis | **BYOR** Tencent Redis/Valkey in the same region/VPC. CloudRun `VpcConf` dual-NIC; inject `REDIS_URL` via `EnvParams`. Upstash REST (`UPSTASH_REDIS_REST_*`, `@upstash/redis`) is not drop-in TCP Redis — keep Upstash until the app is rewritten. Cloud Functions V2 have **no VPC**; KV apps that need Redis TCP go to CloudRun. There is no CloudBase-hosted Redis to migrate into. | [`../../../cloudrun-development/references/vpc-and-database.md`](../../../cloudrun-development/references/vpc-and-database.md) |
| Cron (`vercel.json` `crons`, 5-field HTTP GET) | Depends on the **live function backend**. Prefer MCP `queryEnv(action="info")` derived `EnvInfo.FunctionBackend` (`function_v2` / `scf`), or `queryFunctions(action="getFunctionRuntimes")` `data.backend`. If only raw `tcb/DescribeEnvInfo` is available, use `Functions[].Backend` (`cbf` = V2). **V2 / `cbf` / `function_v2`: no timer triggers.** Use Dedicated PG `pg_cron` (+ `tencentdb_scf` POST `/v1/functions/<name>` when the job is an HTTP function), or CloudRun + an external scheduler. **V1 SCF** may use 7-field timers (`秒 分 时 日 月 星期 年`). Freeze mutating cron at CP4. | [`../supabase/scheduled-tasks.md`](../supabase/scheduled-tasks.md), [`../../../cloud-functions/SKILL.md`](../../../cloud-functions/SKILL.md), [`../../../cloud-api-operations/SKILL.md`](../../../cloud-api-operations/SKILL.md) |
| Env vars | `process.env.*` stays. CloudRun: `serverConfig.EnvParams` (read-modify-write; do not replace the whole map). Functions: `envVariables` (enforce the conservative **8 KB** product ceiling). Reserved prefixes are `TCB_`, `AGS_`, and `CLOUDBASE_`, except `CLOUDBASE_APIKEY` and `CLOUDBASE_API_KEY` are allowed; other reserved keys fail with `InvalidParameterValue.EnvironmentSystemProtect`. See [`../supabase/function-migration.md`](../supabase/function-migration.md). `NEXT_PUBLIC_*` is build-time and must be present at CloudRun **image build**, not only at runtime. Never commit secrets. | CloudRun / Functions / [`../../../cloudbase-declarative-deploy/SKILL.md`](../../../cloudbase-declarative-deploy/SKILL.md) |
| Custom domains | Gateway custom domain, **not** a security domain. `queryGateway listCustomDomains` → `manageGateway createRoute`; first bind uses `bindCustomDomain` + SSL `certificateId`. Mainland custom domains need ICP. DNS/ICP writes often need the user. Preview deployments map to separate CloudBase envs. The gateway intercepts `/.well-known/openid-configuration` on custom domains. | [`../../../cloudbase-platform/SKILL.md`](../../../cloudbase-platform/SKILL.md) domain table, [`../../../cloud-api-operations/references/recipes/custom-domain.md`](../../../cloud-api-operations/references/recipes/custom-domain.md), [`../../../cloud-api-operations/references/recipes/icp-filing-readiness.md`](../../../cloud-api-operations/references/recipes/icp-filing-readiness.md) |
| Clerk / Auth0 / NextAuth | Vercel has no first-party Auth. Keep the IdP until the user chooses CloudBase Auth. Password hashes cannot be imported; reset or keep the IdP and bridge with **Auth v4 RS256 custom tickets**. | [`../../../auth-nodejs-cloudbase/SKILL.md`](../../../auth-nodejs-cloudbase/SKILL.md), [`../supabase/auth-migration.md`](../supabase/auth-migration.md) |

MySQL attached to a Vercel app is out of this router; do not send it to `supabase` or treat it as Neon.

## Compute Hard Limits (Current CloudRun Facts)

Do not design to the unified gateway’s 900s route timeout. Current multi-tenant CloudRun facts:

| Limit | Fact | Migration implication |
| --- | --- | --- |
| CloudRun ingress | Compiled proxy read/send timeout **65s**; request body **21 MiB**. CDN origin timeout **60s**. Function V2 on the same substrate inherits this. | Sync handlers, AI TTFB, and webhook waits above **60–65s** drop. Large uploads bypass CloudRun (COS presign or Storage API). |
| SSE / WebSocket | Buffering is off, but TTFB **> 60–65s** or inter-chunk idle **> 65s** still disconnects. | Emit SSE comments/heartbeats **under 60s** (15–30s recommended). WebSocket needs app-level ping + reconnect. |
| Long work | No native CloudRun one-shot Job. | Move work longer than 65s to an async queue / background + poll. Do not copy Vercel `maxDuration` values. |
| Runtime split | HTTP Function V2: Node only (`Nodejs24.11`), port 9000, **no timer, no VPC**. CloudRun Container: any language, injected `PORT`. | Go/Python/Ruby Vercel Functions cannot land on V2 Functions; use CloudRun. |

Public FAQ claims that CloudRun has no timeout are false for current multi-tenant CloudRun. Do not invent console timeout knobs.

## Hard Bans

Refuse these public-page or ad-hoc recipes:

- Registering Vercel as a `cloudbase-migrate` source provider, or adding a Vercel module inside the tool
- Passing Neon / Vercel Postgres into `source.provider: supabase`
- Semicolon-split SQL import
- Mapping Vercel Blob on a PG env to classic `app.uploadFile` / `cloud://` fileID
- `rclone` / `coscli` writes into `pgstore`
- Blind 5-field → 7-field V1 timer rewrite on a V2 environment
- HS256 `CUSTOM_LOGIN_SECRET` custom-login samples (use Auth v4 RS256 tickets)
- Shipping or running public-page `batch-migrate-functions.js` / `migrate-vercel-config.js` as Toolkit tools
- Treating “CloudRun has no timeout” or a 900s Function timeout as the user-facing SLA

## Cutover and Acceptance

Tool exit codes do not prove a Vercel cutover. After plane work:

1. Rewrite runtime env (`POSTGRES_URL` / `DATABASE_URL`, Blob tokens, Redis URL, `NEXT_PUBLIC_*` rebuild).
2. Freeze writes and mutating cron; confirm maintenance mode fails closed (CP4).
3. Bind custom domain only after ICP/DNS facts are known; keep preview envs separate.
4. Run real browser + API CP3, then [`../_shared/acceptance.md`](../_shared/acceptance.md) CP1–CP4 with the 7-state ledger.
5. Record leftover `manual` / `unknown` / `gap` items. Critical gaps block traffic switch.

Items the tool cannot prove include: CloudRun 65s/SSE behavior, Blob SDK rewrite, KV REST→TCP rewrite, V2 cron replacement, `NEXT_PUBLIC_*` rebuild, custom-domain/ICP, and Auth IdP bridging.
