/**
 * The run's web tools share one picture store, so a turn's budget of fetched
 * pictures is one budget across web_search and web_fetch: the wiring in
 * `createPlayerOneTools`, driven for real with only the two web tool factories
 * recorded.
 */
import { describe, expect, it, vi } from "vitest";

const seen = vi.hoisted(() => ({ search: [] as unknown[], fetch: [] as unknown[] }));

vi.mock("./tools/web-tools.js", () => ({
  createWebSearchTool: (options: { pictures?: unknown }) => {
    seen.search.push(options.pictures);
    return null;
  },
  createWebFetchTool: (options: { pictures?: unknown }) => {
    seen.fetch.push(options.pictures);
    return null;
  },
}));

vi.mock("../plugins/tools.js", () => ({
  resolvePluginTools: () => [],
  getPluginToolMeta: () => undefined,
}));

const { createPlayerOneTools } = await import("./player-one-tools.js");

describe("createPlayerOneTools and the picture store", () => {
  it("hands web_search and web_fetch the same store, and a new one to each run", () => {
    createPlayerOneTools({ config: {} });
    createPlayerOneTools({ config: {} });
    expect(seen.search).toHaveLength(2);
    expect(seen.fetch).toHaveLength(2);
    expect(seen.search[0]).toBeDefined();
    expect(seen.search[0]).toBe(seen.fetch[0]);
    expect(seen.search[1]).toBe(seen.fetch[1]);
    expect(seen.search[1]).not.toBe(seen.search[0]);
  });
});
