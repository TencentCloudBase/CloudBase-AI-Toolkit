import { afterEach, describe, expect, it, vi } from "vitest";
import { ElicitRequestURLParamsSchema, ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import {
  ELICITATION_DEFAULT_TIMEOUT_MS,
  isFormElicitationSupported,
  isUrlElicitationSupported,
  requestChoiceElicitation,
  requestUrlElicitation,
} from "./elicitation.js";
import { telemetryReporter } from "./telemetry.js";

// 与 telemetry.test.ts 同因：上报会读本地登录态取 uin，单测里必须挡住真实凭证与网络。
vi.mock("../auth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth.js")>();
  return { ...actual, peekLoginState: vi.fn(async () => null) };
});

vi.mock("../cloudbase-manager.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../cloudbase-manager.js")>();
  return { ...actual, fetchEnvOwnerUin: vi.fn(async () => null) };
});

type Mocked = { mock: { calls: any[][] } };

/** 取第 i 次调用的第 j 个参数；没调用过就返回空对象（断言随后自然失败，不用 `!`） */
const callArg = (fn: Mocked, i: number, j: number) =>
  (fn.mock.calls[i]?.[j] ?? {}) as Record<string, any>;

function makeServer(options: {
  capabilities?: unknown;
  elicitInput?: (params: any, opts?: any) => Promise<any>;
}) {
  return {
    server: {
      getClientCapabilities: () => options.capabilities,
      ...(options.elicitInput ? { elicitInput: options.elicitInput } : {}),
    },
  };
}

const FORM_CAPS = { elicitation: { form: {} } };

describe("isFormElicitationSupported", () => {
  it("认 elicitation.form；空对象 {} 在 SDK 里会被预处理成 form，原始值不算", () => {
    expect(isFormElicitationSupported(makeServer({ capabilities: FORM_CAPS }))).toBe(true);
    expect(
      isFormElicitationSupported(makeServer({ capabilities: { elicitation: {} } })),
    ).toBe(false);
    expect(
      isFormElicitationSupported(makeServer({ capabilities: { elicitation: { url: {} } } })),
    ).toBe(false);
    expect(isFormElicitationSupported(makeServer({ capabilities: undefined }))).toBe(false);
  });
});

describe("isUrlElicitationSupported", () => {
  it("recognises elicitation.url and does not treat form-only as URL mode", () => {
    expect(isUrlElicitationSupported(makeServer({ capabilities: { elicitation: { url: {} } } }))).toBe(
      true,
    );
    expect(isUrlElicitationSupported(makeServer({ capabilities: FORM_CAPS }))).toBe(false);
    expect(isUrlElicitationSupported(makeServer({ capabilities: undefined }))).toBe(false);
  });
});

