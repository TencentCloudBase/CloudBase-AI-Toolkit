# Auth 用户优先走平台导入 API，否则 SQL 直写并接受密码重置降级

CloudBase PG 模式的账号数据就在目标库 `auth.users` 中，工具优先使用平台提供的用户导入 API；若没有或受限，则以高权限 SQL 直写 `auth.users` 与 `auth.identities`。密码哈希格式兼容则随用户迁移，不兼容则降级为「首次登录强制重置密码」。会话与 refresh token 不迁移，迁移后用户需要重新登录；匿名用户同样作为普通用户保留；OAuth 等第三方身份按 provider + sub 迁入 identities，平台不支持的身份类型进入不兼容清单。
