/**
 * Historical-bug Property-Based Tests: SSRF & Remote URL Safety, RAG Doc URL Guard,
 * Path Containment & Host Directory Denylist, Stateless COS Upload Key Binding,
 * Environment Variable Masking, and Panel Raw-Guard TS/JS Parity.
 *
 * Historical commits covered:
 * - c25a20c8 (harden remote download safety / SSRF IP filtering)
 * - be2e0756 (use URL parsing for RAG doc path host detection)
 * - 7aa94768 (readDoc only reads the official docs site)
 * - 8c269e60 (read CloudBase docs from .md addresses without SPA HTML fallback)
 * - 1934aaf6 (reject host directories missed by cloudrun path denylist)
 * - 7fcce781 (absolute targetPath must pass project safety check)
 * - e5f7c181 (handle cross-drive / relative paths safely in validateAndNormalizePath)
 * - f5e4eac1 (reject path-shaped serverName & Windows separators in storage temp path)
 * - 4a0e6a41 (refuse ~/.dsh host config dir as project root)
 * - 1d071665 & 48d78b75 (stateless two-phase function deploy COS upload key binding)
 * - 00156947 (mask ServerConfig.EnvParams in queryCloudRun detail)
 * - 0590b647 & 0cf2f14c (mask Environment.Variables in function detail/triggers/layers)
 * - f8a024c4 (panel raw-guard credential detection TS/JS parity)
 */
import { homedir } from "node:os";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { arb, assertAsyncProperty, assertProperty } from "./pbt-engine.js";
import { isPrivateIP, prepareSafeRemoteRequest } from "../../utils/remote-url-safety.js";
import {
  assertNoHostInDocPath,
  DOCS_BASE_HOST,
  isDocsHtmlFallback,
  resolveDocsMarkdownPath,
  toSiteRelativeDocPath,
} from "../../tools/rag.js";
import {
  MASKED_CLOUDRUN_ENV_VALUE,
  maskCloudRunDetailEnvParams,
  resolveCloudRunProjectDir,
  validateAndNormalizePath,
} from "../../tools/cloudrun.js";
import {
  buildFunctionZipObjectKey,
  camSafeUrlEncode,
  isFunctionZipObjectKey,
  stripAppIdSuffix,
} from "../../tools/function-cos-upload.js";
import { MASKED_ENV_VALUE, maskFunctionDetailEnvValues } from "../../tools/functions.js";
import { ProjectRootError, resolveProjectRoot } from "../../utils/project-config.js";
import { carriesCredentialBlock, CREDENTIAL_GUARD_JS } from "../../resources/panel-raw-guard.js";

