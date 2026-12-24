# ADR 0031：pg_cron 定时任务迁移

## 背景

源端 Supabase 使用 `pg_cron` 定时执行 SQL（如 `refresh materialized view`），也可能通过 `pg_net` 的 `net.http_post/get` 定时调用 Edge Function 或 REST 接口。CloudBase PG 的差异：

- `pg_cron` 在 CloudBase 支持扩展清单内，但需要目标实例的 `shared_preload_libraries` 已加载 `pg_cron`；未加载时用 `ExecutePGSQL` 执行 `CREATE EXTENSION pg_cron` 会失败。
- 独享型 PostgreSQL 实例可通过腾讯云 postgres 云 API 自动完成「改参 + 重启 + 建扩展」闭环（与控制台扩展管理同款）：`DescribeDBInstanceAttribute` 查实例状态（`running` / `limited run` 可操作，隔离/回收/下线为阻塞态，其余为过渡态只等待），`DescribeDBInstanceParameters` / `ModifyDBInstanceParameters` 改 `shared_preload_libraries`，`RestartDBInstance` 重启，重启后执行 `CREATE EXTENSION pg_cron`，执行完再用 `DescribeDBInstanceAttribute` 复核实例状态。
- CloudBase 不支持 `pg_net`，其替代品是 `tencentdb_scf` 扩展（`tencentdb_scf_post(path := '/v1/functions/<name>', sync := false, ...)`，同样需在目标端先启用）。
- 云函数定时触发器在当前环境（CBF 函数后端）不支持；`app.functions.createFunctionTriggers` 明确拒绝 CBF 环境。

## 决策

- 新增 `cron` 迁移模块（默认启用，`modules.cron.enabled`）。
- 自省阶段读取 `cron.job` 的 `jobname/schedule/command/active`，记录到 `plan.cronJobs`，不再输出“定时任务不迁移”的笼统 gap。
- 迁移阶段：
  1. 检查目标 `to_regclass('cron.job')`；
  2. 未启用时先尝试 `CREATE EXTENSION IF NOT EXISTS pg_cron`；失败且配置了 AK/SK 时自动走 postgres 云 API 开通闭环：
     - 通过 `DescribeEnvInfo` 取 `PostgreSQL[].InstanceName` 与 `TenantType`（仅 `DEDICATED` 自动开通）；
     - `DescribeDBInstanceAttribute` 轮询实例状态到可操作态（阻塞态立即失败）；
     - 若 `SHOW shared_preload_libraries` 不含 `pg_cron`：读 `DescribeDBInstanceParameters`（按名查找报 `param is not found` 时拉全量回退）校验白名单 → `ModifyDBInstanceParameters` 追加 `pg_cron` → 轮询状态，可操作态才 `RestartDBInstance`（`restarting`/`job running` 只等待，`InstanceStatusLimit` 退避重试）→ 等恢复 `running` 后复核 `SHOW shared_preload_libraries`；
     - 执行 `CREATE EXTENSION IF NOT EXISTS pg_cron`，执行完调用 `postgres/DescribeDBInstanceAttribute` 复核实例状态；
     - 若 `cron.database_name` 与当前库不一致，返回 gap 提示改参重启（否则任务不会被执行）；
     - 缺少 AK/SK、非独享实例、内核白名单不含 pg_cron、阻塞态或超时等场景：把迁移脚本写入 `cron-jobs.sql`（`modules.cron.outputPath`，默认在报告同目录），模块状态记为 `skipped`，并写入带操作指引的 `pg_cron` gap——不掩盖待办，也不阻塞其他模块；
     - pg_cron 扩展对象不放在 `schema` 模块，由 `cron` 模块统一负责（避免 schema 阶段提前 `CREATE EXTENSION` 失败污染报告）；
  3. 已启用时按任务名幂等重建（存在则 `cron.unschedule(jobid)` 后 `cron.schedule`）；
  4. 对包含 `net.http_*` 的任务：若能解析出 `/functions/v1/<name>` 且目标已安装 `tencentdb_scf`，改写为 `tencentdb_scf.tencentdb_scf_post(...)` 异步调用；否则输出 gap 并保留原 SQL；
  5. 写入 `cron-jobs.sql` 作为可审计/可手工执行的产物。
- 校验阶段检查目标 `cron.job` 是否包含源端全部任务；目标未启用 pg_cron 时标记未通过并在详情中指向 `cron-jobs.sql`。
- 迁移体检：
  - 源端 schema 新增 RPC `public.scheduled_jobs_status()`（`SECURITY DEFINER`），在 `cron.job` 不存在时返回 `pg_cron_installed=false` 而不报错；返回任务清单、最近一次运行状态与时间。
  - 前端“迁移体检”与 `verify.mjs` 调用该 RPC：任务存在且激活 → PASS；目标未开通 pg_cron → WARN 并说明未迁移（见 `cron-jobs.sql`）；已开通但缺任务 → FAIL。

## 结论

- 当前目标环境因无 `CREATE EXTENSION` 权限，`refresh_task_stats` 处于“已生成迁移脚本、待控制台开通 pg_cron 后重跑/执行”的 skipped 状态；报告、校验和体检都会明确提示。开通后重跑 `migrate --modules cron` 即可完成迁移。
- 该模块也为后续支持 SCF 后端云函数定时触发器预留了扩展点（当前 CBF 环境不可用）。
