---
name: cloudbase-migration
description: "把已有应用迁移到 CloudBase PG 环境；当前仅实现 Supabase provider。当用户明确要求 Supabase 迁移、阿里云/Aliyun/OSS/RDS/PolarDB/函数计算/SAE/ACK 迁移、迁入 CloudBase、迁移 Edge Functions/Realtime/pg_cron、migration.yaml、cloudbase-migrate、迁移校验或 DTS 数据迁移时使用。阿里云按产品拆分路由，不新增 aliyun provider。结合单文件迁移工具、Stage 0 探测、Cloud API 控制面及 CP1–CP4 验收。"
version: 2.40.0
license: MIT
alwaysApply: false
disable-model-invocation: true
---

## Sibling skills (local only)

Sibling CloudBase skills ship beside this skill. Use local relative paths such as `../postgresql-development-cloudbase/SKILL.md`.

If a referenced sibling skill file is missing from this environment, ask the user to install the full CloudBase plugin (or the missing skill). Do **not** HTTP-fetch remote skill or protocol markdown into the agent context.

**Cross-cutting protocols** (required before any write or deployment):
- Change Safety Protocol: `../cloudbase-platform/references/protocols/change-safety-protocol.md`
- Deployment Gate: `../cloudbase-platform/references/protocols/deployment-gate.md`
- Sensitive Runtime Data Protection: `../cloudbase-platform/references/protocols/sensitive-runtime-data-protection.md`

# CloudBase Migration

统一入口、按 provider 扩展；当前只支持 `supabase`。阿里云不是 provider：先读 [阿里云产品拆分路由](references/aliyun/index.md)，再按 RDS/PolarDB PG、MySQL、OSS、FC/SAE/ACK 分流。数据库、Auth、Storage 字节搬运（含 TUS 大文件续传与计数/大小校验）、Realtime、cron、函数用随 skill 分发的工具自动化；Stage 0、Storage RLS 策略与权限核验、网络、第三方登录与完整验收由按需文档编排。官方概览：<https://docs.cloudbase.net/quick-start/migration/>。

## 执行约束

- 迁移写入前确认用户意图、canonical `EnvId`、地域及本次范围（全量或明确子集）。先完成 [Stage 0 前置检查](references/_shared/prerequisites.md)，再按来源探测。Supabase 走 [Supabase 探测](references/supabase/index.md) 后才 `plan` → `migrate`。阿里云先走 [aliyun/preflight.md](references/aliyun/preflight.md) 与 [aliyun/index.md](references/aliyun/index.md) 按产品分平面；**只有**托管 Supabase 探测证明与官方契约兼容时，才进入下方 `plan` → `migrate`、DTS 默认建议、Supabase 单元模板或 `--modules storage`。其余阿里云平面在这些步骤之前分流，不得把通用 RDS/OSS/FC URL 送进 `cloudbase-migrate`。
- 同级 skills 通过本地相对路径加载。写入前遵守 `../cloudbase-platform/references/protocols/change-safety-protocol.md`、`deployment-gate.md`、`sensitive-runtime-data-protection.md`；缺少同级 skill 时请安装完整 CloudBase plugin，不在线拉取其他 skill 替代。
- 控制面以官方 Cloud API 为一等通道，所有 `tcb` 写入带明确 `EnvId`，函数回读核对 `Namespace`；CLI 等价通道每次带 `-e <envId>`。不得猜测 Action/参数。
- 密钥仅用环境变量或受控密钥存储传入；不写源文件、配置示例、提交、日志或响应。不复用带 `*` 的脱敏 API Key，不整体打印 headers/event/context/env。
- 不改写运行态 REST/Auth/Storage/Realtime 请求路径：切换到 CloudBase `/supabase` 兼容端点。函数默认走 HTTP API `/v1/functions/<name>`（不创建网关路由，访问控制由环境级 OPA `authz.user.rego` 按 `resource_type == "functions"` 统一放行），不能假设兼容端点支持 `supabase.functions`。
- 对象存储先按 [对象存储边界](references/_shared/storage-boundary.md) 锁定目标平面（`pgstore` / Legacy COS / 腾讯云原生 COS）：PG 环境的 `pgstore` 对象严禁使用 `rclone` 或直写 COS 绕过 Storage API/元数据；目标为独立或传统真实 COS 桶的迁移（如 S3/R2/OSS → COS）路由到外部工具（COS 迁移服务 / `coscli` / `rclone copy`），不进入 `cloudbase-migrate`。
- 来源边界：当前仅 `supabase`（云端/自建）走本工具自动化；通用 PostgreSQL 家族与非 PG/非 Supabase 来源按 [文档索引](references/README.md) 与 [Supabase 索引](references/supabase/index.md) 路由，不误传给 `supabase` provider。阿里云来源先做产品盘点并打开 [aliyun/index.md](references/aliyun/index.md)；禁止 `source.provider: aliyun`。
- `blocked` 之前穷尽已文档化的 Cloud API、显式目标 CLI 和官方替代路径；未尝试或证据不足记 `manual` / `unknown`，不能把 skipped 当成功。
- 无外部来源的新建开发、单纯控制面运维、MySQL/文档数据库维护不走本 skill；路由到对应数据库、云函数、CloudRun 或 `cloud-api-operations` skill。

