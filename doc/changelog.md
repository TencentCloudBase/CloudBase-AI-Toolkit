# 更新日志

CloudBase AI Toolkit 的版本流水，按发布时间倒序。每个版本点标题可查看完整发布说明。

## [v2.40.0](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.40.0) (2026-12-24)

本版本带来 auth_v4 用户管理、Supabase 迁移技能，以及云端模式下按实例隔离的稳定性改进。

- 新增 `manageAuthUsers`，在 auth_v4 环境下管理用户：列表、详情、创建、更新、删除（含封禁/解封、元数据合并、批量删除与软删除）；密码只进不出，不会出现在返回或日志里。
- `queryAppAuth` 增加邮件模板查询，`manageAppAuth` 增加模板重置；非 auth_v4 环境会直接给出 `CAPABILITY_UNAVAILABLE` 与旧版 `tcb user *` / 控制台的指引。
- 新增 `auth-users-cloudbase` 技能，默认走 MCP，必要时回退到 `tcb auth users`。

查看[完整发布说明](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.40.0)。

## [v2.39.2](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.39.2) (2026-12-20)

本版本新增网关安全防护规则的独立查询与配置能力，并统一了单次调用的环境解析与云托管存储挂载字段。

- `queryGateway(action="getSecurity")` 查询域名安全防护规则：传 `domain` 返回该域名的规则（支持 `ruleType=BASIC/PRECISE` 过滤），不传则返回自定义域名规则概览。
- `manageGateway(action="setSecurity")` 配置安全防护规则：可用 `ruleType` 只替换一类规则并保留另一类，`rules: []` 清空规则；默认域名与未接入域名会被拒绝。
- CLI 技能文档同步到新的 `tcb gateway ...` 命令族（domain / route / cache / cors / security / policy）。

查看[完整发布说明](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.39.2)。

## [v2.39.1](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.39.1) (2026-12-17)

本版本补齐失败回执里的原因和下一步指引，并把已上线的「继承泛域名」能力写进技能文档。

查看[完整发布说明](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.39.1)。

## [v2.39.0](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.39.0) (2026-12-16)

本版本把云函数镜像部署收敛到一套配置，补齐域名、环境与错误诊断能力，并修好了 Windows 上命令行和钩子的启动问题。

- 镜像部署新契约：`func.imageConfig` 统一管云端构建、本地构建和已有镜像部署；`imageUri` 可直接部署已有镜像，本地构建由 `deployBuild` 构建并推送，云端构建支持 dry-run 预览
- 部署函数时可设置 `func.installDependency`，由云端安装依赖；两段式上传改用 `tempCosObjectName` 回执
- 绑定自定义域名时可继承已有通配符域名

查看[完整发布说明](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.39.0)。

## [v2.38.4](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.38.4) (2026-12-10)

本版本集中修复云端会话与凭据边界，并补上报错回执里的查文档引导。

- 报错回执直接给出用 searchKnowledgeBase 查下一步的提示，遇到错误码不用自己猜。
- 微信小程序专家补齐成长计划与流量政策路由。

查看[完整发布说明](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.38.4)。

## [v2.38.3](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.38.3) (2026-12-04)

本版本修复了云托管两段式部署更新已有服务失败、以及更新时端口被改成默认值的问题，部署回执也更清楚地标明代码来源。

查看[完整发布说明](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.38.3)。

## [v2.38.2](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.38.2) (2026-12-04)

本版本修复了云托管两段式部署的上传地址问题，新增按环境能力执行工具的前置检查，并清理了已下线技能残留。

- 工具按当前环境的实际能力执行：环境不具备所需能力时会说明原因并给出可用工具；环境类型无法确认时拦下写操作、放行只读操作并提示结果可能不可用。

查看[完整发布说明](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.38.2)。

## [v2.38.1](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.38.1) (2026-12-04)

本版本下线了 AI Agent 相关能力，新增云托管两段式部署，并优化了错误回执、工具契约与启动速度。

- 支持两段式部署：上传代码包与发起部署分开进行，大体积代码包的上传更稳定。
- 失败回执补充错误码与凭证结果，环境未开通、密钥不可用等情况会给出对应指引。
- 控制台链接按站点生成，错误提示里的地址与当前站点一致。

查看[完整发布说明](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.38.1)。

## [v2.38.0](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.38.0) (2026-12-02)

本版本带来了新版云函数（V2）支持，并让登录、环境绑定与错误提示更好用。

- 支持新版云函数底座：Node.js 24 运行环境、按 CPU/内存成套选择的实例规格、通过网关调用函数；查询函数时会返回可用状态，余额不足时也会提示先检查可用性。
- 云托管环境开通改用新的初始化方式，开通后状态更稳定。
- API Key 登录支持本机网页授权，不必再把密钥粘进对话；授权页会预选好要用的环境，失败的密钥交换不再回显任何密钥内容。

