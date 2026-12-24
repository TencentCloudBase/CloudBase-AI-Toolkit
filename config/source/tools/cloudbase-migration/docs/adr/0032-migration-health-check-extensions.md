# ADR 0032：迁移体检补齐 Realtime / 定时任务 / 函数

## 背景

taskboard 示例同时承担“迁移体检”角色，原有体检只覆盖表/视图/RPC/RLS/触发器/写入链路/Storage/Realtime 连接状态，且 Realtime 只验证“订阅成功”，不验证事件真正投递；也不覆盖 pg_cron 与 CloudBase 上函数的访问形态。迁移后用户无法从体检页判断这三项是否真正迁移成功。

## 决策

1. **Realtime**：改为端到端投递验证——调用者名下取一条未读 `notifications`，订阅其 `postgres_changes UPDATE` 后把 `read_at` 置为当前时间，收到事件即 PASS；清理时把 `read_at` 恢复为 `NULL`，保证数据校验哈希不被破坏。
2. **定时任务**：新增 RPC `scheduled_jobs_status()`（见 ADR 0031）；体检页与 `verify.mjs` 调用后按“未开通 WARN / 缺任务 FAIL / 运行成功 PASS”展示。
3. **函数**：
   - `backend.js` 能力开关改为按 `functionsBaseUrl` 是否配置判断，CloudBase 模式读取 `VITE_FUNCTIONS_BASE_URL`（云函数 HTTP 访问前缀 `https://<默认 HTTP 域名>/functions/v1`）；
   - 体检探针新增 `task-summary`（登录态 + 转发 Authorization + RLS），与 `hello`、`workspace-digest` 一起覆盖公开/登录/service_role 三类函数；
   - `verify.mjs` 支持 `VERIFY_FUNCTIONS_BASE_URL` 指向 CloudBase 云函数前缀（会话 Token 作为 `Authorization`）。
4. **命令行验收 `verify.mjs`**：新增 Realtime 事件投递与 Scheduler 两项检查，并支持 `WARN` 结果（不计入失败，用于平台能力待开通类的预期降级）。
5. **迁移工具校验**：`verify` 增加 Realtime publication 表清单、Realtime 开通状态、pg_cron 任务清单三类检查项（直连与 SQL API 两通道）。

## 说明

上述“函数体检”依赖当前函数迁移产物（CloudBase 云函数 + HTTP 访问路径）。Edge Functions 的迁移实现方式（编译适配 vs 直接部署 Deno runtime 等）将在后续单独评估，体检接口保持不变。
