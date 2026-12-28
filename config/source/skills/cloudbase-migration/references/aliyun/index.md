# Migrate from Aliyun (product-split router)

Aliyun is a **cloud vendor**, not a BaaS. There is **no** `source.provider: aliyun` (or `rds` / `oss` / `polardb`) in `cloudbase-migrate`. Inventory products first, then route **each plane** onto an existing path.

Current automated provider on this skill pack: **`supabase` only**. Do not pass Aliyun URLs into the `supabase` provider unless the hosted-Supabase probe in [preflight.md](./preflight.md) proves an official-like contract.

Load in this order:

1. [`../_shared/prerequisites.md`](../_shared/prerequisites.md)
2. [preflight.md](./preflight.md) — read-only product inventory; fail closed on an unresolved plane
3. This routing table
4. The owner document for each in-scope plane
5. [compute.md](./compute.md) if FC / SAE / ACK / OSS static hosting is present
6. [cutover.md](./cutover.md) before any traffic switch

## Stage 0 product inventory

One Aliyun account often mixes several products. Record a plane table before any write. Unresolved rows stay `unknown` with a recorded reason; do not migrate them.

| Product / plane | Probe | Route | Do not |
| --- | --- | --- | --- |
| RDS / PolarDB **PostgreSQL** | `version()`, extensions, vendor schemas | Generic PostgreSQL path below | `supabase` provider on a generic RDS URL; `source.provider: aliyun` |
| RDS / PolarDB **MySQL** | `SHOW VARIABLES` engine | MySQL keep / attach / convert-to-PG below | `cloudbase-migrate --source-db-url mysql://…`; [`../_shared/dts.md`](../_shared/dts.md) |
| Hosted Supabase (AnalyticDB / RDS / PolarDB) | Auth/Storage/Functions + PG schemas | Probe-gated; see [preflight.md](./preflight.md) | Default to `supabase` without a live contract match |
| **OSS** | Bucket, region, size, SDK vs S3 API | [`../_shared/storage-boundary.md`](../_shared/storage-boundary.md) | `rclone` / `coscli` into `pgstore`; OSS bytes inside `cloudbase-migrate` |
| **FC / SAE / ACK** | Runtime, VPC, always-on vs request | [compute.md](./compute.md) | `cloudbase-migrate --modules functions` (Supabase Edge/Deno only) |
| RAM vs app identity | Operator RAM vs IDaaS / app users | [cutover.md](./cutover.md) | Copy Aliyun AccessKey into CloudBase env or `rclone.conf` |
| DNS / CDN / TLS | Custom domain, ICP, certs | [cutover.md](./cutover.md) | Treat OSS CDN as a CloudBase gateway domain |
| Redis / Tair, MongoDB, TableStore, MQ, AnalyticDB warehouse, MaxCompute | Inventory only | `out-of-scope` unless the user expands the task | Invent a CloudBase-hosted Redis/Mongo migrate |

### Sample estate: RDS PG + OSS + FC

| Plane | Chosen route | Ledger note |
| --- | --- | --- |
| RDS PostgreSQL | Generic PG path; large/low-downtime → [`../_shared/dts.md`](../_shared/dts.md) with `Supplier: aliyun` after live attach | `cloudbase-migrate verify` is `out-of-scope` until a registered PG provider exists on this pack |
| OSS media | Lock one of `pgstore` / Legacy COS / Direct COS in [`../_shared/storage-boundary.md`](../_shared/storage-boundary.md) **before** any copy. Typical Aliyun media defaults to **Direct Tencent COS** unless the app will use `app.storage.from()` + RLS | Tool `verify` is `out-of-scope` for OSS → COS |
| FC | [compute.md](./compute.md): Functions vs CloudRun after probing `function_v2` / VPC | Tool `verify` is `out-of-scope` for compute |
| Cutover | [cutover.md](./cutover.md) | CP3/CP4 stay `manual` until evidenced |

## RDS / PolarDB PostgreSQL

Treat as **generic PostgreSQL**, not Supabase.

