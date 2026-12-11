import { defineModule } from "../types.js";

/**
 * MCP Apps 环境资源用量面板（`ui://cloudbase/env-credits`）的文案。
 *
 * 与 `mcpUi.ts`（入口面板）同一套纪律：
 *   1. 面板 HTML 是**近静态模板 + 词典注入**：模板串只含 ASCII 结构与占位符，
 *      所有句子来自这里，按实例语言在 resources/read 时求值；
 *   2. 面板**不执行计费**：主行动只把一句话交给会话（messages.*），
 *      由 CloudBase 技能继续引导；支付类动作（PayDeals）不在此面板射程内；
 *   3. **面向用户，不面向实现**：正文不出现内部枚举与字段名
 *      （`trial` / `single_env` / `CreditsValue` 等），套餐名、模块名一律走映射；
 *      认不出来的原始值照原样显示（宁可不译，不要译错）。
 *
 * **说明句（`hint.*`）三条判据**——加任何一句之前，逐条对照：
 *   A. **没有新信息就不写**。状态词已经说清的事，说明句不再重复。判据是"这句话里有没有
 *      用户从别的部件读不到的内容"。典型违规：「本月资源点充足」（状态词就是"用量正常"）、
 *      「本月资源点已使用 55%」（数字行和进度条都有）。**说明句只承担状态词之外的后果**，
 *      例如"体验版为什么只能升级""耗尽后服务为什么还在跑"。
 *   B. **界面已有的，文字不重复**。模块名在「分模块用量」那几行列着，说明句再列一遍
 *      就是用文字复述界面结构；百分比、套餐名、剩余天数同理。
 *   C. **要用户做的事，给控件不给祈使句**。"请去掉筛选重查"这类句子，卡片上没有对应入口，
 *      写了等于没解决——该给按钮（`action.*` + `message.*`），或者干脆不说。
 *
 * 四分支（体验版耗尽 / 付费版耗尽 / 套餐到期 / 账户欠费）的判别与结论话术
 * 以 `specs/credits-exhaustion-guidance/handoff-to-elicitation-confirmations.md` §5 为准，
 * 改动需两侧同步。
 */
