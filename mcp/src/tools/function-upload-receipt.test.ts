import { describe, expect, it } from "vitest";
import {
  buildFunctionUploadFileName,
  isTempCosObjectName,
  TEMP_COS_OBJECT_NAME_MAX_LENGTH,
} from "./function-cos-upload.js";

describe("buildFunctionUploadFileName", () => {
  it("falls back to a fixed name when functionName is omitted", () => {
    expect(buildFunctionUploadFileName()).toBe("code.zip");
  });

  it("uses a safe function name", () => {
    expect(buildFunctionUploadFileName("zipDemo-2")).toBe("zipDemo-2.zip");
  });

  it("never lets a function name escape into a path", () => {
    expect(buildFunctionUploadFileName("../escape")).toBe("code.zip");
    expect(buildFunctionUploadFileName("a/b")).toBe("code.zip");
    expect(buildFunctionUploadFileName("a".repeat(61))).toBe("code.zip");
  });

  it("keeps the server-side file name within the 64 character limit", () => {
    expect(buildFunctionUploadFileName("a".repeat(60)).length).toBe(64);
  });
});

describe("isTempCosObjectName", () => {
  it("accepts server-issued keys with and without a leading slash", () => {
    expect(isTempCosObjectName("2026-12-10/12345/env/zipDemo.zip")).toBe(true);
    expect(isTempCosObjectName("/2026-12-10/12345/env/zipDemo.zip")).toBe(true);
  });

  it.each([
    ["empty", ""],
    ["whitespace only", "   "],
    ["leading whitespace", " /tmp/x.zip"],
    ["control character", "/tmp/x\u0000.zip"],
    ["backslash", "\\tmp\\x.zip"],
    ["URL", "https://example.com/x.zip"],
    ["dot segment", "/tmp/../x.zip"],
    ["dot-only segment", "/./x.zip"],
    ["too long", `/${"a".repeat(TEMP_COS_OBJECT_NAME_MAX_LENGTH)}`],
  ])("refuses %s", (_label, value) => {
    expect(isTempCosObjectName(value)).toBe(false);
  });
});
