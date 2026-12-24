# 目标端入参以标准 CloudBase 环境的 envId 与 region 为核心

目标端按标准 CloudBase PG 模式环境描述：`envId`、`region` 为必填核心项；认证信息为可选，支持 CloudBase CLI 登录态、API Key、腾讯云 AK/SK 三种方式，按可用性自动解析（显式配置优先，其次 CLI 登录态，再次 API Key，再次 AK/SK）。`databaseUrl` 不是环境标识的必填项，但数据直连搬运与逐表校验需要它，缺失时数据模块只能走 DTS 通道、校验能力受限，需在 plan 阶段显式提示；目标环境本身由平台/人工预先创建，工具只做连通性与权限预检。

**Consequences**：标准的 `envId + region` 即可完成控制面操作（如官方 PG migration API、后续函数部署）；数据面和校验按是否提供连接串切换能力，并在迁移报告中如实标注。
