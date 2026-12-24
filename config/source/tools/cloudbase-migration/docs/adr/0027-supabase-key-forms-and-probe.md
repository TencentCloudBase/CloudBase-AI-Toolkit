# Supabase 服务角色密钥接受新旧两种形态并用 Auth Admin 探测有效性

`serviceRoleKey` 同时接受 legacy `service_role` JWT key 与新版 `sb_secret_...` key，不解析密钥内容，原样作为 `apikey` 与 `Authorization: Bearer` 透传；预检时调用 `/auth/v1/admin/users?per_page=1` 探测有效性，返回 200 视为通过，401/403 报凭据无效。
