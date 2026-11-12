import { describe, expect, it } from "vitest";
import { __testing as braveTesting } from "../../../extensions/brave/src/brave-web-search-provider.js";
import { __testing as moonshotTesting } from "../../../extensions/moonshot/src/kimi-web-search-provider.js";
import { __testing as perplexityTesting } from "../../../extensions/perplexity/web-search-provider.js";
import { __testing as xaiTesting } from "../../../extensions/xai/src/grok-web-search-provider.js";
import { realCatalogue } from "../../../test/helpers/models.js";
import { buildUnsupportedSearchFilterResponse, mergeScopedSearchConfig } from "../../plugin-sdk/provider-web-search.js";
const { perplexitySearchEndpoint, normalizeToIsoDate, isoToPerplexityDate } = perplexityTesting;
const { normalizeBraveLanguageParams, normalizeFreshness, resolveBraveMode, mapBraveLlmContextResults } = braveTesting;
const { resolveGrokModel, resolveGrokInlineCitations, extractGrokContent } = xaiTesting;

// A provider's web-search default is its catalogue row tagged for it, found by that fact.
const webSearchDefault = (provider: string) =>
  realCatalogue.where(
    `a ${provider} row that is the web-search default`,
    (row) => row.provider === provider && (row.defaultFor ?? []).includes("web-search"),
  );
const { resolveKimiMode, resolveKimiEndpoint, extractKimiCitations } = moonshotTesting;

// Perplexity search is the Search API on the Perplexity connection only: no key
// prefix routes it elsewhere, and an OpenRouter key never serves it.
describe("web_search perplexity Search API endpoint", () => {
  it("searches at the connection host's /search, the chat API's /v1 taken off", () => {
    expect(perplexitySearchEndpoint({ apiKey: "k", baseUrl: "https://api.perplexity.ai/v1" })).toBe(
      "https://api.perplexity.ai/search",
    );
    expect(perplexitySearchEndpoint({ apiKey: "k", baseUrl: "https://pplx-proxy.example.test/v1//" })).toBe(
      "https://pplx-proxy.example.test/search",
    );
    expect(perplexitySearchEndpoint({ apiKey: "k" })).toBe("https://api.perplexity.ai/search");
  });

  it("goes to the connection's host whatever the key looks like", () => {
    // An OpenRouter-shaped key on the Perplexity connection still goes to Perplexity.
    const connection = { apiKey: "sk-or-v1-fixture", baseUrl: "https://api.perplexity.ai/v1" }; // secret-scan-ok: inert fixture
    expect(perplexitySearchEndpoint(connection)).toBe("https://api.perplexity.ai/search");
  });
});

describe("web_search brave language param normalization", () => {
  it("normalizes and auto-corrects swapped Brave language params", () => {
    expect(normalizeBraveLanguageParams({ search_lang: "tr-TR", ui_lang: "tr" })).toEqual({
      search_lang: "tr",
      ui_lang: "tr-TR",
    });
    expect(normalizeBraveLanguageParams({ search_lang: "EN", ui_lang: "en-us" })).toEqual({
      search_lang: "en",
      ui_lang: "en-US",
    });
  });

  it("flags invalid Brave language formats", () => {
    expect(normalizeBraveLanguageParams({ search_lang: "en-US" })).toEqual({
      invalidField: "search_lang",
    });
    expect(normalizeBraveLanguageParams({ ui_lang: "en" })).toEqual({
      invalidField: "ui_lang",
    });
  });
});

describe("web_search freshness normalization", () => {
  it("accepts Brave shortcut values and maps for Perplexity", () => {
    expect(normalizeFreshness("pd", "brave")).toBe("pd");
    expect(normalizeFreshness("PW", "brave")).toBe("pw");
    expect(normalizeFreshness("pd", "perplexity")).toBe("day");
    expect(normalizeFreshness("pw", "perplexity")).toBe("week");
  });

  it("accepts Perplexity values and maps for Brave", () => {
    expect(normalizeFreshness("day", "perplexity")).toBe("day");
    expect(normalizeFreshness("week", "perplexity")).toBe("week");
    expect(normalizeFreshness("day", "brave")).toBe("pd");
    expect(normalizeFreshness("week", "brave")).toBe("pw");
  });

  it("accepts valid date ranges for Brave", () => {
    expect(normalizeFreshness("2024-01-01to2024-01-31", "brave")).toBe("2024-01-01to2024-01-31");
  });

  it("rejects invalid values", () => {
    expect(normalizeFreshness("yesterday", "brave")).toBeUndefined();
    expect(normalizeFreshness("yesterday", "perplexity")).toBeUndefined();
    expect(normalizeFreshness("2024-01-01to2024-01-31", "perplexity")).toBeUndefined();
  });

  it("rejects invalid date ranges for Brave", () => {
    expect(normalizeFreshness("2024-13-01to2024-01-31", "brave")).toBeUndefined();
    expect(normalizeFreshness("2024-02-30to2024-03-01", "brave")).toBeUndefined();
    expect(normalizeFreshness("2024-03-10to2024-03-01", "brave")).toBeUndefined();
  });
});

