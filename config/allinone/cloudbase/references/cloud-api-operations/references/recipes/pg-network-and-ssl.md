# Recipe 14 — PostgreSQL 网络接入、SSL 与安全组配置

## When to use

要给云开发环境的 PostgreSQL 实例调整**网络接入、SSL 加密、安全组或临时开发公网**时：

- 需要给 PG 实例新增一套同账号、同地域的业务 `VpcId` + `SubnetId` 网络接入（每实例支持 1–2 套网络并存，既可用于同 VPC 独立子网，也可直接挂接另一个业务 VPC，无需迁移或删除原有默认网络）
- 需要为 PG 直连 5432 开通或变更 SSL 加密并下载根证书（`CAUrl`）
- 需要查看或绑定 PG 实例的安全组规则以放通 5432 端口
- 临时需要开通 PG 公网地址做开发/辅助排查，并在完成后关闭收口

本篇管 PG 实例的**网络与连接安全管控面**（全为公开云 API）。

- 实例升配/降配、共享升独享转 [Recipe 3](./pg-instance-spec.md)
- 改 `shared_preload_libraries` 等内核参数并重启转 [Recipe 15](./pg-preload-parameters.md)
- 环境级 HTTP 网关访问来源白名单（`ModifyEnvAccessControl`）与 PG 网络连通是两套配置，前者不建立 VPC 路由

## 前置权限

| service | version | 用途 |
| --- | --- | --- |
| `sts` | `2018-08-13` | 确认调用者身份（必须先于产品 API 执行） |
| `tcb` | `2018-06-08` | 查环境 PG 实例 ID（`DescribeEnvInfo` / `DescribeEnvs`） |
| `postgres` | `2017-03-12` | 查询与变更实例网络、SSL、安全组、公网地址与异步任务 |

**凭据身份分流（先用 `sts/GetCallerIdentity` 确认当前身份）：**

- **账号级身份**（腾讯云密钥 / 子账号 / device 登录）：只读排查需 `QcloudPostgreSQLReadOnlyAccess`，写操作需 `QcloudPostgreSQLFullAccess`。缺权限时由主账号给**该账号级身份**追加策略，**不要点下方角色链接**。
- **CLI / MCP 用 `TCB_QcsRole` 服务角色换临时密钥**：权限挂在角色上，先试最小只读，确需写操作再补全量写。一键授权链接（以 `TCB_QcsRole` 为例，`principal` 为该角色载体 base64）：
  - 只读：`https://console.cloud.tencent.com/cam/role/grant?roleName=TCB_QcsRole&policyName=QcloudPostgreSQLReadOnlyAccess&principal=eyJzZXJ2aWNlIjpbInRjYi5jbG91ZC50ZW5jZW50LmNvbSJdfQ%3D%3D`
  - 写操作：`https://console.cloud.tencent.com/cam/role/grant?roleName=TCB_QcsRole&policyName=QcloudPostgreSQLFullAccess&principal=eyJzZXJ2aWNlIjpbInRjYi5jbG91ZC50ZW5jZW50LmNvbSJdfQ%3D%3D`
  - **生产环境最小权限建议**：`QcloudPostgreSQLFullAccess` 包含删库/重置实例等高危权限；如企业安全基线不允许全量策略，请改为自建 CAM 自定义策略，仅授予本配方所需 Action（如 `postgres:Describe*`、`postgres:CreateDBInstanceNetworkAccess`、`postgres:ModifyDBInstanceSSLConfig`、`postgres:ModifyDBInstanceSecurityGroups`、`postgres:OpenDBExtranetAccess`、`postgres:CloseDBExtranetAccess`）并限定目标实例资源 ARN。
- **环境级 API Key**（`credential_scope: single_env`）：无渠道追加任意 CAM 策略，不能用于 `postgres/*` 写操作，需换账号级身份或由管理员操作。

若 `callCloudApi` 返回 `ENV_REQUIRED`，先 `auth(action="set_env", envId="<envId>")`；`postgres` 接口地域走 `callCloudApi` **顶层 `region`**，不得写进 `params`。链接拼法与角色权限边界见 [calling-methods.md §3.2](../calling-methods.md)。

官方接口指引：云开发依赖资源接口指引（PostgreSQL 段）https://cloud.tencent.com/document/product/876/34808 ；云数据库 PostgreSQL API 概览 https://cloud.tencent.com/document/api/409/16761 。

## 接口序列

### A. 现状只读核查（先查再动）