describe("PBT: SSRF & Remote URL Safety (commit c25a20c8)", () => {
  /**
   * Property P13 (commit c25a20c8):
   * Every IPv4 in private/loopback/link-local/CGNAT/benchmark/multicast ranges
   * (and dotted IPv4-mapped `::ffff:<ipv4>`), every blocked IPv6 prefix (`::`, `::1`,
   * `fc/fd`, `fe8-feb`, `fec0:`, `ff`, `2001:db8:`), and every non-IP string MUST be
   * flagged private; every globally routable public IPv4 MUST return false.
   */
  it("P13: classifies private/reserved IPv4, dotted ::ffff: mapped IPv4, blocked IPv6, and invalid strings", () => {
    assertProperty("private-ipv4-blocked", arb.ipv4Private(), (ip) => {
      expect(isPrivateIP(ip)).toBe(true);
      expect(isPrivateIP(`::ffff:${ip}`)).toBe(true);
      expect(isPrivateIP(`::FFFF:${ip}`)).toBe(true);
    });

    assertProperty("public-ipv4-allowed", arb.ipv4Public(), (ip) => {
      expect(isPrivateIP(ip)).toBe(false);
      expect(isPrivateIP(`::ffff:${ip}`)).toBe(false);
    });

    const blockedIpv6Arb = arb.oneOf(
      arb.constant("::"),
      arb.constant("::1"),
      arb.hexString({ minLength: 1, maxLength: 4 }).map((h) => `fc00::${h}`),
      arb.hexString({ minLength: 1, maxLength: 4 }).map((h) => `fd12::${h}`),
      arb.hexString({ minLength: 1, maxLength: 4 }).map((h) => `fe80::${h}`),
      arb.hexString({ minLength: 1, maxLength: 4 }).map((h) => `ff02::${h}`),
      arb.hexString({ minLength: 1, maxLength: 4 }).map((h) => `2001:db8::${h}`),
    );

    assertProperty("private-ipv6-blocked", blockedIpv6Arb, (ip) => {
      expect(isPrivateIP(ip)).toBe(true);
    });

    assertProperty(
      "non-ip-strings-fail-closed",
      arb.stringFromCharset("abcdefghijklmnopqrstuvwxyz _-/!@#", { minLength: 0, maxLength: 24 }),
      (garbage) => {
        expect(isPrivateIP(garbage)).toBe(true);
      },
    );
  });

  /**
   * Property P14 (commit c25a20c8):
   * `prepareSafeRemoteRequest` MUST reject all non-http(s) schemes, `localhost`
   * (any casing), and private IPv4 URLs before issuing any network request.
   */
  it("P14: rejects disallowed protocols, localhost, and private IPv4 literals", async () => {
    const unsafeUrlArb = arb.oneOf(
      arb
        .tuple(
          arb.constantFrom("file", "ftp", "gopher", "javascript", "data", "ssh"),
          arb.stringFromCharset("abcdefghijklmnopqrstuvwxyz0123456789/_-", {
            minLength: 1,
            maxLength: 16,
          }),
        )
        .map(([scheme, rest]) => `${scheme}://${rest}`),
      arb.constantFrom(
        "http://localhost/secret",
        "https://LOCALHOST:8080/a",
        "http://LocalHost/meta",
      ),
      arb.ipv4Private().map((ip) => `http://${ip}/latest/meta-data/`),
    );

    await assertAsyncProperty(
      "prepareSafeRemoteRequest-rejects-unsafe",
      unsafeUrlArb,
      async (url) => {
        await expect(prepareSafeRemoteRequest(url)).rejects.toThrow();
      },
      { trials: 120 },
    );
  });
});

describe("PBT: RAG readDoc URL Guard & Markdown Path Normalization (commits be2e0756, 7aa94768, 8c269e60)", () => {
  /**
   * Property P15 (commits be2e0756, 7aa94768, 8c269e60):
   * 1. Any URL targeting a non-`docs.cloudbase.net` host (including schemeless `//host`,
   *    slash-omitted `http:host/p`, lookalike `docs.cloudbase.net.evil.com`, private IP,
   *    or non-http(s) scheme) MUST be rejected by `toSiteRelativeDocPath`.
   * 2. Any valid `https://docs.cloudbase.net/<path>?<query>#<hash>` MUST strip host and
   *    query, keep hash, pass `assertNoHostInDocPath`, and normalize via
   *    `resolveDocsMarkdownPath` to end with `.md` (before `#hash`) without `.md.md`.
   */
  it("P15: enforces strict first-party doc host stripping and idempotent .md normalization", () => {
    const segArb = arb.stringFromCharset("abcdefghijklmnopqrstuvwxyz0123456789-_", {
      minLength: 1,
      maxLength: 12,
    });

    const hostileDocUrlArb = arb.oneOf(
      segArb.map((p) => `https://evil.example.com/${p}`),
      segArb.map((p) => `https://${DOCS_BASE_HOST}.evil.com/${p}`),
      segArb.map((p) => `http:evil.example.com/${p}`),
      segArb.map((p) => `//evil.example.com/${p}`),
      arb.ipv4Private().map((ip) => `http://${ip}/metadata`),
      segArb.map((p) => `ftp://${DOCS_BASE_HOST}/${p}`),
      segArb.map((p) => `javascript:alert('${p}')`),
      arb.constant(`https://${DOCS_BASE_HOST}/`),
      arb.constant(`https://${DOCS_BASE_HOST}`),
    );

    assertProperty("rag-reject-hostile-urls", hostileDocUrlArb, (url) => {
      expect(() => toSiteRelativeDocPath(url)).toThrow();
    });

    const validDocUrlArb = arb.record({
      scheme: arb.constantFrom("http", "https"),
      segments: arb.array(segArb, { minLength: 1, maxLength: 4 }),
      suffix: arb.constantFrom("", "/", "/index", "/index.md", ".md"),
      query: arb.option(segArb.map((q) => `?k=${q}`)),
      hash: arb.option(segArb.map((h) => `#${h}`)),
    });

    assertProperty("rag-strip-first-party-and-normalize-md", validDocUrlArb, (spec) => {
      const url = `${spec.scheme}://${DOCS_BASE_HOST}/${spec.segments.join("/")}${spec.suffix}${spec.query ?? ""}${spec.hash ?? ""}`;
      const relative = toSiteRelativeDocPath(url);

      expect(relative).not.toContain(DOCS_BASE_HOST);
      expect(relative).not.toContain("?");
      if (spec.hash) {
        expect(relative.endsWith(spec.hash)).toBe(true);
      }
      expect(() => assertNoHostInDocPath(relative)).not.toThrow();

      const mdOnce = resolveDocsMarkdownPath(relative);
      const mdTwice = resolveDocsMarkdownPath(mdOnce);
      const beforeHash = mdOnce.includes("#") ? mdOnce.slice(0, mdOnce.indexOf("#")) : mdOnce;

      expect(beforeHash.endsWith(".md")).toBe(true);
      expect(beforeHash.endsWith(".md.md")).toBe(false);
      expect(mdTwice).toBe(mdOnce);
    });

    assertProperty(
      "rag-html-fallback-detection",
      arb.record({
        bom: arb.constantFrom("", "\uFEFF"),
        ws: arb.stringFromCharset(" \t\n", { minLength: 0, maxLength: 4 }),
        tag: arb.constantFrom("<!DOCTYPE html>", "<!doctype html>", "<html>", "<HTML lang='en'>"),
        body: arb.ascii({ minLength: 0, maxLength: 30 }),
      }),
      ({ bom, ws, tag, body }) => {
        expect(isDocsHtmlFallback(`${bom}${ws}${tag}${body}`)).toBe(true);
        expect(isDocsHtmlFallback(`# Markdown Heading\n${body}`)).toBe(false);
      },
    );
  });
});

