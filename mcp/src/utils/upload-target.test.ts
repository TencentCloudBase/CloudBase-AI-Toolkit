import { describe, it, expect } from "vitest";
import {
  assertSafeUploadUrl,
  assertSafeUploadHeaders,
  assertDeployReceipt,
  UploadTargetError,
  MAX_RECEIPT_TTL_SECONDS,
  type DeployReceipt,
} from "./upload-target.js";

const VALID_UPLOAD_URL =
  "https://build-1250000000.cos.ap-shanghai.myqcloud.com/pkg/code.zip?sign=placeholder";

/** DescribeCloudBaseBuildService 在国内站与国际站实际签发的 host（路径与签名用占位值）。 */
const REAL_PLATFORM_UPLOAD_URL =
  "https://cloudbaserun-code-cos.cloudbase.net/pkg/placeholder/pkg.zip?q-signature=placeholder";

/** 与 rag-doc-url-guard.test.ts 同款绕过集，加两段式特有的端口 / fragment / 尾点形式。 */
const REFUSED_URLS: Array<[string, string]> = [
  ["loopback", "http://127.0.0.1:8080/secret.zip"],
  ["loopback over https", "https://127.0.0.1/secret.zip"],
  ["cloud metadata", "http://169.254.169.254/latest/meta-data/iam/security-credentials/"],
  ["cloud metadata over https", "https://169.254.169.254/latest/meta-data/"],
  ["rfc1918", "http://10.0.0.5/internal.zip"],
  ["rfc1918 over https", "https://192.168.1.10/internal.zip"],
  ["ipv6 loopback", "https://[::1]/secret.zip"],
  ["arbitrary host", "https://evil.example.com/code.zip"],
  ["protocol-relative", "//evil.example.com/code.zip"],
  ["non-http scheme", "file:///etc/passwd"],
  ["host suffix trick", "https://build.cos.ap-shanghai.myqcloud.com.evil.example.com/code.zip"],
  ["platform host suffix trick", "https://cloudbaserun-code-cos.cloudbase.net.evil.example.com/code.zip"],
  ["sibling host under the same registered domain", "https://evil.cloudbaserun-code-cos.cloudbase.net/code.zip"],
  ["platform host with an extra label", "https://evilcloudbaserun-code-cos.cloudbase.net/code.zip"],
  ["userinfo trick", "https://build.cos.ap-shanghai.myqcloud.com@evil.example.com/code.zip"],
  ["userinfo on allowed host", "https://u:p@build.cos.ap-shanghai.myqcloud.com/code.zip"],
  ["registrable TLD swap", "https://build.cos.ap-shanghai.myqcloud.com.md/code.zip"],
  ["uppercase loopback", "HTTP://127.0.0.1/secret.zip"],
  ["scheme without slashes - loopback", "http:127.0.0.1:8080/secret.zip"],
  ["scheme without slashes - metadata", "http:169.254.169.254/latest/meta-data/x"],
  ["scheme without slashes - rfc1918", "http:10.0.0.5/internal.zip"],
  ["scheme without slashes - https", "https:evil.example.com/code.zip"],
  ["scheme without slashes - uppercase", "HTTP:127.0.0.1/secret.zip"],
  ["scheme without slashes - host suffix", "https:build.cos.ap-shanghai.myqcloud.com.evil.example.com/code.zip"],
  ["non-default port", "https://build.cos.ap-shanghai.myqcloud.com:8443/code.zip"],
  ["fragment", "https://build.cos.ap-shanghai.myqcloud.com/code.zip#evil"],
  ["trailing dot FQDN", "https://build.cos.ap-shanghai.myqcloud.com./code.zip"],
  ["empty", ""],
  ["scheme without slashes on allowed host", "https:build.cos.ap-shanghai.myqcloud.com/code.zip"],
  ["backslash", "https://build.cos.ap-shanghai.myqcloud.com\\evil/code.zip"],
  ["control character", "https://build.cos.ap-shanghai.myqcloud.com/code\x00.zip"],
];

