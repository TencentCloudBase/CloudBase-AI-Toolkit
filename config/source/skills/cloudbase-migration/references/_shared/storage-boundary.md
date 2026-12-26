# Object Storage Migration Boundary (Cross-Source)

CloudBase offers **three distinct object storage target planes**. Lock the target plane in Stage 0 **before** choosing a migration tool or channel.

## 1. Three Target Planes

| Target Plane | Entity & Entrypoint | Permission & Metadata Model | Best Fit |
| --- | --- | --- | --- |
| **A. CloudBase PG Storage (`pgstore`)** | Logical buckets in `storage.buckets`; `/v1/storages/*` or `/supabase/storage/v1/*` + TUS 1.0.0 (**no S3-compatible protocol endpoint**) | Transactional `storage.objects` metadata + PostgreSQL RLS (`auth.uid()`); `storage.protect_delete()` trigger blocks direct SQL `DELETE` | Supabase Storage migrations and PG full-stack apps needing per-user/tenant RLS or Supabase Storage SDK semantics |
| **B. Legacy CloudBase Cloud Storage (Legacy COS)** | `EnvInfo.Storages[0].Bucket` or shared bucket `ExternalStorage` (logical `cloudPath` auto-prefixed with `BasePath`); Classic SDK `from()` / `tcb storage` / `manageStorage` | Environment-level security rules (`READONLY` / `PRIVATE` / `ADMINWRITE` / `ADMINONLY` / `CUSTOM` JSON) + temporary URLs / CDN domain | Existing NoSQL / MySQL / Mini Program environments or apps bound to `cloud://` `fileID` (including legacy NoSQL buckets still attached to PG envs) |
| **C. Direct Tencent COS (Native COS Bucket)** | Independent Tencent Cloud COS bucket (`<bucket>-<appid>`); S3-compatible / COS XML API / CDN / Cloud Infinite (CI) image transforms / CloudRun `VolumesConf` mount | COS Bucket Policy + CAM policies + CDN custom domain / hotlink protection / lifecycle / cross-region replication | TB–PB scale, >100 GiB single objects, S3 protocol clients, CDN custom domains, real-time image transforms (CI), or CloudRun container directory mounts (`VolumesConf`) |

### Three Non-Negotiable Boundaries

1. **Never bypass Storage API to write `pgstore` underlying COS directly**: Never use `rclone`, `coscli`, or `VolumesConf` to write raw files into COS in place of `pgstore` writes, and never `pg_dump` `storage.objects` rows without moving object bytes. Splitting bytes from `storage.objects` causes `404` or orphan objects, and `storage.protect_delete()` blocks direct SQL `DELETE`.
2. **Never mix `pgstore` logical buckets with real COS buckets**: `EnvInfo.Storages[0].Bucket` is **not** a valid `pgstore` bucket (`app.storage.from('<bucket>')` returns `STORAGE_BUCKET_NOT_FOUND`); conversely, `storage.buckets.id` is **not** a valid CloudRun `VolumesConf.BucketName`.
3. **Target-plane routing for `rclone` / `coscli` / COS Migration Service**:
   - **`rclone` is strictly banned for `pgstore`**: Any object targeting `pgstore` (served via Storage API + RLS) MUST be written through PG Storage HTTP API / TUS, never by copying files into COS with `rclone` or `coscli`.
   - **`* -> COS` routes out of `cloudbase-migrate`**: When the target is an explicit **Direct Tencent COS** bucket or **Legacy real COS** bucket (not entering `storage.objects` / `app.storage`, e.g. CDN media, S3 workloads, or CloudRun `VolumesConf`), route to external COS tools (Tencent Cloud COS Migration Service, `coscli`, or `rclone copy` with environment-variable credentials).

## 2. Target-Plane Decision Tree & Source Matrix

