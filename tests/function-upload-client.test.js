/**
 * Client-side contract checks for two-phase cloud function ZIP deployment.
 *
 * These run against the built MCP server over stdio, with no cloud credential
 * and no network call: they verify what an MCP client sees in tools/list and
 * how the server rejects a bad upload receipt before any cloud API is issued.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

const __dirname = dirname(fileURLToPath(import.meta.url));

let client;
let transport;

const textOf = (result) => result?.content?.find?.((c) => c?.type === 'text')?.text ?? '';
const payloadOf = (result) => {
  const text = textOf(result);
  try {
    return JSON.parse(text);
  } catch {
    return { message: text };
  }
};

beforeAll(async () => {
  client = new Client(
    { name: 'test-client-function-upload', version: '1.0.0' },
    { capabilities: {} },
  );
  transport = new StdioClientTransport({
    command: 'node',
    args: [join(__dirname, '../mcp/dist/cli.cjs')],
    env: {
      ...process.env,
      // Bind an env so the call reaches the tool handler; no cloud credential
      // is needed because malformed receipts are rejected before any API call.
      CLOUDBASE_ENV_ID: process.env.CLOUDBASE_ENV_ID || 'ai-native-d1ggefhgb8c27e3e8',
      CLOUDBASE_MCP_PLUGINS_ENABLED:
        'env,database,functions,hosting,storage,setup,rag,gateway,download,security-rule,invite-code,cloudrun',
    },
  });
  await client.connect(transport);
}, 60_000);

afterAll(async () => {
  await client?.close?.();
});

describe('two-phase function upload client surface', () => {
  test('tools/list exposes the server-issued receipt instead of the bucket triplet', async () => {
    const { tools } = await client.listTools();
    const manage = tools.find((t) => t.name === 'manageFunctions');
    const query = tools.find((t) => t.name === 'queryFunctions');
    expect(manage, 'manageFunctions is registered').toBeDefined();
    expect(query, 'queryFunctions is registered').toBeDefined();

    const code = manage.inputSchema?.properties?.code;
    expect(code?.properties?.tempCosObjectName).toBeDefined();
    expect(code?.required).toContain('tempCosObjectName');
    expect(code?.properties?.cosBucketName).toBeUndefined();
    expect(code?.properties?.cosObjectName).toBeUndefined();

    expect(query.description).toContain('代码包上传地址');
    expect(code.description).toContain('tempCosObjectName');
  });

  test('an unknown code field is rejected at the client boundary', async () => {
    const result = await client.callTool({
      name: 'manageFunctions',
      arguments: {
        action: 'createFunction',
        func: { name: 'zipDemo' },
        code: { tempCosObjectName: '2026-12-10/12345/env-test/zipDemo.zip', cosObjectKey: 'typo' },
      },
    });
    const text = textOf(result);
    expect(result.isError).toBe(true);
    expect(text).toContain('cosObjectKey');
    expect(text).not.toContain('DescribeEnvs');
  });

  test.each([
    ['URL', 'https://evil.example.com/code.zip'],
    ['path traversal', '/tmp/../code.zip'],
    ['empty', ''],
  ])('a malformed receipt (%s) is rejected before any cloud call', async (_label, value) => {
    const result = await client.callTool({
      name: 'manageFunctions',
      arguments: {
        action: 'updateFunctionCode',
        functionName: 'zipDemo',
        code: { tempCosObjectName: value },
      },
    });
    const payload = payloadOf(result);
    expect(payload.success).toBe(false);
    expect(payload.errorCode ?? '').toBe('FUNCTION_UPLOAD_TARGET_NOT_FOUND');
    const text = textOf(result);
    expect(text).toContain('getFunctionUploadUrl');
    expect(text).not.toContain('evil.example.com');
    expect(text).not.toContain('DescribeEnvs');
  });

  test('a legacy bucket triplet is rejected at the client boundary', async () => {
    const result = await client.callTool({
      name: 'manageFunctions',
      arguments: {
        action: 'createFunction',
        func: { name: 'zipDemo' },
        code: {
          cosBucketName: 'some-bucket',
          cosObjectName: 'fnzip-upload/1/zipDemo.zip',
        },
      },
    });
    const text = textOf(result);
    expect(result.isError).toBe(true);
    expect(text).toContain('cosObjectName');
    expect(text).not.toContain('DescribeEnvs');
  });
});
