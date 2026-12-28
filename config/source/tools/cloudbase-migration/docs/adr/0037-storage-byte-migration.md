# 0037: Storage 字节迁移模块（替代 0009）

## Context

[ADR 0009](./0009-storage-deferred.md) 将 Storage 延后到一期之后。实际迁移中，手工或临场拼脚本逐桶搬运对象容易漏文件夹分页、丢 `Content-Type`、大文件超 200 MB 失败、无法续跑以及缺少双边字节数校验。

同时，CloudBase PG Storage 与 Supabase Storage 的权限模型存在关键边界：

- `storage.buckets.public = true` 在 CloudBase PG Storage 中对**对象下载**（公开直链 `/v1/storages/object/public/*` 等下载路由）由网关按 `service_role` 绕过 RLS（与 Supabase 一致），但 **`list`、元数据 `info` 与写操作（`INSERT`/`UPDATE`/`DELETE`）仍应按受 RLS 约束处理并在目标环境实测**（本人 `UPDATE`/`DELETE`/upsert 仍需基于所有者的 `SELECT` 可见性）；盲目为公开桶添加全桶 `SELECT` Policy 会意外放开匿名 `list` 遍历风险；
- `auth.uid()` 返回类型取决于目标环境的 `AuthKind`（CloudBase V4 `supabase-auth` 返回 `uuid`；仅当实时探测得到精确 `text` 时才按 `pg-auth` 适配）。禁止把 `pg-auth` 当作默认或回退值，必须先在目标库实测 `SELECT pg_typeof(auth.uid());`；
- `storage.objects` 策略依赖业务路径约定与租户隔离规则，静默猜测或改写策略会引入越权风险。

## Decision

在 `cloudbase-migrate` 中新增独立模块 `storage`（`--modules storage`，默认启用，依赖 `source.apiUrl`、`source.serviceRoleKey` 与 `target.apiKey`，不要求数据库连接串）：

1. **读源写目标，保持字节与元数据耦合**
   - 源端只读平面 `source-api`：调用 Supabase Storage REST API 列出 Bucket（`GET /storage/v1/bucket`）、递归分页列出对象（`POST /storage/v1/object/list/{bucket}`）并流式下载对象字节（`GET /storage/v1/object/{bucket}/{name}`）。
   - 目标写平面 `target-storage-api`：调用 CloudBase 原生 PG Storage HTTP API（`<gateway>/v1/storages/*`，携带 `Authorization: Bearer <API Key>`），确保对象字节与 `storage.objects` 记录通过 Storage API 同步写入，绝不直接写 COS 或单独 `pg_dump` `storage.objects`。校验列举遵循 CloudBase OpenAPI `ListObjectsV2Response`（`cursor`/`hasNext`/`nextCursor`/`folders`）。
2. **元数据保留与大文件 TUS 通道**
   - 按原样创建缺失 Bucket（`id`、`name`、`public`、`file_size_limit`、`allowed_mime_types`），对已存在 Bucket 保持幂等；若目标 Bucket 为新建/重建则自动清理该桶历史检查点，避免跳过待迁对象。
   - 已知大小且 `<= tusThresholdBytes`（默认 `200,000,000` 字节，200 MB）的对象走流式直传（`POST /v1/storages/object/{bucket}/{name}` 带 `x-upsert: true`，遇 409 且允许 upsert 时回退 `PUT`），保留 `Content-Type` 与 `Cache-Control`（清单缺失时回退源下载响应头）。
   - 超过阈值或源端未返回已知长度的对象走 TUS 1.0 可续传上传（`POST /v1/storages/upload/resumable`，`Tus-Resumable: 1.0.0`，`Upload-Length` 或 `Upload-Defer-Length: 1`，base64 `Upload-Metadata` 携带 `bucketName`/`objectName`/`contentType` 与纯数字秒数 `cacheControl`，按 `tusChunkBytes`（默认 6 MiB）分片 `PATCH`）。每片严格校验 `204` 与响应头 `Upload-Offset`，尾片以服务端 `204` 响应头 `Tus-Complete: 1` 或目标对象 `HEAD` 回读确认落盘后才清理会话并标记 `done`。
3. **两级续跑与密钥脱敏**
   - 对象级续跑：SQLite 状态库 `objects` 表记录 `storage:bucket:<id>` 与 `storage:object:<bucket>/<name>`，`resume` 跳过已 `done` 对象，`--force` 强制重传。
   - TUS 分片级续跑：`meta` 表持久化非敏感会话信息 `{ uploadUrl, offset, size, contentType }`；续跑时先 `HEAD <uploadUrl>` 获取服务端权威 `Upload-Offset`，再向源端发 `Range: bytes=<offset>-`（源端忽略 Range 返回 200 时在流中跳过前 `offset` 字节）续传剩余分片；若 `HEAD` 返回 `404`/`410` 则清理过期会话从头重建。
   - 错误信息与状态库统一对 `serviceRoleKey`、`target.apiKey`、`Bearer` 与常见密钥参数脱敏，绝不落盘明文凭据。
4. **双边校验（`verify --modules storage`）**
   - 校验三项：`Bucket 清单`、`对象数量`（缺失对象、多出对象、逐桶计数差异）、`对象字节大小`（逐对象字节对比与总字节数）。列表未返回 `size` 时通过 `HEAD` 兜底读取 `Content-Length`；双边任一侧大小仍未知时按未通过处理，绝不把 `null` 当作 `0`。
5. **策略边界不变**
   - 工具绝不生成、改写或执行任何 `storage.buckets` / `storage.objects` RLS 策略 SQL，并在报告中输出 `storage-policy`（以及含 TUS 上传时的 `storage-tus-lifecycle`）提醒项，由迁移技能引导人工/Agent 完成策略重建与角色权限验收。

## Known Limits

- 不保留源端 `storage.objects.id`（对象 UUID）、`owner_id`、原始时间戳以及 `Content-Type`/`Cache-Control` 之外的自定义扩展元数据。
- 依赖源端对象在迁移窗口内稳定；不支持增量 CDC 监听，切换窗口内的新增/覆盖对象需在写入冻结后配合 `--force` 或业务增量策略补齐。
- 仅比较对象存在性、对象数量与字节大小，不做全量字节哈希（大对象全量下载校验开销过高）。
- TUS 中断分片与未完成对象（`Tus-Complete=false`）平台不自动清理，需按技能文档配置 COS 生命周期规则；TUS 为 Public Beta、无 SLA，单对象硬顶 100 GiB 且最多 10,000 分片（工具默认阈值 `<= 200,000,000` 字节走直传，超过或未知长度走 TUS；原生 CLI 在 `>= 200 MB` 切 TUS）。
- 平台其他运行时边界：兼容端点 `remove()` 批量上限为 20（原生 HTTP 批量删为 100）；签名下载成功响应仅下发 `Expires`、不带 `Cache-Control: no-store`（硬性 `no-store` 需求需由后端代理透出）；OpenAPI `createBucket` 必填 `id`；无图片裁剪（`/render/image`）且无 PG Storage S3 协议端点。目标为独立/传统真实 COS 桶的迁移（`* -> COS`）不进入本工具，统一路由至 COS 迁移服务、`coscli` 或 `rclone copy`。
- 业务表中硬编码的源端文件 URL 不会由工具改写。