export const mcpUiCredits = defineModule(
  {
    resourceTitle: "环境资源用量",
    resourceDescription: "资源点与套餐用量（只读）",

    // 品牌条
    "brand.copyEnvId": "复制环境 ID",

    // 卡片
    title: "环境资源用量",
    "field.credits": "资源点",
    "field.payg": "按量用量",
    "field.package": "资源包抵扣",
    "field.plan": "套餐",
    "field.place": "地域",
    "field.modules": "分模块消耗",
    "modules.total": "合计 {n} 点",
    "modules.inPlan": "模块消耗 {n} 点 · 环境套餐内 {m} 点",
    "modules.inPlanEstimate": "模块消耗 {n} 点 · 环境套餐内约 {m} 点",
    "modules.filtered": "明细按所选模块展示 · 顶部为环境用量",
    "modules.filteredEmpty": "所选模块暂无可展示的消耗 · 顶部为环境用量",
    "credits.estimate": "按明细估算",
    "field.balance": "账户余额",
    "fold.raw": "查看原始返回",
    "value.unavailable": "—",

    // 状态词（四分支 + 未确认）
    "state.unknown": "用量尚未确认",
    // 只描述事实、不下判断：这一栏在别的分支里是结论（"用量正常""已用尽"），
    // 筛选视图给不出结论，就不假装给结论。范围由标题下的 chip 承担。
    "state.filtered": "部分数据",
    // 不再从「读不出用量」推断「非资源点环境」：计费类型应由服务端明确字段判定，
    // 前端读不出数据时只显示「用量尚未确认」。此 key 保留（双语对称）但不再使用，置空。
    "state.notCredits": "",
    "state.normal": "用量正常",
    "state.nearLimit": "用量接近上限",
    "state.trialExhausted": "体验版已用尽",
    "state.stopped": "资源点已用尽",
    "state.expired": "套餐已到期",
    "state.arrears": "账户欠费",

    // 分隔符（模板串保持纯 ASCII，连接符一律走词典）
    "title.sep": " · ",
    "modules.sep": " · ",
    "value.currency": "¥",

    // 说明句（四分支 + 未确认）
    // 空串 = 这一条此刻不该出现，由 CSS :empty 收起。notCredits/switchEnv 一组随
    // 「不再猜测计费类型」一并停用，只保留 key 维持中英对称。
    "hint.unknown": "",
    "hint.notCredits": "",
    "hint.unknownWithUsage": "这份合计不完整，未与套餐比较。",
    "hint.filtered": "",
    "hint.normal": "",
    "hint.nearLimit": "",

    // 说明句（四分支）
    "hint.trialExhausted": "体验版不支持资源包与按量计费。",
    "hint.stopped": "有资源包或按量计费时，服务可能仍在运行。",
    "hint.expired": "期内续费可恢复。",
    "hint.arrears": "将影响套餐变更与续费；资源点充足时业务不受影响。",
    "expired.note": "隔离期剩余 {days} 天（第 15 天销毁）",

    // 行动（一屏一个主行动 + 一个复制链接的次行动）
    "action.upgrade": "升级付费套餐",
    "action.recommendRestore": "查看恢复方案",
    "action.renew": "立即续费",
    "action.guidedTopup": "前往充值",
    "action.openConsole": "打开控制台",
    "action.nearLimit": "查看优化建议",
    // 标签行末尾的清除入口：它替换掉的就是同一行那几个模块标签，位置本身就是说明。
    "action.allModules": "全部模块",
    "action.switchEnv": "",
    "message.nearLimit": "当前环境资源点已使用 {pct}%，请分析可优化项并比较套餐。",
    "message.switchEnv": "",
    // chip 点下去交给会话的那句话：动作由会话执行，面板只负责说出"要全量"。
    "message.queryAllModules": "请重新查询这个环境的用量，这次不要按模块筛选，查全部模块。",
    "copy.copied": "已复制",
    "copy.failed": "未能写入剪贴板，请手动复制。",
    "message.failed": "无法直接发送到会话；文案已复制，请粘贴发送。",
    "action.openExpense": "打开费用中心",
    "action.copiedConsole": "未能打开，链接已复制；无计费权限时可转交主账号管理员",
    "action.copiedExpense": "未能打开，链接已复制；无计费权限时可转交主账号管理员",

    // 交给会话的请求（按钮 → ui/message 的原文，技能按这些入口组织引导）
    "message.upgrade": "请说明付费套餐，并将本环境从体验版升级。",
    "message.restore": "本环境资源点已用尽，请比较升配、资源包与按量计费。",
    "message.renew": "本环境套餐已到期，请协助续费。",
    "message.topup": "本环境账户欠费，请引导至费用中心充值。",

    // 模块名（分模块用量）
    "module.functions": "云函数",
    "module.database": "数据库",
    "module.storage": "存储",
    "module.ai": "AI",
    "module.auth": "身份认证",
    "module.api": "API 调用",
    "module.http": "HTTP 网关",
    "module.hosting": "托管",
    "module.workflow": "工作流",
    "module.other": "其它",
    // 指标（模块下一层）：名字是云 API 原始码，不翻译；这两条只负责"还能展开/收起"和"还有几条"。

    // 套餐名（仅有这五种）
    "plan.trial": "免费体验版",
    "plan.personal": "个人版",
    "plan.standard": "标准版",
    "plan.enterprise": "企业版",
    "plan.enterpriseAdvanced": "企业高级版",

    // ---- 监控指标卡（queryEnv(action=metrics)：同一资源按 kind 分派的第二个视图）----
    // 指标人话名（枚举 ↔ 词典键；未列出的枚举一律退化为 metric.generic，绝不打印原始码）
    "metric.generic": "环境指标",
    "metric.GatewayTraceEnvQPS": "环境网关 QPS",
    "metric.EnvQPSAll": "环境总 QPS",
    "metric.FunctionInvocation": "函数调用次数",
    "metric.FunctionError": "函数错误次数",
    "metric.FunctionTimeout": "函数超时次数",
    "metric.FunctionThrottle": "函数限流次数",
    "metric.FunctionDuration": "函数执行耗时",
    "metric.FunctionConcurrentExecutions": "函数并发数",
    "metric.DbRead": "数据库读次数",
    "metric.DbWrite": "数据库写次数",
    "metric.DbSizepkg": "数据库存储用量",
    "metric.MysqlCpuUsageRate": "MySQL CPU 使用率",
    "metric.MysqlMemoryUse": "MySQL 内存使用",
    "metric.MysqlStorageUsage": "MySQL 存储用量",
    "metric.MysqlQps": "MySQL QPS",
    "metric.MysqlSlowQueries": "MySQL 慢查询",
    "metric.MysqlDbConnections": "MySQL 连接数",
    "metric.TkeCpuUsedService": "云托管 CPU 使用",
    "metric.TkeMemUsedService": "云托管内存使用",
    "metric.TkeQPSService": "云托管 QPS",
    "metric.TkeHttpErrorService": "云托管 HTTP 错误",
    "metric.TkeInvokeNumService": "云托管调用次数",

    // 状态（三态：有数据 / 无流量 / 查询失败）
    // 指标单位（词表来自云开发控制台的真实呈现：调用次数（次）/ 运行时间（ms）/
    // 资源用量（GBs）/ 资源用量（CU），以及套餐用量页的 GB / KB / 万次 / %）
    // 控制台原文：QPS 页「当前环境QPS（每秒请求量）」、仪表盘云函数视图「并发执行个数（个）」
    // ⇒ 新增两个词按原文转写（英文取 req/s、items，控制台英文界面未核到时的稳妥写法）
    "metric.unit.perSec": "次/秒",
    "metric.unit.item": "个",

    "metric.unit.count": "次",
    "metric.unit.ms": "ms",
    "metric.unit.gbs": "GBs",
    "metric.unit.cu": "CU",
    "metric.unit.gb": "GB",
    "metric.unit.percent": "%",

    // 单位摆放（跟控制台一致：单位写在指标名后的括号里）
    "metric.unitWrap": "{label}（{unit}）",
    // 数值后缀的拼接：中文紧贴（18次），英文要留空格（18 items）
    "metric.unitSuffix": "{value}{unit}",

    "metric.state.data": "有数据",
    "metric.state.noData": "无流量",
    "metric.state.failed": "查询失败",

    // 说明句
    "metric.hint.data": "所选时段内该指标有数据。",
    "metric.hint.noData": "所选时段内该指标没有数据。",
    "metric.hint.failed": "这次查询没有拿到数据；可以先重试，或去日志看这段时间有没有报错。",

    // 字段标签
    "metric.field.name": "指标",
    "metric.field.value": "数值",
    "metric.field.note": "说明",
    "metric.field.latest": "最新值",
    "metric.field.peak": "峰值",
    "metric.field.avg": "平均",
    "metric.field.window": "样本数",

    // 行动（一屏一个主行动）
    // 三态各自的动作（动作腔；noData 最接近流失，不许说"异常"）
    "metric.action.data": "查看这段数据",
    "metric.action.noData": "去日志看这段时间有没有请求",
    "metric.action.failed": "重试这次查询",
    "metric.message.data": "帮我解释这段时间「{metric}」这条曲线的变化",
    "metric.message.noData": "这段时间「{metric}」没有数据，帮我看看是不是没有请求进来",
    "metric.message.failed": "刚才查「{metric}」失败了，帮我重试并看看原因",

    // 值拼接（模板串保持纯 ASCII，连接一律走词典）
    "metric.every": "每 {period} 采样",
    "metric.samples": "{n} 个样本",
    "metric.period.minute": "5 分钟",
    "metric.period.hour": "1 小时",
    "metric.period.day": "1 天",
  },
  {
    resourceTitle: "Environment usage",
    resourceDescription: "Credits and plan usage (read-only)",

    "brand.copyEnvId": "Copy environment ID",

    title: "Environment usage",
    "field.credits": "Credits",
    "field.payg": "Pay-as-you-go",
    "field.package": "Resource pack",
    "field.plan": "Plan",
    "field.place": "Region",
    "field.modules": "Spend by module",
    "modules.total": "Total {n} points",
    "modules.inPlan": "Module consumption: {n} points · Environment in-plan usage: {m} points",
    "modules.inPlanEstimate": "Module consumption: {n} points · Estimated environment in-plan usage: {m} points",
    "modules.filtered": "The breakdown is filtered. The headline covers the whole environment.",
    "modules.filteredEmpty": "There is no consumption to display for the selected modules. The headline covers the whole environment.",
    "credits.estimate": "Estimated from usage details",
    "field.balance": "Account balance",
    "fold.raw": "View raw response",
    "value.unavailable": "-",

    "state.unknown": "Usage not confirmed",
    "state.filtered": "Partial data",
    "state.notCredits": "",
    "state.normal": "Usage is within plan",
    "state.nearLimit": "Usage near the limit",
    "state.trialExhausted": "Trial exhausted",
    "state.stopped": "Credits exhausted",
    "state.expired": "Plan expired",
    "state.arrears": "Account in arrears",

    "title.sep": " - ",
    "modules.sep": ", ",
    "value.currency": "CNY ",

    "hint.unknown": "",
    "hint.notCredits": "",
    "hint.unknownWithUsage": "This total is incomplete, so it is not compared with the plan.",
    "hint.filtered": "",
    "hint.normal": "",
    "hint.nearLimit": "",

    "hint.trialExhausted": "The trial plan does not support credit packs or pay-as-you-go.",
    "hint.stopped": "With a credit pack or pay-as-you-go, the service may still run.",
    "hint.expired": "Renew within the isolation period to restore.",
    "hint.arrears": "Arrears block plan changes and renewal; service is unaffected while credits remain.",
    "expired.note": "{days} days left in isolation (destroyed on day 15)",

    "action.upgrade": "Upgrade plan",
    "action.recommendRestore": "View recovery options",
    "action.renew": "Renew now",
    "action.guidedTopup": "Go to top-up",
    "action.openConsole": "Open console",
    "action.nearLimit": "Review savings",
    "action.allModules": "All modules",
    "action.switchEnv": "",
    "message.nearLimit": "Credits for this environment are {pct}% used. Analyze savings and plan options.",
    "message.switchEnv": "",
    "message.queryAllModules":
      "Re-query this environment's usage, this time without a module filter (all modules).",
    "copy.copied": "Copied",
    "copy.failed": "Could not write to the clipboard; copy manually.",
    "message.failed": "Cannot post to the conversation. Text copied; paste to send.",
    "action.openExpense": "Open billing center",
    "action.copiedConsole":
      "Could not open; link copied. Without billing permission, forward to the account admin.",
    "action.copiedExpense":
      "Could not open; link copied. Without billing permission, forward to the account admin.",

    "message.upgrade": "Explain paid plans and upgrade this environment from trial.",
    "message.restore":
      "Credits for this environment are exhausted. Compare plan upgrade, credit pack, and pay-as-you-go.",
    "message.renew": "The plan for this environment has expired. Assist with renewal.",
    "message.topup": "This environment's account is in arrears. Guide me to billing for top-up.",

    "module.functions": "Cloud Functions",
    "module.database": "Database",
    "module.storage": "Storage",
    "module.ai": "AI",
    "module.auth": "Identity",
    "module.api": "API calls",
    "module.http": "HTTP gateway",
    "module.hosting": "Hosting",
    "module.workflow": "Workflow",
    "module.other": "Other",

    "plan.trial": "Free trial",
    "plan.personal": "Personal",
    "plan.standard": "Standard",
    "plan.enterprise": "Enterprise",
    "plan.enterpriseAdvanced": "Enterprise Advanced",

    "metric.generic": "Environment metric",
    "metric.GatewayTraceEnvQPS": "Gateway QPS",
    "metric.EnvQPSAll": "Environment QPS",
    "metric.FunctionInvocation": "Function invocations",
    "metric.FunctionError": "Function errors",
    "metric.FunctionTimeout": "Function timeouts",
    "metric.FunctionThrottle": "Function throttles",
    "metric.FunctionDuration": "Function duration",
    "metric.FunctionConcurrentExecutions": "Function concurrency",
    "metric.DbRead": "Database reads",
    "metric.DbWrite": "Database writes",
    "metric.DbSizepkg": "Database storage",
    "metric.MysqlCpuUsageRate": "MySQL CPU usage",
    "metric.MysqlMemoryUse": "MySQL memory usage",
    "metric.MysqlStorageUsage": "MySQL storage usage",
    "metric.MysqlQps": "MySQL QPS",
    "metric.MysqlSlowQueries": "MySQL slow queries",
    "metric.MysqlDbConnections": "MySQL connections",
    "metric.TkeCpuUsedService": "CloudRun CPU usage",
    "metric.TkeMemUsedService": "CloudRun memory usage",
    "metric.TkeQPSService": "CloudRun QPS",
    "metric.TkeHttpErrorService": "CloudRun HTTP errors",
    "metric.TkeInvokeNumService": "CloudRun invocations",

    "metric.unit.perSec": "req/s",
    "metric.unit.item": "items",

    "metric.unit.count": "times",
    "metric.unit.ms": "ms",
    "metric.unit.gbs": "GBs",
    "metric.unit.cu": "CU",
    "metric.unit.gb": "GB",
    "metric.unit.percent": "%",

    "metric.unitWrap": "{label} ({unit})",
    "metric.unitSuffix": "{value} {unit}",

    "metric.state.data": "Has data",
    "metric.state.noData": "No traffic",
    "metric.state.failed": "Query failed",

    "metric.hint.data": "This metric has data in the selected window.",
    "metric.hint.noData": "This metric has no data in the selected window.",
    "metric.hint.failed": "This query returned no data; retry it, or check the logs for errors in this period.",

    "metric.field.name": "Metric",
    "metric.field.value": "Value",
    "metric.field.note": "Note",
    "metric.field.latest": "Latest",
    "metric.field.peak": "Peak",
    "metric.field.avg": "Average",
    "metric.field.window": "Samples",

    "metric.action.data": "View this data",
    "metric.action.noData": "Check the logs for requests in this period",
    "metric.action.failed": "Retry this query",
    "metric.message.data": "Walk me through this curve for {metric} in the selected window",
    "metric.message.noData": "There is no data for {metric} in this window - check whether requests ever arrived",
    "metric.message.failed": "The last {metric} query failed - retry it and tell me why",

    "metric.every": "every {period}",
    "metric.samples": "{n} samples",
    "metric.period.minute": "5 minutes",
    "metric.period.hour": "1 hour",
    "metric.period.day": "1 day",
  },
);
