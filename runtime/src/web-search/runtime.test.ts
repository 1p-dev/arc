import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import type { ProviderAccessReason, ProviderAccessUse } from "../agents/providers/provider-access.js";
import {
  closeRoutingStore,
  setModelSwitch,
  setRoutingDbPathForTests,
  writeKindLists,
} from "../agents/routing/store.js";
import { classifyToolError } from "../agents/tools/tool-error-context.js";
import { buildUnsupportedSearchFilterResponse } from "../agents/tools/web-search-provider-common.js";
import { curatedDefaultFor } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { createEmptyPluginRegistry } from "../plugins/registry.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import type { PluginWebSearchProviderEntry, WebSearchConnection } from "../plugins/types.js";
import { resolveWebSearchProviderId, runWebSearch, webSearchCandidates } from "./runtime.js";
import type { WebSearchKindSources } from "./search-kind.js";

// The provider access seam, as each test connects it: a provider answers with
// its reason, or serves with its connection's key and endpoint. Unlisted means
// not connected.
const access = vi.hoisted(() => ({
  state: new Map<string, ProviderAccessReason | "ok">(),
  /** Providers the list saw as serving, whose connection is gone when the search runs. */
  vanished: new Set<string>(),
  /** Providers whose every key is kept out of web search: a call the list chose is refused, one on purpose serves. */
  keptOut: new Set<string>(),
  /** What each call asked the seam for, in order. */
  uses: [] as Array<{ provider: string } & ProviderAccessUse>,
}));

vi.mock("../agents/providers/provider-access.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/providers/provider-access.js")>();
  const stateOf = (provider: string) => access.state.get(provider) ?? "not-connected";
  return {
    ...actual,
    providerAccessStatus: ({ provider }: { provider: string }) => {
      const state = stateOf(provider);
      return state === "ok"
        ? { ok: true, provider, profileId: `${provider}:default` }
        : { ok: false, provider, reason: state, ...turnRefusalOf(provider, state) };
    },
    resolveProviderAccess: async ({
      provider,
      kind,
      onPurpose,
      automatic,
      allowed,
    }: { provider: string } & ProviderAccessUse) => {
      access.uses.push({ provider, kind, onPurpose, automatic, ...(allowed ? { allowed } : {}) });
      if (access.keptOut.has(provider) && kind === "web-search" && automatic && !onPurpose) {
        return { ok: false, provider, reason: "kept-out" };
      }
      const state = access.vanished.has(provider) ? "not-connected" : stateOf(provider);
      return state === "ok"
        ? {
            ok: true,
            provider,
            apiKey: `${provider}-connection-key`, // secret-scan-ok: inert fixture or the connection's key passed on
            baseUrl: `https://${provider}.connection.test/v1`,
            profileId: `${provider}:default`,
          } // secret-scan-ok: inert fixture
        : { ok: false, provider, reason: state, ...turnRefusalOf(provider, state) };
    },
  };
});

/** What the seam adds to a refusal for this turn (T-1207): the refused account and its sentence naming it. */
function turnRefusalOf(provider: string, state: string): { profileId?: string; message?: string } {
  return state === "not-for-others"
    ? {
        profileId: `${provider}:work`,
        message: `${provider} (Work) is not used for other people's work. Turn it on in its account window.`,
      }
    : {};
}

type Executed = { provider: string; connection?: WebSearchConnection; args?: Record<string, unknown> };

