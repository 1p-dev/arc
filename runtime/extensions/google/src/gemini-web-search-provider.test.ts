import { afterEach, describe, expect, it, vi } from "vitest";
import { installWireFetch, restoreWireFetch, wireHeaders } from "../../../test/helpers/extensions/web-search-wire.js";
import { realCatalogue } from "../../../test/helpers/models.js";
import { __testing, createGeminiWebSearchProvider } from "./gemini-web-search-provider.js";

// The fetch guard resolves a host before it fetches: every host is public here.
vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  return { ...actual, lookup: async () => [{ address: "93.184.216.34", family: 4 }] };
});

// Inert fixture values, never real keys.
const CONNECTION_KEY = "fixture-google-connection-key"; // secret-scan-ok: inert fixture
const GROUNDED_ANSWER = {
  candidates: [{ content: { parts: [{ text: "ok" }] }, groundingMetadata: { groundingChunks: [] } }],
};

function geminiTool() {
  const tool = createGeminiWebSearchProvider().createTool({
    config: {},
    // Retired settings a stale config may still carry: never read.
    searchConfig: { gemini: { apiKey: "fixture-gemini-config-key", baseUrl: "https://config-endpoint.example.test" } }, // secret-scan-ok: inert fixture
  });
  if (!tool) {
    throw new Error("the Gemini provider made no tool");
  }
  return tool;
}

describe("gemini web search runs on the Google connection", () => {
  afterEach(() => {
    restoreWireFetch();
    vi.unstubAllEnvs();
  });

  it("declares the Google connection", () => {
    expect(createGeminiWebSearchProvider().connection).toBe("google");
  });

  it("calls generateContent with the connection's key in x-goog-api-key, never GEMINI_API_KEY or a config key", async () => {
    vi.stubEnv("GEMINI_API_KEY", "fixture-gemini-environment-key"); // secret-scan-ok: inert fixture
    const calls = installWireFetch(GROUNDED_ANSWER);
    await geminiTool().execute({ query: "gemini connection key" }, { apiKey: CONNECTION_KEY }); // secret-scan-ok: inert fixture or the connection's key passed on

    const model = __testing.resolveGeminiModel();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`);
    expect(wireHeaders(calls[0])["x-goog-api-key"]).toBe(CONNECTION_KEY);
  });

  it("honours the connection's store-row endpoint, trailing slashes taken off", async () => {
    const calls = installWireFetch(GROUNDED_ANSWER);
    await geminiTool().execute(
      { query: "gemini store row" },
      { apiKey: CONNECTION_KEY, baseUrl: "https://gemini-proxy.example.test/v1beta//" }, // secret-scan-ok: inert fixture or the connection's key passed on
    );
    expect(calls[0]?.url.startsWith("https://gemini-proxy.example.test/v1beta/models/")).toBe(true);
  });
});

describe("gemini web search model", () => {
  it("falls back to the catalogue's Google row for web search when unset or blank", () => {
    const tagged = realCatalogue.where(
      "a google row that is the web-search default",
      (row) => row.provider === "google" && (row.defaultFor ?? []).includes("web-search"),
    );
    expect(__testing.resolveGeminiModel()).toBe(tagged.id);
    expect(__testing.resolveGeminiModel({ model: "  " })).toBe(tagged.id);
    // A configured model is sent as the catalogue's current id for it.
    const superseded = realCatalogue.superseded("google");
    expect(__testing.resolveGeminiModel({ model: superseded.id })).toBe(superseded.successor.id);
    expect(__testing.resolveGeminiModel({ model: "operator-own-gemini" })).toBe("operator-own-gemini");
  });
});
