import { describe, expect, it } from "vitest";
import {
  assertSafeRemoteUrl,
  isPrivateIP,
  validateSafeRemoteUrlSyntax,
} from "../../src/utils/remote-url-safety.js";
import { getAuthConfigValidationError, resolveAuthOptions } from "../../src/auth.js";

const PRIVATE_LITERALS = [
  "::1",
  "[::1]",
  "0:0:0:0:0:0:0:1",
  "::ffff:127.0.0.1",
  "::ffff:7f00:1",
  "::ffff:a9fe:a9fe",
  "64:ff9b::127.0.0.1",
  "64:ff9b::169.254.169.254",
  "64:ff9b:1::127.0.0.1",
  "2002:7f00:0001::",
  "2002:a9fe:a9fe::",
  "2001:0000:4136:e378:8000:63bf:3fff:fdd2",
  "fc00::1",
  "fd12:3456::1",
  "fe80::1",
  "fe80::1%eth0",
  "fec0::1",
  "fec1::1",
  "ff02::1",
  "2001:db8::1",
  "10.0.0.1",
  "127.0.0.1",
  "0.0.0.0",
  "169.254.169.254",
  "100.64.0.1",
  "192.168.1.1",
  "172.16.0.1",
  "2130706433",
  "0x7f000001",
  "0177.0.0.1",
  "127.1",
  "240.0.0.0",
  "255.255.255.255",
];

const PUBLIC_LITERALS = [
  "8.8.8.8",
  "1.1.1.1",
  "::ffff:8.8.8.8",
  "::ffff:0808:0808",
  "2002:0808:0808::",
  "2606:4700:4700::1111",
];

function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state;
  };
}

function toIpv4(value: number): string {
  return [
    (value >>> 24) & 255,
    (value >>> 16) & 255,
    (value >>> 8) & 255,
    value & 255,
  ].join(".");
}

function privateIpv4Sample(next: () => number): number {
  const roll = next() % 6;
  const host = next() & 0xffffff;
  if (roll === 0) return (10 << 24) | host;
  if (roll === 1) return (127 << 24) | (host & 0xffffff);
  if (roll === 2) return (0xa9fe0000 | (host & 0xffff)) >>> 0;
  if (roll === 3) return (0xac100000 | (host & 0xfffff)) >>> 0;
  if (roll === 4) return (0xc0a80000 | (host & 0xffff)) >>> 0;
  return (0x64400000 | (host & 0x3fffff)) >>> 0;
}

describe("dual-stack SSRF literals", () => {
  it("rejects the verified private encodings", () => {
    for (const literal of PRIVATE_LITERALS) {
      expect(isPrivateIP(literal), literal).toBe(true);
      expect(validateSafeRemoteUrlSyntax(`http://${literal.includes(":") ? `[${literal.replace(/^\[|\]$/g, "")}]` : literal}/`), literal).toBeTruthy();
    }
  });

  it("still allows global addresses", () => {
    for (const literal of PUBLIC_LITERALS) {
      expect(isPrivateIP(literal), literal).toBe(false);
      const url = literal.includes(":")
        ? `https://[${literal}]/`
        : `https://${literal}/`;
      expect(validateSafeRemoteUrlSyntax(url), url).toBeNull();
    }
  });

  it("rejects randomized private IPv4 encodings with zero bypasses", () => {
    const next = lcg(0x5eed);
    for (let index = 0; index < 200; index += 1) {
      const value = privateIpv4Sample(next);
      const dotted = toIpv4(value);
      const decimal = String(value >>> 0);
      const hex = `0x${(value >>> 0).toString(16)}`;
      const mapped = `::ffff:${dotted}`;
      const mappedHex = `::ffff:${((value >>> 16) & 0xffff).toString(16)}:${(value & 0xffff).toString(16)}`;
      const nat64 = `64:ff9b::${dotted}`;
      const sixToFour = `2002:${((value >>> 16) & 0xffff).toString(16)}:${(value & 0xffff).toString(16)}::`;
      for (const encoded of [dotted, decimal, hex, mapped, mappedHex, nat64, sixToFour]) {
        expect(isPrivateIP(encoded), encoded).toBe(true);
      }
    }
  });

  it("requires https for oauthEndpoint and rejects metadata targets", () => {
    const unsafe = resolveAuthOptions({
      oauthEndpoint: "http://169.254.169.254/latest/meta-data/",
    });
    expect(getAuthConfigValidationError(unsafe)).toMatch(/oauthEndpoint/);

    const loopback = resolveAuthOptions({ oauthEndpoint: "https://127.0.0.1/oauth" });
    expect(getAuthConfigValidationError(loopback)).toMatch(/oauthEndpoint/);

    const mapped = resolveAuthOptions({ oauthEndpoint: "https://[::ffff:7f00:1]/oauth" });
    expect(getAuthConfigValidationError(mapped)).toMatch(/oauthEndpoint/);

    const official = resolveAuthOptions({
      oauthEndpoint: "https://tcb-api.cloud.tencent.com/qcloud-tcb/v1/oauth",
    });
    expect(getAuthConfigValidationError(official)).toBeNull();
    expect(() => assertSafeRemoteUrl("https://example.com/oauth", { requireHttps: true })).not.toThrow();
  });
});
