# Supabase Migration Network, VPC & Access Boundaries

## When to use

Use when direct PostgreSQL port `5432` connections fail, when adding a second VPC + subnet network access endpoint to a CloudBase PostgreSQL instance (`postgres/CreateDBInstanceNetworkAccess`), when migrating backends requiring VPC / fixed egress IP, or when diagnosing CAM / security-group / access-control blocks.

Does NOT cover generic CloudRun container troubleshooting ([`../../../cloudrun-development/SKILL.md`](../../../cloudrun-development/SKILL.md)) or generic IAM policy lookup ([`../../../cloud-api-operations/references/calling-methods.md`](../../../cloud-api-operations/references/calling-methods.md)).

## Prerequisites

- Complete [`../_shared/prerequisites.md`](../_shared/prerequisites.md), including `sts/GetCallerIdentity` (`2018-08-13`) to confirm account-level identity with `postgres` / `vpc` / `tcb` CAM permissions.
- Before requesting TCP `5432` / VPC access, run the **SDK-first decision gate** in [`../../../cloudrun-development/references/vpc-and-database.md`](../../../cloudrun-development/references/vpc-and-database.md): prefer CloudBase SDK / HTTP gateway (`app.rdb()`, `tcb/ExecutePGSql`, `tcb/PushPGUserMigrations`) over raw TCP `5432` whenever business logic does not strictly require a classic TCP driver/ORM.

## API & Execution Sequence

### Cloud API First-Class Actions (`postgres/2017-03-12`, `tcb/2018-06-08`, `sts/2018-08-13`)

Official CloudBase PostgreSQL dependency API guide: <https://cloud.tencent.com/document/product/876/34808> (obtain `DBInstanceId` from `tcb/DescribeEnvs` or `tcb/DescribeEnvInfo` -> `PostgreSQL[].InstanceName`).

Equivalent HTTP API 3.0: `POST /`, `Host: postgres.tencentcloudapi.com` (or `tcb.tencentcloudapi.com` / `sts.tencentcloudapi.com`), `X-TC-Action`, `X-TC-Version`, top-level `region` (`X-TC-Region`), TC3-HMAC-SHA256 signing.

