# Migration Guides Index

每个 provider 使用 `<provider>/index.md` 和按主题拆分的文档；共用前置检查、DTS、工具使用、验收放 `_shared/`。当前只实现 [Supabase](supabase/index.md)。

- [Stage 0](./_shared/prerequisites.md)：调用者、目标、只读探测与变更边界。
- [工具](./_shared/tool.md)：单文件命令、分发、维护者构建与验证。
- [DTS](./_shared/dts.md)：通用 PostgreSQL DTS 文档流程，可选且不自动执行。
- [CP1–CP4](./_shared/acceptance.md)：双边证据、七态台账与清理。
- [Supabase 后端矩阵](./supabase/index.md#target-backend-compatibility-matrix)：V1/V2 与 Auth 的能力需按实际环境探测。

## 验证范围

工具有本地单元/集成测试与单文件隔离运行测试（无 node_modules、无 npm），覆盖 HTTP/Event、withSupabase、WASM 编译、数据校验和续跑。这些不证明任意目标云环境已通过迁移。

既有云端文档中的实测结论（包括 `CreateDBInstanceNetworkAccess` 双 VPC/子网接入、`ModifyDBInstanceSSLConfig` `ConnectAddress` IP SAN 切换与 `CAUrl` 全链、`pg_cron` → `tencentdb_scf_post`、V2 HTTP 函数、`cloudbase_realtime` 发布与自定义登录 Ticket）只适用于其记录的后端/实例条件；每次迁移都须重做 Stage 0 与 CP1–CP4（含 DTS 中断补迁后的全库序列 `setval` 对齐核查）。Storage/TUS、DTS、OAuth、VPC、扩展重启、云端部署与浏览器流程不得仅凭文档或本地测试标记 match。未知用 unknown，人工事项用 manual。
