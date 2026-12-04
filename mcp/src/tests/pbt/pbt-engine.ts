/**
 * Zero-dependency deterministic Property-Based Testing (PBT) & Rose-Tree
 * Delta-Shrinking engine for CloudBase AI Toolkit.
 *
 * Design highlights:
 * - Mulberry32 seeded PRNG: 100% deterministic across Node versions & CI runs.
 * - Integrated Rose-tree shrinking: every Arbitrary<T> yields a ShrinkTree<T>
 *   so map / filter / chain / tuple / record / array / oneOf automatically
 *   shrink without separate shrinker plumbing.
 * - Delta-debugging (ddmin-style) chunk removal for arrays and strings.
 * - Configurable via `PBT_TRIALS` (default 250) and `PBT_SEED` env vars.
 */

export interface ShrinkTree<T> {
  readonly value: T;
  readonly shrink: () => Iterable<ShrinkTree<T>>;
}

export interface PRNG {
  /** Uniform float in [0, 1). */
  nextFloat(): number;
  /** Uniform integer in [min, max] inclusive. */
  nextInt(min: number, max: number): number;
  /** Uniform boolean with probability `pTrue` (default 0.5). */
  nextBool(pTrue?: number): boolean;
  /** Fork an independent deterministic child PRNG. */
  fork(): PRNG;
}

export interface Arbitrary<T> {
  generate(rng: PRNG): ShrinkTree<T>;
  map<U>(fn: (value: T) => U): Arbitrary<U>;
  filter(predicate: (value: T) => boolean, maxTries?: number): Arbitrary<T>;
  chain<U>(fn: (value: T) => Arbitrary<U>): Arbitrary<U>;
}

export interface PropertyOptions {
  /** Number of randomized trials (defaults to PBT_TRIALS env or 250). */
  trials?: number;
  /** Explicit deterministic seed (overrides name-derived / PBT_SEED). */
  seed?: number;
  /** Maximum shrink steps to attempt after finding a counterexample. */
  maxShrinkSteps?: number;
}

export interface PropertyPassResult {
  passed: true;
  name: string;
  seed: number;
  trials: number;
}

export interface PropertyFailResult<T> {
  passed: false;
  name: string;
  seed: number;
  trials: number;
  failedTrial: number;
  shrinkSteps: number;
  initialCounterexample: T;
  shrunkCounterexample: T;
  error: unknown;
}

export type PropertyResult<T> = PropertyPassResult | PropertyFailResult<T>;

/** FNV-1a 32-bit string hash used to derive stable per-property seeds. */
export function hashString32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Deterministic Mulberry32 PRNG. */
export function createPRNG(seed: number): PRNG {
  let state = seed >>> 0;

  const nextUint32 = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };

  return {
    nextFloat(): number {
      return nextUint32() / 0x100000000;
    },
    nextInt(min: number, max: number): number {
      if (min > max) {
        throw new RangeError(`nextInt: min (${min}) > max (${max})`);
      }
      if (min === max) return min;
      const span = max - min + 1;
      if (span <= 0x100000000) {
        return min + (nextUint32() % span);
      }
      return min + Math.floor((nextUint32() / 0x100000000) * span);
    },
    nextBool(pTrue = 0.5): boolean {
      return nextUint32() / 0x100000000 < pTrue;
    },
    fork(): PRNG {
      return createPRNG(nextUint32());
    },
  };
}

