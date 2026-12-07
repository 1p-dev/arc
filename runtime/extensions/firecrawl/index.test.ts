import { describe, expect, it, vi } from "vitest";
import plugin from "./index.js";
import { __testing as firecrawlClientTesting } from "./src/firecrawl-client.js";

const { providerAccessStatus } = vi.hoisted(() => ({ providerAccessStatus: vi.fn() }));

vi.mock("player-one/plugin-sdk/provider-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("player-one/plugin-sdk/provider-auth")>()),
  providerAccessStatus,
}));

type ToolFactory = (ctx: { config?: unknown }) => Array<{ name: string }> | null;

describe("firecrawl plugin registration", () => {
  it("registers its search provider on the Firecrawl connection, and shows its tools only while Firecrawl can serve", () => {
    const webSearchProviders: Array<Record<string, unknown>> = [];
    const tools: Array<{ factory: ToolFactory; names?: string[] }> = [];
    plugin.register({
      registerWebSearchProvider(provider: Record<string, unknown>) {
        webSearchProviders.push(provider);
      },
      registerTool(factory: ToolFactory, opts?: { names?: string[] }) {
        tools.push({ factory, names: opts?.names });
      },
      config: {},
    } as never);

    expect(webSearchProviders[0]).toMatchObject({ id: "firecrawl", connection: "firecrawl", autoDetectOrder: 60 });
    expect(tools).toHaveLength(1);
    expect(tools[0]?.names).toEqual(["firecrawl_search", "firecrawl_scrape"]);

    providerAccessStatus.mockReturnValue({ ok: false, provider: "firecrawl", reason: "switched-off" });
    expect(tools[0]?.factory({ config: {} })).toBeNull();
    providerAccessStatus.mockReturnValue({ ok: true, provider: "firecrawl", profileId: "firecrawl:default" });
    expect(tools[0]?.factory({ config: {} })?.map((tool) => tool.name)).toEqual([
      "firecrawl_search",
      "firecrawl_scrape",
    ]);
    expect(providerAccessStatus).toHaveBeenCalledWith({ provider: "firecrawl", cfg: {} });
  });
});

describe("firecrawl plugin", () => {
  it("parses scrape payloads into wrapped external-content results", () => {
    const result = firecrawlClientTesting.parseFirecrawlScrapePayload({
      payload: {
        success: true,
        data: {
          markdown: "# Hello\n\nWorld",
          metadata: {
            title: "Example page",
            sourceURL: "https://example.com/final",
            statusCode: 200,
          },
        },
      },
      url: "https://example.com/start",
      extractMode: "text",
      maxChars: 1000,
    });

    expect(result.finalUrl).toBe("https://example.com/final");
    expect(result.status).toBe(200);
    expect(result.extractor).toBe("firecrawl");
    expect(String(result.text)).toContain("Hello");
    expect(String(result.text)).toContain("World");
    expect(result.truncated).toBe(false);
  });

  it("extracts search items from flexible Firecrawl payload shapes", () => {
    const items = firecrawlClientTesting.resolveSearchItems({
      success: true,
      data: [
        {
          title: "Docs",
          url: "https://docs.example.com/path",
          description: "Reference docs",
          markdown: "Body",
        },
      ],
    });

    expect(items).toEqual([
      {
        title: "Docs",
        url: "https://docs.example.com/path",
        description: "Reference docs",
        content: "Body",
        published: undefined,
        siteName: "docs.example.com",
      },
    ]);
  });

  it("extracts search items from Firecrawl v2 data.web payloads", () => {
    const items = firecrawlClientTesting.resolveSearchItems({
      success: true,
      data: {
        web: [
          {
            title: "API Platform - OpenAI",
            url: "https://openai.com/api/",
            description: "Build on the OpenAI API platform.",
            markdown: "# API Platform",
            position: 1,
          },
        ],
      },
    });

    expect(items).toEqual([
      {
        title: "API Platform - OpenAI",
        url: "https://openai.com/api/",
        description: "Build on the OpenAI API platform.",
        content: "# API Platform",
        published: undefined,
        siteName: "openai.com",
      },
    ]);
  });

  it("keeps the tools listed while its accounts are only refused for this turn, so a call names the account (T-1207)", () => {
    const tools: Array<{ factory: ToolFactory }> = [];
    plugin.register({
      registerWebSearchProvider() {},
      registerTool(factory: ToolFactory) {
        tools.push({ factory });
      },
      config: {},
    } as never);
    const factory = tools[0]?.factory;
    for (const reason of ["not-for-others", "not-for-unattended"] as const) {
      providerAccessStatus.mockReturnValue({ ok: false, provider: "firecrawl", reason, profileId: "firecrawl:work" });
      expect(factory?.({ config: {} })?.map((tool) => tool.name)).toEqual(["firecrawl_search", "firecrawl_scrape"]);
    }
    providerAccessStatus.mockReturnValue({ ok: false, provider: "firecrawl", reason: "switched-off" });
    expect(factory?.({ config: {} })).toBeNull();
  });
});
