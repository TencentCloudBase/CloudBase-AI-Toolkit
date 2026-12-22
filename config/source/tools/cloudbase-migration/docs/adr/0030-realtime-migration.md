# ADR 0030：Realtime 迁移（publication → CloudBase Realtime）

## 背景

此前 `schema` 自省遇到源端 `supabase_realtime` publication 时直接写入不兼容清单（“CloudBase PG 不支持 Realtime”）。实际情况是 CloudBase PG 模式（独享实例）已提供 Supabase 兼容的 Realtime 能力，`@supabase/supabase-js` 的 `channel().on('postgres_changes')` 可直接使用，但需要在目标端完成两件事：

1. 通过云 API `EnablePGRealtime`（幂等）开通 Realtime，会创建 `realtime` schema、connector 角色 `cloudbase_realtime_admin_*` 与内部表；
2. 在目标库创建逻辑复制 publication 并把需要监听的表加入其中，同时把表的 `SELECT` 授权给 connector 角色（事件投递按业务表 RLS 逐订阅者校验）。

实测某测试环境的租户 publication 名是 `supabase_realtime`（与源端一致），而文档默认值为 `cloudbase_realtime`；只有 `supabase_realtime` 生效。

## 决策

- 新增 `realtime` 迁移模块（默认启用，`modules.realtime.enabled`）。
- 自省阶段读取 `pg_publication_tables`，记录 `plan.realtime = { publication, tables }`，不再把 publication 当作不兼容项。
- 迁移阶段：
  1. 检查目标是否已有 `realtime` schema；缺少时用腾讯云 AK/SK 调用 `app.database.enablePGRealtime({ EnvId })`；
  2. 在目标端幂等创建同名 publication（可用 `modules.realtime.publication` 覆盖）；
  3. 逐表 `ALTER PUBLICATION ... ADD TABLE`；
  4. 查询 `pg_roles WHERE rolname LIKE 'cloudbase_realtime_admin%'`，对每张表执行 `GRANT SELECT`；
  5. 回查 `pg_publication_tables` 核对表清单。
- 校验阶段（直连与 SQL API 两条通道）增加“目标端 Realtime 已开通”和“publication 表清单”两项。
- 迁移体检前端/CLI 改为端到端事件投递测试：订阅 `notifications` 的 UPDATE 事件 → 修改本人未读通知的 `read_at` → 等待收到事件 → 恢复为 `null`（不污染业务数据）。

## 结论

taskboard 源端 `supabase_realtime`（`tasks`、`task_comments`、`notifications`）成功迁移到 CloudBase，前端与验收脚本的事件投递测试均通过。连接的是 CloudBase 兼容端点 `/supabase`，客户端代码无需改动。
