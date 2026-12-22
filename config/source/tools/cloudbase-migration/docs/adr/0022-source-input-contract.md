# 源端入参以标准 Supabase project 的 API 地址与服务角色密钥为核心

源端按标准 Supabase project 描述：`apiUrl` 与 `serviceRoleKey` 为必填的核心项；`databaseUrl` 为可选补充，在需要 DTS 大量数据迁移、直连搬运或完整校验时提供；Edge Functions 源码仍由 `functionsDir` 指向项目目录。

**Consequences**：经实测，仅凭 `apiUrl + serviceRoleKey` 在自建 Supabase 上只能稳定调用 Auth Admin 等 HTTP API（且拿不到密码哈希、无法导出 schema DDL、无法 `COPY` 全量表数据）；schema 自省、数据搬运、哈希校验仍需要 `databaseUrl`，或依赖自建实例额外暴露的 pg-meta 接口（`/pg/query`，托管版默认不保证可用）。因此只填 API 凭据时，schema/data/auth 模块需降级或报阻塞项；`databaseUrl` 缺失时仅能做函数相关迁移与在线 API 可覆盖的部分。

**Considered Options**：仅 `databaseUrl`（无法覆盖函数与鉴权管理 API 场景）；仅 Supabase CLI 项目目录（migrations 不等于线上真实结构）。
