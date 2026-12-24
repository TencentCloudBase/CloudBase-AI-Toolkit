# 入参契约统一为 source/target 标准结构，通道由入参可用性自动推导

配置文件与 CLI 统一切换为新契约：`source` 为 `apiUrl`、`serviceRoleKey`、可选 `databaseUrl`、`functionsDir`；`target` 为 `envId`、`region`、可选 `databaseUrl` 与认证方式（CLI 登录态 / API Key / 腾讯云 AK/SK）。解析优先级为 CLI 参数 > 环境变量 > YAML；旧的 `target.mode` 字段移除。schema 与数据通道不再手填，按有哪些入参自动推导：源和目标都有数据库连接串时优先直连执行 DDL 与 COPY（或按配置走 DTS）；只有目标认证时 schema 降级为 CloudBase 官方 PG migration API，再降到 `ExecutePGSQL`；缺少数据库连接串导致不可执行的模块记为 skipped 并写明原因。
