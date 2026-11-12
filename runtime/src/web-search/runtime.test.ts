import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderAccessReason } from "../agents/providers/provider-access.js";
import type { PlayerOneConfig } from "../config/config.js";
import { createEmptyPluginRegistry } from "../plugins/registry.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import type { PluginWebSearchProviderEntry, WebSearchConnection } from "../plugins/types.js";
import { resolveWebSearchProviderId, runWebSearch } from "./runtime.js";

// The provider access seam, as each test connects it: a provider answers with
// its reason, or serves with its connection's key and endpoint. Unlisted means
// not connected.
const access = vi.hoisted(() => ({ state: new Map<string, ProviderAccessReason | "ok">() }));

vi.mock("../agents/providers/provider-access.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/providers/provider-access.js")>();
  const stateOf = (provider: string) => access.state.get(provider) ?? "not-connected";
  return {
    ...actual,
    providerAccessStatus: ({ provider }: { provider: string }) => {
      const state = stateOf(provider);
      return state === "ok"
        ? { ok: true, provider, profileId: `${provider}:default` }
        : { ok: false, provider, reason: state };
    },
    resolveProviderAccess: async ({ provider }: { provider: string }) => {
      const state = stateOf(provider);
      return state === "ok"
        ? {
            ok: true,
            provider,
            apiKey: `${provider}-connection-key`, // secret-scan-ok: inert fixture or the connection's key passed on
            baseUrl: `https://${provider}.connection.test/v1`,
            profileId: `${provider}:default`,
          } // secret-scan-ok: inert fixture
        : { ok: false, provider, reason: state };
    },
  };
});

type Executed = { provider: string; connection?: WebSearchConnection };

/** A search provider as the bundled ones register; its execute records the connection it was handed. */
function searchProvider(
  params: { id: string; connection?: string; order: number },
  executed: Executed[],
): PluginWebSearchProviderEntry {
  return {
    id: params.id,
    pluginId: params.id,
    label: params.id,
    hint: `${params.id} test provider`,
    ...(params.connection ? { connection: params.connection } : {}),
    autoDetectOrder: params.order,
    createTool: () => ({
      description: params.id,
      parameters: {},
      execute: async (args, connection) => {
        executed.push({ provider: params.id, connection });
        return { ...args, provider: params.id };
      },
    }),
  };
}

// The bundled auto-detect order: Brave 10, Gemini 20, Kimi 40, Perplexity 50, DuckDuckGo 100.
function bundledLikeProviders(executed: Executed[]): PluginWebSearchProviderEntry[] {
  return [
    searchProvider({ id: "brave", connection: "brave", order: 10 }, executed),
    searchProvider({ id: "gemini", connection: "google", order: 20 }, executed),
    searchProvider({ id: "kimi", connection: "moonshot", order: 40 }, executed),
    searchProvider({ id: "perplexity", connection: "perplexity", order: 50 }, executed),
    searchProvider({ id: "duckduckgo", order: 100 }, executed),
  ];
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

function searchConfig(search: Record<string, unknown>): PlayerOneConfig {
  return { tools: { web: { search } } } as PlayerOneConfig;
}

describe("web search runs on its provider's connection", () => {
  let executed: Executed[];

  beforeEach(() => {
    executed = [];
    access.state.clear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    setActivePluginRegistry(createEmptyPluginRegistry());
  });

  it("auto picks the first connected provider in auto-detect order and hands it that connection", async () => {
    access.state.set("moonshot", "ok");
    access.state.set("perplexity", "ok");
    const providers = bundledLikeProviders(executed);
    activate(providers);

    expect(resolveWebSearchProviderId({ config: {}, providers })).toBe("kimi");
    await expect(runWebSearch({ config: {}, args: { query: "first connected" } })).resolves.toEqual({
      provider: "kimi",
      result: { query: "first connected", provider: "kimi" },
    });
    expect(executed).toEqual([
      {
        provider: "kimi",
        connection: { apiKey: "moonshot-connection-key", baseUrl: "https://moonshot.connection.test/v1" }, // secret-scan-ok: inert fixture
      },
    ]);
  });

  it.each(["switched-off", "unavailable", "needs-api-key", "not-connected"] as const)(
    "auto skips a provider whose connection is %s",
    (reason) => {
      access.state.set("brave", reason);
      access.state.set("google", "ok");
      expect(resolveWebSearchProviderId({ config: {}, providers: bundledLikeProviders(executed) })).toBe("gemini");
    },
  );

  it("with none connected, auto searches on DuckDuckGo and its answer says no search provider is connected", async () => {
    activate(bundledLikeProviders(executed));

    const { provider, result } = await runWebSearch({ config: {}, args: { query: "nothing connected" } });

    expect(provider).toBe("duckduckgo");
    expect(result).toMatchObject({ query: "nothing connected", provider: "duckduckgo" });
    expect(String(result.notice)).toContain("No search provider is connected");
    expect(String(result.notice)).toContain("Providers page");
    expect(executed).toEqual([{ provider: "duckduckgo", connection: undefined }]);
  });

  it("an environment key or a config key never makes a provider usable", () => {
    vi.stubEnv("BRAVE_API_KEY", "fixture-brave-environment-key"); // secret-scan-ok: inert fixture
    const keyed = searchConfig({
      apiKey: "fixture-brave-config-key", // secret-scan-ok: inert fixture
      brave: { apiKey: "fixture-brave-config-key" }, // secret-scan-ok: inert fixture
      perplexity: { apiKey: "fixture-pplx-config-key" }, // secret-scan-ok: inert fixture
    });

    expect(
      resolveWebSearchProviderId({
        config: keyed,
        search: keyed.tools?.web?.search,
        providers: bundledLikeProviders(executed),
      }),
    ).toBe("duckduckgo");
  });

  it("a configured provider that is not connected answers with the reason and is never called", async () => {
    activate(bundledLikeProviders(executed));
    const chosen = searchConfig({ provider: "brave" });

    const { provider, result } = await runWebSearch({ config: chosen, args: { query: "configured brave" } });

    expect(provider).toBe("brave");
    expect(result).toMatchObject({ error: "provider_not_connected", reason: "not-connected", provider: "brave" });
    expect(String(result.message)).toContain("web_search (brave) cannot run");
    expect(executed).toEqual([]);
  });

  it.each([
    ["not-connected", "provider_not_connected"],
    ["switched-off", "provider_switched_off"],
    ["unavailable", "provider_unavailable"],
    ["needs-api-key", "provider_needs_api_key"],
  ] as const)("a configured provider whose connection is %s answers %s", async (reason, code) => {
    access.state.set("google", reason);
    activate(bundledLikeProviders(executed));

    const { result } = await runWebSearch({ config: searchConfig({ provider: "gemini" }), args: { query: reason } });

    expect(result).toMatchObject({ error: code, reason, provider: "google" });
    expect(executed).toEqual([]);
  });

  it("a configured provider that is connected runs on its connection, with no notice", async () => {
    access.state.set("perplexity", "ok");
    activate(bundledLikeProviders(executed));

    const { result } = await runWebSearch({
      config: searchConfig({ provider: "perplexity" }),
      args: { query: "pplx" },
    });

    expect(result).toEqual({ query: "pplx", provider: "perplexity" });
    expect(executed[0]?.connection?.apiKey).toBe("perplexity-connection-key");
  });
});
