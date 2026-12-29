import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it } from "vitest";
import { createCloudBaseMcpServer } from "../src/server.js";
import type { CloudApiRequestFn } from "../src/types.js";

it("keeps concurrent issue queries isolated on separate connections and restores the bound environment", async () => {
  const requestFn: CloudApiRequestFn = async ({ action, payload }) => ({
    Action: action,
    EnvId: payload.EnvId,
  });
  const server = await createCloudBaseMcpServer({
    enableTelemetry: false,
    pluginsEnabled: ["issue"],
    cloudBaseOptions: { envId: "bound-env", requestFn },
  });
  const client = new Client({ name: "issue-test", version: "1" });
  const [caller, receiver] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(receiver), client.connect(caller)]);
    const [list, rules] = await Promise.all([
      client.callTool({ name: "queryIssues", arguments: { action: "list", envId: "env-a" } }),
      client.callTool({ name: "queryIssueRules", arguments: { envId: "env-b" } }),
    ]);
    expect(list.structuredContent).toEqual({ Action: "DescribeEnvIssueList", EnvId: "env-a" });
    expect(rules.structuredContent).toEqual({ Action: "DescribeEnvIssueRuleList", EnvId: "env-b" });
    const bound = await client.callTool({ name: "queryIssueRules", arguments: {} });
    expect(bound.structuredContent).toMatchObject({ EnvId: "bound-env" });
    const invalid = await client.callTool({ name: "queryIssues", arguments: { action: "get" } });
    expect(invalid.isError).toBe(true);
  } finally {
    await client.close();
    await server.close();
  }
});