- Current `cloudbase-migrate` on this pack registers only `supabase`. Do **not** invent `source.provider: postgres` / `aliyun` / `rds` in YAML for this pack, and do **not** run the `supabase` provider against a generic RDS URL.
- Large or low-downtime loads: documented **Tencent Cloud DTS PostgreSQL → PostgreSQL** in [`../_shared/dts.md`](../_shared/dts.md). `Supplier: aliyun` is valid **only** for PG→PG. The DTS support table names **Aliyun RDS PostgreSQL**; it does **not** name PolarDB PG.
- **PolarDB PostgreSQL**: treat as PostgreSQL only after a live probe (`version()`, extensions, `polar_*` / vendor objects). Use DTS only if a live attach succeeds. If DTS cannot attach, use a documented manual dump escape hatch and still run target verification; do not invent DTS support. The tool does not orchestrate `pg_dump` (ADR 0035).
- Ignore vendor internals such as `rdsadmin` / `rds_tools`. Do **not** drop user schemas named `auth` / `storage`. Collision with CloudBase reserved schemas is a blocking `schema-collision` gap; prefer a dedicated application database.
- Network: source whitelist / public endpoint or VPN; target TCP `5432` needs a reachable dedicated endpoint, SSL, and CloudRun `VpcConf` when the app keeps TCP clients. See [`../supabase/network.md`](../supabase/network.md) for CloudBase PG networking facts and [`../../../cloudrun-development/references/vpc-and-database.md`](../../../cloudrun-development/references/vpc-and-database.md).
- After load: app / RLS work continues in [`../../../postgresql-development-cloudbase/SKILL.md`](../../../postgresql-development-cloudbase/SKILL.md).

## RDS / PolarDB MySQL

MySQL stays **out of** `cloudbase-migrate`. Confirm the engine before choosing a path. PolarDB MySQL is still MySQL-family.

| Outcome | When | Path |
| --- | --- | --- |
| **Convert to PostgreSQL 17** (default for new relational / PG-mode targets) | User does not insist on MySQL | Documented **pgloader** (online) or **mysqldump + dialect rewrite** (offline). Then [`../../../postgresql-development-cloudbase/SKILL.md`](../../../postgresql-development-cloudbase/SKILL.md). Homogeneous DTS **cannot** do MySQL → CloudBase PG. |
| **Keep** | Target env already has CloudBase MySQL and the app cannot move | Deprecated MySQL skills / MCP / [`../../../cloudbase-cli/references/mysql.md`](../../../cloudbase-cli/references/mysql.md). Homogeneous copy: MySQL→MySQL DTS or mysqldump/DMC. New MySQL provisioning is closed. |
| **Attach** | Data must stay in user-owned MySQL | Official custom-database console path. No row copy. Public network + allowlist. Live docs: <https://docs.cloudbase.net/database/configuration/db/tdsql/custom-database> |

Do **not** send `mysql 迁移` solely to PostgreSQL development. Do **not** apply [`../_shared/dts.md`](../_shared/dts.md) to a MySQL source. Do **not** present ticket-gated MySQL→TDSQL-PG sync as the CloudBase default.

## OSS

OSS never enters `@cloudbase/migration-tool`. Lock **one** target plane in [`../_shared/storage-boundary.md`](../_shared/storage-boundary.md) before any copy:

- **`pgstore`**: app will use Storage API + RLS; write `/v1/storages/*` (or TUS). Never `rclone` / `coscli` / `VolumesConf` into `pgstore` backing COS.
- **Legacy CloudBase COS**: existing non-PG env bound to `cloud://` fileID / Classic SDK.
- **Direct Tencent COS** (default for typical OSS media/archive): COS Migration Service / `coscli` / `rclone copy` with **env-var credentials**. Default `copy`, never unconfirmed `sync`. Never store plaintext SecretKey in `rclone.conf`.

The public S3 migration page is bytes-only classic COS via `rclone` and is the wrong recipe when the target is PG `pgstore`. RDS Supabase Storage that “docks OSS” is still an **object** plane: after the hosted-Supabase probe, bytes follow the storage boundary, not a blind `--modules storage`.

## Hosted Supabase on Aliyun

AnalyticDB / RDS / PolarDB hosted Supabase is a **probe**, not a default `supabase` provider. Follow [preflight.md](./preflight.md). If the contract matches official Supabase, use [`../supabase/index.md`](../supabase/index.md) and still rewrite function invoke to `/v1/functions/<name>`. If the probe is incomplete, record `unknown` and do not migrate.

## Hard bans

- `source.provider: aliyun` / `rds` / `oss` / `polardb` / `mysql`
- MySQL URL into `cloudbase-migrate`
- `rclone` / public-page `rclone.conf` secrets into `pgstore`
- Treating Aliyun hosted Supabase as official without a probe
- Copying Aliyun AccessKey into CloudBase env, function code, or committed config
