import { afterEach, describe, expect, it, vi } from "vitest";
import {
  installWireFetch,
  restoreWireFetch,
  wireBody,
  wireHeaders,
} from "../../../test/helpers/extensions/web-search-wire.js";
import { __testing, createExaWebSearchProvider } from "./exa-web-search-provider.js";

// The fetch guard resolves a host before it fetches: every host is public here.
vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  return { ...actual, lookup: async () => [{ address: "93.184.216.34", family: 4 }] };
});

// Inert fixture values, never real keys.
const CONNECTION_KEY = "fixture-exa-connection-key"; // secret-scan-ok: inert fixture
const CONNECTION = { apiKey: CONNECTION_KEY }; // secret-scan-ok: inert fixture or the connection's key passed on

function exaTool() {
  const tool = createExaWebSearchProvider().createTool({
    config: {},
    // Retired settings a stale config may still carry: never read.
    searchConfig: { exa: { apiKey: "fixture-exa-config-key", baseUrl: "https://config-endpoint.example.test" } }, // secret-scan-ok: inert fixture
  });
  if (!tool) {
    throw new Error("Expected tool definition");
  }
  return tool;
}

describe("exa web search runs on the Exa connection", () => {
  afterEach(() => {
    restoreWireFetch();
    vi.unstubAllEnvs();
  });

  it("POSTs Exa's /search with the connection's key in x-api-key, never an environment or config key", async () => {
    vi.stubEnv("EXA_API_KEY", "fixture-exa-environment-key"); // secret-scan-ok: inert fixture
    const calls = installWireFetch({ results: [] });
    await exaTool().execute({ query: "exa connection key" }, CONNECTION);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://api.exa.ai/search");
    expect(wireHeaders(calls[0])["x-api-key"]).toBe(CONNECTION_KEY);
    expect(wireBody(calls[0]).query).toBe("exa connection key");
  });

  it("honours the connection's store-row endpoint, trailing slashes taken off", async () => {
    const calls = installWireFetch({ results: [] });
    await exaTool().execute(
      { query: "exa store row" },
      { apiKey: CONNECTION_KEY, baseUrl: "https://exa-proxy.example.test/exa///" }, // secret-scan-ok: inert fixture or the connection's key passed on
    );
    expect(calls[0]?.url).toBe("https://exa-proxy.example.test/exa/search");
  });
});

describe("exa web search provider", () => {
  it("exposes the expected metadata and selection wiring", () => {
    const provider = createExaWebSearchProvider();
    if (!provider.applySelectionConfig) {
      throw new Error("Expected applySelectionConfig to be defined");
    }
    const applied = provider.applySelectionConfig({});

    expect(provider.id).toBe("exa");
    expect(provider.connection).toBe("exa");
    expect(applied.plugins?.entries?.exa?.enabled).toBe(true);
  });

  it("normalizes Exa result descriptions from highlights before text", () => {
    expect(
      __testing.resolveExaDescription({
        highlights: ["first", "", "second"],
        text: "full text",
      }),
    ).toBe("first\nsecond");
    expect(__testing.resolveExaDescription({ text: "full text" })).toBe("full text");
  });

  it("handles month freshness without date overflow", () => {
    const iso = __testing.resolveFreshnessStartDate("month");
    expect(Number.isNaN(Date.parse(iso))).toBe(false);
  });

  it("accepts current Exa contents object options from the docs", () => {
    expect(
      __testing.parseExaContents({
        text: { maxCharacters: 1200 },
        highlights: {
          maxCharacters: 4000,
          query: "latest model launches",
          numSentences: 4,
          highlightsPerUrl: 2,
        },
        summary: { query: "launch details" },
      }),
    ).toEqual({
      value: {
        text: { maxCharacters: 1200 },
        highlights: {
          maxCharacters: 4000,
          query: "latest model launches",
          numSentences: 4,
          highlightsPerUrl: 2,
        },
        summary: { query: "launch details" },
      },
    });
  });

  it("rejects invalid Exa contents objects", () => {
    expect(
      __testing.parseExaContents({
        highlights: { numSentences: 0 },
      }),
    ).toMatchObject({
      error: "invalid_contents",
    });
  });

  it("exposes newer documented Exa search types and count limits", () => {
    const tool = exaTool();

    const parameters = tool.parameters as {
      properties?: {
        count?: { maximum?: number };
        type?: { enum?: string[] };
      };
    };

    expect(parameters.properties?.count?.maximum).toBe(100);
    expect(parameters.properties?.type?.enum).toEqual(["auto", "neural", "fast", "deep", "deep-reasoning", "instant"]);
    expect(__testing.resolveExaSearchCount(80, 10)).toBe(80);
    expect(__testing.resolveExaSearchCount(120, 10)).toBe(100);
  });

  it("returns validation errors for conflicting time filters", async () => {
    const result = await exaTool().execute(
      {
        query: "latest gpu news",
        freshness: "day",
        date_after: "2026-03-01",
      },
      CONNECTION,
    );

    expect(result).toMatchObject({
      error: "conflicting_time_filters",
    });
  });
});
