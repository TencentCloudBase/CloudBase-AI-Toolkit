# Supabase Scheduled Tasks (`pg_cron`) & Webhooks (`pg_net`)

## When to use

Use when rebuilding Supabase `pg_cron` jobs or `pg_net` database webhooks in CloudBase, configuring `shared_preload_libraries` + `tencentdb_scf` via Cloud API, or troubleshooting `tencentdb_polaris` / `SQLSTATE 08006` / `X-Tcb-Webfn` / `5-field vs 7-field cron`.

Does NOT cover generic CloudBase PostgreSQL schema design ([`../../../postgresql-development-cloudbase/SKILL.md`](../../../postgresql-development-cloudbase/SKILL.md)) or unrelated control-plane APIs ([`../../../cloud-api-operations/SKILL.md`](../../../cloud-api-operations/SKILL.md)).

## Prerequisites

- Complete [`../_shared/prerequisites.md`](../_shared/prerequisites.md), including `sts/GetCallerIdentity` (`2018-08-13`) to confirm account-level identity with PostgreSQL CAM permissions (`TCB_QcsRole` and environment API Key cannot call `postgres/*` control-plane APIs; see [`../../../cloud-api-operations/references/calling-methods.md`](../../../cloud-api-operations/references/calling-methods.md)).
- Probe live PG capability on the target instance before assuming availability: inspect `TenantType` (`tcb/DescribeEnvInfo`), `DBInstanceStorageType` (`PHYSICAL_LOCAL_SSD` vs `CLOUD_HSSD`) & `DBKernelVersion` (`≥ v17.10_r1.19` for `tencentdb_scf` + `tencentdb_polaris`) via `postgres/DescribeDBInstanceAttribute` (`2017-03-12`), and verify `pg_cron`/`tencentdb_scf` appear in `pg_available_extensions` and `DescribeDBInstanceParameters` (`shared_preload_libraries` enum). Dedicated PG is confirmed to support `pg_cron`; if a `SHARED` instance lacks preload/extension support, upgrade via `tcb/UpgradePGInstanceToDedicated` ([`../../../cloud-api-operations/references/recipes/pg-instance-spec.md`](../../../cloud-api-operations/references/recipes/pg-instance-spec.md)).

## API & Execution Sequence

### Cloud API First-Class Actions (`postgres/2017-03-12` & `tcb/2018-06-08`)

Equivalent HTTP API 3.0: `POST /`, `Host: postgres.tencentcloudapi.com` (or `tcb.intl.tencentcloudapi.com`), `X-TC-Action`, `X-TC-Version`, `X-TC-Region` (top-level `region`, never in `params`), TC3-HMAC-SHA256 signing.

| Step | service / Action / Version | Minimal Request Payload (Placeholders) | Success / Failure Criteria | Read-Only Readback |
| --- | --- | --- | --- | --- |
| 0. Locate PG instance & storage type | `postgres` / `DescribeDBInstances` & `DescribeDBInstanceAttribute` / `2017-03-12` | `{"DBInstanceId":"<dbInstanceId>"}` | Success: confirms `DBInstanceStorageType` (`PHYSICAL_LOCAL_SSD` vs `CLOUD_HSSD`) & `DBKernelVersion ≥ v17.10_r1.19`. Fail: `CLOUD_HSSD` blocks `tencentdb_scf` Polaris discovery. | `postgres` / `DescribeDBInstanceAttribute` / `2017-03-12` |
| 1. Read current preload params | `postgres` / `DescribeDBInstanceParameters` / `2017-03-12` | `{"DBInstanceId":"<dbInstanceId>","ParamName":"shared_preload_libraries"}` | Success: returns current `shared_preload_libraries` list and allowed enum values. | Same call + `tcb/ExecutePGSql` `SHOW shared_preload_libraries;` |
| 2. Append preload libs (auto-reboots) | `postgres` / `ModifyDBInstanceParameters` / `2017-03-12` | `{"DBInstanceId":"<dbInstanceId>","ParamList":[{"Name":"shared_preload_libraries","ExpectedValue":"<current>,pg_cron,tencentdb_polaris,tencentdb_scf"}]}` | Success: returns `TaskId` and reboot completes (`polaris` before `scf`). Fail: parameter/permission error (`UnauthorizedOperation` -> CAM grant). | `postgres` / `DescribeTasks` / `2017-03-12` `{"TaskId":<taskId>}` + `tcb/ExecutePGSql` `SELECT setting FROM pg_settings WHERE name='shared_preload_libraries';` |
| 3. Issue target-env API Key | `tcb` / `CreateApiKey` / `2018-06-08` | `{"EnvId":"<envId>","KeyType":"api_key","KeyName":"<name>","ExpireIn":86400}` | Success: returns `KeyId` & one-time plaintext `ApiKey` with `iss`/`aud` = `<envId>` and `kid` in target JWKS. Fail: quota limit 5. | `tcb` / `DescribeApiKeyList` / `2018-06-08` `{"EnvId":"<envId>"}` |
| 4. Create extensions, credentials & job | `tcb` / `ExecutePGSql` / `2018-06-08` (equivalent MCP `managePgDatabase(action="execute")` / CLI `tcb db execute`) | `{"EnvId":"<envId>","Sql":"<single-sql-statement>"}` | Success: in order `pgcrypto` -> `pg_cron` -> `tencentdb_polaris` -> `tencentdb_scf`; `wait_until_running()`; `set_cloudbase_env_id` & `set_cloudbase_api_key` return `true`; `tencentdb_scf_post` returns `req_id`; `cron.schedule` returns `jobid`. | `tcb/ExecutePGSql` querying `pg_extension`, `tencentdb_scf.tencentdb_scf_result(<req_id>)`, `cron.job`, `cron.job_run_details`, `tencentdb_scf._http_response`. |

