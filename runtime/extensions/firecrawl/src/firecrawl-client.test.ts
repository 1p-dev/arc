import { afterEach, describe, expect, it, vi } from "vitest";
import {
  installWireFetch,
  restoreWireFetch,
  wireBody,
  wireHeaders,
} from "../../../test/helpers/extensions/web-search-wire.js";
import { __testing, runFirecrawlScrape, runFirecrawlSearch } from "./firecrawl-client.js";

// The fetch guard resolves a host before it fetches: every host is public here.
vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  return { ...actual, lookup: async () => [{ address: "93.184.216.34", family: 4 }] };
});

// Inert fixture values, never real keys.
const CONNECTION_KEY = "fixture-firecrawl-connection-key"; // secret-scan-ok: inert fixture

describe("the Firecrawl client runs on the connection it is handed", () => {
  afterEach(() => {
    restoreWireFetch();
    vi.unstubAllEnvs();
  });

  it("searches Firecrawl's /v2/search with the connection's key, never FIRECRAWL_API_KEY or FIRECRAWL_BASE_URL", async () => {
    vi.stubEnv("FIRECRAWL_API_KEY", "fixture-firecrawl-environment-key"); // secret-scan-ok: inert fixture
    vi.stubEnv("FIRECRAWL_BASE_URL", "https://env-endpoint.example.test");
    const calls = installWireFetch({ success: true, data: [] });
    await runFirecrawlSearch({ connection: { apiKey: CONNECTION_KEY }, query: "firecrawl connection key" }); // secret-scan-ok: inert fixture or the connection's key passed on

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://api.firecrawl.dev/v2/search");
    expect(wireHeaders(calls[0]).authorization).toBe(`Bearer ${CONNECTION_KEY}`);
    expect(wireBody(calls[0]).query).toBe("firecrawl connection key");
  });

  it("scrapes at /v2/scrape on the connection's store-row endpoint, a proxy prefix kept and trailing slashes taken off", async () => {
    const calls = installWireFetch({ success: true, data: { markdown: "# Page" } });
    await runFirecrawlScrape({
      connection: { apiKey: CONNECTION_KEY, baseUrl: "https://fc-proxy.example.test/firecrawl//" }, // secret-scan-ok: inert fixture or the connection's key passed on
      url: "https://example.com/page",
      extractMode: "markdown",
    });

    expect(calls[0]?.url).toBe("https://fc-proxy.example.test/firecrawl/v2/scrape");
    expect(wireHeaders(calls[0]).authorization).toBe(`Bearer ${CONNECTION_KEY}`);
    expect(wireBody(calls[0])).toMatchObject({ url: "https://example.com/page", onlyMainContent: true });
  });
});

describe("firecrawl client helpers", () => {
  it("normalizes mixed search payload shapes into search items", () => {
    expect(
      __testing.resolveSearchItems({
        data: {
          results: [
            {
              sourceURL: "https://www.example.com/post",
              snippet: "Snippet text",
              markdown: "# Title\nBody",
              metadata: {
                title: "Example title",
                publishedDate: "2026-03-22",
              },
            },
            {
              url: "",
            },
          ],
        },
      }),
    ).toEqual([
      {
        title: "Example title",
        url: "https://www.example.com/post",
        description: "Snippet text",
        content: "# Title\nBody",
        published: "2026-03-22",
        siteName: "example.com",
      },
    ]);
  });

  it("parses scrape payloads, extracts text, and marks truncation", () => {
    const result = __testing.parseFirecrawlScrapePayload({
      payload: {
        data: {
          markdown: "# Hello\n\nThis is a long body for scraping.",
          metadata: {
            title: "Example page",
            sourceURL: "https://docs.example.com/page",
            statusCode: 200,
          },
        },
        warning: "cached result",
      },
      url: "https://docs.example.com/page",
      extractMode: "text",
      maxChars: 12,
    });

    expect(result.finalUrl).toBe("https://docs.example.com/page");
    expect(result.status).toBe(200);
    expect(result.extractMode).toBe("text");
    expect(result.truncated).toBe(true);
    expect(result.rawLength).toBeGreaterThan(12);
    expect(String(result.text)).toContain("Hello");
    expect(String(result.title)).toContain("Example page");
    expect(String(result.warning)).toContain("cached result");
  });

  it("throws when scrape payload has no usable content", () => {
    expect(() =>
      __testing.parseFirecrawlScrapePayload({
        payload: {
          data: {},
        },
        url: "https://docs.example.com/page",
        extractMode: "markdown",
        maxChars: 100,
      }),
    ).toThrow("Firecrawl scrape returned no content.");
  });
});