查看[完整发布说明](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.38.0)。

## [v2.37.9](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.9) (2026-11-19)

本版本更新了文档地址的处理方式，并同步了云 API 参考页与分发产物。

查看[完整发布说明](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.9)。

## [v2.37.8](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.8) (2026-11-18)

本版本修复了临时密钥过期后的自动续期、定时触发器的写入行为，并更正了短信登录的引导说明。

查看[完整发布说明](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.8)。

## [v2.37.7](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.7) (2026-11-16)

本版本让本地 MCP 启动更稳，npm 包也更小；首次安装和后续更新都多了退路。

- 冷启动不再三次失败就退出，网络恢复后会继续尝试直到装好；连续失败的设备自动进入冷却，恢复后自动解除。
- 安装源依次尝试腾讯镜像、npmmirror 和官方源；显式指定内网源时只走该源。
- 直装不依赖本机 npm，支持代理环境；某个版本启动即崩溃时自动回退到上一个可用版本。

查看[完整发布说明](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.7)。

## [v2.37.5](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.5) (2026-11-07)

本版本调整用量查询的默认返回、对齐环境资源清单，并修正窄屏下的卡片排版。

查看[完整发布说明](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.5)。

## [v2.37.4](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.4) (2026-11-04)

本次更新修复了云函数配置更新在线上失败的问题，并同步了文档站的 IDE 选择器与接入页修复。

查看[完整发布说明](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.4)。

## [v2.37.3](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.3) (2026-11-04)

小程序 AI 技能补上多模态图片输入，票据、表单这类「拍一张就入库」的流程可以直接照着重写；查询认证状态也不会再顺手创建环境。

查看[完整发布说明](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.3)。

## [v2.37.2](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.2) (2026-11-04)

修正 MCP 资源点用量的口径与模块清单，让面板里的数字与控制台账单一致；插件不再把 skill 注入到无关的地方。

查看[完整发布说明](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.2)。

## [v2.37.1](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.1) (2026-11-03)

修复 MCP Apps 面板通过 `ui/message` 绑定环境，并按每次调用的面板语言渲染文案。

查看[完整发布说明](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.1)。

## [v2.37.0](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.0) (2026-11-03)

本版本重点加强诊断可读性、破坏性操作的 fail-closed，以及云函数 / PostgreSQL / 云托管路径上的可靠性，并补齐 Codex、通义千问与国内站连接器生态。

- MCP Apps 三张面板（环境、环境用量、部署产物）默认开启；品牌栏展示环境 ID，用量未知时不再提示积分文案
- 新增 Codex 插件变体（Agent Plugins 格式的 mcp.json）
- 支持从 CloudBase skills 构建通义千问技能市场上架包

查看[完整发布说明](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.0)。

## [v2.36.2](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.36.2) (2026-10-28)

这个版本修了两处会直接影响使用的问题——平台版环境在环境列表里看不到、环境 ID 上报不准，同时把技能文档补齐了一批（虚拟支付验签、PostgreSQL 推荐、企业接入）。

查看[完整发布说明](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.36.2)。

## [v2.36.1](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.36.1) (2026-10-21)

这个版本修掉了云函数日志必然失败、网关清缓存返回假任务两个问题，把托管 MCP 变成插件默认接入方式，并给网关管理补上了完整的路由配置能力。

- `manageGateway` 支持完整的 HTTP 路由配置：新增对象存储上游、路径改写、QPS 策略、安全域名开关与扩展配置，域名级补充协议与域名扩展
- 新增「清除缓存」动作与清除任务查询；更新单条路由时不会再把没改的 CORS、路径改写、限流等配置顺手重置掉
- 插件与 IDE 预设默认连托管端点，本地 stdio 保留为兜底：API Key 账号、需要同时覆盖国内与国际站、以及托管未注册的工具（本地文件上传下载、模板下载、云托管、声明式部署）

查看[完整发布说明](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.36.1)。

## [v2.36.0](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.36.0) (2026-10-19)

这一版带来三张 MCP Apps 面板（实验性、默认关闭），并把删除前的确认扩展到 SQL 与云 API 的删除动作。

- 三张卡：起步（连接状态 + 环境列表，点一行就切过去）、环境用量（资源点、套餐、分模块、指标曲线）、部署产物（访问地址、一键打开、重新部署）
- 默认关闭，`CLOUDBASE_MCP_UI=on` 打开；不设、`off` 或拼错都按关闭处理，工具返回始终是普通 JSON 文本
- 环境列表默认列前 5 个并说明「共 37 个环境」，展开在卡片内滚动；服务端只给 20 个时明说「还有 17 个没列出来」

