# Migration Guides Index

One directory per migration source (`<source>/index.md` + focused `<topic>.md` files). Cross-source preflight and acceptance pointers live in `_shared/`.

This index follows the status-tiering and 5-section topic conventions defined in [`../../cloud-api-operations/references/recipes/README.md`](../../cloud-api-operations/references/recipes/README.md) (without recipe numbering, because migration guides are organized by source rather than control-plane recipe sequence). Value-level `(verified)` annotations MAY appear on single parameters or verdicts only — never on entire sections or tables.

## Supported Sources

| Source | Entry | Status |
| --- | --- | --- |
| Supabase | [supabase/index.md](./supabase/index.md) | 🟡 Partially verified (2026-12-21): **Verified** — `pg_dump --column-inserts` + cleanup (`\restrict`/`OWNER TO`) -> `applyMigration` / `tcb/ExecutePGSql` & role-scoped RLS readback; `tcb/CreateApiKey` (explicit `EnvId`) & `tencentdb_scf` credential config; `tcb/CreateFunction` / `UpdateFunctionCode` (V2 `Nodejs24.11` HTTP `scf_bootstrap`+9000) & single-header `Authorization: Bearer` 200; dedicated `PHYSICAL_LOCAL_SSD` `postgres/ModifyDBInstanceParameters` + `pg_cron` -> `tencentdb_scf_post` -> HTTP 200 & consecutive cron triggers; `postgres/CreateDBInstanceNetworkAccess` secondary VPC/subnet access & `DescribeDBInstanceAttribute` (`network changing` -> `running`) readback; `postgres/ModifyDBInstanceSSLConfig` (`ConnectAddress` IP SAN switch) & `DescribeDBInstanceSSLConfig` (`CAUrl` CA chain) readback; `cloudbase_realtime` idempotent publication + `cloudbase_realtime_admin` grant + RLS readback; `/auth/v1/signin/custom` (`<private_key_id>/@@/<JWT>`) exchange 200. **Not yet run (doc-checked; verify before relying on it)** — `auth.users` export -> `admin.auth.admin.createUser` original-password sign-in; `storage.download`/`upload` migration & `storage.objects` Policy E2E; V2 `tcb/UpdateFunctionConfiguration` `Environment.Variables.CLOUDBASE_APIKEY` readback & zero-downtime key rotation pool swap; `ValueFrom`/`FieldRef` Secret refs; third-party OAuth/SSO reconfiguration & `linkIdentity`; browser `@supabase/supabase-js` E2E after `X-Supabase-Api-Version` CORS fix; CloudRun `VpcConf` direct `5432` restore; DTS full-database migration (out of scope). |

## Shared Pointers

- [Preflight (`_shared/prerequisites.md`)](./_shared/prerequisites.md)
- [PostgreSQL DTS Pre-Flight, Failure Triage & Sequence Alignment (`_shared/dts-postgresql.md`)](./_shared/dts-postgresql.md)
- [Acceptance & Cleanup (`_shared/acceptance.md`)](./_shared/acceptance.md)
- [Target Backend Matrix (`supabase/index.md`)](./supabase/index.md#target-backend-compatibility-matrix)
