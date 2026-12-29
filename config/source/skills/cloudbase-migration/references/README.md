# Migration Guides Index

每个自动化 provider 使用 `<provider>/index.md` 和按主题拆分的文档；共用前置检查、DTS、工具使用、验收放 `_shared/`。当前只实现 [Supabase](supabase/index.md)。阿里云是按产品拆分的薄路由，见 [aliyun/index.md](./aliyun/index.md)，不是 `cloudbase-migrate` provider。

- [Stage 0](./_shared/prerequisites.md)：调用者、目标、只读探测与变更边界。
- [工具](./_shared/tool.md)：单文件命令、分发、维护者构建与验证。
- [DTS](./_shared/dts.md)：通用 PostgreSQL DTS 文档流程，可选且不自动执行。
- [对象存储边界](./_shared/storage-boundary.md)：`pgstore` / Legacy COS / 腾讯云原生 COS 三平面分界、外部工具路由与平台硬限制唯一真源。
- [阿里云路由](./aliyun/index.md)：按 RDS/PolarDB、MySQL、OSS、FC/SAE/ACK 拆分；无 `source.provider: aliyun`。
- [CP1–CP4](./_shared/acceptance.md)：双边证据、七态台账与清理。
- [Supabase 后端矩阵](./supabase/index.md#target-backend-compatibility-matrix)：V1/V2 与 Auth 的能力需按实际环境探测。

## 来源分类与路由边界（P0 / P1 / P2）

不要把通用数据库或其他平台的迁移文档混同为已实现的 `cloudbase-migrate` provider，也不要把上游 "Migrate to Supabase" 文档步骤当作 CloudBase 目标步骤：

| 分级 | 典型来源 | 当前处理方式与路由 |
| --- | --- | --- |
| **P0（已自动化实现）** | **Supabase（Hosted Cloud / Self-Hosted）** | 使用本 skill 与 `cloudbase-migrate`（`source.provider: supabase`），见 [Supabase 索引](./supabase/index.md) |
| **P1（延后：通用 PG 家族）** | `Postgres`、`Neon`、`Vercel Postgres`、`Amazon RDS`（PostgreSQL）、`Heroku`（Postgres）、`Render`（Postgres）、阿里云 `RDS`/`PolarDB` PostgreSQL | 暂未实现独立 `cloudbase-migrate` provider，**不得**传入 `supabase` provider；数据库走 [DTS 文档流程](./_shared/dts.md)，伴随对象存储按 [对象存储边界](./_shared/storage-boundary.md) 分流。阿里云整栈先走 [aliyun/index.md](./aliyun/index.md) |
| **P1 路由（非 provider）** | 阿里云 OSS、RDS/PolarDB MySQL、函数计算 / SAE / ACK、托管 Supabase | 按 [aliyun/index.md](./aliyun/index.md) 拆平面：OSS → [对象存储边界](./_shared/storage-boundary.md)；MySQL → keep / attach / convert-to-PG；计算 → Cloud Functions / CloudRun；托管 Supabase 先探测 |
| **P2 / 超出 P0 范围** | `Auth0`、`Firebase Auth`、`Firestore Data`、`Firebase Storage`、`MySQL`、`Microsoft SQL Server`、`InstantDB`（以及纯对象存储来源 S3 / R2 / OSS / Vercel Blob） | 不走 `supabase` provider；对象存储按 [对象存储边界](./_shared/storage-boundary.md) 分流，其余评估对应目标能力 skill（如 `auth-tool-cloudbase`、`cloudbase-document-database-web-sdk`、`postgresql-development-cloudbase`、`cloud-api-operations`）。阿里云 MySQL/OSS 仍先经 [aliyun/index.md](./aliyun/index.md) |
| **非迁移类 Postgres 运维文档** | 索引优化、性能调优、备份策略、常规扩展使用 | 路由到 `../../postgresql-development-cloudbase/SKILL.md` 或 `../../postgresql-best-practices-cloudbase/SKILL.md` |

## 验证范围

工具有本地单元/集成测试与单文件隔离运行测试（无 node_modules、无 npm），覆盖 HTTP/Event、withSupabase、WASM 编译、数据校验和续跑。这些不证明任意目标云环境已通过迁移。

既有云端文档中的实测结论（包括 `CreateDBInstanceNetworkAccess` 双 VPC/子网接入、`ModifyDBInstanceSSLConfig` `ConnectAddress` IP SAN 切换与 `CAUrl` 全链、`pg_cron` → `tencentdb_scf_post`、V2 HTTP 函数、`cloudbase_realtime` 发布与自定义登录 Ticket）只适用于其记录的后端/实例条件；每次迁移都须重做 Stage 0 与 CP1–CP4（含 DTS 中断补迁后的全库序列 `setval` 对齐核查）。Storage/TUS、DTS、OAuth、VPC、扩展重启、云端部署与浏览器流程不得仅凭文档或本地测试标记 match。未知用 unknown，人工事项用 manual。
