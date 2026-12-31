# Recipe 15 — PostgreSQL 预加载扩展改参重启

## When to use

要给云开发环境的 PostgreSQL 实例修改**重启生效级别的内核参数**（典型场景：向 `shared_preload_libraries` 追加 `pg_cron`、`tencentdb_polaris`、`tencentdb_scf` 等预加载扩展库）并确认重启生效时：

- `CREATE EXTENSION pg_cron` / `tencentdb_scf` 报未预加载（如 `tencentdb_polaris API is not available; ensure tencentdb_polaris is loaded in shared_preload_libraries before tencentdb_scf`）
- 需要安全追加 `shared_preload_libraries` 而不覆盖平台原有预加载项
- 不确定改参后要不要再手动调 `RestartDBInstance`、以及如何确认参数已在数据库侧真正生效

本篇管 PG 实例的**内核参数管控面与重启确认**（全为公开云 API）。

- 实例变配与共享升独享转 [Recipe 3](./pg-instance-spec.md)
- 网络接入、SSL、安全组与公网开关转 [Recipe 14](./pg-network-and-ssl.md)
- 仅执行单个公开 Action `EnablePGDocumentExt`（pgdoc）不需要本 recipe，见 `README.md`

## 前置权限

| service | version | 用途 |
| --- | --- | --- |
| `sts` | `2018-08-13` | 确认调用者身份（先于产品 API 调用） |
| `tcb` | `2018-06-08` | 查环境 PG 实例 ID（`DescribeEnvInfo`）及 SQL 只读回读（`ExecutePGSql`） |
| `postgres` | `2017-03-12` | 查询实例属性、查询与修改内核参数、轮询任务进度 |

**凭据身份分流（先用 `sts/GetCallerIdentity` 确认当前身份）：**

- **账号级身份**（腾讯云密钥 / 子账号 / device 登录）：只读查参需 `QcloudPostgreSQLReadOnlyAccess`，改参写操作需 `QcloudPostgreSQLFullAccess`。缺权限时由主账号给**该账号级身份**追加策略，**不要点下方角色链接**。
- **CLI / MCP 用 `TCB_QcsRole` 服务角色换临时密钥**：权限挂在角色上，按需点一键授权链接给角色追加策略（先只读、确需写再补全量写）：
  - 只读：`https://console.cloud.tencent.com/cam/role/grant?roleName=TCB_QcsRole&policyName=QcloudPostgreSQLReadOnlyAccess&principal=eyJzZXJ2aWNlIjpbInRjYi5jbG91ZC50ZW5jZW50LmNvbSJdfQ%3D%3D`
  - 写操作：`https://console.cloud.tencent.com/cam/role/grant?roleName=TCB_QcsRole&policyName=QcloudPostgreSQLFullAccess&principal=eyJzZXJ2aWNlIjpbInRjYi5jbG91ZC50ZW5jZW50LmNvbSJdfQ%3D%3D`
  - **生产环境最小权限建议**：`QcloudPostgreSQLFullAccess` 包含删库/重置实例等高危权限；生产账号建议改用 CAM 自定义策略，仅授予 `postgres:DescribeDBInstanceAttribute`、`postgres:DescribeDBInstanceParameters`、`postgres:ModifyDBInstanceParameters`、`postgres:DescribeTasks` 并限定目标实例资源 ARN。
- **环境级 API Key**（`credential_scope: single_env`）：无渠道追加任意 CAM 策略，不能用于 `postgres/ModifyDBInstanceParameters`，需换账号级身份。

`postgres` 接口地域放在 `callCloudApi` **顶层 `region`**，不写进 `params`；链接拼法与角色权限边界见 [calling-methods.md §3.2](../calling-methods.md)。

官方接口指引：云开发依赖资源接口指引（PostgreSQL 段）https://cloud.tencent.com/document/product/876/34808 ；云数据库 PostgreSQL API 概览 https://cloud.tencent.com/document/api/409/16761 。

## 接口序列

### A. 只读前置：核实例、版本、存储类型与当前参数值

| 步 | Action | service / version | 关键参数 | 取什么 |
| --- | --- | --- | --- | --- |
| 1 | GetCallerIdentity | `sts` / `2018-08-13` | `{}` | 确认账号级身份 |
| 2 | DescribeEnvInfo | `tcb` / `2018-06-08` | `{ "EnvId": "<envId>" }` | `EnvBaseInfo.PostgreSQL[].InstanceName`（即 `DBInstanceId`）、`TenantType` |
| 3 | DescribeDBInstanceAttribute | `postgres` / `2017-03-12` | `{ "DBInstanceId": "<dbInstanceId>" }` | `DBInstanceStatus`（须为 `running`）、`DBKernelVersion`、`DBInstanceStorageType`（`PHYSICAL_LOCAL_SSD` / `CLOUD_HSSD`） |
| 4 | DescribeDBInstanceParameters | `postgres` / `2017-03-12` | `{ "DBInstanceId": "<dbInstanceId>", "ParamName": "shared_preload_libraries" }` | 当前 `CurrentValue`、`EnumValue`（可选项）、`NeedReboot`（`true`） |

