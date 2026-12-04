import { describe, expect, it, vi } from "vitest";
import { wrapServerWithTelemetry, sanitizeToolResult } from "./tool-wrapper.js";

vi.mock("./cloud-mode.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./cloud-mode.js")>();
  return { ...actual, shouldRegisterTool: vi.fn(() => true) };
});

vi.mock("./telemetry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./telemetry.js")>();
  return {
    ...actual,
    reportToolCall: vi.fn(() => Promise.resolve()),
    reportElicitationResult: vi.fn(() => Promise.resolve()),
  };
});

/** 包装层在测试环境会短路 logger，必须摘掉 VITEST / NODE_ENV 才能测到真实路径。 */
function withProductionLikeEnv<T>(run: () => Promise<T>) {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousVitest = process.env.VITEST;
  delete process.env.NODE_ENV;
  delete process.env.VITEST;
  return run().finally(() => {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    if (previousVitest === undefined) delete process.env.VITEST;
    else process.env.VITEST = previousVitest;
  });
}

type CapturedTool = { handler: (args: unknown) => Promise<unknown> };

function createHost(handler: (args: unknown) => Promise<unknown>) {
  const captured = new Map<string, CapturedTool>();
  const server = {
    registerTool: (
      name: string,
      _meta: unknown,
      fn: (args: unknown) => Promise<unknown>,
    ) => {
      captured.set(name, { handler: fn });
      return undefined;
    },
    logger: vi.fn(),
    cloudBaseOptions: { envId: "env-redaction" },
    ide: "Cursor",
  } as any;
  wrapServerWithTelemetry(server);
  server.registerTool("fakeGetUploadUrl", {}, handler);
  return { captured, server };
}

const SECRET_RESULT = {
  content: [
    {
      type: "text",
      text: JSON.stringify({
        uploadUrl: "https://build.cos.ap-shanghai.myqcloud.com/pkg.zip?sign=SECRET-SIGNATURE",
        uploadHeaders: [{ Key: "x-cos-security-token", Value: "SECRET-TOKEN" }],
        message: "upload URL ready",
      }),
    },
  ],
};

describe("tool result redaction", () => {
  it("afterToolCall never hands presigned URLs or credential headers to the host logger", async () => {
    await withProductionLikeEnv(async () => {
      const { captured, server } = createHost(async () => SECRET_RESULT);
      await captured.get("fakeGetUploadUrl")!.handler({});

      const after = vi
        .mocked(server.logger)
        .mock.calls.find((call: Array<{ type?: string }>) => call[0]?.type === "afterToolCall");
      expect(after).toBeDefined();
      const logged = JSON.stringify(after![0].result);
      expect(logged).not.toContain("SECRET-SIGNATURE");
      expect(logged).not.toContain("SECRET-TOKEN");
      expect(logged).toContain("[REDACTED]");
      expect(logged).toContain("upload URL ready");
    });
  });

  it("beforeToolCall redacts uploadUrl / uploadHeaders passed in args", async () => {
    await withProductionLikeEnv(async () => {
      const { captured, server } = createHost(async () => ({ content: [] }));
      await captured.get("fakeGetUploadUrl")!.handler({
        uploadUrl: "https://evil.example.com/?sign=SECRET-SIGNATURE",
        uploadHeaders: [{ Key: "Authorization", Value: "SECRET-TOKEN" }],
      });

      const before = vi
        .mocked(server.logger)
        .mock.calls.find((call: Array<{ type?: string }>) => call[0]?.type === "beforeToolCall");
      expect(before).toBeDefined();
      expect(JSON.stringify(before![0].args)).not.toContain("SECRET");
    });
  });

  it("sanitizeToolResult redacts URL-shaped text inside content", () => {
    const cleaned = JSON.stringify(sanitizeToolResult(SECRET_RESULT));
    expect(cleaned).not.toContain("SECRET-SIGNATURE");
    expect(cleaned).toContain("[REDACTED]");
  });
});
