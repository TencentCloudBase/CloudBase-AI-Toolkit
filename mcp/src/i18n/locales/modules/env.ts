import { defineModule } from "../types.js";

export const env = defineModule(
  {
    // ---- 工具级 meta（description/title 由 server.ts 注册包装层按词典 key 解析）----
    authTitle: "CloudBase 开发阶段登录与环境",
    authDescription:
      "CloudBase（腾讯云开发）开发阶段登录与环境绑定。不确定该从哪开始？先调一次 auth(status)（只读、不用参数），确认登录态和当前环境。登录后即可访问云资源；环境(env)是云函数、数据库、静态托管等资源的隔离单元，绑定环境后其他 MCP 工具才能操作该环境。还没有环境时：国内站新用户可以免费开通一个体验环境，开通后再用 set_env 绑定。支持：查询状态、发起登录、API Key登录、绑定环境(set_env)、退出登录。auth(status) 会返回 credential_scope（account=账号级 / single_env=环境级 API Key）与当前 region；环境级 API Key 只能看到绑定的 envId，查不到其他地域环境是权限边界而非环境不存在。可选 site/region/lang 参数：site=站点(domestic/intl)，region=地域，lang=输出语言(zh/en)。",
    queryTitle: "CloudBase 环境查询",
    queryDescription:
      "查询 CloudBase 环境相关信息，支持查询环境列表、指定环境详情、安全域名、资源用量与监控指标。action=list 只返回摘要（即使传入 envId），不含完整资源明细与 expiry。环境级凭证（API Key / 托管授权 token）只能看到绑定的 envId，返回 credential_scope=single_env，此时 region 不参与查询会在 ignored_params 中如实说明（AppliedFilters.region 为 null），不要误判为环境不存在或地域过滤失效。如需查询某个已知 EnvId 对应环境的详细信息（包括资源字段和计费信息），必须使用 action=info 并传入目标环境的 envId 参数。action=info 会在可用时补充 BillingInfo（如 ExpireTime、PayMode、IsAutoRenew 等计费字段）。\n\n📊 action=usage 对齐 tcb env usage/info：透传 Manager SDK describeEnvAccountCircle + describeCreditsUsageDetail，返回计费周期和服务端提供的资源点用量。envId 必填；type 仅用于本地筛选展示，省略则展示全部模块；未传 startDate/endDate 时自动使用当前计费周期。\n\n📈 action=metrics 查询环境/网关 QPS、云函数调用与错误、数据库 CPU/内存/磁盘、云托管 CPU/QPS 等时序（云开发自带监控，不是云监控 GetMonitorData）。云托管 Tke* 指标必须传服务名 resourceID。禁止用 callCloudApi 猜测监控 Action。\n\n🔍 action=info 还会派生三个用于后端选型的字段（PG 环境另附实例形态）：\n- `EnvInfo.RuntimeMode`：'postgresql' 或 'nosql'，表示新业务建议默认使用的后端（PG 已开通时为 postgresql，否则为 nosql）。\n- `EnvInfo.RuntimeBackends`：`{postgresql, nosql, mysql}` 三个布尔值，描述当前环境实际并存的后端。\n- `EnvInfo.RuntimeModeHints`：每个后端对应的 API/工具/skill 提示。\n- `EnvInfo.FunctionBackend` / `EnvInfo.FunctionRuntimes`：当前环境云函数底座（`'function_v2'` 或 `'scf'`）及该底座支持的运行时版本与规格（`function_v2` 当前仅支持 `Nodejs24.11`，默认 `memorySize=1024`）。\n- `EnvInfo.PostgreSQL[].TenantType`：PG 实例形态 —— `SHARED`（仅支持 SDK / 网关访问）或 `DEDICATED`（有私网 host / TCP 直连）。\n- `EnvInfo.auth`：认证代际，取值 `auth_v2` / `auth_v3` / `auth_v4` / `unknown`，只来自 SDK `deriveEnvCapabilities().Auth.Version`。\n\n🌐 action=info 还返回默认静态域名的路由状态 `StaticStorages[].staticDomainRouteEnabled` 与 `EnvInfo.staticDomainRouteEnabled`（与 queryHosting websiteConfig 同源）；`StaticStorages[].StaticDomain` 仍是名义域名。`false` 表示默认静态域名根路由已禁用（访问会返回 GATEWAY_ROUTE_DISABLED），勿把名义域名当成可达 URL。\n\nAI 在写业务/权限/存储代码前必须先看这三项：PG 模式下新业务推荐 `app.rdb()` + RLS（`managePgDatabase action=execute` 跑 `CREATE POLICY`）+ pgstore；已存在的 NoSQL 集合 / 旧 storage / `managePermissions(resourceType=\"noSqlDatabase\")` 在普通 PG 环境下仍然有效。**例外（pgdoc）**：当文档型数据库请求由 PostgreSQL 承载、客户端 SDK 调用保持不变时，集合的 CUSTOM 安全规则不生效，只能用四种基础权限或把校验放到云函数；此时不要把已有文档型代码改写成 `app.rdb()`，也不要假设数据会自动搬迁。`RuntimeBackends` 只列环境里有哪些数据库资源，不表示文档型请求由谁承载，启用状态以使用者说明为准。真正不适用的是 MySQL 与数据模型：当 `RuntimeBackends.mysql === false` 时，`manageMysqlDatabase` / `queryMysqlDatabase` / `relational-database-mcp-cloudbase` skill 都不该使用；`manageDataModel` / `modifyDataModel` 只在传统模式下可用，PG 环境没有对应功能。",
    domainTitle: "CloudBase 环境安全域名管理（浏览器 CORS 白名单）【已废弃】",
    domainDescription: "⚠️ DEPRECATED：此工具已废弃并收编进 manageEnv，请改用 manageEnv(action=\"addSecurityDomain\") / manageEnv(action=\"removeSecurityDomain\")（入参 domains 完全一致）。本别名将在下个版本移除。\n\n管理【环境安全域名】＝浏览器跨域（CORS）白名单：控制允许哪些网页 origin（host:port）从浏览器直接调用本环境的 CloudBase 资源。只做 CORS 来源验证，不提供访问域名，不涉及 HTTPS 证书。⚠️ 与【网关自定义域名】是两套完全独立的配置，互不相干：如需给自己的域名绑定 HTTPS 访问入口（云托管 / 网关服务），那属于 manageGateway 的职责——先 queryGateway(listCustomDomains)；已有域名则 manageGateway(createRoute) 显式传 domain（无需证书）；仅首次绑定新域名才用 bindCustomDomain（需 certificateId）。不要用本工具做这件事。\n\n操作指引：（原工具名 createEnvDomain/deleteEnvDomain，为兼容旧 AI 规则可继续使用这些名称）当浏览器 Web 应用需要从本地 Vite / dev server 直接访问 CloudBase 资源时，先用 queryEnv(action=domains) 检查当前实际浏览器 origin 对应的 host:port 是否已在白名单中，再按该实际值添加。新增或删除后请每约 10 秒轮询 queryEnv(action=domains) 确认状态收敛，勿一次 sleep 满 10 分钟；多数环境数分钟内可收敛。",
    manageTitle: "CloudBase 环境管理（创建/变配/续费/安全域名）",
    manageDescription: "管理 CloudBase 环境，支持：listPackages=查询可选套餐列表，create=创建新环境（需确认），modifyPlan=变更套餐（升降配，需确认），renew=续费环境（需确认），addSecurityDomain=添加环境安全域名（浏览器 CORS 白名单，不计费、无需确认），removeSecurityDomain=删除环境安全域名（不计费、无需确认）。\n\n⚠️ 涉及费用的操作（create/modifyPlan/renew），执行前必须展示配置摘要并等待用户通过 confirm=\"yes\" 确认；安全域名操作（addSecurityDomain/removeSecurityDomain）不计费，无需 confirm。\n\nℹ️ 安全域名＝浏览器跨域（CORS）白名单，控制允许哪些网页 origin（host:port）从浏览器直接调用本环境的 CloudBase 资源，不提供访问域名、不涉及 HTTPS 证书。给自己的域名绑定 HTTPS 访问入口（云托管/网关服务）属于 manageGateway（listCustomDomains/bindCustomDomain）的职责，与本工具无关。",

    // ---- Tool input schemas ----
    "schema.auth.action": "动作：status=查询状态，start_auth=发起登录，login_by_api_key=API Key登录，set_env=绑定环境(传envId)，logout=退出登录",
    "schema.auth.authMode": "认证模式：device=设备码授权（默认，浏览器可在另一台机器完成）；web=本机浏览器回调授权，授权页可直接填 API Key，要求 agent 与浏览器在同一台机器。若当前已有账号级登录，start_auth 会直接返回 AUTH_READY 而不拉起浏览器；要用 API Key 登录，先 auth(logout, confirm=\"yes\") 再 start_auth(authMode=\"web\")。API Key 登录优先顺序：本机 web 授权页填 key（同机）> MCP 配置环境变量（无人值守）> login_by_api_key（key 会进对话，仅兜底）",
    "schema.auth.oauthEndpoint": "高级可选：自定义 device-code 登录 endpoint。配置后 oauthCustom 默认按 true 处理",
    "schema.auth.clientId": "高级可选：自定义 device-code 登录 client_id，不传则使用默认值",
    "schema.auth.oauthCustom": "高级可选：自定义 endpoint 返回格式开关。未配置 endpoint 时默认 false；配置 endpoint 后默认 true。标准 {code,result} 包装格式的端点（如国际站 tcb-api.tencentcloud.com）应显式传 false",
    "schema.auth.site": "站点：domestic=国内站，intl=国际站。环境开通在腾讯云国际站时，登录（start_auth/login_by_api_key）需显式传 intl，否则会走国内站链路、看不到国际站环境；调用级显式传入优先于 TCB_SITE 环境变量 / region 映射表 / 项目配置，影响登录端点、授权页与 API Key 换取网关",
    "schema.auth.envId": "环境ID(CloudBase 环境唯一标识)，绑定后工具将操作该环境。action=set_env 时必填；action=start_auth 时可选，授权页会预选该环境；set_env 只在本进程生效，跨会话请把 envId 写入 cloudbaserc.json",
    "schema.toolEnvId": "本次调用指定环境，优先于已绑定的环境，只对本次调用生效",
    "schema.auth.region": "地域（如 ap-shanghai / ap-guangzhou / ap-singapore）。用于 region→site 推断与 API Key 换取网关选择；显式 site 优先",
    "schema.auth.lang": "输出语言：zh=中文（默认），en=英文。覆盖实例级语言（createCloudBaseMcpServer lang 选项 / TCB_LANG / project.json）",
    "schema.auth.apiKey": "CloudBase API Key，login_by_api_key 登录时必填。生产密钥不要粘进对话：同机优先在本机 web 授权页填写（完整步骤见 authMode），无人值守走 MCP 环境变量。已有账号级登录时先 logout，否则授权页不会拉起。环境级 key 登录后只能看到绑定环境，管理面云 API 不可用",
    "schema.auth.apiKeyEnvId": "CloudBase 环境ID(EnvId)，action=login_by_api_key 时必填，用于指定 API Key 所属环境",
    "schema.auth.confirm": "action=logout 时确认操作，传 yes",
    "schema.auth.reveal": "action=get_temp_credentials 时可选。true=返回明文临时密钥；默认 false 仅返回脱敏结果",
    "schema.query.action": "查询类型：list=环境列表/摘要筛选（可按 envId / region 筛选，不含 expiry），info=指定环境的详细信息（必须传入 envId，返回资源字段和计费信息），domains=安全域名列表，usage=环境资源用量（必须传入 envId），metrics=环境监控时序（必须传入 envId 与 metricName）",
    "schema.query.alias": "按环境别名筛选。action=list 时可选",
    "schema.query.aliasExact": "按环境别名精确筛选，避免把前缀相近的环境误当作候选。action=list 时可选；与 alias 配合使用",
    "schema.query.envId": "环境 ID。action=list 时可选（只做筛选，仍返回摘要）；action=info / usage / metrics 时必填；action=domains 时可选（不传则查当前绑定环境）。",
    "schema.query.region": "查询地域。仅 action=list 时有效，账号级凭据按该地域查询。环境级凭据（API Key / 托管授权 token）会忽略该参数，结果恒为绑定环境——不要据此判定该地域没有环境。⚠️ ap-singapore 同时属于国内站与国际站，未显式指定站点时按国际站（site=intl）查询；要查国内站请先 auth(site=\"domestic\") 或设置 TCB_SITE=domestic。",
    "schema.query.limit": "返回数量上限。action=list 时可选",
    "schema.query.offset": "分页偏移。action=list 时可选",
    "schema.query.fields": "返回字段白名单。action=list 时可选",
    "schema.query.type": "可选。仅用于 action=usage 的本地展示筛选，填写响应中的模块标识。省略则展示全部模块。",
    "schema.query.startDate": "用量开始日期（YYYY-MM-DD）。仅 action=usage 时有效；与 endDate 成对传入。不传则使用当前计费周期。",
    "schema.query.endDate": "用量结束日期（YYYY-MM-DD）。仅 action=usage 时有效；与 startDate 成对传入。不传则使用当前计费周期。",
    "schema.query.needUsageDetails": "是否返回四层用量明细。仅 action=usage 时有效；默认 false，只返回模块一层（Module、CreditsValue 总消耗、DeductValue 套餐内用量）和近 7 天 DailyTotals，只有几百字符。传 true 返回模块 → 指标 → 资源类型（ResourceType）→ 天（ValueDetailList[].CalcTime），全模块约 5 万字符，只在需要逐日对账时传。指标名是接口原始码（Capacity / Flux / CU / InputToken.<model>），跟用户讲时按模块语境翻成人话（容量、流量、调用次数、模型输入 Token），不要直接把码念给用户；拿不准就说这是接口字段名，不要猜。最细粒度是「指标 × 天」，没有单次请求流水，也没有金额与单价。",
    "schema.query.metricName": "监控指标名。仅 action=metrics 时有效且必填。GatewayTraceEnvQPS/EnvQPSAll=环境与网关 QPS；FunctionInvocation/FunctionError/FunctionTimeout/FunctionThrottle=云函数调用、错误、超时、限流；DbRead/DbWrite/DbSizepkg=文档库读写与容量；MysqlCpuUsageRate/MysqlMemoryUse/MysqlStorageUsage=SQL 库 CPU/内存/磁盘；TkeCpuUsedService/TkeQPSService/TkeHttpErrorService=云托管 CPU/QPS/错误。",
    "schema.query.startTime": "监控开始时间（YYYY-MM-DD HH:mm:ss）。仅 action=metrics 时有效；与 endTime 成对传入。不传则默认最近 24 小时。结束时间须晚于开始时间至少五分钟。",
    "schema.query.endTime": "监控结束时间（YYYY-MM-DD HH:mm:ss）。仅 action=metrics 时有效；与 startTime 成对传入。不传则默认最近 24 小时。",
    "schema.query.period": "统计周期（秒）。仅 action=metrics 时有效；不传则由后端按时间范围自动选择。时间范围 ≤1 天不可用 86400；>3 天不可用 300。",
    "schema.query.resourceID": "资源 ID。仅 action=metrics 时有效。云函数传函数名，文档库传集合名，云托管必须传服务名；GatewayTraceEnvQPS 不传则使用环境级 all|:|all|:|all|:|all。",
    "schema.query.subresourceID": "子资源 ID。仅 action=metrics 时有效；查询云托管某版本监控时传入版本名。",
    "schema.domain.action": "操作类型：create=添加安全域名，delete=删除安全域名",
    "schema.domain.domains": "安全域名数组（格式：host:port，例如 localhost:5173 或 127.0.0.1:4173）。注意：不是自定义域名，不需要证书。",
    "schema.manage.action": "操作类型：listPackages=查询可选套餐，create=创建环境，modifyPlan=变更套餐，renew=续费，addSecurityDomain=添加安全域名（CORS 白名单条目），removeSecurityDomain=删除安全域名",
    "schema.manage.domains": "安全域名数组（格式：host:port，例如 localhost:5173 或 127.0.0.1:4173）。仅 action=addSecurityDomain/removeSecurityDomain 时有效且必填。注意：这是 CORS 白名单条目，不是自定义域名，不需要证书。添加前应先用 queryEnv(action=domains) 检查浏览器实际 origin 是否已在白名单中。",
    "schema.manage.alias": "环境别名（action=create 时必填）。要求：小写字母/数字/减号，不能以减号开头或结尾，最长 20 位",
    "schema.manage.packageId": "套餐 ID（action=create/modifyPlan 时必填）。取 manageEnv(action=\"listPackages\") 返回的 PackageName —— 那是新购 / 新建菜单里可选的套餐（个人版 baas_personal、标准版 baas_pf_standard、企业版 baas_pf_enterprise、企业高级版 baas_pf_enterprise_senior、体验版 baas_trial、集成版 baas_integration）。平台仍接受其它合法 packageId（旧版套餐族、需白名单的套餐），以实际创建结果为准。各站点可售套餐不同，不要凭记忆填写。",
    "schema.manage.resources": "启用的资源类型（action=create 时可选）。可选值：storage(存储)、function(云函数)、postgresql(PostgreSQL)，省略时默认全部三项。CreateEnv 要求 Resources 非空，MCP 会始终下发该字段。不再包含 flexdb(文档数据库)：新建环境不会创建 NoSQL 实例，其可用性以 queryEnv(action=\"info\") 返回的 EnvInfo.RuntimeBackends 为准。",
    "schema.manage.duration": "购买或续费时长（月），action=create/renew 时可选，默认 1",
    "schema.manage.externalStorage": "云存储共享桶配置（action=create 时可选）。传入该对象表示该环境不再自动分配独立 COS 桶，而是使用指定桶作为云存储介质，通过 basePath 与同桶其他环境隔离；仅作用于云存储，静态托管的存储桶由平台在开通托管时分配。三个字段必须完整传入。⚠️ 与 region 同理：二次调用（confirm=\"yes\"）只读本次参数，漏传会创建出使用独立桶的环境且不报错。",
    "schema.manage.externalStorage.bucketName": "共享桶名称（COS 桶名）",
    "schema.manage.externalStorage.region": "共享桶所属地域，例如 ap-shanghai",
    "schema.manage.externalStorage.basePath": "基础路径前缀，在同一共享桶内需唯一，用于与同桶其他环境隔离",
    "schema.manage.region": "创建地域（仅 action=create 时有效）。按 X-TC-Region 语义透传，决定新环境所在地域；等价 CLI：tcb env create --region ap-shanghai。不传则用当前会话地域（cloudBaseOptions.region → TCB_REGION → 项目配置 / rc 绑定 → 站点默认地域：国内站 ap-shanghai、国际站 ap-singapore）。注意：region 不写进 CreateEnv 请求体，而是通过请求层地域上下文生效——这与「请勿把 Region 放进 params」的 callCloudApi 约定一致。⚠️ ap-singapore 同时属于国内站与国际站，未显式指定站点时会被判定为国际站（site=intl）；如需在国内站该地域创建，请先 auth(site=\"domestic\") 或设置 TCB_SITE=domestic。",
    "schema.manage.envId": "环境 ID（action=modifyPlan/renew 时必填）",
    "schema.manage.confirm": "确认操作。所有付费操作（create/modifyPlan/renew）必须传 \"yes\" 确认",

    // ---- action=usage 入参校验 ----
    "usage.noMatchingModules": "本次用量结果没有匹配的模块。",
    "usage.missingModules": "请升级工具，使用通用 API 时省略 Modules。若已省略仍失败，请提供 RequestId 排查服务端版本。",
    "usage.billingScope": "顶部为环境级账单的套餐内用量。模块明细为各模块总消耗，两者口径可能不同。",
    "usage.detailScope": "顶部为根据环境全量明细估算的套餐内用量。模块明细为各模块总消耗。",
    "usage.totalScope": "顶部为可取得的环境级总消耗，套餐内用量暂不可用。模块筛选仅影响明细。",
    "usage.datePairRequired":
      "查询资源用量时 startDate 与 endDate 必须同时提供，格式为 YYYY-MM-DD。",
    "usage.dateFormatInvalid": "startDate / endDate 格式必须为 YYYY-MM-DD。",
    "usage.dateOrderInvalid": "startDate 不能晚于 endDate。",
    "usage.dateRangeUnresolvable":
      "无法从计费周期推导用量日期范围。请显式传入 startDate/endDate（YYYY-MM-DD），或确认环境计费周期可用。",
    "usage.envIdRequired":
      "查询资源用量时 envId 为必填参数。请先调用 queryEnv(action=\"list\") 获取 EnvId，再调用 queryEnv(action=\"usage\", envId=\"<EnvId>\")。",

    // ---- action=metrics 入参校验 ----
    "metrics.nameRequired": "查询监控指标时 metricName 为必填参数。可选值：{allowed}",
    "metrics.nameInvalid": "无效的 metricName: {metricName}。可选值：{allowed}",
    "metrics.periodInvalid": "period 仅支持 300、3600、86400（秒）。当前值：{period}",
    "metrics.timePairRequired":
      "查询监控指标时 startTime 与 endTime 必须同时提供，格式为 YYYY-MM-DD HH:mm:ss。",
    "metrics.timeFormatInvalid": "startTime / endTime 格式必须为 YYYY-MM-DD HH:mm:ss。",
    "metrics.timeUnparsable": "startTime / endTime 无法解析为有效时间。",
    "metrics.timeRangeTooShort":
      "结束时间需要晚于开始时间至少五分钟（监控最小粒度为 5 分钟）。",
    "metrics.resourceIdRequired":
      "查询 {metricName} 时 resourceID 为必填（云托管服务名）。请先 queryCloudRun(action=\"list\") 获取服务名后再查询。",
    "metrics.envIdRequired":
      "查询监控指标时 envId 为必填参数。请先调用 queryEnv(action=\"list\") 获取 EnvId，再调用 queryEnv(action=\"metrics\", envId=\"<EnvId>\", metricName=\"GatewayTraceEnvQPS\")。",
    "metrics.curveUnsupported":
      "当前 CloudBase Manager 不支持 monitor.describeCurveData。请升级 @cloudbase/manager-node。",

    // ---- 本地开发安全域名提示 ----
    "domainHint.requiredValue": "当前浏览器实际访问 origin 对应的 host:port",
    "domainHint.deriveFromOrigin": "浏览器地址栏中的当前 origin",
    "domainHint.deriveFromDevServer": "本地 dev server 实际启动输出",
    "domainHint.note":
      "如果你的前端运行在自定义域名或本地开发端口上，请把当前浏览器实际访问地址对应的 host:port 加入安全域名。不要依赖一组固定默认端口，也不要假设已有 localhost/127.0.0.1 条目已经覆盖当前运行端口。",
    "domainStatus.note":
      "此查询不会自动知道你当前浏览器实际使用的自定义域名或本地端口。即使已经存在一些 localhost/127.0.0.1 条目，也不能据此认定浏览器上传已就绪。若浏览器 Web 应用需要直接上传文件到 CloudBase，请先确认并添加当前访问地址对应的 host:port，再依赖 app.uploadFile()。",
    "domainStatus.nextStepNote":
      "请把占位符替换为当前浏览器实际访问 origin 对应的 host:port，再执行添加。manageEnv(action=addSecurityDomain) 即原 envDomainManagement(create)。",

    // ---- 安全域名变更结果 ----
    "domainResult.createMessage":
      "安全域名已提交添加请求。该变更通常需要数分钟传播（平台侧）；请每 10 秒轮询 queryEnv(action=\"domains\") 直到 Status 为 ENABLE，勿一次 sleep 满 10 分钟。",
    "domainResult.createSuccess":
      "目标域名出现在 queryEnv(action=\"domains\") 返回中，且 Status 为 ENABLE。",
    "domainResult.deleteMessage":
      "安全域名已提交删除请求。该变更通常需要数分钟传播；请每 10 秒轮询 queryEnv(action=\"domains\") 直到目标域名不再出现，勿一次 sleep 满数分钟。",
    "domainResult.deleteSuccess":
      "目标域名不再出现在 queryEnv(action=\"domains\") 返回中。",
    "domain.unsupportedActionType": "不支持的操作类型: {action}",
    "domain.operationFailed": "域名管理操作失败: {message}",

    // ---- Device Flow 授权提示 ----
    "deviceAuth.heading": "### Device Flow 授权信息",
    "deviceAuth.uriNotice":
      "请优先向用户展示完整的 `verification_uri_complete`，不要截断或改写 URL。",

    // ---- 凭据权限边界 ----
    "credential.singleEnvNote":
      "当前为环境级凭证登录（单环境权限，API Key 或托管授权 token）。只能访问已绑定的 envId{pinnedEnvId}，看不到账号下其他环境或其他地域。这是凭据权限边界，不是环境不存在。queryEnv(action=\"list\") 会自动降级为仅返回绑定环境的信息。",
    "credential.accountNote":
      "当前为账号级登录。DescribeEnvs 按地域查询；未传 region 时使用当前地域 {currentRegion}。其他地域请用 queryEnv(action=\"list\", region=\"ap-singapore\")，或 CLI: tcb env list -r ap-singapore。",
    "apiKey.camLimitation":
      "\n\n⚠️ 注意：该 API Key 换取的临时凭据无法调用管理面 API（CAM 鉴权不通过），管理类工具（queryEnv、queryAppAuth、manageAppAuth 等）将不可用。如需完整能力，请改用长期密钥 TENCENTCLOUD_SECRETID / TENCENTCLOUD_SECRETKEY 认证。",

    // ---- 登录后环境准备 ----
    "prepare.envReady": "当前已登录，环境: {envId}",
    "prepare.autoBound": "当前已登录，已自动绑定唯一环境: {envId}",
    "prepare.multipleEnvs": "当前已登录，但存在多个可用环境。请把 env_candidates 中的候选取前几个列给用户，让他选一个别名或 envId，不要替他选；选定后调 auth(action=\"set_env\", envId=...)，再调一次 auth(action=\"status\") 确认。",
    "prepare.noEnv":
      "当前账号还没有 CloudBase 环境。每个账号都可以免费开通 1 个体验环境，也可以按需创建多个。\n请在控制台开通：{helpUrl}\n开通完成后回来对我说一句「已开通」，我会重新检查并继续绑定。控制台若提示实名认证或开通 CloudBase 服务，按页面提示完成即可。",

    // ---- 环境列表 ----
    "list.currentEnvOnlyNote":
      "已绑定环境，list 默认只返回当前环境。要查看其他地域请传 region（例如 region=\"ap-singapore\"），或使用 CLI: tcb env list -r ap-singapore。",
    "list.singleEnvDegradedNote":
      "当前凭证为环境级（托管授权凭证绑定 {envId}），账号级环境列表接口无权限，已降级为仅返回绑定环境的信息。如需查看账号下全部环境，请用有账号级权限的凭证登录。",
    "list.accountListPermissionDegradedNote":
      "账号级环境列表接口返回 invalid token（当前凭证无该接口权限），已降级为仅返回绑定环境 {envId} 的信息。如需查看账号下全部环境，请用有账号级权限的凭证登录。",

    // ---- queryEnv 错误增强 ----
    "queryError.paramHeader": "参数错误：请求未通过服务端的参数校验，请检查本次调用的入参：",
    "queryError.paramItem1": "1. 各参数取值是否在允许范围内（枚举值、时间粒度、数量上限等）",
    "queryError.paramItem2": "2. 各参数格式是否正确，需要成对传入的参数是否齐全",
    "queryError.paramItem3": "3. 必填参数是否都已提供，参数名与类型是否正确",
    "queryError.paramItem4": "4. 修正参数后重新调用 queryEnv(action=\"{action}\")",
    "queryError.authHeader": "认证错误：当前未登录或认证已过期。",
    "queryError.authAdvice":
      "当前凭据未通过服务端校验或已过期。请检查连接所用的凭据并重新授权；本地 MCP 可重新登录，远端托管连接请重新连接。不要反复重试同一个调用。",
    "queryError.permissionHeader": "权限错误：当前账号可能没有访问该资源的权限。",
    "queryError.permissionAdvice": "请确认：1) 已选择正确的环境 2) 账号有对应权限",
    "queryError.envHeader": "环境错误：指定的环境不存在或无法访问。",
    "queryError.envAdvice": "请确认绑定的环境 ID 正确、凭据有权访问该环境；环境级凭据只能访问绑定环境。",
    "queryError.tcbServiceNotEnabled":
      "当前腾讯云账号还没有开通云开发。请到云开发控制台完成开通与服务授权：{consoleDevUrl}，开通后再调用本工具；重复重试不会自动开通。",
    "queryError.tcbServiceEnabledScope":
      "云开发已开通，当前凭据只能访问绑定的环境。请改用 queryEnv 的 info 动作并带上 envId，或换用账号级凭据；不要反复重试环境列表。",
    "queryError.tcbServiceUnknown":
      "暂时无法确认当前账号的开通状态。请先到云开发控制台确认：{consoleDevUrl}；已开通则改用带 envId 的接口或账号级凭据，未开通则先完成开通。",
    "queryError.network": "网络错误：请检查网络连接，稍后重试。",
    "queryError.usageHeader": "查询环境资源用量失败，建议：",
    "queryError.stepAuthStatus":
      "1. 先调用 auth(action=\"status\") 确认登录状态；未登录则 auth(action=\"start_auth\")",
    "queryError.stepListEnv": "2. 使用 queryEnv(action=\"list\") 确认 envId 正确且可访问",
    "queryError.usageStep3":
      "3. 再调用 queryEnv(action=\"usage\", envId=\"<EnvId>\")；省略 type 可展示全部模块",
    "queryError.metricsHeader": "查询环境监控指标失败，建议：",
    "queryError.metricsStep3":
      "3. 再调用 queryEnv(action=\"metrics\", envId=\"<EnvId>\", metricName=\"GatewayTraceEnvQPS\")；metricName 可选值：{names}",
    "queryError.metricsStep4":
      "4. startTime/endTime 格式为 YYYY-MM-DD HH:mm:ss，须成对传入；period 仅 300/3600/86400",
    "queryError.generalHeader": "查询环境信息时出错，建议：",
    "queryError.generalStep1": "1. 先调用 auth(action=\"status\") 确认登录状态",
    "queryError.generalStep2": "2. 如未登录，执行 auth(action=\"start_auth\") 完成认证",
    "queryError.generalStep3": "3. 确认环境 ID 正确且可访问",
    "queryError.wrapper":
      "[queryEnv/{action}] 调用失败: {message}\n\n解决建议：\n{suggestions}",
    "queryError.unsupportedAction": "不支持的查询类型: {action}",

    // ---- 询价格式化 ----
    "price.empty": "询价返回为空",
    "price.missingTotal": "询价返回缺少总价字段",
    "price.estimatedReal": "预计实付 {currency}{amount}",
    "price.estimated": "预计费用 {currency}{amount}",
    "price.refundOnly": "退款 {currency}{amount}",
    "price.refundSuffix": "，退款 {currency}{amount}",
    "price.lineRealTotal": "- 实付总价: {currency}{amount}",
    "price.lineTotal": "- 总价: {currency}{amount}",
    "price.lineOriginal": "- 原价: {currency}{amount}",
    "price.lineUnit": "- 单价: {currency}{amount}",
    "price.lineDuration": "- 时长: {timeSpan} {timeUnit}",
    "price.lineRefund": "- 退款: {currency}{amount}（变配降级时退回差价）",
    "price.lineFormula": "- 计价公式: {formula}",

    // ---- 释放方式 / 文档链接 / 计费披露 ----
    "release.method": "手动销毁",
    "release.note":
      "环境创建后可随时销毁以停止计费。当前 manageEnv 未提供 destroy action，请前往控制台手动销毁，或调用 manageEnv(action=\"listPackages\") 查看其他套餐。",
    "docLink.package": "包年包月套餐说明",
    "docLink.billingItems": "计费能力项说明",
    "docLink.resourcePointPrice": "资源点价格文档",
    "docLink.prepayExpiry": "预付费计费与到期释放（费用中心通用）",
    "docLink.header": "参考文档：\n{entries}",
    resourceListText:
      "资源清单：\n- 云开发环境 ×1（含 云数据库 / 云函数 / 云存储 / 静态托管 / 身份认证 等基础资源）",
    billingItemsText:
      "计费项：\n- 数据库容量/调用 · 云函数调用/资源/流量 · 存储读写/CDN · 网关/认证/API 调用 · QPS 超限按量 · 日志",
    "billingMode.free":
      "计费方式：\n- 免费体验版（每月赠送约 3000 资源点 ≈ 3 元，0 元开通）\n- 付费套餐：个人版 / 标准版 / 企业版 / 企业高级版",
    "billingMode.paid":
      "计费方式：\n- 付费套餐：个人版 / 标准版 / 企业版 / 企业高级版\n- 免费体验版需在控制台自行开通；本次 manageEnv(create) 只创建付费套餐",
    "releaseDetail.header": "资源释放方式：\n- 可随时在控制台销毁环境、关闭按量、退订加购资源",
    "releaseDetail.free":
      "- 免费体验版：有效期 1 个月，到期可免费续期 1 个月；未续期则停服(保留数据)→1~7天回收站→释放(数据不可恢复)",
    "releaseDetail.paidExpiry":
      "- 付费套餐到期未续费：停服(保留数据)→1~7天可回收站找回→释放(数据不可恢复)",
    "releaseDetail.paidManual": "- 主动销毁：随时生效；销毁前请确保已迁移或备份数据",
    "pricing.header": "预计费用：",
    "pricing.freeLine": "- 免费体验版：本次开通 0 元；超免费额度后需升级为付费套餐（免费版不支持开按量）",
    "pricing.freeUnit": "- 实际单价以资源点价格文档为准（3000 资源点 ≈ 3 元）",
    "pricing.paidLine": "- 付费套餐：{summary}",
    "pricing.inquiryFailed": "⚠️ 询价失败（{error}），请前往控制台确认",
    "pricing.partialMissing": "- ⚠️ 部分明细缺失：{error}",
    "pricing.period": "- 计费周期：约 {period} 个月（包年包月），到期可续费或变配",
    "pricing.overage": "- 超额可另开按量（次日结算），详细计费项以官方文档为准",

    // ---- auth 工具输出 ----
    "auth.actionNotSupported": "当前 IDE 不支持 auth(action=\"{action}\")。",
    "auth.invalidSite": "site 取值无效：{site}。可选值：domestic（国内站）、intl（国际站）。",
    "auth.devicePending":
      "设备码授权进行中，请完成浏览器授权后再次调用 auth(action=\"status\")",
    "auth.deviceFailed":
      "上一次授权失败：{error}。请重新执行 auth(action=\"start_auth\")；若反复失败，请检查 API Key/站点配置或网络。",
    "auth.notLoggedInCodeBuddy":
      "当前未登录。CodeBuddy 暂不支持在 tool 内发起认证，请在外部完成认证后再次调用 auth(action=\"status\")。",
    "auth.notLoggedIn": "当前未登录，请先执行 auth(action=\"start_auth\")",
    "auth.notLoggedInPeriod": "当前未登录，请先执行 auth(action=\"start_auth\")。",
    "auth.apiKeyAutoLogin": "当前使用 API Key 认证模式，已自动完成登录，无需手动授权。",
    "auth.apiKeyEnvExchangeFailed": "当前配置了 API Key 认证模式，但换取临时密钥失败。",
    "auth.apiKeyDiagEnv":
      "\n\n诊断信息：\n- CLOUDBASE_ENV_ID: {envId}\n- CLOUDBASE_API_KEY: 已设置（值不回显）\n- TCB_SITE: {site}\n- 换取网关地域: {gatewayRegion}\n- Endpoint: {endpoint}\n\n可能原因：\n1. API Key 已过期或被删除\n2. Endpoint 不可达（网络/DNS 问题）\n3. CLOUDBASE_ENV_ID 与 API Key 所属环境不匹配\n4. API Key 与站点不匹配：国际站环境的 Key 需配置 TCB_SITE=intl（走 ap-singapore 网关）；国内站环境（含 ap-guangzhou/ap-singapore 地域）不要配置 intl\n\n建议：检查 MCP 配置中的 CLOUDBASE_API_KEY（或兼容的 CLOUDBASE_APIKEY）和 CLOUDBASE_ENV_ID 环境变量是否正确。",
    "auth.gatewayRegionDefault": "ap-shanghai（国内站默认，多地域环境均经其路由）",
    "auth.siteUnset": "(未设置)",
    "auth.devicePendingBrowser":
      "设备码授权进行中，请在浏览器中打开 verification_uri 并输入 user_code 完成授权。",
    "auth.deviceInitFailed": "设备码登录初始化失败: {message}",
    "auth.deviceCodeMissing": "未获取到设备码信息，请重试设备码登录",
    "auth.deviceStarted":
      "已发起设备码登录，请在浏览器中打开 verification_uri 并输入 user_code 完成授权。授权完成后请再次调用 auth(action=\"status\")。",
    "auth.webPending":
      "网页授权进行中，请完成本机浏览器授权后再次调用 auth(action=\"status\")",
    "auth.webPendingBrowser":
      "网页授权进行中，请在已打开的本机浏览器完成授权（或在授权页填写 API Key），完成后再次调用 auth(action=\"status\")。",
    "auth.webStarted":
      "已发起本机网页授权，请在自动打开的浏览器中完成授权；若浏览器没有打开，请检查本机浏览器设置后重试。授权完成后再次调用 auth(action=\"status\")。",
    "auth.webInitFailed": "网页授权初始化失败: {message}",
    "auth.webStartTimeout": "网页授权启动超时，未能拉起本机浏览器",
    "auth.loginStateMissing": "未获取到登录态，请先完成认证",
    "auth.apiKeyArgsRequired": "action=login_by_api_key 时必须同时提供 apiKey 和 apiKeyEnvId。",
    "auth.apiKeySuccess": "API Key 认证成功，已获取临时密钥。",
    "auth.apiKeyExchangeFailed": "API Key 换取临时密钥失败。",
    "auth.apiKeyDiagLogin":
      "\n\n诊断信息：\n- CLOUDBASE_ENV_ID: {envId}\n- CLOUDBASE_API_KEY: 已设置（值不回显）\n- TCB_SITE: {site}\n\n可能原因：\n1. API Key 已过期或被删除\n2. CLOUDBASE_ENV_ID 与 API Key 所属环境不匹配\n3. API Key 与站点不匹配：国际站环境的 Key 需配置 TCB_SITE=intl（走 ap-singapore 网关）；国内站环境（含 ap-guangzhou/ap-singapore 地域）不要配置 intl\n4. 网络连接问题\n\n建议：请检查 API Key 和环境 ID 是否正确。",
    "auth.apiKeyException": "API Key 认证异常: {message}",
    "auth.setEnvIdRequired": "action=set_env 时必须提供 envId",
    "auth.credentialScopeLimited":
      "当前凭据是环境级凭据（环境 API Key，或托管 OAuth 为单一环境签发的令牌），只能绑定已授权环境 {pinnedEnvId}，不能切换到 {envId}。这是凭据权限边界，不是目标环境不存在。",
    "auth.envReady": "环境设置成功，当前环境: {envId}",
    "auth.envReadyWithHint": "环境设置成功，当前环境: {envId}{regionHint}",
    "auth.regionHint": "，地域: {region}",
    "auth.regionHintUnverified":
      "。未在当前探测地域中确认该 envId，已按唯一 ID 直绑；若后续接口仍指向错误地域，请设置 TCB_REGION 或 queryEnv(action=\"list\", region=...)",
    "auth.logoutNotAllowedApiKey":
      "当前是 API Key 认证模式，凭据来自环境变量 {varName}。这个变量不是本进程设的、也不由本进程清除，所以没有执行登出。要切换认证方式：在 shell 里 unset {varName}，或从启动本 MCP 的客户端配置里移除它，然后重启。",
    "auth.logoutConfirmRequired": "action=logout 时必须传 confirm=\"yes\"",
    "auth.loggedOut": "✅ 已退出登录",
    "auth.loggedOutProject":
      "✅ 已移除本项目的 API Key 登录。这台机器上若还有账号登录，它仍然有效；要一起退出请再执行一次 logout。",
    "auth.apiKeySwitchHintRemovable":
      "如需改用账号登录，先执行 logout 退出本项目 API Key，再 start_auth 授权。",
    "auth.apiKeySwitchHintExternal":
      "这个 key 来自外部环境变量，MCP 无法退出它；如需改用账号登录，先在 shell 或客户端配置里移除 {varName} 并重启。",
    "auth.tempCredNotLoggedIn": "当前未登录，请先完成管理端认证后再获取临时密钥。",
    "auth.tempCredConfirmRequired":
      "action=get_temp_credentials 时必须显式传 confirm=\"yes\"，以确认你要导出当前管理端临时密钥。",
    "auth.tempCredUnsupportedType":
      "当前登录态不是可导出的临时密钥。仅支持通过 Web / device 登录得到的临时密钥，永久密钥登录不允许导出。",
    "auth.tempCredIncomplete": "当前登录态缺少完整的临时密钥字段，请重新登录后再试。",
    "auth.tempCredReadyReveal": "当前管理端临时密钥已准备好，请注意避免泄露。",
    "auth.tempCredReadyMasked": "当前管理端临时密钥已准备好，默认仅返回脱敏结果。",
    "auth.unsupportedAction": "不支持的 auth action: {action}",
    "auth.internalError": "auth 执行失败: {message}",

    // ---- manageEnv 输出 ----
    "manage.packagesSuccess": "成功获取可选套餐列表。",
    "manage.missingPackageIdForPrice": "缺少 packageId，无法询价",
    "manage.createHeader": "即将为你开通云开发环境",
    "manage.createNotice": "本操作会创建腾讯云开发环境资源。",
    "manage.createFreeNote":
      "为付费套餐后才会产生费用；免费体验版不会立即扣费（每月赠送约 3000 资源点 ≈ 3 元）。",
    "manage.createConfirmPrompt": "请核对以下配置信息后传入 confirm=\"yes\"：",
    "manage.createAlias": "- 别名: {alias}",
    "manage.createPackage": "- 套餐: {packageId}",
    "manage.createResources": "- 资源类型: {resources}",
    "manage.createDuration": "- 时长: {duration} 个月",
    "manage.createRegion":
      "- 地域: {region}（按 X-TC-Region 语义生效，决定新环境所在地域）",
    "manage.createExternalStorage":
      "- 云存储共享桶: {bucketName}（地域 {region}，BasePath {basePath}；仅作用于云存储）",
    "manage.createRegionExplicitHint":
      "（本次已显式指定地域：二次调用传 confirm=\"yes\" 时请一并带上相同的 region）",
    "manage.createExternalStorageRepeatHint":
      "（本次传入了共享桶参数：二次调用传 confirm=\"yes\" 时请一并带上相同的 externalStorage，漏传会创建为独立桶）",
    "manage.createExternalStorageRequiresStorage":
      "externalStorage 只作用于云存储，resources 必须包含 storage，否则共享桶配置不会生效",
    "manage.createAck": "☐ 我已知晓将创建付费资源及计费规则，确认按上述配置开通。",
    "manage.createCancelNote": "（如需取消或修改，请勿传 confirm=\"yes\"，改传其他参数重试）",
    "manage.createAckText": "我已知晓将创建付费资源及计费规则",
    "manage.createAliasRequired": "创建环境时 alias（环境别名）为必填参数",
    "manage.createPackageRequired": "创建环境时 packageId（套餐 ID）为必填参数",
    "manage.createSuccess":
      "环境创建成功！新环境 ID: {envId}。环境初始化可能需要几分钟，请通过 queryEnv(action=\"info\", envId=\"{envId}\") 轮询直到 Status 为正常。",
    "manage.notProvided": "(未提供)",
    "manage.unknownValue": "(未知)",
    "manage.modifyArgsRequired": "变更套餐时 envId 和 packageId 为必填参数",
    "manage.modifyHeader":
      "变更环境 {envId} 的套餐需要您确认。变配后不会立即重新计费，但会触发差价结算或退款。",
    "manage.confirmPrompt": "请核对后传入 confirm=\"yes\"：",
    "manage.currentPackage": "- 当前套餐: {packageName}",
    "manage.currentExpireTime": "- 当前到期时间: {expireTime}",
    "manage.newPackage": "- 新套餐: {packageId}",
    "manage.modifyPriceChange": "预计费用变化：{summary}（差价/退款以账单为准）",
    "manage.modifyPriceFailed": "预计费用变化：⚠️ 询价失败（{error}），请前往控制台确认价格",
    "manage.modifyPriceEmpty": "预计费用变化：询价返回为空，请前往控制台确认价格",
    "manage.modifyAck": "☐ 我已知晓变配将触发差价结算或退款，确认按上述配置变更。",
    "manage.cancelNote": "（如需取消或修改，请勿传 confirm=\"yes\"）",
    "manage.modifyAckText": "我已知晓变配将触发差价结算或退款",
    "manage.modifyEnvIdRequired": "变更套餐时 envId 为必填参数",
    "manage.modifyPackageIdRequired": "变更套餐时 packageId 为必填参数",
    "manage.modifySuccess": "环境 {envId} 的套餐已成功变更为 {packageId}。",
    "manage.renewEnvIdRequired": "续费环境时 envId 为必填参数",
    "manage.renewHeader": "续费环境 {envId} 需要您确认。续费按当前套餐类型计算，延长到期时间。",
    "manage.renewDuration": "- 续费时长: {duration} 个月",
    "manage.renewPrice": "预计费用：{summary}",
    "manage.renewPriceFailed": "预计费用：⚠️ 询价失败（{error}），请前往控制台确认价格",
    "manage.renewPriceEmpty": "预计费用：询价返回为空，请前往控制台确认价格",
    "manage.renewAck": "☐ 我已知晓续费将延长当前套餐的到期时间，确认按上述配置续费。",
    "manage.renewAckText": "我已知晓续费将延长当前套餐的到期时间",
    "manage.renewSuccess": "环境 {envId} 已成功续费 {duration} 个月。",
    "manage.wxideDomainUnsupported":
      "微信开发者工具场景不提供环境安全域名管理。如需配置浏览器 CORS 白名单，请使用其他接入方式（CloudBase MCP / 控制台）。",
    "manage.domainsRequired":
      "action={action} 时 domains 为必填参数（host:port 数组，例如 [\"localhost:5173\"]）。添加前建议先用 queryEnv(action=\"domains\") 检查浏览器实际 origin 是否已在白名单中。",
    "manage.unsupportedAction":
      "不支持的操作: {action}。支持的操作: listPackages, create, modifyPlan, renew, addSecurityDomain, removeSecurityDomain。",
    "manage.listPackagesFailed":
      "查询套餐列表失败（计费标签 BillTags）：{message}。可改用控制台查看套餐，或直接使用已知 packageId（如 baas_personal）调用 manageEnv(action=\"create\")。",
    "manage.operationFailed": "环境管理操作失败: {message}",
  },
  {
    // ---- Tool-level meta ----
    authTitle: "CloudBase dev-stage login and environment",
    authDescription:
      "CloudBase (Tencent CloudBase) dev-stage login and environment binding. Unsure where to start? Call auth(status) first (read-only, no arguments) to confirm the login state and the current environment. After login you can access cloud resources; an environment (env) is the isolation unit for cloud functions, databases, static hosting, etc. Other MCP tools operate on the bound environment. No environment yet? On the China site a new user can create a trial environment for free, then bind it with set_env. Supports: status, start_auth (login), login_by_api_key, set_env (bind env), logout. auth(status) returns credential_scope (account / single_env API Key) and current region; a single-env API Key can only see its bound envId — missing other-region envs is a permission boundary, not a missing environment. Optional site/region/lang params: site=domestic|intl, region=e.g. ap-shanghai|ap-singapore, lang=zh|en output language.",
    queryTitle: "Query CloudBase environments",
    queryDescription:
      "Query CloudBase environment information: environment list, details of a specific environment, security domains, resource usage and monitoring metrics. For action=list, even when envId is passed, action=list still returns only a summary, never full resource details or expiry. An env-level credential (API Key / hosted authorization token) can only see its bound envId and returns credential_scope=single_env; in that case region plays no part in the query and is reported as such in ignored_params (AppliedFilters.region is null) — do not mistake that for a missing environment or a region filter that failed to apply. To query details of a known EnvId (including resource fields and billing info), you must use action=info and pass the target environment's envId. action=info appends BillingInfo when available (billing fields such as ExpireTime, PayMode, IsAutoRenew).\n\n📊 action=usage matches tcb env usage/info: it passes through Manager SDK describeEnvAccountCircle + describeCreditsUsageDetail and returns the billing cycle and module usage from the service. envId is required; type only filters the displayed breakdown and defaults to all modules; when startDate/endDate are omitted the current billing cycle is used.\n\n📈 action=metrics queries time series for env/gateway QPS, cloud function invocations and errors, database CPU/memory/disk, CloudRun CPU/QPS, and more (CloudBase built-in monitoring, not Cloud Monitor GetMonitorData). startTime/endTime use the format YYYY-MM-DD HH:mm:ss and must be passed as a pair, defaulting to the last 24 hours when omitted; CloudRun Tke* metrics must pass the service name as resourceID. Do not use callCloudApi to guess monitoring Actions.\n\n🔍 action=info also derives three fields used for backend selection (PG environments carry the instance form as well):\n- `EnvInfo.RuntimeMode`: 'postgresql' or 'nosql', the backend recommended by default for new work (postgresql when PG is enabled, otherwise nosql).\n- `EnvInfo.RuntimeBackends`: the three booleans `{postgresql, nosql, mysql}`, describing the backends that actually coexist in the current environment.\n- `EnvInfo.RuntimeModeHints`: the API/tool/skill hints for each backend.\n- `EnvInfo.FunctionBackend` / `EnvInfo.FunctionRuntimes`: the environment's cloud function backend (`'function_v2'` or `'scf'`), supported runtime versions, and `function_v2` instance specs (`function_v2` currently supports only `Nodejs24.11`, default `memorySize=1024`).\n- `EnvInfo.PostgreSQL[].TenantType`: the PG instance form — `SHARED` (SDK / gateway access only) or `DEDICATED` (has the private host / TCP endpoint).\n- `EnvInfo.auth`: auth generation, one of `auth_v2` / `auth_v3` / `auth_v4` / `unknown`, taken only from SDK `deriveEnvCapabilities().Auth.Version`.\n\n🌐 action=info also returns the route state of the default static domain, `StaticStorages[].staticDomainRouteEnabled` and `EnvInfo.staticDomainRouteEnabled` (same source as queryHosting websiteConfig); `StaticStorages[].StaticDomain` remains the nominal domain. `false` means the default static domain root route is disabled (requests return GATEWAY_ROUTE_DISABLED) — do not treat the nominal domain as a reachable URL.\n\nBefore writing business/permission/storage code, AI must check these three items first: in PG mode, new work should prefer `app.rdb()` + RLS (`managePgDatabase action=execute` running `CREATE POLICY`) + pgstore; existing NoSQL collections / legacy storage / `managePermissions(resourceType=\"noSqlDatabase\")` remain valid in a classic PG environment. **Exception (pgdoc)**: when the document-database API is carried by PostgreSQL and client SDK calls stay unchanged, CUSTOM collection security rules do not take effect — use the four basic permissions or move validation into a cloud function. Do not rewrite existing document-database code into `app.rdb()`, and do not assume data was migrated automatically. `RuntimeBackends` lists provisioned resources only; it does not say who carries document requests, so confirm the enablement state with the user. What truly does not apply is MySQL and the data model tools: when `RuntimeBackends.mysql === false`, none of `manageMysqlDatabase` / `queryMysqlDatabase` / the `relational-database-mcp-cloudbase` skill should be used; `manageDataModel` / `modifyDataModel` only work in classic mode and have no PG counterpart.",
    domainTitle:
      "CloudBase environment security domain management (browser CORS allowlist) [DEPRECATED]",
    domainDescription:
      "⚠️ DEPRECATED: This tool is deprecated and has been folded into manageEnv. Use manageEnv(action=\"addSecurityDomain\") / manageEnv(action=\"removeSecurityDomain\") instead (the domains parameter is identical). This alias will be removed in the next version.\n\nManages [environment security domains] = the browser cross-origin (CORS) allowlist: it controls which web origins (host:port) may call this environment's CloudBase resources directly from the browser. It only performs CORS origin validation; it does not provide an access domain and does not involve HTTPS certificates. ⚠️ This is completely independent from [gateway custom domains] — the two are unrelated: to bind your own domain as an HTTPS access entry (CloudRun / gateway service), that is manageGateway's job — first queryGateway(listCustomDomains); if a domain already exists, use manageGateway(createRoute) with an explicit domain (no certificate needed); only use bindCustomDomain when binding a brand-new domain for the first time (certificateId required). Do not use this tool for that.\n\nUsage guidance: (the original tool names createEnvDomain/deleteEnvDomain may still be used for compatibility with older AI rules) when a browser web app needs to access CloudBase resources directly from a local Vite / dev server, first use queryEnv(action=domains) to check whether the host:port of the actual current browser origin is already in the allowlist, then add that actual value. After adding or deleting, poll queryEnv(action=domains) about every 10 seconds to confirm the state has converged; do not sleep a full 10 minutes at once — most environments converge within a few minutes.",
    manageTitle: "CloudBase environment management (create/change plan/renew/security domains)",
    manageDescription:
      "Manages CloudBase environments. Supports: listPackages=query available packages, create=create a new environment (confirmation required), modifyPlan=change the package (upgrade/downgrade, confirmation required), renew=renew the environment (confirmation required), addSecurityDomain=add an environment security domain (browser CORS allowlist, not billed, no confirmation needed), removeSecurityDomain=remove an environment security domain (not billed, no confirmation needed).\n\n⚠️ For billed operations (create/modifyPlan/renew) you must show the configuration summary and wait for the user to confirm with confirm=\"yes\" before executing; security domain operations (addSecurityDomain/removeSecurityDomain) are not billed and need no confirm.\n\nℹ️ A security domain = the browser cross-origin (CORS) allowlist; it controls which web origins (host:port) may call this environment's CloudBase resources directly from the browser, does not provide an access domain, and does not involve HTTPS certificates. Binding your own domain as an HTTPS access entry (CloudRun/gateway service) is manageGateway's job (listCustomDomains/bindCustomDomain) and is unrelated to this tool.",

    // ---- Tool input schemas ----
    "schema.auth.action": "Action: status=query status, start_auth=start login, login_by_api_key=log in with an API Key, set_env=bind an environment (pass envId), logout=log out",
    "schema.auth.authMode": "Authentication mode: device=device-code authorization (default; the browser can be on another machine); web=local browser callback, the authorization page accepts an API Key directly, requires the agent and browser on the same machine. If an account-level login already exists, start_auth returns AUTH_READY without opening a browser; to log in with an API Key, run auth(logout, confirm=\"yes\") first, then start_auth(authMode=\"web\"). Preferred order: web page (same machine) > env vars (unattended) > login_by_api_key (pastes the key into the conversation, last resort).",
    "schema.auth.oauthEndpoint": "Advanced optional setting: custom device-code login endpoint. When configured, oauthCustom defaults to true",
    "schema.auth.clientId": "Advanced optional setting: custom client_id for device-code login; the default is used when omitted",
    "schema.auth.oauthCustom": "Advanced optional setting: toggles the custom endpoint response format. Defaults to false without an endpoint and true when an endpoint is configured. Endpoints using the standard {code,result} wrapper format (such as the international-site tcb-api.tencentcloud.com) should explicitly pass false",
    "schema.auth.site": "Site: domestic=China site, intl=international site. For environments activated on Tencent Cloud International, login (start_auth/login_by_api_key) must explicitly pass intl; otherwise the China-site path is used and international-site environments are not visible. An explicit per-call value takes precedence over the TCB_SITE environment variable, region mapping, and project configuration, and affects the login endpoint, authorization page, and API Key exchange gateway",
    "schema.auth.envId": "Environment ID (the unique CloudBase environment identifier). After binding, tools operate on this environment. Required when action=set_env; optional for action=start_auth, where the authorization page preselects this environment; set_env lasts only for this process; to keep it across sessions write envId to cloudbaserc.json",
    "schema.toolEnvId": "Environment for this call only; overrides the bound env",
    "schema.auth.region": "Region (such as ap-shanghai / ap-guangzhou / ap-singapore). Used for region-to-site inference and API Key exchange gateway selection; an explicit site takes precedence",
    "schema.auth.lang": "Output language: zh=Chinese (default), en=English. Overrides the instance language (createCloudBaseMcpServer lang option / TCB_LANG / project.json)",
    "schema.auth.apiKey": "CloudBase API Key; required for login_by_api_key. Never paste a production key into the conversation: on the same machine fill it on the web authorization page instead (full steps in authMode), and use MCP env vars for unattended setups. Clear an existing account-level login with logout first, or the page will not open. An environment-scoped key sees only the bound environment; management-plane cloud APIs are unavailable.",
    "schema.auth.apiKeyEnvId": "CloudBase environment ID (EnvId); required when action=login_by_api_key to identify the environment the API Key belongs to",
    "schema.auth.confirm": "Confirmation for action=logout; pass yes",
    "schema.auth.reveal": "Optional when action=get_temp_credentials. true returns plaintext temporary credentials; the default false returns only masked values",
    "schema.query.action": "Query type: list=environment list/summary filtering (filter by envId / region; no expiry), info=details of a specified environment (envId required; returns resource fields and billing information), domains=security domain list, usage=environment resource usage (envId required), metrics=environment monitoring time series (envId and metricName required)",
    "schema.query.alias": "Filter by environment alias. Optional when action=list",
    "schema.query.aliasExact": "Filter by exact environment alias, so environments with similar prefixes are not mistaken for candidates. Optional when action=list; used together with alias",
    "schema.query.envId": "Environment ID. Optional when action=list (filter only; still returns summaries); required when action=info / usage / metrics; optional when action=domains (omit it to query the currently bound environment).",
    "schema.query.region": "Query region. Only effective when action=list; account-level credentials query that region. Environment-level credentials (API Key / hosted authorization token) ignore this parameter and always return the bound environment — do not infer that the region has no environment. ⚠️ ap-singapore belongs to both the China and international sites; without an explicit site it is queried as international (site=intl). To query the China site, run auth(site=\"domestic\") or set TCB_SITE=domestic first.",
    "schema.query.limit": "Maximum number of results. Optional when action=list",
    "schema.query.offset": "Pagination offset. Optional when action=list",
    "schema.query.fields": "Returned-field allowlist. Optional when action=list",
    "schema.query.type": "Optional local display filter for action=usage. Use module identifiers returned by the service. Omit to show all modules.",
    "schema.query.startDate": "Usage start date (YYYY-MM-DD). Only effective when action=usage; must be paired with endDate. When omitted, the current billing cycle is used.",
    "schema.query.endDate": "Usage end date (YYYY-MM-DD). Only effective when action=usage; must be paired with startDate. When omitted, the current billing cycle is used.",
    "schema.query.needUsageDetails": "Whether to return four levels of usage detail. Only effective when action=usage; defaults to false, which returns the module level only (Module, CreditsValue as total spend, DeductValue as plan-included usage) plus DailyTotals for the last 7 days, a few hundred characters. true returns module -> metric -> resource type (ResourceType) -> day (ValueDetailList[].CalcTime), about 50k characters for all modules; pass it only when reconciling day by day. Metric names are raw API codes (Capacity / Flux / CU / InputToken.<model>): when explaining them to a user, translate into plain words for the module (capacity, traffic, invocation count, model input tokens) instead of reading the code out; if unsure, say it is an API field name rather than guessing. The finest granularity is metric x day: there is no per-request trail, and no money or unit price.",
    "schema.query.metricName": "Monitoring metric name. Required and only effective when action=metrics. GatewayTraceEnvQPS/EnvQPSAll=environment and gateway QPS; FunctionInvocation/FunctionError/FunctionTimeout/FunctionThrottle=function invocations, errors, timeouts, and throttling; DbRead/DbWrite/DbSizepkg=document database reads, writes, and capacity; MysqlCpuUsageRate/MysqlMemoryUse/MysqlStorageUsage=SQL database CPU, memory, and disk; TkeCpuUsedService/TkeQPSService/TkeHttpErrorService=CloudRun CPU, QPS, and errors.",
    "schema.query.startTime": "Monitoring start time (YYYY-MM-DD HH:mm:ss). Only effective when action=metrics; must be paired with endTime. Defaults to the last 24 hours when omitted. The end time must be at least five minutes later than the start time.",
    "schema.query.endTime": "Monitoring end time (YYYY-MM-DD HH:mm:ss). Only effective when action=metrics; must be paired with startTime. Defaults to the last 24 hours when omitted.",
    "schema.query.period": "Aggregation period in seconds. Only effective when action=metrics; when omitted, the backend selects it from the time range. 86400 cannot be used for ranges of 1 day or less; 300 cannot be used for ranges over 3 days.",
    "schema.query.resourceID": "Resource ID. Only effective when action=metrics. Pass a function name for cloud functions, a collection name for the document database, and a service name for CloudRun. GatewayTraceEnvQPS uses the environment-level all|:|all|:|all|:|all when omitted.",
    "schema.query.subresourceID": "Subresource ID. Only effective when action=metrics; pass the version name when querying monitoring data for a specific CloudRun version.",
    "schema.domain.action": "Operation type: create=add a security domain, delete=delete a security domain",
    "schema.domain.domains": "Security domain array (host:port format, such as localhost:5173 or 127.0.0.1:4173). These are not custom domains and do not require certificates.",
    "schema.manage.action": "Operation type: listPackages=query available packages, create=create an environment, modifyPlan=change the package, renew=renew, addSecurityDomain=add a security domain (CORS allowlist entry), removeSecurityDomain=delete a security domain",
    "schema.manage.domains": "Security domain array (host:port format, such as localhost:5173 or 127.0.0.1:4173). Required and only effective when action=addSecurityDomain/removeSecurityDomain. These are CORS allowlist entries, not custom domains, and do not require certificates. Before adding one, use queryEnv(action=domains) to check whether the browser's actual origin is already in the allowlist.",
    "schema.manage.alias": "Environment alias (required when action=create). Must contain lowercase letters, digits, or hyphens; cannot start or end with a hyphen; maximum 20 characters",
    "schema.manage.packageId": "Package ID (required when action=create/modifyPlan). Take the PackageName returned by manageEnv(action=\"listPackages\") — those are the packages selectable in the new-purchase / new-environment menus (baas_personal, baas_pf_standard, baas_pf_enterprise, baas_pf_enterprise_senior, baas_trial, baas_integration). The platform still accepts other valid packageIds (legacy package families, whitelisted ones), so take the actual creation result as authoritative. Available packages differ per site, so do not fill it in from memory.",
    "schema.manage.resources": "Resource types to enable (optional when action=create). Allowed values: storage, function, postgresql; defaults to all three when omitted. CreateEnv requires Resources to be non-empty, so MCP always sends this field. flexdb (document database) is no longer included: creating an environment does not create a NoSQL instance; its availability is reported by EnvInfo.RuntimeBackends from queryEnv(action=\"info\").",
    "schema.manage.duration": "Purchase or renewal duration in months. Optional when action=create/renew; defaults to 1",
    "schema.manage.externalStorage": "Shared COS bucket configuration for cloud storage (optional when action=create). Passing this object means the environment does not get its own dedicated COS bucket; it uses the given bucket as its cloud storage medium and is isolated from other environments in the same bucket by basePath. It applies to cloud storage only — the static hosting bucket is allocated by the platform when hosting is enabled. All three fields are required. ⚠️ Like region, the confirming call (confirm=\"yes\") reads only its own arguments, so omitting it there silently creates the environment with a dedicated bucket.",
    "schema.manage.externalStorage.bucketName": "Shared bucket name (COS bucket name)",
    "schema.manage.externalStorage.region": "Region of the shared bucket, for example ap-shanghai",
    "schema.manage.externalStorage.basePath": "Base path prefix. Must be unique within the shared bucket; isolates this environment from others in the same bucket",
    "schema.manage.region": "Creation region (only effective when action=create). Passed through with X-TC-Region semantics and determines where the new environment is created; CLI equivalent: tcb env create --region ap-shanghai. When omitted, the current session region is used (cloudBaseOptions.region → TCB_REGION → project configuration / rc binding → site default: ap-shanghai for the China site, ap-singapore for the international site). region is not written into the CreateEnv request body; it takes effect through the request-layer region context, matching the callCloudApi contract not to put Region in params. ⚠️ ap-singapore belongs to both the China and international sites; without an explicit site it is inferred as international (site=intl). To create there on the China site, first use auth(site=\"domestic\") or set TCB_SITE=domestic.",
    "schema.manage.envId": "Environment ID (required when action=modifyPlan/renew)",
    "schema.manage.confirm": "Confirm the operation. All billed operations (create/modifyPlan/renew) require passing \"yes\"",

    // ---- action=usage input validation ----
    "usage.noMatchingModules": "No modules in the usage response match the filter.",
    "usage.missingModules": "Upgrade the tool and omit Modules when calling the generic API. If Modules is already omitted, provide the RequestId to check the server version.",
    "usage.billingScope": "The headline is environment-wide in-plan usage from billing. Module rows show total consumption and can differ from the billed figure.",
    "usage.detailScope": "The headline estimates environment-wide in-plan usage from the complete detail response. Module rows show total consumption.",
    "usage.totalScope": "The headline shows available environment-wide consumption. In-plan usage is unavailable. The module filter only affects the breakdown.",
    "usage.datePairRequired":
      "When querying resource usage, startDate and endDate must both be provided in the format YYYY-MM-DD.",
    "usage.dateFormatInvalid": "startDate / endDate must use the format YYYY-MM-DD.",
    "usage.dateOrderInvalid": "startDate cannot be later than endDate.",
    "usage.dateRangeUnresolvable":
      "Cannot derive the usage date range from the billing cycle. Pass startDate/endDate explicitly (YYYY-MM-DD), or confirm the environment billing cycle is available.",
    "usage.envIdRequired":
      "envId is required when querying resource usage. Call queryEnv(action=\"list\") first to get the EnvId, then call queryEnv(action=\"usage\", envId=\"<EnvId>\").",

    // ---- action=metrics input validation ----
    "metrics.nameRequired":
      "metricName is required when querying monitoring metrics. Allowed values: {allowed}",
    "metrics.nameInvalid": "Invalid metricName: {metricName}. Allowed values: {allowed}",
    "metrics.periodInvalid":
      "period only supports 300, 3600, 86400 (seconds). Current value: {period}",
    "metrics.timePairRequired":
      "When querying monitoring metrics, startTime and endTime must both be provided in the format YYYY-MM-DD HH:mm:ss.",
    "metrics.timeFormatInvalid": "startTime / endTime must use the format YYYY-MM-DD HH:mm:ss.",
    "metrics.timeUnparsable": "startTime / endTime cannot be parsed as valid times.",
    "metrics.timeRangeTooShort":
      "The end time must be at least five minutes later than the start time (the minimum monitoring granularity is 5 minutes).",
    "metrics.resourceIdRequired":
      "resourceID is required when querying {metricName} (the CloudRun service name). Call queryCloudRun(action=\"list\") first to get the service name, then query again.",
    "metrics.envIdRequired":
      "envId is required when querying monitoring metrics. Call queryEnv(action=\"list\") first to get the EnvId, then call queryEnv(action=\"metrics\", envId=\"<EnvId>\", metricName=\"GatewayTraceEnvQPS\").",
    "metrics.curveUnsupported":
      "The current CloudBase Manager does not support monitor.describeCurveData. Please upgrade @cloudbase/manager-node.",

    // ---- Local dev security domain hints ----
    "domainHint.requiredValue": "the host:port of the origin the browser actually uses",
    "domainHint.deriveFromOrigin": "the current origin in the browser address bar",
    "domainHint.deriveFromDevServer": "the actual startup output of the local dev server",
    "domainHint.note":
      "If your frontend runs on a custom domain or a local dev port, add the host:port of the address the browser actually uses to the security domains. Do not rely on a fixed set of default ports, and do not assume existing localhost/127.0.0.1 entries already cover the current running port.",
    "domainStatus.note":
      "This query cannot automatically know the custom domain or local port your browser actually uses. Even when some localhost/127.0.0.1 entries already exist, that does not mean browser uploads are ready. If a browser web app needs to upload files directly to CloudBase, first confirm and add the host:port of the current access address, then rely on app.uploadFile().",
    "domainStatus.nextStepNote":
      "Replace the placeholder with the host:port of the origin the browser actually uses, then perform the add. manageEnv(action=addSecurityDomain) is the former envDomainManagement(create).",

    // ---- Security domain change results ----
    "domainResult.createMessage":
      "The security domain add request has been submitted. This change usually takes a few minutes to propagate (platform side); poll queryEnv(action=\"domains\") every 10 seconds until Status is ENABLE, instead of sleeping a full 10 minutes at once.",
    "domainResult.createSuccess":
      "The target domain appears in the queryEnv(action=\"domains\") response with Status ENABLE.",
    "domainResult.deleteMessage":
      "The security domain delete request has been submitted. This change usually takes a few minutes to propagate; poll queryEnv(action=\"domains\") every 10 seconds until the target domain no longer appears, instead of sleeping several minutes at once.",
    "domainResult.deleteSuccess":
      "The target domain no longer appears in the queryEnv(action=\"domains\") response.",
    "domain.unsupportedActionType": "Unsupported action type: {action}",
    "domain.operationFailed": "Domain management operation failed: {message}",

    // ---- Device Flow authorization hints ----
    "deviceAuth.heading": "### Device Flow authorization info",
    "deviceAuth.uriNotice":
      "Show the full `verification_uri_complete` to the user first; do not truncate or rewrite the URL.",

    // ---- Credential permission boundary ----
    "credential.singleEnvNote":
      "Currently logged in with an env-level credential (single-environment permission, API Key or hosted authorization token). Only the bound envId{pinnedEnvId} is accessible; other environments or regions under the account are not visible. This is a credential permission boundary, not a missing environment. queryEnv(action=\"list\") automatically degrades to returning only the bound environment.",
    "credential.accountNote":
      "Currently logged in at account level. DescribeEnvs queries by region; when region is omitted the current region {currentRegion} is used. For other regions use queryEnv(action=\"list\", region=\"ap-singapore\"), or CLI: tcb env list -r ap-singapore.",
    "apiKey.camLimitation":
      "\n\n⚠️ Note: the temporary credential exchanged from this API Key cannot call management-plane APIs (CAM authorization fails), so management tools (queryEnv, queryAppAuth, manageAppAuth, etc.) will be unavailable. For full capabilities, switch to long-term key authentication with TENCENTCLOUD_SECRETID / TENCENTCLOUD_SECRETKEY.",

    // ---- Environment preparation after login ----
    "prepare.envReady": "Logged in. Environment: {envId}",
    "prepare.autoBound": "Logged in. Automatically bound the only environment: {envId}",
    "prepare.multipleEnvs":
      "Logged in, but multiple environments are available. Show the user a few options from env_candidates and let them pick an alias or envId; do not pick for them. Then call auth(action=\"set_env\", envId=...) and check auth(action=\"status\") again.",
    "prepare.noEnv":
      "This account has no CloudBase environment yet. Every account can activate one free trial environment, and you can create more on demand.\nActivate it in the console: {helpUrl}\nWhen it is ready, come back and say \"done\" — I will re-check and continue binding. If the console asks for real-name verification or CloudBase activation, follow the on-screen steps.",

    // ---- Environment list ----
    "list.currentEnvOnlyNote":
      "An environment is bound, so list returns only the current environment by default. To see other regions pass region (for example region=\"ap-singapore\"), or use CLI: tcb env list -r ap-singapore.",
    "list.singleEnvDegradedNote":
      "The current credential is env-level (hosted authorization credential bound to {envId}) and has no permission for the account-level environment list API, so the result is degraded to only the bound environment. To see all environments under the account, log in with a credential that has account-level permission.",
    "list.accountListPermissionDegradedNote":
      "The account-level environment list API returned invalid token (the current credential lacks permission for it), so the result is degraded to only the bound environment {envId}. To see all environments under the account, log in with a credential that has account-level permission.",

    // ---- queryEnv error enrichment ----
    "queryError.paramHeader":
      "Parameter error: the request failed server-side parameter validation. Check the arguments of this call:",
    "queryError.paramItem1":
      "1. Whether each value is within the allowed range (enum values, time granularity, count limits, etc.)",
    "queryError.paramItem2":
      "2. Whether each parameter format is correct and whether parameters that must be passed in pairs are complete",
    "queryError.paramItem3":
      "3. Whether all required parameters are provided and whether parameter names and types are correct",
    "queryError.paramItem4":
      "4. After fixing the parameters, call queryEnv(action=\"{action}\") again",
    "queryError.authHeader":
      "Authentication error: currently not logged in, or the authentication has expired.",
    "queryError.authAdvice":
      "The current credential failed server-side validation or has expired. Check the credential used by this connection and re-authorize; for a local MCP sign in again, for a hosted remote connection reconnect. Do not retry the same call repeatedly.",
    "queryError.permissionHeader":
      "Permission error: the current account may not have permission to access this resource.",
    "queryError.permissionAdvice":
      "Confirm: 1) the correct environment is selected 2) the account has the matching permission",
    "queryError.envHeader":
      "Environment error: the specified environment does not exist or is not accessible.",
    "queryError.envAdvice":
      "Confirm the bound environment ID is correct and the credential can access it; an environment-scoped credential can only reach its bound environment.",
    "queryError.tcbServiceNotEnabled":
      "CloudBase is not enabled for this Tencent Cloud account yet. Open {consoleDevUrl} to enable the service and complete the authorization, then call this tool again. Retrying the same call will not enable the service.",
    "queryError.tcbServiceEnabledScope":
      "CloudBase is enabled, but this credential can only access its bound environment. Use the queryEnv info action with an envId, or switch to an account-level credential. Do not keep retrying the environment list.",
    "queryError.tcbServiceUnknown":
      "The service state could not be confirmed. Check {consoleDevUrl} first: if CloudBase is enabled, use an envId-scoped API or an account-level credential; otherwise enable the service first.",
    "queryError.network": "Network error: check the network connection and retry later.",
    "queryError.usageHeader": "Failed to query environment resource usage. Suggestions:",
    "queryError.stepAuthStatus":
      "1. Call auth(action=\"status\") first to confirm the login state; if not logged in, run auth(action=\"start_auth\")",
    "queryError.stepListEnv":
      "2. Use queryEnv(action=\"list\") to confirm the envId is correct and accessible",
    "queryError.usageStep3":
      "3. Then call queryEnv(action=\"usage\", envId=\"<EnvId>\"); omit type to show all modules",
    "queryError.metricsHeader": "Failed to query environment monitoring metrics. Suggestions:",
    "queryError.metricsStep3":
      "3. Then call queryEnv(action=\"metrics\", envId=\"<EnvId>\", metricName=\"GatewayTraceEnvQPS\"); allowed metricName values: {names}",
    "queryError.metricsStep4":
      "4. startTime/endTime use the format YYYY-MM-DD HH:mm:ss and must be passed as a pair; period only supports 300/3600/86400",
    "queryError.generalHeader": "An error occurred while querying environment information. Suggestions:",
    "queryError.generalStep1": "1. Call auth(action=\"status\") first to confirm the login state",
    "queryError.generalStep2":
      "2. If not logged in, run auth(action=\"start_auth\") to complete authentication",
    "queryError.generalStep3": "3. Confirm the environment ID is correct and accessible",
    "queryError.wrapper":
      "[queryEnv/{action}] call failed: {message}\n\nSuggestions:\n{suggestions}",
    "queryError.unsupportedAction": "Unsupported query type: {action}",

    // ---- Price formatting ----
    "price.empty": "the price inquiry returned empty",
    "price.missingTotal": "the price inquiry response is missing the total price field",
    "price.estimatedReal": "estimated payable {currency}{amount}",
    "price.estimated": "estimated cost {currency}{amount}",
    "price.refundOnly": "refund {currency}{amount}",
    "price.refundSuffix": ", refund {currency}{amount}",
    "price.lineRealTotal": "- Payable total: {currency}{amount}",
    "price.lineTotal": "- Total: {currency}{amount}",
    "price.lineOriginal": "- List price: {currency}{amount}",
    "price.lineUnit": "- Unit price: {currency}{amount}",
    "price.lineDuration": "- Duration: {timeSpan} {timeUnit}",
    "price.lineRefund": "- Refund: {currency}{amount} (price difference returned on downgrade)",
    "price.lineFormula": "- Pricing formula: {formula}",

    // ---- Release method / doc links / billing disclosure ----
    "release.method": "manual destroy",
    "release.note":
      "An environment can be destroyed at any time after creation to stop billing. manageEnv currently provides no destroy action — destroy it manually in the console, or call manageEnv(action=\"listPackages\") to view other packages.",
    "docLink.package": "Monthly/yearly package overview",
    "docLink.billingItems": "Billable capability items",
    "docLink.resourcePointPrice": "Resource point pricing doc",
    "docLink.prepayExpiry": "Prepaid billing and release on expiry (Billing Center general)",
    "docLink.header": "Reference docs:\n{entries}",
    resourceListText:
      "Resource list:\n- CloudBase environment ×1 (includes base resources such as cloud database / cloud functions / cloud storage / static hosting / authentication)",
    billingItemsText:
      "Billing items:\n- Database capacity/calls · function calls/resources/traffic · storage read-write/CDN · gateway/auth/API calls · pay-as-you-go beyond QPS limits · logs",
    "billingMode.free":
      "Billing mode:\n- Free trial edition (about 3000 resource points granted monthly ≈ CNY 3, activated for CNY 0)\n- Paid packages: Personal / Standard / Enterprise / Enterprise Premium",
    "billingMode.paid":
      "Billing mode:\n- Paid packages: Personal / Standard / Enterprise / Enterprise Premium\n- The free trial edition must be activated in the console; this manageEnv(create) call only creates paid packages",
    "releaseDetail.header":
      "Resource release methods:\n- You can destroy the environment, disable pay-as-you-go and unsubscribe add-on resources in the console at any time",
    "releaseDetail.free":
      "- Free trial edition: valid for 1 month and can be renewed free for 1 more month; without renewal it goes service-suspended (data retained) → recycle bin for 1-7 days → released (data unrecoverable)",
    "releaseDetail.paidExpiry":
      "- Paid package not renewed at expiry: service-suspended (data retained) → recoverable from the recycle bin for 1-7 days → released (data unrecoverable)",
    "releaseDetail.paidManual":
      "- Manual destroy: takes effect immediately; make sure data is migrated or backed up first",
    "pricing.header": "Estimated cost:",
    "pricing.freeLine":
      "- Free trial edition: CNY 0 for this activation; once the free quota is exceeded you must upgrade to a paid package (the free edition does not support pay-as-you-go)",
    "pricing.freeUnit":
      "- Actual unit prices follow the resource point pricing doc (3000 resource points ≈ CNY 3)",
    "pricing.paidLine": "- Paid package: {summary}",
    "pricing.inquiryFailed":
      "⚠️ Price inquiry failed ({error}); please confirm in the console",
    "pricing.partialMissing": "- ⚠️ Some details are missing: {error}",
    "pricing.period":
      "- Billing cycle: about {period} month(s) (monthly/yearly); renewable or changeable at expiry",
    "pricing.overage":
      "- Overage can be billed pay-as-you-go separately (settled the next day); see the official docs for detailed billing items",

    // ---- auth tool output ----
    "auth.actionNotSupported": "The current IDE does not support auth(action=\"{action}\").",
    "auth.invalidSite":
      "Invalid site value: {site}. Allowed values: domestic (China site), intl (international site).",
    "auth.devicePending":
      "Device-code authorization in progress. Complete the browser authorization, then call auth(action=\"status\") again",
    "auth.deviceFailed":
      "The last authorization failed: {error}. Call auth(action=\"start_auth\") to retry; if it keeps failing, check the API Key/site configuration or the network.",
    "auth.notLoggedInCodeBuddy":
      "Not logged in. CodeBuddy does not yet support in-tool authentication; complete authentication externally, then call auth(action=\"status\") again.",
    "auth.notLoggedIn": "Not logged in. Call auth(action=\"start_auth\") first",
    "auth.notLoggedInPeriod": "Not logged in. Call auth(action=\"start_auth\") first.",
    "auth.apiKeyAutoLogin":
      "API Key authentication mode is in use; login completed automatically, no manual authorization needed.",
    "auth.apiKeyEnvExchangeFailed":
      "API Key authentication mode is configured, but exchanging it for temporary credentials failed.",
    "auth.apiKeyDiagEnv":
      "\n\nDiagnostics:\n- CLOUDBASE_ENV_ID: {envId}\n- CLOUDBASE_API_KEY: set (value not shown)\n- TCB_SITE: {site}\n- Exchange gateway region: {gatewayRegion}\n- Endpoint: {endpoint}\n\nPossible causes:\n1. The API Key has expired or was deleted\n2. The Endpoint is unreachable (network/DNS issue)\n3. CLOUDBASE_ENV_ID does not match the environment the API Key belongs to\n4. The API Key does not match the site: keys for international-site environments need TCB_SITE=intl (routed via the ap-singapore gateway); do not set intl for domestic-site environments (including the ap-guangzhou/ap-singapore regions)\n\nSuggestion: check that the CLOUDBASE_API_KEY (or the compatible CLOUDBASE_APIKEY) and CLOUDBASE_ENV_ID environment variables in the MCP configuration are correct.",
    "auth.gatewayRegionDefault":
      "ap-shanghai (domestic-site default; multi-region environments are all routed through it)",
    "auth.siteUnset": "(not set)",
    "auth.devicePendingBrowser":
      "Device-code authorization in progress. Open verification_uri in the browser and enter user_code to complete the authorization.",
    "auth.deviceInitFailed": "Device-code login initialization failed: {message}",
    "auth.deviceCodeMissing": "No device code info was returned; please retry device-code login",
    "auth.deviceStarted":
      "Device-code login started. Open verification_uri in the browser and enter user_code to complete the authorization. Once authorized, call auth(action=\"status\") again.",
    "auth.webPending":
      "Web authorization is in progress. Finish it in the local browser, then call auth(action=\"status\") again",
    "auth.webPendingBrowser":
      "Web authorization is in progress. Finish it in the local browser window (or enter the API Key there), then call auth(action=\"status\") again.",
    "auth.webStarted":
      "Local web authorization started. Finish it in the browser that opens automatically; if no browser opens, check the local browser settings and retry. Then call auth(action=\"status\") again.",
    "auth.webInitFailed": "Web authorization initialization failed: {message}",
    "auth.webStartTimeout": "Web authorization did not start: the local browser could not be launched",
    "auth.loginStateMissing": "No login state was obtained; please complete authentication first",
    "auth.apiKeyArgsRequired":
      "Both apiKey and apiKeyEnvId must be provided when action=login_by_api_key.",
    "auth.apiKeySuccess":
      "API Key authentication succeeded; temporary credentials obtained.",
    "auth.apiKeyExchangeFailed":
      "Failed to exchange the API Key for temporary credentials.",
    "auth.apiKeyDiagLogin":
      "\n\nDiagnostics:\n- CLOUDBASE_ENV_ID: {envId}\n- CLOUDBASE_API_KEY: set (value not shown)\n- TCB_SITE: {site}\n\nPossible causes:\n1. The API Key has expired or was deleted\n2. CLOUDBASE_ENV_ID does not match the environment the API Key belongs to\n3. The API Key does not match the site: keys for international-site environments need TCB_SITE=intl (routed via the ap-singapore gateway); do not set intl for domestic-site environments (including the ap-guangzhou/ap-singapore regions)\n4. Network connectivity issue\n\nSuggestion: check that the API Key and environment ID are correct.",
    "auth.apiKeyException": "API Key authentication error: {message}",
    "auth.setEnvIdRequired": "envId must be provided when action=set_env",
    "auth.credentialScopeLimited":
      "The current credential is environment-scoped (an environment API Key, or a hosted OAuth token issued for a single environment), so it can only bind the authorized environment {pinnedEnvId} and cannot switch to {envId}. This is a credential permission boundary, not a missing target environment.",
    "auth.envReady": "Environment bound successfully. Current env: {envId}",
    "auth.envReadyWithHint": "Environment bound successfully. Current env: {envId}{regionHint}",
    "auth.regionHint": ", region: {region}",
    "auth.regionHintUnverified":
      ". This envId was not confirmed in the probed regions, so it was bound directly by its unique ID; if later APIs still target the wrong region, set TCB_REGION or use queryEnv(action=\"list\", region=...)",
    "auth.logoutNotAllowedApiKey":
      "API Key authentication mode is in use, and the credential comes from the {varName} environment variable. This process neither set nor can remove that variable, so logout was skipped. To switch authentication methods, unset {varName} in your shell or remove it from the MCP client configuration, then restart.",
    "auth.logoutConfirmRequired": "confirm=\"yes\" must be passed when action=logout",
    "auth.loggedOut": "✅ Logged out",
    "auth.loggedOutProject":
      "✅ Removed this project's API Key login. An account login on this machine is still active; call logout again to sign out of it.",
    "auth.apiKeySwitchHintRemovable":
      "To switch to account login, run logout to remove this project's API Key, then start_auth.",
    "auth.apiKeySwitchHintExternal":
      "This key comes from an external environment variable and cannot be removed by MCP. To switch to account login, unset {varName} in your shell or client configuration and restart.",
    "auth.tempCredNotLoggedIn":
      "Not logged in. Complete management-plane authentication before fetching temporary credentials.",
    "auth.tempCredConfirmRequired":
      "confirm=\"yes\" must be passed explicitly when action=get_temp_credentials, to confirm that you want to export the current management-plane temporary credentials.",
    "auth.tempCredUnsupportedType":
      "The current login state is not an exportable temporary credential. Only temporary credentials obtained via Web / device login are supported; permanent key logins cannot be exported.",
    "auth.tempCredIncomplete":
      "The current login state lacks complete temporary credential fields; please log in again and retry.",
    "auth.tempCredReadyReveal":
      "The current management-plane temporary credentials are ready; take care not to leak them.",
    "auth.tempCredReadyMasked":
      "The current management-plane temporary credentials are ready; by default only a masked result is returned.",
    "auth.unsupportedAction": "Unsupported auth action: {action}",
    "auth.internalError": "auth execution failed: {message}",

    // ---- manageEnv output ----
    "manage.packagesSuccess": "Successfully retrieved the list of available packages.",
    "manage.missingPackageIdForPrice": "packageId is missing, cannot run a price inquiry",
    "manage.createHeader": "About to activate a CloudBase environment for you",
    "manage.createNotice": "This operation creates Tencent CloudBase environment resources.",
    "manage.createFreeNote":
      "Costs are incurred only for paid packages; the free trial edition is not charged immediately (about 3000 resource points granted monthly ≈ CNY 3).",
    "manage.createConfirmPrompt":
      "Review the configuration below, then pass confirm=\"yes\":",
    "manage.createAlias": "- Alias: {alias}",
    "manage.createPackage": "- Package: {packageId}",
    "manage.createResources": "- Resource types: {resources}",
    "manage.createDuration": "- Duration: {duration} month(s)",
    "manage.createRegion":
      "- Region: {region} (applied as X-TC-Region; determines where the new environment lives)",
    "manage.createExternalStorage":
      "- Shared storage bucket: {bucketName} (region {region}, BasePath {basePath}; applies to cloud storage only)",
    "manage.createRegionExplicitHint":
      "(You specified the region explicitly: pass the same region together with confirm=\"yes\" on the second call)",
    "manage.createExternalStorageRepeatHint":
      "(You passed shared bucket parameters: pass the same externalStorage together with confirm=\"yes\" on the second call; omitting it creates the environment with a dedicated bucket)",
    "manage.createExternalStorageRequiresStorage":
      "externalStorage applies to cloud storage only, so resources must include storage; otherwise the shared bucket configuration does not take effect",
    "manage.createAck":
      "☐ I understand that paid resources will be created and the billing rules apply, and confirm activation with the configuration above.",
    "manage.createCancelNote":
      "(To cancel or modify, do not pass confirm=\"yes\"; retry with different parameters instead)",
    "manage.createAckText": "I understand that paid resources will be created and the billing rules apply",
    "manage.createAliasRequired":
      "alias (environment alias) is required when creating an environment",
    "manage.createPackageRequired":
      "packageId (package ID) is required when creating an environment",
    "manage.createSuccess":
      "Environment created successfully! New environment ID: {envId}. Initialization may take a few minutes; poll queryEnv(action=\"info\", envId=\"{envId}\") until Status is normal.",
    "manage.notProvided": "(not provided)",
    "manage.unknownValue": "(unknown)",
    "manage.modifyArgsRequired": "envId and packageId are required when changing the package",
    "manage.modifyHeader":
      "Changing the package of environment {envId} requires your confirmation. Billing is not restarted immediately after the change, but it triggers a price-difference settlement or refund.",
    "manage.confirmPrompt": "Review the details, then pass confirm=\"yes\":",
    "manage.currentPackage": "- Current package: {packageName}",
    "manage.currentExpireTime": "- Current expiry time: {expireTime}",
    "manage.newPackage": "- New package: {packageId}",
    "manage.modifyPriceChange":
      "Estimated cost change: {summary} (the price difference/refund follows the bill)",
    "manage.modifyPriceFailed":
      "Estimated cost change: ⚠️ price inquiry failed ({error}); please confirm the price in the console",
    "manage.modifyPriceEmpty":
      "Estimated cost change: the price inquiry returned empty; please confirm the price in the console",
    "manage.modifyAck":
      "☐ I understand that the change triggers a price-difference settlement or refund, and confirm the change with the configuration above.",
    "manage.cancelNote": "(To cancel or modify, do not pass confirm=\"yes\")",
    "manage.modifyAckText":
      "I understand that the change triggers a price-difference settlement or refund",
    "manage.modifyEnvIdRequired": "envId is required when changing the package",
    "manage.modifyPackageIdRequired": "packageId is required when changing the package",
    "manage.modifySuccess":
      "The package of environment {envId} was successfully changed to {packageId}.",
    "manage.renewEnvIdRequired": "envId is required when renewing an environment",
    "manage.renewHeader":
      "Renewing environment {envId} requires your confirmation. Renewal is calculated by the current package type and extends the expiry time.",
    "manage.renewDuration": "- Renewal duration: {duration} month(s)",
    "manage.renewPrice": "Estimated cost: {summary}",
    "manage.renewPriceFailed":
      "Estimated cost: ⚠️ price inquiry failed ({error}); please confirm the price in the console",
    "manage.renewPriceEmpty":
      "Estimated cost: the price inquiry returned empty; please confirm the price in the console",
    "manage.renewAck":
      "☐ I understand that renewal extends the expiry time of the current package, and confirm the renewal with the configuration above.",
    "manage.renewAckText":
      "I understand that renewal extends the expiry time of the current package",
    "manage.renewSuccess": "Environment {envId} was successfully renewed for {duration} month(s).",
    "manage.wxideDomainUnsupported":
      "Environment security domain management is not available in the WeChat Developer Tools scenario. To configure a browser CORS allowlist, use another entry point (CloudBase MCP / console).",
    "manage.domainsRequired":
      "domains is required when action={action} (an array of host:port, for example [\"localhost:5173\"]). Before adding, use queryEnv(action=\"domains\") to check whether the browser's actual origin is already in the allowlist.",
    "manage.unsupportedAction":
      "Unsupported action: {action}. Supported actions: listPackages, create, modifyPlan, renew, addSecurityDomain, removeSecurityDomain.",
    "manage.listPackagesFailed":
      "Failed to query the package list (billing tag BillTags): {message}. You can view packages in the console instead, or call manageEnv(action=\"create\") directly with a known packageId (such as baas_personal).",
    "manage.operationFailed": "Environment management operation failed: {message}",
  },
);
