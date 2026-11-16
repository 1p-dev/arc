import { describe, expect, it } from "vitest";
import { bundledWebSearchPluginRegistrations } from "../bundled-web-search-registry.js";
import type { PlayerOneConfig } from "../config/config.js";
import { BUNDLED_WEB_SEARCH_PLUGIN_IDS } from "./bundled-web-search-ids.js";
import { resolveBundledWebSearchPluginId } from "./bundled-web-search-provider-ids.js";
import { listBundledWebSearchProviders, resolveBundledWebSearchPluginIds } from "./bundled-web-search.js";
import { webSearchProviderContractRegistry } from "./contracts/registry.js";

describe("bundled web search metadata", () => {
  function toComparableEntry(params: {
    pluginId: string;
    provider: {
      id: string;
      label: string;
      hint: string;
      connection?: string;
      docsUrl?: string;
      autoDetectOrder?: number;
      applySelectionConfig?: unknown;
    };
  }) {
    return {
      pluginId: params.pluginId,
      id: params.provider.id,
      label: params.provider.label,
      hint: params.provider.hint,
      connection: params.provider.connection,
      docsUrl: params.provider.docsUrl,
      autoDetectOrder: params.provider.autoDetectOrder,
      hasApplySelectionConfig: typeof params.provider.applySelectionConfig === "function",
    };
  }

  function sortComparableEntries<
    T extends {
      autoDetectOrder?: number;
      id: string;
      pluginId: string;
    },
  >(entries: T[]): T[] {
    return [...entries].toSorted((left, right) => {
      const leftOrder = left.autoDetectOrder ?? Number.MAX_SAFE_INTEGER;
      const rightOrder = right.autoDetectOrder ?? Number.MAX_SAFE_INTEGER;
      return leftOrder - rightOrder || left.id.localeCompare(right.id) || left.pluginId.localeCompare(right.pluginId);
    });
  }

  it("keeps bundled web search compat ids aligned with bundled manifests", () => {
    expect(resolveBundledWebSearchPluginIds({})).toEqual([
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

  it("keeps bundled web search fast-path ids aligned with the registry", () => {
    expect([...BUNDLED_WEB_SEARCH_PLUGIN_IDS]).toEqual(
      bundledWebSearchPluginRegistrations
        .map(({ plugin }) => plugin.id)
        .toSorted((left, right) => left.localeCompare(right)),
    );
  });

  it("keeps bundled web search provider-to-plugin ids aligned with bundled contracts", () => {
    expect(resolveBundledWebSearchPluginId("brave")).toBe("brave");
    expect(resolveBundledWebSearchPluginId("exa")).toBe("exa");
    expect(resolveBundledWebSearchPluginId("firecrawl")).toBe("firecrawl");
    expect(resolveBundledWebSearchPluginId("gemini")).toBe("google");
    expect(resolveBundledWebSearchPluginId("kimi")).toBe("moonshot");
    expect(resolveBundledWebSearchPluginId("openrouter")).toBe("openrouter");
    expect(resolveBundledWebSearchPluginId("perplexity")).toBe("perplexity");
    expect(resolveBundledWebSearchPluginId("tavily")).toBe("tavily");
    // grok is intentionally unmapped: xai web search is disabled.
    expect(resolveBundledWebSearchPluginId("grok")).toBeUndefined();
  });

  it("names the connection each bundled provider runs on, and none for DuckDuckGo", () => {
    const connections = Object.fromEntries(
      listBundledWebSearchProviders().map((provider) => [provider.id, provider.connection]),
    );
    expect(connections).toEqual({
      brave: "brave",
      duckduckgo: undefined,
      exa: "exa",
      firecrawl: "firecrawl",
      gemini: "google",
      kimi: "moonshot",
      openrouter: "openrouter",
      perplexity: "perplexity",
      tavily: "tavily",
    });
  });

  it("keeps fast-path bundled provider metadata aligned with bundled plugin contracts", () => {
    const fastPathProviders = listBundledWebSearchProviders();

    expect(
      sortComparableEntries(
        fastPathProviders.map((provider) => toComparableEntry({ pluginId: provider.pluginId, provider })),
      ),
    ).toEqual(
      sortComparableEntries(
        webSearchProviderContractRegistry.map(({ pluginId, provider }) => toComparableEntry({ pluginId, provider })),
      ),
    );

    for (const fastPathProvider of fastPathProviders) {
      const contractEntry = webSearchProviderContractRegistry.find(
        (entry) => entry.pluginId === fastPathProvider.pluginId && entry.provider.id === fastPathProvider.id,
      );
      expect(contractEntry).toBeDefined();
      const contractProvider = contractEntry!.provider;
      if (fastPathProvider.applySelectionConfig || contractProvider.applySelectionConfig) {
        expect(fastPathProvider.applySelectionConfig?.({} as PlayerOneConfig)).toEqual(
          contractProvider.applySelectionConfig?.({} as PlayerOneConfig),
        );
      }
    }
  });
});
