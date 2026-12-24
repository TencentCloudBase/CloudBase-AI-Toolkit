# 测试分三层：本地 Supabase、本地 Postgres 目标适配器、真实 CloudBase PG 环境

端到端源端用带 Docker 的开发机跑 `supabase start`；工具本体不依赖外部二进制，CI 里用本地 PostgreSQL 跑源/目标适配器与迁移逻辑的集成测试；目标端的真实行为（能否写 `auth` schema、`ExecutePGSql` 行为、RLS 执行）必须用一个真实的 CloudBase PG 模式测试环境及凭证验证，普通 Postgres 不能替代。在拿到该环境之前先以本地 Postgres 模拟目标库开发，真实环境联调后置。
