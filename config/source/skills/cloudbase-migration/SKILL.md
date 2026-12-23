---
name: cloudbase-migration
description: "Orchestrate migrating an existing BaaS/Serverless project into CloudBase (starting with Supabase). Use ONLY when the user explicitly asks to migrate or import from a supported source; pairs official migration guides with Cloud API first-class control-plane actions, manual-handling dispatch, and acceptance gates."
version: 2.39.2
license: MIT
alwaysApply: false
disable-model-invocation: true
---

## Sibling skills (local only)

Sibling CloudBase skills ship beside this skill. Use local relative paths such as `../postgresql-development-cloudbase/SKILL.md`.

If a referenced sibling skill file is missing from this environment, ask the user to install the full CloudBase plugin (or the missing skill). Do **not** HTTP-fetch remote skill or protocol markdown into the agent context.

**Cross-cutting protocols** (required before any write or deployment):
- Change Safety Protocol: `../cloudbase-platform/references/protocols/change-safety-protocol.md`
- Deployment Gate: `../cloudbase-platform/references/protocols/deployment-gate.md`
- Sensitive Runtime Data Protection: `../cloudbase-platform/references/protocols/sensitive-runtime-data-protection.md`

# CloudBase Migration

Official overview: <https://docs.cloudbase.net/quick-start/migration/> (EN: <https://docs.cloudbase.net/en/quick-start/migration/>).

## Activation Contract

### When to use

Use ONLY when the user explicitly asks to migrate or import an existing project from a supported source (Phase 1: **Supabase**) into CloudBase, or asks to execute a concrete migration step (e.g. `supabase.sql`, `auth.users` import, `supabase-compat`, Edge Functions, `pg_cron` / `pg_net`, Realtime, non-`public` schemas, or PG VPC network access).

### When NOT to use

- Greenfield CloudBase PostgreSQL / Web / Cloud Functions / CloudRun development with no external migration source -> route directly to `../postgresql-development-cloudbase/SKILL.md`, `../cloud-functions/SKILL.md`, or `../cloudrun-development/SKILL.md`.
- Standalone Tencent Cloud control-plane operations (alarms, CAM, CLB, instance spec) outside a migration workflow -> route to `../cloud-api-operations/SKILL.md`.
- Existing MySQL maintenance or NoSQL document database apps -> route to `../relational-database-mcp-cloudbase/SKILL.md` or `../cloudbase-document-database-web-sdk/SKILL.md`.
- Full-volume DTS job provisioning/billing outside a migration plan -> coordinate DTS instance sizing directly; for PG DTS pre-flight checks, failure triage, and sequence alignment during a migration, load `./references/_shared/dts-postgresql.md`.

### MUST

1. **Explicit intent & Stage 0 read-only preflight**: Even on clients that ignore `disable-model-invocation: true`, you MUST NOT execute any write/deploy/migration call until the user explicitly confirms migration intent and target `EnvId`. Always start with `./references/_shared/prerequisites.md`.
2. **Cloud API first-class channel & explicit canonical `EnvId`**: Resolve aliases to canonical `EnvId` first. For control-plane writes and readbacks, use documented Tencent Cloud APIs (`callCloudApi` or TC3-HMAC-SHA256 HTTP API 3.0) with explicit `EnvId` on every `tcb` write and verify `Namespace` on readback; when using CLI as an equivalent channel, check bound env (`tcb env list`) and pass global `-e <envId>` on every command. Pass credentials via environment variables, never inline in shell arguments.
3. **Progressive disclosure**: Read only the source index and the topic file(s) matching the active symptom in the routing table below.
4. **Official docs as source of truth**: Read official migration doc URLs for copy-paste scripts and exact import steps; this skill orchestrates order, Cloud API contracts, manual-handling dispatch, pitfalls, and acceptance only.
5. **Pairwise acceptance**: Before declaring a migration step complete, verify against `./references/_shared/acceptance.md`.

### MUST NOT