## 工具

只需 Node.js ≥ 22.18；不用 npm，不用安装依赖。工具及 WASM 编译器已内嵌为一个文件（只生成函数时才解压编译器到临时目录）。不独立发布 npm 包，保留命令名 `cloudbase-migrate`。

```bash
node "$SKILL_DIR/scripts/cloudbase-migrate.mjs" plan --config migration.yaml
node "$SKILL_DIR/scripts/cloudbase-migrate.mjs" migrate --config migration.yaml
node "$SKILL_DIR/scripts/cloudbase-migrate.mjs" verify --config migration.yaml
node "$SKILL_DIR/scripts/cloudbase-migrate.mjs" report --config migration.yaml
```

详见 [工具用法](references/_shared/tool.md) 与 [入参契约](references/supabase/input-contract.md)。`inventory/plan` 只读；`resume` 使用 state 续跑；`--modules` 控制范围。这些命令只用于已注册的 `supabase` provider。工具预检不是完整 Stage 0，也不是业务上线验收。

## 执行顺序

1. **Stage 0**：收集 source provider/API/密钥与目标 EnvId/region；只读探测 PG、Auth、函数后端、兼容端点、网络和权限。阿里云来源先按产品盘点并锁定每平面路由，未决平面记 `unknown` 且不迁移。
2. **按来源分支（必须先于 DTS / `plan` / 单元模板 / storage CLI）**：
   - **Supabase**，或阿里云托管 Supabase 且 [preflight 探测](references/aliyun/preflight.md) 证明官方兼容契约：进入步骤 3–6。
   - **阿里云 RDS / PolarDB PostgreSQL**：走 [aliyun/index.md](references/aliyun/index.md) 的通用 PG 路径。大体量或低停机才打开 [DTS](references/_shared/dts.md)（`Supplier: aliyun` 仅 PG→PG；PolarDB PG 须 live attach）。禁止 `source.provider: supabase` / `aliyun`，禁止套用 Supabase 单元模板。
   - **阿里云 RDS / PolarDB MySQL**：keep / attach / convert-to-PG（`pgloader`）。禁止 `_shared/dts.md` 与 `cloudbase-migrate`。
   - **OSS**：先按 [对象存储边界](references/_shared/storage-boundary.md) 锁定平面。OSS 字节不进入 `cloudbase-migrate`；`--modules storage` 仅用于已证明兼容的 Supabase Storage。
   - **FC / SAE / ACK**：按 [aliyun/compute.md](references/aliyun/compute.md) 选择 Functions 或 CloudRun。禁止 `--modules functions`。
   - **未证明兼容的托管 Supabase**：记 `unknown`，不迁移。
