import { defineModule } from "../types.js";

export const rag = defineModule(
  {
    title: "云开发知识库检索",
    description:
      "云开发知识库检索工具，支持 CloudBase 官方文档 (docs)、固定技能文档 (skill) 和 OpenAPI 文档 (openapi) 查询。\n\n按场景选择 mode：\n- 工具调用报错且错误信息含具体错误码（如 OperationDenied.FreePackageDenied）时：mode=docs + action=searchDocs（query=错误码），先查错误码官方含义与处理指引再行动，不要凭猜测重试\n- 不确定答案在哪、需要对官方文档做全文检索时：mode=docs + action=searchDocs\n- 已知文档标题、层级路径或 URL 时：mode=docs + action=findByName 或 action=readDoc\n- 需要某个场景的落地指南 / 最佳实践时：mode=skill + skillName\n- 需要 HTTP API 的接口定义时：mode=openapi + apiName\n\n⚠️ 重要：当 CloudBase skills 处于禁用状态或当前 IDE 不支持 skill 文件读取时，必须使用 searchKnowledgeBase(mode=skill, skillName=...) 来获取 CloudBase 技能文档内容，而不是尝试直接读取 skill 文件。直接读取可能返回 400 错误。示例：最小 Web+数据库 Demo 用 searchKnowledgeBase(mode=skill, skillName=minimal-web-baas-demo)；登录方式配置用 skillName=auth-tool-cloudbase；Web 前端登录用 skillName=auth-web-cloudbase；MCP 接入方式（本地 / 远程）、用 mcporter 在命令行调用工具、站点 / 插件开关用 skillName=cloudbase-mcp。\n\nskill 返回 SKILL.md 全文，以及它在远端聚合仓（CNB raw）中全部 .md 文件的地址清单（可直接 HTTP 抓取）；正文里的相对链接已改写为绝对地址，远端仓不存在该 skill 时只返回内联内容并明确标注。\n\n不确定该选哪个时：mode=skill 下不传 skillName、mode=openapi 下不传 apiName 直接调用，会返回当前可用清单及各自的适用场景 / 接口简介（skill 共 {skillCount} 个，API 共 {openapiCount} 个）。\n\n注意：OpenAPI 文档 (openapi) 查询只需要传 mode=\"openapi\" 和 apiName，不要传 action；action 仅用于 mode=\"docs\"。",
    skillCatalogHeader:
      "CloudBase 技能文档 (skill) 当前可用 {count} 个，用 mode=skill + skillName 读取其中一篇：",
    openapiCatalogHeader:
      "OpenAPI 文档 (openapi) 当前可用 {count} 个，用 mode=openapi + apiName 读取其中一篇：",
    skillListItem: "文档名：{name} 文档介绍：{description}",
    openapiListItem: "API名：{name} API介绍：{description}",
    paramRequired: "action={action} 时必须提供 {param}",
    actionRequired: "mode=docs 时必须提供 action",
    docsUnsupported: "当前 @cloudbase/manager-node 实例不支持 app.docs，请确认版本 >= 5.0.0。",
    listModulesSuccess: "CloudBase 文档模块列表获取成功",
    listModuleDocsSuccess: "CloudBase 模块文档目录获取成功",
    findByNameSuccess: "CloudBase 文档查找成功",
    readDocSuccess: "CloudBase 文档读取成功",
    readDocNotMarkdown:
      "文档 {docPath} 没有可用的 Markdown 版本（站点对该路径返回了 HTML 页面）。请用 action=searchDocs 或 action=findByName 确认正确地址后重试；也可以直接抓取网页版：{pageUrl}",
    readDocUrlNotAllowed:
      "readDoc 只读取 CloudBase 官方文档站（{host}）上的文档，不接受其他主机的地址：{docPath}。请改传站内相对路径（如 /quick-start），或该文档站上的地址。",
    readDocPathEmpty:
      "readDoc 需要一个具体文档路径，{docPath} 里没有路径部分。例如传 /quick-start，或传 action=findByName / action=searchDocs 返回的文档地址。",
    searchDocsSuccess: "CloudBase 文档搜索成功",
    skillRetired:
      "技能文档 \"{skillName}\" 已下线，不再提供内容。请改用云函数或云托管部署相关技能；不传 skillName 可查看当前可用清单。",
    skillNotFound:
      "未找到技能文档 \"{skillName}\"。可用技能文档：{available}。{remoteHint}",
    skillRemoteHint: " 你也可以直接从这个地址获取技能文档：{url}",
    skillRemote:
      "技能文档地址：{url}\n请通过 HTTP 拉取该远程 URL。cloud mode 下无法使用本地文件路径。",
    skillLocal: "技能文档的绝对路径是：{path}。{content}",
    skillContentHeading: "--- SKILL.md 正文 ---\n{body}",
    skillRemoteFileListHeader:
      "技能 \"{skillName}\" 的远端镜像（CNB raw，以下地址按需抓取）：",
    skillRemoteMissing:
      "技能 \"{skillName}\" 不在远端 CloudBase 技能聚合仓中（HTTP 404）；为避免失效链接，不返回任何远端文件地址。",
    skillRemoteProbeFailed:
      "无法确认技能 \"{skillName}\" 的远端地址（探测失败）；不返回可能已过期的远端文件地址。",
    openapiNotFound: "未找到 OpenAPI 文档 \"{apiName}\"。可用的 API：{available}",
    openapiRemote:
      "OpenAPI 文档：{name}\n简介：{description}\nURL：{url}\n\n请通过 HTTP 拉取该远程 URL。cloud mode 下无法使用本地文件路径。",
    openapiLocal:
      "OpenAPI 文档：{name}\n简介：{description}\n路径：{path}\n\n{content}",
    unsupportedMode: "不支持的 mode：{mode}",
    downloadTemplateFailed: "下载模板失败，状态码: {status}",
    "schema.skillName": "mode=skill 时指定。技能名称。",
    "schema.apiName": "mode=openapi 时指定。API 名称。",
    "schema.enumUnavailable":
      "{description} 当前暂时无法枚举可选值；如需查看当前可用项，可直接传入字符串，工具会在执行时返回可用列表。",
    "schema.action":
      "仅 mode=docs 时指定；mode=openapi 不要传 action。CloudBase 文档操作类型：listModules=列出所有文档模块，listModuleDocs=获取指定模块的目录结构，findByName=按名称/路径/URL 智能查找，readDoc=读取指定文档 Markdown，searchDocs=全文搜索官方文档。",
    "schema.moduleName":
      "mode=docs 且 action=listModuleDocs 时指定。模块名称。",
    "schema.input":
      "mode=docs 且 action=findByName 时指定。支持模块名、文档标题、层级路径或 URL。",
    "schema.docPath":
      "mode=docs 且 action=readDoc 时指定。站内相对路径（如 /quick-start），或 action=findByName / action=searchDocs 返回的文档地址 —— 传地址时只取其中的路径，主机部分一律忽略。",
    "schema.query":
      "mode=docs 且 action=searchDocs 时指定。全文检索关键词。",
  },
  {
    title: "CloudBase knowledge base search",
    description:
      "CloudBase knowledge base search tool. Supports CloudBase official docs (docs), fixed skill docs (skill), and OpenAPI docs (openapi).\n\nChoose mode by scenario:\n- A tool call failed with an error code in the message (e.g. OperationDenied.FreePackageDenied): mode=docs + action=searchDocs (query=error code). Look up the official meaning and guidance of the error code before acting; do not retry on guesses.\n- Unsure where the answer is and need a full-text search over official docs: mode=docs + action=searchDocs\n- You know the doc title, hierarchical path, or URL: mode=docs + action=findByName or action=readDoc\n- Need a hands-on guide / best practices for a scenario: mode=skill + skillName\n- Need an HTTP API definition: mode=openapi + apiName\n\n⚠️ Important: when CloudBase skills are disabled or the current IDE does not support reading skill files, use searchKnowledgeBase(mode=skill, skillName=...) to get CloudBase skill doc content instead of trying to read skill files directly. Direct reads may return 400 errors. Examples: searchKnowledgeBase(mode=skill, skillName=minimal-web-baas-demo) for a minimal Web+database demo; skillName=auth-tool-cloudbase for login provider setup; skillName=auth-web-cloudbase for Web frontend login; skillName=cloudbase-mcp for MCP connection modes (local / remote), calling tools from the shell with mcporter, or the site / plugin switches.\n\nA skill response contains the full SKILL.md plus the URLs of all its .md files in the remote aggregate repo (CNB raw), fetchable over HTTP; relative links are rewritten to absolute URLs, and when the skill is absent from the remote repo only the inline content is returned and that is stated explicitly.\n\nWhen unsure which one to pick: call with mode=skill and no skillName, or mode=openapi and no apiName, to get the current catalog with each entry's scenario / summary (currently {skillCount} skills, {openapiCount} APIs), then call again with the name.\n\nNote: OpenAPI doc (openapi) queries only need mode=\"openapi\" and apiName; do not pass action — action is only for mode=\"docs\".",
    skillCatalogHeader:
      "CloudBase skill docs (skill), {count} available. Use mode=skill + skillName to read one:",
    openapiCatalogHeader:
      "OpenAPI docs (openapi), {count} available. Use mode=openapi + apiName to read one:",
    skillListItem: "Skill: {name} — Description: {description}",
    openapiListItem: "API: {name} — Description: {description}",
    paramRequired: "{param} is required when action={action}",
    actionRequired: "action is required when mode=docs",
    docsUnsupported: "The current @cloudbase/manager-node instance does not support app.docs. Please make sure the version is >= 5.0.0.",
    listModulesSuccess: "CloudBase doc module list retrieved successfully",
    listModuleDocsSuccess: "CloudBase module doc catalog retrieved successfully",
    findByNameSuccess: "CloudBase doc lookup succeeded",
    readDocSuccess: "CloudBase doc read successfully",
    readDocNotMarkdown:
      "No Markdown version is available for {docPath} (the site returned an HTML page for it). Use action=searchDocs or action=findByName to confirm the correct address and retry; you can also fetch the rendered page directly: {pageUrl}",
    readDocUrlNotAllowed:
      "readDoc only reads documents on the official CloudBase docs site ({host}); other hosts are not accepted: {docPath}. Pass a site-relative path such as /quick-start, or an address on that docs site.",
    readDocPathEmpty:
      "readDoc needs a concrete document path; {docPath} carries no path. For example pass /quick-start, or a document address returned by action=findByName / action=searchDocs.",
    searchDocsSuccess: "CloudBase doc search succeeded",
    skillRetired:
      "Skill \"{skillName}\" has been retired and its content is no longer served. Use a cloud function or CloudRun deployment skill instead; call without skillName to see the current catalog.",
    skillNotFound:
      "Skill document \"{skillName}\" not found. Available skill docs: {available}.{remoteHint}",
    skillRemoteHint: " You can also try fetching the skill doc directly from: {url}",
    skillRemote:
      "The skill doc is available at: {url}\nFetch this remote URL over HTTP. Local file paths are not available in cloud mode.",
    skillLocal: "The skill doc's absolute path is: {path}. {content}",
    skillContentHeading: "--- SKILL.md content ---\n{body}",
    skillRemoteFileListHeader:
      "Remote mirror of skill \"{skillName}\" (CNB raw, fetch these URLs on demand):",
    skillRemoteMissing:
      "Skill \"{skillName}\" is not present in the remote CloudBase skills repository (HTTP 404); no remote file URLs are provided to avoid dead links.",
    skillRemoteProbeFailed:
      "Could not confirm the remote address for skill \"{skillName}\" (probe failed); no possibly-stale remote file URLs are provided.",
    openapiNotFound: "OpenAPI document \"{apiName}\" not found. Available APIs: {available}",
    openapiRemote:
      "OpenAPI document: {name}\nDescription: {description}\nURL: {url}\n\nFetch this remote URL over HTTP. Local file paths are not available in cloud mode.",
    openapiLocal:
      "OpenAPI document: {name}\nDescription: {description}\nPath: {path}\n\n{content}",
    unsupportedMode: "unsupported mode: {mode}",
    downloadTemplateFailed: "Failed to download template, status code: {status}",
    "schema.skillName": "Required for mode=skill. The skill name.",
    "schema.apiName": "Required for mode=openapi. The API name.",
    "schema.enumUnavailable":
      "{description} The available values cannot currently be enumerated. You may pass a string directly; the tool will return the available list when invoked.",
    "schema.action":
      "Only for mode=docs; do not pass action with mode=openapi. CloudBase documentation action: listModules lists all documentation modules; listModuleDocs gets the catalog for a module; findByName searches intelligently by name, path, or URL; readDoc reads document Markdown; searchDocs performs a full-text search of the official documentation.",
    "schema.moduleName":
      "Required when mode=docs and action=listModuleDocs. The module name.",
    "schema.input":
      "Required when mode=docs and action=findByName. Accepts a module name, document title, hierarchical path, or URL.",
    "schema.docPath":
      "Required when mode=docs and action=readDoc. A site-relative path such as /quick-start, or a document address returned by action=findByName / action=searchDocs — only the path is used; any host is ignored.",
    "schema.query":
      "Required when mode=docs and action=searchDocs. Full-text search keywords.",
  },
);
