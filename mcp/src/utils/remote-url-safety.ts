import * as dns from "dns";
import * as net from "net";
import type { RequestOptions } from "http";
import { URL } from "url";

const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);
const DISALLOWED_ERROR_MESSAGE = "不安全的 URL 或目标为内网地址";

const BLOCKED_HOST_NAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata",
  "metadata.google.internal",
  "metadata.google.com",
  "instance-data",
]);

/**
 * Non-global IPv4 ranges (RFC 1918, loopback, link-local/metadata, CGNAT,
 * benchmarking, documentation, multicast (224.0.0.0/4), and reserved
 * future-use space (240.0.0.0/4). Together those last two are 224.0.0.0/3.
 * Stored as [network, prefixLength].
 */
const IPV4_NON_GLOBAL_CIDRS: ReadonlyArray<readonly [number, number]> = [
  [0x00000000, 8],
  [0x0a000000, 8],
  [0x64400000, 10],
  [0x7f000000, 8],
  [0xa9fe0000, 16],
  [0xac100000, 12],
  [0xc0000000, 24],
  [0xc0000200, 24],
  [0xc0586300, 24],
  [0xc0a80000, 16],
  [0xc6120000, 15],
  [0xc6336400, 24],
  [0xcb007100, 24],
  [0xe0000000, 3],
];

type LookupAddress = {
  address: string;
  family: number;
};

type IpLiteral =
  | { kind: "v4"; value: number }
  | { kind: "v6"; value: bigint };

function cidrContains(ip: number, network: number, bits: number): boolean {
  const mask = bits <= 0 ? 0 : bits >= 32 ? 0xffffffff : (0xffffffff << (32 - bits)) >>> 0;
  return ((ip >>> 0) & mask) === ((network >>> 0) & mask);
}

function isNonGlobalIpv4(ip: number): boolean {
  const value = ip >>> 0;
  return IPV4_NON_GLOBAL_CIDRS.some(([network, bits]) => cidrContains(value, network, bits));
}

function parseNumericPart(part: string): number | null {
  if (!part) {
    return null;
  }
  if (/^0x[0-9a-f]+$/i.test(part)) {
    const value = Number.parseInt(part.slice(2), 16);
    return Number.isSafeInteger(value) ? value : null;
  }
  if (!/^[0-9]+$/.test(part)) {
    return null;
  }
  if (part.length > 1 && part.startsWith("0")) {
    if (!/^[0-7]+$/.test(part)) {
      return null;
    }
    const octal = Number.parseInt(part, 8);
    return Number.isSafeInteger(octal) ? octal : null;
  }
  const decimal = Number.parseInt(part, 10);
  return Number.isSafeInteger(decimal) ? decimal : null;
}

/**
 * inet_aton-style IPv4: decimal, octal (leading 0), hex (0x), and the 1- to
 * 4-part short forms Node's HTTP parser still connects to.
 */
function parseInetAton(raw: string): number | null {
  const parts = raw.split(".");
  if (parts.length < 1 || parts.length > 4) {
    return null;
  }
  const numbers = parts.map(parseNumericPart);
  if (numbers.some((value) => value === null)) {
    return null;
  }
  const values = numbers as number[];
  if (parts.length === 1) {
    return values[0] <= 0xffffffff ? values[0] >>> 0 : null;
  }
  if (parts.length === 2) {
    if (values[0] > 0xff || values[1] > 0xffffff) {
      return null;
    }
    return ((values[0] << 24) | values[1]) >>> 0;
  }
  if (parts.length === 3) {
    if (values[0] > 0xff || values[1] > 0xff || values[2] > 0xffff) {
      return null;
    }
    return ((values[0] << 24) | (values[1] << 16) | values[2]) >>> 0;
  }
  if (values.some((value) => value > 0xff)) {
    return null;
  }
  return ((values[0] << 24) | (values[1] << 16) | (values[2] << 8) | values[3]) >>> 0;
}

function parseStrictDottedDecimal(raw: string): number | null {
  const parts = raw.split(".");
  if (parts.length !== 4) {
    return null;
  }
  const numbers: number[] = [];
  for (const part of parts) {
    if (!/^(0|[1-9][0-9]*)$/.test(part)) {
      return null;
    }
    const value = Number.parseInt(part, 10);
    if (!Number.isInteger(value) || value < 0 || value > 255) {
      return null;
    }
    numbers.push(value);
  }
  return ((numbers[0] << 24) | (numbers[1] << 16) | (numbers[2] << 8) | numbers[3]) >>> 0;
}

function looksLikeIpv4Literal(host: string): boolean {
  if (!host || host.includes(":")) {
    return false;
  }
  if (/^0x[0-9a-f]+$/i.test(host) || /^\d+$/.test(host)) {
    return true;
  }
  if (!host.includes(".")) {
    return false;
  }
  return host.split(".").every((part) => /^(0x[0-9a-f]+|\d+)$/i.test(part));
}

