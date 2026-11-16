import { beforeEach, describe, expect, it, vi } from "vitest";

const { runFirecrawlSearch } = vi.hoisted(() => ({
  runFirecrawlSearch: vi.fn(async (params: Record<string, unknown>) => params),
}));

vi.mock("./firecrawl-client.js", () => ({
  runFirecrawlSearch,
}));

describe("firecrawl web search provider", () => {
  beforeEach(() => {
    vi.resetModules();
    runFirecrawlSearch.mockReset();
    runFirecrawlSearch.mockImplementation(async (params: Record<string, unknown>) => params);
  });

  it("exposes selection metadata and enables the plugin in config", async () => {
    const { createFirecrawlWebSearchProvider } = await import("./firecrawl-search-provider.js");

    const provider = createFirecrawlWebSearchProvider();
    if (!provider.applySelectionConfig) {
      throw new Error("Expected applySelectionConfig to be defined");
    }
    const applied = provider.applySelectionConfig({});

    expect(provider.id).toBe("firecrawl");
    expect(provider.connection).toBe("firecrawl");
    expect(applied.plugins?.entries?.firecrawl?.enabled).toBe(true);
  });

  it("maps generic arguments into firecrawl search params, on the connection it is handed", async () => {
    const { createFirecrawlWebSearchProvider } = await import("./firecrawl-search-provider.js");
    const provider = createFirecrawlWebSearchProvider();
    const tool = provider.createTool({
      config: { test: true },
    } as never);
    if (!tool) {
      throw new Error("Expected tool definition");
    }

    const connection = { apiKey: "fixture-firecrawl-connection-key" }; // secret-scan-ok: inert fixture
    const result = await tool.execute({ query: "1p docs", count: 4 }, connection);

    expect(runFirecrawlSearch).toHaveBeenCalledWith({ connection, query: "1p docs", count: 4 });
    expect(result).toEqual({ connection, query: "1p docs", count: 4 });
  });
});
