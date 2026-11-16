import { afterEach, describe, expect, it, vi } from "vitest";
import {
  installWireFetch,
  restoreWireFetch,
  wireBody,
  wireHeaders,
} from "../../../test/helpers/extensions/web-search-wire.js";
import { __testing, createPerplexityWebSearchProvider } from "./perplexity-web-search-provider.js";

// The fetch guard resolves a host before it fetches: every host is public here.
vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  return { ...actual, lookup: async () => [{ address: "93.184.216.34", family: 4 }] };
});

// Inert fixture values, never real keys.
const CONNECTION_KEY = "fixture-perplexity-connection-key"; // secret-scan-ok: inert fixture
/** The Perplexity connection as the seam hands it: the registry's endpoint, the chat API's /v1. */
const CONNECTION = { apiKey: CONNECTION_KEY, baseUrl: "https://api.perplexity.ai/v1" }; // secret-scan-ok: inert fixture or the connection's key passed on

function perplexityTool() {
  const tool = createPerplexityWebSearchProvider().createTool({
    config: {},
    // Retired settings a stale config may still carry: never read.
    searchConfig: {
      perplexity: {
        apiKey: "fixture-pplx-config-key", // secret-scan-ok: inert fixture or the connection's key passed on
        baseUrl: "https://openrouter.ai/api/v1",
        model: "perplexity/sonar",
      }, // secret-scan-ok: inert fixture
    },
  });
  if (!tool) {
    throw new Error("the Perplexity provider made no tool");
  }
  return tool;
}

describe("perplexity web search runs on the Perplexity connection's Search API only", () => {
  afterEach(() => {
    restoreWireFetch();
    vi.unstubAllEnvs();
  });

  it("declares the Perplexity connection", () => {
    expect(createPerplexityWebSearchProvider().connection).toBe("perplexity");
  });

  it("POSTs the connection host's /search with the connection's key, never PERPLEXITY_API_KEY, OPENROUTER_API_KEY or a config key", async () => {
    vi.stubEnv("PERPLEXITY_API_KEY", "fixture-pplx-environment-key"); // secret-scan-ok: inert fixture
    vi.stubEnv("OPENROUTER_API_KEY", "fixture-openrouter-environment-key"); // secret-scan-ok: inert fixture
    const calls = installWireFetch({ results: [{ title: "T", url: "https://example.com", snippet: "S" }] });
    const payload = await perplexityTool().execute({ query: "perplexity connection key", country: "DE" }, CONNECTION);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://api.perplexity.ai/search");
    expect(wireHeaders(calls[0]).authorization).toBe(`Bearer ${CONNECTION_KEY}`);
    expect(wireBody(calls[0])).toMatchObject({ query: "perplexity connection key", country: "DE" });
    expect(wireBody(calls[0])).not.toHaveProperty("model");
    expect(payload).toMatchObject({ provider: "perplexity", count: 1 });
  });

  it("honours the connection's store-row endpoint, trailing slashes and /v1 taken off", async () => {
    const calls = installWireFetch({ results: [] });
    await perplexityTool().execute(
      { query: "perplexity store row" },
      { apiKey: CONNECTION_KEY, baseUrl: "https://pplx-proxy.example.test/v1//" }, // secret-scan-ok: inert fixture or the connection's key passed on
    );
    expect(calls[0]?.url).toBe("https://pplx-proxy.example.test/search");
  });

  it("never routes by the key's prefix: an OpenRouter-shaped key on the connection still goes to Perplexity", async () => {
    const calls = installWireFetch({ results: [] });
    await perplexityTool().execute({ query: "perplexity sk-or key" }, { ...CONNECTION, apiKey: "sk-or-v1-fixture" }); // secret-scan-ok: inert fixture
    expect(calls[0]?.url).toBe("https://api.perplexity.ai/search");
  });

  it("validates filters before any call", async () => {
    const calls = installWireFetch({ results: [] });
    const result = await perplexityTool().execute(
      { query: "x", freshness: "day", date_after: "2026-01-01" },
      CONNECTION,
    );
    expect(result).toMatchObject({ error: "conflicting_time_filters" });
    expect(calls).toHaveLength(0);
  });

  it("builds the Search API endpoint from the connection alone", () => {
    expect(__testing.perplexitySearchEndpoint({ apiKey: CONNECTION_KEY })).toBe("https://api.perplexity.ai/search"); // secret-scan-ok: inert fixture or the connection's key passed on
  });
});
