# 入参契约与通道推导

## 1. 配置结构

```yaml
id: unit-001
source:
  provider: supabase                    # 源提供商，缺省即 supabase（可用 --source-provider 覆盖）
  apiUrl: http://127.0.0.1:54321        # 必填，或 SUPABASE_URL / --source-api-url
  serviceRoleKeyEnv: SUPABASE_SERVICE_ROLE_KEY  # 必填，或 serviceRoleKey / SUPABASE_SERVICE_ROLE_KEY / --source-service-role-key
  databaseUrlEnv: SUPABASE_DB_URL       # 可选：结构自省 / 直连搬运 / 校验 / DTS
  functionsDir: ./supabase/functions    # 可选；启用 functions 模块时必填，或 SUPABASE_FUNCTIONS_DIR
target:
  envId: your-env-id                    # 必填，或 CLOUDBASE_ENV_ID / TCB_ENV_ID / --target-env-id
  region: ap-shanghai                   # 必填，或 CLOUDBASE_REGION / TCB_REGION / --target-region
  databaseUrlEnv: CLOUDBASE_DATABASE_URL # 可选；缺失时 schema 走官方 migration API，data/auth/realtime/cron 走 SQL API（需 AK/SK）
  gatewayUrl: ""                        # 可选（国际站必填，或 CLOUDBASE_GATEWAY_URL）；缺省国内站 https://<envId>.api.intl.tcloudbasegateway.com
  auth:
    apiKeyEnv: CLOUDBASE_API_KEY        # 启用 storage 模块必填（或 CLOUDBASE_API_KEY / --target-api-key）；缺省时默认全模块迁移跳过 storage，显式 --modules storage 会失败退出
    secretIdEnv: TENCENTCLOUD_SECRET_ID
    secretKeyEnv: TENCENTCLOUD_SECRET_KEY
    cli: false                          # 是否允许复用 CloudBase CLI 登录态
preflight:
  checkSourceApi: true                  # false 时跳过 /auth/v1/admin/users 探测（如本地模拟源库）
modules:
  schema:
    enabled: true
    includeSchemas: []                  # 可选白名单
    excludeSchemas: []                  # 可选黑名单
    includeTables: []
    excludeTables: []
  data:
    enabled: true
    transport: copy                     # 默认 copy；可选 dts（DTS 文档流程，工具跳过搬运）
    concurrency: 4
    chunkRows: 50000
    fastLoad: true
    snapshot: true
    includeTables: []
    excludeTables: []
  auth:
    enabled: true
    passwordHash: auto                  # auto：保留 bcrypt，其它置空；reset：全部置空
    includeAnonymous: true
  storage:
    enabled: true
    includeBuckets: []                  # 可选 Bucket 白名单
    excludeBuckets: []                  # 可选 Bucket 黑名单
    concurrency: 4
    tusThresholdBytes: 200000000        # 超过该字节数或未知长度流切 TUS 可续传上传（默认 200 MB）
    tusChunkBytes: 6291456              # TUS 分片大小（默认 6 MiB）
    gatewayUrl: ""                      # 可选，覆盖目标网关域名；优先级：storage.gatewayUrl → target.gatewayUrl / CLOUDBASE_GATEWAY_URL → functions.gatewayUrl → 国内站 https://<envId>.api.intl.tcloudbasegateway.com（国际站必须显式配置）
    upsert: true                        # 默认 true，覆盖已存在同名对象
  realtime:
    enabled: true
    publication: cloudbase_realtime     # 示例；须先核对目标实际 publication，工具缺省沿用源端
  cron:
    enabled: true
    outputPath: ./out/cron-jobs.sql     # 可选，默认与 report 同目录的 cron-jobs.sql
  functions:
    enabled: true
    outDir: ./out/functions
    type: http                          # 默认 HTTP；纯 JSON 场景可显式 event
    entry: http-api                     # 默认 /v1/functions/<name>；显式 gateway-route / both 才创建 HTTP 网关路由
    opa: prompt                         # prompt（默认，生成 out/functions/opa-policy.rego）/ auto（写入 authz.user.rego）/ off
    deploy: false                       # true 且提供 AK/SK 时自动部署云函数
    deployCommand: ""                   # 可选，自定义部署命令（优先于内置部署）
    gatewayUrl: ""                      # 可选，数据面网关基础地址；国际站填 https://<envId>.api.intl.tcloudbasegateway.com（默认国内站）
    env: {}                             # 可选，注入云函数的额外环境变量
    adapters: []                        # 全局按需适配器模块
    functionAdapters: {}                # 按函数名追加适配器
    aliases: {}                         # 模块别名：平台专有模块 -> 本地适配模块
state:
  path: ./out/state.sqlite
report:
  path: ./out/report.json
```