export function getDefaultTrials(override?: number): number {
  if (typeof override === "number" && Number.isFinite(override) && override > 0) {
    return Math.floor(override);
  }
  const envRaw = process.env.PBT_TRIALS;
  if (envRaw) {
    const parsed = Number.parseInt(envRaw, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return 250;
}

export function resolveSeed(name: string, override?: number): number {
  if (typeof override === "number" && Number.isFinite(override)) {
    return override >>> 0;
  }
  const envRaw = process.env.PBT_SEED;
  if (envRaw !== undefined && envRaw.trim() !== "") {
    const parsed = Number.parseInt(envRaw, 10);
    if (Number.isFinite(parsed)) {
      return (parsed ^ hashString32(name)) >>> 0;
    }
  }
  return (0x5eed1234 ^ hashString32(name)) >>> 0;
}

function emptyIterable<T>(): Iterable<T> {
  return [];
}

export function leafTree<T>(value: T): ShrinkTree<T> {
  return { value, shrink: emptyIterable };
}

export function mapTree<T, U>(tree: ShrinkTree<T>, fn: (value: T) => U): ShrinkTree<U> {
  return {
    value: fn(tree.value),
    *shrink() {
      for (const child of tree.shrink()) {
        yield mapTree(child, fn);
      }
    },
  };
}

export function filterTree<T>(
  tree: ShrinkTree<T>,
  predicate: (value: T) => boolean,
): ShrinkTree<T> {
  return {
    value: tree.value,
    *shrink() {
      for (const child of tree.shrink()) {
        if (predicate(child.value)) {
          yield filterTree(child, predicate);
        }
      }
    },
  };
}

function makeArbitrary<T>(gen: (rng: PRNG) => ShrinkTree<T>): Arbitrary<T> {
  return {
    generate: gen,
    map<U>(fn: (value: T) => U): Arbitrary<U> {
      return makeArbitrary((rng) => mapTree(gen(rng), fn));
    },
    filter(predicate: (value: T) => boolean, maxTries = 100): Arbitrary<T> {
      return makeArbitrary((rng) => {
        for (let i = 0; i < maxTries; i += 1) {
          const tree = gen(rng);
          if (predicate(tree.value)) {
            return filterTree(tree, predicate);
          }
        }
        throw new Error(`Arbitrary.filter failed to find matching value after ${maxTries} tries`);
      });
    },
    chain<U>(fn: (value: T) => Arbitrary<U>): Arbitrary<U> {
      return makeArbitrary((rng) => {
        const innerSeedRng = rng.fork();
        const outerTree = gen(rng);
        const bind = (node: ShrinkTree<T>, innerRng: PRNG): ShrinkTree<U> => {
          const innerTree = fn(node.value).generate(innerRng.fork());
          return {
            value: innerTree.value,
            *shrink() {
              // First try shrinking the outer value (re-running inner with same seed)
              for (const outerChild of node.shrink()) {
                yield bind(outerChild, innerRng);
              }
              // Then shrink the inner value for the current outer value
              for (const innerChild of innerTree.shrink()) {
                yield innerChild;
              }
            },
          };
        };
        return bind(outerTree, innerSeedRng);
      });
    },
  };
}

/** Generate integer shrink tree shrinking toward `target` (typically 0 or min). */
function intShrinkTree(value: number, target: number): ShrinkTree<number> {
  return {
    value,
    *shrink() {
      if (value === target) return;
      yield intShrinkTree(target, target);
      const diff = value - target;
      const seen = new Set<number>([target, value]);
      // Binary-search halving toward target
      let step = diff;
      while (Math.abs(step) > 1) {
        step = step > 0 ? Math.floor(step / 2) : Math.ceil(step / 2);
        const candidate = value - step;
        if (!seen.has(candidate)) {
          seen.add(candidate);
          yield intShrinkTree(candidate, target);
        }
      }
      // Single-step nudge toward target
      const adjacent = value > target ? value - 1 : value + 1;
      if (!seen.has(adjacent)) {
        yield intShrinkTree(adjacent, target);
      }
    },
  };
}

/** Delta-debugging shrink tree for arrays of shrink trees. */
function arrayShrinkTree<T>(
  items: ShrinkTree<T>[],
  minLength: number,
): ShrinkTree<T[]> {
  return {
    value: items.map((item) => item.value),
    *shrink() {
      const len = items.length;
      if (len > minLength) {
        if (minLength === 0 && len > 0) {
          yield arrayShrinkTree([], 0);
        }
        // Delta-debugging chunk removal: drop chunks of size floor(len/2), ..., 1
        let chunkSize = Math.floor(len / 2);
        while (chunkSize >= 1) {
          if (len - chunkSize >= minLength) {
            for (let start = 0; start + chunkSize <= len; start += chunkSize) {
              const next = [...items.slice(0, start), ...items.slice(start + chunkSize)];
              yield arrayShrinkTree(next, minLength);
            }
          }
          if (chunkSize === 1) break;
          chunkSize = Math.floor(chunkSize / 2);
        }
      }
      // Shrink individual elements in place
      for (let i = 0; i < len; i += 1) {
        for (const shrunkItem of items[i].shrink()) {
          const next = items.slice();
          next[i] = shrunkItem;
          yield arrayShrinkTree(next, minLength);
        }
      }
    },
  };
}

/** Character simplification tree for string shrinking. */
function charShrinkTree(ch: string, simplest: string): ShrinkTree<string> {
  return {
    value: ch,
    *shrink() {
      if (ch === simplest) return;
      yield leafTree(simplest);
      if (ch !== "a" && simplest !== "a") {
        yield leafTree("a");
      }
    },
  };
}

/** Tuple shrink tree that shrinks each slot in order. */
function tupleShrinkTree<T extends readonly unknown[]>(
  trees: { [K in keyof T]: ShrinkTree<T[K]> },
): ShrinkTree<T> {
  return {
    value: trees.map((t) => t.value) as unknown as T,
    *shrink() {
      for (let i = 0; i < trees.length; i += 1) {
        for (const child of trees[i].shrink()) {
          const next = trees.slice() as unknown as { [K in keyof T]: ShrinkTree<T[K]> };
          (next as ShrinkTree<unknown>[])[i] = child;
          yield tupleShrinkTree(next);
        }
      }
    },
  };
}

const ASCII_PRINTABLE =
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 _-./:@?=&#%$!+~[](){}'\"\\;,|<>^*`";
const ALPHANUM = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const LOWER_ALPHA = "abcdefghijklmnopqrstuvwxyz";
const LOWER_ALPHANUM_DASH = "abcdefghijklmnopqrstuvwxyz0123456789-";
const HEX_LOWER = "0123456789abcdef";
const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export interface StringOptions {
  minLength?: number;
  maxLength?: number;
}

export interface ArrayOptions {
  minLength?: number;
  maxLength?: number;
}

export type ArbitraryMap<T extends Record<string, unknown>> = {
  [K in keyof T]: Arbitrary<T[K]>;
};

export const arb = {
  constant<T>(value: T): Arbitrary<T> {
    return makeArbitrary(() => leafTree(value));
  },

  boolean(): Arbitrary<boolean> {
    return makeArbitrary((rng) => {
      const value = rng.nextBool();
      return {
        value,
        *shrink() {
          if (value) yield leafTree(false);
        },
      };
    });
  },

  int(min = -1000, max = 1000): Arbitrary<number> {
    const target = min <= 0 && max >= 0 ? 0 : min > 0 ? min : max;
    return makeArbitrary((rng) => {
      // Bias slightly toward boundary values (min, max, 0, -1, 1) to catch edge bugs faster
      const roll = rng.nextFloat();
      let value: number;
      if (roll < 0.06) {
        value = min;
      } else if (roll < 0.12) {
        value = max;
      } else if (roll < 0.18 && min <= 0 && max >= 0) {
        value = 0;
      } else {
        value = rng.nextInt(min, max);
      }
      return intShrinkTree(value, target);
    });
  },

  nat(max = 1000): Arbitrary<number> {
    return arb.int(0, max);
  },

  constantFrom<T>(...values: [T, ...T[]]): Arbitrary<T> {
    return makeArbitrary((rng) => {
      const idx = rng.nextInt(0, values.length - 1);
      const shrinkIdx = (i: number): ShrinkTree<T> => ({
        value: values[i],
        *shrink() {
          if (i > 0) {
            yield shrinkIdx(0);
            if (i > 1) yield shrinkIdx(i - 1);
          }
        },
      });
      return shrinkIdx(idx);
    });
  },

  oneOf<T extends readonly [Arbitrary<unknown>, ...Arbitrary<unknown>[]]>(
    ...arbs: T
  ): Arbitrary<T[number] extends Arbitrary<infer U> ? U : never> {
    type U = T[number] extends Arbitrary<infer V> ? V : never;
    return makeArbitrary<U>((rng) => {
      const idx = rng.nextInt(0, arbs.length - 1);
      const chosen = arbs[idx].generate(rng) as ShrinkTree<U>;
      if (idx === 0) return chosen;
      const fallback = arbs[0].generate(rng.fork()) as ShrinkTree<U>;
      return {
        value: chosen.value,
        *shrink() {
          yield fallback;
          for (const child of chosen.shrink()) {
            yield child;
          }
        },
      };
    });
  },

  frequency<T>(...weighted: Array<[number, Arbitrary<T>]>): Arbitrary<T> {
    const total = weighted.reduce((acc, [w]) => acc + w, 0);
    return makeArbitrary((rng) => {
      let r = rng.nextFloat() * total;
      let chosenIdx = 0;
      for (let i = 0; i < weighted.length; i += 1) {
        r -= weighted[i][0];
        if (r <= 0) {
          chosenIdx = i;
          break;
        }
      }
      const chosen = weighted[chosenIdx][1].generate(rng);
      if (chosenIdx === 0) return chosen;
      const fallback = weighted[0][1].generate(rng.fork());
      return {
        value: chosen.value,
        *shrink() {
          yield fallback;
          for (const child of chosen.shrink()) {
            yield child;
          }
        },
      };
    });
  },

  option<T>(inner: Arbitrary<T>, nilProbability = 0.25): Arbitrary<T | undefined> {
    return makeArbitrary((rng) => {
      if (rng.nextBool(nilProbability)) {
        return leafTree(undefined);
      }
      const tree = inner.generate(rng);
      return {
        value: tree.value,
        *shrink() {
          yield leafTree(undefined);
          for (const child of tree.shrink()) {
            yield child;
          }
        },
      };
    });
  },

  array<T>(elem: Arbitrary<T>, opts: ArrayOptions = {}): Arbitrary<T[]> {
    const minLength = opts.minLength ?? 0;
    const maxLength = opts.maxLength ?? Math.max(minLength, 10);
    return makeArbitrary((rng) => {
      const len = rng.nextInt(minLength, maxLength);
      const items: ShrinkTree<T>[] = [];
      for (let i = 0; i < len; i += 1) {
        items.push(elem.generate(rng));
      }
      return arrayShrinkTree(items, minLength);
    });
  },

  stringFromCharset(charset: string, opts: StringOptions = {}): Arbitrary<string> {
    const minLength = opts.minLength ?? 0;
    const maxLength = opts.maxLength ?? Math.max(minLength, 24);
    const simplest = charset[0] ?? "a";
    const charArb = makeArbitrary<string>((rng) => {
      const ch = charset[rng.nextInt(0, charset.length - 1)];
      return charShrinkTree(ch, simplest);
    });
    return arb.array(charArb, { minLength, maxLength }).map((chars) => chars.join(""));
  },

  ascii(opts: StringOptions = {}): Arbitrary<string> {
    return arb.stringFromCharset(ASCII_PRINTABLE, opts);
  },

  string(opts: StringOptions = {}): Arbitrary<string> {
    return arb.stringFromCharset(ALPHANUM + "_- ", opts);
  },

  unicode(opts: StringOptions = {}): Arbitrary<string> {
    const pool = [
      ..."abcdefghijklmnopqrstuvwxyz0123456789 _-./:",
      "云", "开", "发", "测", "试", "环", "境", "数", "据", "库",
      "é", "ñ", "ü", "λ", "Ω", "\t", "\n", "\r",
    ];
    const minLength = opts.minLength ?? 0;
    const maxLength = opts.maxLength ?? Math.max(minLength, 20);
    const charArb = makeArbitrary<string>((rng) => {
      const ch = pool[rng.nextInt(0, pool.length - 1)];
      return charShrinkTree(ch, "a");
    });
    return arb.array(charArb, { minLength, maxLength }).map((chars) => chars.join(""));
  },

  hexString(opts: StringOptions = {}): Arbitrary<string> {
    return arb.stringFromCharset(HEX_LOWER, opts);
  },

  base64Url(opts: StringOptions = {}): Arbitrary<string> {
    return arb.stringFromCharset(BASE64URL, opts);
  },

  tuple<T extends readonly unknown[]>(
    ...arbs: { [K in keyof T]: Arbitrary<T[K]> }
  ): Arbitrary<T> {
    return makeArbitrary((rng) => {
      const trees = arbs.map((a) => a.generate(rng)) as unknown as {
        [K in keyof T]: ShrinkTree<T[K]>;
      };
      return tupleShrinkTree(trees);
    });
  },

  record<T extends Record<string, unknown>>(shape: ArbitraryMap<T>): Arbitrary<T> {
    const keys = Object.keys(shape) as Array<keyof T>;
    return makeArbitrary((rng) => {
      const entryTrees = keys.map((k) => shape[k].generate(rng));
      const build = (trees: ShrinkTree<unknown>[]): ShrinkTree<T> => ({
        value: Object.fromEntries(keys.map((k, idx) => [k, trees[idx].value])) as T,
        *shrink() {
          for (let i = 0; i < trees.length; i += 1) {
            for (const child of trees[i].shrink()) {
              const next = trees.slice();
              next[i] = child;
              yield build(next);
            }
          }
        },
      });
      return build(entryTrees);
    });
  },

  /** Arbitrary JSON-compatible value up to `maxDepth`. */
  jsonValue(maxDepth = 3): Arbitrary<unknown> {
    const primitive: Arbitrary<unknown> = arb.oneOf(
      arb.constant(null),
      arb.boolean(),
      arb.int(-1000, 1000),
      arb.ascii({ minLength: 0, maxLength: 16 }),
    );
    if (maxDepth <= 0) {
      return primitive;
    }
    const child = arb.jsonValue(maxDepth - 1);
    return arb.frequency(
      [4, primitive],
      [2, arb.array(child, { minLength: 0, maxLength: 4 })],
      [
        2,
        arb
          .array(
            arb.tuple(arb.stringFromCharset(ALPHANUM + "_", { minLength: 1, maxLength: 10 }), child),
            { minLength: 0, maxLength: 4 },
          )
          .map((entries) => Object.fromEntries(entries)),
      ],
    );
  },

  /** Valid CloudBase environment IDs (e.g. `prod-3g4h5j6k`). */
  envId(): Arbitrary<string> {
    return arb
      .tuple(
        arb.stringFromCharset(LOWER_ALPHA, { minLength: 2, maxLength: 8 }),
        arb.stringFromCharset(LOWER_ALPHANUM_DASH, { minLength: 3, maxLength: 12 }),
      )
      .map(([prefix, suffix]) => `${prefix}-${suffix.replace(/-+$/, "0")}`);
  },

  /** SQL identifier (valid PG identifier). */
  sqlIdentifier(): Arbitrary<string> {
    return arb
      .tuple(
        arb.stringFromCharset(LOWER_ALPHA + "_", { minLength: 1, maxLength: 1 }),
        arb.stringFromCharset(LOWER_ALPHA + "0123456789_", { minLength: 1, maxLength: 12 }),
      )
      .map(([head, tail]) => `${head}${tail}`);
  },

  /** Leading SQL comments (`--`, `#`, `/* ... *​/`). */
  sqlComment(): Arbitrary<string> {
    const safeBody = arb.stringFromCharset(ALPHANUM + " _-;:", { minLength: 0, maxLength: 18 });
    return arb.oneOf(
      safeBody.map((b) => `-- ${b}\n`),
      safeBody.map((b) => `# ${b}\n`),
      safeBody.map((b) => `/* ${b.replace(/\*\//g, "")} */ `),
    );
  },

  /** SQL statements spanning read-only, additive DDL, DML, and destructive forms. */
  sqlSnippet(): Arbitrary<string> {
    const ident = arb.sqlIdentifier();
    return arb.oneOf(
      ident.map((t) => `SELECT * FROM ${t}`),
      ident.map((t) => `INSERT INTO ${t} (name) VALUES ('hello;world')`),
      ident.map((t) => `CREATE TABLE ${t} (id int PRIMARY KEY)`),
      ident.map((t) => `ALTER TABLE ${t} ADD COLUMN note text`),
      ident.map((t) => `DELETE FROM ${t} WHERE id = 1`),
      ident.map((t) => `DROP TABLE ${t}`),
      ident.map((t) => `TRUNCATE TABLE ${t}`),
      ident.map((t) => `ALTER TABLE ${t} DROP COLUMN old_col`),
      ident.map((t) => `ALTER TABLE ${t} RENAME TO ${t}_bak`),
    );
  },

  /** Private / reserved IPv4 addresses across every blocked CIDR range. */
  ipv4Private(): Arbitrary<string> {
    const oct = arb.int(0, 255);
    return arb.oneOf(
      arb.tuple(oct, oct, oct).map(([b, c, d]) => `0.${b}.${c}.${d}`),
      arb.tuple(oct, oct, oct).map(([b, c, d]) => `10.${b}.${c}.${d}`),
      arb.tuple(arb.int(64, 127), oct, oct).map(([b, c, d]) => `100.${b}.${c}.${d}`),
      arb.tuple(oct, oct, oct).map(([b, c, d]) => `127.${b}.${c}.${d}`),
      arb.tuple(oct, oct).map(([c, d]) => `169.254.${c}.${d}`),
      arb.tuple(arb.int(16, 31), oct, oct).map(([b, c, d]) => `172.${b}.${c}.${d}`),
      arb.tuple(oct, oct).map(([c, d]) => `192.168.${c}.${d}`),
      arb.tuple(arb.int(18, 19), oct, oct).map(([b, c, d]) => `198.${b}.${c}.${d}`),
      arb.tuple(arb.int(224, 255), oct, oct, oct).map(([a, b, c, d]) => `${a}.${b}.${c}.${d}`),
    );
  },

  /** Guaranteed globally routable public IPv4 addresses. */
  ipv4Public(): Arbitrary<string> {
    const oct = arb.int(1, 254);
    return arb.oneOf(
      arb.tuple(arb.constantFrom(1, 8, 9, 11, 45, 52, 93, 104, 151, 185, 208), oct, oct, oct).map(
        ([a, b, c, d]) => `${a}.${b}.${c}.${d}`,
      ),
      arb.tuple(arb.int(1, 9), oct, oct, oct).map(([a, b, c, d]) => `${a}.${b}.${c}.${d}`),
    );
  },

  /** Structurally valid JWT-shaped strings (`eyJ... . ... . ...`). */
  jwt(): Arbitrary<string> {
    const seg = arb.base64Url({ minLength: 6, maxLength: 24 });
    return arb.tuple(seg, seg, seg).map(([h, p, s]) => `eyJ${h}.${p}.${s}`);
  },

  /** Structurally valid CloudBase opaque keys (`cb_secret_*` / `cb_publishable_*`). */
  opaqueKey(): Arbitrary<string> {
    return arb
      .tuple(
        arb.constantFrom("secret", "publishable"),
        arb.base64Url({ minLength: 8, maxLength: 32 }),
      )
      .map(([kind, body]) => `cb_${kind}_${body}`);
  },

  /** Hostile and benign filesystem path shapes (POSIX, Windows, traversal). */
  path(): Arbitrary<string> {
    const seg = arb.stringFromCharset(LOWER_ALPHANUM_DASH + "_", { minLength: 1, maxLength: 10 });
    return arb.oneOf(
      seg.map((s) => `../${s}`),
      seg.map((s) => `..\\${s}`),
      arb.tuple(seg, seg).map(([a, b]) => `${a}/../../${b}`),
      arb.tuple(seg, seg).map(([a, b]) => `${a}\\..\\..\\${b}`),
      seg.map((s) => `/${s}`),
      seg.map((s) => `C:\\${s}`),
      arb.constant("."),
      arb.constant(".."),
      arb.constant(""),
      arb.tuple(seg, seg).map(([a, b]) => `${a}/${b}`),
    );
  },

  /** Arbitrary URLs spanning official, third-party, private-IP, and non-HTTP schemes. */
  url(): Arbitrary<string> {
    const pathSeg = arb.stringFromCharset(LOWER_ALPHANUM_DASH + "_", { minLength: 1, maxLength: 12 });
    return arb.oneOf(
      pathSeg.map((p) => `https://docs.cloudbase.net/${p}`),
      pathSeg.map((p) => `https://evil.example.com/${p}`),
      arb.ipv4Private().map((ip) => `http://${ip}/latest/meta-data/`),
      pathSeg.map((p) => `http:evil.example.com/${p}`),
      pathSeg.map((p) => `//evil.example.com/${p}`),
      pathSeg.map((p) => `file:///etc/${p}`),
      pathSeg.map((p) => `javascript:alert(${p})`),
      pathSeg.map((p) => `ftp://docs.cloudbase.net/${p}`),
    );
  },
};

function formatCounterexample(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function runPredicateSync<T>(predicate: (value: T) => boolean | void, value: T): { ok: boolean; error?: unknown } {
  try {
    const result = predicate(value);
    if (result === false) {
      return { ok: false, error: new Error("Property predicate returned false") };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

async function runPredicateAsync<T>(
  predicate: (value: T) => boolean | void | Promise<boolean | void>,
  value: T,
): Promise<{ ok: boolean; error?: unknown }> {
  try {
    const result = await predicate(value);
    if (result === false) {
      return { ok: false, error: new Error("Property predicate returned false") };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

/**
 * Run a synchronous property check without throwing. Returns full pass/fail
 * diagnostics including the initial and shrunk minimal counterexample.
 */
export function checkProperty<T>(
  name: string,
  arbitrary: Arbitrary<T>,
  predicate: (value: T) => boolean | void,
  options: PropertyOptions = {},
): PropertyResult<T> {
  const trials = getDefaultTrials(options.trials);
  const seed = resolveSeed(name, options.seed);
  const maxShrinkSteps = options.maxShrinkSteps ?? 400;
  const rng = createPRNG(seed);

  for (let trial = 0; trial < trials; trial += 1) {
    const tree = arbitrary.generate(rng);
    const outcome = runPredicateSync(predicate, tree.value);
    if (!outcome.ok) {
      let currentTree = tree;
      let currentError = outcome.error;
      let shrinkSteps = 0;

      while (shrinkSteps < maxShrinkSteps) {
        let improved = false;
        for (const candidate of currentTree.shrink()) {
          shrinkSteps += 1;
          const candidateOutcome = runPredicateSync(predicate, candidate.value);
          if (!candidateOutcome.ok) {
            currentTree = candidate;
            currentError = candidateOutcome.error;
            improved = true;
            break;
          }
          if (shrinkSteps >= maxShrinkSteps) break;
        }
        if (!improved) break;
      }

      return {
        passed: false,
        name,
        seed,
        trials,
        failedTrial: trial,
        shrinkSteps,
        initialCounterexample: tree.value,
        shrunkCounterexample: currentTree.value,
        error: currentError,
      };
    }
  }

  return { passed: true, name, seed, trials };
}

/**
 * Run an async property check without throwing.
 */
export async function checkAsyncProperty<T>(
  name: string,
  arbitrary: Arbitrary<T>,
  predicate: (value: T) => boolean | void | Promise<boolean | void>,
  options: PropertyOptions = {},
): Promise<PropertyResult<T>> {
  const trials = getDefaultTrials(options.trials);
  const seed = resolveSeed(name, options.seed);
  const maxShrinkSteps = options.maxShrinkSteps ?? 250;
  const rng = createPRNG(seed);

  for (let trial = 0; trial < trials; trial += 1) {
    const tree = arbitrary.generate(rng);
    const outcome = await runPredicateAsync(predicate, tree.value);
    if (!outcome.ok) {
      let currentTree = tree;
      let currentError = outcome.error;
      let shrinkSteps = 0;

      while (shrinkSteps < maxShrinkSteps) {
        let improved = false;
        for (const candidate of currentTree.shrink()) {
          shrinkSteps += 1;
          const candidateOutcome = await runPredicateAsync(predicate, candidate.value);
          if (!candidateOutcome.ok) {
            currentTree = candidate;
            currentError = candidateOutcome.error;
            improved = true;
            break;
          }
          if (shrinkSteps >= maxShrinkSteps) break;
        }
        if (!improved) break;
      }

      return {
        passed: false,
        name,
        seed,
        trials,
        failedTrial: trial,
        shrinkSteps,
        initialCounterexample: tree.value,
        shrunkCounterexample: currentTree.value,
        error: currentError,
      };
    }
  }

  return { passed: true, name, seed, trials };
}

function buildFailureError<T>(result: PropertyFailResult<T>): Error {
  const causeMsg =
    result.error instanceof Error ? result.error.message : String(result.error);
  return new Error(
    [
      `PBT property failed: "${result.name}"`,
      `  Seed: ${result.seed} (replay with PBT_SEED=${result.seed})`,
      `  Failed at trial: ${result.failedTrial + 1}/${result.trials}`,
      `  Shrink steps: ${result.shrinkSteps}`,
      `  Minimal shrunk counterexample: ${formatCounterexample(result.shrunkCounterexample)}`,
      `  Initial counterexample: ${formatCounterexample(result.initialCounterexample)}`,
      `  Error: ${causeMsg}`,
    ].join("\n"),
  );
}

/** Assert a synchronous property holds across all randomized trials. */
export function assertProperty<T>(
  name: string,
  arbitrary: Arbitrary<T>,
  predicate: (value: T) => boolean | void,
  options: PropertyOptions = {},
): PropertyPassResult {
  const result = checkProperty(name, arbitrary, predicate, options);
  if (!result.passed) {
    throw buildFailureError(result);
  }
  return result;
}

/** Assert an async property holds across all randomized trials. */
export async function assertAsyncProperty<T>(
  name: string,
  arbitrary: Arbitrary<T>,
  predicate: (value: T) => boolean | void | Promise<boolean | void>,
  options: PropertyOptions = {},
): Promise<PropertyPassResult> {
  const result = await checkAsyncProperty(name, arbitrary, predicate, options);
  if (!result.passed) {
    throw buildFailureError(result);
  }
  return result;
}