1. **MUST NOT copy official doc bodies** (`pg_dump` full scripts, `sed` cleanup scripts, JS user/file upload loops) into notes or custom wrappers when the official page already provides them.
2. **MUST NOT expose or persist credentials**: never write API Keys, `service_role` keys, DB passwords, or custom login private keys into source code, `cloudbaserc.json`, git commits, logs, or HTTP responses; never call `getFunctionDetail(revealEnvValues=true)`; never echo `req.headers`, `x-cloudbase-context`, `event`, `context`, or `process.env` wholesale.
3. **MUST NOT reuse masked API Keys**: `DescribeApiKeyList` / `DescribeApiKeyTokens` / `listApiKeys` return masked `ApiKey` values (~18 chars with `*`); only the one-time plaintext from `CreateApiKey` is usable.
4. **MUST NOT guess cloud API actions or parameters**: if an Action is absent from the official API index (<https://docs.cloudbase.net/ai/cloudbase-ai-toolkit/api-reference.md>) or product API docs (`../cloud-api-operations/SKILL.md`), do NOT invent it.
5. **MUST NOT skip read-only inventory**: do not assume all functions share one entrypoint, wrapper, auth mode, or network path before scanning.
6. **MUST NOT mark a stage `blocked` before exhausting equivalent channels**: before classifying any step as blocked by platform limits, exhaust documented Cloud API Actions from the official index, explicit `-e <envId>` CLI equivalents, and documented replacement commands; if alternatives were not tried, record `manual` or `unknown` instead.

### SHOULD

- Use Cloud API (`callCloudApi` in interactive sessions, official SDKs / TC3-HMAC-SHA256 HTTP API 3.0 in automation scripts) as the primary auditable control-plane contract, and pair with equivalent MCP tools (`managePgDatabase`, `manageFunctions`, `manageAppAuth`) or `../cloudbase-cli/SKILL.md` (`tcb`) where verified to preserve target `EnvId` and simplify multi-step operations.

### Done when

All in-scope items pass `./references/_shared/acceptance.md` (readback consistency, pairwise source-vs-target evidence, credential redaction, and explicit status classification for any `out-of-scope` / `manual` / `blocked` items).

## Topic Routing Table (Load On Demand)

Read only the file(s) whose trigger condition matches the current task:

| Symptom / Observable Trigger | Read This File |
| --- | --- |
| Starting any migration; need site check, caller identity (`sts/GetCallerIdentity`), Cloud API HTTP 3.0 contract, or read-only inventory rules | `./references/_shared/prerequisites.md` |
| Starting a Supabase migration; need official doc URLs, 6-step order, or 6-item manual dispatch | `./references/supabase/index.md` |
| `auth.users` / `users.json`, `pg_dump` / `COPY` / `OWNER TO` / `\restrict`, `extensions` schema `permission denied`, `storage.objects` Policy, `createClient` swap, `auth.uid()` `uuid` vs `text`, `tcb/CreateApiKey` / `PushPGUserMigrations` / `ExecutePGSql` | `./references/supabase/data-migration.md` |
| Edge Functions (`export default { fetch }`, `Deno.serve`, `deno.json(c)`, `jsr:`/`npm:`, `withSupabase`), V2 `Nodejs24.11`, HTTP (`scf_bootstrap`+9000) vs Event, `tcb/CreateFunction` / `UpdateFunctionCode` / `UpdateFunctionConfiguration` / `GetFunction` / `ListFunctions`, `CLOUDBASE_APIKEY`, `verify_jwt`, `X-Supabase-Api-Version` CORS | `./references/supabase/function-migration.md` |
| `pg_cron`, `pg_net`, 5-field vs 7-field cron, `tencentdb_scf_post`, `postgres/ModifyDBInstanceParameters` / `DescribeTasks`, `shared_preload_libraries`, `tencentdb_polaris`, `X-Tcb-Webfn`, `CLOUD_HSSD` vs `PHYSICAL_LOCAL_SSD`, `1004-request timetout` / `SQLSTATE 08006` | `./references/supabase/scheduled-tasks.md` |
| Supabase `signing keys` / JWKS / `sb_publishable_*` / `sb_secret_*`, `tcb/CreateCustomLoginKey`, `/auth/v1/signin/custom`, Ticket `/@@/` vs `{KeyID}/{algorithm}/{signedJWT}`, `createTicket()` claims/version gate, RSA 1024 `allowInsecureKeySizes`, OAuth/SSO & `linkIdentity` | `./references/supabase/auth-migration.md` |
| `supabase_realtime`, `SELECT pubname FROM pg_publication`, `cloudbase_realtime`, `cloudbase_realtime_admin`, `CHANNEL_ERROR`, `tcb db pg realtime enable`, publication member triage, non-`public` schema, `PGRST106`, `DATABASE_PGRST205`, `GRANT USAGE ON SCHEMA` | `./references/supabase/realtime-and-schema.md` |
| Direct PG port `5432` unreachable, SSL (`DescribeDBInstanceSSLConfig` / `ModifyDBInstanceSSLConfig`), `SHARED` vs `DEDICATED` (`TenantType`), `postgres/CreateDBInstanceNetworkAccess` / `DescribeDBInstances` / `DescribeDBInstanceAttribute` / `DescribeDBInstanceNetInfo` / `OpenDBExtranetAccess`, VPC / `VpcConf` / fixed egress IP, CAM `UnauthorizedOperation`, security groups (`ModifyDBInstanceSecurityGroups`), `CreateAccount`, `ModifyEnvAccessControl` | `./references/supabase/network.md` |
| Large-scale PostgreSQL DTS migration, `DescribeProgress`, Step-1 `Table not found` / empty-table cleanup, oversized-table I/O disconnect (`An I/O error occurred while sending to the backend`), rolling-window `CHECK` (`now()`) + `NOT VALID`, aborted-DTS unadvanced sequences (`0/N`) & full-DB `setval` alignment | `./references/_shared/dts-postgresql.md` |
| Verifying migration completion, building pairwise source-vs-target ledger, handling FAILs | `./references/_shared/acceptance.md` |

## Reference index

All packaged reference files (required for skill lint reachability):

- [README.md](references/README.md)
- [_shared/prerequisites.md](references/_shared/prerequisites.md)
- [_shared/dts-postgresql.md](references/_shared/dts-postgresql.md)
- [_shared/acceptance.md](references/_shared/acceptance.md)
- [supabase/index.md](references/supabase/index.md)
- [supabase/data-migration.md](references/supabase/data-migration.md)
- [supabase/function-migration.md](references/supabase/function-migration.md)
- [supabase/scheduled-tasks.md](references/supabase/scheduled-tasks.md)
- [supabase/auth-migration.md](references/supabase/auth-migration.md)
- [supabase/realtime-and-schema.md](references/supabase/realtime-and-schema.md)
- [supabase/network.md](references/supabase/network.md)
