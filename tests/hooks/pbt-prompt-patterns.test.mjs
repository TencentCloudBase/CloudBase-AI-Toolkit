/**
 * Historical-bug Property-Based Tests for plugin/cloudbase/hooks/prompt-patterns.mjs.
 *
 * Historical commits covered:
 * - 64052388 (prevent skill injection from ambient context and word fragments)
 * - e01117bc (match file paths and shell commands deterministically)
 *
 * Unclosed `[` in globs is a literal, and every pure ASCII token keeps a word boundary.
 */
import { describe, expect, it } from "vitest";
import {
  applyDominantTopicSuppression,
  applyProjectContextBoost,
  compilePromptSignals,
  DOMINANT_TOPIC_MIN_SCORE,
  DOMINANT_TOPIC_SCORE_THRESHOLD,
  globToRegex,
  hasPromptTerm,
  matchPromptWithReason,
  normalizePromptText,
  PROJECT_CONTEXT_PROMPT_SCORE_BOOST,
} from "../../plugin/cloudbase/hooks/prompt-patterns.mjs";
import { arb, assertProperty } from "../../mcp/src/tests/pbt/pbt-engine.ts";

describe("PBT: Plugin Prompt Normalization & Skill-Inject Matching (commits 64052388, e01117bc)", () => {
  /**
   * Property P28 (commit 64052388):
   * `normalizePromptText` MUST strip ambient browser/image/URL/file-path blocks
   * completely so injected ambient keywords never leak into normalized text,
   * and MUST be idempotent (`norm(norm(s)) === norm(s)`).
   */
  it("P28: normalizePromptText strips ambient tags/URLs/paths and is idempotent", () => {
    const tokenArb = arb.stringFromCharset("abcdefghijklmnopqrstuvwxyz0123456789", {
      minLength: 4,
      maxLength: 10,
    });

    assertProperty(
      "prompt-normalize-ambient-stripping-and-idempotence",
      arb.record({
        secretAmbient: tokenArb.map((t) => `ambient_${t}`),
        userIntent: tokenArb.map((t) => `intent_${t}`),
        wrapper: arb.constantFrom("browser", "codexPage", "image", "url", "posixPath"),
      }),
      ({ secretAmbient, userIntent, wrapper }) => {
        let prompt;
        if (wrapper === "browser") {
          prompt = `<in-app-browser-context>${secretAmbient}</in-app-browser-context> ${userIntent}`;
        } else if (wrapper === "codexPage") {
          prompt = `<external_codex_apps_open_page>${secretAmbient}</external_codex_apps_open_page> ${userIntent}`;
        } else if (wrapper === "image") {
          prompt = `<image src="x">${secretAmbient}</image> ${userIntent}`;
        } else if (wrapper === "url") {
          prompt = `https://example.com/${secretAmbient}/page ${userIntent}`;
        } else {
          prompt = `"/Users/user/${secretAmbient}/index.ts" ${userIntent}`;
        }

        const once = normalizePromptText(prompt);
        const twice = normalizePromptText(once);
        expect(twice).toBe(once);
        expect(once).not.toContain(secretAmbient);
        expect(once).toContain(userIntent);
      },
    );
  });

  /**
   * Property P29 (commit 64052388):
   * Short ASCII tokens (1-4 chars, e.g. `pg`, `db`, `sql`, `auth`, `cos`, `cli`)
   * MUST NOT match as substrings embedded inside larger ASCII words (e.g. `upgrade`),
   * while ALWAYS matching standalone or directly adjoining Chinese characters.
   */
  it("P29: hasPromptTerm enforces ASCII word boundaries on short tokens while matching adjacent Chinese", () => {
    const shortTermArb = arb.constantFrom("pg", "db", "sql", "auth", "cos", "cli", "env", "mcp");
    const alphaPadArb = arb.stringFromCharset("abcdefghijklmnopqrstuvwxyz", {
      minLength: 1,
      maxLength: 6,
    });

    assertProperty(
      "prompt-short-term-boundaries",
      arb.record({
        term: shortTermArb,
        left: alphaPadArb,
        right: alphaPadArb,
      }),
      ({ term, left, right }) => {
        // Embedded inside ASCII word must NEVER match
        expect(hasPromptTerm(`${left}${term}${right}`, term)).toBe(false);
        expect(hasPromptTerm(`${left}${term}`, term)).toBe(false);
        expect(hasPromptTerm(`${term}${right}`, term)).toBe(false);

        // Standalone and Chinese-adjacent MUST match
        expect(hasPromptTerm(`please use ${term} here`, term)).toBe(true);
        expect(hasPromptTerm(`配置${term}数据库`, term)).toBe(true);
      },
    );
  });

  /**
   * Property P30 (commits 64052388, e01117bc):
   * In `matchPromptWithReason`:
   * - Any matching `noneOf` term ALWAYS hard-suppresses (`matched === false`, `score === -Infinity`),
   *   regardless of how many `phrases`, `allOf`, or `anyOf` signals match.
   * - `anyOf` contribution is strictly capped at +2 regardless of how many `anyOf` terms match.
   * - `applyProjectContextBoost` NEVER boosts an unmatched skill with `exactScore === 0` or `-Infinity`.
   */
  it("P30: scoring obeys noneOf hard suppression, anyOf +2 cap, and project-boost guardrails", () => {
    const wordPool = ["cloudbase", "hosting", "database", "storage", "function", "deploy", "auth"];

    assertProperty(
      "prompt-scoring-invariants",
      arb.record({
        includeNoneOf: arb.boolean(),
        anyOfCount: arb.int(0, 6),
        minScore: arb.int(1, 10),
      }),
      ({ includeNoneOf, anyOfCount, minScore }) => {
        const anyOf = wordPool.slice(0, Math.max(1, anyOfCount));
        const compiled = compilePromptSignals({
          phrases: ["cloudbase deploy"],
          allOf: [["cloudbase", "hosting"]],
          anyOf,
          noneOf: ["terraform"],
          minScore,
        });

        const prompt = [
          "cloudbase deploy hosting",
          ...anyOf,
          ...(includeNoneOf ? ["terraform"] : []),
        ].join(" ");

        const res = matchPromptWithReason(prompt, compiled);
        if (includeNoneOf) {
          expect(res.matched).toBe(false);
          expect(res.score).toBe(-Infinity);
        } else {
          // 1 phrase (+6) + 1 allOf (+4) + capped anyOf (min(anyOf.length, 2))
          const expectedAnyOf = Math.min(anyOf.length, 2);
          expect(res.score).toBe(6 + 4 + expectedAnyOf);
          expect(res.matched).toBe(res.score >= minScore);
        }

        // Project context boost guardrail
        const zeroExact = applyProjectContextBoost(
          { skill: "web", score: 4, exactScore: 0, matched: false, minScore: 6 },
          new Set(["web"]),
        );
        expect(zeroExact.score).toBe(4);
        expect(zeroExact.matched).toBe(false);

        const suppressed = applyProjectContextBoost(
          { skill: "web", score: -Infinity, exactScore: 6, matched: false, minScore: 6 },
          new Set(["web"]),
        );
        expect(suppressed.score).toBe(-Infinity);

        // Dominant topic suppression guardrail
        const boosted = applyProjectContextBoost(
          { skill: "web", score: 6, exactScore: 6, matched: true, minScore: 6 },
          new Set(["web"]),
        );
        expect(boosted.score).toBe(6 + PROJECT_CONTEXT_PROMPT_SCORE_BOOST);
        const kept = applyDominantTopicSuppression(
          { skill: "web", score: DOMINANT_TOPIC_MIN_SCORE, matched: true },
          DOMINANT_TOPIC_SCORE_THRESHOLD + 5,
        );
        expect(kept.matched).toBe(true);
      },
    );
  });

  /**
   * An unclosed "[" is a literal, so globToRegex must not throw.
   * Pure ASCII tokens of any length, including 5+ characters, must not match
   * inside a larger ASCII word.
   */
  it("globToRegex treats an unclosed '[' as a literal and hasPromptTerm bounds long ASCII tokens", () => {
    const unclosedGlobArb = arb
      .stringFromCharset("abcdefghijklmnopqrstuvwxyz0123456789/_-", { minLength: 0, maxLength: 10 })
      .map((s) => `${s}[abc`);

    assertProperty("glob-unclosed-bracket-is-literal", unclosedGlobArb, (glob) => {
      const re = globToRegex(glob);
      expect(re).toBeInstanceOf(RegExp);
      expect(re.test(glob)).toBe(true);
    });

    const fiveCharTermArb = arb.constantFrom("mysql", "oauth", "redis", "nginx");
    assertProperty(
      "long-ascii-term-word-boundary",
      arb.tuple(
        fiveCharTermArb,
        arb.stringFromCharset("abcdefghijklmnopqrstuvwxyz", { minLength: 1, maxLength: 4 }),
      ),
      ([term, pad]) => {
        expect(hasPromptTerm(`${pad}${term}${pad}`, term)).toBe(false);
        expect(hasPromptTerm(` ${term} `, term)).toBe(true);
      },
    );
  });
});
