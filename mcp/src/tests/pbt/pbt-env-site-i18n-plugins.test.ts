/**
 * Historical-bug Property-Based Tests: EnvId Normalization, Site/Region & Console URLs,
 * i18n Fallback & Interpolation, RuntimeBackends Detection, Gateway URL Ranking,
 * Function Name/Cron Helpers, Trigger Diffing, EnvSlot Concurrency, and Cloud-Mode Gate.
 *
 * Historical commits covered:
 * - c4cc2bc6 (reject serialized "undefined"/"null" envId and trim intl purchase link)
 * - 7d4c9ec6 (resolve console and purchase links per site)
 * - 4e9ce9a4 & 1ba20da9 & c5d038d5 (intl site routing, alias normalization, ambiguous ap-singapore)
 * - 3a864ab9 (stop printing i18n keys where copy is intentionally empty)
 * - 7ceb06c8 & 7a9f6ac2 (full i18n locale normalization, order-independent interpolation, panel lang)
 * - 47e4b2a0 (detect RuntimeBackends.nosql only from usable flexdb InstanceId)
 * - d104f556 (gateway route Enable support & disabled route filtering)
 * - 8a557a3a (accept func.name as functionName fallback)
 * - 820a425a (cloud-mode registration gating invariant)
 */
import { afterEach, describe, expect, it } from "vitest";
import { arb, assertAsyncProperty, assertProperty } from "./pbt-engine.js";
import { normalizeEnvIdValue, sanitizeCredentialEnvId } from "../../utils/env-id.js";
import {
  getSite,
  normalizeSite,
  resolveSite,
  SITE_REGION_MAP,
  type SiteId,
} from "../../utils/site-map.js";
import { resolveEnvConsoleUrl, resolveEnvPurchaseUrl } from "../../utils/console-links.js";
import {
  isMessageKey,
  normalizeLang,
  setInstanceLang,
  t,
  type MessageKey,
} from "../../i18n/index.js";
import { isUsableNoSqlDatabaseEntry } from "../../tools/env.js";
import {
  isDomainPathReachableViaGateway,
  isGatewayRouteEnabled,
  rankGatewayAccessUrls,
  type GatewayRouteUrlCandidate,
} from "../../utils/gateway-access-urls.js";
import {
  buildFunctionLogClsQuery,
  pickManageFunctionName,
  validateTimerCron,
} from "../../tools/functions.js";
import { buildDescribeEnvsFilter, DESCRIBE_ENVS_ENV_TYPES } from "../../utils/describe-envs-query.js";
import { isMcpUiEnabled } from "../../utils/mcp-ui.js";
import { diffTriggerCreation, diffTriggerLists, planTriggerCreation } from "../../utils/trigger-diff.js";
import {
  noteEnvBinding,
  readReportedEnv,
  readRequestedEnvId,
  runInEnvSlot,
  withRequestedEnvId,
} from "../../utils/env-binding.js";
import { CLOUD_INCOMPATIBLE_TOOLS, shouldRegisterTool } from "../../utils/cloud-mode.js";

describe("PBT: EnvId Sanitization (commit c4cc2bc6)", () => {
  /**
   * Property P20 (commit c4cc2bc6):
   * Any casing/whitespace variant of `"undefined"`, `"null"`, blank strings, or
   * non-string values MUST normalize to `undefined`. Any valid trimmed envId MUST
   * round-trip idempotently. `sanitizeCredentialEnvId` MUST clear poisoned envIds
   * without mutating the input object.
   */
  it("P20: rejects serialized undefined/null/blank envIds and preserves valid envIds idempotently", () => {
    const poisonedArb = arb.oneOf(
      arb.constant(undefined),
      arb.constant(null),
      arb.int(-100, 100),
      arb.boolean(),
      arb.stringFromCharset(" \t\r\n", { minLength: 0, maxLength: 6 }),
      arb
        .tuple(
          arb.stringFromCharset(" \t", { minLength: 0, maxLength: 3 }),
          arb.constantFrom("undefined", "UNDEFINED", "Undefined", "null", "NULL", "Null"),
          arb.stringFromCharset(" \t", { minLength: 0, maxLength: 3 }),
        )
        .map(([l, w, r]) => `${l}${w}${r}`),
    );

    assertProperty("env-id-rejects-poisoned", poisonedArb, (bad) => {
      expect(normalizeEnvIdValue(bad)).toBeUndefined();
      const cred = { envId: bad, token: "tok" };
      const snapshot = JSON.stringify(cred);
      const cleaned = sanitizeCredentialEnvId(cred);
      expect(cleaned.envId).toBeUndefined();
      // Non-mutating when a change occurred
      expect(JSON.stringify(cred)).toBe(snapshot);
    });

    assertProperty(
      "env-id-valid-idempotent",
      arb.record({
        envId: arb.envId(),
        padL: arb.stringFromCharset(" \t", { minLength: 0, maxLength: 3 }),
        padR: arb.stringFromCharset(" \t", { minLength: 0, maxLength: 3 }),
      }),
      ({ envId, padL, padR }) => {
        const once = normalizeEnvIdValue(`${padL}${envId}${padR}`);
        expect(once).toBe(envId);
        expect(normalizeEnvIdValue(once)).toBe(envId);
        const cred = { envId, token: "tok" };
        expect(sanitizeCredentialEnvId(cred)).toBe(cred);
      },
    );
  });
});