```mermaid
flowchart TD
    S["Source Object Storage"] --> Q1{"Must couple with CloudBase PG Auth/RLS<br/>or keep Supabase Storage SDK contract?"}
    Q1 -->|"Yes (object <= 100 GiB, no S3 endpoint / CI transform / strict TUS SLA)"| PG["Target: CloudBase PG Storage (pgstore)<br/>Entry: /v1/storages/* + TUS 1.0.0"]
    Q1 -->|"No"| Q2{"Existing non-PG CloudBase env<br/>bound to cloud:// fileID / Classic SDK?"}
    Q2 -->|"Yes"| LEG["Target: Legacy CloudBase COS<br/>Entry: tcb storage / Classic SDK / manageStorage"]
    Q2 -->|"No (S3 protocol, CDN/CI, >100 GiB, TB scale,<br/>or CloudRun VolumesConf mount)"| COS["Target: Direct Tencent COS<br/>Entry: COS S3/XML API / CDN / VolumesConf"]

    PG --> PG_T{"Source & Scale"}
    PG_T -->|"Supabase Storage"| T1["cloudbase-migrate --modules storage"]
    PG_T -->|"Local files (small/medium batch)"| T2["tcb storage objects upload -b <bucket> -e <envId><br/>(CLI >= 3.9.5, auto-TUS >= 200 MB)"]
    PG_T -->|"S3/R2/OSS/MinIO -> pgstore"| T3["Write via PG Storage HTTP API / TUS<br/>(no built-in non-Supabase adapter yet; never write COS directly)"]

    COS --> COS_T{"Scale & Network"}
    COS_T -->|"TB-PB / millions of objects / cross-cloud"| C1["Tencent Cloud COS Migration Service"]
    COS_T -->|"Local/server transfer / >100 GiB / intranet"| C2["coscli (multipart / sync)"]
    COS_T -->|"Multi-cloud S3/R2/OSS/MinIO ops scripts"| C3["rclone copy (env-var creds only; avoid blind sync)"]
```

### Source x Target Decision Matrix

| Source | Primary Target Plane | Alternate Target Plane (Trigger) | Recommended Channel | Permissions & Metadata | Strictly Prohibited |
| --- | --- | --- | --- | --- | --- |
| **Supabase Storage (Hosted Cloud)** | **PG Storage (`pgstore`)** | **Direct Tencent COS** (single object >100 GiB, TB scale needing strict SLA, Image Transformation, or custom CDN domain) | **`cloudbase-migrate --modules storage`** (or `@supabase/supabase-js` / `/v1/storages/*` for custom transforms) | Tool creates missing buckets (note OpenAPI `id` is required) and copies bytes; `public = true` object reads bypass RLS, while `list` and writes enforce RLS; inspect `pg_typeof(auth.uid())` before recreating RLS policies | `pg_dump` of `storage.objects` alone; `rclone` direct write to COS for `pgstore` |
| **Supabase Storage (Self-Hosted: Local / S3 / MinIO backend)** | **PG Storage (`pgstore`)** | **Direct Tencent COS** (if app only uses MinIO as plain media CDN outside `storage.objects` RLS) | Prefer **`cloudbase-migrate --modules storage`** via source Supabase Storage API (migrates registered objects only); if reading backend directly, target writes MUST still go through `/v1/storages/*` | Same as above; audit custom `Content-Type`, non-standard key encoding, and `owner_id` / `storage.objects.id` business foreign keys | `rclone` from MinIO/local data dir straight into COS and expecting `app.storage.from()` to see objects |
| **S3 / Cloudflare R2 / Aliyun OSS / MinIO / Vercel Blob** | **Direct Tencent COS** (S3-compatible + CDN + CI + Bucket Policy) | **PG Storage (`pgstore`)** (only when moving into a PG app adopting `app.storage.from()` + RLS); **Legacy COS** (existing non-PG env) | TB+ / 1M+ objects -> **COS Migration Service**; >10 GB or >100 GiB single file -> **`coscli`**; multi-cloud scripts -> **`rclone copy`**; into `pgstore` -> PG Storage HTTP API / TUS | Rebuild COS Bucket Policy / CAM / CDN hotlink rules; for `pgstore`, create `storage.buckets` + RLS (do not apply legacy `uploadFile` examples to PG envs) | Plaintext `SecretKey` in committed `rclone.conf`; unconfirmed `rclone sync` (deletes destination objects); ignoring `BasePath` on shared `ExternalStorage` buckets; `rclone` into `pgstore` |
| **Local Server Files (uploads / attachments)** | Frontend SDK + per-user RLS -> **PG Storage (`pgstore`)**; container POSIX local directory -> **CloudRun `VolumesConf` (real COS or CFS)** | **Legacy COS** (non-PG env `tcb storage upload`) | -> `pgstore`: **`tcb storage objects upload -b <bucket> -e <envId>`**; -> COS bucket: **`coscli`**; -> container mount: `VolumesConf` (`COS`/`TencentCOS` + `KeyID`, or `CFS` + VPC) | `pgstore` uses Storage API + RLS; `VolumesConf` uses `KeyID` or CFS NFS and does not touch `storage.objects` | Legacy `tcb storage upload` on PG envs (rejected); passing `storage.buckets.id` as `VolumesConf.BucketName` |