| 步 | Action | service / version | 关键参数 | 取什么 |
| --- | --- | --- | --- | --- |
| 1 | GetCallerIdentity | `sts` / `2018-08-13` | `{}` | 确认账号级身份 |
| 2 | DescribeEnvInfo | `tcb` / `2018-06-08` | `{ "EnvId": "<envId>" }` | `EnvBaseInfo.PostgreSQL[].InstanceName`（即 `DBInstanceId`）、`TenantType` |
| 3 | DescribeDBInstanceAttribute | `postgres` / `2017-03-12` | `{ "DBInstanceId": "<dbInstanceId>" }` | `DBInstanceStatus`、`VpcId`、`SubnetId`、`DBInstanceNetInfo[]`（含 `ProtocolType` / `Address` / `Port` / `Status`） |
| 4 | DescribeDBInstanceSSLConfig | `postgres` / `2017-03-12` | `{ "DBInstanceId": "<dbInstanceId>" }` | `SSLEnabled`、`ConnectAddress`、`CAUrl` |
| 5 | DescribeDBInstanceSecurityGroups | `postgres` / `2017-03-12` | `{ "DBInstanceId": "<dbInstanceId>" }` | 当前已绑定的安全组 ID 列表（后续变更须全量合并） |

### B1. 新增 VPC + 子网网络访问（每实例最多 2 套，保留原默认网络）

| 步 | Action | service / version | 关键参数 | 取什么 |
| --- | --- | --- | --- | --- |
| 6 | CreateDBInstanceNetworkAccess | `postgres` / `2017-03-12` | `{ "DBInstanceId": "<dbInstanceId>", "VpcId": "<vpcId>", "SubnetId": "<subnetId>", "IsAssignVip": false }` | `FlowId` / `TaskId`（异步） |

- 每台实例允许 **1–2 套**网络配置（官方说明见 https://cloud.tencent.com/document/product/409/70581 ），`VpcId` + `SubnetId` 可以是同 VPC 下的另一个子网，也可以是**同账号、同地域的另一个业务 VPC 与子网**。
- **严禁删除 CloudBase 平台侧原有默认网络**（避免破坏网关/PostgREST/管理链路）；保留原网络并追加第 2 套业务网络即可并存。`IsAssignVip` 为 `false` 表示自动分配 VIP，`true` 时可另传 `"Vip": "<ip>"`。
- 提交后实例状态短暂进入 `network changing` → 回到 `running`（实测），`DBInstanceNetInfo[]` 新增一条 `Status = "opened"` 的私网 5432 条目。不再需要第 2 套网络时用 `DeleteDBInstanceNetworkAccess` 清理。

### B2. 开通或修改实例 SSL

| 步 | Action | service / version | 关键参数 | 取什么 |
| --- | --- | --- | --- | --- |
| 7 | ModifyDBInstanceSSLConfig | `postgres` / `2017-03-12` | `{ "DBInstanceId": "<dbInstanceId>", "SSLEnabled": true, "ConnectAddress": "<ip>", "CertSource": "cloud" }` | `TaskId`（异步） |

- `ConnectAddress`：**开启或修改保护地址时必填**（取自步骤 3 `DBInstanceNetInfo[]` 中的内网或外网 IP，证书只保护该唯一连接地址；关闭 SSL 时该字段忽略）。
- `CertSource`：`"cloud"`（平台云端根证书）或 `"custom"`（腾讯云 SSL 证书，须同时传 `"CertificateId": "<certId>"`）。

### B3. 绑定安全组（全量覆盖）

| 步 | Action | service / version | 关键参数 | 取什么 |
| --- | --- | --- | --- | --- |
| 8 | ModifyDBInstanceSecurityGroups | `postgres` / `2017-03-12` | `{ "DBInstanceId": "<dbInstanceId>", "SecurityGroupIdSet": ["<existingSgId>", "<newSgId>"] }` | `RequestId` |

`SecurityGroupIdSet` 会**全量替换**存量安全组，必须把步骤 5 读出的已有安全组 ID 与新增 ID 合并后再提交。

### B4. 开发期公网地址开关（按需开启，用完即关）

| 步 | Action | service / version | 关键参数 | 取什么 |
| --- | --- | --- | --- | --- |
| 9 | OpenDBExtranetAccess | `postgres` / `2017-03-12` | `{ "DBInstanceId": "<dbInstanceId>", "IsIpv6": 0 }` | `RequestId`（异步开通 IPv4 公网；`IsIpv6: 1` 为 IPv6） |
| 10（收尾） | CloseDBExtranetAccess | `postgres` / `2017-03-12` | `{ "DBInstanceId": "<dbInstanceId>", "IsIpv6": 0 }` | `RequestId`（开发/排查结束后关闭公网收口） |

