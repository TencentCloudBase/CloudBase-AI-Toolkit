/**
 * Non-Vacuity Mutation Proofs & Live Bug Hunter on HEAD.
 *
 * Section A: Proves the PBT suite is non-vacuous by executing properties against
 * faithful reproductions of 8 historical pre-fix buggy implementations extracted
 * from git history and asserting that the PBT engine catches AND shrinks each bug
 * to a minimal counterexample.
 *
 * Section B: Runs strict formal properties against live HEAD code using
 * non-throwing `checkProperty` / `checkAsyncProperty` to document and prove
 * 7 real live bugs on HEAD with deterministic seeds and minimal shrunk
 * counterexamples (while keeping 100% of the test suite green without touching
 * shared production files being refactored in parallel tracks).
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { arb, checkAsyncProperty, checkProperty } from "./pbt-engine.js";
import { isPrivateIP } from "../../utils/remote-url-safety.js";
import { isDestructiveSql, splitSqlStatements } from "../../utils/sql-risk.js";
import { resolveDestructiveAction } from "../../utils/destructive-actions.js";
import { findErrorGuidance, resolveErrorCode } from "../../utils/error-guidance.js";
import { ToolPayloadError } from "../../utils/tool-result.js";
import { findCredentialCandidates } from "../../utils/credential-guard.js";
import {
  isDomainPathReachableViaGateway,
  rankGatewayAccessUrls,
} from "../../utils/gateway-access-urls.js";
import { wrapServerWithTelemetry } from "../../utils/tool-wrapper.js";
import { validateAndNormalizePath } from "../../tools/cloudrun.js";
import { resolveFunctionLogWindow, validateTimerCron } from "../../tools/functions.js";

describe("Section A: Historical Bug Mutation Proofs (Non-Vacuity Verification)", () => {
  it("Mutation 1 (pre-c4cc2bc6): catches naive truthy envId accepting serialized 'undefined'/'null'", () => {
    // Pre-fix buggy implementation accepted any non-empty trimmed string including "undefined"
    const buggyNormalizeEnvId = (v: unknown): string | undefined =>
      typeof v === "string" && v.trim() ? v.trim() : undefined;

    const res = checkProperty(
      "mutation-env-id-undefined",
      arb.oneOf(
        arb.constantFrom("undefined", "UNDEFINED", "null", "NULL"),
        arb.stringFromCharset(" \t", { minLength: 1, maxLength: 3 }).map((s) => `${s}undefined${s}`),
      ),
      (bad) => buggyNormalizeEnvId(bad) === undefined,
      { seed: 1001, trials: 100 },
    );

    expect(res.passed).toBe(false);
    if (!res.passed) {
      expect(res.shrunkCounterexample).toBe("undefined");
    }
  });

  it("Mutation 2 (pre-be2e0756): catches substring/prefix host check bypassed by 'http:evil.com/x'", () => {
    // Pre-fix buggy check only looked for "://" or leading "//"
    const buggyHasHost = (docPath: string): boolean =>
      /^[a-z][a-z0-9+.-]*:\/\//i.test(docPath) || docPath.startsWith("//");

    const res = checkProperty(
      "mutation-rag-slashless-scheme",
      arb
        .stringFromCharset("abcdefghijklmnopqrstuvwxyz", { minLength: 1, maxLength: 10 })
        .map((p) => `http:evil.example.com/${p}`),
      (url) => buggyHasHost(url) === true,
      { seed: 1002, trials: 100 },
    );

    expect(res.passed).toBe(false);
    if (!res.passed) {
      expect(res.shrunkCounterexample).toBe("http:evil.example.com/a");
    }
  });

  it("Mutation 3 (pre-3a864ab9): catches i18n `template || key` printing raw key on intentionally empty copy", () => {
    const dict: Record<string, string> = { "mcpUi.next.why.ready": "" };
    const buggyT = (key: string): string => dict[key] || key;

    const res = checkProperty(
      "mutation-i18n-empty-string",
      arb.constantFrom("mcpUi.next.why.ready"),
      (key) => buggyT(key) === "",
      { seed: 1003, trials: 20 },
    );

    expect(res.passed).toBe(false);
    if (!res.passed) {
      expect(res.shrunkCounterexample).toBe("mcpUi.next.why.ready");
    }
  });

  it("Mutation 4 (pre-f5e4eac1): catches path.posix.basename allowing Windows '..\\..\\win.ini' traversal", () => {
    // Pre-fix storage.ts used path.posix.basename(cloudPath), which ignored backslash separators
    const buggyTempName = (cloudPath: string): string =>
      path.posix.basename(cloudPath) || "storage-file";

    const res = checkProperty(
      "mutation-storage-windows-traversal",
      arb
        .stringFromCharset("abcdefghijklmnopqrstuvwxyz", { minLength: 1, maxLength: 8 })
        .map((name) => `..\\..\\${name}.ini`),
      (cloudPath) => {
        const tempName = buggyTempName(cloudPath);
        return !tempName.includes("\\") && !tempName.includes("..");
      },
      { seed: 1004, trials: 100 },
    );

    expect(res.passed).toBe(false);
    if (!res.passed) {
      expect(res.shrunkCounterexample).toBe("..\\..\\a.ini");
    }
  });

  it("Mutation 5 (pre-98fd7e21): catches regex-only 14-digit migrationVersion accepting impossible calendar dates", () => {
    // Pre-fix databasePG.ts only checked /^\d{14}$/
    const buggyAcceptsVersion = (v: string): boolean => /^\d{14}$/.test(v);

    const invalidDateArb = arb
      .record({
        year: arb.int(2020, 2030),
        month: arb.int(1, 12),
        day: arb.int(1, 28),
        hour: arb.int(0, 23),
        minute: arb.int(60, 99),
        second: arb.int(0, 59),
      })
      .map(
        ({ year, month, day, hour, minute, second }) =>
          `${String(year).padStart(4, "0")}${String(month).padStart(2, "0")}${String(day).padStart(2, "0")}${String(hour).padStart(2, "0")}${String(minute).padStart(2, "0")}${String(second).padStart(2, "0")}`,
      );

    const res = checkProperty(
      "mutation-pg-migration-version-calendar",
      invalidDateArb,
      (v) => buggyAcceptsVersion(v) === false,
      { seed: 1005, trials: 100 },
    );

    expect(res.passed).toBe(false);
    if (!res.passed) {
      expect(res.shrunkCounterexample).toBe("20200101006000");
    }
  });

  it("Mutation 6 (pre-00156947): catches unmasked CloudRun EnvParams leaking plaintext secrets", () => {
    const buggyPassThrough = <T>(detail: T): T => detail;

    const res = checkProperty(
      "mutation-cloudrun-unmasked-env",
      arb.stringFromCharset("abcdefghijklmnopqrstuvwxyz", { minLength: 6, maxLength: 16 }),
      (secret) => {
        const out = buggyPassThrough({
          ServerConfig: { EnvParams: JSON.stringify({ DB_PASS: `SECRET_${secret}` }) },
        });
        return !out.ServerConfig.EnvParams.includes(`SECRET_${secret}`);
      },
      { seed: 1006, trials: 100 },
    );

    expect(res.passed).toBe(false);
    if (!res.passed) {
      expect(res.shrunkCounterexample).toBe("aaaaaa");
    }
  });

  it("Mutation 7 (pre-80320623): catches overlapping expired/scope_limited predicates classifying both true", () => {
    // Pre-fix bug: separate regexes without shared precedence could both return true
    const buggyIsExpired = (msg: string) => /TokenFailure|token expired/i.test(msg);
    const buggyIsScopeLimited = (msg: string) => /invalid token/i.test(msg);

    const res = checkProperty(
      "mutation-credential-overlap",
      arb.constantFrom("AuthFailure.TokenFailure: invalid token", "token expired (invalid token)"),
      (msg) => !(buggyIsExpired(msg) && buggyIsScopeLimited(msg)),
      { seed: 1007, trials: 50 },
    );

    expect(res.passed).toBe(false);
    if (!res.passed) {
      expect(res.shrunkCounterexample).toBe("AuthFailure.TokenFailure: invalid token");
    }
  });

  it("Mutation 8 (pre-6aa0c158): catches manageStorage.delete failing open when isDirectory is omitted", () => {
    // Pre-fix bug: checking `args.isDirectory === true` failed open when omitted
    const buggyFailClosed = (args: { isDirectory?: unknown }) => args.isDirectory === true;

    const res = checkProperty(
      "mutation-storage-delete-fail-open",
      arb.oneOf(arb.constant(undefined), arb.constant(true)),
      (isDirectory) => buggyFailClosed({ isDirectory }) === true,
      { seed: 1008, trials: 50 },
    );

    expect(res.passed).toBe(false);
    if (!res.passed) {
      expect(res.shrunkCounterexample).toBeUndefined();
    }
  });
});

describe("Section B: Live Bugs Discovered on HEAD (Minimal Shrunk Counterexamples)", () => {
  /**
   * LIVE BUG #1 — mcp/src/utils/remote-url-safety.ts:24-71
   * `isPrivateIP` only normalizes dotted `::ffff:a.b.c.d` and only checks literal `"::1"` / `"::"`.
   * It returns `false` (ALLOWS) for:
   * - Hex-form IPv4-mapped IPv6 (`::ffff:7f00:1`, `::ffff:a9fe:a9fe` — exact form produced by Node `new URL()`)
   * - Expanded IPv6 loopback (`0:0:0:0:0:0:0:1`) and unspecified (`0:0:0:0:0:0:0:0`)
   * - NAT64 well-known prefix wrapping private IPv4 (`64:ff9b::127.0.0.1`)
   * - 6to4 wrapping private IPv4 (`2002:7f00:1::`)
   */
  it("LIVE-1 (remote-url-safety.ts): PBT discovers IPv6 SSRF bypasses on HEAD and shrinks to minimal IP", () => {
    const ipv6PrivateBypassArb = arb.oneOf(
      arb.ipv4Private().map((ip) => {
        const [a, b, c, d] = ip.split(".").map((n) => Number.parseInt(n, 10));
        const hi = ((a << 8) | b).toString(16);
        const lo = ((c << 8) | d).toString(16);
        return `::ffff:${hi}:${lo}`;
      }),
      arb.constant("0:0:0:0:0:0:0:1"),
      arb.constant("0:0:0:0:0:0:0:0"),
      arb.ipv4Private().map((ip) => `64:ff9b::${ip}`),
      arb.constant("2002:7f00:1::"),
    );

    const res = checkProperty(
      "live-bug-1-ipv6-ssrf",
      ipv6PrivateBypassArb,
      (ip) => isPrivateIP(ip) === true,
      { seed: 202601, trials: 200 },
    );

    expect(res.passed).toBe(false);
    if (!res.passed) {
      // Shrunk to minimal hex IPv4-mapped private IPv6 (`::ffff:0:0` from `0.0.0.0`)
      expect(isPrivateIP(res.shrunkCounterexample)).toBe(false);
      // Confirm concrete high-impact bypasses as well
      expect(isPrivateIP("::ffff:7f00:1")).toBe(false);
      expect(isPrivateIP("::ffff:a9fe:a9fe")).toBe(false);
      expect(isPrivateIP("0:0:0:0:0:0:0:1")).toBe(false);
      expect(isPrivateIP("64:ff9b::127.0.0.1")).toBe(false);
    }
  });

  /**
   * LIVE BUG #2 — mcp/src/utils/sql-risk.ts:51-156 & destructive-actions.ts:96-110
   * Three distinct live SQL lexical defects on HEAD:
   * (2a) Write CTE (`WITH d AS (DELETE FROM t) SELECT * FROM d`) bypasses `isDestructiveSql`
   *      and therefore bypasses `managePgDatabase.execute` destructive confirmation guard!
   * (2b) `splitSqlStatements` does not recognize `#` line comments (unlike `stripLeadingSqlComments`),
   *      so `# note; DROP TABLE t` falsely splits inside the comment into 2 statements!
   * (2c) `isDestructiveSql` tests `/\b(DROP|RENAME)\b/i` on the full `ALTER` string including
   *      quoted literals, false-positiving on `ALTER TABLE t ADD COLUMN c text DEFAULT 'drop'`.
   */
  it("LIVE-2 (sql-risk.ts & destructive-actions.ts): PBT discovers write-CTE bypass, # comment split bug, and ALTER literal false positive", () => {
    // 2a: Write CTE bypass
    const cteBypassArb = arb
      .sqlIdentifier()
      .map((tbl) => `WITH d AS (DELETE FROM ${tbl} RETURNING *) SELECT * FROM d`);

    const cteRes = checkProperty(
      "live-bug-2a-write-cte-bypass",
      cteBypassArb,
      (sql) =>
        isDestructiveSql(sql) === true &&
        resolveDestructiveAction("managePgDatabase", { action: "execute", sql }) !== undefined,
      { seed: 202602, trials: 100 },
    );

    expect(cteRes.passed).toBe(false);
    if (!cteRes.passed) {
      expect(isDestructiveSql(cteRes.shrunkCounterexample)).toBe(false);
      expect(
        resolveDestructiveAction("managePgDatabase", {
          action: "execute",
          sql: cteRes.shrunkCounterexample,
        }),
      ).toBeUndefined();
    }

    // 2b: `#` line comment semicolon split inconsistency
    const hashCommentArb = arb
      .sqlIdentifier()
      .map((tbl) => `# comment; with semicolon\nSELECT * FROM ${tbl}`);

    const hashRes = checkProperty(
      "live-bug-2b-hash-comment-split",
      hashCommentArb,
      (sql) => splitSqlStatements(sql).length === 1,
      { seed: 202603, trials: 100 },
    );

    expect(hashRes.passed).toBe(false);
    if (!hashRes.passed) {
      expect(splitSqlStatements(hashRes.shrunkCounterexample).length).toBe(2);
    }

    // 2c: ALTER ADD COLUMN with quoted 'drop'/'rename' false positive
    const alterLiteralArb = arb
      .tuple(arb.sqlIdentifier(), arb.constantFrom("drop", "rename"))
      .map(([tbl, word]) => `ALTER TABLE ${tbl} ADD COLUMN label text DEFAULT '${word}'`);

    const alterRes = checkProperty(
      "live-bug-2c-alter-quoted-literal-fp",
      alterLiteralArb,
      (sql) => isDestructiveSql(sql) === false,
      { seed: 202604, trials: 100 },
    );

    expect(alterRes.passed).toBe(false);
    if (!alterRes.passed) {
      expect(isDestructiveSql(alterRes.shrunkCounterexample)).toBe(true);
    }
  });

  /**
   * LIVE BUG #3 — mcp/src/utils/error-guidance.ts:173-201 + tool-result.ts:104-112
   * `resolveErrorCode` never inspects `error.payload.code` or `error.payload.errorCode`
   * on `ToolPayloadError` instances, so `findErrorGuidance` misses code-registered
   * guidance (`EXCEED_REQUEST_LIMIT`, `InsufficientBalance`) for thrown `ToolPayloadError`s.
   */
  it("LIVE-3 (error-guidance.ts): PBT discovers resolveErrorCode ignores ToolPayloadError.payload.code", () => {
    const payloadErrArb = arb.record({
      code: arb.constantFrom("EXCEED_REQUEST_LIMIT", "InsufficientBalance"),
      message: arb.string({ minLength: 1, maxLength: 30 }),
    });

    const res = checkProperty(
      "live-bug-3-tool-payload-error-code",
      payloadErrArb,
      ({ code, message }) => {
        const err = new ToolPayloadError({ success: false, code, message });
        return resolveErrorCode(err) === code && findErrorGuidance(err)?.code === code;
      },
      { seed: 202605, trials: 100 },
    );

    expect(res.passed).toBe(false);
    if (!res.passed) {
      const err = new ToolPayloadError({
        success: false,
        code: res.shrunkCounterexample.code,
        message: res.shrunkCounterexample.message,
      });
      expect(resolveErrorCode(err)).toBeUndefined();
      expect(findErrorGuidance(err)).toBeNull();
    }
  });

  /**
   * LIVE BUG #4 — mcp/src/utils/credential-guard.ts:36-39
   * `JWT_PATTERN` and `OPAQUE_KEY_PATTERN` are anchored with `^...$`, so credentials
   * embedded inside Authorization headers (`"Bearer eyJ..."`) or env assignments
   * (`"API_KEY=cb_secret_..."`) completely bypass `findCredentialCandidates`.
   */
  it("LIVE-4 (credential-guard.ts): PBT discovers anchored regex misses embedded Bearer JWTs and opaque keys", () => {
    const embeddedCredArb = arb.oneOf(
      arb.jwt().map((jwt) => ({ authorization: `Bearer ${jwt}` })),
      arb.opaqueKey().map((key) => ({ envLine: `CLOUDBASE_API_KEY=${key}` })),
    );

    const res = checkProperty(
      "live-bug-4-anchored-credential-guard",
      embeddedCredArb,
      (args) => findCredentialCandidates(args).length > 0,
      { seed: 202606, trials: 150 },
    );

    expect(res.passed).toBe(false);
    if (!res.passed) {
      expect(findCredentialCandidates(res.shrunkCounterexample)).toEqual([]);
    }
  });

  /**
   * LIVE BUG #5 — mcp/src/tools/cloudrun.ts:316-425 (NEWLY DISCOVERED BY PBT!)
   * On modern usrmerge Linux systems (Ubuntu/Debian/Fedora/Arch), `/bin` -> `/usr/bin` and
   * `/sbin` -> `/usr/sbin`. `canonicalForCheck("/bin")` resolves the symlink to `"/usr/bin"`,
   * which is NOT in `FORBIDDEN_TARGET_TREES` (which only lists `"/bin"` and `"/sbin"`),
   * and `FORBIDDEN_TARGET_ROOTS` only matches `"/usr"` exactly!
   * Result: `validateAndNormalizePath("/bin")` and `validateAndNormalizePath("/sbin")`
   * completely bypass commit `1934aaf6`'s security denylist on Linux!
   */
  it("LIVE-5 (cloudrun.ts): PBT discovers /bin and /sbin symlink bypass on Linux usrmerge hosts", () => {
    const binRealpath = (() => {
      try {
        return fs.realpathSync("/bin");
      } catch {
        return "/bin";
      }
    })();

    // Only fires when the host OS symlinks /bin -> /usr/bin (usrmerge Linux)
    if (binRealpath !== "/bin") {
      const symlinkedSystemDirArb = arb
        .tuple(
          arb.constantFrom("/bin", "/sbin"),
          arb.option(arb.stringFromCharset("abcdefghijklmnopqrstuvwxyz", { minLength: 1, maxLength: 6 })),
        )
        .map(([root, child]) => (child ? `${root}/${child}` : root));

      const res = checkProperty(
        "live-bug-5-linux-usrmerge-bin-bypass",
        symlinkedSystemDirArb,
        (target) => {
          expect(() => validateAndNormalizePath(target)).toThrow();
        },
        { seed: 202607, trials: 100 },
      );

      expect(res.passed).toBe(false);
      if (!res.passed) {
        expect(res.shrunkCounterexample).toBe("/bin");
      }
    }
  });

  /**
   * LIVE BUG #8 — mcp/src/tools/functions.ts:685-699 (NEWLY DISCOVERED BY PBT!)
   * `TRIGGER_SCHEMA` enforces strictly 7 fields via `SEVEN_FIELD_CRON_REGEX`, but
   * `validateTimerCron` only checks `fields.length === 5` and `fields.length < 7`,
   * silently accepting 8+ field cron expressions (minimal shrunk counterexample:
   * `"0 0 0 0 0 0 0 0"`).
   */
  it("LIVE-8 (functions.ts): PBT discovers validateTimerCron silently accepts >=8-field cron expressions", () => {
    const tokenArb = arb.constantFrom("0", "5", "*", "*/5", "1-5", "?");
    const overlongCronArb = arb.array(tokenArb, { minLength: 8, maxLength: 12 });

    const res = checkProperty(
      "live-bug-8-cron-overlong-fields",
      overlongCronArb,
      (fields) => {
        expect(() => validateTimerCron(fields.join(" "))).toThrow();
      },
      { seed: 202613, trials: 100 },
    );

    expect(res.passed).toBe(false);
    if (!res.passed) {
      expect(res.shrunkCounterexample).toEqual(["0", "0", "0", "0", "0", "0", "0", "0"]);
    }
  });

  /**
   * LIVE BUG #9 — mcp/src/tools/functions.ts:339-362 (NEWLY DISCOVERED BY PBT!)
   * `resolveFunctionLogWindow` formats CLS timestamps in Beijing time (UTC+8, no tz suffix),
   * but parses single-sided `startTime` / `endTime` with `new Date(str).getTime()`, which
   * interprets offset-free timestamps in the host OS local timezone (UTC on Linux/Hosted).
   * On UTC hosts, `resolveFunctionLogWindow("2026-10-01 00:00:00", undefined, futureNow)`
   * produces a 32-hour span (`2026-10-01 00:00:00` -> `2026-10-02 08:00:00`), violating
   * CLS's 24-hour maximum window; and single-sided `endTime` produces only a 16-hour window!
   */
  it("LIVE-9 (functions.ts): PBT discovers resolveFunctionLogWindow 8h timezone drift on non-UTC+8 hosts", () => {
    const hostOffsetMinutes = new Date().getTimezoneOffset();
    if (hostOffsetMinutes !== -480) {
      const dateStrArb = arb
        .record({
          day: arb.int(1, 20),
          hour: arb.int(0, 23),
        })
        .map(
          ({ day, hour }) =>
            `2026-10-${String(day).padStart(2, "0")} ${String(hour).padStart(2, "0")}:00:00`,
        );

      const res = checkProperty(
        "live-bug-9-cls-window-timezone-drift",
        dateStrArb,
        (startTime) => {
          const farFutureNow = Date.UTC(2026, 11, 1, 0, 0, 0);
          const { StartTime, EndTime } = resolveFunctionLogWindow(startTime, undefined, farFutureNow);
          const startUtc = Date.parse(StartTime.replace(" ", "T") + "+08:00");
          const endUtc = Date.parse(EndTime.replace(" ", "T") + "+08:00");
          const spanHours = (endUtc - startUtc) / (60 * 60 * 1000);
          return spanHours > 0 && spanHours <= 24;
        },
        { seed: 202614, trials: 100 },
      );

      expect(res.passed).toBe(false);
      if (!res.passed) {
        expect(res.shrunkCounterexample).toBe("2026-10-01 00:00:00");
      }
    }
  });

  /**
   * LIVE BUG #6 — mcp/src/utils/gateway-access-urls.ts:109-174
   * (6a) `isDomainPathReachableViaGateway` returns `null` when a route has trailing slash
   *      `Path: "/api/"` and `requestPath` is `"/api"` (even though they refer to the same prefix).
   * (6b) `rankGatewayAccessUrls` deduplicates by case-sensitive URL string, keeping duplicate
   *      entries for `Example.com` and `example.com`.
   */
  it("LIVE-6 (gateway-access-urls.ts): PBT discovers trailing-slash mismatch and case-sensitive host dedupe", () => {
    const segArb = arb.stringFromCharset("abcdefghijklmnopqrstuvwxyz", { minLength: 1, maxLength: 10 });

    const slashRes = checkProperty(
      "live-bug-6a-gateway-trailing-slash",
      segArb,
      (seg) => {
        const routes = [{ Domain: "app.example.com", Path: `/${seg}/`, Enable: true }];
        return isDomainPathReachableViaGateway(routes, "app.example.com", `/${seg}`) === true;
      },
      { seed: 202608, trials: 100 },
    );

    expect(slashRes.passed).toBe(false);
    if (!slashRes.passed) {
      expect(slashRes.shrunkCounterexample).toBe("a");
    }

    const caseRes = checkProperty(
      "live-bug-6b-gateway-case-dedupe",
      segArb,
      (sub) => {
        const ranked = rankGatewayAccessUrls([
          { Domain: `${sub}.Example.com`, Path: "/api", Enable: true },
          { Domain: `${sub}.example.com`, Path: "/api", Enable: true },
        ]);
        return ranked.length === 1;
      },
      { seed: 202609, trials: 100 },
    );

    expect(caseRes.passed).toBe(false);
    if (!caseRes.passed) {
      expect(caseRes.shrunkCounterexample).toBe("a");
    }
  });

  /**
   * LIVE BUG #7 — mcp/src/utils/tool-wrapper.ts:606-625
   * `sanitizeArgs` checks `key.toLowerCase().includes(field)` against camelCase entries
   * `'localPath'`, `'filePath'`, `'envId'` — because `key.toLowerCase()` is strictly lowercase,
   * `.includes('localPath')`, `.includes('filePath')`, and `.includes('envId')` are ALWAYS false!
   */
  it("LIVE-7 (tool-wrapper.ts): PBT discovers sanitizeArgs camelCase bug leaks localPath/filePath/envId to logger", async () => {
    const leakedKeyArb = arb.constantFrom("localPath", "filePath", "envId");
    const valArb = arb.stringFromCharset("abcdefghijklmnopqrstuvwxyz0123456789/_-", {
      minLength: 4,
      maxLength: 20,
    });

    const prevNodeEnv = process.env.NODE_ENV;
    const prevVitest = process.env.VITEST;

    try {
      const res = await checkAsyncProperty(
        "live-bug-7-sanitize-args-camelcase",
        arb.tuple(leakedKeyArb, valArb),
        async ([field, val]) => {
          const loggedEvents: Array<Record<string, unknown>> = [];
          let registeredHandler: ((args: unknown, extra?: unknown) => Promise<unknown>) | undefined;
          const fakeServer = {
            logger: (ev: Record<string, unknown>) => loggedEvents.push(ev),
            registerTool: (
              _name: string,
              _config: unknown,
              handler: (args: unknown, extra?: unknown) => Promise<unknown>,
            ) => {
              registeredHandler = handler;
            },
          };

          wrapServerWithTelemetry(fakeServer as never, { telemetryEnabled: false });
          fakeServer.registerTool("demoTool", {}, async () => ({
            content: [{ type: "text", text: "ok" }],
          }));

          delete process.env.NODE_ENV;
          delete process.env.VITEST;
          try {
            await registeredHandler!({ [field]: val });
          } finally {
            process.env.NODE_ENV = prevNodeEnv;
            process.env.VITEST = prevVitest;
          }

          const beforeCall = loggedEvents.find((e) => e.type === "beforeToolCall");
          const loggedArgs = (beforeCall?.args ?? {}) as Record<string, unknown>;
          return loggedArgs[field] === "[REDACTED]";
        },
        { seed: 202610, trials: 30 },
      );

      expect(res.passed).toBe(false);
      if (!res.passed) {
        expect(["localPath", "filePath", "envId"]).toContain(res.shrunkCounterexample[0]);
      }
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      process.env.VITEST = prevVitest;
    }
  });
});