核对要点：
- 仅在 `EnumValue` 包含目标库名时才可追加；不要凭猜测拼不存在的库名。
- 需要 `tencentdb_scf` 时，`DBKernelVersion` 须 ≥ `v17.10_r1.19`，且依赖顺序为 `pgcrypto` → `tencentdb_polaris` → `tencentdb_scf`（`polaris` 在 `scf` 之前）。

### B. 合并追加参数（自动触发重启）

| 步 | Action | service / version | 关键参数 | 取什么 |
| --- | --- | --- | --- | --- |
| 5 | ModifyDBInstanceParameters | `postgres` / `2017-03-12` | `{ "DBInstanceId": "<dbInstanceId>", "ParamList": [{ "Name": "shared_preload_libraries", "ExpectedValue": "<步骤4的CurrentValue>,pg_cron,tencentdb_polaris,tencentdb_scf" }] }` | `TaskId`（异步） |

- `ExpectedValue` 是**全量期望值**，必须保留步骤 4 读出的原有列表并追加新项（去重），不得只传新增项。
- `shared_preload_libraries` 为 `NeedReboot = true` 参数，提交后平台流程**自身会触发实例重启**（实测），会造成短暂连接中断，建议在低峰期或空库阶段执行，且应用侧须具备重连机制。**不要再额外手动调 `RestartDBInstance`。**

### C. 回查任务与数据库侧生效确认

| 步 | Action | service / version | 关键参数 | 取什么 |
| --- | --- | --- | --- | --- |
| 6 | DescribeTasks | `postgres` / `2017-03-12` | `{ "DBInstanceId": "<dbInstanceId>", "Limit": 20, "OrderBy": "StartTime", "OrderByType": "desc" }` | 定位改参任务确认 `Status = "Success"` |
| 7 | ExecutePGSql | `tcb` / `2018-06-08` | `{ "EnvId": "<envId>", "Sql": "SELECT name, setting FROM pg_settings WHERE name = 'shared_preload_libraries';" }` | 数据库侧真实生效值（平台可能重排库顺序，只要目标项均在即可） |

确认预加载生效后，再按依赖顺序在数据库侧执行 `CREATE EXTENSION IF NOT EXISTS ...`（如 `pgcrypto` → `pg_cron` → `tencentdb_polaris` → `tencentdb_scf`）。

## 踩坑清单

| 坑 | 现象 | 正确做法 |
| --- | --- | --- |
| 直接覆盖 `shared_preload_libraries` | 平台原有预加载库丢失，导致内置能力异常 | 必须先跑步骤 4 `DescribeDBInstanceParameters` 取 `CurrentValue`，合并去重后提交 |
| 改参后又手动调 `RestartDBInstance` | 实例重复重启、中断窗口翻倍甚至并发状态冲突 | `NeedReboot = true` 参数由 `ModifyDBInstanceParameters` 自身完成重启，等待即可 |
| 只看 `DescribeTasks` 不查 `pg_settings` | 控制面任务状态滞后或与数据库实际加载不一致 | 最终生效以 `tcb/ExecutePGSql` 查 `pg_settings` 和 `pg_stat_activity`（如 `pg_cron launcher` / `tencentdb_scf launcher`）为准 |
| 扩展安装失败后随手 `DROP EXTENSION` | 可能破坏平台扩展依赖或残留状态 | 先核 `shared_preload_libraries` 顺序与重启是否完成，不要盲目手工 `DROP EXTENSION` |
| `tencentdb_scf` 在云盘版报 `1004-request timetout` / `08006` | `CLOUD_HSSD` 实例服务发现超时，误以为改参未生效 | 步骤 3 提前核 `DBInstanceStorageType`：`PHYSICAL_LOCAL_SSD` 可用，云盘版受网络链路限制需核平台支持状态 |
| 在不支持改参的共享实例上调用 | 实例形态不支持内核参数修改或目标扩展不在 `EnumValue` | 先查步骤 2 `TenantType` 与步骤 4 `EnumValue`，需要独享时按 [Recipe 3](./pg-instance-spec.md) 升级 |

## 验证步骤

1. `DescribeDBInstanceAttribute` 回读 `DBInstanceStatus = "running"`。
2. `tcb/ExecutePGSql` 查询 `SELECT setting FROM pg_settings WHERE name = 'shared_preload_libraries';`，确认原有项未丢失且全部新增目标项均已出现（允许平台重排顺序）。
3. 若本次目标是启用 `pg_cron` / `tencentdb_scf`，建扩展后查 `pg_extension` 与 `pg_stat_activity`，确认对应后台 launcher 进程已启动。