describe("assertSafeUploadUrl", () => {
  it("accepts a platform-issued https COS URL and keeps the signature", () => {
    const result = assertSafeUploadUrl(VALID_UPLOAD_URL);
    expect(result.host).toBe("build-1250000000.cos.ap-shanghai.myqcloud.com");
    expect(result.url).toContain("sign=placeholder");
  });

  it("accepts the host actually issued by the build service and keeps its signature", () => {
    const result = assertSafeUploadUrl(REAL_PLATFORM_UPLOAD_URL);
    expect(result.host).toBe("cloudbaserun-code-cos.cloudbase.net");
    expect(result.url).toContain("q-signature=placeholder");
  });

  it("accepts an explicit default port and returns the original string", () => {
    const url = VALID_UPLOAD_URL.replace(".myqcloud.com/", ".myqcloud.com:443/");
    const result = assertSafeUploadUrl(url);
    expect(result.host).toBe("build-1250000000.cos.ap-shanghai.myqcloud.com");
    expect(result.url).toBe(url);
  });

  it.each(REFUSED_URLS)("refuses %s", (_label, raw) => {
    expect(() => assertSafeUploadUrl(raw)).toThrow(UploadTargetError);
  });

  it("never puts the rejected URL into the error message", () => {
    try {
      assertSafeUploadUrl("https://user:token@evil.example.com/code.zip?sign=secret");
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(UploadTargetError);
      expect((error as Error).message).not.toContain("secret");
      expect((error as Error).message).not.toContain("evil.example.com");
    }
  });

  it("validates server-issued upload headers", () => {
    expect(assertSafeUploadHeaders([{ Key: "x-cos-security-token", Value: "abc" }])).toEqual([
      { Key: "x-cos-security-token", Value: "abc" },
    ]);
    expect(() => assertSafeUploadHeaders([{ Key: "Host", Value: "169.254.169.254" }])).toThrow(
      UploadTargetError,
    );
    expect(() => assertSafeUploadHeaders([{ Key: "X", Value: "a\r\nHost: evil" }])).toThrow(
      UploadTargetError,
    );
    expect(() => assertSafeUploadHeaders([{ Key: "X" }])).toThrow(UploadTargetError);
    expect(() => assertSafeUploadHeaders("not-an-array")).toThrow(UploadTargetError);
  });

  it("supports explicit suffix and exact-host rules without ever falling back to DNS", () => {
    expect(() => assertSafeUploadUrl("https://my-host.internal/code.zip", [".myqcloud.com"])).toThrow(
      UploadTargetError,
    );
    expect(assertSafeUploadUrl("https://my-host.internal/code.zip", [".internal"]).host).toBe(
      "my-host.internal",
    );
    expect(assertSafeUploadUrl("https://my-host.internal/code.zip", ["my-host.internal"]).host).toBe(
      "my-host.internal",
    );
    expect(() =>
      assertSafeUploadUrl("https://sub.my-host.internal/code.zip", ["my-host.internal"]),
    ).toThrow(UploadTargetError);
  });
});

const NOW = 1_800_000_000;
const EXPECTED = { envId: "env-abc", serverName: "my-service" };

function makeReceipt(overrides: Partial<DeployReceipt> = {}): DeployReceipt {
  return {
    packageName: "pkg-2f8c1a.zip",
    packageVersion: "v1",
    envId: EXPECTED.envId,
    serverName: EXPECTED.serverName,
    issuedAt: NOW,
    expiresAt: NOW + 600,
    ...overrides,
  };
}

describe("assertDeployReceipt", () => {
  it("accepts a fresh receipt bound to the current env and service", () => {
    expect(assertDeployReceipt(makeReceipt(), EXPECTED, NOW)).toMatchObject({
      packageName: "pkg-2f8c1a.zip",
    });
  });

  it.each([
    ["expired", { expiresAt: NOW - 1 }],
    ["not yet valid", { issuedAt: NOW + 3600, expiresAt: NOW + 4200 }],
    ["ttl too long", { expiresAt: NOW + MAX_RECEIPT_TTL_SECONDS + 1 }],
    ["ttl not positive", { expiresAt: NOW }],
    ["cross env", { envId: "env-other" }],
    ["cross service", { serverName: "other-service" }],
    ["traversal in package name", { packageName: "../other.zip" }],
    ["dot-only package name", { packageName: ".." }],
    ["single dot package name", { packageName: "." }],
    ["dot-only version", { packageVersion: ".." }],
    ["URL-ish package name", { packageName: "https://evil.example.com/x" }],
    ["empty package version", { packageVersion: "" }],
    ["non-integer time", { issuedAt: 1.5 }],
  ] as Array<[string, Partial<DeployReceipt>]>)("refuses %s", (_label, overrides) => {
    expect(() => assertDeployReceipt(makeReceipt(overrides), EXPECTED, NOW)).toThrow(
      UploadTargetError,
    );
  });

  it("throws a code-only error so a receipt cannot leak into logs", () => {
    try {
      assertDeployReceipt(makeReceipt({ envId: "env-other" }), EXPECTED, NOW);
      expect.unreachable("should have thrown");
    } catch (error) {
      expect((error as UploadTargetError).code).toBe("receipt_env_mismatch");
      expect((error as Error).message).toBe("receipt_env_mismatch");
    }
  });
});
