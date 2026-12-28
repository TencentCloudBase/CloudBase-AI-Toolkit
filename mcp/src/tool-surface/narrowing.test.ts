import { beforeAll, describe, expect, it, vi } from "vitest";

const mockResolveEnvTypeNarrowedPlugins = vi.hoisted(() => vi.fn());

vi.mock("../utils/env-narrowing.js", () => ({
  ENV_TYPE_NARROWED_PLUGINS: ["mysql_database", "storage"],
  resolveEnvTypeNarrowedPlugins: mockResolveEnvTypeNarrowedPlugins,
}));

import { readToolSurface, type ToolSurface } from "./surface.js";

describe("tool surface narrowing by environment type", () => {
  let fullSurface: ToolSurface;

  beforeAll(async () => {
    fullSurface = await readToolSurface("zh");
  });

  it("removes exactly the four classic-only tools on PG", async () => {
    mockResolveEnvTypeNarrowedPlugins.mockResolvedValue(["mysql_database", "storage"]);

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

  it("keeps the full tool surface on classic environments", async () => {
    mockResolveEnvTypeNarrowedPlugins.mockResolvedValue([]);

    const narrowed = await readToolSurface("zh", { narrowByEnvType: true });

    expect(narrowed.tools.map((tool) => tool.name)).toEqual(
      fullSurface.tools.map((tool) => tool.name),
    );
  });
});
