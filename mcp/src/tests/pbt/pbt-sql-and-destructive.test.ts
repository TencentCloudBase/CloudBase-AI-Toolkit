/**
 * Historical-bug Property-Based Tests: SQL Risk Heuristics, Statement Splitting,
 * Destructive Action Guards, Fail-Closed Confirmation Rules, and Skip Lists.
 *
 * Historical commits covered:
 * - b10181e8 (confirm destructive deletes before they run)
 * - 6aa0c158 (fail closed when client cannot confirm whole-resource deletes)
 * - 3083f0b7 (wire alwaysConfirm into the destructive action guard)
 * - 98fd7e21 (PG migrationVersion real calendar timestamp validation)
 * - 0ef7a386 (normalize whitespace in local migration SQL comparison)
 */
import { describe, expect, it } from "vitest";
import { arb, assertProperty } from "./pbt-engine.js";
import {
  findDestructiveStatements,
  getSqlVerb,
  isDestructiveSql,
  splitSqlStatements,
  stripLeadingSqlComments,
} from "../../utils/sql-risk.js";
import {
  CAPI_DESTRUCTIVE_CALLS,
  capiDestructiveKey,
  isFailClosedAction,
  resolveDestructiveAction,
} from "../../utils/destructive-actions.js";
import { isSkippedByList, parseSkipList } from "../../utils/skip-list.js";

