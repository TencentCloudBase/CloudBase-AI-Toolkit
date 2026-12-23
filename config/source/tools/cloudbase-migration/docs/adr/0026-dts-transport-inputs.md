# DTS 通道复用源/目标数据库连接串（已由 ADR 0035 调整）

大量数据迁移走 DTS 时，源库与目标库连接串直接复用 `source.databaseUrl` 与 `target.databaseUrl`（配合腾讯云 AK/SK 与 region），不单独定义一套 DTS 配置。

> 注：ADR 0035 已调整本决策——工具不封装 DTS API、不增加 `dts.taskId` 字段，DTS 作为可选文档流程，流程上优先推荐、明确不用时才回退到 `copy` / `sql-api`；`transport: dts` 仅表示按 DTS 文档流程人工执行。
