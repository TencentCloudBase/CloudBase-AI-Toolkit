# 资源操作方式规范

本文件是源端/目标端操作方式的唯一规范；[入参契约](../supabase/input-contract.md)、[工具说明](./tool.md) 与各模块文档只引用，不重复定义。

## 1. 操作平面

| 侧 | 平面 | 方式 | 说明 |
|---|---|---|---|
| 源 | `source-db` | 源库 PG 直连 | 自省、快照读取、`auth.users`、publication、`cron.job`；会话级 `default_transaction_read_only = on` |
| 源 | `source-api` | Supabase HTTP API（service role key） | 预检 `GET /auth/v1/admin/users?per_page=1` 与 `storage` 只读列出 Bucket/对象及流式下载字节 |
| 源 | `source-files` | 本地 `functionsDir` | 静态扫描，只读 |
| 目标 | `target-db` | 目标库 PG 直连 | DDL、COPY、auth/realtime/cron 写入；首选 |
| 目标 | `target-cloud-api` | 腾讯云 API（TC3 签名，所有 `tcb` 请求强制目标 EnvId） | migration API（schema）、`ExecutePGSQL`（数据/Auth/Realtime/Cron 兜底）、函数 `CreateFunction`/`UpdateFunctionCode`/`UpdateFunctionConfiguration`、OPA `DescribeEnvConfig`/`ModifyEnvConfig`、仅显式 `entry: gateway-route|both` 时的 `CreateHTTPServiceRoute`/`ModifyHTTPServiceRoute`、`DescribeApiKeyList`/`CreateApiKey`、`ModifyPGRealtimeSettings`、PG 实例参数调整 |
| 目标 | `target-storage-api` | `<envId>.api.intl.tcloudbasegateway.com/v1/storages/*`（优先级：`storage.gatewayUrl` → `target.gatewayUrl` / `CLOUDBASE_GATEWAY_URL` → `functions.gatewayUrl` → 国内站默认域名；国际站必须显式配置） | CloudBase 原生 PG Storage HTTP API（`Authorization: Bearer <API Key>`）：创建缺失 Bucket、流式直传与 TUS 可续传上传、校验列表与 `HEAD`；不创建或改写 Storage RLS 策略 |
| 目标 | `target-compat` | `<envId>.api.intl.tcloudbasegateway.com/supabase` 兼容端点（国际站为 `<envId>.api.intl.tcloudbasegateway.com`，用 `modules.functions.gatewayUrl` 显式覆盖） | 仅函数运行时（`withSupabase`）与验收探测：health、登录、角色隔离；工具不通过它写 Auth。函数调用走 HTTP API `/v1/functions/<name>`（`target-cloud-api` 入口的公开 HTTP 路径），不经过 `/supabase` |
| 目标 | `local-output` | 本地产物 | 函数编译产物（`outDir`）、`cron-jobs.sql`、报告与状态库 |

文档流程 / 人工执行（工具不接管）：`dts`（DTS 控制台/API）、`cli/mcp`、`deployCommand`。

## 2. 源端只读

- 源端一律只读：允许探测、自省、快照读取、读取 `auth.users` 与 cron 元数据；禁止任何写入、DDL、删除。
- 源端直连使用只读会话连接（`connectSourcePg`），写语句由数据库拒绝（`25006`）。
- 不使用 service role key 改动源端；不提供迁移后清理源端的功能。
- 源端不降级：没有 `source-db` 时，schema/data/auth/realtime/cron 模块不可执行并在 `plan` 写明原因，不退化到 REST 导出。

## 3. 目标端写入规则

- 固定目标 EnvId；`CloudApi.tcb` 始终覆盖调用方传入的 `EnvId`。
- 幂等，可由 state 续跑。
- 不做破坏性操作：不 DROP、不 TRUNCATE、不删除用户已有资源；幂等覆盖仅限两类已声明场景：（1）工具创建的同名云函数（保留已有环境变量与 Secret 引用），（2）Storage 对象在 `modules.storage.upsert: true`（默认开启，可设 `false` 拒绝覆盖已有对象）下按 key 幂等重传。
- 每次写入进入状态库与报告；`CreateApiKey` 新建密钥且明文只返回一次，必须在报告中明确提示。
- OPA `authz.user.rego` 是环境级策略：默认 `prompt` 只生成策略文件；`auto` 才写入，已有内容合并，超限或语义冲突放弃并记 gap。
- 迁移工具不读取、不修改、不提示存量网关路由。
- 清理只走 [验收文档](./acceptance.md) 第 5 节 Cleanup 流程，由用户确认，不在迁移命令中自动执行。

## 4. 通道选择与降级

| 模块 | 源端读 | 目标写（按顺序） | 凭据 |
|---|---|---|---|
| schema | `source-db` | `target-db` → `migration-api`（`target-cloud-api`） | 目标直连；或 AK/SK |
| data (`transport: copy`) | `source-db` | `target-db`（COPY）→ `sql-api`（`ExecutePGSQL`，小数据量） | 目标直连；或 AK/SK |
| data (`transport: dts`) | — | 文档流程，工具跳过 | 用户授权 DTS |
| auth | `source-db` | `target-db` → `target-cloud-api`（`ExecutePGSQL`） | 目标直连；或 AK/SK |
| storage | `source-api` | `target-storage-api`（`/v1/storages/*` + TUS） | 源 service role key + 目标 API Key |
| realtime | `source-db` | `target-db` → `target-cloud-api`（`ExecutePGSQL` + `ModifyPGRealtimeSettings`） | 目标直连；或 AK/SK |
| cron | `source-db` | `target-db` → `target-cloud-api`；无通道时仅输出 `cron-jobs.sql` | 目标直连；或 AK/SK |
| functions | `source-files` | `local-output` → `target-cloud-api`（`deploy: true`，默认 HTTP API 入口，不建网关路由）→ `deployCommand` | 构建无需凭据；部署需 AK/SK |

- 目标直连不可达且认证为 AK/SK 时自动降级到 `target-cloud-api`，写入 gap；SQL API 仅作小数据量兜底，不等同 COPY 或 DTS。
- 凭据：`apiKey` 不能替代 AK/SK 调用控制面；CLI 登录态只检测、不复用密钥；`target-compat` 不需要工具侧写凭据。

## 5. 函数资源三级

1. 只构建：编译到 `outDir`（`index.mjs`、`package.json`；`http` 默认含 `scf_bootstrap`）。
2. 内置云 API 部署：`deploy: true` + AK/SK，按目标后端选择 runtime，ZipFile 上限 1.5 MiB。
3. `deployCommand`：用户授权的 shell 命令，优先于内置部署；不接受不可信来源；代码包超过 1.5 MiB 时使用。

## 6. 约束力

- `MODULE_PLANES`（`src/channels.ts`）声明每个模块的读/写平面，`plan` 输出包含 `planes`。
- 测试 `tests/channels.test.ts` 断言：每个模块声明读/写平面且源端平面只读；`CloudApi.tcb` 强制 EnvId；源端只读连接拒绝写语句。