function parseHextets(side: string): string[] | null {
  if (!side) {
    return [];
  }
  const parts = side.split(":");
  if (parts.some((part) => part.length === 0 || part.length > 4 || !/^[0-9a-f]+$/i.test(part))) {
    return null;
  }
  return parts;
}

function parseIpv6ToBigInt(raw: string): bigint | null {
  let addr = raw;
  const lastColon = addr.lastIndexOf(":");
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes(".")) {
    const v4 = parseInetAton(addr.slice(lastColon + 1)) ?? parseStrictDottedDecimal(addr.slice(lastColon + 1));
    if (v4 === null) {
      return null;
    }
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = addr.split("::");
  if (halves.length > 2) {
    return null;
  }
  const left = parseHextets(halves[0] ?? "");
  const right = halves.length === 2 ? parseHextets(halves[1] ?? "") : [];
  if (!left || !right) {
    return null;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 0 || (halves.length === 1 && missing !== 0)) {
    return null;
  }
  const groups = [...left, ...Array(missing).fill("0"), ...right];
  if (groups.length !== 8) {
    return null;
  }
  return groups.reduce((acc, group) => (acc << 16n) | BigInt(Number.parseInt(group, 16)), 0n);
}

function extractEmbeddedIpv4(v6: bigint): number | null {
  const prefix96 = v6 >> 32n;
  if (prefix96 === 0xffffn || prefix96 === 0xffff00000000n || prefix96 === 0n) {
    return Number(v6 & 0xffffffffn);
  }
  // 6to4 (2002::/16): the next 32 bits are the embedded IPv4.
  if ((v6 >> 112n) === 0x2002n) {
    return Number((v6 >> 80n) & 0xffffffffn);
  }
  return null;
}

function isNat64(v6: bigint): boolean {
  // 64:ff9b::/96 well-known prefix and 64:ff9b:1::/48 local-use prefix.
  if ((v6 >> 32n) === 0x0064ff9b0000000000000000n) {
    return true;
  }
  return (v6 >> 80n) === 0x0064ff9b0001n;
}

function isNonGlobalIpv6(v6: bigint): boolean {
  // NAT64 translates to an embedded IPv4, including metadata and loopback.
  if (isNat64(v6)) {
    return true;
  }
  // Teredo (2001:0000::/32) tunnels to an obfuscated client IPv4.
  if ((v6 >> 96n) === 0x20010000n) {
    return true;
  }
  const embedded = extractEmbeddedIpv4(v6);
  if (embedded !== null) {
    return isNonGlobalIpv4(embedded);
  }
  // Documentation, benchmarking, and ORCHID sit inside 2000::/3.
  if ((v6 >> 96n) === 0x20010db8n) {
    return true;
  }
  if ((v6 >> 80n) === 0x200100020000n) {
    return true;
  }
  if ((v6 >> 100n) === 0x2001001n || (v6 >> 100n) === 0x2001002n) {
    return true;
  }
  // Global unicast is 2000::/3. Everything else is loopback, ULA, link-local,
  // site-local, multicast, or otherwise non-global.
  return (v6 >> 125n) !== 0x1n;
}

function normalizeHost(host: string): string {
  let value = host.trim().toLowerCase();
  if (value.startsWith("[") && value.endsWith("]")) {
    value = value.slice(1, -1);
  }
  const zone = value.indexOf("%");
  if (zone !== -1) {
    value = value.slice(0, zone);
  }
  if (value.endsWith(".")) {
    value = value.slice(0, -1);
  }
  return value;
}

function classifyIpLiteral(host: string): "public" | "private" | null {
  const normalized = normalizeHost(host);
  if (!normalized) {
    return null;
  }
  if (normalized.includes(":")) {
    const v6 = parseIpv6ToBigInt(normalized);
    if (v6 === null) {
      return net.isIPv6(normalized) ? "private" : null;
    }
    return isNonGlobalIpv6(v6) ? "private" : "public";
  }
  if (!looksLikeIpv4Literal(normalized) && !net.isIPv4(normalized)) {
    return null;
  }
  const interpretations: number[] = [];
  const inet = looksLikeIpv4Literal(normalized) ? parseInetAton(normalized) : null;
  if (inet !== null) {
    interpretations.push(inet);
  }
  const strict = parseStrictDottedDecimal(normalized);
  if (strict !== null) {
    interpretations.push(strict);
  }
  if (interpretations.length === 0) {
    return "private";
  }
  return interpretations.some((value) => isNonGlobalIpv4(value)) ? "private" : "public";
}

