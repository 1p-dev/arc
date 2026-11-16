import { afterEach, describe, expect, it, vi } from "vitest";
import {
  installWireFetch,
  restoreWireFetch,
  wireBody,
  wireHeaders,
} from "../../../test/helpers/extensions/web-search-wire.js";
import { runTavilyExtract, runTavilySearch } from "./tavily-client.js";

// The fetch guard resolves a host before it fetches: every host is public here.
vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  return { ...actual, lookup: async () => [{ address: "93.184.216.34", family: 4 }] };
});

// Inert fixture values, never real keys.
const CONNECTION_KEY = "fixture-tavily-connection-key"; // secret-scan-ok: inert fixture

describe("the Tavily client runs on the connection it is handed", () => {
  afterEach(() => {
    restoreWireFetch();
    vi.unstubAllEnvs();
  });

  it("searches Tavily's /search with the connection's key, never TAVILY_API_KEY or TAVILY_BASE_URL", async () => {
    vi.stubEnv("TAVILY_API_KEY", "fixture-tavily-environment-key"); // secret-scan-ok: inert fixture
    vi.stubEnv("TAVILY_BASE_URL", "https://env-endpoint.example.test");
    const calls = installWireFetch({ results: [] });
    await runTavilySearch({ connection: { apiKey: CONNECTION_KEY }, query: "tavily connection key" }); // secret-scan-ok: inert fixture or the connection's key passed on

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://api.tavily.com/search");
    expect(wireHeaders(calls[0]).authorization).toBe(`Bearer ${CONNECTION_KEY}`);
    expect(wireBody(calls[0]).query).toBe("tavily connection key");
  });

  it("extracts at Tavily's /extract on the connection's store-row endpoint, a proxy prefix kept and trailing slashes taken off", async () => {
    const calls = installWireFetch({ results: [] });
    await runTavilyExtract({
      connection: { apiKey: CONNECTION_KEY, baseUrl: "https://proxy.example.test/api/tavily//" }, // secret-scan-ok: inert fixture or the connection's key passed on
      urls: ["https://example.com/page"],
    });

    expect(calls[0]?.url).toBe("https://proxy.example.test/api/tavily/extract");
    expect(wireHeaders(calls[0]).authorization).toBe(`Bearer ${CONNECTION_KEY}`);
  });
});
