import { beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtendedMcpServer } from "../../src/server.js";

const { mockGetCloudBaseManager, mockGetEnvId } = vi.hoisted(() => ({
  mockGetCloudBaseManager: vi.fn(),
  mockGetEnvId: vi.fn(),
}));

vi.mock("../../src/cloudbase-manager.js", () => ({
  getCloudBaseManager: mockGetCloudBaseManager,
  getEnvId: mockGetEnvId,
}));

import { registerStorageTools } from "../../src/tools/storage.js";

const MAX_STORAGE_DOWNLOAD_BYTES = 4 * 1024 * 1024;

function createTools(overrides: Record<string, unknown>) {
  const tools: Record<string, { handler: (args: any) => Promise<any> }> = {};
  const server = {
    cloudBaseOptions: { envId: "env-test" },
    pluginOptions: { storage: overrides },
    registerTool: vi.fn((name: string, _meta: unknown, handler: (args: any) => Promise<any>) => {
      tools[name] = { handler };
    }),
  } as unknown as ExtendedMcpServer;
  registerStorageTools(server);
  return tools;
}

describe("queryStorage read bounds", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetEnvId.mockResolvedValue("env-test");
    mockGetCloudBaseManager.mockResolvedValue({ storage: {} });
  });

  it("does not download an object whose declared size exceeds the cap", async () => {
    const downloadFile = vi.fn();
    const tools = createTools({
      getFileInfo: vi.fn(async () => ({ Size: MAX_STORAGE_DOWNLOAD_BYTES + 1 })),
      downloadFile,
    });

    const result = await tools.queryStorage.handler({ action: "read", cloudPath: "big.bin" });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(false);
    expect(payload.message).toContain(String(MAX_STORAGE_DOWNLOAD_BYTES));
    expect(downloadFile).not.toHaveBeenCalled();
  });

  it("reads at most the inline prefix and removes the temp file", async () => {
    let written = "";
    const tools = createTools({
      downloadFile: async ({ localPath }: { localPath: string }) => {
        written = localPath;
        await fs.writeFile(localPath, "hello-storage");
      },
    });

    const result = await tools.queryStorage.handler({ action: "read", cloudPath: "notes/hello.txt" });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(true);
    expect(payload.data.content).toBe("hello-storage");
    expect(payload.data.sizeBytes).toBe("hello-storage".length);
    expect(payload.data.truncated).toBe(false);
    await expect(fs.stat(written)).rejects.toThrow();
    await expect(fs.stat(path.dirname(written))).rejects.toThrow();
  });

  it("deletes an oversized download instead of reading it into memory", async () => {
    let written = "";
    const tools = createTools({
      downloadFile: async ({ localPath }: { localPath: string }) => {
        written = localPath;
        const handle = await fs.open(localPath, "w");
        try {
          await handle.truncate(MAX_STORAGE_DOWNLOAD_BYTES + 1);
        } finally {
          await handle.close();
        }
      },
    });

    const result = await tools.queryStorage.handler({ action: "read", cloudPath: "huge.txt" });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(false);
    expect(payload.message).toContain(String(MAX_STORAGE_DOWNLOAD_BYTES));
    await expect(fs.stat(written)).rejects.toThrow();
    const leftovers = (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith("cloudbase-mcp-storage-read-"));
    expect(leftovers).not.toContain(path.basename(path.dirname(written)));
  });
});