### 源提供商与扩展

`source.provider` 指定源提供商；核心只读取该字段，其余 `source` 字段交给对应 provider 自己解析和校验，不同 provider 的入参字段不要求一致，可自由扩展。当前内置 provider：`supabase`。新增 provider 在工具 `src/providers/` 实现 `SourceProvider` 并注册。

### 路径与环境变量

- 解析优先级按字段区分，**CLI 参数始终最高**：
  - 显式 YAML 字面值优先于环境变量回退：`source.apiUrl` / `source.serviceRoleKey` / `target.envId` / `target.region` 一旦写成字面值，会覆盖对应 `*Env` 与默认环境变量（`SUPABASE_URL`、`CLOUDBASE_ENV_ID` / `TCB_ENV_ID`、`CLOUDBASE_REGION` / `TCB_REGION`）。若希望环境变量生效，请注释或省略这些字面值。
  - `databaseUrlEnv` 优先于同侧的 `databaseUrl`（源端与目标端皆然）：`CLI > databaseUrlEnv > databaseUrl > 默认环境变量`（源端 `SUPABASE_DB_URL`；目标端 `CLOUDBASE_DATABASE_URL` / `TCB_DATABASE_URL`）。
- `*Env` 字段：若同名环境变量存在则取其值；否则若字面值不是 `^[A-Z][A-Z0-9_]*$`（即不像纯大写环境变量名），按字面值使用（兼容直接填连接串/AKID）。
- 相对路径按配置文件所在目录解析。
- `preflight.checkSourceApi` 默认 true；环境变量 `MIGRATION_SKIP_SOURCE_API_CHECK=1` 可跳过源端 API 探测。
- **PG SSL 校验模式（`sslmode` / `PGSSLMODE`、`sslrootcert` / `PGSSLROOTCERT`）**：
  - 未指定 / `disable`：不启用 TLS；
  - `prefer` / `require`：仅加密传输、**不校验证书**（libpq 语义）；
  - `verify-ca`：严格校验 CA 证书链、跳过主机名/IP 校验；
  - `verify-full`：严格校验 CA 证书链 + 主机名/IP 校验；
  - 私有 CA（如 CloudBase PG，从 `DescribeDBInstanceSSLConfig.CAUrl` 下载 `ca.pem`）需通过连接串 `sslrootcert=<path>` 或 `PGSSLROOTCERT` 提供；CA 文件缺失、拼错 `sslmode` 或验签失败均直接抛错，**绝不静默降级**。

### 源端密钥形态

`serviceRoleKey` 兼容两种，不解析内容、原样透传 `apikey` 与 `Authorization: Bearer`：

- legacy JWT `service_role` key
- 新版 `sb_secret_...` key

预检用 `GET <apiUrl>/auth/v1/admin/users?per_page=1` 探测：200 通过，401/403 报凭据无效/权限不足。

### 目标端认证优先级

`apiKey` > `aksk`（secretId + secretKey 必须成对） > `cli`（检测 `~/.config/cloudbase/credentials.json` / `~/.cloudbase/credentials.json` / `~/.tcb/credentials.json`，可用 `CLOUDBASE_CLI_LOGGED_IN=1|0` 覆盖） > `none`。

