# Migration Guides Index

One directory per migration source (`<source>/index.md` + focused `<topic>.md` files). Cross-source preflight and acceptance pointers live in `_shared/`.

This index follows the status-tiering and 5-section topic conventions defined in [`../../cloud-api-operations/references/recipes/README.md`](../../cloud-api-operations/references/recipes/README.md) (without recipe numbering, because migration guides are organized by source rather than control-plane recipe sequence). Value-level `（实测）` annotations MAY appear on single parameters or verdicts only — never on entire sections or tables.

## Supported Sources

| Source | Entry | Status |
| --- | --- | --- |
| Supabase | [supabase/index.md](./supabase/index.md) | 🟡 部分实证（2026-12-21）：**已实证**——`pg_dump --column-inserts` + 清洗（`\restrict`/`OWNER TO`）→ `applyMigration` / `tcb/ExecutePGSql` 与按角色 RLS 回读；`tcb/CreateApiKey`（显式 `EnvId`）与 `tencentdb_scf` 凭证写入；`tcb/CreateFunction` / `UpdateFunctionCode`（V2 `Nodejs24.11` HTTP `scf_bootstrap`+9000）与单头 `Authorization: Bearer` 200；硬盘版（`PHYSICAL_LOCAL_SSD`）`postgres/ModifyDBInstanceParameters` + `pg_cron` → `tencentdb_scf_post` → HTTP 200 及连续触发；`postgres/CreateDBInstanceNetworkAccess` 控制台/公开 API 新增同 VPC 子网网络访问与 `DescribeDBInstanceAttribute`（`network changing` → `running`）回读；`cloudbase_realtime` 幂等发布 + `cloudbase_realtime_admin` 授权 + RLS 回读；`/auth/v1/signin/custom`（`<private_key_id>/@@/<JWT>`）换票 200。**未实跑（按文档核对谨慎使用）**——`auth.users` 导出 → `admin.auth.admin.createUser` 原密码登录验证；`storage.download`/`upload` 迁移与 `storage.objects` Policy 端到端；V2 `tcb/UpdateFunctionConfiguration` 写 `Environment.Variables.CLOUDBASE_APIKEY` 回读与无停机轮换换池；`ValueFrom`/`FieldRef` Secret 引用；第三方 OAuth/SSO 重配与 `linkIdentity`；网关修复 `X-Supabase-Api-Version` 后的浏览器 `@supabase/supabase-js` 回归；CloudRun `VpcConf` 直连 5432 端到端恢复；DTS 大库迁移（范围外）。 |

## Shared Pointers

- [Preflight (`_shared/prerequisites.md`)](./_shared/prerequisites.md)
- [Acceptance (`_shared/acceptance.md`)](./_shared/acceptance.md)