查看[完整发布说明](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.36.0)。

## [v2.35.2](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.35.2) (2026-10-13)

本次发布把「第一次用」这条路铺平：`initialize` 自带使用说明、远程接入默认走 OAuth，另外修了两处 skill 与工具描述的问题。

- `initialize` 响应现在带服务端 `instructions`：先调一次 `auth(status)`（只读、无参数）、登录与绑定环境的顺序、可直接照抄的问法，以及一句「不要凭记忆猜 API，先读 Skill 或查知识库」
- 没有环境时，提示国内站新用户可以免费开通一个体验环境
- 同样几句也写进 `auth` 的工具描述，不注入 `instructions` 的客户端一样看得到

查看[完整发布说明](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.35.2)。

## [v2.35.1](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.35.1) (2026-10-10)

本次发布把托管 MCP 改成每请求独立的无状态实例、收紧了工具面与技能索引的取名规则，并给每个 skill 包补上许可文件，同时修掉一批登录态、套餐取值与部署校验的问题。

- 托管 MCP 的每个请求使用独立 transport，客户端元数据按凭据隔离缓存，多副本或滚动发布期间同一次调用不再被拆到两个进程上
- 托管服务器默认启用的插件集与本地一致（此前会单独隐藏反馈工具）
- 新增 MCP 参考 Skill：远程端点、`site` / `region`、插件开关、工具 schema 与 mcporter 用法集中在一处

查看[完整发布说明](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.35.1)。

## [v2.34.7](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.34.7) (2026-09-30)

本次更新集中打磨云函数部署与可观测性，并首次搭起评测（Evals）能力与内置反馈插件。

- 部署支持「两段式 ZIP 上传」：先取预签名地址直传代码包，再提交部署，代码包体积不再受单次请求限制（#1084）
- 新增 `createLogService` 工具，并支持查询 MySQL 慢日志与错误日志（#1076）
- 新增 CloudBase Evals 脚手架与首批评测场景（#1093）

查看[完整发布说明](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.34.7)。

## [v2.34.8](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.34.8) (2026-09-30)

本次为小幅更新：云函数两段式部署补上上传目标校验，公开评测演练改为直接给出得分。

- 公开演练改为指向一个评分任务，跑完可直接看到得分（#1113）

查看[完整发布说明](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.34.8)。

## [v2.34.6](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.34.6) (2026-09-21)

- 支持发布函数版本、查询别名、更新别名路由配置：可以把新版本发出来，再按别名把流量切过去，灰度与回滚都不用改调用方代码。
- `callCloudApi` 新增备案（ICP）service；`cloud-api-operations` 技能同步补上「备案提交前自查与等待期查询」流程：从环境是否支持备案、当前能否提交、预计等待时长到域名/主体状态，逐步列出用哪个接口…

查看[完整发布说明](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.34.6)。

## [v2.34.5](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.34.5) (2026-09-20)

- `manageEnv(action="create")` 支持指定共享 COS 桶（`externalStorage`：桶名 / 地域 / 路径前缀）。同一账号下创建大量环境时，可让多个环境共用一个桶、按前缀隔离文件
- 共享桶环境现在能被正确识别：此前 `Bucket` 为空会让工具认为「没有云存储 / 静态托管」，导致 `manageHosting(action="upload")` 失败、`managePermissions` 拒绝授权；现在桶名为空但…
- `queryCloudRun` 新增 `action="getManageTask"`：可以查询发布任务是什么、什么时候开始、是否卡住。此前 7 个 action 里没有一个能查任务状态，遇到「已有发布任务运行中」只能盲等或盲重试

查看[完整发布说明](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.34.5)。

## [v2.34.4](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.34.4) (2026-09-16)

- 新增 PostgreSQL 访问模式最佳实践 skill：批量读写、索引与 EXPLAIN、RLS 角色门禁、上线容量规划
- `searchKnowledgeBase` 内联的 skill / OpenAPI 清单改为按需返回，43 个工具的常驻 schema 由 139,627 字符降到 126,880 字符（-9.1%）；技能自身的触发描述改成一次调用取回，不…
- 文档站新增 WorkBuddy AI 工作台视频教程（BV1jDtx6GE7E）

查看[完整发布说明](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.34.4)。

## [v2.34.3](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.34.3) (2026-09-14)

&gt; 影响面：只放宽入参类型、增加前置校验与修正文案，不改变既有合法调用的语义；`{layerName}` / `{region}` 仍是有意的格式占位符。

查看[完整发布说明](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.34.3)。

## [v2.34.2](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.34.2) (2026-09-13)

&gt; 影响面：只改提示文案与建议参数，不动 schema 与参数语义，无兼容性影响。

查看[完整发布说明](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.34.2)。

---

完整历史见 [GitHub Releases](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases)。