describe("PBT: SQL Comment Stripping, Verb Detection & Statement Splitting (commit b10181e8)", () => {
  /**
   * Property P8 (commit b10181e8):
   * `stripLeadingSqlComments` MUST be idempotent (`f(f(x)) === f(x)`), and prepending
   * any sequence of `--`, `#`, or `/* ... *​/` leading comments + whitespace MUST NOT
   * change `getSqlVerb` or `isDestructiveSql`.
   */
  it("P8: leading comment stripping is idempotent and preserves SQL verb and destructive classification", () => {
    const inputArb = arb.record({
      comments: arb.array(arb.sqlComment(), { minLength: 0, maxLength: 6 }),
      leadingWs: arb.stringFromCharset(" \t\n\r", { minLength: 0, maxLength: 6 }),
      stmt: arb.sqlSnippet(),
    });

    assertProperty("sql-comment-invariance", inputArb, ({ comments, leadingWs, stmt }) => {
      const decorated = `${leadingWs}${comments.join("")}${leadingWs}${stmt}`;
      const strippedOnce = stripLeadingSqlComments(decorated);
      const strippedTwice = stripLeadingSqlComments(strippedOnce);

      expect(strippedTwice).toBe(strippedOnce);
      expect(getSqlVerb(decorated)).toBe(getSqlVerb(stmt));
      expect(isDestructiveSql(decorated)).toBe(isDestructiveSql(stmt));
    });
  });

  /**
   * Property P9 (commit b10181e8):
   * Semicolons embedded inside single quotes (`'...'` with `''` escapes), double quotes
   * (`"..."`), PostgreSQL dollar quotes (`$$...$$` and `$tag$...$tag$`), `--` line
   * comments, and `/* ... *​/` block comments MUST NEVER split a single statement;
   * and joining `N` clean statements with `;` MUST split back into exactly `N` statements.
   */
  it("P9: splitSqlStatements never splits inside quotes, dollar-quotes, or SQL comments", () => {
    const safeWord = arb.stringFromCharset("abcdefghijklmnopqrstuvwxyz0123456789_ ", {
      minLength: 1,
      maxLength: 10,
    });
    const tagArb = arb.stringFromCharset("abcdefghijklmnopqrstuvwxyz", { minLength: 0, maxLength: 6 });

    const singleStmtArb = arb.oneOf(
      arb.tuple(arb.sqlIdentifier(), safeWord, safeWord).map(
        ([tbl, a, b]) => `INSERT INTO ${tbl} (v) VALUES ('${a};${b};it''s;fine')`,
      ),
      arb.tuple(arb.sqlIdentifier(), safeWord).map(
        ([tbl, col]) => `SELECT "${col};semi" FROM ${tbl}`,
      ),
      arb.tuple(arb.sqlIdentifier(), tagArb, safeWord, safeWord).map(
        ([fn, tag, a, b]) =>
          `CREATE FUNCTION ${fn}() RETURNS void AS $${tag}$ BEGIN PERFORM '${a}'; PERFORM '${b}'; END; $${tag}$ LANGUAGE plpgsql`,
      ),
      arb.tuple(arb.sqlIdentifier(), safeWord).map(
        ([tbl, note]) => `-- comment; with; semis ${note}\nSELECT * FROM ${tbl}`,
      ),
      arb.tuple(arb.sqlIdentifier(), safeWord).map(
        ([tbl, note]) => `/* block; comment; ${note} */ SELECT * FROM ${tbl}`,
      ),
    );

    assertProperty(
      "sql-split-preserves-quoted-semicolons",
      arb.array(singleStmtArb, { minLength: 1, maxLength: 6 }),
      (stmts) => {
        const script = `${stmts.join(";\n")};`;
        const split = splitSqlStatements(script);
        expect(split.length).toBe(stmts.length);
        for (const piece of split) {
          expect(piece.length).toBeGreaterThan(0);
        }
      },
    );
  });

  /**
   * Property P10 (commits b10181e8, 6aa0c158):
   * In any multi-statement script:
   * - If all statements are safe reads / additive DDL (without DROP/RENAME tokens in ALTER),
   *   `findDestructiveStatements` MUST return empty.
   * - If at least one statement is a top-level DROP / TRUNCATE / DELETE / ALTER..DROP|RENAME,
   *   `findDestructiveStatements` MUST return the exact count of destructive statements.
   */
  it("P10: findDestructiveStatements accurately counts destructive statements in multi-statement scripts", () => {
    const safeStmtArb = arb.oneOf(
      arb.sqlIdentifier().map((t) => `SELECT * FROM ${t}`),
      arb.sqlIdentifier().map((t) => `INSERT INTO ${t} (x) VALUES ('drop;truncate;delete')`),
      arb.sqlIdentifier().map((t) => `CREATE TABLE ${t} (id int)`),
      arb.sqlIdentifier().map((t) => `ALTER TABLE ${t} ADD COLUMN col_a text`),
    );

    const destructiveStmtArb = arb.oneOf(
      arb.sqlIdentifier().map((t) => `DROP TABLE ${t}`),
      arb.sqlIdentifier().map((t) => `TRUNCATE TABLE ${t}`),
      arb.sqlIdentifier().map((t) => `DELETE FROM ${t} WHERE id = 1`),
      arb.sqlIdentifier().map((t) => `ALTER TABLE ${t} DROP COLUMN old_c`),
      arb.sqlIdentifier().map((t) => `ALTER TABLE ${t} RENAME TO ${t}_v2`),
    );

    const taggedArb = arb.array(
      arb.oneOf(
        safeStmtArb.map((sql) => ({ sql, destructive: false })),
        destructiveStmtArb.map((sql) => ({ sql, destructive: true })),
      ),
      { minLength: 1, maxLength: 8 },
    );

    assertProperty("sql-find-destructive-exact-count", taggedArb, (items) => {
      const script = items.map((item) => item.sql).join(";\n") + ";";
      const expectedCount = items.filter((item) => item.destructive).length;
      const found = findDestructiveStatements(script);
      expect(found.length).toBe(expectedCount);
    });
  });
});