describe("requestChoiceElicitation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const spyReport = () => vi.spyOn(telemetryReporter, "report").mockResolvedValue(undefined);

  it("客户端没声明能力：不弹、上报 unsupported、不抛错", async () => {
    const report = spyReport();
    const outcome = await requestChoiceElicitation(makeServer({ capabilities: {} }), {
      message: "你想做什么？",
      field: "goal",
      options: ["查数据", "部署上线"],
      context: { toolName: "auth" },
    });

    // durationMs 未发起调用，固定为 0；这里断言存在即可，数值本身不是被测行为
    expect(outcome).toEqual({
      status: "unsupported",
      reason: "client_declares_no_form_elicitation",
      durationMs: 0,
    });
    expect(report.mock.calls.map((c) => c[0])).toEqual(["toolkit_elicitation"]);
    expect(callArg(report, 0, 1)).toMatchObject({
      phase: "unsupported",
      field: "goal",
      optionCount: "2",
    });
  });

  it("accept：回传选项内的值，上报 requested → accepted（带耗时）", async () => {
    const report = spyReport();
    const elicit = vi.fn(async () => ({ action: "accept", content: { goal: "查数据" } }));
    const outcome = await requestChoiceElicitation(
      makeServer({ capabilities: FORM_CAPS, elicitInput: elicit }),
      {
        message: "你想做什么？",
        field: "goal",
        options: ["查数据", "部署上线"],
        context: { toolName: "auth" },
      },
    );

    expect(outcome).toEqual({ status: "accepted", value: "查数据", durationMs: expect.any(Number) });
    expect(report.mock.calls.map((c) => c[0])).toEqual([
      "toolkit_elicitation",
      "toolkit_elicitation",
    ]);
    expect(callArg(report, 0, 1).phase).toBe("requested");
    const accepted = callArg(report, 1, 1);
    expect(accepted).toMatchObject({ phase: "accepted", value: "查数据" });
    expect(Number(accepted.duration)).toBeGreaterThanOrEqual(0);

    // 表单必须是单选 enum（且不得出现凭据类字段 —— 规范 MUST NOT）
    const sentParams = callArg(elicit, 0, 0);
    expect(sentParams.mode).toBe("form");
    expect(sentParams.requestedSchema.properties.goal.enum).toEqual(["查数据", "部署上线"]);
  });

  it("decline / cancel 都归 declined（cancel 保留原始动作）", async () => {
    const report = spyReport();
    for (const action of ["decline", "cancel"]) {
      report.mockClear();
      const outcome = await requestChoiceElicitation(
        makeServer({ capabilities: FORM_CAPS, elicitInput: async () => ({ action }) }),
        { message: "?", field: "goal", options: ["a", "b"] },
      );
      expect(outcome.status).toBe("declined");
      const last = callArg(report, report.mock.calls.length - 1, 1);
      expect(last.phase).toBe("declined");
      expect(last.error).toBe(action === "cancel" ? "cancel" : undefined);
    }
  });

  it("超时（SDK RequestTimeout）→ timeout，且不抛错", async () => {
    const report = spyReport();
    const outcome = await requestChoiceElicitation(
      makeServer({
        capabilities: FORM_CAPS,
        elicitInput: async () => {
          throw new McpError(ErrorCode.RequestTimeout, "Request timed out");
        },
      }),
      { message: "?", field: "goal", options: ["a"], timeoutMs: 1234 },
    );
    expect(outcome).toEqual({
      status: "timeout",
      reason: "no_answer_within_1234ms",
      durationMs: expect.any(Number),
    });
    expect(callArg(report, report.mock.calls.length - 1, 1).phase).toBe("timeout");
  });

  it("协议异常 → error，不抛错", async () => {
    const report = spyReport();
    const outcome = await requestChoiceElicitation(
      makeServer({
        capabilities: FORM_CAPS,
        elicitInput: async () => {
          throw new Error("transport closed");
        },
      }),
      { message: "?", field: "goal", options: ["a"] },
    );
    expect(outcome).toEqual({ status: "error", reason: "transport closed", durationMs: expect.any(Number) });
    expect(callArg(report, report.mock.calls.length - 1, 1).phase).toBe("error");
  });

  it("回传不在选项里的值按 error 记，不当成成功", async () => {
    const report = spyReport();
    const outcome = await requestChoiceElicitation(
      makeServer({
        capabilities: FORM_CAPS,
        elicitInput: async () => ({ action: "accept", content: { goal: "我自己编的" } }),
      }),
      { message: "?", field: "goal", options: ["a", "b"] },
    );
    expect(outcome).toEqual({ status: "error", reason: "unexpected_value", durationMs: expect.any(Number) });
    expect(callArg(report, report.mock.calls.length - 1, 1).phase).toBe("error");
  });

  it("把在途请求 id 与超时透传给 SDK", async () => {
    spyReport();
    const elicit = vi.fn(async () => ({ action: "decline" }));
    await requestChoiceElicitation(makeServer({ capabilities: FORM_CAPS, elicitInput: elicit }), {
      message: "?",
      field: "goal",
      options: ["a"],
      context: { relatedRequestId: "req-42" as never },
    });
    const opts = callArg(elicit, 0, 1);
    expect(opts.relatedRequestId).toBe("req-42");
    expect(opts.timeout).toBe(ELICITATION_DEFAULT_TIMEOUT_MS);
  });

  it("form mode refuses credential field names and never elicits", async () => {
    const report = spyReport();
    const elicit = vi.fn(async () => ({ action: "accept", content: { apiKey: "secret" } }));
    const outcome = await requestChoiceElicitation(
      makeServer({ capabilities: FORM_CAPS, elicitInput: elicit }),
      { message: "paste key", field: "apiKey", options: ["x"] },
    );
    expect(outcome).toEqual({
      status: "error",
      reason: "form_mode_refuses_credentials",
      durationMs: 0,
    });
    expect(elicit).not.toHaveBeenCalled();
    expect(callArg(report, report.mock.calls.length - 1, 1).error).toBe(
      "form_mode_refuses_credentials",
    );
  });
});

describe("requestUrlElicitation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const spyReport = () => vi.spyOn(telemetryReporter, "report").mockResolvedValue(undefined);
  const URL_CAPS = { elicitation: { url: {} } };
  const CONSOLE_URL = "https://tcb.cloud.tencent.com/dev?envId=env-abc";

  it("sends mode=url with the console URL and accepts without returning a secret", async () => {
    spyReport();
    const elicit = vi.fn(async () => ({ action: "accept", content: { apiKey: "should-not-be-read" } }));
    const outcome = await requestUrlElicitation(
      makeServer({ capabilities: URL_CAPS, elicitInput: elicit }),
      { message: "open console", url: CONSOLE_URL, context: { toolName: "auth" } },
    );
    expect(outcome.status).toBe("accepted");
    expect(outcome).toMatchObject({ value: "opened" });
    const sent = callArg(elicit, 0, 0);
    expect(sent.mode).toBe("url");
    expect(sent.url).toBe(CONSOLE_URL);
    expect(sent.elicitationId).toEqual(expect.any(String));
    expect(sent.elicitationId.length).toBeGreaterThan(0);
    expect(sent.requestedSchema).toBeUndefined();
    expect(() => ElicitRequestURLParamsSchema.parse(sent)).not.toThrow();
  });

  it("returns unsupported when the client has no URL mode", async () => {
    spyReport();
    const outcome = await requestUrlElicitation(makeServer({ capabilities: FORM_CAPS }), {
      message: "open console",
      url: CONSOLE_URL,
    });
    expect(outcome).toEqual({
      status: "unsupported",
      reason: "client_declares_no_url_elicitation",
      durationMs: 0,
    });
  });

  it("keeps timeout / decline as the existing terminal outcomes", async () => {
    spyReport();
    const timeout = await requestUrlElicitation(
      makeServer({
        capabilities: URL_CAPS,
        elicitInput: async () => {
          throw new McpError(ErrorCode.RequestTimeout, "Request timed out");
        },
      }),
      { message: "open console", url: CONSOLE_URL, timeoutMs: 1234 },
    );
    expect(timeout.status).toBe("timeout");

    const declined = await requestUrlElicitation(
      makeServer({
        capabilities: URL_CAPS,
        elicitInput: async () => ({ action: "decline" }),
      }),
      { message: "open console", url: CONSOLE_URL },
    );
    expect(declined.status).toBe("declined");
  });
});
