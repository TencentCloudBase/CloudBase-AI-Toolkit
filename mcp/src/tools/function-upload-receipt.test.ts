import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import {
  buildFunctionUploadFileName,
  isTempCosObjectName,
  resolveScfTempCosRegionPrefix,
  SCF_TEMP_COS_APP_ID,
  SCF_TEMP_COS_REGION_PREFIX,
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

/**
 * SCF 临时桶常量是 `@cloudbase/manager-node` 内部 `SCF_TEMP_COS` 的镜像。
 *
 * 为什么不 import：顶层 `lib/index.js` 不导出它，深层 `lib/constant.js` 旁边
 * 没有 `.d.ts`，静态导入过不了 tsc（TS7016）。既然只能留副本，就得让副本
 * **过期即失败** —— 这里在测试期用 `createRequire` 读 SDK 真值逐字比对，
 * 上游增删地域或换 AppId 时 CI 会红，而不是让 MCP 静默拼出错误的桶地址。
 */
describe("SCF_TEMP_COS mirror stays in sync with @cloudbase/manager-node", () => {
  const require = createRequire(import.meta.url);
  const sdkConstants = require("@cloudbase/manager-node/lib/constant.js") as {
    SCF_TEMP_COS: {
      APPID: string;
      REGION_PREFIX_MAP: Record<string, string>;
    };
  };

  it("mirrors the SDK AppId", () => {
    expect(SCF_TEMP_COS_APP_ID).toBe(sdkConstants.SCF_TEMP_COS.APPID);
  });

  it("mirrors the SDK region prefix map exactly", () => {
    expect({ ...SCF_TEMP_COS_REGION_PREFIX }).toEqual(
      sdkConstants.SCF_TEMP_COS.REGION_PREFIX_MAP,
    );
  });
});

describe("resolveScfTempCosRegionPrefix", () => {
  it("returns the SDK prefix for every region the SDK knows", () => {
    for (const [region, prefix] of Object.entries(SCF_TEMP_COS_REGION_PREFIX)) {
      expect(resolveScfTempCosRegionPrefix(region)).toBe(prefix);
    }
  });

  it.each([
    ["an unmapped region", "ap-nanjing"],
    ["an unmapped region", "ap-chengdu"],
    ["an unmapped region", "ap-hongkong"],
    ["an empty string", ""],
    ["a prototype key", "constructor"],
    ["a prototype key", "toString"],
  ])("returns undefined for %s (%s)", (_label, region) => {
    expect(resolveScfTempCosRegionPrefix(region)).toBeUndefined();
  });
});