function isBlockedHostname(host: string): boolean {
  const name = normalizeHost(host);
  if (!name) {
    return true;
  }
  if (BLOCKED_HOST_NAMES.has(name) || name.endsWith(".localhost") || name.endsWith(".local")) {
    return true;
  }
  return false;
}

export function isPrivateIP(ip: string): boolean {
  const classification = classifyIpLiteral(ip);
  if (classification === null) {
    return true;
  }
  return classification === "private";
}

async function resolveSafeAddresses(hostname: string): Promise<LookupAddress[]> {
  let resolvedAddresses: dns.LookupAddress[];

  try {
    resolvedAddresses = await dns.promises.lookup(hostname, {
      all: true,
      verbatim: true,
    });
  } catch {
    throw new Error(DISALLOWED_ERROR_MESSAGE);
  }

  if (resolvedAddresses.length === 0) {
    throw new Error(DISALLOWED_ERROR_MESSAGE);
  }

  if (resolvedAddresses.some(({ address }) => isPrivateIP(address))) {
    throw new Error(DISALLOWED_ERROR_MESSAGE);
  }

  return resolvedAddresses.filter(
    (candidate, index, collection) =>
      collection.findIndex(
        ({ address, family }) => address === candidate.address && family === candidate.family,
      ) === index,
  );
}

function createPinnedLookup(addresses: LookupAddress[]): NonNullable<RequestOptions["lookup"]> {
  return ((hostname: string, options: any, callback: any) => {
    const normalizedOptions = typeof options === "number" ? { family: options } : (options ?? {});
    const family = normalizedOptions.family;
    const candidates = family === 4 || family === 6
      ? addresses.filter((address) => address.family === family)
      : addresses;

    if (candidates.length === 0) {
      const error = Object.assign(new Error(`No safe address resolved for ${hostname}`), {
        code: "ENOTFOUND",
      });
      callback(error);
      return;
    }

    if (normalizedOptions.all) {
      callback(null, candidates);
      return;
    }

    callback(null, candidates[0].address, candidates[0].family);
  }) as NonNullable<RequestOptions["lookup"]>;
}

export interface SafeRemoteUrlOptions {
  /** Reject every scheme other than https. Used by oauthEndpoint. */
  requireHttps?: boolean;
}

/**
 * Synchronous URL check for config-time sinks (oauthEndpoint). Does not resolve
 * DNS; callers that fetch must still use prepareSafeRemoteRequest.
 * Returns an error message, or null when the URL is syntactically safe.
 */
export function validateSafeRemoteUrlSyntax(
  input: string,
  options: SafeRemoteUrlOptions = {},
): string | null {
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return DISALLOWED_ERROR_MESSAGE;
  }
  const protocolAllowed = options.requireHttps
    ? parsed.protocol === "https:"
    : ALLOWED_PROTOCOLS.has(parsed.protocol);
  if (!protocolAllowed || !parsed.hostname) {
    return DISALLOWED_ERROR_MESSAGE;
  }
  if (isBlockedHostname(parsed.hostname)) {
    return DISALLOWED_ERROR_MESSAGE;
  }
  const literal = classifyIpLiteral(parsed.hostname);
  if (literal === "private") {
    return DISALLOWED_ERROR_MESSAGE;
  }
  return null;
}

export function assertSafeRemoteUrl(input: string, options: SafeRemoteUrlOptions = {}): void {
  const error = validateSafeRemoteUrlSyntax(input, options);
  if (error) {
    throw new Error(error);
  }
}

export async function prepareSafeRemoteRequest(url: string): Promise<{
  requestUrl: URL;
  requestOptions?: Pick<RequestOptions, "lookup">;
}> {
  let requestUrl: URL;

  try {
    requestUrl = new URL(url);
  } catch {
    throw new Error(DISALLOWED_ERROR_MESSAGE);
  }

  if (!ALLOWED_PROTOCOLS.has(requestUrl.protocol)) {
    throw new Error(DISALLOWED_ERROR_MESSAGE);
  }

  const hostname = requestUrl.hostname;
  if (!hostname || isBlockedHostname(hostname)) {
    throw new Error(DISALLOWED_ERROR_MESSAGE);
  }

  const literal = classifyIpLiteral(hostname);
  if (literal === "private") {
    throw new Error(DISALLOWED_ERROR_MESSAGE);
  }
  if (literal === "public") {
    return { requestUrl };
  }

  const safeAddresses = await resolveSafeAddresses(hostname);
  return {
    requestUrl,
    requestOptions: {
      lookup: createPinnedLookup(safeAddresses),
    },
  };
}

export async function assertRemoteUrlSafe(url: string): Promise<void> {
  await prepareSafeRemoteRequest(url);
}

export function getRemoteUrlSafetyErrorMessage(): string {
  return DISALLOWED_ERROR_MESSAGE;
}
