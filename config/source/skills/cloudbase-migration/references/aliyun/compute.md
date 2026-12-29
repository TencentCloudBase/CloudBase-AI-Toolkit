# Aliyun compute routing (FC / SAE / ACK)

`cloudbase-migrate` `functions` is **Supabase Edge/Deno only**. Aliyun compute routes to sibling skills. Reuse the CloudRun vs HTTP Function gates; do not copy those manuals.

- Functions: [`../../../cloud-functions/SKILL.md`](../../../cloud-functions/SKILL.md)
- CloudRun: [`../../../cloudrun-development/SKILL.md`](../../../cloudrun-development/SKILL.md)
- VPC / TCP DB: [`../../../cloud-functions/references/vpc-and-tcp-database.md`](../../../cloud-functions/references/vpc-and-tcp-database.md), [`../../../cloudrun-development/references/vpc-and-database.md`](../../../cloudrun-development/references/vpc-and-database.md)
- Mounts: [`../../../cloudrun-development/references/storage-mount.md`](../../../cloudrun-development/references/storage-mount.md)
- Static sites: [`../../../cloudbase-cli/references/hosting.md`](../../../cloudbase-cli/references/hosting.md)

Probe `queryFunctions(action="getFunctionRuntimes")` / `EnvInfo.FunctionBackend` before choosing a landing. Record the latency SLO: FC/SAE scale-to-zero is not the same as CloudRun `MinNum=0`.

## Mapping

| Aliyun compute | Typical CloudBase landing | Hard boundaries |
| --- | --- | --- |
| **FC** event / short HTTP, Node, no VPC DB | HTTP or Event Cloud Function. `function_v2` / `Backend=cbf`: **Nodejs24.11 only**, three memory tiers, **no timer triggers, no VPC, no custom port, no `codeSecret`**. HTTP Function listens on **9000** + `scf_bootstrap`. | FC custom runtime / Java / Python / GPU is not V2 Functions. |
| **FC** with VPC to RDS/Redis, long work, custom runtime | **CloudRun** (`VpcConf`), or Custom Image HTTP Function **only if** still request-driven **and** no VPC. V2 Functions cannot attach VPC. | After VPC bind, public egress may need NAT. CloudRun dual-NIC keeps platform egress unless `PublicNetStatus=DISABLE`. |
| **SAE** always-on app / container | **CloudRun Container mode**. Listen on injected `PORT`, bind `0.0.0.0`. `initEnv` before first deploy. Stateless; uploads leave the disk. | CloudRun ingress **65s** read/send timeout and **21 MiB** request body. `MinNum>=1` if SAE-like always-on / cold start is unacceptable. |
| **ACK** Kubernetes | Default: **re-home workloads to CloudRun** (one service per deployable). Do not promise ACK→TKE as a CloudBase migration. | Helm / Ingress / HPA / Sidecar / CRD are rewrite gaps (`manual`). Keep ACK and migrate only data/OSS only if the user explicitly chooses hybrid. |
| Static sites on OSS + CDN | CloudBase static hosting | OSS website hosting is not CloudBase hosting; rewrite SPA 404 separately. |

## Mounts and object I/O

POSIX / local dir → CloudRun `VolumesConf` on a **real COS or CFS** bucket. Never mount a `pgstore` bucket id. Never put `storage.buckets.id` into `VolumesConf.BucketName`. Large uploads must not proxy through CloudRun’s 21 MiB request body; use COS presign or Storage API per [`../_shared/storage-boundary.md`](../_shared/storage-boundary.md).

## Do not

- Run `--modules functions` against FC/SAE/ACK
- Land VPC DB workloads on V2 Functions
- Promise ACK→TKE
- Copy Aliyun hosted-Supabase “keep `functions.invoke`” onto CloudBase