/** A search provider as the bundled ones register; its execute records the connection it was handed. */
function searchProvider(
  params: {
    id: string;
    connection?: string;
    order: number;
    fails?: string;
    parameters?: Record<string, unknown>;
    rejectUnsupportedFilters?: boolean;
  },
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
      parameters: params.parameters ?? {},
      execute: async (args, connection) => {
        executed.push({ provider: params.id, connection, args: { ...args } });
        if (params.rejectUnsupportedFilters) {
          const refused = buildUnsupportedSearchFilterResponse(args, params.id);
          if (refused) {
            return refused;
          }
        }
        if (params.fails) {
          throw new Error(params.fails);
        }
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

const NO_SOURCES: WebSearchKindSources = {
  stored: () => ({ routable: [], notRoutable: [] }),
  providerOrder: () => [],
  ignored: () => new Set(),
};

describe("web search runs on its provider's connection", () => {
  let executed: Executed[];

  beforeEach(() => {
    executed = [];
    access.state.clear();
    access.vanished.clear();
    access.keptOut.clear();
    access.uses.length = 0;
    setRoutingDbPathForTests(":memory:");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    setActivePluginRegistry(createEmptyPluginRegistry());
    closeRoutingStore();
    setRoutingDbPathForTests(null);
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
        args: { query: "first connected" },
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
    expect(String(result.notice)).toContain("Accounts page");
    expect(executed).toEqual([{ provider: "duckduckgo", connection: undefined, args: { query: "nothing connected" } }]);
  });

  it("an environment key or a config key never makes a provider usable", () => {
    vi.stubEnv("BRAVE_API_KEY", "fixture-brave-environment-key"); // secret-scan-ok: inert fixture
    const keyed = searchConfig({
      apiKey: "fixture-brave-config-key", // secret-scan-ok: inert fixture
      brave: { apiKey: "fixture-brave-config-key" }, // secret-scan-ok: inert fixture
      perplexity: { apiKey: "fixture-pplx-config-key" }, // secret-scan-ok: inert fixture
    });

    expect(resolveWebSearchProviderId({ config: keyed, providers: bundledLikeProviders(executed) })).toBe("duckduckgo");
  });

  it("an old tools.web.search.provider in the config chooses nothing: the lists do", async () => {
    access.state.set("brave", "ok");
    access.state.set("google", "ok");
    activate(bundledLikeProviders(executed));
    const { provider } = await runWebSearch({ config: searchConfig({ provider: "gemini" }), args: { query: "x" } });
    expect(provider).toBe("brave");
  });

  it("a provider placed first that is not connected is passed over, and the next connected one answers", async () => {
    await writeKindLists("web-search", { routable: ["brave"], notRoutable: [] });
    access.state.set("google", "ok");
    activate(bundledLikeProviders(executed));

    const { provider, result } = await runWebSearch({ config: {}, args: { query: "placed brave" } });

    expect(provider).toBe("gemini");
    expect(result).toMatchObject({ query: "placed brave", provider: "gemini" });
    // The operator placed it, so the answer says it was passed over, as a speech provider's does.
    expect(String(result.notice)).toContain("brave (not-connected)");
    expect(executed.map((entry) => entry.provider)).toEqual(["gemini"]);
  });

  it("says so when a provider ahead in the list is switched off, and says nothing of one never connected", async () => {
    access.state.set("brave", "switched-off");
    access.state.set("google", "ok");
    activate(bundledLikeProviders(executed));

    const { provider, result } = await runWebSearch({ config: {}, args: { query: "brave off" } });

    expect(provider).toBe("gemini");
    expect(result).toMatchObject({ query: "brave off", provider: "gemini" });
    expect(String(result.notice)).toContain("brave (switched-off)");
    expect(String(result.notice)).toContain("next provider in the Web Search list");

    // Nothing switched off: a provider that was never connected is not named.
    access.state.set("brave", "not-connected");
    const quiet = await runWebSearch({ config: {}, args: { query: "brave never" } });
    expect(quiet.result).toEqual({ query: "brave never", provider: "gemini" });
  });

  it("a provider refused for an outsider's turn falls to DuckDuckGo, and the answer names the account, never 'not connected' (T-1207)", async () => {
    access.state.set("brave", "not-for-others");
    activate(bundledLikeProviders(executed));

    const { provider, result } = await runWebSearch({ config: {}, args: { query: "outsider" } });

    expect(provider).toBe("duckduckgo");
    expect(String(result.notice)).toContain("brave (Work) is not used for other people's work.");
    expect(String(result.notice)).toContain("this answer is from duckduckgo");
    expect(String(result.notice)).not.toContain("No search provider is connected");
    expect(executed.map((entry) => entry.provider)).toEqual(["duckduckgo"]);
  });

  it("a call naming a provider refused for this turn is refused, naming the account (T-1207)", async () => {
    access.state.set("brave", "not-for-others");
    activate(bundledLikeProviders(executed));

    const { result } = await runWebSearch({ config: {}, providerId: "brave", args: { query: "named" } });

    expect(result).toMatchObject({ error: "provider_not_for_others", reason: "not-for-others" });
    expect(String(result.message)).toContain("brave (Work) is not used for other people's work.");
    expect(executed).toEqual([]);
  });

  it("a provider placed first that is connected runs on its connection, with no notice", async () => {
    await writeKindLists("web-search", { routable: ["perplexity"], notRoutable: [] });
    access.state.set("perplexity", "ok");
    access.state.set("brave", "ok");
    activate(bundledLikeProviders(executed));

    const { provider, result } = await runWebSearch({ config: {}, args: { query: "pplx" } });

    expect(provider).toBe("perplexity");
    expect(result).toEqual({ query: "pplx", provider: "perplexity" });
    expect(executed[0]?.connection?.apiKey).toBe("perplexity-connection-key");
  });

  it("never tries a provider in the Not routable list", async () => {
    await writeKindLists("web-search", { routable: [], notRoutable: ["brave"] });
    access.state.set("brave", "ok");
    access.state.set("google", "ok");
    activate(bundledLikeProviders(executed));

    expect((await runWebSearch({ config: {}, args: { query: "q" } })).provider).toBe("gemini");
  });

  it("answers with what it passed over when nothing in the routable list can serve", async () => {
    await writeKindLists("web-search", { routable: [], notRoutable: ["duckduckgo"] });
    activate(bundledLikeProviders(executed));

    const { result } = await runWebSearch({ config: {}, args: { query: "q" } });

    expect(result).toMatchObject({ error: "no_routable_search_provider" });
    expect(String(result.message)).toContain("Web Search list");
    expect(executed).toEqual([]);
  });

  it("a tool built while nothing could serve looks again when it runs", async () => {
    await writeKindLists("web-search", { routable: [], notRoutable: ["duckduckgo"] });
    activate(bundledLikeProviders(executed));
    const { resolveWebSearchDefinition } = await import("./runtime.js");
    const resolved = resolveWebSearchDefinition({ config: {}, preferRuntimeProviders: true });
    const none = await resolved?.definition.execute({ query: "before" });
    expect(none).toMatchObject({ error: "no_routable_search_provider" });
    access.state.set("brave", "ok");
    expect(await resolved?.definition.execute({ query: "after" })).toEqual({ query: "after", provider: "brave" });
  });

  it("DuckDuckGo placed first on purpose answers without an apology", async () => {
    await writeKindLists("web-search", { routable: ["duckduckgo"], notRoutable: [] });
    access.state.set("brave", "ok");
    activate(bundledLikeProviders(executed));

    const { provider, result } = await runWebSearch({ config: {}, args: { query: "ddg" } });

    expect(provider).toBe("duckduckgo");
    expect(result).toEqual({ query: "ddg", provider: "duckduckgo" });
  });

  describe("when the first provider fails", () => {
    const failing = (): PluginWebSearchProviderEntry[] => [
      searchProvider({ id: "brave", connection: "brave", order: 10, fails: "Brave API error (500)" }, executed),
      searchProvider({ id: "gemini", connection: "google", order: 20 }, executed),
      searchProvider({ id: "duckduckgo", order: 100 }, executed),
    ];

    it("is answered by the next, which says so", async () => {
      access.state.set("brave", "ok");
      access.state.set("google", "ok");
      activate(failing());

      const { provider, result } = await runWebSearch({ config: {}, args: { query: "failover" } });

      expect(provider).toBe("brave");
      expect(result).toMatchObject({ query: "failover", provider: "gemini" });
      expect(String(result.notice)).toContain("brave");
      expect(String(result.notice)).toContain("Brave API error (500)");
      expect(String(result.notice)).toContain("gemini");
      expect(executed.map((entry) => entry.provider)).toEqual(["brave", "gemini"]);
    });

    it("falls through to DuckDuckGo, last, saying that the connected ones failed", async () => {
      access.state.set("brave", "ok");
      activate(failing().filter((entry) => entry.id !== "gemini"));

      const { result } = await runWebSearch({ config: {}, args: { query: "to ddg" } });

      expect(result).toMatchObject({ provider: "duckduckgo" });
      expect(String(result.notice)).toContain("Brave API error (500)");
    });

    it("is the first provider's own error when every provider failed", async () => {
      access.state.set("brave", "ok");
      access.state.set("google", "ok");
      activate([
        searchProvider({ id: "brave", connection: "brave", order: 10, fails: "Brave API error (500)" }, executed),
        searchProvider({ id: "gemini", connection: "google", order: 20, fails: "Gemini API error (503)" }, executed),
      ]);

      await expect(runWebSearch({ config: {}, args: { query: "all fail" } })).rejects.toThrow("Brave API error (500)");
      expect(executed.map((entry) => entry.provider)).toEqual(["brave", "gemini"]);
    });

    it("moves on from a connection that stopped serving between the list and the call", async () => {
      access.state.set("brave", "ok");
      access.state.set("google", "ok");
      access.vanished.add("brave");
      activate(failing());

      const { result } = await runWebSearch({ config: {}, args: { query: "raced" } });

      expect(result).toMatchObject({ provider: "gemini" });
      expect(String(result.notice)).toContain("brave (not-connected)");
      expect(executed.map((entry) => entry.provider)).toEqual(["gemini"]);
    });

    it("drops country and language on failover and names them in the notice", async () => {
      access.state.set("brave", "ok");
      access.state.set("google", "ok");
      activate([
        searchProvider(
          { id: "brave", connection: "brave", order: 10, fails: "Brave Search API error (429): Rate limit exceeded" },
          executed,
        ),
        searchProvider({ id: "gemini", connection: "google", order: 20, rejectUnsupportedFilters: true }, executed),
      ]);

      const { result } = await runWebSearch({
        config: {},
        args: { query: "news", country: "MT", language: "en" },
      });

      expect(result).toMatchObject({ query: "news", provider: "gemini" });
      expect(result).not.toHaveProperty("error");
      expect(result).not.toHaveProperty("country");
      expect(result).not.toHaveProperty("language");
      expect(String(result.notice)).toContain("The country and language filters were dropped");
      expect(String(result.notice)).toContain("gemini");
    });

    it("drops country when failing over to a provider whose schema omits it, and names it", async () => {
      access.state.set("brave", "ok");
      activate([
        searchProvider(
          { id: "brave", connection: "brave", order: 10, fails: "Brave Search API error (429): Rate limit exceeded" },
          executed,
        ),
        searchProvider(
          { id: "duckduckgo", order: 100, parameters: { properties: { query: {}, count: {} } } },
          executed,
        ),
      ]);

      const { result } = await runWebSearch({ config: {}, args: { query: "local", country: "MT" } });

      expect(result).toMatchObject({ query: "local", provider: "duckduckgo" });
      expect(executed.at(-1)?.args).toEqual({ query: "local" });
      expect(String(result.notice)).toContain("The country filter was dropped");
    });

    it("never drops freshness or dates on failover, passing over unsupported providers", async () => {
      access.state.set("brave", "ok");
      access.state.set("google", "ok");
      access.state.set("perplexity", "ok");
      activate([
        searchProvider(
          { id: "brave", connection: "brave", order: 10, fails: "Brave Search API error (429): Rate limit exceeded" },
          executed,
        ),
        searchProvider({ id: "gemini", connection: "google", order: 20, rejectUnsupportedFilters: true }, executed),
        searchProvider({ id: "perplexity", connection: "perplexity", order: 50 }, executed),
      ]);

      const { result } = await runWebSearch({
        config: {},
        args: { query: "today", country: "MT", freshness: "day" },
      });

      expect(result).toMatchObject({ query: "today", country: "MT", freshness: "day", provider: "perplexity" });
      expect(String(result.notice)).not.toContain("dropped");
    });

    it("never falls through to DuckDuckGo on a date filter when Brave is at its limit", async () => {
      access.state.set("brave", "ok");
      access.state.set("google", "ok");
      activate([
        searchProvider(
          { id: "brave", connection: "brave", order: 10, fails: "Brave Search API error (429): Rate limit exceeded" },
          executed,
        ),
        searchProvider({ id: "gemini", connection: "google", order: 20, rejectUnsupportedFilters: true }, executed),
        searchProvider(
          { id: "duckduckgo", order: 100, parameters: { properties: { query: {}, count: {} } } },
          executed,
        ),
      ]);

      const error = await runWebSearch({
        config: {},
        args: { query: "today", country: "MT", date_after: "2026-12-01" },
      }).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).toContain("brave is at its rate limit");
      expect(message).toContain("no other search provider in the list could search with date filtering");
      expect(message).toContain("Try again shortly.");
      expect(classifyToolError(message)).toEqual({ kind: "transient", retriable: true });
      expect(executed.map((entry) => entry.provider)).not.toContain("duckduckgo");
    });

    it("does not claim no other provider supports dates when another date-capable provider failed", async () => {
      access.state.set("brave", "ok");
      access.state.set("perplexity", "ok");
      activate([
        searchProvider(
          { id: "brave", connection: "brave", order: 10, fails: "Brave Search API error (429): Rate limit exceeded" },
          executed,
        ),
        searchProvider(
          {
            id: "perplexity",
            connection: "perplexity",
            order: 50,
            parameters: { properties: { query: {}, date_after: {} } },
            fails: "Perplexity Search API error (500): Internal error",
          },
          executed,
        ),
        searchProvider(
          { id: "duckduckgo", order: 100, parameters: { properties: { query: {}, count: {} } } },
          executed,
        ),
      ]);

      const error = await runWebSearch({
        config: {},
        args: { query: "today", date_after: "2026-12-01" },
      }).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).toContain("brave is at its rate limit");
      expect(message).toContain("no other search provider in the list could search with date filtering");
      expect(message).toContain("Try again shortly.");
      expect(message).not.toMatch(/supports/i);
      expect(executed.map((entry) => entry.provider)).toEqual(["brave", "perplexity"]);
    });

    it("throws the first provider's error unchanged on a non-rate-limit date-filter failure", async () => {
      access.state.set("brave", "ok");
      access.state.set("google", "ok");
      activate([
        searchProvider(
          { id: "brave", connection: "brave", order: 10, fails: "Brave Search API error (401): Invalid API key" },
          executed,
        ),
        searchProvider({ id: "gemini", connection: "google", order: 20, rejectUnsupportedFilters: true }, executed),
        searchProvider(
          { id: "duckduckgo", order: 100, parameters: { properties: { query: {}, count: {} } } },
          executed,
        ),
      ]);

      const error = await runWebSearch({
        config: {},
        args: { query: "today", date_after: "2026-12-01" },
      }).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).toBe("Brave Search API error (401): Invalid API key");
      expect(message).not.toContain("Try again shortly");
      expect(executed.map((entry) => entry.provider)).not.toContain("duckduckgo");
    });

    it("keeps the refusal when a provider that rejects country is named on purpose", async () => {
      access.state.set("google", "ok");
      activate([
        searchProvider({ id: "gemini", connection: "google", order: 20, rejectUnsupportedFilters: true }, executed),
      ]);

      const { result } = await runWebSearch({
        config: {},
        providerId: "gemini",
        args: { query: "news", country: "MT" },
      });

      expect(result).toMatchObject({ error: "unsupported_country" });
    });

    it("keeps the refusal when the first provider rejects country without failover", async () => {
      access.state.set("google", "ok");
      activate([
        searchProvider({ id: "gemini", connection: "google", order: 20, rejectUnsupportedFilters: true }, executed),
      ]);

      const { result } = await runWebSearch({
        config: {},
        args: { query: "news", country: "MT" },
      });

      expect(result).toMatchObject({ error: "unsupported_country" });
    });
  });

  // Frank, 2026-11-14: no automatic part uses a non-routable model by its own choice.
  it("never runs a search the list chose on a key kept out of web search, an allowed row's included; a call that names it does", async () => {
    access.state.set("brave", "ok");
    access.state.set("google", "ok");
    access.keptOut.add("brave");
    activate([
      searchProvider({ id: "brave", connection: "brave", order: 10 }, executed),
      searchProvider({ id: "gemini", connection: "google", order: 20 }, executed),
    ]);

    await runWebSearch({ config: {}, args: { query: "chosen by the list" } });
    expect(executed.map((entry) => entry.provider)).toEqual(["gemini"]);
    expect(access.uses[0]).toEqual({ provider: "brave", kind: "web-search", onPurpose: false, automatic: true });

    executed.length = 0;
    await runWebSearch({ config: {}, providerId: "brave", args: { query: "named" } });
    expect(executed.map((entry) => entry.provider)).toEqual(["brave"]);
    expect(access.uses.at(-1)).toEqual({ provider: "brave", kind: "web-search", onPurpose: true, automatic: false });

    executed.length = 0;
    // Allowed, the row is still the list's own choice: the seam takes a kept-out key for it only if it cannot bill
    // (Frank, 2026-11-16), so it is told the row is allowed and refuses this one.
    setModelSwitch("web-search", "brave", "always");
    await runWebSearch({ config: {}, args: { query: "allowed" } });
    expect(executed.map((entry) => entry.provider)).toEqual(["gemini"]);
    expect(access.uses.find((use) => use.provider === "brave" && use.allowed)).toMatchObject({
      onPurpose: false,
      automatic: true,
      allowed: true,
    });
  });

  it("a call that names its provider is a choice on purpose: that one, with no fallback", async () => {
    access.state.set("google", "ok");
    activate([
      searchProvider({ id: "brave", connection: "brave", order: 10, fails: "Brave API error (500)" }, executed),
      searchProvider({ id: "gemini", connection: "google", order: 20 }, executed),
    ]);
    access.state.set("brave", "ok");

    await expect(runWebSearch({ config: {}, providerId: "brave", args: { query: "named" } })).rejects.toThrow(
      "Brave API error (500)",
    );
    expect(executed.map((entry) => entry.provider)).toEqual(["brave"]);
  });
});