### Execution Path Selection

- **Pure SQL scheduled job**: Dedicated PG + `pg_cron` (`cron.schedule`, standard 5-field cron preserved).
- **PG -> CloudBase Function HTTP POST** (`/v1/functions/<fn>`): Dedicated `PHYSICAL_LOCAL_SSD` PG + `pg_cron` + `tencentdb_scf` (<https://docs.cloudbase.net/database/postgresql/tencentdb-scf>, <https://cloud.tencent.com/document/product/409/134632>).
- **External arbitrary URLs, non-POST methods, custom filtered headers, or `CLOUD_HSSD` PG**: Replace `pg_net` / webhook logic with CloudBase Functions ([`../../../cloud-functions/SKILL.md`](../../../cloud-functions/SKILL.md)) or CloudRun ([`../../../cloudrun-development/SKILL.md`](../../../cloudrun-development/SKILL.md)), per `supabase.md#manual`.

## Pitfalls

- **5-field vs 7-field cron**: `pg_cron` uses standard **5-field** cron; CloudBase V1 function timer triggers use **7-field** cron, and V2 functions do **not** support timer triggers. Never copy expressions across systems blindly.
- **`pg_net` is unsupported**: CloudBase PG cannot enable `pg_net`; migrate webhooks to Cloud Functions / CloudRun or `tencentdb_scf` (only when POST to `/v1/functions/<fn>` suffices).
- **`tencentdb_scf` strict request contract**:
  - **POST only**; `path` MUST start with `/v1/functions/` (≤ 512 chars, alphanumeric/hyphen/underscore, no query string — `?webfn=true` fails with `SQLSTATE 22023`).
  - URL converges to `https://<env_id>.api.intl.tcloudbasegateway.com<path>`; 30x redirects disabled.
  - Server injects `Authorization: Bearer <api_key>`, `Content-Type: application/json`, and `User-Agent`; sensitive headers (`Authorization`, `Host`, `Cookie`, `Content-Type`, `X-Forwarded-*`, etc.) are stripped — pass app identity in `body`.
- **V1 vs V2 `X-Tcb-Webfn` header**: On **V2 (`Backend=cbf`)**, pass `headers := '{}'::jsonb` (HTTP functions are hit directly). On **V1 (`Backend=scf`)**, HTTP/Web functions require `headers := '{"X-Tcb-Webfn":"true"}'::jsonb` or return `400 FUNCTIONS_PARAM_INVALID` (never put `?webfn=true` in `path`).
- **`CLOUD_HSSD` storage type limitation**: Cloud-disk PG instances (`DBInstanceStorageType=CLOUD_HSSD`) may fail `tencentdb_scf_post` at service discovery (`1004-request timetout` / `SQLSTATE 08006` / `tencentdb_polaris cache is unavailable`). Inspect `DBInstanceStorageType` (`PHYSICAL_LOCAL_SSD` vs `CLOUD_HSSD`) and `tencentdb_polaris.status()` before debugging function code.
- **Wrong-env API Key**: `401 ACCESS_TOKEN_KID_INVALID` indicates the key stored in `tencentdb_scf.config` was issued for another env; re-issue via `tcb/CreateApiKey` with explicit `EnvId` and re-run `set_cloudbase_api_key`.
- **`tencentdb_scf_result` returns `NULL`**: Check transaction commit, `tencentdb_scf.request_queue`, or result TTL (6 hours).
- **Cutover maintenance freeze (fail-closed)**: Before switching production traffic or running final DB catch-up, pause/fence active `pg_cron` write jobs and verify maintenance-mode invocations fail closed so scheduled tasks do not mutate source or target mid-cutover.
- **Preload reboot risk**: `ModifyDBInstanceParameters` automatically triggers reboot (do NOT call `RestartDBInstance` again); ensure app reconnect logic exists and do not manually `DROP EXTENSION` on install failures. `DescribeTasks` may lag behind actual `pg_settings` / `pg_stat_activity` readiness.

## Verification

1. Confirm via `tcb/ExecutePGSql`: `pg_settings` (`shared_preload_libraries`), `pg_extension` (4 extensions), and `pg_stat_activity` (`pg_cron launcher` & `tencentdb_scf launcher`).
2. Confirm `tencentdb_scf.tencentdb_scf_result(<req_id>)` returns **`status_code = 200 AND error_msg IS NULL AND timed_out = false`** (verified).
3. Confirm `cron.job` (`active = true`) and `cron.job_run_details` (`status = 'succeeded'`) align with `200` rows in `tencentdb_scf._http_response` (scheduler `succeeded` alone does not prove target function returned `200`).
4. Close out via [`../_shared/acceptance.md`](../_shared/acceptance.md).