describe("PBT: Destructive Action Guard, Fail-Closed Rules & Skip Lists (commits b10181e8, 6aa0c158, 3083f0b7)", () => {
  function randomizeCase(str: string, mask: number): string {
    let out = "";
    for (let i = 0; i < str.length; i += 1) {
      const upper = ((mask >> (i % 30)) & 1) === 1;
      out += upper ? str[i].toUpperCase() : str[i].toLowerCase();
    }
    return out;
  }

  /**
   * Property P11 (commits 6aa0c158, 3083f0b7):
   * 1. Case variants of `callCloudApi` `service` and `action` NEVER bypass
   *    `resolveDestructiveAction`.
   * 2. `managePgDatabase.enableRealtime` (`alwaysConfirm` wired in commit 3083f0b7)
   *    ALWAYS triggers confirmation for ANY args payload.
   * 3. `manageStorage.delete` is ALWAYS fail-closed unless `isDirectory === false`
   *    (missing / undefined / true / truthy values fail closed).
   * 4. `callCloudApi.tcb.DestroyEnv` is fail-closed iff `DeleteDirectly` is `true` or `"true"`.
   */
  it("P11: CAPI case-insensitivity, alwaysConfirm wiring, and fail-closed monotonicity", () => {
    const unconditionalCapi = CAPI_DESTRUCTIVE_CALLS.filter((c) => !c.when);

    assertProperty(
      "capi-destructive-case-insensitivity",
      arb.record({
        idx: arb.int(0, unconditionalCapi.length - 1),
        serviceMask: arb.int(0, 0x3fffffff),
        actionMask: arb.int(0, 0x3fffffff),
        padLeft: arb.stringFromCharset(" \t", { minLength: 0, maxLength: 3 }),
        padRight: arb.stringFromCharset(" \t", { minLength: 0, maxLength: 3 }),
      }),
      ({ idx, serviceMask, actionMask, padLeft, padRight }) => {
        const spec = unconditionalCapi[idx];
        const resolved = resolveDestructiveAction("callCloudApi", {
          service: `${padLeft}${randomizeCase(spec.service, serviceMask)}${padRight}`,
          action: `${padLeft}${randomizeCase(spec.action, actionMask)}${padRight}`,
          params: {},
        });
        expect(resolved).toBeDefined();
        expect(resolved?.key).toBe(capiDestructiveKey(spec.service, spec.action));
      },
    );

    assertProperty(
      "pg-enableRealtime-always-confirm",
      arb.jsonValue(2),
      (extra) => {
        const args =
          extra && typeof extra === "object" && !Array.isArray(extra)
            ? { ...(extra as Record<string, unknown>), action: "enableRealtime" }
            : { action: "enableRealtime" };
        const resolved = resolveDestructiveAction("managePgDatabase", args);
        expect(resolved).toBeDefined();
        expect(resolved?.key).toBe("managePgDatabase.enableRealtime");
      },
    );

    assertProperty(
      "storage-delete-fail-closed-default",
      arb.oneOf(
        arb.constant(undefined),
        arb.constant(null),
        arb.constant(true),
        arb.constant(false),
        arb.constant("false"),
        arb.constant(0),
        arb.string({ minLength: 0, maxLength: 8 }),
      ),
      (isDirectory) => {
        const closed = isFailClosedAction("manageStorage.delete", { isDirectory });
        expect(closed).toBe(isDirectory !== false);
      },
    );

    assertProperty(
      "destroy-env-hard-delete-fail-closed",
      arb.oneOf(
        arb.constant(true),
        arb.constant("true"),
        arb.constant(false),
        arb.constant("false"),
        arb.constant("TRUE"),
        arb.constant(1),
        arb.constant(undefined),
      ),
      (deleteDirectly) => {
        const closed = isFailClosedAction("callCloudApi.tcb.DestroyEnv", {
          params: { EnvId: "env-123", DeleteDirectly: deleteDirectly },
        });
        expect(closed).toBe(deleteDirectly === true || deleteDirectly === "true");
      },
    );
  });

  /**
   * Property P12 (commits b10181e8, 6aa0c158):
   * `parseSkipList` + `isSkippedByList` MUST trim whitespace, discard empty entries,
   * never expand wildcards (`*`), and remain strictly case-sensitive.
   */
  it("P12: skip-list parser trims empties and matches strictly case-sensitively without wildcards", () => {
    const tokenArb = arb.stringFromCharset("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ._", {
      minLength: 1,
      maxLength: 18,
    });

    assertProperty(
      "skip-list-exact-semantics",
      arb.record({
        entries: arb.array(tokenArb, { minLength: 0, maxLength: 6 }),
        toolName: tokenArb,
        action: tokenArb,
      }),
      ({ entries, toolName, action }) => {
        const raw = entries.map((e) => `  ${e}  `).join(", ,");
        const parsed = parseSkipList(raw);
        expect(parsed).toEqual(entries.map((e) => e.trim()).filter((e) => e.length > 0));

        const actionKey = `${toolName}.${action}`;
        const expected = parsed.includes(toolName) || parsed.includes(actionKey);
        expect(isSkippedByList(parsed, toolName, actionKey)).toBe(expected);

        // Wildcard entry "*" never matches arbitrary tool names
        expect(isSkippedByList(["*", `${toolName}.*`], toolName, actionKey)).toBe(false);
      },
    );
  });
});
