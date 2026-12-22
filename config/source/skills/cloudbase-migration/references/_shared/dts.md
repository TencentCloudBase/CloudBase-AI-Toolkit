# DTS PostgreSQL 迁移

> 适用接口：数据传输服务 DTS 新版数据迁移接口
> 请求域名：`dts.tencentcloudapi.com`　接口版本：`2021-12-06`　请求方式：腾讯云云 API（需 AK/SK）
>
> 与迁移工具的关系：DTS 是**可选的文档化流程**，工具不封装 DTS API，也不会自动创建/等待任务；`modules.data.transport: dts` 只做标记（skipped + gap）。在 skill 流程中优先向用户推荐 DTS，用户明确不用时才回退到工具内置 `copy` / `sql-api`。按本文创建全量（或全量+增量）DTS 任务后，用工具的 `verify` 校验行数与哈希。结构化 schema、Auth、Realtime、pg_cron、函数仍走工具的其他模块。

## 0. 适用链路与必填信息清单

适用于源库、目标库双方均为 `postgresql` 的迁移任务，支持自建 PostgreSQL、第三方云 PG 与腾讯云 PG 之间互迁。

| 类别 | 需要确认的信息 |
|---|---|
| 源库 | 地域；接入类型（`cdb`/`cvm`/`extranet`/`vpc`/`dcg`/`vpncloud`/`ccn`/`intranet`）；实例 ID 或主机+端口；数据库账号与密码；PG 版本 |
| 目标库 | 同上（腾讯云 PG 为主） |
| 迁移类型 | `structure` 结构 / `full` 全量 / `fullAndIncrement` 全量+增量（默认） |
| 迁移方式 | PG 专属 `MigrateWay`：`logical` 逻辑 / `physical` 物理 |
| 迁移对象 | 实例级 `all`，或部分对象（库 → schema → 表 → 视图，以及角色、函数、触发器、存储过程、事件） |
| 运行方式 | `RunMode`：`immediate` 立即 / `timed` 定时（定时需 `ExpectRunTime`）；重试窗口 `AutoRetryTimeRangeMinutes`（5–720，0 为不重试） |

## 1. 执行步骤

| 步骤 | 接口 | 成功判据 |
|---|---|---|
| 0 前置核对 | `DescribeMigrateDBInstances`（查支持迁移的云数据库实例）、`DescribeMigrateAccountList`（查实例账号及权限） | 目标实例可见、账号具备迁移权限 |
| 1 创建任务 | `CreateMigrationService` | 返回 `JobIds`（形如 `dts-c1f6rs21`） |
| 2 配置任务 | `ModifyMigrationJob` | 返回 `RequestId` 且无报错 |
| 3 发起校验 | `CreateMigrateCheckJob` | 校验任务创建成功 |
| 4 查校验结果 | `DescribeMigrationCheckJob` | 校验通过后才可进入下一步 |
| 5 启动 | `StartMigrateJob` | 调用后用 `DescribeMigrationJobs` 查状态 |
| 6 观察 | `DescribeMigrationDetail` / `DescribeMigrationJobs` | 任务运行正常、无异常中断 |
| 7 完成 | `CompleteMigrateJob` | 增量任务在进度进入「准备完成」阶段后调用 |
| 8 收尾 | `IsolateMigrateJob` → `DestroyMigrateJob` | 计费任务先隔离再销毁；不计费任务走隔离即可 |

任务关键调用顺序为购买 → 配置 → 校验 → 启动，各步骤需按任务状态依次执行。
运行期还可使用 `PauseMigrateJob`、`ContinueMigrateJob`、`StopMigrateJob`、`ResumeMigrateJob`，以及 `ModifyMigrateRateLimit`（运行中限速）、`ModifyMigrateJobSpec`（仅按量计费可调规格）。

## 2. 接入类型与 Info 字段对照

`Info[0]` 中填写的是**数据库的地址与账号，不是 CVM 的地址**。

| AccessType | Info 必填字段 |
|---|---|
| `cdb`（腾讯云数据库） | `InstanceId` + `User` + `Password` |
| `cvm`（云主机自建） | `CvmInstanceId`（如 `ins-xxxxxxxx`）+ `Host` + `Port` + `User` + `Password` |
| `extranet`（外网） | `Host` + `Port` + `User` + `Password` |
| `vpc` | `VpcId` + `SubnetId` + `Host` + `Port` + `User` + `Password` |
| `dcg`（专线） | `UniqDcgId` + `VpcId` + `SubnetId` + `Host` + `Port` |
| `vpncloud`（VPN） | `UniqVpnGwId` + `VpcId` + `SubnetId` + `Host` + `Port` |
| `ccn`（云联网） | `CcnGwId` + `DatabaseNetEnv`（`UserIDC`/`TencentVPC`）+ `VpcId` + `SubnetId` + `Host` + `Port` |

通用项：`Region`、`DatabaseType`（填 `postgresql`）、`NodeType`（PG 一般填 `simple`）、`EncryptConn`（`Encrypted`/`UnEncrypted`，默认不加密）、`Supplier`（`aliyun`、`aws`、`others`）；跨账号时用 `AccountMode`（`self`/`other`）、`Account`、`AccountRole`、`TmpSecretId`/`TmpSecretKey`/`TmpToken`。

## 3. 迁移对象粒度速查

