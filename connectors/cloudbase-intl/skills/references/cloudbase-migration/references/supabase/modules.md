# 工具模块边界

各模块的源端只读平面、目标写平面与凭据见 [操作方式规范](../_shared/channels.md)。

## schema / data / auth

- `schema` 从 pg_catalog 自省生成 DDL，支持过滤 schema/table。目标直连优先，否则 AK/SK 调 `PreviewPGUserMigrations` / `PushPGUserMigrations`，保留远端历史摘要并轮询任务。扩展权限不足进入 gaps。
- `fastLoad` 分 pre/post：先表/类型/序列，再搬数据，最后补索引/外键/策略/触发器。无需导出 pg_dump 文件。
- `auth.uid()` 转成 `::uuid` 用于源端 UUID 比较；先在目标库实测 `SELECT pg_typeof(auth.uid());`（默认 `pg-auth` 返回 `text`，`supabase-auth` 返回 `uuid`），不要按 Auth v3/v4 盲猜。外键跳过项必须人工对齐，不自动删除现有约束。
- `data` 使用源快照、COPY、分块/并发和状态续跑；目标无直连但有 AK/SK 时 SQL API 小数据兜底。不做增量 CDC，不能等同 DTS。
- DTS 可选但流程先推荐，详见 [DTS](../_shared/dts.md)。选择 DTS 后工具不创建任务；避免工具与 DTS 重复写表，不能把 skipped 当 DTS 已完成。
- `auth` 搬 `auth.users/auth.identities`，按目标列排除生成列，`aud` 改为目标 EnvId；bcrypt 保留，其它哈希或显式 reset 需重新设密码。会话、JWT signing keys、自定义登录、OAuth 不自动迁移。平台内置管理员不得清理。
- 物化视图迁移后单独刷新；触发器产生的审计数据与源数据核对，重跑不要无确认清空目标。

## storage

- 从源端 `source-api`（Supabase Storage REST API，只读）列出 Bucket 与递归分页对象，向目标端 `target-storage-api`（CloudBase 原生 PG Storage HTTP API `<gateway>/v1/storages/*`）创建缺失 Bucket 并流式复制对象字节，保持字节与 `storage.objects` 元数据耦合，不依赖数据库连接串。**必填目标 API Key**（`CLOUDBASE_API_KEY` / `--target-api-key` / `target.auth.apiKeyEnv`），缺失时默认全模块迁移记为跳过，显式 `--modules storage` 直接失败退出；网关地址按 `modules.storage.gatewayUrl` → `target.gatewayUrl` / `CLOUDBASE_GATEWAY_URL` → `modules.functions.gatewayUrl` → 国内站 `https://<envId>.api.intl.tcloudbasegateway.com` 解析，**国际站必须显式配置**。
- 保留 `Content-Type` 与 `Cache-Control`（直传支持完整指令并回退源下载响应头；TUS `Upload-Metadata.cacheControl` 按 OpenAPI 仅传纯数字秒数，非纯数字指令记 gap）；已知长度且 `<= tusThresholdBytes`（工具默认 `200,000,000` 字节，等于阈值仍走直传；注意原生 CLI 在 `>= 200 MB` 切 TUS）的对象走流式直传（`POST` + `x-upsert: true`，遇 409 或 400 包装的重复对象错误回退 `PUT`），超过阈值或未知长度流自动切 TUS 1.0 可续传上传（`POST /v1/storages/upload/resumable` + `PATCH` 分片，严格校验 `204` `Upload-Offset` 与服务端 `Tus-Complete: 1` 响应头或目标 `HEAD` 落盘确认；TUS 为 Public Beta、无 SLA）。
- 续跑覆盖对象级（SQLite `objects` 表跳过已完成项）与 TUS 分片级（`meta` 表记录非敏感 `uploadUrl`/偏移，续跑先 `HEAD` 确认服务端 `Upload-Offset` 再向源端发 `Range` 续传，过期会话自动重建）；错误与状态库对密钥脱敏。
- `verify --modules storage` 校验 Bucket 清单、对象数量（缺失/多出）与逐对象及总字节大小（列表缺大小时 `HEAD` 兜底，不把 `null` 当 `0`）；**桶、数、字节相等不能证明所有权（`owner_id`）、对象内容逐字节一致性或业务表外键一致**。
- **边界（必须由 skill 引导完成）**：仅覆盖 **Supabase Storage → `pgstore`**，目标为腾讯云原生 COS / Legacy COS 的迁移路由至外部工具（见 [对象存储边界](../_shared/storage-boundary.md)）。工具绝不生成、复制或改写 `storage.buckets` / `storage.objects` RLS 策略（报告输出 `storage-policy` 提醒），也不改写业务表硬编码 URL、不配置 COS 生命周期规则、不保留源端对象 UUID / `owner_id` / 自定义扩展元数据、不做增量 CDC 或全量字节哈希。策略重建与角色权限验收见 [data-migration](data-migration.md) 与 [对象存储边界](../_shared/storage-boundary.md)。

