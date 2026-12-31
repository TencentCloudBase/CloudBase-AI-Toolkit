import { beforeAll, describe, expect, it, vi } from "vitest";

const mockResolveEnvTypeNarrowedPlugins = vi.hoisted(() => vi.fn());

vi.mock("../utils/env-narrowing.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/env-narrowing.js")>();
  return { ...actual, resolveEnvTypeNarrowedPlugins: mockResolveEnvTypeNarrowedPlugins };
});

import { ENV_TYPE_NARROWED_PLUGINS } from "../utils/env-narrowing.js";
import { readToolSurface, type ToolSurface } from "./surface.js";

describe("tool surface narrowing by environment type", () => {
  let fullSurface: ToolSurface;

  beforeAll(async () => {
    fullSurface = await readToolSurface("zh");
  });

  it("removes exactly the four classic-only tools on PG", async () => {
    mockResolveEnvTypeNarrowedPlugins.mockResolvedValue([...ENV_TYPE_NARROWED_PLUGINS]);

    const narrowed = await readToolSurface("zh", { narrowByEnvType: true });
    const narrowedNames = new Set(narrowed.tools.map((tool) => tool.name));
    const removed = fullSurface.tools
      .map((tool) => tool.name)
      .filter((name) => !narrowedNames.has(name))
      .sort();

    expect(removed).toEqual([
      "manageMysqlDatabase",
      "manageStorage",
      "queryMysqlDatabase",
      "queryStorage",
    ]);
  });

  it("keeps MySQL tools on PG when the environment also provisions a MySQL instance", async () => {
    // The resolver returns only `storage` for runtimeMode=postgresql + runtimeBackends.mysql=true
    // (covered end-to-end in mcp/src/server.test.ts); lock the surface mapping here.
    mockResolveEnvTypeNarrowedPlugins.mockResolvedValue(["storage"]);

    const narrowed = await readToolSurface("zh", { narrowByEnvType: true });
    const narrowedNames = new Set(narrowed.tools.map((tool) => tool.name));
    const removed = fullSurface.tools
      .map((tool) => tool.name)
      .filter((name) => !narrowedNames.has(name))
      .sort();

    expect(removed).toEqual(["manageStorage", "queryStorage"]);
  });

  it("keeps the full tool surface on classic environments", async () => {
    mockResolveEnvTypeNarrowedPlugins.mockResolvedValue([]);

    const narrowed = await readToolSurface("zh", { narrowByEnvType: true });

    expect(narrowed.tools.map((tool) => tool.name)).toEqual(
      fullSurface.tools.map((tool) => tool.name),
    );
  });
});
