import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Permanent guard: mcp/src production modules must stay a DAG.
 * Type-only imports are not runtime edges. Cyclic SCCs fail the test.
 */

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src");

function walkSources(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSources(full, out);
      continue;
    }
    if (!entry.name.endsWith(".ts")) continue;
    if (entry.name.endsWith(".test.ts") || entry.name.endsWith(".spec.ts") || entry.name.endsWith(".d.ts")) {
      continue;
    }
    out.push(full);
  }
  return out;
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1");
}

function splitTopLevel(value: string): string[] {
  const parts: string[] = [];
  let current = "";
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (quote) {
      if (ch === quote && value[i - 1] !== "\\") quote = null;
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "{" || ch === "(" || ch === "<") depth += 1;
    else if (ch === "}" || ch === ")" || ch === ">") depth = Math.max(0, depth - 1);
    if (ch === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current);
  return parts;
}

function resolveSpecifier(fromFile: string, spec: string): string | null {
  let base = path.resolve(path.dirname(fromFile), spec);
  if (base.endsWith(".js")) base = base.slice(0, -3);
  const candidates = [`${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function statements(source: string): string[] {
  const found: string[] = [];
  const re = /(^|\n)\s*((?:import|export)\b[\s\S]*?;)/g;
  for (const match of source.matchAll(re)) found.push(match[2]);
  return found;
}

function classify(statement: string): { spec: string; runtime: boolean } | null {
  const match =
    statement.match(/from\s+['"](\.[^'"]+)['"]/) ||
    statement.match(/import\s+['"](\.[^'"]+)['"]/);
  if (!match) return null;
  let runtime = true;
  if (/^(import|export)\s+type\b/.test(statement)) runtime = false;
  else {
    const brace = statement.match(/\{([\s\S]*)\}/);
    if (brace) {
      const bits = splitTopLevel(brace[1]).map((part) => part.trim()).filter(Boolean);
      if (bits.length > 0 && bits.every((part) => /^type\b/.test(part))) runtime = false;
    }
  }
  if (/^import\s+['"]/.test(statement)) runtime = true;
  return { spec: match[1], runtime };
}

function tarjan(graph: Map<string, Set<string>>): string[][] {
  let index = 0;
  const stack: string[] = [];
  const onStack = new Set<string>();
  const indexes = new Map<string, number>();
  const lows = new Map<string, number>();
  const sccs: string[][] = [];

  const strong = (node: string): void => {
    indexes.set(node, index);
    lows.set(node, index);
    index += 1;
    stack.push(node);
    onStack.add(node);
    for (const next of graph.get(node) ?? []) {
      if (!graph.has(next)) continue;
      if (!indexes.has(next)) {
        strong(next);
        lows.set(node, Math.min(lows.get(node) ?? 0, lows.get(next) ?? 0));
      } else if (onStack.has(next)) {
        lows.set(node, Math.min(lows.get(node) ?? 0, indexes.get(next) ?? 0));
      }
    }
    if (lows.get(node) === indexes.get(node)) {
      const component: string[] = [];
      let cursor: string | undefined;
      do {
        cursor = stack.pop();
        if (!cursor) break;
        onStack.delete(cursor);
        component.push(cursor);
      } while (cursor !== node);
      const selfLoop = component.length === 1 && (graph.get(node)?.has(node) ?? false);
      if (component.length > 1 || selfLoop) sccs.push(component);
    }
  };

  for (const node of graph.keys()) {
    if (!indexes.has(node)) strong(node);
  }
  return sccs;
}

function rel(file: string): string {
  return path.relative(SRC_ROOT, file).split(path.sep).join("/");
}

function buildGraphs(): { runtimeCycles: string[][]; typeCycles: string[][]; unclassified: string[] } {
  const files = walkSources(SRC_ROOT);
  const fileSet = new Set(files);
  const runtime = new Map<string, Set<string>>(files.map((file) => [file, new Set()]));
  const all = new Map<string, Set<string>>(files.map((file) => [file, new Set()]));
  const unclassified: string[] = [];

  for (const file of files) {
    const source = stripComments(fs.readFileSync(file, "utf8"));
    const relativeSpecs = [
      ...(source.match(/from\s+['"]\.[^'"]+['"]/g) ?? []),
      ...(source.match(/(^|\n)\s*import\s+['"]\.[^'"]+['"]/g) ?? []),
    ];
    const parsed = statements(source)
      .map(classify)
      .filter((edge): edge is { spec: string; runtime: boolean } => edge !== null);
    if (parsed.length !== relativeSpecs.length) {
      unclassified.push(`${rel(file)} parsed ${parsed.length} of ${relativeSpecs.length}`);
    }
    for (const edge of parsed) {
      const target = resolveSpecifier(file, edge.spec);
      if (!target || !fileSet.has(target)) continue;
      all.get(file)?.add(target);
      if (edge.runtime) runtime.get(file)?.add(target);
    }
  }

  const format = (components: string[][]) =>
    components.map((component) => component.map(rel).sort().join(" -> "));

  return {
    runtimeCycles: format(tarjan(runtime)),
    typeCycles: format(tarjan(all)),
    unclassified,
  };
}

describe("mcp/src import graph", () => {
  it("has zero runtime circular dependencies", () => {
    const { runtimeCycles, unclassified } = buildGraphs();
    expect(unclassified, unclassified.join("\n")).toEqual([]);
    expect(runtimeCycles, runtimeCycles.join("\n")).toEqual([]);
  });

  it("has zero type-only circular dependencies", () => {
    const { typeCycles } = buildGraphs();
    expect(typeCycles, typeCycles.join("\n")).toEqual([]);
  });
});
