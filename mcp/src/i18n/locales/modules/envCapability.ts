import { defineModule } from "../types.js";

export const envCapability = defineModule(
  {
    unavailable:
      "当前环境不具备 {tool} 所需的能力（要求：{capability}，实际：{actual}）。请改用 nextActions 中指向的工具。",
    unknownWriteBlocked:
      "无法确认当前环境类型，已拒绝写操作 {tool}。请先确认环境能力后重试。",
    unknownReadWarning:
      "无法确认当前环境类型，已放行只读工具 {tool}；结果可能不可用。",
    "capability.postgres": "PostgreSQL 数据库 / PG 存储",
    "capability.non-postgres": "MySQL 数据库 / 传统云存储",
    "capability.auth_v4": "auth_v4 认证",
    authV4DoNotRetry: "不要原样重试该调用，重试不会改变环境的认证代际。",
    authV4ConsoleHint: "也可在控制台处理：{url}",
    authV4ProbeFailed: "无法探测环境 {envId} 的认证代际，请稍后重试。",
    authV4UnknownRetryHint: "先用 queryEnv(action=info) 确认 EnvInfo.auth 后再决定是否重试。",
    docLink: "环境模式说明：{url}",
    pgStorageWriteUnsupported:
      "PG 存储写入请用 SDK 或控制台，MCP 仅提供执行计划。",
    pgStorageReadPlanOnly:
      "PG 存储读取请用 SDK 或控制台，queryPgStorage 仅提供能力摘要与执行计划。",
    pgNoDataModel:
      "数据模型是传统模式能力：PG 环境没有数据模型，建表请在 SQL 里写 DDL（CREATE TABLE），权限与行级控制走 RLS。",
  },
  {
    unavailable:
      "The current environment does not provide the capability required by {tool} (required: {capability}, actual: {actual}). Use the tool in nextActions instead.",
    unknownWriteBlocked:
      "The environment type could not be determined, so the write operation {tool} was rejected. Confirm the environment capability and retry.",
    unknownReadWarning:
      "The environment type could not be determined; the read-only tool {tool} was allowed, but its result may be unavailable.",
    "capability.postgres": "PostgreSQL database / PG storage",
    "capability.non-postgres": "MySQL database / classic cloud storage",
    "capability.auth_v4": "auth_v4 authentication",
    authV4DoNotRetry: "Do not retry this call unchanged; a retry will not change the environment auth generation.",
    authV4ConsoleHint: "You can also use the console: {url}",
    authV4ProbeFailed: "Could not probe the auth generation of environment {envId}. Retry later.",
    authV4UnknownRetryHint: "Call queryEnv(action=info) and confirm EnvInfo.auth before deciding whether to retry.",
    docLink: "Environment mode reference: {url}",
    pgStorageWriteUnsupported:
      "PostgreSQL storage writes must use the SDK or the console; MCP only provides an execution plan.",
    pgStorageReadPlanOnly:
      "PostgreSQL storage reads must use the SDK or the console; queryPgStorage only provides a capability summary and execution plan.",
    pgNoDataModel:
      "Data models are a classic-mode capability: a PostgreSQL environment has none. Write the DDL (CREATE TABLE) as SQL instead, and express access control with RLS.",
  },
);