CLI 登录态这里只是检测，不会自动读取并复用 CLI 密钥；API Key 也不能替代腾讯云控制面的 AK/SK。明确提供直连或 AK/SK 后才能执行相应工具模块。源码维护位置见 [工具说明](../_shared/tool.md)。

## 2. 通道推导（由入参自动决定）

操作平面、只读/写入规则与凭据矩阵以 [操作方式规范](../_shared/channels.md) 为准；本节只说明入参如何决定模块通道。

- 模块的可用性与通道由 `deriveCapabilities` 按 `source`/`target` 入参推导：目标有直连用 `target-db`；无直连且认证为 AK/SK 时 schema 走 migration API（`target-cloud-api`），其余数据库模块走 `ExecutePGSQL` 小数据量兜底；仅 API Key / CLI 时数据库模块不可执行并写明原因。
- `storage` 模块默认启用，执行时**必填** `source.apiUrl`、`source.serviceRoleKey` 与目标端 API Key（`CLOUDBASE_API_KEY` / `--target-api-key` / `target.auth.apiKeyEnv`），走 `storage-api` 通道写入 `target-storage-api`，不依赖源/目标数据库连接串或 AK/SK；未提供目标 API Key 时，默认全模块迁移会在报告中标为 `skipped`，而显式指定 `--modules storage` 会使该模块失败并以非零状态退出，务必在运行前注入 `CLOUDBASE_API_KEY`。
- **Storage 网关地址优先级**：`modules.storage.gatewayUrl` → `target.gatewayUrl` / `target.gatewayUrlEnv` / `CLOUDBASE_GATEWAY_URL` → `modules.functions.gatewayUrl` → 国内站默认 `https://<envId>.api.intl.tcloudbasegateway.com`。**国际站环境必须显式配置网关地址**（如 `https://<envId>.api.intl.tcloudbasegateway.com`），否则会请求国内站域名。
- 源端不降级：缺少 `source.databaseUrl` 时 schema/data/auth/realtime/cron 不可执行；storage 只需 `source.apiUrl` + `source.serviceRoleKey`；functions 只需 `source.functionsDir`。
- 目标直连在迁移时失败且认证为 AK/SK 会自动降级到 `target-cloud-api` 并写 gap；`plan`/`inventory` 输出 `preflight.capabilities`、`preflight.authMethod` 与 `planes`（各模块读/写平面）。

## 3. CLI

```bash
node "$SKILL_DIR/scripts/cloudbase-migrate.mjs" <inventory|plan|migrate|resume|verify|report> [options]
```

| 选项 | 说明 |
|---|---|
| `--config <path>` | 单个迁移单元 YAML（不传时仅用参数/环境变量） |
| `--manifest <path>` | 批量清单 `units: [{ id, config }]` |
| `--modules <a,b>` | 限定模块：`schema,data,auth,storage,realtime,cron,functions` |
| `--source-provider <name>` | 指定源提供商（缺省 `supabase`） |
| `--source-api-url` / `--source-service-role-key` / `--source-db-url` / `--source-functions-dir` | 覆盖源端（supabase provider） |
| `--target-env-id` / `--target-region` / `--target-db-url` / `--target-api-key` / `--secret-id` / `--secret-key` | 覆盖目标端 |
| `--fail-fast` | 遇错即停 |
| `--force` | 忽略状态库重做已成功对象 |
| `--out <path>` | inventory/plan/report 输出 |
| `--json` | report 输出 JSON |

常用环境变量：`SUPABASE_URL`、`SUPABASE_SERVICE_ROLE_KEY`、`SUPABASE_DB_URL`、`SUPABASE_FUNCTIONS_DIR`、`CLOUDBASE_ENV_ID`、`CLOUDBASE_REGION`、`CLOUDBASE_DATABASE_URL`、`CLOUDBASE_GATEWAY_URL`、`CLOUDBASE_API_KEY`、`TENCENTCLOUD_SECRET_ID`、`TENCENTCLOUD_SECRET_KEY`（以及 `TCB_*` 别名）。
