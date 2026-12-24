# 迁移排查

先看 `report.preflight/modules/failures/gaps/verifications` 与 `functions-manifest.json`。七态台账以实际证据分类，不用删除 state、清空表或放宽权限来消除报错。

| 现象 | 排查 |
| --- | --- |
| 缺必填入参、AK/SK 不成对 | 按 [入参契约](input-contract.md) 补源 API/密钥、EnvId/region；密钥用环境变量 |
| 只有 API Key/CLI，无目标 PG 直连 | 工具 schema/SQL 控制面要求 AK/SK；CLI 登录态检测不表示工具已复用 CLI 凭据 |
| 源 API 401/403 | 检查 service_role/sb_secret 与 URL，勿关闭预检掩盖凭据问题 |
| 目标兼容端点 403 ENV_FEATURE_NOT_SUPPORTED | 停止兼容端点步骤，核对 Auth v4 + PG；按 Stage 0 评估原生通道或新环境 |
| PG 连接失败 | 核对网络和连接串，AK/SK 通道可兜底；参见 [network](network.md) |
| remote_history_not_found_locally | preview/push 携带全部已应用版本摘要；不要覆盖远端历史 |
| 扩展 42501 / gin_trgm_ops 不存在 | 检查权限、extensions schema、search_path，无法启用则记 gap 并走控制台 |
| auth.uid()/外键类型冲突 | 查询目标实际类型后处理，勿武断删除外键或更改所有 ID |
| 数据重复/哈希差异 | 检查快照窗口、UTC、触发器、已有残留；破坏性清理须另行确认 |
| transport=dts 被 skipped | 正常占位，不代表 DTS 已执行；按 [DTS](../_shared/dts.md) 执行并另存校验依据 |
| 用户无法登录 | 查 aud=目标 EnvId、密码哈希策略、生成列、重复邮箱；不迁会话，需重新登录 |
| Realtime 有订阅没事件 | 查目标 publication、成员、connector SELECT 与当前用户 RLS，做真实事件对比 |
| cron 输出 SQL 但未执行 | 查 gap、实例类型、扩展预加载和库名；改参/重启先取得授权 |
| 函数 container 或 npm 包找不到 | 盘点专有 API 并加适配器，检查源项目依赖闭包；工具内置 WASM 不要求安装 esbuild |
| 函数已存在但类型不一致 | 显式选择 event/http 或人工评估换名；工具不会自动删除函数 |
| 具名 key / withSupabase 401 | 检查 CB_SUPABASE_* 字典、verify_jwt、网关与函数鉴权分层；不要把服务端 Key 放前端 |
| 代码包超 1.5 MiB | 使用用户配置的 deployCommand / 官方 CLI 大包上传通道，勿宣称部署成功 |
| 浏览器 CORS 失败 | 验证 X-Supabase-Api-Version 等真实自动头；网关已负责 CORS 时禁用函数重复的 CORS 头 |

只读诊断用 `inventory/plan`；修复后 `resume`，`verify/report`；再按 [CP1–CP4](../_shared/acceptance.md) 重跑受影响的业务验收。
