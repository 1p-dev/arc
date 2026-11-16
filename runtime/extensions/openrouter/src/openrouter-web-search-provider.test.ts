import { afterEach, describe, expect, it, vi } from "vitest";
import {
  installWireFetch,
  restoreWireFetch,
  wireBody,
  wireHeaders,
} from "../../../test/helpers/extensions/web-search-wire.js";
import { installFixtureCatalogue, realCatalogue } from "../../../test/helpers/models.js";
import { __testing, createOpenRouterWebSearchProvider } from "./openrouter-web-search-provider.js";

// The fetch guard resolves a host before it fetches: every host is public here.
vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  return { ...actual, lookup: async () => [{ address: "93.184.216.34", family: 4 }] };
});

// Inert fixture values, never real keys.
const CONNECTION_KEY = "fixture-openrouter-connection-key"; // secret-scan-ok: inert fixture
const CONNECTION = { apiKey: CONNECTION_KEY, baseUrl: "https://openrouter.ai/api/v1" }; // secret-scan-ok: inert fixture or the connection's key passed on
const ANSWER = { choices: [{ message: { content: "Sonar says hi" } }], citations: ["https://example.com/a"] };

// The model a search runs on is the catalogue's: OpenRouter's row marked for web search (Perplexity's Sonar).
const sonar = () =>
  realCatalogue.where("OpenRouter's web-search row", (row) =>
    Boolean(row.provider === "openrouter" && row.defaultFor?.includes("web-search")),
  );

function openrouterTool(pluginConfig?: Record<string, unknown>) {
  const tool = createOpenRouterWebSearchProvider().createTool({
    config: pluginConfig ? { plugins: { entries: { openrouter: { config: { webSearch: pluginConfig } } } } } : {},
    searchConfig: { provider: "openrouter" },
  });
  if (!tool) {
    throw new Error("the OpenRouter provider made no tool");
  }
  return tool;
}

describe("OpenRouter's own search runs on the OpenRouter connection", () => {
  afterEach(() => {
    restoreWireFetch();
    vi.unstubAllEnvs();
  });

  it("is OpenRouter's search row, on the OpenRouter connection, after Perplexity in auto-detect order", () => {
    const provider = createOpenRouterWebSearchProvider();
    expect(provider).toMatchObject({ id: "openrouter", connection: "openrouter", autoDetectOrder: 55 });
  });

  it("asks chat completions for the catalogue's web-search model with the connection's key, never OPENROUTER_API_KEY", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "fixture-openrouter-environment-key"); // secret-scan-ok: inert fixture
    const calls = installWireFetch(ANSWER);
    const payload = await openrouterTool().execute({ query: "openrouter sonar", freshness: "week" }, CONNECTION);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(wireHeaders(calls[0]).authorization).toBe(`Bearer ${CONNECTION_KEY}`);
    expect(wireBody(calls[0])).toMatchObject({
      model: sonar().id,
      messages: [{ role: "user", content: "openrouter sonar" }],
      search_recency_filter: "week",
    });
    expect(payload).toMatchObject({ provider: "openrouter", model: sonar().id, citations: ["https://example.com/a"] });
    expect(String(payload.content)).toContain("Sonar says hi");
  });

  it("honours the connection's store-row endpoint, trailing slashes taken off", async () => {
    const calls = installWireFetch(ANSWER);
    await openrouterTool().execute(
      { query: "openrouter store row" },
      { apiKey: CONNECTION_KEY, baseUrl: "https://or-proxy.example.test/api/v1//" }, // secret-scan-ok: inert fixture or the connection's key passed on
    );
    expect(calls[0]?.url).toBe("https://or-proxy.example.test/api/v1/chat/completions");
  });

  it("searches on a configured model, sent as the catalogue's current id for it", async () => {
    const calls = installWireFetch(ANSWER);
    await openrouterTool({ model: "operator-own-sonar" }).execute({ query: "openrouter own model" }, CONNECTION);
    expect(wireBody(calls[0]).model).toBe("operator-own-sonar");
  });

  it("answers, naming the setting, when the catalogue names no web-search model", async () => {
    const restore = installFixtureCatalogue();
    try {
      const calls = installWireFetch(ANSWER);
      const result = await openrouterTool().execute({ query: "no model" }, CONNECTION);
      expect(result).toMatchObject({ error: "missing_openrouter_search_model" });
      expect(String(result.message)).toContain("plugins.entries.openrouter.config.webSearch.model");
      expect(calls).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it("falls back to message annotations when top-level citations are missing", () => {
    expect(
      __testing.extractOpenRouterCitations({
        choices: [
          {
            message: {
              annotations: [
                { type: "url_citation", url_citation: { url: "https://example.com/one" } },
                { type: "url_citation", url: "https://example.com/two" },
                { type: "other", url: "https://example.com/ignored" },
                { type: "url_citation", url: "https://example.com/one" },
              ],
            },
          },
        ],
      }),
    ).toEqual(["https://example.com/one", "https://example.com/two"]);
  });
});
