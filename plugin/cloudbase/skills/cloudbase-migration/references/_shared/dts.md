# DTS PostgreSQL 迁移

> 适用接口：数据传输服务 DTS 新版数据迁移接口
> 请求域名：`dts.tencentcloudapi.com`　接口版本：`2021-12-06`　请求方式：腾讯云云 API（需 AK/SK）
>
> 与迁移工具的关系：DTS 是**可选的文档化流程**，工具不封装 DTS API，也不会自动创建/等待任务。本文适用于双方均为 PostgreSQL 的迁移（见第 0 节），包括 Neon / Vercel Postgres 等通用 PG。工具内置 `schema` / `copy` / `sql-api` / `verify` **仅适用于** `source.provider: supabase`（见第 7 节）：仅 Supabase 来源可在 `modules.data.transport: dts` 上做 skipped + gap 标记，优先推荐 DTS，用户明确不用时才回退 `copy` / `sql-api`，并在 DTS 完成后用工具 `verify` 校验行数与哈希；结构化 schema、Auth、Realtime、pg_cron、函数也仅在该来源走工具其他模块。Neon / Vercel Postgres 只按本文创建/观察 DTS 任务，并用目标库只读 SQL 或验收文档核对，不得调用上述工具模块。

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

本节工具步骤（`schema` / `copy` / `sql-api` / `verify`）**仅适用于** `source.provider: supabase`。Neon、Vercel Postgres 与其他通用 PG 只按本文创建/观察 DTS 任务，并用目标库只读 SQL 或 [`./acceptance.md`](./acceptance.md) 做行数/序列验收；不得把这些来源写入 `supabase` 工具配置，也不得对其运行下列工具模块。

- **仅 Supabase 来源**：表结构先用工具 `schema` 模块迁移（或 DTS `structure`），避免 DTS 对 `auth` schema、扩展、RLS 策略的处理与工具规则不一致。Neon / Vercel Postgres 用 DTS `structure` 或目标库 DDL，不调用工具 `schema`。
- **仅 Supabase 来源**：默认决策是优先推荐 DTS；若用户明确不用 DTS，才回退到 `modules.data.transport: copy`（有直连）或 AK/SK + SQL API 兜底（小数据量）。Neon / Vercel Postgres 不回退到工具 `copy` / `sql-api`。
- **仅 Supabase 来源**：使用 DTS 时：配置里设 `modules.data.enabled: false`（或 `transport: dts` 让工具标记 skipped），按本文创建 DTS 任务；完成后运行 `node "$SKILL_DIR/scripts/cloudbase-migrate.mjs" verify --config <unit.yaml>` 校验行数/哈希。Neon / Vercel Postgres 不跑该 `verify`，改用目标库只读 SQL 或验收文档。不引入 pg_dump 编排。
- 增量场景：DTS `fullAndIncrement` + 业务切换窗口；切换后 `CompleteMigrateJob`、隔离销毁任务。
- 目标端账号需要 `CREATE`/写入/建表权限；腾讯云 PG 常见接入类型为 `cdb`，需实例 ID。

## 8. 启动前 T-0 预检（通用 PG 避坑）

在提交 DTS 对象清单并启动任务前，务必在**实时源库**跑完以下 3 项只读预检：

### 8.1 实时物理表差集校对（防第 1 步 `Table not found`）

切勿直接拿数日前盘点的静态清单或应用元信息登记表配置 DTS。只要清单里多出 1 张源库已删（如旧备份表）或物理表缺失的条目，DTS 就会在**第 1 步「库表初始化」**直接中止，第 2 步数据迁移不会启动，并在目标库遗留大量空表。启动前用实时目录做差集校对并剔除不存在的表：

```sql
SELECT n.nspname AS schema_name,
       c.relname AS table_name,
       c.relkind
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p')
  AND n.nspname NOT IN ('pg_catalog', 'information_schema')
ORDER BY 1, 2;
```

### 8.2 动态时间窗口 `CHECK` 约束预扫（防历史行导入被拒）

写入当时合法的行会随时间推移超出滚动时间窗口约束（如 `CHECK (created_at >= now() - interval '90 days')`）。DTS 在结构阶段原样建好该约束后，全量导入历史行会被目标 PG 直接拦截回滚（整表 0 行并拖垮整批任务）。迁移前预扫源库所有含易变时间函数的 `CHECK` 约束：

```sql
SELECT n.nspname AS schema_name,
       c.relname AS table_name,
       con.conname AS constraint_name,
       pg_get_constraintdef(con.oid) AS definition
FROM pg_constraint con
JOIN pg_class c ON c.oid = con.conrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE con.contype = 'c'
  AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  AND pg_get_constraintdef(con.oid) ~* '(now|current_timestamp|current_date|clock_timestamp|statement_timestamp|transaction_timestamp)\s*\(?'
ORDER BY 1, 2, 3;
```

命中此类约束的表，提前规划按第 9 节 Case C 的「临时删约束 → 补迁历史行 → `NOT VALID` 重建」闭环处理。

### 8.3 超大表拆批隔离（控制爆炸半径）

迁移前排查源库体量最大的表：

```sql
SELECT schemaname,
       relname AS table_name,
       n_live_tup AS est_rows,
       pg_size_pretty(pg_total_relation_size(relid)) AS total_size
FROM pg_stat_user_tables
ORDER BY pg_total_relation_size(relid) DESC
LIMIT 30;
```

