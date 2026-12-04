import { defineModule } from "../types.js";

/**
 * MCP Apps 入口面板（`ui://cloudbase/get-started`）的文案。
 *
 * 三条硬约束决定了这里的形状：
 *   1. 面板 HTML 是**近静态模板 + 词典注入**：HTML 模板串只含 ASCII 结构与占位符，
 *      所有句子来自这里，按实例语言在 resources/read 时求值；
 *   2. 面板是**无密钥入口**：只展示状态与环境列表；只读调用仅 `auth(action:"status")`，
 *      绑环境走 `ui/message` 交给会话（不在面板里直接 `set_env`），
 *      任何密钥类字段（secretId / apiKey / token）都不属于这个面板的内容；
 *   3. **面向用户，不面向实现**：面板正文里不出现内部枚举（`domestic` / `single_env` /
 *      `ap-shanghai` / `READY` / `auth(status)` 等），站点、地域、凭据范围一律翻成人话；
 *      认不出来的原始值照原样显示（宁可不译，不要译错）。
 *
 * 地名与凭据范围的映射是**逐个 code 一个 key**（`region.apShanghai`），
 * 由资源层组装成面板脚本里的查表对象；词典本身是这些 code 唯一合法的落点。
 */
export const mcpUi = defineModule(
  {
    resourceTitle: "环境",
    resourceDescription: "当前连接与环境。",

    title: "环境",
    "subtitle.unknown": "欢迎使用 CloudBase。",
    "subtitle.loggedOut": "登录后就能读写这个账号下的环境。",
    "subtitle.pending": "在浏览器里完成登录即可。",
    "subtitle.failed": "登录没有完成，可以再试一次。",
    "subtitle.unbound": "选一个环境开始。",
    "subtitle.ready": "已经可以开始干活了。",

    "status.title": "连接状态",
    // 这几个过程态的状态词对本版用户没有增量信息（下一步按钮/引导已经说明该做什么），
    // 置空串由 :empty 收起，不再占一条状态栏。空串是词典里「这一条此刻不该出现」的约定值。
    "status.unknown": "",
    "status.unknownHint": "",
    "status.loggedOut": "",
    "status.loggedOutHint": "",
    "status.loggedIn": "",
    "status.unboundHint": "还没有绑定环境",
    "status.connected": "已连接",
    "status.connectedHint": "",
    "status.pending": "",
    "status.pendingHint": "",
    "status.failed": "登录没有完成",
    "status.failedHint": "需要重新登录",
    "status.place": "地域",
    "status.placeUnknown": "未知",
    "status.scope": "范围",
    "status.scopeAfterLogin": "登录后显示",
    "status.envId": "环境 ID",
    "status.unset": "未绑定",
    "status.raw": "查看原始返回",

    "place.open": "（",
    "place.close": "）",

    "site.domestic": "中国站",
    "site.intl": "国际站",
    "region.apShanghai": "上海",
    "region.apGuangzhou": "广州",
    "region.apBeijing": "北京",
    "region.apNanjing": "南京",
    "region.apChengdu": "成都",
    "region.apHongkong": "中国香港",
    "region.apSingapore": "新加坡",
    "region.naSiliconvalley": "美国西部（硅谷）",
    "region.euFrankfurt": "德国（法兰克福）",
    "scope.account": "账号",
    "scope.singleEnv": "当前环境",

    "next.title": "下一步",
    "next.label.unknown": "先连接 CloudBase：",
    "next.label.loggedOut": "要连接这个环境，先登录：",
    "next.label.pending": "登录正在进行：",
    "next.label.failed": "登录没有成功：",
    "next.label.unbound": "接下来选一个环境：",
    "next.label.unboundList": "在上面点一个环境，切换请求会交给会话：",
    "next.label.ready": "",
    "next.why.unknown": "",
    "next.why.loggedOut": "",
    "next.why.pending": "",
    "next.why.failed": "",
    "next.why.unbound": "",
    "next.why.ready": "",
    "next.action.login": "登录 CloudBase",
    "next.action.connect": "连接 CloudBase",
    "next.action.selectEnv": "选择一个环境",
    "next.action.refresh": "重新检查",

    "message.login": "请帮我登录 CloudBase 并绑定一个环境。",
    "message.connect": "帮我连接 CloudBase：还没登录就发起授权，已经登录就选一个环境完成绑定。",
    "message.selectEnv": "请帮我选择并绑定一个 CloudBase 环境。",
    "message.bindEnv": "请切换到 {alias}（{envId}）并绑定到当前会话。",

    "env.title": "环境",
    "env.hint": "",
    "env.ready": "可用",
    "env.unavailable": "不可用",
    "env.more": "只显示了前 {shown} 个。",
    "env.showAll": "显示全部",
    "env.collapse": "收起",
    "env.restHidden": "还有 {n} 个没列出来；直接说环境名也能切。",
    "env.allShown": "共 {total} 个环境。",
    "env.moreTotal": "共 {total} 个环境，只显示了前 {shown} 个。",
    "env.failed": "这条切换请求没能交给会话；文字已复制，粘贴到输入框发送即可。",

    "action.pending": "正在检查…",
    "action.sent": "已交给会话…",
    "action.error": "重新检查没有完成。可以直接在会话里说「查一下 CloudBase 登录状态」。",
    "message.failed": "这个面板不能直接发消息给会话；文字已复制，粘贴到输入框发送即可。",
    "action.timeout": "没有拿到返回。可以直接在会话里说「查一下 CloudBase 登录状态」。",

    "link.docs": "文档",
    "link.github": "GitHub",
    "link.failed": "没能直接打开，地址是 {url}",

  },
  {
    resourceTitle: "Environment",
    resourceDescription: "Connection and environment.",

    title: "Environment",
    "subtitle.unknown": "Welcome to CloudBase.",
    "subtitle.loggedOut": "Sign in to work with the environments in this account.",
    "subtitle.pending": "Finish signing in in your browser.",
    "subtitle.failed": "Sign-in did not finish. You can try again.",
    "subtitle.unbound": "Pick an environment to start.",
    "subtitle.ready": "Ready to go.",

    "status.title": "Connection status",
    "status.unknown": "",
    "status.unknownHint": "",
    "status.loggedOut": "",
    "status.loggedOutHint": "",
    "status.loggedIn": "",
    "status.unboundHint": "no environment bound yet",
    "status.connected": "Connected",
    "status.connectedHint": "",
    "status.pending": "",
    "status.pendingHint": "",
    "status.failed": "Sign-in did not finish",
    "status.failedHint": "sign in again",
    "status.place": "Region",
    "status.placeUnknown": "Unknown",
    "status.scope": "Scope",
    "status.scopeAfterLogin": "Shown after login",
    "status.envId": "Environment ID",
    "status.unset": "not bound",
    "status.raw": "View raw response",

    "place.open": " (",
    "place.close": ")",

    "site.domestic": "China",
    "site.intl": "International",
    "region.apShanghai": "Shanghai",
    "region.apGuangzhou": "Guangzhou",
    "region.apBeijing": "Beijing",
    "region.apNanjing": "Nanjing",
    "region.apChengdu": "Chengdu",
    "region.apHongkong": "Hong Kong, China",
    "region.apSingapore": "Singapore",
    "region.naSiliconvalley": "US West (Silicon Valley)",
    "region.euFrankfurt": "Germany (Frankfurt)",
    "scope.account": "Account",
    "scope.singleEnv": "Current environment",

    "next.title": "Next step",
    "next.label.unknown": "Connect CloudBase first:",
    "next.label.loggedOut": "To connect this environment, sign in first:",
    "next.label.pending": "Sign-in is in progress:",
    "next.label.failed": "Sign-in did not succeed:",
    "next.label.unbound": "Next, pick an environment:",
    "next.label.unboundList": "Pick one above; the switch request goes to the conversation:",
    "next.label.ready": "",
    "next.why.unknown": "",
    "next.why.loggedOut": "",
    "next.why.pending": "",
    "next.why.failed": "",
    "next.why.unbound": "",
    "next.why.ready": "",
    "next.action.login": "Sign in to CloudBase",
    "next.action.connect": "Connect CloudBase",
    "next.action.selectEnv": "Pick an environment",
    "next.action.refresh": "Re-check",

    "message.login": "Please help me sign in to CloudBase and bind an environment.",
    "message.connect": "Connect CloudBase for me: start the sign-in if I am not signed in, otherwise pick an environment and bind it.",
    "message.selectEnv": "Please help me pick and bind a CloudBase environment.",
    "message.bindEnv": "Please switch to {alias} ({envId}) and bind it for this session.",

    "env.title": "Environment",
    "env.hint": "",
    "env.ready": "ready",
    "env.unavailable": "unavailable",
    "env.more": "Only the first {shown} are shown.",
    "env.showAll": "Show all",
    "env.collapse": "Show fewer",
    "env.restHidden": "{n} more are not listed here; naming one in the conversation still works.",
    "env.allShown": "{total} environments.",
    "env.moreTotal": "{total} environments in total; only the first {shown} are shown.",
    "env.failed": "Could not hand the switch request to the conversation; the text is copied, paste it to send.",

    "action.pending": "Checking...",
    "action.sent": "Handed to the conversation...",
    "action.error": "Re-check did not complete. You can just say check CloudBase sign-in status in the conversation.",
    "message.failed": "This panel cannot post to the conversation; the text is copied, paste it to send.",
    "action.timeout": "No response came back. You can just say check CloudBase sign-in status in the conversation.",

    "link.docs": "Docs",
    "link.github": "GitHub",
    "link.failed": "Could not open it; the address is {url}",
  },
);
