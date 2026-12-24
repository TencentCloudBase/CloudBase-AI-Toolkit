# 数据库结构靠目录自省生成，pg_dump 只做开发期对照

结构迁移用纯 Node 通过 `pg_catalog` 读取源库对象元数据（表、视图、函数、触发器、约束、索引、策略等各自的 `pg_get_*def` / `pg_policies`）生成 DDL，不依赖本机有 pg_dump 或 psql；工具保持单一 npm 依赖即可运行。对象覆盖范围用全量清单 diff 兜底，`pg_dump --schema-only` 只在开发期用作对照验证。平台管理的 schema 与对象（`auth`、`storage`、`supabase_*`、`supabase_realtime` publication、扩展自带对象）在生成时过滤掉，目标端不支持的扩展或语法写入不兼容清单。

**Considered Options**：以 pg_dump 输出为源（依赖外部二进制，过滤改写仍要做，且当前开发机没有该工具）。
