# 目标载体是 CloudBase PG 模式环境

迁移目标固定为云开发平台版（`tcb.cloud.tencent.com`）新建的 PG 模式环境，而非传统模式环境。控制面（建环境、配置认证与存储、DDL 兜底）走腾讯云 API 与 CloudBase CLI/SDK；数据面优先使用 PostgreSQL 协议直连或连接池，因为 `ExecutePGSql` 单次只能执行一条 SQL，无法承载几百 GB 数据；大库的数据库数据搬运允许交给腾讯云 DTS。

**Considered Options**：只走 `ExecutePGSql`（单语句限制下不可行）；传统模式环境（没有 `auth`/`storage` schema、三角色与 RLS，不兼容 Supabase）。