describe("which search providers the list tries", () => {
  const providers = () => [
    searchProvider({ id: "brave", connection: "brave", order: 10 }, []),
    searchProvider({ id: "gemini", connection: "google", order: 20 }, []),
    searchProvider({ id: "duckduckgo", order: 100 }, []),
  ];
  const ids = (sources: Partial<WebSearchKindSources>, config?: PlayerOneConfig) =>
    webSearchCandidates({ providers: providers(), config, sources: { ...NO_SOURCES, ...sources } }).candidates.map(
      (entry) => entry.id,
    );

  beforeEach(() => {
    access.state.clear();
    access.state.set("brave", "ok");
    access.state.set("google", "ok");
  });

  it("is the plugins' declared order with the provider that needs no key last", () => {
    expect(ids({})).toEqual(["brave", "gemini", "duckduckgo"]);
  });

  it("puts the operator's provider order first among the connected ones, and DuckDuckGo still last", () => {
    expect(ids({ providerOrder: () => ["google", "brave"] })).toEqual(["gemini", "brave", "duckduckgo"]);
  });

  it("passes over a model the operator ignored", () => {
    const model = curatedDefaultFor("google", "web-search");
    expect(model).toBeDefined();
    expect(ids({ ignored: () => new Set([`google/${model}`]) })).toEqual(["brave", "duckduckgo"]);
  });

  it("passes over a provider that is switched off", () => {
    access.state.set("brave", "switched-off");
    expect(ids({})).toEqual(["gemini", "duckduckgo"]);
  });

  it("never picks by itself a provider whose every key is kept out of web search: it is in the lower list", () => {
    const store = {
      version: 1,
      profiles: { "brave:default": { type: "api_key", provider: "brave", key: "fixture-key" } }, // secret-scan-ok: inert fixture
      accountKindPlaces: { "brave:default": { places: { "web-search": "not_routable" } } },
    } as unknown as AuthProfileStore;
    const { candidates, order } = webSearchCandidates({
      providers: providers(),
      sources: NO_SOURCES,
      authStore: store,
    });
    expect(candidates.map((entry) => entry.id)).toEqual(["gemini", "duckduckgo"]);
    expect(order.notRoutable.find((state) => state.row.key === "brave")).toMatchObject({
      kept: { drop: "account_not_routable" },
      decidedBy: "account",
    });
  });
});
