import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { createEmptyPluginRegistry } from "../plugins/registry.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import type { PluginWebSearchProviderEntry } from "../plugins/types.js";
import { hasWebSearchProviderCredential, resolveWebSearchProviderId, runWebSearch } from "./runtime.js";

type TestPluginWebSearchConfig = {
  webSearch?: {
    apiKey?: unknown;
  };
};

describe("web search runtime", () => {
  afterEach(() => {
    setActivePluginRegistry(createEmptyPluginRegistry());
  });

  it("executes searches through the active plugin registry", async () => {
    const registry = createEmptyPluginRegistry();
    registry.webSearchProviders.push({
      pluginId: "custom-search",
      pluginName: "Custom Search",
      provider: {
        id: "custom",
        label: "Custom Search",
        hint: "Custom runtime provider",
        envVars: ["CUSTOM_SEARCH_API_KEY"],
        placeholder: "custom-...",
        signupUrl: "https://example.com/signup",
        credentialPath: "tools.web.search.custom.apiKey",
        autoDetectOrder: 1,
        getCredentialValue: () => "configured",
        setCredentialValue: () => {},
        createTool: () => ({
          description: "custom",
          parameters: {},
          execute: async (args) => ({ ...args, ok: true }),
        }),
      },
      source: "test",
    });
    setActivePluginRegistry(registry);

    await expect(
      runWebSearch({
        config: {},
        args: { query: "hello" },
      }),
    ).resolves.toEqual({
      provider: "custom",
      result: { query: "hello", ok: true },
    });
  });

  it("auto-detects a provider from canonical plugin-owned credentials", async () => {
    const registry = createEmptyPluginRegistry();
    registry.webSearchProviders.push({
      pluginId: "custom-search",
      pluginName: "Custom Search",
      provider: {
        id: "custom",
        label: "Custom Search",
        hint: "Custom runtime provider",
        envVars: ["CUSTOM_SEARCH_API_KEY"],
        placeholder: "custom-...",
        signupUrl: "https://example.com/signup",
        credentialPath: "plugins.entries.custom-search.config.webSearch.apiKey",
        autoDetectOrder: 1,
        getCredentialValue: () => undefined,
        setCredentialValue: () => {},
        getConfiguredCredentialValue: (config) => {
          const pluginConfig = config?.plugins?.entries?.["custom-search"]?.config as
            | TestPluginWebSearchConfig
            | undefined;
          return pluginConfig?.webSearch?.apiKey;
        },
        setConfiguredCredentialValue: (configTarget, value) => {
          configTarget.plugins = {
            ...configTarget.plugins,
            entries: {
              ...configTarget.plugins?.entries,
              "custom-search": {
                enabled: true,
                config: { webSearch: { apiKey: value } },
              },
            },
          };
        },
        createTool: () => ({
          description: "custom",
          parameters: {},
          execute: async (args) => ({ ...args, ok: true }),
        }),
      },
      source: "test",
    });
    setActivePluginRegistry(registry);

    const config: PlayerOneConfig = {
      plugins: {
        entries: {
          "custom-search": {
            enabled: true,
            config: {
              webSearch: {
                apiKey: "custom-config-key",
              },
            },
          },
        },
      },
    };

    await expect(
      runWebSearch({
        config,
        args: { query: "hello" },
      }),
    ).resolves.toEqual({
      provider: "custom",
      result: { query: "hello", ok: true },
    });
  });

  it("falls back to a keyless provider when no credentials are available", async () => {
    const registry = createEmptyPluginRegistry();
    registry.webSearchProviders.push({
      pluginId: "duckduckgo",
      pluginName: "DuckDuckGo",
      provider: {
        id: "duckduckgo",
        label: "DuckDuckGo Search (experimental)",
        hint: "Keyless fallback",
        requiresCredential: false,
        envVars: [],
        placeholder: "(no key needed)",
        signupUrl: "https://duckduckgo.com/",
        credentialPath: "",
        autoDetectOrder: 100,
        getCredentialValue: () => "duckduckgo-no-key-needed",
        setCredentialValue: () => {},
        createTool: () => ({
          description: "duckduckgo",
          parameters: {},
          execute: async (args) => ({ ...args, provider: "duckduckgo" }),
        }),
      },
      source: "test",
    });
    setActivePluginRegistry(registry);

    await expect(
      runWebSearch({
        config: {},
        args: { query: "fallback" },
      }),
    ).resolves.toEqual({
      provider: "duckduckgo",
      result: { query: "fallback", provider: "duckduckgo" },
    });
  });
});

/**
 * A search provider as the bundled ones register: a search key in
 * `tools.web.search.<id>.apiKey` or an environment variable, or, for Kimi, a
 * connected provider account (`hasConnectedAccount`).
 */