## 3. Tool vs External Tool Routing

- **`@cloudbase/migration-tool` (`cloudbase-migrate --modules storage`) scope**:
  - **Implemented**: **Supabase Storage -> `pgstore`** (`source-api` -> `target-storage-api`: bucket creation, streaming direct upload, TUS 1.0.0 resumable upload, SQLite object/chunk resume, bucket/count/byte verification, secret redaction).
  - **Not implemented / permanently out of scope**: `* -> Direct Tencent COS` and `* -> Legacy CloudBase COS` are **permanently excluded** from `cloudbase-migrate` (always route to COS Migration Service, `coscli`, or `rclone copy`). Do not promise unimplemented S3/OSS/local readers inside `cloudbase-migrate`.
  - **Skill-guided (never automated by tool)**: `storage.buckets` / `storage.objects` RLS policy authoring, business-table hardcoded file URL rewrites, COS lifecycle configuration, and incremental CDC / dual-write.
- **External tool routing rules (`* -> COS` and local files)**:
  - **Tencent Cloud COS Migration Service**: Use for Direct Tencent COS targets with >1 TB total volume, >1 million objects, or cross-cloud transfers without a high-bandwidth relay host; configure read-only source credentials and review the migration diff report.
  - **`coscli`**: Use for Direct Tencent COS transfers >10 GB from local/server hosts or single files >100 GiB (COS multipart supports up to 48.8 TiB); pass credentials via environment variables or short-lived STS tokens.
  - **`rclone copy`**: Allowed **only** for Direct Tencent COS or explicit independent/legacy real COS buckets (never `pgstore`, never shared `ExternalStorage` buckets without verifying `BasePath`). Pass credentials exclusively via `RCLONE_CONFIG_*` environment variables (never store plaintext `SecretKey` in `rclone.conf`), default to non-destructive `rclone copy` instead of `rclone sync`, and record when cross-cloud verification downgrades from checksum to name + size.
  - **`tcb storage objects upload`**: Use for small/medium local-file imports into `pgstore` (`@cloudbase/cli >= 3.9.5`, explicit `-b <bucket> -e <envId>`). See [`../../../cloudbase-cli/references/storage.md`](../../../cloudbase-cli/references/storage.md).

## 4. Verified Platform Hard Limits & Migration Pitfalls

1. **Direct upload vs TUS thresholds (distinguish tool, CLI, and gateway limits)**:
   - `cloudbase-migrate` default `tusThresholdBytes = 200,000,000` bytes: known-length objects **`<= 200,000,000` bytes** use direct streaming upload; objects **`> 200,000,000` bytes** or unknown-length streams switch to TUS.
   - CloudBase CLI (`tcb storage objects upload`, `@cloudbase/cli >= 3.9.5`): switches to TUS at **`>= 200 MB`**.
   - Gateway/SDK HTTP upload cap: known-length `upload()` / `update()` / `uploadToSignedUrl()` accept at most **200 MB** (environment/plan ceilings may differ; test boundary sizes against the live target).
2. **TUS 1.0.0 limits, SLA & residual cleanup**:
   - CloudBase PG TUS (`/v1/storages/upload/resumable`) is **Public Beta with no SLA**.
   - Hard ceiling: **100 GiB** max per object and **10,000 parts** max per upload (at default 6 MiB chunks, 10,000 parts cover only ~58.6 GiB unless chunk size scales up; Web SDK allows 1–60 MB chunks, Mini Program / uni-app max 4 MB per chunk and 60s request timeout). Route >100 GiB objects or strict-SLA bulk transfers to Direct Tencent COS.
   - Aborted multipart fragments and incomplete `Tus-Complete=false` objects are **not** auto-cleaned; configure COS bucket lifecycle rules with a retention window covering your resumable upload duration.
