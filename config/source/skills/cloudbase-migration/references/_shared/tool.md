# 单文件迁移工具

## 使用

Node.js ≥ 22.18（原生 TypeScript 开发模式及 SQLite 无需实验开关）；用户运行 skill 内 `scripts/cloudbase-migrate.mjs`，不需要 npm 或 node_modules。数据库驱动、YAML/TOML、Supabase JS、兼容 runtime 和 esbuild WASM 均打入同一文件。WASM 仅在函数构建时解压到进程私有临时目录，正常退出清理，不联网安装。

```bash
node "$SKILL_DIR/scripts/cloudbase-migrate.mjs" inventory --config migration.yaml
node "$SKILL_DIR/scripts/cloudbase-migrate.mjs" plan --config migration.yaml
node "$SKILL_DIR/scripts/cloudbase-migrate.mjs" migrate --config migration.yaml --modules schema,data,auth
node "$SKILL_DIR/scripts/cloudbase-migrate.mjs" resume --config migration.yaml
node "$SKILL_DIR/scripts/cloudbase-migrate.mjs" verify --config migration.yaml
node "$SKILL_DIR/scripts/cloudbase-migrate.mjs" report --config migration.yaml --out report.md
```

- 核心字段见 [入参契约](../supabase/input-contract.md)。相对路径以配置文件为基准。
- `--manifest <yaml>` 批量执行单元；每个目标使用独立的 state/report 路径。
- `--force` 重做成功对象，并非清理目标；不要删除 state 或 truncate 表来掩盖失败。
- `--fail-fast` 遇错即停。失败、跳过、gaps 都须进入验收台账，不以 `success` 字段独立签收。
- `plan` 的 preflight 检查源端 API 与模块执行条件，不会代替 Stage 0 的目标 Auth/PG/网关检查。`verify` 主要检查对象/行数/哈希/Auth/Storage Bucket 与对象计数及字节大小/Realtime/cron 元数据，不会自动完成 Storage RLS 角色权限、登录、角色隔离、浏览器和流式客户端测试。
- 工具开发保留 provider 接口；当前只注册 Supabase，没有实现其他来源。

## 操作方式

源端只读、目标端写入规则、通道/凭据矩阵与函数三级（只构建 → 内置部署 → `deployCommand`）见 [操作方式规范](./channels.md)。

## 函数边界

`modules.functions.type` 默认 `http`，生成 `index.mjs`、`package.json` 和可执行 `scf_bootstrap`，监听 9000，保留状态码、二进制和 SSE；`event` 生成 `index.main`，仅用于明确接受 JSON 进出的场景。编译支持 `Deno.serve`、默认导出、`withSupabase` 与配置式 adapters/aliases。

迁移工具本身免安装依赖，不等于替源项目获取任意依赖：用户函数的其它 npm 包仍从源项目依赖闭包解析；URL/jsr 导入需网络可达。缺失或平台专有能力记失败/container，并按主题文档处理。

函数默认入口 `http-api`（`/v1/functions/<name>`，不建网关路由），`entry: gateway-route | both` 才建路由；`opa` 配置值只有 `prompt`（默认，只生成 `out/functions/opa-policy.rego`）/ `auto`（写入 `authz.user.rego`）/ `off`；`verify` 是 CLI 子命令里的策略检查项，不是配置值。内置部署用 TC3 签名直调官方 API（避免分发原生/动态 SDK 依赖），所有 `tcb` 请求固定目标 EnvId。按目标后端选择 runtime，更新保留既有环境变量/Secret 引用；Env 总大小采用保守 8 KiB。ZipFile 超过 1.5 MiB 时给出人工部署提示，可配置 `deployCommand` 使用官方 CLI 的上传通道。`deployCommand` 是用户授权的 shell 命令，勿接受不可信来源。

## 维护与发布

唯一发布源：Toolkit 的 `config/source/skills/cloudbase-migration/`。开发源码/测试在 `config/source/tools/cloudbase-migration/`；ADR/GLOSSARY 留在开发文档，不要求运行 skill 时加载。

```bash
npm --prefix config/source/tools/cloudbase-migration ci --ignore-scripts
npm --prefix config/source/tools/cloudbase-migration run build
npm --prefix config/source/tools/cloudbase-migration run typecheck
npm --prefix config/source/tools/cloudbase-migration test
npm --prefix config/source/tools/cloudbase-migration run check:bundle
```

这些是维护者命令，不是 skill 使用者安装步骤。产物提交到 skill 的 `scripts/`，各渠道直接复制，不打包 node_modules 或开发源码。`check:bundle` 逐字节检查源码与发布物一致；隔离测试只复制单文件，PATH 仅有 Node，验证无 npm、无项目依赖时编译并运行 HTTP/withSupabase。

本地工作区入口可用相对软链指向发布源；其他 IDE 的 skills 目录继续指向 `.agents/skills`，不再保留第二份实现。
