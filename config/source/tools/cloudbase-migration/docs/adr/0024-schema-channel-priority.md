# 目标端 schema 通道以直连 / DTS 为主，官方 PG migration API 兜底

目标端执行结构迁移的优先级：数据库连接串足够时，优先走 PG 直连执行 DDL（与数据搬运共用连接）；大库数据可交给 DTS；只有在没有数据库直连、仅持 envId + region + 认证时，才把结构对象打包成标准 migration 版本（14 位版本号 + 小写下划线名称 + SQL），经 CloudBase 官方 `PreviewPGUserMigrations` 预览、`PushPGUserMigrations` 执行、`ListPGUserMigrations` 查询历史，`ExecutePGSql` 作为最后降级。

**Considered Options**：官方 PG migration API 作为默认通道（可追溯但受平台 migration 规范约束，无法承载任意 DDL 顺序与数据阶段）；仅直连（缺少连接串时不可用）。

**Consequences**：迁移通道按「可用连接串」切换，同一次迁移报告需标明 schema 使用的通道；使用直连或 DTS 时不写入目标环境的 user migration 历史。
