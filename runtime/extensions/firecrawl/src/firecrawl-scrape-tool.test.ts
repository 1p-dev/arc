import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_FIRECRAWL_MAX_AGE_MS } from "./config.js";

const { runFirecrawlScrape, resolveWebToolConnection } = vi.hoisted(() => ({
  runFirecrawlScrape: vi.fn(async (params: Record<string, unknown>) => ({ ok: true, params })),
  resolveWebToolConnection: vi.fn(),
}));

vi.mock("./firecrawl-client.js", () => ({ runFirecrawlScrape }));
vi.mock("player-one/plugin-sdk/provider-web-search", async (importOriginal) => ({
  ...(await importOriginal<typeof import("player-one/plugin-sdk/provider-web-search")>()),
  resolveWebToolConnection,
}));

const CONNECTION = { apiKey: "fixture-firecrawl-connection-key" }; // secret-scan-ok: inert fixture

describe("firecrawl_scrape", () => {
  beforeEach(() => {
    vi.resetModules();
    runFirecrawlScrape.mockClear();
    resolveWebToolConnection.mockReset();
    resolveWebToolConnection.mockResolvedValue({ ok: true, connection: CONNECTION });
  });

  it("maps scrape params onto the Firecrawl connection and defaults extract mode to markdown", async () => {
    const { createFirecrawlScrapeTool } = await import("./firecrawl-scrape-tool.js");
    const tool = createFirecrawlScrapeTool({ config: {} });

    await tool.execute("call-1", {
      url: "https://docs.example.com",
      maxChars: 1500,
      onlyMainContent: false,
      maxAgeMs: 5000,
      proxy: "stealth",
      storeInCache: false,
      timeoutSeconds: 22,
    });

    expect(resolveWebToolConnection).toHaveBeenCalledWith({
      tool: "firecrawl_scrape",
      provider: "firecrawl",
      config: {},
      // Named by the agent: a web search account, asked for on purpose.
      use: { kind: "web-search", onPurpose: true, automatic: false },
    });
    expect(runFirecrawlScrape).toHaveBeenCalledWith({
      connection: CONNECTION,
      url: "https://docs.example.com",
      extractMode: "markdown",
      maxChars: 1500,
      onlyMainContent: false,
      maxAgeMs: 5000,
      proxy: "stealth",
      storeInCache: false,
      timeoutSeconds: 22,
    });
  });

  it("passes text mode through, ignores invalid proxy values, and takes the scrape settings from tools.web.fetch.firecrawl", async () => {
    const { createFirecrawlScrapeTool } = await import("./firecrawl-scrape-tool.js");
    const config = { tools: { web: { fetch: { firecrawl: { onlyMainContent: false, timeoutSeconds: 40 } } } } };
    const tool = createFirecrawlScrapeTool({ config });

    await tool.execute("call-2", { url: "https://docs.example.com", extractMode: "text", proxy: "invalid" });

    expect(runFirecrawlScrape).toHaveBeenCalledWith({
      connection: CONNECTION,
      url: "https://docs.example.com",
      extractMode: "text",
      maxChars: undefined,
      onlyMainContent: false,
      maxAgeMs: DEFAULT_FIRECRAWL_MAX_AGE_MS,
      proxy: undefined,
      storeInCache: undefined,
      timeoutSeconds: 40,
    });
  });

  it("answers with the connection's reason, and never calls Firecrawl, while Firecrawl needs an API key", async () => {
    const refusal = { error: "provider_needs_api_key", provider: "firecrawl", reason: "needs-api-key", message: "x" };
    resolveWebToolConnection.mockResolvedValue({ ok: false, reason: "needs-api-key", result: refusal });
    const { createFirecrawlScrapeTool } = await import("./firecrawl-scrape-tool.js");

    const result = await createFirecrawlScrapeTool({ config: {} }).execute("call-3", {
      url: "https://docs.example.com",
    });

    expect(runFirecrawlScrape).not.toHaveBeenCalled();
    expect(result.details).toEqual(refusal);
  });
});
