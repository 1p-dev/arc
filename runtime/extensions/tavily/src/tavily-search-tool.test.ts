import { beforeEach, describe, expect, it, vi } from "vitest";

const { runTavilySearch, resolveWebToolConnection } = vi.hoisted(() => ({
  runTavilySearch: vi.fn(async (params: Record<string, unknown>) => ({ ok: true, params })),
  resolveWebToolConnection: vi.fn(),
}));

vi.mock("./tavily-client.js", () => ({ runTavilySearch }));
vi.mock("player-one/plugin-sdk/provider-web-search", async (importOriginal) => ({
  ...(await importOriginal<typeof import("player-one/plugin-sdk/provider-web-search")>()),
  resolveWebToolConnection,
}));

const CONNECTION = { apiKey: "fixture-tavily-connection-key" }; // secret-scan-ok: inert fixture
const CONFIG = { tools: { web: { search: { provider: "tavily" } } } };

describe("tavily_search", () => {
  beforeEach(() => {
    vi.resetModules();
    runTavilySearch.mockClear();
    resolveWebToolConnection.mockReset();
    resolveWebToolConnection.mockResolvedValue({ ok: true, connection: CONNECTION });
  });

  it("reads the Tavily connection when it runs and normalizes optional parameters before invoking Tavily", async () => {
    const { createTavilySearchTool } = await import("./tavily-search-tool.js");
    const tool = createTavilySearchTool({ config: CONFIG });

    const result = await tool.execute("call-1", {
      query: "best docs",
      search_depth: "advanced",
      topic: "news",
      max_results: 5,
      include_answer: true,
      time_range: "week",
      include_domains: ["docs.example.com", "", "example.com"],
      exclude_domains: ["bad.example", ""],
    });

    expect(resolveWebToolConnection).toHaveBeenCalledWith({
      tool: "tavily_search",
      provider: "tavily",
      config: CONFIG,
      // Named by the agent: a web search account, asked for on purpose.
      use: { kind: "web-search", onPurpose: true, automatic: false },
    });
    expect(runTavilySearch).toHaveBeenCalledWith({
      connection: CONNECTION,
      query: "best docs",
      searchDepth: "advanced",
      topic: "news",
      maxResults: 5,
      includeAnswer: true,
      timeRange: "week",
      includeDomains: ["docs.example.com", "example.com"],
      excludeDomains: ["bad.example"],
    });
    expect(result.content[0]).toMatchObject({ type: "text" });
  });

  it("drops empty domain arrays", async () => {
    const { createTavilySearchTool } = await import("./tavily-search-tool.js");
    const tool = createTavilySearchTool({ config: CONFIG });

    await tool.execute("call-2", { query: "simple", include_domains: [""], exclude_domains: [] });

    expect(runTavilySearch).toHaveBeenCalledWith(
      expect.objectContaining({
        query: "simple",
        includeAnswer: false,
        includeDomains: undefined,
        excludeDomains: undefined,
      }),
    );
  });

  it("answers with the connection's reason, and never calls Tavily, while Tavily is not connected", async () => {
    const refusal = { error: "provider_not_connected", provider: "tavily", reason: "not-connected", message: "x" };
    resolveWebToolConnection.mockResolvedValue({ ok: false, reason: "not-connected", result: refusal });
    const { createTavilySearchTool } = await import("./tavily-search-tool.js");

    const result = await createTavilySearchTool({ config: CONFIG }).execute("call-3", { query: "not connected" });

    expect(runTavilySearch).not.toHaveBeenCalled();
    expect(result.details).toEqual(refusal);
  });
});
