import { afterEach, describe, expect, it, vi } from "vitest";
import { installWireFetch, restoreWireFetch, wireHeaders } from "../../../test/helpers/extensions/web-search-wire.js";
import { __testing, createBraveWebSearchProvider } from "./brave-web-search-provider.js";

// The fetch guard resolves a host before it fetches: every host is public here.
vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  return { ...actual, lookup: async () => [{ address: "93.184.216.34", family: 4 }] };
});

// Inert fixture values, never real keys.
const CONNECTION_KEY = "fixture-brave-connection-key"; // secret-scan-ok: inert fixture
const ENVIRONMENT_KEY = "fixture-brave-environment-key"; // secret-scan-ok: inert fixture
const CONFIG_KEY = "fixture-brave-config-key"; // secret-scan-ok: inert fixture

/** Brave's tool, built from a search config that still carries the retired key and endpoint settings. */
function braveTool(search: Record<string, unknown> = {}) {
  const tool = createBraveWebSearchProvider().createTool({
    config: {},
    searchConfig: {
      apiKey: CONFIG_KEY,
      brave: { apiKey: CONFIG_KEY, baseUrl: "https://config-endpoint.example.test/res/v1", ...search },
    },
  });
  if (!tool) {
    throw new Error("the Brave provider made no tool");
  }
  return tool;
}

describe("brave web search runs on the Brave connection", () => {
  afterEach(() => {
    restoreWireFetch();
    vi.unstubAllEnvs();
  });

  it("declares the Brave connection", () => {
    expect(createBraveWebSearchProvider().connection).toBe("brave");
  });

  it("calls Brave's web search with the connection's key, never an environment or config key", async () => {
    vi.stubEnv("BRAVE_API_KEY", ENVIRONMENT_KEY);
    const calls = installWireFetch({ web: { results: [] } });
    await braveTool().execute({ query: "brave connection key" }, { apiKey: CONNECTION_KEY }); // secret-scan-ok: inert fixture or the connection's key passed on

    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]?.url ?? "");
    expect(`${url.origin}${url.pathname}`).toBe("https://api.search.brave.com/res/v1/web/search");
    expect(wireHeaders(calls[0])["x-subscription-token"]).toBe(CONNECTION_KEY);
  });

  it("honours the connection's store-row endpoint, trailing slashes taken off, for both modes", async () => {
    const connection = { apiKey: CONNECTION_KEY, baseUrl: "https://brave-proxy.example.test/res/v1//" }; // secret-scan-ok: inert fixture or the connection's key passed on
    const web = installWireFetch({ web: { results: [] } });
    await braveTool().execute({ query: "brave store row web" }, connection);
    expect(new URL(web[0]?.url ?? "").pathname).toBe("/res/v1/web/search");
    expect(new URL(web[0]?.url ?? "").host).toBe("brave-proxy.example.test");

    const context = installWireFetch({ grounding: { generic: [] } });
    await braveTool({ mode: "llm-context" }).execute({ query: "brave store row context" }, connection);
    expect(context[0]?.url.startsWith("https://brave-proxy.example.test/res/v1/llm/context?")).toBe(true);
    expect(wireHeaders(context[0])["x-subscription-token"]).toBe(CONNECTION_KEY);
  });

  it("refuses to run without its connection: the core always hands one over", async () => {
    await expect(braveTool().execute({ query: "no connection" })).rejects.toThrow(/without its connection/);
  });
});

describe("brave web search provider", () => {
  it("normalizes brave language parameters and swaps reversed ui/search inputs", () => {
    expect(
      __testing.normalizeBraveLanguageParams({
        search_lang: "en-US",
        ui_lang: "ja",
      }),
    ).toEqual({
      search_lang: "jp",
      ui_lang: "en-US",
    });
  });

  it("flags invalid brave language fields", () => {
    expect(
      __testing.normalizeBraveLanguageParams({
        search_lang: "xx",
      }),
    ).toEqual({ invalidField: "search_lang" });
  });

  it("defaults brave mode to web unless llm-context is explicitly selected", () => {
    expect(__testing.resolveBraveMode()).toBe("web");
    expect(__testing.resolveBraveMode({ mode: "llm-context" })).toBe("llm-context");
  });

  it("maps llm-context results into wrapped source entries", () => {
    expect(
      __testing.mapBraveLlmContextResults({
        grounding: {
          generic: [
            {
              url: "https://example.com/post",
              title: "Example",
              snippets: ["a", "", "b"],
            },
          ],
        },
      }),
    ).toEqual([
      {
        url: "https://example.com/post",
        title: "Example",
        snippets: ["a", "b"],
        siteName: "example.com",
      },
    ]);
  });
});
