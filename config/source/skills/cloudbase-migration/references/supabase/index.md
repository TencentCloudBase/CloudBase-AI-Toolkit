# Migrate from Supabase

## Official Reference URLs (Do Not Copy Bodies)

- Import guide (Agent-readable raw markdown): <https://docs.cloudbase.net/quick-start/migration/supabase.md>
- Supabase-compatible endpoint (Public Beta): <https://docs.cloudbase.net/quick-start/migration/supabase-compat.md>
- Migration overview: <https://docs.cloudbase.net/quick-start/migration/> (EN: <https://docs.cloudbase.net/en/quick-start/migration/>)
- Official CloudBase Cloud API index: <https://docs.cloudbase.net/ai/cloudbase-ai-toolkit/api-reference.md>

## Mandatory Order

Start with [`../_shared/prerequisites.md`](../_shared/prerequisites.md), verify target env via `tcb/DescribeEnvInfo` (`2018-06-08`) is **PostgreSQL + Auth v4** (see `supabase-compat#get-key`), then follow the 6 official anchors in strict order:

1. `#prepare` — Provision PG + Auth v4 env; issue Publishable Key & API Key via `tcb/CreateApiKey` (API Key for local/server scripts only); gather source DB connection string & `service_role` key.
2. `#users` — Export `auth.users` -> import via `admin.auth.admin.createUser` preserving IDs and password hashes (**MUST precede business tables** because foreign keys reference `auth.users`).
3. `#database` — Export `public` schema with `--column-inserts` -> clean non-SQL/platform statements -> enable extensions in `extensions` schema + grant usage -> push migration (`tcb/PushPGUserMigrations` or equivalent MCP `managePgDatabase` / CLI `tcb db pg migration`).
4. `#storage` — Copy bucket objects -> recreate `storage.objects` Policies.
5. `#manual` — Dispatch the 6 manual-handling items using the table below.
6. `#switch` — Replace `createClient` URL & Key (`supabase-compat#replace`), then run [`../_shared/acceptance.md`](../_shared/acceptance.md).

## Six Manual-Handling Items Dispatch

Every path below resolves to a local sibling file in this skill pack:

| # | Official `#manual` Item | Migration Topic File | Sibling Capability Skill(s) |
| --- | --- | --- | --- |
| 1 | Edge Functions (`supabase.functions` unsupported) | [function-migration.md](./function-migration.md) | [`../../../cloud-functions/SKILL.md`](../../../cloud-functions/SKILL.md), [`../../../cloud-functions/references/http-functions.md`](../../../cloud-functions/references/http-functions.md), [`../../../cloud-functions/references/http-function-credentials.md`](../../../cloud-functions/references/http-function-credentials.md) |
| 2 | Scheduled tasks (`pg_cron`) | [scheduled-tasks.md](./scheduled-tasks.md) | [`../../../postgresql-development-cloudbase/SKILL.md`](../../../postgresql-development-cloudbase/SKILL.md), [`../../../cloud-api-operations/SKILL.md`](../../../cloud-api-operations/SKILL.md), [`../../../cloudrun-development/SKILL.md`](../../../cloudrun-development/SKILL.md) |
| 3 | Database Webhooks (`pg_net` unsupported) | [scheduled-tasks.md](./scheduled-tasks.md) | [`../../../cloud-functions/SKILL.md`](../../../cloud-functions/SKILL.md), [`../../../cloudrun-development/SKILL.md`](../../../cloudrun-development/SKILL.md) |
| 4 | Third-party login & custom auth | [auth-migration.md](./auth-migration.md) | [`../../../auth-tool-cloudbase/SKILL.md`](../../../auth-tool-cloudbase/SKILL.md), [`../../../auth-nodejs-cloudbase/SKILL.md`](../../../auth-nodejs-cloudbase/SKILL.md), [`../../../auth-web-cloudbase/SKILL.md`](../../../auth-web-cloudbase/SKILL.md), [`../../../http-api-cloudbase/SKILL.md`](../../../http-api-cloudbase/SKILL.md) |
| 5 | Non-`public` schemas | [realtime-and-schema.md](./realtime-and-schema.md) | [`../../../postgresql-development-cloudbase/SKILL.md`](../../../postgresql-development-cloudbase/SKILL.md), [`../../../postgresql-development-cloudbase/references/auth-and-rls.md`](../../../postgresql-development-cloudbase/references/auth-and-rls.md) |
| 6 | Realtime (`supabase_realtime` -> publication rebuild) | [realtime-and-schema.md](./realtime-and-schema.md) | [`../../../postgresql-development-cloudbase/references/realtime.md`](../../../postgresql-development-cloudbase/references/realtime.md), [`../../../cloud-api-operations/references/recipes/pg-instance-spec.md`](../../../cloud-api-operations/references/recipes/pg-instance-spec.md) |

Additional cross-cutting Supabase topic files:
- Core data/user/storage/cutover & Cloud API sequences -> [data-migration.md](./data-migration.md)
- PG direct TCP, VPC subnet network access (`CreateDBInstanceNetworkAccess`), CAM, egress IP -> [network.md](./network.md)
