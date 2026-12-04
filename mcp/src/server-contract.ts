import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations as SdkToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { AuthOptions } from "./auth.js";
import type { Lang } from "./i18n/index.js";
import type { CloudBaseOptions, Logger, PluginOptions } from "./types.js";
import type { EnvSlot } from "./utils/env-binding.js";

/**
 * Leaf contract for the MCP server surface.
 *
 * Kept out of server.ts so tool modules can import these types without a
 * runtime edge back into the server module (which value-imports every tool).
 */
/**
 * registerTool config with CloudBase `annotations.category` retained after
 * MCP SDK >=1.26 closed ToolAnnotations to strip unknown keys at the type level.
 */
export type CloudBaseRegisterToolConfig = {
  title?: string;
  description?: string;
  inputSchema?: any;
  outputSchema?: any;
  annotations?: SdkToolAnnotations & { category?: string };
  _meta?: Record<string, unknown>;
};

// Extend McpServer with CloudBase options and category-aware registerTool.
export interface ExtendedMcpServer extends McpServer {
  cloudBaseOptions?: CloudBaseOptions;
  authOptions?: AuthOptions;
  /** Instance output language (zh/en): description selection and tool copy. */
  lang?: Lang;
  ide?: string;
  /** MCP client id injected by hosted upstreams (cursor, claude-code, ...). */
  client?: string;
  /**
   * Metadata-only client identity used when this request has no handshake.
   * `{ name, version }` only. Not a protocol object.
   */
  clientInfo?: { name: string; version?: string };
  logger?: Logger;
  enabledPlugins?: string[];
  pluginOptions?: PluginOptions;
  /** Registered tools for external hosts (e.g. WeChat IDE) to re-register. */
  toolDefs: Array<{ name: string; description: string; inputSchema: any; handler: (input: any) => Promise<any> }>;

  /** Process (stdio) or unused when the caller already opened a request slot. */
  envSlot: EnvSlot;

  setLogger(logger: Logger): void;

  /**
   * Same as MCP SDK registerTool, but annotations may include CloudBase `category`.
   * Handler typing stays intentionally loose to match existing tool call sites.
   */
  registerTool(
    name: string,
    config: CloudBaseRegisterToolConfig,
    cb: (...args: any[]) => any,
  ): RegisteredTool;
}