| Step | service / Action / Version | Minimal Request Payload (Placeholders) | Success / Failure Criteria | Read-Only Readback |
| --- | --- | --- | --- | --- |
| 0. Verify caller identity | `sts` / `GetCallerIdentity` / `2018-08-13` | `{}` | Success: confirms account-level identity (not `TCB_QcsRole` or env API Key) before `postgres/*` calls. | Same call. |
| 1. Inspect PG instance & net info | `postgres` / `DescribeDBInstances`, `DescribeDBInstanceAttribute`, `DescribeDBInstanceNetInfo` / `2017-03-12` | `{"DBInstanceId":"<dbInstanceId>"}` | Success: returns `TenantType` (`SHARED`/`DEDICATED`), `VpcId`, `SubnetId`, `DBInstanceStatus`, and `DBInstanceNetInfo[]` (`ProtocolType`, `Address`, `Port`, `Status`). Probe live `DBInstanceNetInfo[]` for an `opened` `postgresql` (`5432`) endpoint rather than assuming `SHARED` never exposes TCP; if no reachable TCP endpoint exists on `SHARED`, stay on SDK/gateway or upgrade via `tcb/UpgradePGInstanceToDedicated` ([`../../../cloud-api-operations/references/recipes/pg-instance-spec.md`](../../../cloud-api-operations/references/recipes/pg-instance-spec.md)). | `postgres` / `DescribeDBInstanceAttribute` & `DescribeDBInstanceNetInfo` / `2017-03-12`. |
| 2. Add VPC + subnet network access to PG | `postgres` / `CreateDBInstanceNetworkAccess` / `2017-03-12` (<https://cloud.tencent.com/document/product/409/70581>) | `{"DBInstanceId":"<dbInstanceId>","VpcId":"<vpcId>","SubnetId":"<subnetId>","IsAssignVip":false}` (optional `"Vip":"<ip>"` when `IsAssignVip:true`) | Success: returns `FlowId`/`TaskId`; `DBInstanceStatus` transitions `network changing` -> `running` (verified) and `DBInstanceNetInfo` gains a new `Status=opened` private entry for `<vpcId>`/`<subnetId>` (1–2 networks max per instance). Fail: `NetworkNumLimitError` (>2 networks), `VpcNotFoundError` (cross-account/invalid VPC), or `UnauthorizedOperation`. | Poll `postgres` / `DescribeDBInstanceAttribute` / `2017-03-12` until `DBInstanceStatus="running"` and new `<subnetId>` entry shows `Status="opened"` in `DBInstanceNetInfo`. |
| 3. Configure PG SSL | `postgres` / `DescribeDBInstanceSSLConfig` & `ModifyDBInstanceSSLConfig` / `2017-03-12` | `{"DBInstanceId":"<dbInstanceId>","SSLEnabled":true,"ConnectAddress":"<private-or-public-ip>","CertSource":"cloud"}` (`ConnectAddress` required when enabling; `"CertificateId"` required if `CertSource="custom"`) | Success: returns async `TaskId`; `SSLEnabled=true` with `CAUrl` for `verify-ca`/`verify-full`. Fail: wrong `ConnectAddress` or CAM denied. | Poll `postgres/DescribeTasks` + `postgres/DescribeDBInstanceSSLConfig` (`SSLEnabled`, `ConnectAddress`, `CAUrl`). |
| 4. Security groups, dev extranet & dedicated TCP account | `postgres` / `DescribeDBInstanceSecurityGroups` & `ModifyDBInstanceSecurityGroups`, `OpenDBExtranetAccess` & `CloseDBExtranetAccess`, `CreateAccount` & `DescribeAccounts` / `2017-03-12` | `{"DBInstanceId":"<dbInstanceId>", ...}` (per `876/34808` & `postgres` SDK models) | Success: security group permits target CIDR on `5432`; dedicated least-privilege DB role created for classic TCP clients; dev extranet closed via `CloseDBExtranetAccess` after use. | `DescribeDBInstanceSecurityGroups`, `DescribeDBInstanceNetInfo`, `DescribeAccounts`. |
| 5. Check environment access control | `tcb` / `DescribeEnvAccessControl` & `ModifyEnvAccessControl` / `2018-06-08` | `{"EnvId":"<envId>"}` | Success: returns `PUBLIC`/`WOA`/`WX`/`VPC` rules and `VPCWhiteList`. | `tcb` / `DescribeEnvAccessControl` / `2018-06-08` (equivalent CLI `tcb env access get/set`). |

### Compute Networking Selection

- **CloudBase Functions V2**: Supports public outbound HTTPS with **non-fixed egress IP** (no fixed egress IP). Check live V2 `VpcConfig` availability on the target environment (`tcb/UpdateFunctionConfiguration` `VpcConfig` / <https://docs.cloudbase.net/cloud-function/v2/limits>) before falling back to CloudRun solely for VPC access.
- **CloudBase Run (CloudRun)**: Supports `serverConfig.VpcConf` (`VpcId`, `SubnetId`) for private VPC DB/Redis/CVM access (same region, dedicated subnet recommended, security group allowing CloudRun subnet CIDR to port `5432`; public egress from a VPC-attached service requires NAT gateway). See [`../../../cloudrun-development/references/vpc-and-database.md`](../../../cloudrun-development/references/vpc-and-database.md).
- **Classic TCP from V1/legacy functions**: See [`../../../cloud-functions/references/vpc-and-tcp-database.md`](../../../cloud-functions/references/vpc-and-tcp-database.md).

## Pitfalls

- **Do not misdiagnose network/proxy blocks as DB protocol errors**: When direct `5432` connections fail (timeout, HTTP 502 from corporate proxy, or SSL negotiation error), check in order: `DBInstanceNetInfo` (`postgresql`/5432 `opened`?) & `TenantType` -> corporate proxy/VPC reachability -> CAM permissions (`sts/GetCallerIdentity`) & security groups.
- **SSL `verify-ca` / `verify-full` CA chain mismatch (`unable to get local issuer certificate`, error 20)**: PG servers send only the leaf certificate during TLS handshake, and different instances/regions may be signed by different CA generations. Always download the instance-specific CA bundle from `DescribeDBInstanceSSLConfig.CAUrl` (`ca.pem` containing both intermediate + root CA); when environments span multiple CA generations, concatenate all required CA chains into the client's `sslrootcert` bundle instead of assuming a single generic root PEM matches every instance.
- **Public DB access is dev/admin-only**: Enabling external PG access is gated by CAM permissions and security groups; production workloads MUST use private/VPC or SDK/gateway paths.
- **Multi-VPC / secondary subnet semantics (`1–2` networks per instance)**: `postgres/CreateDBInstanceNetworkAccess` attaches a second network endpoint (`VpcId` + `SubnetId` in the same account and region — either another subnet in the same VPC or a separate business VPC). **MUST NOT delete CloudBase's original default network** (platform gateway/management depends on it). If the business VPC resides in a **different Tencent Cloud account** (`VpcNotFoundError`), connect via CCN / VPC Peering / PrivateLink and bind security groups (`ModifyDBInstanceSecurityGroups`, merging existing `SecurityGroupIdSet`) to allow `TCP 5432`. Never invent `VpcId`/`SubnetId` — read them from `DescribeDBInstanceAttribute` or VPC list APIs (`vpc/DescribeVpcs`, `vpc/DescribeSubnets`).
- **Access source allowlist ≠ network connectivity**: `tcb/ModifyEnvAccessControl` (`VPCWhiteList`) restricts *which VPCs may call* the environment; it does NOT establish VPC network routing or add a PG subnet endpoint. Enabling VPC restriction with an empty list blocks all VPCs.
- **Avoid generic open-URL proxy SSRF**: When migrating outbound HTTP calls or internal service aliases, map each target explicitly (to `/v1/functions/<fn>`, CloudRun VPC target, or allowlisted HTTPS endpoint); never build an arbitrary-URL forwarding proxy.
- **Ephemeral container Webshell**: If using CloudRun for admin/migration tooling, bake CLI clients (`postgresql-client`) into the image and externalize dump files — Webshell edits do not persist across restarts.

## Verification

1. Confirm `postgres/DescribeDBInstanceAttribute` (`DBInstanceStatus="running"`, `TenantType`, `VpcId`, `SubnetId`, `DBInstanceNetInfo` showing expected `Status="opened"` entry) and (if CloudRun) `queryCloudRun(action="detail")` `ServerConfig.VpcConf` match target topology.
2. Verify TCP handshake or gateway/SDK query from the chosen runtime matches expected access path without exposing DB credentials in code or logs.
3. Close out via [`../_shared/acceptance.md`](../_shared/acceptance.md).
