import { beforeEach, describe, expect, it, vi } from "vitest";

const { runTavilyExtract, resolveWebToolConnection } = vi.hoisted(() => ({
  runTavilyExtract: vi.fn(async (params: unknown) => ({ ok: true, params })),
  resolveWebToolConnection: vi.fn(),
}));

vi.mock("./tavily-client.js", () => ({ runTavilyExtract }));
vi.mock("player-one/plugin-sdk/provider-web-search", async (importOriginal) => ({
  ...(await importOriginal<typeof import("player-one/plugin-sdk/provider-web-search")>()),
  resolveWebToolConnection,
}));

const CONNECTION = { apiKey: "fixture-tavily-connection-key" }; // secret-scan-ok: inert fixture

let createTavilyExtractTool: typeof import("./tavily-extract-tool.js").createTavilyExtractTool;

describe("tavily_extract", () => {
  beforeEach(async () => {
    vi.resetModules();
    runTavilyExtract.mockClear();
    resolveWebToolConnection.mockReset();
    resolveWebToolConnection.mockResolvedValue({ ok: true, connection: CONNECTION });
    ({ createTavilyExtractTool } = await import("./tavily-extract-tool.js"));
  });

  it("rejects chunks_per_source without query", async () => {
    const tool = createTavilyExtractTool({ config: {} });

    await expect(tool.execute("id", { urls: ["https://example.com"], chunks_per_source: 2 })).rejects.toThrow(
      "tavily_extract requires query when chunks_per_source is set.",
    );
    expect(runTavilyExtract).not.toHaveBeenCalled();
  });

  it("forwards query-scoped chunking on the Tavily connection", async () => {
    const tool = createTavilyExtractTool({ config: {} });

    await tool.execute("id", { urls: ["https://example.com"], query: "pricing", chunks_per_source: 2 });

    // Named by the agent: a web search account, asked for on purpose.
    expect(resolveWebToolConnection).toHaveBeenCalledWith({
      tool: "tavily_extract",
      provider: "tavily",
      config: {},
      use: { kind: "web-search", onPurpose: true, automatic: false },
    });
    expect(runTavilyExtract).toHaveBeenCalledWith(
      expect.objectContaining({
        connection: CONNECTION,
        urls: ["https://example.com"],
        query: "pricing",
        chunksPerSource: 2,
      }),
    );
  });

  it("answers with the connection's reason, and never calls Tavily, while Tavily is switched off", async () => {
    const refusal = { error: "provider_switched_off", provider: "tavily", reason: "switched-off", message: "x" };
    resolveWebToolConnection.mockResolvedValue({ ok: false, reason: "switched-off", result: refusal });

    const result = await createTavilyExtractTool({ config: {} }).execute("id", { urls: ["https://example.com"] });

    expect(runTavilyExtract).not.toHaveBeenCalled();
    expect(result.details).toEqual(refusal);
  });
});