| 层级 | 参数 | 取值 |
|---|---|---|
| 实例 | `DatabaseTable.ObjectMode` | `all` / `partial` |
| 库 | `Databases[].DbName`、`NewDbName`、`DBMode` | `all` / `partial` |
| schema | `SchemaName`、`NewSchemaName`、`SchemaMode` | `all` / `partial` |
| 表 | `TableMode` + `Tables[].TableName` | `DBMode=partial` 时必填 |
| 视图 | `ViewMode` + `Views[].ViewName` | `all` / `partial` |
| 角色（PG 独有） | `RoleMode` + `Roles[]` | `all` / `partial` |
| 高级对象 | `FunctionMode` / `TriggerMode` / `ProcedureMode` / `EventMode` + 对应列表 | 取 `partial` 时需填列表 |

## 4. 请求模板

### 4.1 创建任务（CreateMigrationService）

```json
{
  "SrcDatabaseType": "postgresql",
  "DstDatabaseType": "postgresql",
  "SrcRegion": "ap-shanghai",
  "DstRegion": "ap-shanghai",
  "InstanceClass": "medium",
  "JobName": "pg-migrate-demo",
  "PurchaseMode": "configFirst"
}
```

### 4.2 配置任务（ModifyMigrationJob）

```json
{
  "JobId": "dts-xxxxxxxx",
  "RunMode": "immediate",
  "MigrateOption": {
    "MigrateType": "fullAndIncrement",
    "MigrateWay": "logical",
    "DatabaseTable": {
      "ObjectMode": "partial",
      "Databases": [
        {
          "DbName": "appdb",
          "DBMode": "partial",
          "SchemaMode": "all",
          "TableMode": "partial",
          "Tables": [{ "TableName": "orders" }]
        }
      ]
    },
    "IsMigrateAccount": false
  },
  "SrcInfo": {
    "Region": "ap-shanghai",
    "DatabaseType": "postgresql",
    "AccessType": "cdb",
    "NodeType": "simple",
    "Info": [{ "InstanceId": "postgres-xxxxxxxx", "User": "dts_user", "Password": "<数据库密码>" }]
  },
  "DstInfo": {
    "Region": "ap-shanghai",
    "DatabaseType": "postgresql",
    "AccessType": "cdb",
    "NodeType": "simple",
    "Info": [{ "InstanceId": "postgres-yyyyyyyy", "User": "dts_user", "Password": "<数据库密码>" }]
  },
  "AutoRetryTimeRangeMinutes": 0
}
```

HTTP 形式：`POST /`，`Host: dts.tencentcloudapi.com`，`X-TC-Action: ModifyMigrationJob`，公共参数 + 上述请求体。

### 4.3 校验与启动

```json
{ "JobId": "dts-xxxxxxxx" }
```

依次用于 `CreateMigrateCheckJob`、`DescribeMigrationCheckJob`、`StartMigrateJob`。

## 5. 注意事项

- `CreateMigrationService` 是购买接口；想先配置可传 `PurchaseMode: "configFirst"`（不产生费用，确认购买时再指定规格）；成功后源/目标数据库类型与地域**不可修改**。
- 目标地域必须与 API 请求地域一致。
- 启动前必须先 `CreateMigrateCheckJob` 且校验通过；不通过项可用 `SkipCheckItem` 跳过，但校验通过是正确执行的前置条件，不建议跳过。
- `ModifyMigrationJob` 的 `MigrateOption` 下限速字段配置阶段不可设，需在任务运行后通过 `ModifyMigrateRateLimit` 修改。
- 大部分接口默认频率限制 20 次/秒，`DescribeMigrationJobs` 为 100 次/秒。
- 启动后通过 `DescribeMigrationJobs` 查任务状态。

## 6. 异常处置顺序

1. 校验失败 → `DescribeMigrationCheckJob` 看失败项，按失败项修复源/目标账号权限、网络可达性、PG 版本或对象限制。
2. 启动后报错 → 先 `DescribeMigrationDetail` 看步骤信息；网络类先核对 `AccessType` 与 `Info` 是否匹配，账号类先核对授权。
3. 负载过高 → `ModifyMigrateRateLimit` 限速，不必重建任务。
4. 需放弃任务 → 先 `StopMigrateJob`，再按计费情况走 `IsolateMigrateJob` → `DestroyMigrateJob`。

## 7. 与迁移工具的配合建议

- 表结构先用工具 `schema` 模块迁移（或 DTS `structure`），避免 DTS 对 `auth` schema、扩展、RLS 策略的处理与工具规则不一致。
- 默认决策是优先推荐 DTS；若用户明确不用 DTS，才回退到 `modules.data.transport: copy`（有直连）或 AK/SK + SQL API 兜底（小数据量）。
- 使用 DTS 时：配置里设 `modules.data.enabled: false`（或 `transport: dts` 让工具标记 skipped），按本文创建 DTS 任务；完成后运行 `node "$SKILL_DIR/scripts/cloudbase-migrate.mjs" verify --config <unit.yaml>` 校验行数/哈希。不引入 pg_dump 编排。
- 增量场景：DTS `fullAndIncrement` + 业务切换窗口；切换后 `CompleteMigrateJob`、隔离销毁任务。
- 目标端账号需要 `CREATE`/写入/建表权限；腾讯云 PG 常见接入类型为 `cdb`，需实例 ID。
