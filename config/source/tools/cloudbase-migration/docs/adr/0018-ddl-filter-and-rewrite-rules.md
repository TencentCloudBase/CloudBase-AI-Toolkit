# 结构迁移的过滤与改写规则

迁 `public` 与所有非平台 schema；`auth`、`storage`、`extensions`、`realtime`、`supabase_functions`、`graphql*`、`vault`、`pgsodium` 等平台 schema 不迁。迁移表/分区表、视图、物化视图、序列、枚举/域/复合类型、函数、触发器、索引、约束、RLS Policy、GRANT/REVOKE（`anon`/`authenticated`/`service_role`）、注释和 CloudBase 支持清单内的扩展。`supabase_realtime` publication、`pg_cron` 任务、Database Webhooks、`pg_net`、GraphQL 相关对象与目标不支持的扩展写入不兼容清单。Supabase 的 `auth.uid()` 返回 uuid 而 CloudBase 返回 text，策略中 `uuid` 列与 `auth.uid()` 比较时自动改写为 `auth.uid()::uuid` 并在报告中标出；忽略 `OWNER` 与平台角色相关语句。源与目标 PostgreSQL 版本差异导致的语法/扩展不兼容进报告。