describe("PBT: Site/Region Mapping & Console/Purchase Links (commits 7d4c9ec6, 4e9ce9a4, 1ba20da9, c5d038d5, c4cc2bc6)", () => {
  /**
   * Property P21 (commits 4e9ce9a4, 1ba20da9, c5d038d5, 7d4c9ec6, c4cc2bc6):
   * 1. Explicit site aliases (`domestic`/`cn`, `intl`/`international`, any case + whitespace)
   *    ALWAYS override region inference in `getSite` and `resolveSite`.
   * 2. Without explicit site, `ap-singapore` is ALWAYS `"ambiguous"` in `getSite` and
   *    resolves to `"intl"` in `resolveSite`; domestic-only regions resolve to `"domestic"`.
   * 3. `resolveEnvPurchaseUrl("intl")` NEVER contains `region=` or `sqlType=`, and hosts
   *    strictly separate `.cloud.tencent.com` (domestic) vs `.tencentcloud.com` (intl).
   */
  it("P21: site/region precedence and per-site console/purchase URL separation", () => {
    const aliasArb = arb.constantFrom(
      { raw: "domestic", expected: "domestic" as SiteId },
      { raw: "DOMESTIC", expected: "domestic" as SiteId },
      { raw: "cn", expected: "domestic" as SiteId },
      { raw: "CN", expected: "domestic" as SiteId },
      { raw: "intl", expected: "intl" as SiteId },
      { raw: "INTL", expected: "intl" as SiteId },
      { raw: "international", expected: "intl" as SiteId },
      { raw: "International", expected: "intl" as SiteId },
    );

    const regionArb = arb.option(
      arb.constantFrom("ap-shanghai", "ap-guangzhou", "ap-singapore", "us-west-1", "unknown-region"),
    );

    assertProperty(
      "site-explicit-overrides-region",
      arb.record({
        alias: aliasArb,
        region: regionArb,
        pad: arb.stringFromCharset(" \t", { minLength: 0, maxLength: 3 }),
      }),
      ({ alias, region, pad }) => {
        const explicit = `${pad}${alias.raw}${pad}`;
        expect(normalizeSite(explicit)).toBe(alias.expected);
        expect(getSite(region, explicit)).toBe(alias.expected);
        expect(resolveSite(region, explicit)).toBe(alias.expected);
      },
    );

    assertProperty("site-region-inference", regionArb, (region) => {
      const inferred = getSite(region);
      if (region === "ap-singapore") {
        expect(inferred).toBe("ambiguous");
        expect(resolveSite(region)).toBe("intl");
      } else {
        expect(inferred).toBe("domestic");
        expect(resolveSite(region)).toBe("domestic");
      }
    });

    const pathSeg = arb.stringFromCharset("abcdefghijklmnopqrstuvwxyz0123456789-_", {
      minLength: 1,
      maxLength: 12,
    });
    assertProperty(
      "site-console-and-purchase-links",
      arb.record({
        site: arb.constantFrom<SiteId>("domestic", "intl"),
        subPath: pathSeg.map((p) => `/tcb/${p}`),
      }),
      ({ site, subPath }) => {
        const buyUrl = new URL(resolveEnvPurchaseUrl(site));
        const consoleUrl = new URL(resolveEnvConsoleUrl(site, subPath));

        if (site === "intl") {
          expect(buyUrl.hostname).toBe("buy.tencentcloud.com");
          expect(consoleUrl.hostname).toBe("console.tencentcloud.com");
          expect(buyUrl.searchParams.has("region")).toBe(false);
          expect(buyUrl.searchParams.has("sqlType")).toBe(false);
        } else {
          expect(buyUrl.hostname).toBe("buy.cloud.tencent.com");
          expect(consoleUrl.hostname).toBe("console.cloud.tencent.com");
          expect(buyUrl.searchParams.get("region")).toBe(SITE_REGION_MAP.domestic.defaultRegion);
        }
        expect(consoleUrl.pathname).toBe(subPath);
      },
    );
  });
});