### C. 异步轮询与终态回读

| 步 | Action | service / version | 关键参数 | 取什么 |
| --- | --- | --- | --- | --- |
| 11 | DescribeTasks | `postgres` / `2017-03-12` | `{ "DBInstanceId": "<dbInstanceId>", "Limit": 20, "OrderBy": "StartTime", "OrderByType": "desc" }` | 按 `TaskId` / 最新任务确认 `Status = "Success"` |
| 12 | DescribeDBInstanceAttribute / DescribeDBInstanceSSLConfig / DescribeDBInstanceSecurityGroups | `postgres` / `2017-03-12` | `{ "DBInstanceId": "<dbInstanceId>" }` | 核对最终网络条目、`SSLEnabled`/`CAUrl` 与安全组集合 |

## 踩坑清单

| 坑 | 现象 | 正确做法 |
| --- | --- | --- |
| `ModifyDBInstanceSecurityGroups` 漏传存量安全组 | 只传了新安全组 ID，导致实例原有规则被清空、现有服务断连 | `SecurityGroupIdSet` 为全量替换；务必先跑 `DescribeDBInstanceSecurityGroups` 合并存量再提交 |
| 开 SSL 漏传或传错 `ConnectAddress` | `InvalidParameter` 或客户端 `verify-full` 证书主机名不匹配 | `ConnectAddress` 在开启/变更 SSL 时必填，且只能填一条从 `DBInstanceNetInfo` 取出的真实内网或外网地址；多子网 VIP 场景需确认证书保护的是目标连接地址 |
| `verify-ca` / `verify-full` 报 `unable to get local issuer certificate`（错误码 20） | 服务端握手仅下发叶子证书，客户端用了缺少对应代际中间证书或不同代际的泛用根证书文件 | 一律从该实例 `DescribeDBInstanceSSLConfig.CAUrl` 下载官方 CA 包（`ca.pem` 含完整中间证书 + 根证书链）；多套环境并存不同代际 CA 时，将多套完整 CA 链合并进客户端 `sslrootcert` 文件 |
| 把 `ModifyEnvAccessControl` 的来源 VPC 白名单当成打通 PG 网络 | 配了 `VPCWhiteList` 后仍无法直连 5432 | `ModifyEnvAccessControl` 只限制环境访问来源、不建立 VPC 路由；同账号同地域新增 VPC+子网走 `CreateDBInstanceNetworkAccess` |
| 超过 2 套网络上限或目标 VPC 不在同账号 | 报 `FailedOperation.NetworkNumLimitError` 或 `InvalidParameter.VpcNotFoundError` | 单实例最多 2 套网络（不要误删 CloudBase 原默认网络）；目标业务 VPC 在不同腾讯云账号下时，需走云联网（CCN）/ VPC 对等连接 / PrivateLink 并配合安全组放通 `5432` |
| 公网地址用完未关 | 开发排查开启公网后长期裸露 5432 | 生产业务走内网/VPC；临时开发公网完成后必须调用 `CloseDBExtranetAccess` 收口，并回读确认外网条目关闭 |
| `region` 写进 `params` | `Region is not recognized` | `postgres` 接口的地域放在 `callCloudApi` 顶层 `region`，不要塞进 `params` |
| 先调 `tcb` 产品 API 再查 CAM | 账号级登录被自动切到 `TCB_QcsRole` 后报无权限 | 先做 `sts/GetCallerIdentity` 与 CAM 授权，再调 `tcb` / `postgres` 接口 |

## 验证步骤

1. **新增子网网络**：轮询 `DescribeDBInstanceAttribute` 至 `DBInstanceStatus = "running"`，确认 `DBInstanceNetInfo[]` 中目标 `SubnetId` 的条目 `Status = "opened"`、`ProtocolType = "postgresql"`。
2. **SSL 开通**：`DescribeTasks` 对应 `TaskId` 为 `Success`，且 `DescribeDBInstanceSSLConfig` 回读 `SSLEnabled = true`、`ConnectAddress` 与预期一致、`CAUrl` 非空（客户端 `verify-ca` / `verify-full` 握手通过）。
3. **安全组**：`DescribeDBInstanceSecurityGroups` 回读包含全部原有安全组 + 新增目标安全组。
4. **公网收尾**：开发排查结束后调用 `CloseDBExtranetAccess`，`DescribeDBInstanceAttribute` 回读确认公网条目已关闭（无意外暴露）。
