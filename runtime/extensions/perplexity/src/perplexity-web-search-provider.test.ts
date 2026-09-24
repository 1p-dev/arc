import { afterEach, describe, expect, it, vi } from "vitest";
import { installFixtureCatalogue, realCatalogue } from "../../../test/helpers/models.js";
import { __testing, createPerplexityWebSearchProvider } from "./perplexity-web-search-provider.js";

// The model a chat-completions search runs on is the catalogue's: OpenRouter's
// row marked for web search (Perplexity's Sonar), by role, never by id.
function sonar() {
  return realCatalogue.where("OpenRouter's web-search row", (row) =>
    Boolean(row.provider === "openrouter" && row.defaultFor?.includes("web-search")),
  );
}

describe("perplexity web search provider", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("infers provider routing from api key prefixes", () => {
    expect(__testing.inferPerplexityBaseUrlFromApiKey("pplx-abc")).toBe("direct");
    expect(__testing.inferPerplexityBaseUrlFromApiKey("sk-or-v1-abc")).toBe("openrouter");
    expect(__testing.inferPerplexityBaseUrlFromApiKey("unknown")).toBeUndefined();
  });

  it("resolves base url from auth source and request model by transport", () => {
    const model = sonar().id;
    const bare = model.slice(model.indexOf("/") + 1);
    expect(__testing.resolvePerplexityBaseUrl(undefined, "perplexity_env")).toBe("https://api.perplexity.ai");
    expect(__testing.resolvePerplexityBaseUrl(undefined, "openrouter_env")).toBe("https://openrouter.ai/api/v1");
    expect(__testing.resolvePerplexityRequestModel("https://api.perplexity.ai", model)).toBe(bare);
    expect(__testing.resolvePerplexityRequestModel("https://openrouter.ai/api/v1", model)).toBe(model);
  });

  it("chooses direct search_api transport only for direct base urls without legacy overrides", () => {
    expect(
      __testing.resolvePerplexityTransport({
        baseUrl: "https://api.perplexity.ai",
      }).transport,
    ).toBe("chat_completions");

    expect(
      __testing.resolvePerplexityTransport({
        apiKey: "pplx-secret",
      }).transport,
    ).toBe("search_api");
  });

  it("searches through chat completions on the catalogue's web-search row, and on a configured model when set", () => {
    expect(__testing.resolvePerplexityModel(undefined)).toBe(sonar().id);
    expect(__testing.resolvePerplexityModel({ model: "operator-own-sonar" })).toBe("operator-own-sonar");
  });

  it("refuses a chat-completions search, naming the setting, when the catalogue names no model", async () => {
    const restore = installFixtureCatalogue();
    try {
      expect(__testing.resolvePerplexityModel(undefined)).toBeUndefined();
      vi.stubEnv("PERPLEXITY_API_KEY", "");
      vi.stubEnv("OPENROUTER_API_KEY", "sk-or-v1-test"); // pragma: allowlist secret
      const tool = createPerplexityWebSearchProvider().createTool({ config: {}, searchConfig: {} } as never);
      const result = await tool?.execute({ query: "anything" });
      expect(result).toMatchObject({ error: "missing_perplexity_model" });
      expect(String((result as { message?: string }).message)).toContain("tools.web.search.perplexity.model");
    } finally {
      restore();
    }
  });
});