function searchProvider(params: {
  id: string;
  pluginId?: string;
  order: number;
  keyless?: boolean;
  account?: () => boolean;
}): PluginWebSearchProviderEntry {
  return {
    id: params.id,
    pluginId: params.pluginId ?? params.id,
    label: params.id,
    hint: `${params.id} test provider`,
    ...(params.keyless ? { requiresCredential: false } : {}),
    envVars: params.keyless ? [] : [`${params.id.toUpperCase()}_TEST_SEARCH_KEY`],
    placeholder: "...",
    signupUrl: `https://example.com/${params.id}`,
    autoDetectOrder: params.order,
    credentialPath: params.keyless ? "" : `tools.web.search.${params.id}.apiKey`,
    getCredentialValue: (search) => {
      const scoped = search?.[params.id];
      return scoped && typeof scoped === "object" ? (scoped as { apiKey?: unknown }).apiKey : undefined;
    },
    setCredentialValue: () => {},
    ...(params.account ? { hasConnectedAccount: params.account } : {}),
    createTool: () => ({
      description: params.id,
      parameters: {},
      execute: async (args) => ({ ...args, provider: params.id }),
    }),
  };
}

// The bundled auto-detect order: Brave 10, Kimi 40, Perplexity 50, DuckDuckGo 100.
function bundledLikeProviders(kimiAccount: () => boolean): PluginWebSearchProviderEntry[] {
  return [
    searchProvider({ id: "brave", order: 10 }),
    searchProvider({ id: "kimi", pluginId: "moonshot", order: 40, account: kimiAccount }),
    searchProvider({ id: "perplexity", order: 50 }),
    searchProvider({ id: "duckduckgo", order: 100, keyless: true }),
  ];
}

function kimiOf(providers: PluginWebSearchProviderEntry[]): PluginWebSearchProviderEntry {
  const kimi = providers.find((provider) => provider.id === "kimi");
  if (!kimi) {
    throw new Error("no kimi provider");
  }
  return kimi;
}

function searchConfig(search: Record<string, unknown>): PlayerOneConfig {
  return { tools: { web: { search } } } as PlayerOneConfig;
}

/** Registers `providers` as the active plugin registry, as the gateway loads them. */
function activate(providers: PluginWebSearchProviderEntry[]): void {
  const registry = createEmptyPluginRegistry();
  for (const provider of providers) {
    registry.webSearchProviders.push({
      pluginId: provider.pluginId,
      pluginName: provider.id,
      provider,
      source: "test",
    });
  }
  setActivePluginRegistry(registry);
}

// Operator ruling: a connected account makes its provider keyed (Settings shows
// it ready) but never picks it, so connecting an account for chat cannot switch
// search to a paid provider.
describe("web search: a connected provider account as a search key (#850)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    setActivePluginRegistry(createEmptyPluginRegistry());
  });

  it("with only a Kimi API account and no search config, Kimi is keyed but auto-detect still picks the keyless provider", async () => {
    const providers = bundledLikeProviders(() => true);

    expect(hasWebSearchProviderCredential(kimiOf(providers), {})).toBe(true);
    expect(resolveWebSearchProviderId({ config: {}, providers })).toBe("duckduckgo");

    activate(providers);
    await expect(runWebSearch({ config: {}, args: { query: "account only" } })).resolves.toEqual({
      provider: "duckduckgo",
      result: { query: "account only", provider: "duckduckgo" },
    });
  });

  it("with the account and provider kimi configured, the search runs on Kimi with no search key", async () => {
    const providers = bundledLikeProviders(() => true);
    const chosen = searchConfig({ provider: "kimi" });

    expect(resolveWebSearchProviderId({ config: chosen, search: chosen.tools?.web?.search, providers })).toBe("kimi");

    activate(providers);
    await expect(runWebSearch({ config: chosen, args: { query: "configured kimi" } })).resolves.toEqual({
      provider: "kimi",
      result: { query: "configured kimi", provider: "kimi" },
    });
  });

  it("an explicit search key is still auto-detected, in auto-detect order", () => {
    const providers = bundledLikeProviders(() => true);
    const keyed = searchConfig({ perplexity: { apiKey: "pplx-config-key" } }); // pragma: allowlist secret // secret-scan-ok

    expect(resolveWebSearchProviderId({ config: keyed, search: keyed.tools?.web?.search, providers })).toBe(
      "perplexity",
    );

    vi.stubEnv("PERPLEXITY_TEST_SEARCH_KEY", "pplx-env-key"); // pragma: allowlist secret
    expect(resolveWebSearchProviderId({ config: {}, providers })).toBe("perplexity");
  });

  it("with no account and no key, Kimi has no key and the keyless provider is picked", () => {
    const providers = bundledLikeProviders(() => false);

    expect(hasWebSearchProviderCredential(kimiOf(providers), {})).toBe(false);
    expect(resolveWebSearchProviderId({ config: {}, providers })).toBe("duckduckgo");
  });

  it("an account check that throws counts as no account", () => {
    const providers = bundledLikeProviders(() => {
      throw new Error("auth store unreadable");
    });

    expect(hasWebSearchProviderCredential(kimiOf(providers), {})).toBe(false);
  });
});
