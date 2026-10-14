import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { hasWebSearchProviderCredential, resolveWebSearchProviderId } from "../web-search/runtime.js";
import { listBundledWebSearchProviderIdsForPlugin } from "./bundled-web-search-provider-ids.js";
import { listBundledWebSearchProviders } from "./bundled-web-search.js";
import { hasBundledWebSearchPluginKey } from "./config-state.js";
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
      "perplexity:perplexity",
      "tavily:tavily",
    ]);
    expect(providers.map((provider) => provider.credentialPath)).toEqual([
      "plugins.entries.brave.config.webSearch.apiKey",
      "",
      "plugins.entries.exa.config.webSearch.apiKey",
      "plugins.entries.firecrawl.config.webSearch.apiKey",
      "plugins.entries.google.config.webSearch.apiKey",
      "plugins.entries.moonshot.config.webSearch.apiKey",
      "plugins.entries.perplexity.config.webSearch.apiKey",
      "plugins.entries.tavily.config.webSearch.apiKey",
    ]);
    expect(providers.find((provider) => provider.id === "firecrawl")?.applySelectionConfig).toEqual(
      expect.any(Function),
    );
    expect(providers.find((provider) => provider.id === "perplexity")?.resolveRuntimeMetadata).toEqual(
      expect.any(Function),
    );
  });

  it("can augment restrictive allowlists for bundled compatibility", () => {
    const providers = resolveBundledPluginWebSearchProviders({
      config: {
        plugins: {
          allow: ["openrouter"],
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
      "perplexity",
      "tavily",
    ]);
  });

  it("does not return bundled providers excluded by a restrictive allowlist without compat", () => {
    const providers = resolveBundledPluginWebSearchProviders({
      config: {
        plugins: {
          allow: ["openrouter"],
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

describe("a bundled web-search plugin enabled by its key", () => {
  // Every search key the providers below read, blanked so the box running the
  // tests cannot lend one.
  const SEARCH_KEY_ENV_VARS = [
    "BRAVE_API_KEY",
    "EXA_API_KEY",
    "FIRECRAWL_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "MOONSHOT_API_KEY",
    "PERPLEXITY_API_KEY",
    "OPENROUTER_API_KEY",
    "TAVILY_API_KEY",
  ];
  beforeEach(() => {
    for (const name of SEARCH_KEY_ENV_VARS) {
      vi.stubEnv(name, "");
    }
  });

  const vaultRef = { source: "vault", provider: "player-one", id: "9f1c2d3e-0000-4000-8000-000000000002" } as const;
  const keyedEntry = (apiKey: unknown) => ({ config: { webSearch: { apiKey } } });

  it("lists a provider whose key was shared through the Vault, with no enabled flag", () => {
    // mai's shape: the entry exists, so the enablement compat leaves it alone,
    // and before the key counted the plugin stayed disabled by default.
    const providers = resolveBundledPluginWebSearchProviders({
      config: { plugins: { entries: { brave: keyedEntry(vaultRef), tavily: { config: {} } } } },
      bundledAllowlistCompat: true,
    });
    const pluginIds = providers.map((provider) => provider.pluginId);
    expect(pluginIds).toContain("brave");
    expect(pluginIds).not.toContain("tavily");
  });

  it("lists a provider whose key is in the environment it is given", () => {
    const config: PlayerOneConfig = { plugins: { entries: { tavily: { config: {} } } } };
    const listed = (env: NodeJS.ProcessEnv) =>
      resolveBundledPluginWebSearchProviders({ config, env }).map((provider) => provider.pluginId);
    expect(listed({ ...process.env, TAVILY_API_KEY: "tvly-key" })).toContain("tavily");
    expect(listed({ ...process.env })).not.toContain("tavily");
  });

  it("keeps the auto-detect order when several providers have keys and none is named", () => {
    const config = (entries: NonNullable<NonNullable<PlayerOneConfig["plugins"]>["entries"]>): PlayerOneConfig => ({
      plugins: { entries },
    });
    const pick = (cfg: PlayerOneConfig) =>
      resolveWebSearchProviderId({
        config: cfg,
        search: cfg.tools?.web?.search,
        providers: resolveBundledPluginWebSearchProviders({ config: cfg, bundledAllowlistCompat: true }),
      });
    // brave 10 before tavily 70, exa 65 before tavily 70, whichever is listed first.
    expect(pick(config({ tavily: keyedEntry("tvly-key"), brave: keyedEntry("BSA-key") }))).toBe("brave");
    expect(pick(config({ tavily: keyedEntry("tvly-key"), exa: keyedEntry("exa-key") }))).toBe("exa");
    // A named provider still wins over the order.
    expect(
      pick({
        ...config({ tavily: keyedEntry("tvly-key"), brave: keyedEntry("BSA-key") }),
        tools: { web: { search: { provider: "tavily" } } },
      }),
    ).toBe("tavily");
  });

  describe("reads a key wherever the search tool does", () => {
    // The enable check cannot load the providers (config-state sits under the
    // Vault seam's import budget), so it restates where each reads its key. Every
    // place a bundled provider finds a key must switch its plugin on.
    const keyed = listBundledWebSearchProviders().filter((provider) => provider.requiresCredential !== false);

    it("covers every bundled provider that needs a key", () => {
      expect(keyed.map((provider) => provider.pluginId).toSorted()).toEqual(
        ["brave", "exa", "firecrawl", "google", "moonshot", "perplexity", "tavily"].toSorted(),
      );
      for (const provider of keyed) {
        expect(listBundledWebSearchProviderIdsForPlugin(provider.pluginId)).toContain(provider.id);
      }
    });

    it.each(keyed.map((provider) => [provider.id, provider] as const))(
      "%s: its plugin config, its search config and its environment variables",
      (_id, provider) => {
        const viaPluginConfig: PlayerOneConfig = {
          plugins: { entries: { [provider.pluginId]: keyedEntry(vaultRef) } },
        };
        expect(hasWebSearchProviderCredential(provider, viaPluginConfig)).toBe(true);
        expect(
          hasBundledWebSearchPluginKey({ pluginId: provider.pluginId, rootConfig: viaPluginConfig, env: {} }),
        ).toBe(true);

        const searchShapes: Array<Record<string, unknown>> = [
          { apiKey: "search-key" },
          { [provider.id]: { apiKey: "search-key" } },
        ];
        for (const search of searchShapes) {
          if (!provider.getCredentialValue(search)) {
            continue;
          }
          const viaSearch = { tools: { web: { search } } } as PlayerOneConfig;
          expect(hasWebSearchProviderCredential(provider, viaSearch)).toBe(true);
          expect(hasBundledWebSearchPluginKey({ pluginId: provider.pluginId, rootConfig: viaSearch, env: {} })).toBe(
            true,
          );
        }

        for (const envVar of provider.envVars) {
          vi.stubEnv(envVar, "env-key");
          expect(hasWebSearchProviderCredential(provider, {})).toBe(true);
          vi.stubEnv(envVar, "");
          expect(hasBundledWebSearchPluginKey({ pluginId: provider.pluginId, env: { [envVar]: "env-key" } })).toBe(
            true,
          );
        }
      },
    );

    it("finds no key for a provider that needs none", () => {
      expect(hasBundledWebSearchPluginKey({ pluginId: "duckduckgo", env: { BRAVE_API_KEY: "BSA-key" } })).toBe(false);
    });
  });
});

describe("describeDisabledBundledWebSearchPlugin", () => {
  beforeEach(() => {
    vi.stubEnv("BRAVE_API_KEY", "");
  });

  it("says how to turn on a plugin that is off for want of a key", () => {
    expect(
      describeDisabledBundledWebSearchPlugin({
        pluginId: "brave",
        config: { plugins: { entries: { brave: { config: { webSearch: { mode: "llm-context" } } } } } },
        bundledAllowlistCompat: true,
      }),
    ).toBe("the brave plugin is disabled; set plugins.entries.brave.enabled or share its key");
  });

  it("names the setting when one switches the plugin off", () => {
    expect(
      describeDisabledBundledWebSearchPlugin({
        pluginId: "brave",
        config: { plugins: { entries: { brave: { enabled: false } } } },
        env: { ...process.env, BRAVE_API_KEY: "BSA-key" },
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
        config: { plugins: { entries: { brave: { config: { webSearch: { apiKey: "BSA-key" } } } } } },
      }),
    ).toBeUndefined();
  });
});
