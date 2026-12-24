export const PLUGIN_NAME = "cloudbase-dsh-plugin";
export const PACKAGE_NAME = "@cloudbase/dsh-plugin";
export const MCP_VERSION = "2.40.0";
export const MCP_PACKAGE = `@cloudbase/cloudbase-mcp@${MCP_VERSION}`;
/** Tools registered with ToolViewRouter (managePgDatabase uses WriteOpToolCard → ToolViewRouter). */
export const ACTION_AWARE_TOOLVIEW_TOOLS = [
  "queryPgDatabase",
  "readNoSqlDatabaseStructure",
  "queryStorage",
  "auth",
] as const;
export const DATA_TABLE_TOOLS = ["queryMysqlDatabase", "readNoSqlDatabaseContent"] as const;
/** MCP tools that may perform SQL / schema writes — use WriteOpToolCard in toolview. */
export const WRITE_OP_TOOLS = [
  "managePgDatabase",
  "manageMysqlDatabase",
  "writeNoSqlDatabaseStructure",
  "writeNoSqlDatabaseContent",
  "executeWriteSQL",
] as const;
/**
 * 返回真实访问 URL 的 CloudBase 工具（统一走 accessUrl / defaultDomain 字段）：
 * 静态托管 / 云托管 / 云函数 HTTP 触发 / 应用 / 网关。
 */
export const URL_TOOLS = [
  "manageHosting",
  "manageCloudRun",
  "manageFunctions",
  "manageApps",
  "manageGateway",
] as const;
/** 兼容旧名：部署即"返回 URL"的一类工具。 */
export const DEPLOY_TOOLS = URL_TOOLS;
/** Keep in sync with `engines.dsh` in package.json; checked by scripts/e2e/verify-dsh-plugin.mjs. */
export const DSH_COMPAT = ">=0.1.0-rc.6 <0.5.0";
