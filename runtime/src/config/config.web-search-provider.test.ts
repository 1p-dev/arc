import { beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeLegacyWebSearchConfig } from "./legacy-web-search.js";
import { RETIRED_PLUGIN_WEB_SEARCH_KEYS } from "./retired-web-search-keys.js";
import { buildWebSearchProviderConfig } from "./test-helpers.js";

vi.mock("../runtime.js", () => ({
  defaultRuntime: { log: vi.fn(), error: vi.fn() },
}));

let validateConfigObjectWithPlugins: typeof import("./config.js").validateConfigObjectWithPlugins;

beforeEach(async () => {
  vi.resetModules();
  ({ validateConfigObjectWithPlugins } = await import("./config.js"));
});

// Inert fixture values, never real keys.
const INERT_KEY = "fixture-inert-search-key"; // secret-scan-ok: inert fixture
const VAULT_REF = { source: "vault", provider: "player-one", id: "fixture-search-item" } as const;

function pluginWebSearchApiKey(config: Record<string, unknown> | undefined, pluginId: string): unknown {
  return (
    config?.plugins as { entries?: Record<string, { config?: { webSearch?: { apiKey?: unknown } } }> } | undefined
  )?.entries?.[pluginId]?.config?.webSearch?.apiKey;
}

describe("web search provider config", () => {
  it("does not warn for legacy brave config when bundled web search allowlist compat applies", () => {
    const res = validateConfigObjectWithPlugins({
      plugins: {
        allow: ["bluebubbles", "memory-core"],
      },
      tools: {
        web: {
          search: {
            enabled: true,
            brave: { mode: "llm-context" },
          },
        },
      },
    });

    expect(res.ok).toBe(true);
    if (!res.ok) {
      return;
    }
    expect(res.warnings).not.toContainEqual(
      expect.objectContaining({
        path: "plugins.entries.brave",
        message: expect.stringContaining("plugin disabled (not in allowlist) but config is present"),
      }),
    );
  });

  it("accepts each search provider with no key or endpoint of its own", () => {
    for (const provider of ["perplexity", "firecrawl", "tavily", "exa"] as const) {
      expect(validateConfigObjectWithPlugins(buildWebSearchProviderConfig({ enabled: true, provider })).ok).toBe(true);
    }
  });

  it("accepts gemini provider and its model", () => {
    const res = validateConfigObjectWithPlugins(
      buildWebSearchProviderConfig({
        enabled: true,
        provider: "gemini",
        providerConfig: { model: "gemini-2.5-flash" },
      }),
    );

    expect(res.ok).toBe(true);
  });

  it("refuses a search plugin's retired key, endpoint or model, plain or a Vault reference, naming the path", () => {
    for (const [pluginId, keys] of Object.entries(RETIRED_PLUGIN_WEB_SEARCH_KEYS) as [string, readonly string[]][]) {
      for (const key of keys) {
        for (const value of [key === "apiKey" ? INERT_KEY : "https://search.example", VAULT_REF]) {
          const res = validateConfigObjectWithPlugins({
            plugins: { entries: { [pluginId]: { config: { webSearch: { [key]: value } } } } },
          });
          expect(res.ok).toBe(false);
          if (res.ok) {
            continue;
          }
          expect(res.issues.map((issue) => issue.path)).toContain(
            `plugins.entries.${pluginId}.config.webSearch.${key}`,
          );
          expect(JSON.stringify(res.issues)).not.toContain(INERT_KEY);
        }
      }
    }
  });

  it("never carries a legacy block's retired key or endpoint into the plugin, and still moves its model", () => {
    const normalized = normalizeLegacyWebSearchConfig<unknown>({
      tools: {
        web: {
          search: {
            provider: "gemini",
            gemini: { apiKey: VAULT_REF, baseUrl: "https://search.example", model: "gemini-2.5-flash" },
          },
        },
      },
    }) as {
      tools: { web: { search: Record<string, unknown> } };
      plugins: { entries: Record<string, { config: { webSearch: unknown } }> };
    };

    expect(normalized.plugins.entries.google?.config.webSearch).toEqual({ model: "gemini-2.5-flash" });
    // Left where it was written, for the legacy rule to name and the boot to remove.
    expect(normalized.tools.web.search.gemini).toEqual({ apiKey: VAULT_REF, baseUrl: "https://search.example" });

    const res = validateConfigObjectWithPlugins({
      tools: { web: { search: { gemini: { apiKey: INERT_KEY, model: "gemini-2.5-flash" } } } },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.issues.map((issue) => issue.path)).toEqual(["tools.web.search.gemini.apiKey"]);
    }
  });

  it("never moves the retired shared Brave slot to the Brave plugin, a Vault reference included", () => {
    const normalized = normalizeLegacyWebSearchConfig<unknown>({
      tools: { web: { search: { enabled: true, apiKey: VAULT_REF } } },
    }) as { tools: { web: { search: Record<string, unknown> } }; plugins?: unknown };

    expect(normalized.tools.web.search.apiKey).toEqual(VAULT_REF);
    expect(normalized.plugins).toBeUndefined();
    const res = validateConfigObjectWithPlugins({ tools: { web: { search: { apiKey: INERT_KEY } } } });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.issues.map((issue) => issue.path)).toEqual(["tools.web.search.apiKey"]);
    }
  });

  it("refuses web fetch Firecrawl's retired key and endpoint, naming the path", () => {
    for (const key of ["apiKey", "baseUrl"]) {
      const res = validateConfigObjectWithPlugins({ tools: { web: { fetch: { firecrawl: { [key]: VAULT_REF } } } } });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.issues.map((issue) => issue.path)).toEqual([`tools.web.fetch.firecrawl.${key}`]);
      }
    }
  });

  it("does not migrate the nonexistent legacy Tavily scoped config", () => {
    const res = validateConfigObjectWithPlugins({
      tools: {
        web: {
          search: {
            provider: "tavily",
            tavily: {
              apiKey: "tvly-test-key",
            },
          },
        },
      },
    });

    expect(res.ok).toBe(true);
    if (!res.ok) {
      return;
    }
    expect(res.config.tools?.web?.search?.provider).toBe("tavily");
    expect((res.config.tools?.web?.search as Record<string, unknown> | undefined)?.tavily).toBe(undefined);
    expect(pluginWebSearchApiKey(res.config as Record<string, unknown>, "tavily")).toBe(undefined);
  });

  it("accepts gemini provider with no extra config", () => {
    const res = validateConfigObjectWithPlugins(
      buildWebSearchProviderConfig({
        provider: "gemini",
      }),
    );

    expect(res.ok).toBe(true);
  });

  it("accepts brave llm-context mode config", () => {
    const res = validateConfigObjectWithPlugins(
      buildWebSearchProviderConfig({
        provider: "brave",
        providerConfig: {
          mode: "llm-context",
        },
      }),
    );

    expect(res.ok).toBe(true);
  });

  it("rejects invalid brave mode config values", () => {
    const res = validateConfigObjectWithPlugins(
      buildWebSearchProviderConfig({
        provider: "brave",
        providerConfig: {
          mode: "invalid-mode",
        },
      }),
    );

    expect(res.ok).toBe(false);
  });

  it("accepts the kimi search modes, on the plugin path and the legacy scoped path", () => {
    for (const mode of ["pro", "basic"]) {
      expect(
        validateConfigObjectWithPlugins(buildWebSearchProviderConfig({ provider: "kimi", providerConfig: { mode } }))
          .ok,
      ).toBe(true);
      expect(
        validateConfigObjectWithPlugins({ tools: { web: { search: { provider: "kimi", kimi: { mode } } } } }).ok,
      ).toBe(true);
    }
  });

  // The legacy scoped block is moved under the plugin before validation and only
  // warned about, as for every provider, so the plugin path is where a bad value is refused.
  it("rejects an unknown kimi search mode on the plugin path", () => {
    expect(
      validateConfigObjectWithPlugins(
        buildWebSearchProviderConfig({ provider: "kimi", providerConfig: { mode: "max" } }),
      ).ok,
    ).toBe(false);
  });

  it("still loads a config that names the retired kimi search model", () => {
    const model = "a-model-the-search-api-ignores";
    expect(
      validateConfigObjectWithPlugins(buildWebSearchProviderConfig({ provider: "kimi", providerConfig: { model } })).ok,
    ).toBe(true);
    expect(
      validateConfigObjectWithPlugins({ tools: { web: { search: { provider: "kimi", kimi: { model } } } } }).ok,
    ).toBe(true);
  });
});