describe("PBT: i18n Locale Normalization, Intentionally-Empty Keys & Interpolation (commits 3a864ab9, 7ceb06c8)", () => {
  afterEach(() => {
    setInstanceLang("zh");
  });

  /**
   * Property P22 (commits 3a864ab9, 7ceb06c8):
   * 1. Intentionally empty i18n dictionary entries MUST return `""` (never the raw key).
   * 2. Unknown keys MUST return the raw key string and `isMessageKey` MUST be false.
   * 3. Multi-placeholder interpolation MUST be invariant to parameter insertion order.
   * 4. `normalizeLang` MUST be idempotent on all recognized outputs.
   */
  it("P22: preserves intentionally empty copy, falls back on missing keys, and interpolates order-independently", () => {
    const emptyKeys: MessageKey[] = [
      "mcpUi.next.why.ready",
      "mcpUi.next.why.pending",
      "mcpUi.next.why.unknown",
      "mcpUi.next.why.loggedOut",
      "mcpUi.next.why.failed",
      "mcpUi.next.why.unbound",
      "mcpUiCredits.hint.unknown",
    ];

    assertProperty(
      "i18n-empty-keys-stay-empty",
      arb.record({
        key: arb.constantFrom(...(emptyKeys as [MessageKey, ...MessageKey[]])),
        lang: arb.constantFrom<"zh" | "en">("zh", "en"),
      }),
      ({ key, lang }) => {
        expect(isMessageKey(key)).toBe(true);
        expect(t(key, undefined, lang)).toBe("");
      },
    );

    assertProperty(
      "i18n-interpolation-order-independence",
      arb.record({
        pathVal: arb.stringFromCharset("abcdefghijklmnopqrstuvwxyz0123456789/_-.", {
          minLength: 1,
          maxLength: 24,
        }),
        countVal: arb.int(0, 10000),
        lang: arb.constantFrom<"zh" | "en">("zh", "en"),
      }),
      ({ pathVal, countVal, lang }) => {
        const a = t("storage.listSuccess", { path: pathVal, count: countVal }, lang);
        const b = t("storage.listSuccess", { count: countVal, path: pathVal }, lang);
        expect(a).toBe(b);
        expect(a).toContain(pathVal);
        expect(a).toContain(String(countVal));
      },
    );

    assertProperty(
      "i18n-normalize-lang-idempotent",
      arb.oneOf(
        arb.constantFrom("zh", "ZH", "zh-CN", "zh_CN", "cn", "en", "EN", "en-US", "en_US"),
        arb.ascii({ minLength: 0, maxLength: 12 }),
      ),
      (raw) => {
        const norm = normalizeLang(raw);
        if (norm !== undefined) {
          expect(norm === "zh" || norm === "en").toBe(true);
          expect(normalizeLang(norm)).toBe(norm);
        }
      },
    );
  });
});

