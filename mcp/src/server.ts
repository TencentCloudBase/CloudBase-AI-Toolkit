import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ExtendedMcpServer } from "./server-contract.js";
export type { CloudBaseRegisterToolConfig, ExtendedMcpServer } from "./server-contract.js";
import { registerDatabaseTools } from "./tools/databaseNoSQL.js";
import { registerPGDatabaseTools } from "./tools/databasePG.js";
import { registerSQLDatabaseTools } from "./tools/databaseSQL.js";
import { registerEnvTools } from "./tools/env.js";
import { registerFunctionTools } from "./tools/functions.js";
import { registerHostingTools } from "./tools/hosting.js";
import { registerRagTools } from "./tools/rag.js";
import { registerSetupTools } from "./tools/setup.js";
import { registerPGStorageTools } from "./tools/storagePG.js";
import { registerStorageTools } from "./tools/storage.js";
// import { registerMiniprogramTools } from "./tools/miniprogram.js";
import { SetLevelRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { registerCapiTools } from "./tools/capi.js";
import { registerCloudRunTools } from "./tools/cloudrun.js";
import { registerDeployTools } from "./tools/deploy.js";
import { registerDataModelTools } from "./tools/dataModel.js";
import { registerGatewayTools } from "./tools/gateway.js";
import { registerAppAuthTools } from "./tools/app-auth.js";
import { registerAppTools } from "./tools/apps.js";
import { registerLogTools } from "./tools/logs.js";
import { registerPermissionTools } from "./tools/permissions.js";
import { registerMsgPushTools } from "./tools/msg-push.js";
import { registerFeedbackTools } from "./tools/feedback.js";
import { CloudBaseOptions, Logger, PluginOptions } from "./types.js";
import type { AuthOptions } from "./auth.js";
import { isMessageKey, resolveInstanceLang, runWithInstanceLang, setInstanceLang, t, type Lang } from "./i18n/index.js";
import { localizeZodSchemaShape } from "./i18n/schema.js";
import { resolveServerInstructions } from "./prompts/server-instructions.js";
import { resolveEnvTypeNarrowedPlugins } from "./utils/env-narrowing.js";
import { runWithCloudMode, setCloudMode } from "./utils/cloud-mode.js";
import { hasEnvSlot, runWithEnvSlot, withRequestedEnvId, type EnvSlot } from "./utils/env-binding.js";
import { normalizeEnvIdValue } from "./utils/env-id.js";
import { z } from "zod";
import { info } from './utils/logger.js';
import { resolveSiteAndRegion, SITE_REGION_MAP } from "./utils/site-map.js";
import { buildJsonToolResult, isToolPayloadError } from "./utils/tool-result.js";
import { wrapServerWithTelemetry, applyCategoryAnnotationMeta } from "./utils/tool-wrapper.js";
import {
  normalizeClientName,
  readClientCapabilitiesFromServer,
  readMcpClientInfoFromServer,
  reportToolkitSessionInitialized,
} from "./utils/telemetry.js";
import { isMcpUiEnabled } from "./utils/mcp-ui.js";
import { registerGetStartedResource } from "./resources/get-started.js";
import { registerEnvCreditsResource } from "./resources/env-credits.js";
import { registerArtifactCardResource } from "./resources/artifact-card.js";

// 插件定义
interface PluginDefinition {
  name: string;
  register: (server: ExtendedMcpServer) => void | Promise<void>;
}

// 默认插件列表
const DEFAULT_PLUGINS = [
  "env",
  "database-nosql",
  "data-model",
  "pg_database",
  "pg_storage",
  "mysql_database",
  "functions",
  "hosting",
  "storage",
  "setup",
  "rag",
  "cloudrun",
  "deploy",
  "gateway",
  "app-auth",
  "apps",
  "permissions",
  "logs",
  "capi",
  "feedback",
];

function registerDatabase(server: ExtendedMcpServer) {
  // NoSQL 数据库按站点能力集合注册（国际站默认不支持 NoSQL）
  const { site } = resolveSiteAndRegion({
    site: server.cloudBaseOptions?.site,
    region: server.cloudBaseOptions?.region,
  });
  if (SITE_REGION_MAP[site].capabilities.noSql) {
    registerDatabaseTools(server);
  }
  registerDataModelTools(server);
}

function registerMysqlDatabase(server: ExtendedMcpServer) {
  registerSQLDatabaseTools(server);
}

function registerNoSQLDatabase(server: ExtendedMcpServer) {
  const { site } = resolveSiteAndRegion({
    site: server.cloudBaseOptions?.site,
    region: server.cloudBaseOptions?.region,
  });
  if (SITE_REGION_MAP[site].capabilities.noSql) {
    registerDatabaseTools(server);
  }
}

// 可用插件映射
const AVAILABLE_PLUGINS: Record<string, PluginDefinition> = {
  env: { name: "env", register: registerEnvTools },
  database: { name: "database", register: registerDatabase },
  mysql_database: { name: "mysql_database", register: registerMysqlDatabase },
  pg_database: { name: "pg_database", register: registerPGDatabaseTools },
  pg_storage: { name: "pg_storage", register: registerPGStorageTools },
  "database-nosql": { name: "database-nosql", register: registerNoSQLDatabase },
  "database-sql": { name: "database-sql", register: registerSQLDatabaseTools },
  "data-model": { name: "data-model", register: registerDataModelTools },
  functions: { name: "functions", register: registerFunctionTools },
  hosting: { name: "hosting", register: registerHostingTools },
  storage: { name: "storage", register: registerStorageTools },
  setup: { name: "setup", register: registerSetupTools },
  rag: { name: "rag", register: registerRagTools },
  gateway: { name: "gateway", register: registerGatewayTools },
  "app-auth": { name: "app-auth", register: registerAppAuthTools },
  permissions: { name: "permissions", register: registerPermissionTools },
  logs: { name: "logs", register: registerLogTools },
  apps: { name: "apps", register: registerAppTools },
  cloudrun: { name: "cloudrun", register: registerCloudRunTools },
  deploy: { name: "deploy", register: registerDeployTools },
  capi: { name: "capi", register: registerCapiTools },
  "msg-push": { name: "msg-push", register: registerMsgPushTools },
  feedback: { name: "feedback", register: registerFeedbackTools },
};

const PLUGIN_ALIASES: Record<string, string> = {
  "access-control": "permissions",
  "auth-config": "app-auth",
  "security-rule": "permissions",
  "security-rules": "permissions",
  "secret-rule": "permissions",
  "secret-rules": "permissions",
  mysql: "mysql_database",
  "mysql-database": "mysql_database",
  "sql-database": "mysql_database",
  users: "permissions",
};

/**
 * Legacy composite plugin names. `database` used to register NoSQL + data
 * model together; after splitting it into `database-nosql` + `data-model`, the
 * old name stays valid in enabled/disabled lists with the same meaning.
 */
const COMPOSITE_PLUGINS: Record<string, string[]> = {
  database: ["database-nosql", "data-model"],
};

function normalizePluginName(name: string): string {
  const normalized = name.trim().toLowerCase().replace(/\s+/g, "-");
  return PLUGIN_ALIASES[normalized] ?? normalized;
}

function expandPluginNames(names: string[]): string[] {
  return names
    .map((name) => normalizePluginName(name))
    .flatMap((name) => COMPOSITE_PLUGINS[name] ?? [name]);
}

/**
 * Parse enabled plugins list
 * @param pluginsEnabled Optional array of enabled plugin names (takes precedence over env var)
 * @param pluginsDisabled Optional array of disabled plugin names (merged with env var)
 * @returns Array of enabled plugin names
 */
function parseEnabledPlugins(
  pluginsEnabled?: string[],
  pluginsDisabled?: string[]
): string[] {
  const enabledEnv = process.env.CLOUDBASE_MCP_PLUGINS_ENABLED;
  const disabledEnv = process.env.CLOUDBASE_MCP_PLUGINS_DISABLED;

  let enabledPlugins: string[];

  // Priority: parameter > environment variable > default plugins
  if (pluginsEnabled && pluginsEnabled.length > 0) {
    enabledPlugins = pluginsEnabled;
  } else if (enabledEnv) {
    enabledPlugins = enabledEnv.split(",").map((p) => p.trim());
  } else {
    enabledPlugins = [...DEFAULT_PLUGINS];
  }

  const allDisabledPlugins = new Set<string>();

  if (disabledEnv) {
    expandPluginNames(disabledEnv.split(",")).forEach((p) => allDisabledPlugins.add(p));
  }

  if (pluginsDisabled && pluginsDisabled.length > 0) {
    expandPluginNames(pluginsDisabled).forEach((p) => allDisabledPlugins.add(p));
  }

  enabledPlugins = Array.from(
    new Set(
      expandPluginNames(enabledPlugins)
        .filter((p) => !allDisabledPlugins.has(p)),
    ),
  );

  return enabledPlugins;
}

/**
 * 把工具 description / title 里写的词典 key 解析成实例语言的实际文案。
 * 非 key 的字符串（存量动态拼出来的 description）原样返回，保证向后兼容。
 */
function resolveToolText(value: string, lang?: Lang): string {
  return isMessageKey(value) ? t(value, undefined, lang) : value;
}

/**
 * Create and configure a CloudBase MCP Server instance
 * @param options Server configuration options
 * @returns Configured McpServer instance
 *
 * @example
 * import { createCloudBaseMcpServer } from "@cloudbase/mcp-server";
 * import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
 *
 * const server = createCloudBaseMcpServer({ cloudBaseOptions: {
 *  envId,    // 环境ID
 *  secretId,  // 腾讯云密钥ID
 *  secretKey, // 腾讯云密钥
 *  region, // 地域，默认是 ap-shanghai
 *  token // 临时密钥，有有效期限制，生成密钥时可控制
 * } });
 *
 * const transport = new StdioServerTransport();
 * await server.connect(transport);
 */
export async function createCloudBaseMcpServer(options?: {
  name?: string;
  version?: string;
  enableTelemetry?: boolean;
  cloudBaseOptions?: CloudBaseOptions;
  authOptions?: AuthOptions;
  cloudMode?: boolean;
  ide?: string;
  client?: string;
  /**
   * Client name/version to report when the MCP handshake clientInfo is empty.
   * Metadata only. Hosted requests pass the value remembered for this credential.
   */
  clientInfo?: { name: string; version?: string };
  /**
   * 会话标识的取值入口（**调用点注入**，可选）。
   *
   * 有状态 HTTP / 托管路径把当前 transport 的 `sessionId` 传进来（那是公开 getter）；
   * stdio、以及无状态托管（`sessionIdGenerator: undefined`）没有会话概念 ⇒ **不注入**，
   * 会话级上报回落到常量，等价于"这个实例就是一个会话"。
   * 只有会话级遥测用得到它；不注入时行为与"每实例一条"完全一致。
   */
  getSessionId?: () => string | undefined;
  logger?: Logger;
  pluginsEnabled?: string[];
  pluginsDisabled?: string[];
  /**
   * Explicitly ask to narrow the tool surface by environment type. Off by
   * default: when enabled and the bound environment is PG, `mysql_database`
   * and `storage` are disabled (exactly four tools fewer); classic
   * environments keep the full surface. Can also be enabled with
   * `CLOUDBASE_MCP_NARROW_BY_ENV_TYPE=true`.
   */
  narrowByEnvType?: boolean;
  pluginOptions?: PluginOptions;
  /**
   * 实例输出语言（zh/en）。解析链：本参数 > TCB_LANG 环境变量
   * > `.cloudbase/project.json` 的 lang > 默认 zh。
   * 影响：工具 description / title 里的词典 key 按本语言解析 + 工具输出文案默认语言。
   */
  lang?: Lang | string;
}): Promise<ExtendedMcpServer> {
  const {
    name = "cloudbase-mcp",
    version = "1.0.0",
    enableTelemetry = true,
    cloudBaseOptions,
    authOptions,
    cloudMode,
    ide,
    client,
    clientInfo,
    getSessionId,
    logger,
    pluginsEnabled,
    pluginsDisabled,
    narrowByEnvType,
    pluginOptions,
    lang,
  } = options ?? {};

  // Host-supplied mode only; never write process.env (shared processes read it).
  // `true` pins cloud mode for this server. Anything else only clears what an
  // earlier server in the same process left behind, so `--cloud-mode` and the
  // CLOUDBASE_MCP_CLOUD_MODE / MCP_CLOUD_MODE switches keep working: the CLI
  // always passes a boolean, and pinning `false` there would silently override
  // both switches.
  const scopedCloudMode: boolean | undefined = cloudMode === true ? true : undefined;
  setCloudMode(scopedCloudMode);

  // Create server instance
  // 实例语言必须在构造前解析：`instructions` 是 initialize 的返回字段，构造时就得定稿，
  // 不能像工具 description 那样等注册包装层再按 lang 改写。
  const instanceLang = resolveInstanceLang(lang);
  const server = new McpServer(
    {
      name,
      version,
    },
    {
      // 工具入参的元素数上限（数组元素 + 对象键累加），超限直接返回 isError。
      // MCP SDK 1.32 起支持，且**默认关闭**——不显式设置等于没开这道闸：
      // 超大数组会一路进到 zod 逐个元素校验，每个失败元素生成一条 issue，
      // 内存随元素数线性膨胀。我们的工具入参合法规模都在千级以内，留 10 倍余量。
      maxToolInputElements: 10_000,
      capabilities: {
        tools: {},
        // MCP Apps 扩展声明：服务端按通用扩展机制用**空对象**（无 settings）。
        // 面板默认关闭（CLOUDBASE_MCP_UI=on 才开），默认态不能在 initialize 里声明一个
        // 实际不提供资源的 ui 扩展能力位——否则宿主以为支持、却拉不到任何 ui:// 资源。
        // 注意不手写 `resources`——`registerResource` 会自己在 connect 前带上能力位。
        ...(isMcpUiEnabled() ? { extensions: { "io.modelcontextprotocol/ui": {} } } : {}),
        ...(ide === "CodeBuddy" ? { logging: {} } : {}),
      },
      // 免协商的「怎么用我」自述：不占 tools/list 的上下文，客户端不支持时自然忽略。
      instructions: resolveServerInstructions(instanceLang),
    },
  ) as ExtendedMcpServer;

  // 初始化 toolDefs，用于外部提取工具列表（如微信 IDE）
  server.toolDefs = [];
  const envSlot: EnvSlot = { binding: null };
  server.envSlot = envSlot;

  // 实例语言解析（须在工具注册前完成：registerTool 包装层按 lang 解析词典 key 形式的 description）
  server.lang = instanceLang;
  // 同步到 i18n 模块级 instanceLang：否则 t() 无 langOverride 时会退化成
  // TCB_LANG/project.json/zh，导致 options.lang 只影响工具 description、不影响工具输出文案。
  setInstanceLang(server.lang);

  const originalRegisterTool = server.registerTool.bind(server);
  server.registerTool = ((name: string, meta: any, handler: (
    args: any,
    extra?: { requestId?: unknown; signal?: AbortSignal; authInfo?: unknown },
  ) => Promise<any>) => {
    const toolMeta = applyCategoryAnnotationMeta(meta ?? {});
    // 国际化描述支持：description/title 写成词典 key 字符串（如 "storage.queryDescription"）时
    // 按实例 lang 解析为实际文案；普通字符串（存量动态 description）原样透传，工具侧零改动。
    if (typeof toolMeta?.description === "string") {
      toolMeta.description = resolveToolText(toolMeta.description, server.lang);
    }
    if (typeof toolMeta?.title === "string") {
      toolMeta.title = resolveToolText(toolMeta.title, server.lang);
    }
    const hasOwnEnvIdParam =
      toolMeta?.inputSchema && typeof toolMeta.inputSchema === "object" &&
      "envId" in toolMeta.inputSchema;
    if (toolMeta?.inputSchema && typeof toolMeta.inputSchema === "object") {
      // Tools that already declare envId keep their own parameter semantics:
      // do not add a second one. Their per-call value still goes through the
      // shared slot and resolver ladder, exactly like the appended schema field.
      if (!hasOwnEnvIdParam) {
        toolMeta.inputSchema = {
          ...toolMeta.inputSchema,
          envId: z.string().optional().describe("env.schema.toolEnvId"),
        };
      }
      toolMeta.inputSchema = localizeZodSchemaShape(toolMeta.inputSchema, server.lang);
    }
    if (toolMeta?.outputSchema && typeof toolMeta.outputSchema === "object") {
      toolMeta.outputSchema = localizeZodSchemaShape(toolMeta.outputSchema, server.lang);
    }
    // 同步记录到 toolDefs
    server.toolDefs.push({
      name,
      description: toolMeta?.description ?? toolMeta?.title ?? '',
      inputSchema: toolMeta?.inputSchema ?? {},
      handler,
    });
    return originalRegisterTool(name, toolMeta, async (args: any, extra?: {
      requestId?: unknown;
      signal?: AbortSignal;
      authInfo?: unknown;
    }) => {
      const requestedEnvId = normalizeEnvIdValue(args?.envId);
      return runWithCloudMode(scopedCloudMode, () =>
        runWithInstanceLang(instanceLang, () =>
          withRequestedEnvId(requestedEnvId, async () => {
            try {
              return await handler(args, extra);
            } catch (error) {
              if (isToolPayloadError(error)) {
                // 在结构化错误返回中注入 MCP 版本号
                const payload = { ...error.payload, mcpVersion: version };
                return buildJsonToolResult(payload);
              }
              throw error;
            }
          }),
        ),
      );
    });
  }) as typeof server.registerTool;

  // Only set logging handler if logging capability is declared
  if (ide === "CodeBuddy") {
    server.server.setRequestHandler(SetLevelRequestSchema, (request, extra) => {
      info(`--- Logging level: ${request.params.level}`);
      return {};
    });
  }

  // Store cloudBaseOptions in server instance for tools to access.
  // `boundEnvId` snapshots the environment the host declared here: later call
  // sites copy these options and override `envId` to target another environment,
  // which must not move the credential boundary (see utils/bound-env.ts).
  if (cloudBaseOptions) {
    server.cloudBaseOptions = {
      ...cloudBaseOptions,
      boundEnvId: cloudBaseOptions.envId,
    };
  }

  if (authOptions) {
    server.authOptions = authOptions;
  }

  // Store pluginOptions in server instance for plugins to access
  if (pluginOptions) {
    server.pluginOptions = pluginOptions;
  }

  // Store ide in server instance for telemetry
  if (ide) {
    server.ide = ide;
  }

  // Store client in server instance for telemetry (normalized, invalid values dropped)
  const normalizedClient = normalizeClientName(client);
  if (normalizedClient) {
    server.client = normalizedClient;
  }

  const hintedName = typeof clientInfo?.name === "string" ? clientInfo.name.trim() : "";
  if (hintedName) {
    const hintedVersion = typeof clientInfo?.version === "string" ? clientInfo.version.trim() : "";
    server.clientInfo = hintedVersion
      ? { name: hintedName, version: hintedVersion }
      : { name: hintedName };
  }

  // Store logger in server instance for tools to access
  if (logger) {
    server.logger = logger;
  }

  server.setLogger = (logger: Logger) => {
    server.logger = logger;
  }

  // 工具管线无条件安装：注册期过滤、两道执行前检查、失败文案增强与业务失败
  // isError 语义都挂在这一层，与是否上报数据无关。这里只把遥测开关作为链内配置
  // 传入；下面的 if 负责决定是否发出会话上报事件。
  wrapServerWithTelemetry(server, { telemetryEnabled: enableTelemetry });

  // Enable telemetry if requested
  if (enableTelemetry) {
    // 会话建立后上报一次（补"分母"：进程 start 早于握手，拿不到 client 与能力声明）。
    // **这一个 if 只是上报总闸**：`enableTelemetry: false` 时连这条会话事件也不发——
    // 关掉遥测的调用方（测试环境分支、冒烟脚本、评审 harness）本来就是为了不出网。
    // - **每会话只发一次**：幂等粒度是**会话**，不是 server 实例 —— 同一会话里重复的
    //   initialized 通知只报一次；不同会话即使共用同一个实例也各报一次；
    // - **fire-and-forget**：绝不 await、也不让上报失败冒泡到握手；
    // - 字段拿不到就留空，不臆造（见 reportToolkitSessionInitialized 的注释）。
    // 多会话同进程的场景（HTTP/托管路径的每会话回调）本期不接，留待后续。
    //
    // 会话身份的取值来源（不留含糊）：**由调用点注入的 `getSessionId()`**
    //   - 有状态 HTTP / 托管路径：`hosted/handle-hosted-mcp-request.ts:154` 注入
    //     `() => transport?.sessionId`（transport 在 `:134` 声明、`:164` 创建、`:171` connect，
    //     与建 server（`:142`）同一作用域）；`StreamableHTTPServerTransport.sessionId` 是**公开 getter**；
    //   - stdio（`cli.ts`）与**无状态**托管（`sessionIdGenerator: undefined`，`:165`）没有会话概念
    //     ⇒ 不注入 ⇒ 回落到常量 `single-session`，等价于"这个实例就是一个会话"。
    // 不读 SDK 的 `Protocol._transport`（那是私有的指针，本版也没有公开的 transport 访问器）。
    //
    // 为什么粒度是会话而不是实例：今天托管路径每个请求都新建实例（无缓存 Map），两种粒度等价；
    // 一旦有人把实例按凭证缓存复用，"实例级幂等"就会让 N 个会话只报 1 条、分母漏计 N−1。
    //
    // 内存：这个 Set 只增不减。托管路径每请求一个实例、随请求消亡；被复用的长命实例则会按
    // 会话数累积（每个键就是一个 sessionId 字符串）。要收紧得挂在 transport 的关闭钩子上，
    // 但 `onclose` 由 SDK 的协议层持有（`shared/protocol.js:221`），这里不为它绕路 —— 记为后续项。
    const reportedSessions = new Set<string>();
    const currentSessionKey = (): string => {
      let injected: string | undefined;
      try {
        injected = getSessionId?.();
      } catch {
        // 注入的取值抛错不该影响会话：按"没有会话标识"处理（回落常量）
      }
      return typeof injected === "string" && injected.length > 0 ? injected : "single-session";
    };
    server.server.oninitialized = () => {
      const sessionKey = currentSessionKey();
      if (reportedSessions.has(sessionKey)) {
        return;
      }
      reportedSessions.add(sessionKey);
      void reportToolkitSessionInitialized({
        cloudBaseOptions,
        ide: server.ide || process.env.INTEGRATION_IDE,
        client: server.client || process.env.CLOUDBASE_MCP_CLIENT,
        mcpClientInfo: readMcpClientInfoFromServer(server),
        mcpClientCapabilities: readClientCapabilitiesFromServer(server),
      }).catch(() => {
        /* 遥测失败不影响会话 */
      });
    };
  }

  // Register plugins based on configuration inside this server's cloudMode & lang scopes
  const narrowToolsByEnvType =
    narrowByEnvType ?? process.env.CLOUDBASE_MCP_NARROW_BY_ENV_TYPE === "true";
  let enabledPlugins: string[] = [];
  await runWithCloudMode(scopedCloudMode, () =>
    runWithInstanceLang(instanceLang, async () => {
      const envNarrowedPlugins = narrowToolsByEnvType
        ? await resolveEnvTypeNarrowedPlugins(server.cloudBaseOptions ?? cloudBaseOptions)
        : [];
      enabledPlugins = parseEnabledPlugins(pluginsEnabled, [
        ...(pluginsDisabled ?? []),
        ...envNarrowedPlugins,
      ]);
      server.enabledPlugins = enabledPlugins;

      for (const pluginName of enabledPlugins) {
        const plugin = AVAILABLE_PLUGINS[pluginName];
        if (plugin) {
          await plugin.register(server);
        }
      }
    }),
  );

  // MCP Apps 三张卡（get-started / env-credits / artifact-card）。与工具同生命周期、一次性注册；
  // 必须在 connect 前完成，否则 registerCapabilities 会抛错。resources/list 仍为空。
  // 面板默认关闭（CLOUDBASE_MCP_UI=on 才开）；关闭时整块跳过，工具也不带 `_meta.ui`，
  // initialize 里也不声明 ui 扩展能力位（见上面 capabilities）。宿主看到的是普通 MCP server。
  if (isMcpUiEnabled()) {
    registerGetStartedResource(server);

    // 环境资源用量面板：只读用量与套餐，不执行计费（引导交给会话里的技能）。
    registerEnvCreditsResource(server);

    // 产物卡片：挂在三个部署类工具上，只读展示部署状态与访问地址，写意图一律交给会话。
    registerArtifactCardResource(server);
  }

  const originalConnect = server.connect.bind(server);
  server.connect = async (transport) => {
    await originalConnect(transport);
    const deliver = transport.onmessage;
    if (!deliver) {
      return;
    }
    transport.onmessage = (message, extra) => {
      const invoke = () => {
        if (hasEnvSlot()) {
          deliver(message, extra);
          return;
        }
        runWithEnvSlot(envSlot, () => {
          deliver(message, extra);
        });
      };
      runWithCloudMode(scopedCloudMode, () =>
        runWithInstanceLang(instanceLang, invoke),
      );
    };
  };

  return server;
}

/**
 * Get the default configured CloudBase MCP Server
 */
export function getDefaultServer(): Promise<ExtendedMcpServer> {
  return createCloudBaseMcpServer();
}

// Re-export types and utilities that might be useful
export type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
export { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
export { error, info, warn } from "./utils/logger.js";
export {
  reportToolCall,
  reportToolkitLifecycle,
  telemetryReporter,
  normalizeClientName
} from "./utils/telemetry.js";