## realtime

> ⚠️ CloudBase PG Realtime 当前为 **Private Alpha、仅受邀、无 SLA**，不用于生产切流；仅在获准测试环境验证。

先开通 PG Realtime（官方 `ModifyPGRealtimeSettings`，`Suspend=false`），再创建 publication、加入表并授权 connector。工具默认沿用源 publication；**目标实际需要的 publication 不一定与源一致**，Stage 0/CP3 查证后用 `modules.realtime.publication` 覆盖。catalog 校验通过也不能替代真实订阅事件。见 [Realtime 文档](realtime-and-schema.md)。

## cron

盘点 `cron.job`；目标不可自动执行的任务输出 `cron-jobs.sql` 与 gaps。独享实例可能需要修改 `shared_preload_libraries` 并重启数据库，**必须先确认维护窗口与授权，再启用 cron 模块**。无权限、非独享、扩展不支持时保留人工步骤。

`pg_net` HTTP 调函数尝试转换为 `tencentdb_scf_post`；需逐条核验 verb/body、凭据、HTTP/后端差异与响应，不以 schedule 创建成功代表业务执行成功。CBF 不支持 timer，不强行替代。见 [scheduled-tasks](scheduled-tasks.md)。

## functions

保留编译 + Deno shim + 按需适配器；默认 HTTP，明确降级才 Event。工具内置 `Deno.serve/env/errors/version/cron`，其中 cron 只登记，不在函数内启调度。

`@supabase/server`、`/core`、`/adapters/hono` 内置：

| 模式 | 校验与客户端 |
| --- | --- |
| user | 用户 Bearer 令牌经兼容端点 `/auth/v1/user` 校验，ctx.supabase 使用 Publishable Key + 用户 token |
| secret / secret:name | apikey 与服务端 API Key/具名字典常数时间比较 |
| publishable / publishable:name | apikey 与 Publishable Key/具名字典比较 |
| none | 放行，不代表 OPA/网关也允许匿名调用 |

`ctx.supabaseAdmin` 绕过 RLS，仅服务端使用。标准 `SUPABASE_*` 注入名转换为 `CB_SUPABASE_*`，shim 回退读取；具名字典使用 `CB_SUPABASE_SECRET_KEYS` / `CB_SUPABASE_PUBLISHABLE_KEYS`。扫描 `auth` 与 `verify_jwt` 冲突时给 warning。

未适配的 EdgeRuntime、Supabase.ai 等专有能力记 container；`adapters`/`functionAdapters` 在入口前加载，`aliases` 重定向 import。工具自带 Supabase JS，但不联网安装源项目的所有第三方依赖。运行态不改写 REST/Auth 路径。

部署默认走 HTTP API：`https://<envId>.api.intl.tcloudbasegateway.com/v1/functions/<name>`（V1 后端附 `?webfn=true`），**不创建 HTTP 网关路由**；只有 `entry: gateway-route | both` 才创建 `/functions/v1/<name>` 路由并回读 Namespace、类型与鉴权。迁移工具不读取、不修改、也不提示存量网关路由。函数同名但类型不同不自动删除。报告写 manifest，包括 built/deployed/url/gatewayUrl/error/warnings；不能把构建成功等同线上部署/鉴权成功。

访问控制走环境级 OPA 策略 `authz.user.rego`，按 `input.cloudbase.resource_type == "functions"` 统一匹配所有云函数，等价 Supabase `verify_jwt`：

- 全部已部署函数 `verify_jwt=true`：`allow if { input.cloudbase.resource_type == "functions"; not input.subject.auth_type == "unauthenticated" }`（任何有效 JWT，含 Publishable Key/匿名登录/用户令牌）。
- 全部 `verify_jwt=false`：`allow if { input.cloudbase.resource_type == "functions" }`。
- 混用：统一规则无法同时表达，`auto` 也不写入，输出策略并记 gap。

`opa: prompt`（默认）只生成 `out/functions/opa-policy.rego` 并记 `opa-policy-pending` gap；`auto` 读取 `DescribeEnvConfig(Key=authz.user.rego)`，为空则写入，已有策略则追加规则，若含云函数规则但语义不符或合并后超过 2 KiB / 20 条规则则放弃写入并记 gap。`verify` 检查已部署函数的 OPA 放行。见 [函数主题](function-migration.md)。