describe("web_search date normalization", () => {
  it("accepts ISO format", () => {
    expect(normalizeToIsoDate("2024-01-15")).toBe("2024-01-15");
    expect(normalizeToIsoDate("2025-12-31")).toBe("2025-12-31");
  });

  it("accepts Perplexity format and converts to ISO", () => {
    expect(normalizeToIsoDate("1/15/2024")).toBe("2024-01-15");
    expect(normalizeToIsoDate("12/31/2025")).toBe("2025-12-31");
  });

  it("rejects invalid formats", () => {
    expect(normalizeToIsoDate("01-15-2024")).toBeUndefined();
    expect(normalizeToIsoDate("2024/01/15")).toBeUndefined();
    expect(normalizeToIsoDate("invalid")).toBeUndefined();
  });

  it("converts ISO to Perplexity format", () => {
    expect(isoToPerplexityDate("2024-01-15")).toBe("1/15/2024");
    expect(isoToPerplexityDate("2025-12-31")).toBe("12/31/2025");
    expect(isoToPerplexityDate("2024-03-05")).toBe("3/5/2024");
  });

  it("rejects invalid ISO dates", () => {
    expect(isoToPerplexityDate("1/15/2024")).toBeUndefined();
    expect(isoToPerplexityDate("invalid")).toBeUndefined();
  });
});

describe("web_search unsupported filter response", () => {
  it("returns undefined when no unsupported filter is set", () => {
    expect(buildUnsupportedSearchFilterResponse({ query: "player one" }, "gemini")).toBeUndefined();
  });

  it("maps non-date filters to provider-specific unsupported errors", () => {
    expect(buildUnsupportedSearchFilterResponse({ country: "us" }, "grok")).toEqual({
      error: "unsupported_country",
      message:
        "country filtering is not supported by the grok provider. Only Brave and Perplexity support country filtering.",
    });
  });

  it("collapses date filters to unsupported_date_filter", () => {
    expect(buildUnsupportedSearchFilterResponse({ date_before: "2026-03-19" }, "kimi")).toEqual({
      error: "unsupported_date_filter",
      message:
        "date_after/date_before filtering is not supported by the kimi provider. Only Brave and Perplexity support date filtering.",
    });
  });
});

describe("web_search scoped config merge", () => {
  it("returns the original config when no plugin config exists", () => {
    const searchConfig = { provider: "grok", grok: { model: "grok-4-1-fast" } };
    expect(mergeScopedSearchConfig(searchConfig, "grok", undefined)).toBe(searchConfig);
  });

  it("merges plugin config into the scoped provider object", () => {
    expect(
      mergeScopedSearchConfig({ provider: "grok", grok: { model: "old-model" } }, "grok", {
        model: "new-model",
        inlineCitations: true,
      }),
    ).toEqual({
      provider: "grok",
      grok: { model: "new-model", inlineCitations: true },
    });
  });
});

describe("web_search kimi mode and endpoint", () => {
  it("searches with Pro unless the config asks for Basic", () => {
    expect(resolveKimiMode({})).toBe("pro");
    expect(resolveKimiMode({ mode: "basic" })).toBe("basic");
    expect(resolveKimiMode({ mode: "pro" })).toBe("pro");
  });

  it("takes the endpoint from the Moonshot connection, else the international platform", () => {
    expect(resolveKimiEndpoint({ apiKey: "k", baseUrl: "https://api.moonshot.cn/v1/" }, "pro")).toBe(
      "https://api.moonshot.cn/v1/tools/search_pro",
    );
    expect(resolveKimiEndpoint({ apiKey: "k" }, "basic")).toBe("https://api.moonshot.ai/v1/tools/search");
  });

  it("extracts citations from search_results", () => {
    expect(
      extractKimiCitations({
        search_results: [{ url: "https://example.com/one" }, { url: "https://example.com/two" }],
      }),
    ).toEqual(["https://example.com/one", "https://example.com/two"]);
  });
});

describe("web_search brave mode resolution", () => {
  it("defaults to web mode", () => {
    expect(resolveBraveMode({})).toBe("web");
  });

  it("honors explicit llm-context mode", () => {
    expect(resolveBraveMode({ mode: "llm-context" })).toBe("llm-context");
  });

  it("maps llm context results", () => {
    expect(
      mapBraveLlmContextResults({
        grounding: {
          generic: [{ url: "https://example.com", title: "Example", snippets: ["A", "B"] }],
        },
        sources: [{ url: "https://example.com", hostname: "example.com", date: "2024-01-01" }],
      }),
    ).toEqual([
      {
        title: "Example",
        url: "https://example.com",
        snippets: ["A", "B"],
        siteName: "example.com",
      },
    ]);
  });
});

describe("web_search grok config resolution", () => {
  it("uses config model when provided", () => {
    const current = realCatalogue.recommended("xai");
    expect(resolveGrokModel({ model: current.id })).toBe(current.id);
  });

  it("sends a superseded xai id as its successor", () => {
    // The config's search model is a bare id, which the boot pass never
    // rewrites, so the resolver sends the catalogue's current id for it.
    const superseded = realCatalogue.superseded("xai");
    expect(resolveGrokModel({ model: superseded.id })).toBe(superseded.successor.id);
  });

  it("falls back to the catalogue's xAI row for web search", () => {
    expect(resolveGrokModel({})).toBe(webSearchDefault("xai").id);
  });

  it("resolves inline citations flag", () => {
    expect(resolveGrokInlineCitations({ inlineCitations: true })).toBe(true);
    expect(resolveGrokInlineCitations({ inlineCitations: false })).toBe(false);
    expect(resolveGrokInlineCitations({})).toBe(false);
  });

  it("extracts content and annotation citations", () => {
    expect(
      extractGrokContent({
        output: [
          {
            type: "message",
            content: [
              {
                type: "output_text",
                text: "Result",
                annotations: [{ type: "url_citation", url: "https://example.com" }],
              },
            ],
          },
        ],
      }),
    ).toEqual({
      text: "Result",
      annotationCitations: ["https://example.com"],
    });
  });
});
