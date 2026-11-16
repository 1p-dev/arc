import { describe, expect, it } from "vitest";
import { resolveBundledPluginWebSearchProviders } from "./web-search-providers.js";
import { describeDisabledBundledWebSearchPlugin } from "./web-search-providers.shared.js";

describe("resolveBundledPluginWebSearchProviders", () => {
  it("returns bundled providers in alphabetical order", () => {
    const providers = resolveBundledPluginWebSearchProviders({});

    expect(providers.map((provider) => `${provider.pluginId}:${provider.id}`)).toEqual([
      "brave:brave",
      "duckduckgo:duckduckgo",
      "exa:exa",
      "firecrawl:firecrawl",
      "google:gemini",
      "moonshot:kimi",
      "openrouter:openrouter",
      "perplexity:perplexity",
      "tavily:tavily",
    ]);
    // Each runs on its provider's connection; DuckDuckGo needs none.
    expect(providers.map((provider) => provider.connection)).toEqual([
      "brave",
      undefined,
      "exa",
      "firecrawl",
      "google",
      "moonshot",
      "openrouter",
      "perplexity",
      "tavily",
    ]);
    expect(providers.find((provider) => provider.id === "firecrawl")?.applySelectionConfig).toEqual(
      expect.any(Function),
    );
  });

  it("can augment restrictive allowlists for bundled compatibility", () => {
    const providers = resolveBundledPluginWebSearchProviders({
      config: {
        plugins: {
          allow: ["anthropic"],
        },
      },
      bundledAllowlistCompat: true,
    });

    expect(providers.map((provider) => provider.pluginId)).toEqual([
      "brave",
      "duckduckgo",
      "exa",
      "firecrawl",
      "google",
      "moonshot",
      "openrouter",
      "perplexity",
      "tavily",
    ]);
  });

  it("does not return bundled providers excluded by a restrictive allowlist without compat", () => {
    const providers = resolveBundledPluginWebSearchProviders({
      config: {
        plugins: {
          allow: ["anthropic"],
        },
      },
    });

    expect(providers).toEqual([]);
  });

  it("preserves explicit bundled provider entry state", () => {
    const providers = resolveBundledPluginWebSearchProviders({
      config: {
        plugins: {
          entries: {
            perplexity: { enabled: false },
          },
        },
      },
    });

    expect(providers.map((provider) => provider.pluginId)).not.toContain("perplexity");
  });

  it("returns no providers when plugins are globally disabled", () => {
    const providers = resolveBundledPluginWebSearchProviders({
      config: {
        plugins: {
          enabled: false,
        },
      },
    });

    expect(providers).toEqual([]);
  });

  it("can resolve bundled providers without the plugin loader", () => {
    const providers = resolveBundledPluginWebSearchProviders({
      bundledAllowlistCompat: true,
    });

    expect(providers.map((provider) => `${provider.pluginId}:${provider.id}`)).toEqual([
      "brave:brave",
      "duckduckgo:duckduckgo",
      "exa:exa",
      "firecrawl:firecrawl",
      "google:gemini",
      "moonshot:kimi",
      "openrouter:openrouter",
      "perplexity:perplexity",
      "tavily:tavily",
    ]);
  });

  it("can scope bundled resolution to one plugin id", () => {
    const providers = resolveBundledPluginWebSearchProviders({
      config: {
        tools: {
          web: {
            search: {
              provider: "gemini",
            },
          },
        },
      },
      bundledAllowlistCompat: true,
      onlyPluginIds: ["google"],
    });

    expect(providers.map((provider) => `${provider.pluginId}:${provider.id}`)).toEqual(["google:gemini"]);
  });
});

describe("describeDisabledBundledWebSearchPlugin", () => {
  it("names the setting when one switches the plugin off", () => {
    expect(
      describeDisabledBundledWebSearchPlugin({
        pluginId: "brave",
        config: { plugins: { entries: { brave: { enabled: false } } } },
      }),
    ).toBe("the brave plugin is switched off (plugins.entries.brave.enabled is false)");
    expect(describeDisabledBundledWebSearchPlugin({ pluginId: "brave", config: { plugins: { enabled: false } } })).toBe(
      "the brave plugin is switched off (plugins.enabled is false)",
    );
  });

  it("answers nothing for a plugin that is on", () => {
    expect(
      describeDisabledBundledWebSearchPlugin({
        pluginId: "brave",
        config: { plugins: { entries: { brave: { enabled: true, config: { webSearch: { mode: "llm-context" } } } } } },
      }),
    ).toBeUndefined();
  });
});