3. **Public bucket RLS (`storage.buckets.public = true`)**:
   - When `public = true`, **object downloads** (direct public URLs `/v1/storages/object/public/*` and public object download routes) execute as **`service_role` bypassing RLS** (matching Supabase) — **no** extra `anon` `SELECT` policy is required for public direct-link downloads.
   - Treat **`list()`**, **metadata `info()`**, and **write operations (`INSERT` / `UPDATE` / `DELETE`)** as **RLS-governed** and verify actual role behavior on the target environment (note: owner-scoped `SELECT` visibility is still required for authenticated users running filtered `UPDATE`/`DELETE`/upsert on their own objects).
   - **Never add a blanket `FOR SELECT` policy on a public bucket** just to make direct downloads work: doing so unintentionally exposes anonymous `list()` enumeration of every object key in the bucket.
4. **Signed download URL response headers**:
   - Successful `200` signed download responses set **`Expires`** (from the signed JWT `exp`) and **do NOT emit `Cache-Control: no-store`** (`no-store` appears only on certain `404` responses). `storage.objects` `cacheControl` metadata does not override edge download headers, `cacheNonce` changes only the URL cache key, and gateway `NoCache` returns `no-cache` rather than `no-store`.
   - If compliance strictly requires `Cache-Control: no-store` on private download responses, proxy downloads through a trusted backend (CloudRun or Cloud Function) and set the header on the backend response.
5. **Batch delete, `createBucket`, `protect_delete` & unsupported endpoints**:
   - Supabase-compatible `remove()` caps at **20 objects per call** (vs Supabase 1,000; native PG HTTP batch delete caps at 100); batch signed URL generation caps at **500**. Batch larger deletes and inspect per-item errors.
   - OpenAPI `createBucket` (`POST /v1/storages/bucket/`) requires **`id`** (Supabase requires only `name`).
   - **No Image Transformation (`/render/image`)** and **no PG Storage S3 protocol endpoint**: workloads relying on AWS/S3 clients or real-time image transforms must route to **Direct Tencent COS + Cloud Infinite (CI)** or an application-layer transform service.
   - `storage.protect_delete()` blocks direct SQL `DELETE FROM storage.objects` (`SQLSTATE 42501`); always delete objects through Storage API / SDK.
6. **`auth.uid()` return type for Storage RLS**:
   - `auth.uid()` return type depends on target `AuthKind`: default `pg-auth` returns **`text`**, while `supabase-auth` returns **`uuid`**. Run `SELECT pg_typeof(auth.uid());` and inspect `storage.objects.owner_id` column type before creating `storage.objects` RLS policies.
7. **Fidelity & verification limits**:
   - `cloudbase-migrate --modules storage` does **not** preserve source `storage.objects.id` (UUID), `owner_id`, original timestamps, or custom metadata beyond `Content-Type` / `Cache-Control`, and `verify --modules storage` checks bucket presence, object counts, and byte sizes (not full byte hashes).
   - Matching buckets, counts, and byte totals does **not** prove `owner_id` ownership, byte-for-byte integrity, or business-table foreign-key consistency (`storage.objects.id` or hardcoded URLs). Audit business-table dependencies in Stage 0 and run role-scoped CP2/CP3 checks per [`./acceptance.md`](./acceptance.md).

## 5. Related Sibling Skills

- Supabase Storage migration commands & workflow -> [`../supabase/data-migration.md`](../supabase/data-migration.md)
- PG Storage development, HTTP API & RLS templates -> [`../../../postgresql-development-cloudbase/references/storage-pg.md`](../../../postgresql-development-cloudbase/references/storage-pg.md)
- Web SDK (`@cloudbase/js-sdk`) Classic vs PG Storage -> [`../../../cloud-storage-web/SKILL.md`](../../../cloud-storage-web/SKILL.md)
- CLI `tcb storage` (Legacy COS) vs `tcb storage objects` (`pgstore`) -> [`../../../cloudbase-cli/references/storage.md`](../../../cloudbase-cli/references/storage.md)
- CloudRun `VolumesConf` (COS/CFS) vs `pgstore` -> [`../../../cloudrun-development/references/storage-mount.md`](../../../cloudrun-development/references/storage-mount.md)
- COS lifecycle / CAM / control-plane Cloud APIs -> [`../../../cloud-api-operations/SKILL.md`](../../../cloud-api-operations/SKILL.md)