describe("PBT: Path Containment, Host Denylist & COS Upload Key Binding (commits 1934aaf6, 7fcce781, f5e4eac1, 4a0e6a41, 1d071665, 48d78b75)", () => {
  /**
   * Property P16 (commits f5e4eac1, 1934aaf6, 7fcce781, 4a0e6a41):
   * 1. `resolveCloudRunProjectDir(base, serverName)` MUST reject every traversal,
   *    multi-segment, dot, empty, or absolute `serverName`, and for every valid
   *    single-segment name MUST return `<resolvedBase>/<serverName>`.
   * 2. `validateAndNormalizePath` MUST reject every forbidden system tree, root,
   *    and home credential directory (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.dsh`).
   * 3. `resolveProjectRoot` MUST throw `ProjectRootError` for `~/.dsh` and any child under it.
   */
  it("P16: enforces directory containment and refuses host credential/system directories", () => {
    const baseDir = path.resolve("/tmp/pbt-cloudrun-workspace");
    const seg = arb.stringFromCharset("abcdefghijklmnopqrstuvwxyz0123456789_-", {
      minLength: 1,
      maxLength: 10,
    });

    const hostileNameArb = arb.oneOf(
      arb.constant(""),
      arb.constant("."),
      arb.constant(".."),
      seg.map((s) => `../${s}`),
      seg.map((s) => `../../${s}`),
      arb.tuple(seg, seg).map(([a, b]) => `${a}/${b}`),
      arb.tuple(seg, seg).map(([a, b]) => `${a}/../${b}`),
      seg.map((s) => `/${s}`),
    );

    assertProperty("cloudrun-project-dir-rejects-escape", hostileNameArb, (name) => {
      expect(() => resolveCloudRunProjectDir(baseDir, name)).toThrow();
    });

    const validServerNameArb = arb
      .tuple(
        arb.stringFromCharset("abcdefghijklmnopqrstuvwxyz", { minLength: 1, maxLength: 1 }),
        arb.stringFromCharset("abcdefghijklmnopqrstuvwxyz0123456789_-", {
          minLength: 2,
          maxLength: 20,
        }),
      )
      .map(([head, tail]) => `${head}${tail}`);

    assertProperty("cloudrun-project-dir-accepts-direct-child", validServerNameArb, (name) => {
      const resolved = resolveCloudRunProjectDir(baseDir, name);
      expect(path.dirname(resolved)).toBe(baseDir);
      expect(path.basename(resolved)).toBe(name);
    });

    const home = homedir();
    const forbiddenPathArb = arb.oneOf(
      arb.constant("/"),
      arb.constant(home),
      arb.constantFrom("/usr", "/root", "/home", "/private", "/Users"),
      arb
        .tuple(
          arb.constantFrom("/etc", "/dev", "/proc", "/sys", "/boot", "/System", "/Library"),
          arb.option(seg),
        )
        .map(([tree, child]) => (child ? `${tree}/${child}` : tree)),
      arb
        .tuple(
          arb.constantFrom(".ssh", ".aws", ".gnupg", ".kube", ".dsh", path.join(".config", ".cloudbase")),
          arb.option(seg),
        )
        .map(([dir, child]) => (child ? path.join(home, dir, child) : path.join(home, dir))),
    );

    assertProperty("cloudrun-validate-path-denylist", forbiddenPathArb, (target) => {
      expect(() => validateAndNormalizePath(target)).toThrow();
    });

    assertProperty(
      "resolve-project-root-rejects-dsh",
      arb.array(seg, { minLength: 0, maxLength: 3 }),
      (parts) => {
        const dshPath = path.join(home, ".dsh", ...parts);
        expect(() => resolveProjectRoot(dshPath)).toThrow(ProjectRootError);
      },
    );
  });

  /**
   * Property P17 (commits 1d071665, 48d78b75):
   * `buildFunctionZipObjectKey` MUST sanitize arbitrary/hostile `functionName` inputs
   * so the resulting key ALWAYS satisfies `isFunctionZipObjectKey`, NEVER contains `..`
   * or extra slashes, and ALWAYS starts with `fnzip-upload/`.
   * `stripAppIdSuffix` strips only trailing `-<digits>` and `camSafeUrlEncode` leaves
   * none of `!'()*` unencoded.
   */
  it("P17: stateless COS upload key binding always yields safe matching keys", () => {
    const uploadArb = arb.record({
      ts: arb.int(1_000_000_000, 9_999_999_999),
      rand: arb.hexString({ minLength: 16, maxLength: 16 }),
      functionName: arb.option(arb.oneOf(arb.path(), arb.ascii({ minLength: 0, maxLength: 90 }))),
    });

    assertProperty("cos-upload-key-safety-invariant", uploadArb, ({ ts, rand, functionName }) => {
      const key = buildFunctionZipObjectKey({ ts, rand, functionName });
      expect(isFunctionZipObjectKey(key)).toBe(true);
      expect(key.startsWith("fnzip-upload/")).toBe(true);
      expect(key).not.toContain("..");
      expect(key.split("/").length).toBe(3);
    });

    assertProperty(
      "strip-appid-suffix-and-cam-encode",
      arb.record({
        base: arb.stringFromCharset("abcdefghijklmnopqrstuvwxyz0123456789", {
          minLength: 1,
          maxLength: 16,
        }),
        appId: arb.int(100_000, 9_999_999_999),
        rawStr: arb.ascii({ minLength: 0, maxLength: 40 }),
      }),
      ({ base, appId, rawStr }) => {
        expect(stripAppIdSuffix(`${base}-${appId}`)).toBe(base);
        expect(stripAppIdSuffix(base)).toBe(base);
        const encoded = camSafeUrlEncode(rawStr);
        expect(/[!'()*]/.test(encoded)).toBe(false);
      },
    );
  });
});

describe("PBT: Secret Masking & Panel Raw-Guard Parity (commits 00156947, 0590b647, 0cf2f14c, f8a024c4)", () => {
  /**
   * Property P18 (commits 00156947, 0590b647, 0cf2f14c):
   * 1. `maskCloudRunDetailEnvParams` MUST never retain any plaintext secret value
   *    (whether `EnvParams` is a JSON object, JSON array, or malformed non-JSON string),
   *    MUST preserve all keys when `EnvParams` is a JSON object, and MUST not mutate input.
   * 2. `maskFunctionDetailEnvValues` MUST replace every variable value with `***`,
   *    preserve `Key` and exact `ValueLength`, and NEVER mutate input.
   */
  it("P18: env masking never leaks plaintext values and preserves keys/lengths without mutation", () => {
    const keyArb = arb.stringFromCharset("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_", {
      minLength: 1,
      maxLength: 16,
    });
    const secretValArb = arb
      .stringFromCharset("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_:@/", {
        minLength: 6,
        maxLength: 32,
      })
      .map((s) => `SECRET_${s}`);

    assertProperty(
      "cloudrun-envparams-masking-no-leak",
      arb.array(arb.tuple(keyArb, secretValArb), { minLength: 1, maxLength: 8 }),
      (entries) => {
        const envObj = Object.fromEntries(entries);
        const rawJson = JSON.stringify(envObj);
        const detail = { ServerName: "svc", ServerConfig: { EnvParams: rawJson } };
        const masked = maskCloudRunDetailEnvParams(detail);

        // Input untouched
        expect(detail.ServerConfig.EnvParams).toBe(rawJson);

        const maskedJson = masked.ServerConfig?.EnvParams ?? "";
        const parsed = JSON.parse(maskedJson) as Record<string, string>;
        expect(Object.keys(parsed).sort()).toEqual(Object.keys(envObj).sort());
        for (const [k, v] of Object.entries(envObj)) {
          expect(parsed[k]).toBe(MASKED_CLOUDRUN_ENV_VALUE);
          expect(maskedJson).not.toContain(v);
        }
      },
    );

    assertProperty(
      "cloudrun-envparams-non-object-fails-closed",
      arb.oneOf(
        secretValArb,
        arb.array(secretValArb, { minLength: 1, maxLength: 4 }).map((a) => JSON.stringify(a)),
      ),
      (raw) => {
        const masked = maskCloudRunDetailEnvParams({ ServerConfig: { EnvParams: raw } });
        expect(masked.ServerConfig?.EnvParams).toBe(MASKED_CLOUDRUN_ENV_VALUE);
      },
    );

    assertProperty(
      "function-env-masking-no-leak",
      arb.array(arb.tuple(keyArb, secretValArb), { minLength: 1, maxLength: 8 }),
      (entries) => {
        const vars = entries.map(([Key, Value]) => ({ Key, Value }));
        const detail = { FunctionName: "fn", Environment: { Variables: vars } };
        const snapshot = JSON.stringify(detail);
        const masked = maskFunctionDetailEnvValues(detail);

        expect(JSON.stringify(detail)).toBe(snapshot);
        const maskedVars = masked.Environment?.Variables ?? [];
        expect(maskedVars.length).toBe(vars.length);
        for (let i = 0; i < vars.length; i += 1) {
          expect(maskedVars[i].Key).toBe(vars[i].Key);
          expect(maskedVars[i].Value).toBe(MASKED_ENV_VALUE);
          expect((maskedVars[i] as { ValueLength?: number }).ValueLength).toBe(vars[i].Value.length);
          expect(JSON.stringify(maskedVars[i])).not.toContain(vars[i].Value);
        }
      },
    );
  });

  /**
   * Property P19 (commit f8a024c4):
   * The TypeScript `carriesCredentialBlock` implementation and the inlined ASCII JS
   * `CREDENTIAL_GUARD_JS` executed in a fresh VM context MUST agree 100% on arbitrary
   * nested objects, arrays, and JSON-encoded string envelopes.
   */
  it("P19: panel raw-guard TS and inline JS implementations are 100% equivalent across arbitrary payloads", () => {
    const vmGuard = vm.runInNewContext(
      `(function() {\n${CREDENTIAL_GUARD_JS}\nreturn carriesCredentialBlock;\n})()`,
    ) as (value: unknown) => boolean;

    const payloadArb = arb.record({
      hasCreds: arb.boolean(),
      nesting: arb.constantFrom("flat", "array", "jsonString", "doubleJsonString", "deep"),
      noise: arb.jsonValue(2),
    });

    assertProperty("panel-raw-guard-ts-js-parity", payloadArb, ({ hasCreds, nesting, noise }) => {
      const core: Record<string, unknown> = hasCreds
        ? { ok: true, credentials: { secret: "x" }, noise }
        : { ok: true, data: noise };

      let envelope: unknown = core;
      if (nesting === "array") {
        envelope = [1, "hello", core];
      } else if (nesting === "jsonString") {
        envelope = { content: [{ type: "text", text: JSON.stringify(core) }] };
      } else if (nesting === "doubleJsonString") {
        envelope = JSON.stringify({ inner: JSON.stringify(core) });
      } else if (nesting === "deep") {
        envelope = { a: { b: { c: { d: core } } } };
      }

      const tsResult = carriesCredentialBlock(envelope);
      const jsResult = vmGuard(envelope);

      expect(jsResult).toBe(tsResult);
      if (hasCreds) {
        expect(tsResult).toBe(true);
      }
    });
  });
});
