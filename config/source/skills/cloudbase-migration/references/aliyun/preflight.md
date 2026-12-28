# Aliyun Stage 0 preflight (read-only)

Complete [`../_shared/prerequisites.md`](../_shared/prerequisites.md) first. Stay read-only. Print names, prefixes, counts, engines, and hosts only — never AccessKey secrets, database passwords, or `rclone.conf` material.

Fail closed: if a plane cannot be classified, record `unknown` with the missing evidence and do not migrate that plane.

## 1. Product inventory

Ask which of these exist, then probe. One estate can match several rows.

- RDS / PolarDB instances (engine + version)
- OSS buckets
- Function Compute, SAE, ACK
- Hosted Supabase (AnalyticDB / RDS / PolarDB)
- RAM users used by the **operator**
- App identity (IDaaS, self-built `users` table, hosted-Supabase Auth)
- Custom domains / CDN / certificates
- Out-of-scope stores: Redis/Tair, MongoDB, TableStore, MQ, AnalyticDB warehouse, MaxCompute

## 2. Database engine probe

Connect read-only. Do not guess from the product brand.

| Probe | PostgreSQL family | MySQL family |
| --- | --- | --- |
| Handshake / URL scheme | `postgres://` / `postgresql://` | `mysql://` |
| Version | `SELECT version();` | `SELECT VERSION();` / `SHOW VARIABLES LIKE 'version%';` |
| PolarDB extras | `polar_*` catalogs, vendor extensions | `SHOW VARIABLES` still MySQL-family |

Then:

- PostgreSQL → [index.md](./index.md) RDS/PolarDB PostgreSQL. PolarDB PG is PostgreSQL only after this probe.
- MySQL → [index.md](./index.md) RDS/PolarDB MySQL. Do not open [`../_shared/dts.md`](../_shared/dts.md).
- Mixed cluster with both engines → split by instance.

Vendor internals (`rdsadmin`, `rds_tools`, PolarDB AI schemas) are not application data. User schemas named `auth` or `storage` are **not** automatically Supabase platform schemas.

## 3. Hosted Supabase probe (fail closed)

Aliyun hosted Supabase is not official Supabase until proven.

1. `GET {SUPABASE_URL}/auth/v1/health`, JWKS, `/rest/v1/`, Storage list, Functions list.
2. Direct PG: are schemas `auth` / `storage` / `realtime` present? What does `auth.uid()` return? Is Storage backend OSS vs S3 vs local?
3. Edge runtime Deno vs CloudBase Node functions.
4. Vendor extensions (`rds_ai`, PolarDB AI) → treat as PostgreSQL extension gaps, not as a reason to skip the probe.

| Probe result | Route |
| --- | --- |
| Contract matches official Supabase (Auth + Storage API + `auth.users`) | [`../supabase/index.md`](../supabase/index.md); still rewrite function invoke; Storage bytes still obey [`../_shared/storage-boundary.md`](../_shared/storage-boundary.md) if the backend is raw OSS |
| PG only, no Auth/Storage APIs | Generic PostgreSQL path in [index.md](./index.md) |
| Storage is OSS-protocol, not Supabase Storage API | OSS row; do not run `--modules storage` |
| Probe incomplete | `unknown`; do not migrate |

Do not copy “keep `functions.invoke`” from Aliyun hosted-Supabase marketing. CloudBase compiles Edge Functions and switches invoke to `/v1/functions/<name>`.

## 4. OSS plane choice

Before any object copy, lock **one** target in [`../_shared/storage-boundary.md`](../_shared/storage-boundary.md):

- App will call `app.storage.from()` + RLS, object ≤ 100 GiB, no S3 client / CI crop → `pgstore`
- Existing non-PG env bound to `cloud://` → Legacy COS
- Typical OSS media/archive, S3 protocol, CDN/CI, >100 GiB, CloudRun `VolumesConf` → Direct Tencent COS (default)

Record: bucket, region, endpoint `oss-<region>.aliyuncs.com`, object count/size, ACL vs RAM policy, OSS SDK vs S3 compatibility, whether URLs are stored in DB.

## 5. Compute shape

Record runtime, trigger (HTTP / event / timer), VPC to RDS/Redis, always-on vs scale-to-zero, POSIX mounts, and latency SLO. Then open [compute.md](./compute.md). Probe CloudBase function backend with `queryFunctions(action="getFunctionRuntimes")` / `EnvInfo.FunctionBackend` before choosing Functions vs CloudRun.

## 6. Identity and cutover inputs

- RAM users/roles the **operator** needs (OSS read, RDS read, FC read) map to Tencent CAM, not CloudBase end-user Auth.
- App users / IDaaS / hosted-Supabase Auth → [cutover.md](./cutover.md). Password hashes are not a CloudBase Auth import.
- Mainland custom domains need ICP. DNS/ICP writes are often `manual`.

## 7. Unresolved plane rule

A sample estate such as “RDS PG + OSS + FC” must yield a plane table with **no unresolved `unknown` without a recorded reason**. Missing engine, missing OSS plane, or missing function backend is a stop, not a default.