将超大表（如数千万行或 >10 GB）从常规多表批次中**拆出，单独配置高规格（`Large` 及以上）单表 DTS 任务**，避免单表长连接 I/O 断连（如 `An I/O error occurred while sending to the backend`）中止整批任务并连带阻断同批上千张表的序列收尾。

## 9. 失败 3 步精准定界与单表补迁（勿盲目重导整库）

DTS 任务失败后，按以下 3 步定界再操作：

1. **锁定失败阶段与对象数**：通过 `DescribeMigrationDetail` / `DescribeProgress` 区分是在**第 1 步（库表初始化）**还是**第 2 步（全量迁移）**失败，并确认实际出错的对象数（通常仅 1–2 张表）。
2. **实库核对目标现状**：检查目标库已落库表的行数完整性，并**审计目标全库自增序列推进比例**（见第 10 节），切勿默认其余成功表的序列已推进。
3. **按失败类型执行精准修复**：
   - **Case A — 第 1 步失败（`Table not found`）**：第 2 步未启动，目标仅建了一批空表。从清单剔除缺失表 → 仅清理本次建出的空表（**注意保留目标库既有探针/平台表，勿盲目清空整库**）→ 重跑 DTS。
   - **Case B — 第 2 步失败（单张超大表 I/O 断连）**：核验其余表已完整落库后，不要重传整库；仅删除/清空目标该 1 张残表 → 单独用高规格（`Large`+）单表 DTS 补迁 → **必须执行第 10 节全库序列 `setval` 对齐**。
   - **Case C — 第 2 步失败（滚动时间窗口 `CHECK` 拦截历史行）**：临时去掉目标表该约束（`ALTER TABLE <schema>.<table> DROP CONSTRAINT <name>;`）→ 补迁完整历史行 → **用 `NOT VALID` 重建该约束**（既保留历史行，又对切流后新写入生效且不锁表扫描）：
     ```sql
     ALTER TABLE <schema>.<table>
       ADD CONSTRAINT <constraint_name>
       CHECK (<original_check_expression>) NOT VALID;
     ```
     → **必须执行第 10 节全库序列 `setval` 对齐**。

## 10. 强制门禁：中断补迁后的全库序列审计与 `setval` 对齐

> **关键行为**：DTS 在全量迁移**全部完成后的收尾阶段**才推进目标库自增序列（`serial` / `identity`）。哪怕整库仅 1 张表在全量阶段中止退出，其余表虽然已完整迁入，但**目标库所有自增序列可能 0% 未推进（停在初始值 `1`）**。若只补迁坏表就直接切流，业务首次写入会立即大面积报主键冲突（`duplicate key value violates unique constraint`）。

### 10.1 全库只读审计（禁止仅抽查个别表）

```sql
DO $$
DECLARE
  rec RECORD;
  max_val BIGINT;
  seq_last BIGINT;
  seq_called BOOLEAN;
  lagging INT := 0;
BEGIN
  FOR rec IN
    SELECT n.nspname AS schema_name,
           t.relname AS table_name,
           a.attname AS col_name,
           sn.nspname AS seq_schema,
           s.relname AS seq_name
    FROM pg_class s
    JOIN pg_namespace sn ON sn.oid = s.relnamespace
    JOIN pg_depend d ON d.objid = s.oid AND d.deptype IN ('a', 'i')
    JOIN pg_class t ON t.oid = d.refobjid AND t.relkind IN ('r', 'p')
    JOIN pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid
    WHERE s.relkind = 'S'
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  LOOP
    EXECUTE format('SELECT MAX(%I)::bigint FROM %I.%I', rec.col_name, rec.schema_name, rec.table_name)
      INTO max_val;
    EXECUTE format('SELECT last_value, is_called FROM %I.%I', rec.seq_schema, rec.seq_name)
      INTO seq_last, seq_called;
    IF max_val IS NOT NULL AND (NOT seq_called OR seq_last < max_val) THEN
      lagging := lagging + 1;
      RAISE NOTICE 'LAGGING %.% -> %.% (seq_last=%, is_called=%, max_val=%)',
        rec.seq_schema, rec.seq_name, rec.schema_name, rec.table_name, seq_last, seq_called, max_val;
    END IF;
  END LOOP;
  RAISE NOTICE 'Total lagging sequences: %', lagging;
END $$;
```

### 10.2 全库 `setval` 对齐（用户确认后执行）

待所有补迁表数据落库完毕、切流前执行：

```sql
DO $$
DECLARE
  rec RECORD;
  max_val BIGINT;
BEGIN
  FOR rec IN
    SELECT n.nspname AS schema_name,
           t.relname AS table_name,
           a.attname AS col_name,
           sn.nspname AS seq_schema,
           s.relname AS seq_name
    FROM pg_class s
    JOIN pg_namespace sn ON sn.oid = s.relnamespace
    JOIN pg_depend d ON d.objid = s.oid AND d.deptype IN ('a', 'i')
    JOIN pg_class t ON t.oid = d.refobjid AND t.relkind IN ('r', 'p')
    JOIN pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid
    WHERE s.relkind = 'S'
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  LOOP
    EXECUTE format('SELECT MAX(%I)::bigint FROM %I.%I', rec.col_name, rec.schema_name, rec.table_name)
      INTO max_val;
    PERFORM setval(
      format('%I.%I', rec.seq_schema, rec.seq_name),
      GREATEST(COALESCE(max_val, 1), 1),
      max_val IS NOT NULL
    );
  END LOOP;
END $$;
```

对齐完成后必须立即重跑 10.1 只读审计，确认 **`Total lagging sequences: 0`** 后方可通过 [`./acceptance.md`](./acceptance.md) 的 CP1 门禁。
