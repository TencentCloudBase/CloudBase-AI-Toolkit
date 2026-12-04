export type ToolPayload = Record<string, unknown>;

export type ToolNextStep = {
  tool?: string;
  action: string;
  required_params?: string[];
  suggested_args?: Record<string, unknown>;
};

/**
 * `meta` rides along in `_meta`, which the model never sees: it is the channel for data the UI
 * needs in full while the text payload keeps only the summary the model reasons about.
 */
export function buildJsonToolResult(payload: ToolPayload, meta?: Record<string, unknown>) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
    ...(meta && Object.keys(meta).length > 0 ? { _meta: meta } : {}),
  };
}

/**
 * Detect tool results that carry a business-failure payload ({ success: false, ... }).
 * Checks structuredContent, the top level, and JSON-serializable text content items.
 */
export function isBusinessFailureToolResult(result: unknown): boolean {
  if (!result || typeof result !== "object") {
    return false;
  }
  const record = result as Record<string, unknown>;
  if (record.success === false) {
    return true;
  }
  if (
    record.structuredContent &&
    typeof record.structuredContent === "object" &&
    (record.structuredContent as Record<string, unknown>).success === false
  ) {
    return true;
  }
  const content = Array.isArray(record.content) ? record.content : [];
  for (const item of content) {
    if (!item || (item as Record<string, unknown>).type !== "text") {
      continue;
    }
    const text = (item as Record<string, unknown>).text;
    if (typeof text !== "string") {
      continue;
    }
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && parsed.success === false) {
        return true;
      }
    } catch {
      // Non-JSON text payloads carry no structured success flag.
    }
  }
  return false;
}

/**
 * Ensure MCP isError=true on business-failure results so clients don't misread
 * structured { success: false } payloads as successful calls.
 */
export function withBusinessFailureIsError<T>(result: T): T {
  if (!result || typeof result !== "object") {
    return result;
  }
  const record = result as Record<string, unknown>;
  if (record.isError === true || !isBusinessFailureToolResult(result)) {
    return result;
  }
  return { ...record, isError: true } as T;
}

/**
 * 纯文本失败回执：**必须显式带 `isError: true`**。
 *
 * 为什么需要它：`withBusinessFailureIsError` 只能识别结构化的 `{ success: false }`
 * 载荷（`isBusinessFailureToolResult` 会 JSON.parse 文本内容再嗅 `success`）。工具在自己
 * 的 catch 里返回 `{ content: [{ type: "text", text }] }` 这种**纯文本**回执时，文本不是
 * JSON，嗅探不到任何失败标记 → 客户端只看到 `isError: false`，把失败当成功处理。
 *
 * 实测（F7）：`queryEnv(action="usage")` 不带 envId 时抛出的引导文案就是这样返回的，
 * 只看 `isError` 的客户端会漏判。MCP 协议里 `isError` 是唯一可靠的失败标记，别省。
 */
export function buildTextErrorResult(text: string, options?: { code?: string }) {
  return {
    content: [
      {
        type: "text" as const,
        text,
      },
    ],
    isError: true as const,
    // 失败遥测要读错误码，但文本回执本身不能变成 JSON；_meta 是 MCP 规范位，
    // 模型看不到，包装层在返回给客户端前会读它。
    ...(options?.code ? { _meta: { code: options.code } } : {}),
  };
}

export class ToolPayloadError extends Error {
  payload: ToolPayload;

  constructor(payload: ToolPayload) {
    super(typeof payload.message === "string" ? payload.message : "Tool payload error");
    this.name = "ToolPayloadError";
    this.payload = payload;
  }
}

export function isToolPayloadError(error: unknown): error is ToolPayloadError {
  return error instanceof ToolPayloadError;
}

export function toolPayloadErrorToResult(error: unknown) {
  if (!isToolPayloadError(error)) {
    return null;
  }
  return buildJsonToolResult(error.payload);
}

export function buildAuthNextStep(
  action: string,
  options?: {
    requiredParams?: string[];
    suggestedArgs?: Record<string, unknown>;
  },
): ToolNextStep {
  return {
    tool: "auth",
    action,
    required_params: options?.requiredParams,
    suggested_args: options?.suggestedArgs ?? { action },
  };
}

export function throwToolPayloadError(payload: ToolPayload): never {
  throw new ToolPayloadError(payload);
}