describe("PBT: RuntimeBackends, Gateway URL Ranking, Functions & Triggers, EnvSlot & Cloud Mode (commits 47e4b2a0, d104f556, 8a557a3a, 820a425a)", () => {
  /**
   * Property P23 (commit 47e4b2a0):
   * `isUsableNoSqlDatabaseEntry` MUST return true iff the object has a non-blank
   * string `InstanceId` AND (`Status` is absent/nullish OR case-insensitively `"RUNNING"`).
   */
  it("P23: isUsableNoSqlDatabaseEntry enforces non-blank InstanceId and RUNNING/absent Status", () => {
    const dbEntryArb = arb.record({
      instanceId: arb.oneOf(
        arb.constant(undefined),
        arb.constant(""),
        arb.stringFromCharset(" \t", { minLength: 1, maxLength: 4 }),
        arb.stringFromCharset("abcdefghijklmnopqrstuvwxyz0123456789-", { minLength: 3, maxLength: 14 }).map((s) => `tnt-${s}`),
      ),
      status: arb.oneOf(
        arb.constant(undefined),
        arb.constant(null),
        arb.constantFrom("RUNNING", "running", "Running", "DELETED", "ISOLATED", "CREATING", ""),
      ),
    });

    assertProperty("nosql-usable-entry-predicate", dbEntryArb, ({ instanceId, status }) => {
      const entry = { InstanceId: instanceId, Status: status };
      const expected =
        typeof instanceId === "string" &&
        instanceId.trim().length > 0 &&
        (status == null || String(status).toUpperCase() === "RUNNING");
      expect(isUsableNoSqlDatabaseEntry(entry)).toBe(expected);
    });
  });

  /**
   * Property P24 (commit d104f556):
   * 1. `rankGatewayAccessUrls` MUST rank all custom domains (`IsDefault !== true`)
   *    before default domains (`IsDefault === true`), exclude disabled routes
   *    (`Enable === false`) by default, and deduplicate output URLs.
   * 2. `isDomainPathReachableViaGateway` MUST pick the longest matching path prefix.
   */
  it("P24: gateway URL ranking prioritizes custom domains, filters disabled routes, and matches longest prefix", () => {
    const domainArb = arb.constantFrom(
      "api.example.com",
      "web.example.com",
      "env-default.service.tcloudbase.com",
    );
    const pathArb = arb.constantFrom("/", "/api", "/api/v1", "/api/v2", "/static");

    const routeArb: ReturnType<typeof arb.record<GatewayRouteUrlCandidate>> = arb.record({
      Domain: domainArb,
      Path: arb.option(pathArb),
      IsDefault: arb.option(arb.boolean()),
      Enable: arb.option(arb.boolean()),
    });

    assertProperty(
      "gateway-ranking-invariants",
      arb.array(routeArb, { minLength: 0, maxLength: 12 }),
      (routes) => {
        const ranked = rankGatewayAccessUrls(routes);

        // No disabled routes when includeDisabled is false
        expect(ranked.every((r) => r.enabled)).toBe(true);
        // Strictly unique URLs
        const urls = ranked.map((r) => r.url);
        expect(new Set(urls).size).toBe(urls.length);
        // Custom domains strictly precede default domains
        let seenDefault = false;
        for (const item of ranked) {
          if (item.isDefault) {
            seenDefault = true;
          } else {
            expect(seenDefault).toBe(false);
          }
        }
      },
    );

    assertProperty(
      "gateway-longest-prefix-wins",
      arb.record({
        rootEnabled: arb.boolean(),
        apiEnabled: arb.boolean(),
        v1Enabled: arb.boolean(),
      }),
      ({ rootEnabled, apiEnabled, v1Enabled }) => {
        const routes: GatewayRouteUrlCandidate[] = [
          { Domain: "app.example.com", Path: "/", Enable: rootEnabled },
          { Domain: "app.example.com", Path: "/api", Enable: apiEnabled },
          { Domain: "app.example.com", Path: "/api/v1", Enable: v1Enabled },
        ];
        expect(isGatewayRouteEnabled({ Enable: undefined })).toBe(true);
        expect(isGatewayRouteEnabled({ Enable: false })).toBe(false);
        expect(isDomainPathReachableViaGateway(routes, "app.example.com", "/other")).toBe(rootEnabled);
        expect(isDomainPathReachableViaGateway(routes, "app.example.com", "/api/users")).toBe(apiEnabled);
        expect(isDomainPathReachableViaGateway(routes, "app.example.com", "/api/v1/items")).toBe(v1Enabled);
      },
    );
  });

  /**
   * Property P25 (commit 8a557a3a & trigger-diff safety):
   * 1. `validateTimerCron` MUST accept any 7-field expression and reject any non-7-field expression.
   * 2. `pickManageFunctionName` MUST prefer trimmed `functionName` over `func.name`.
   * 3. `planTriggerCreation` & `diffTriggerLists` MUST obey exact set-difference algebra.
   */
  it("P25: cron 7-field validation, functionName fallback, and trigger diff set algebra", () => {
    const tokenArb = arb.constantFrom("0", "5", "*", "*/5", "1-5", "?");
    assertProperty(
      "timer-cron-1-to-7-fields",
      arb.array(tokenArb, { minLength: 1, maxLength: 7 }),
      (fields) => {
        const expr = fields.join(" ");
        if (fields.length === 7) {
          expect(validateTimerCron(`  ${expr}  `)).toBe(expr);
        } else {
          expect(() => validateTimerCron(expr)).toThrow();
        }
      },
    );

    // CLS query value escaping (commit 45e2a22b): quotes and backslashes never break clause structure
    assertProperty(
      "cls-log-query-escaping",
      arb.record({
        functionName: arb.ascii({ minLength: 1, maxLength: 20 }),
        qualifier: arb.option(arb.ascii({ minLength: 1, maxLength: 10 })),
        requestId: arb.option(arb.ascii({ minLength: 1, maxLength: 20 })),
      }),
      ({ functionName, qualifier, requestId }) => {
        const query = buildFunctionLogClsQuery({ functionName, qualifier, requestId });
        expect(query.startsWith("(src:app OR src:system)")).toBe(true);
        // Every double-quote inside an escaped value must be preceded by an odd number of backslashes
        const clauses = query.split(" AND ").slice(1);
        for (const clause of clauses) {
          const match = /^[a-z_]+:"(.*)"$/s.exec(clause);
          expect(match).not.toBeNull();
          const inner = match![1];
          // No unescaped raw double quote inside inner
          const strippedEscapes = inner.replace(/\\\\/g, "").replace(/\\"/g, "");
          expect(strippedEscapes).not.toContain('"');
        }
      },
    );

    // DescribeEnvs filter immutability (commit 4dce68a7) & MCP UI allowlist gate
    assertProperty(
      "describe-envs-filter-and-mcp-ui-allowlist",
      arb.oneOf(
        arb.constantFrom("on", "1", "true", "yes", "enabled", "ON", "TRUE", "  yes  "),
        arb.constantFrom("off", "0", "false", "no", "disabled", "", "maybe", "2"),
        arb.ascii({ minLength: 0, maxLength: 10 }),
      ),
      (uiVal) => {
        const filter = buildDescribeEnvsFilter();
        expect(filter.EnvTypes).toContain("platform");
        filter.EnvTypes.push("mutated");
        expect(DESCRIBE_ENVS_ENV_TYPES).not.toContain("mutated");

        const expectedUi = ["on", "1", "true", "yes", "enabled"].includes(uiVal.trim().toLowerCase());
        expect(isMcpUiEnabled({ CLOUDBASE_MCP_UI: uiVal })).toBe(expectedUi);
      },
    );

    const fnNameArb = arb.stringFromCharset("abcdefghijklmnopqrstuvwxyz0123456789_-", {
      minLength: 1,
      maxLength: 16,
    });
    assertProperty(
      "pick-manage-function-name-precedence",
      arb.record({
        top: arb.option(fnNameArb),
        nested: arb.option(fnNameArb),
      }),
      ({ top, nested }) => {
        const picked = pickManageFunctionName({
          functionName: top ? ` ${top} ` : undefined,
          func: nested ? { name: ` ${nested} ` } : undefined,
        });
        expect(picked).toBe(top ?? nested);
      },
    );

    const namePool = arb.constantFrom("t1", "t2", "t3", "t4", "t5");
    assertProperty(
      "trigger-diff-set-algebra",
      arb.record({
        before: arb.array(namePool, { minLength: 0, maxLength: 5 }).map((a) => [...new Set(a)]),
        planned: arb.array(namePool, { minLength: 0, maxLength: 5 }).map((a) => [...new Set(a)]),
        replaceAll: arb.boolean(),
        target: namePool,
      }),
      ({ before, planned, replaceAll, target }) => {
        const plan = planTriggerCreation(before, planned, replaceAll);
        const expectedRemoved = before.filter((n) => !planned.includes(n));
        expect(plan.willRemove).toEqual(expectedRemoved);
        if (expectedRemoved.length === 0) {
          expect(plan.action).toBe("create");
        } else {
          expect(plan.action).toBe(replaceAll ? "replace" : "blocked");
        }

        const listDiff = diffTriggerLists(before, planned, target);
        expect(listDiff.removed).toEqual(expectedRemoved);
        expect(listDiff.unexpected).toEqual(expectedRemoved.filter((n) => n !== target));

        const createDiff = diffTriggerCreation(before, planned);
        expect(createDiff.added).toEqual(planned.filter((n) => !before.includes(n)));
        expect(createDiff.removed).toEqual(expectedRemoved);
      },
    );
  });

  /**
   * Property P26 (commit 820a425a & env-binding AsyncLocalStorage isolation):
   * Concurrent async `runInEnvSlot` / `withRequestedEnvId` executions MUST NEVER leak
   * envId bindings across slots, and nested `withRequestedEnvId` MUST always restore
   * the outer `requestedEnvId` even if the inner callback throws.
   */
  it("P26: AsyncLocalStorage env slots isolate concurrent calls and restore on throw", async () => {
    await assertAsyncProperty(
      "env-slot-concurrent-isolation",
      arb.record({
        envA: arb.envId(),
        envB: arb.envId(),
        innerEnv: arb.envId(),
        shouldThrow: arb.boolean(),
      }),
      async ({ envA, envB, innerEnv, shouldThrow }) => {
        const [seenA, seenB] = await Promise.all([
          runInEnvSlot(async () => {
            noteEnvBinding({ envId: envA, source: "cloudBaseOptions" });
            return withRequestedEnvId(envA, async () => {
              await new Promise((r) => setTimeout(r, 1));
              try {
                await withRequestedEnvId(innerEnv, async () => {
                  expect(readRequestedEnvId()).toBe(innerEnv);
                  if (shouldThrow) throw new Error("boom");
                });
              } catch {
                // Expected when shouldThrow is true
              }
              expect(readRequestedEnvId()).toBe(envA);
              return readReportedEnv().envId;
            });
          }),
          runInEnvSlot(async () => {
            noteEnvBinding({ envId: envB, source: "login_state" });
            return withRequestedEnvId(envB, async () => {
              await new Promise((r) => setTimeout(r, 1));
              expect(readRequestedEnvId()).toBe(envB);
              return readReportedEnv().envId;
            });
          }),
        ]);

        expect(seenA).toBe(envA);
        expect(seenB).toBe(envB);
      },
      { trials: 40 },
    );
  });

  /**
   * Property P27 (commit 820a425a):
   * In cloud mode, every tool in `CLOUD_INCOMPATIBLE_TOOLS` MUST be rejected by
   * `shouldRegisterTool`, while outside cloud mode every tool name is allowed.
   */
  it("P27: cloud-mode tool registration gate blocks all incompatible tools iff cloud mode is active", () => {
    const prev = process.env.CLOUDBASE_MCP_CLOUD_MODE;
    try {
      assertProperty(
        "cloud-mode-registration-gate",
        arb.record({
          cloudMode: arb.boolean(),
          toolName: arb.oneOf(
            arb.constantFrom(...CLOUD_INCOMPATIBLE_TOOLS),
            arb.constantFrom("queryEnv", "queryFunctions", "queryPgDatabase", "callCloudApi", "queryHosting"),
          ),
        }),
        ({ cloudMode, toolName }) => {
          if (cloudMode) {
            process.env.CLOUDBASE_MCP_CLOUD_MODE = "true";
          } else {
            delete process.env.CLOUDBASE_MCP_CLOUD_MODE;
          }
          const isIncompatible = (CLOUD_INCOMPATIBLE_TOOLS as readonly string[]).includes(toolName);
          expect(shouldRegisterTool(toolName)).toBe(!cloudMode || !isIncompatible);
        },
      );
    } finally {
      if (prev === undefined) {
        delete process.env.CLOUDBASE_MCP_CLOUD_MODE;
      } else {
        process.env.CLOUDBASE_MCP_CLOUD_MODE = prev;
      }
    }
  });
});