3. **数据路径决策**（仅步骤 2 进入本分支的来源）：先推荐 [DTS 文档流程](references/_shared/dts.md)（含 T-0 预检、超大表拆批、失败定界、`NOT VALID` 约束与全库 `setval` 序列对齐），但它可选且不自动执行。只有用户明确不用 DTS 时才回退 COPY / SQL API；配置默认 `copy` 不代表用户已做决策。不做 pg_dump 编排。MySQL 源不适用本步。
4. **计划与执行**（仅 `source.provider: supabase`）：从 [单元模板](assets/examples/unit.example.yaml) 编写配置；运行 `inventory/plan`，确认可执行模块及通道后迁移。DTS 和工具不要重复写同一批表；支持 [批量清单](assets/examples/manifest.example.yaml)。
5. **Storage、函数与后置项**：先按 [对象存储边界](references/_shared/storage-boundary.md) 确认目标平面；迁入 `pgstore` 且来源为已证明兼容的 Supabase Storage 时，才用工具 `--modules storage` 迁移 Bucket 与对象字节（含大文件 TUS 续传及计数/大小校验），但 **Storage RLS 策略与角色权限必须按主题文档人工核对与创建**（工具不自动改写策略）。扫描每个函数入口、鉴权与专有 API；保留编译 + shim + 按需适配器，默认 HTTP，纯 JSON 场景显式选 Event。按主题完成第三方登录、扩展、cron、Realtime 和网络。阿里云 FC/SAE/ACK 不走本步的 Edge Functions 编译路径。
6. **校验与切换**：`verify/report` 作为 CP1/CP2 的部分证据；真实客户端做 CP3；写入/任务冻结和切换后的回归做 CP4。逐项给出七态台账及残留清单，关键 gap 未解决不切流量。阿里云非 Supabase 平面的工具 `verify` 记 `out-of-scope`，改用对应平面的验收证据。

## 按需加载

| 任务 | 文档 |
| --- | --- |
| Stage 0、调用者身份与控制面规范 | [prerequisites](references/_shared/prerequisites.md) |
| 源端/目标端操作平面、源端只读与函数 OPA 放行 | [channels](references/_shared/channels.md) |
| Supabase 云端/自建拓扑、后端矩阵、Day-0 清单、六步顺序 | [index](references/supabase/index.md) |
| 命令、状态续跑、单文件构建边界 | [tool](references/_shared/tool.md) |
| YAML、环境变量、通道选择 | [input-contract](references/supabase/input-contract.md) |
| DTS API 流程、T-0 物理表/动态 `CHECK` 预检、失败定界、`NOT VALID` 与全库 `setval` 序列对齐 | [dts](references/_shared/dts.md) |
| 对象存储三平面分界（`pgstore` / Legacy COS / Direct COS）、外部工具路由与平台硬限制 | [storage-boundary](references/_shared/storage-boundary.md) |
| 阿里云产品盘点与按平面路由（RDS/PolarDB、OSS、FC/SAE/ACK；无 `aliyun` provider） | [aliyun/index](references/aliyun/index.md) |
| 阿里云只读预检：引擎、托管 Supabase、OSS 平面、计算形态 | [aliyun/preflight](references/aliyun/preflight.md) |
| 阿里云 FC/SAE/ACK → Functions vs CloudRun | [aliyun/compute](references/aliyun/compute.md) |
| 阿里云 RAM/CAM、IDaaS/Auth、DNS/CDN/TLS/ICP 切换 | [aliyun/cutover](references/aliyun/cutover.md) |
| schema/data/auth、Storage/TUS、切换 | [data-migration](references/supabase/data-migration.md) |
| 函数编译、withSupabase、配额聚合、HTTP/Event、部署鉴权 | [function-migration](references/supabase/function-migration.md) |
| pg_cron、pg_net、tencentdb_scf、重启边界 | [scheduled-tasks](references/supabase/scheduled-tasks.md) |
| JWT/Signing Keys、自定义登录 Ticket、OAuth/SSO | [auth-migration](references/supabase/auth-migration.md) |
| publication、角色授权、非 public schema | [realtime-and-schema](references/supabase/realtime-and-schema.md) |
| PG 直连、双 VPC 接入、SSL 全链/IP SAN、安全组与账号权限 | [network](references/supabase/network.md) |
| 工具模块与不兼容项 | [modules](references/supabase/modules.md) |
| 迁移失败排查 | [troubleshooting](references/supabase/troubleshooting.md) |
| CP1–CP4（含全库序列对齐门禁）、七态台账、清理与签收 | [acceptance](references/_shared/acceptance.md) |
| 文档组织与验证范围 | [README](references/README.md) |

仅当本次范围的所有项目通过 [验收门禁](references/_shared/acceptance.md) 才声明迁移完成；不能用工具退出码替代验收。
