/** Sandbox for deploy preview iframes. Same-origin is intentionally omitted. */
export const DEPLOY_PREVIEW_SANDBOX = "allow-scripts allow-forms allow-popups";

export const DEPLOY_PREVIEW_REFERRER_POLICY = "no-referrer";

/** Accept only http(s) URLs. Reject javascript:, data:, and unparseable values. */
export function isSafeHttpUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}
