import { beforeEach, describe, expect, it, vi } from "vitest";

const { runFirecrawlSearch, resolveWebToolConnection } = vi.hoisted(() => ({
  runFirecrawlSearch: vi.fn(async (params: Record<string, unknown>) => ({ ok: true, params })),
  resolveWebToolConnection: vi.fn(),
}));

vi.mock("./firecrawl-client.js", () => ({ runFirecrawlSearch }));
vi.mock("player-one/plugin-sdk/provider-web-search", async (importOriginal) => ({
  ...(await importOriginal<typeof import("player-one/plugin-sdk/provider-web-search")>()),
  resolveWebToolConnection,
}));

const CONNECTION = { apiKey: "fixture-firecrawl-connection-key" }; // secret-scan-ok: inert fixture

describe("firecrawl_search", () => {
  beforeEach(() => {
    vi.resetModules();
    runFirecrawlSearch.mockClear();
    resolveWebToolConnection.mockReset();
    resolveWebToolConnection.mockResolvedValue({ ok: true, connection: CONNECTION });
  });

  it("reads the Firecrawl connection when it runs and normalizes optional search parameters", async () => {
    const { createFirecrawlSearchTool } = await import("./firecrawl-search-tool.js");
    const tool = createFirecrawlSearchTool({ config: {} });

    await tool.execute("call-1", {
      query: "web search",
      count: 6,
      timeoutSeconds: 12,
      sources: ["web", "", "news"],
      categories: ["research", ""],
      scrapeResults: true,
    });

    expect(resolveWebToolConnection).toHaveBeenCalledWith({
      tool: "firecrawl_search",
      provider: "firecrawl",
      config: {},
      // Named by the agent: a web search account, asked for on purpose.
      use: { kind: "web-search", onPurpose: true, automatic: false },
    });
    expect(runFirecrawlSearch).toHaveBeenCalledWith({
      connection: CONNECTION,
      query: "web search",
      count: 6,
      timeoutSeconds: 12,
      sources: ["web", "news"],
      categories: ["research"],
      scrapeResults: true,
    });
  });

  it("answers with the connection's reason, and never calls Firecrawl, while Firecrawl is not connected", async () => {
    const refusal = { error: "provider_not_connected", provider: "firecrawl", reason: "not-connected", message: "x" };
    resolveWebToolConnection.mockResolvedValue({ ok: false, reason: "not-connected", result: refusal });
    const { createFirecrawlSearchTool } = await import("./firecrawl-search-tool.js");

    const result = await createFirecrawlSearchTool({ config: {} }).execute("call-2", { query: "not connected" });

    expect(runFirecrawlSearch).not.toHaveBeenCalled();
    expect(result.details).toEqual(refusal);
  });
});
