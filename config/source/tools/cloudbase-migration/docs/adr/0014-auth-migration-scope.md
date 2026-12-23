# Auth 一期只迁账号、身份与因子，不迁会话

Auth 迁移范围是 `auth.users` 的账号字段、`auth.identities` 以及 MFA 因子（平台支持时）；`auth.sessions`、refresh token 和一次性 token 不迁，迁移后用户需重新登录。匿名用户作为普通用户保留；OAuth 等身份的 provider 名与 CloudBase 不一致时写入不兼容清单。
