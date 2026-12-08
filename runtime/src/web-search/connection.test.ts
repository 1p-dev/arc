/**
 * A web tool's key and endpoint come from its provider's connection and from
 * nothing else (plan one-provider-connection, phase 4): the seam's account and
 * the providers store's row, never an environment variable or a key or URL in
 * the config. A connection that cannot serve is an answer with the reason as a
 * value, never a throw.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import type { ProviderAccessDeps } from "../agents/providers/provider-access.js";
import type { ProviderRecord } from "../agents/providers/store.js";
import { runInTurnUseScope } from "../agents/turn-use-scope.js";
import type { PlayerOneConfig } from "../config/config.js";
import { connectionEndpoint, connectionUnavailableResult, resolveWebToolConnection } from "./connection.js";

// Inert fixture values, never real keys.
const CONNECTION_KEY = "fixture-brave-connection-key"; // secret-scan-ok: inert fixture
const ENVIRONMENT_KEY = "fixture-brave-environment-key"; // secret-scan-ok: inert fixture
const CONFIG_KEY = "fixture-brave-config-key"; // secret-scan-ok: inert fixture

function row(id: string, fields: Partial<ProviderRecord> = {}): ProviderRecord {
  return { id, type: "openai_compat", enabled: true, discovery: false, position: 0, ...fields };
}

function depsFor(params: {
  profiles?: AuthProfileStore["profiles"];
  rows?: Record<string, ProviderRecord>;
  resolveKey?: ProviderAccessDeps["resolveKey"];
  /** Accounts the operator kept out of web search. */
  keptOutOfWebSearch?: string[];
  /** Accounts whose "Other people's use" is off (T-1207). */
  offForOthers?: string[];
}) {
  const profiles = params.profiles ?? {};
  const resolveKey = vi.fn<ProviderAccessDeps["resolveKey"]>(
    params.resolveKey ??
      (async ({ profileId }) => {
        const profile = profiles[profileId];
        return profile?.type === "api_key" ? profile.key : undefined;
      }),
  );
  return {
    authStore: () => ({
      version: 1,
      profiles,
      accountKindPlaces: Object.fromEntries(
        (params.keptOutOfWebSearch ?? []).map((profileId) => [
          profileId,
          { places: { "web-search": "not_routable" as const } },
        ]),
      ),
      othersUse: Object.fromEntries(
        (params.offForOthers ?? []).map((profileId) => [
          profileId,
          { allowed: false, by: "operator" as const, at: "2026-12-07T10:00:00.000Z" },
        ]),
      ),
    }),
    providerRow: (provider) => params.rows?.[provider],
    resolveKey,
    now: () => 1_700_000_000_000,
  } satisfies ProviderAccessDeps;
}

const braveAccount: AuthProfileStore["profiles"] = {
  "brave:default": { type: "api_key", provider: "brave", key: CONNECTION_KEY },
};

/** A config carrying every retired key and endpoint setting, as a hostile or stale config would. */
const configWithRetiredKeys = {
  tools: {
    web: {
      search: {
        apiKey: CONFIG_KEY,
        brave: { apiKey: CONFIG_KEY, baseUrl: "https://config-endpoint.example.test/v1" },
      },
    },
  },
  plugins: {
    entries: {
      brave: { config: { webSearch: { apiKey: CONFIG_KEY, baseUrl: "https://config-endpoint.example.test/v1" } } },
    },
  },
} as unknown as PlayerOneConfig;

describe("resolveWebToolConnection", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("hands over the connection's key and the registry's endpoint when the provider is connected", async () => {
    const resolved = await resolveWebToolConnection(
      { tool: "web_search (brave)", provider: "brave" },
      depsFor({ profiles: braveAccount }),
    );

    expect(resolved).toEqual({
      ok: true,
      connection: { apiKey: CONNECTION_KEY, baseUrl: "https://api.search.brave.com/res/v1" }, // secret-scan-ok: inert fixture or the connection's key passed on
    });
  });

  it("takes the endpoint from the providers store's row when it names one", async () => {
    const resolved = await resolveWebToolConnection(
      { tool: "web_search (brave)", provider: "brave" },
      depsFor({
        profiles: braveAccount,
        rows: { brave: row("brave", { baseUrl: "https://brave-proxy.example.test/v1/" }) },
      }),
    );

    expect(resolved).toMatchObject({ ok: true, connection: { baseUrl: "https://brave-proxy.example.test/v1/" } });
  });

  it("never uses an environment key: with no account the provider is not connected and no key is read", async () => {
    vi.stubEnv("BRAVE_API_KEY", ENVIRONMENT_KEY);
    const deps = depsFor({});
    const resolved = await resolveWebToolConnection({ tool: "web_search (brave)", provider: "brave" }, deps);

    expect(resolved).toMatchObject({ ok: false, reason: "not-connected" });
    expect(JSON.stringify(resolved)).not.toContain(ENVIRONMENT_KEY);
    expect(deps.resolveKey).not.toHaveBeenCalled();
  });

  it("never uses a key or an endpoint from the config", async () => {
    const unconnected = await resolveWebToolConnection(
      { tool: "web_search (brave)", provider: "brave", config: configWithRetiredKeys },
      depsFor({}),
    );
    expect(unconnected).toMatchObject({ ok: false, reason: "not-connected" });

    const connected = await resolveWebToolConnection(
      { tool: "web_search (brave)", provider: "brave", config: configWithRetiredKeys },
      depsFor({ profiles: braveAccount }),
    );
    expect(connected).toEqual({
      ok: true,
      connection: { apiKey: CONNECTION_KEY, baseUrl: "https://api.search.brave.com/res/v1" }, // secret-scan-ok: inert fixture or the connection's key passed on
    });
  });

  it.each([
    ["not-connected", "provider_not_connected", depsFor({})],
    [
      "switched-off",
      "provider_switched_off",
      depsFor({ profiles: braveAccount, rows: { brave: row("brave", { enabled: false }) } }),
    ],
    [
      "needs-api-key",
      "provider_needs_api_key",
      depsFor({ profiles: { "brave:signin": { type: "token", provider: "brave", token: "fixture-sign-in" } } }), // secret-scan-ok: inert fixture or the connection's key passed on
    ],
    ["unavailable", "provider_unavailable", depsFor({ profiles: braveAccount, resolveKey: async () => undefined })],
  ] as const)(
    "answers %s with the error code %s, the provider and a sentence naming the Accounts page",
    async (reason, code, deps) => {
      const resolved = await resolveWebToolConnection({ tool: "tavily_extract", provider: "brave" }, deps);

      expect(resolved.ok).toBe(false);
      if (resolved.ok) {
        return;
      }
      expect(resolved.reason).toBe(reason);
      expect(resolved.result).toMatchObject({ error: code, provider: "brave", reason });
      expect(String(resolved.result.message)).toMatch(/^tavily_extract cannot run: .*Accounts/);
    },
  );

  it("answers a key that cannot be read as unavailable, never a throw", async () => {
    const resolved = await resolveWebToolConnection(
      { tool: "web_search (brave)", provider: "brave" },
      depsFor({
        profiles: braveAccount,
        resolveKey: async () => {
          throw new Error("vault unreadable");
        },
      }),
    );

    expect(resolved).toMatchObject({ ok: false, reason: "unavailable", result: { error: "provider_unavailable" } });
  });
});

/** What the Tavily and Firecrawl tools and web_fetch's Firecrawl step ask with: the agent named them. */
const NAMED_TOOL_USE = { kind: "web-search", onPurpose: true, automatic: false } as const;

describe("a named web tool asks for a web search account on purpose", () => {
  const KEPT_OUT_KEY = "fixture-kept-out-key"; // secret-scan-ok: inert fixture
  const ROUTABLE_KEY = "fixture-routable-key"; // secret-scan-ok: inert fixture

  it.each([
    ["tavily_search", "tavily"],
    ["tavily_extract", "tavily"],
    ["firecrawl_search", "firecrawl"],
    ["firecrawl_scrape", "firecrawl"],
    ["web_fetch", "firecrawl"],
  ] as const)("%s takes the %s key routable for web search over one kept out of it", async (tool, provider) => {
    // The kept-out key comes first, so a call that names no kind takes it.
    const profiles: AuthProfileStore["profiles"] = {
      [`${provider}:kept-out`]: { type: "api_key", provider, key: KEPT_OUT_KEY },
      [`${provider}:routable`]: { type: "api_key", provider, key: ROUTABLE_KEY },
    };
    const deps = depsFor({ profiles, keptOutOfWebSearch: [`${provider}:kept-out`] });
    await expect(resolveWebToolConnection({ tool, provider }, deps)).resolves.toMatchObject({
      ok: true,
      connection: { apiKey: KEPT_OUT_KEY }, // secret-scan-ok: inert fixture
    });

    await expect(resolveWebToolConnection({ tool, provider, use: NAMED_TOOL_USE }, deps)).resolves.toMatchObject({
      ok: true,
      connection: { apiKey: ROUTABLE_KEY }, // secret-scan-ok: inert fixture
    });
  });

  it.each([
    ["tavily_search", "tavily"],
    ["tavily_extract", "tavily"],
    ["firecrawl_search", "firecrawl"],
    ["firecrawl_scrape", "firecrawl"],
    ["web_fetch", "firecrawl"],
  ] as const)("%s still runs on a %s key kept out of web search when it is the only one", async (tool, provider) => {
    const deps = depsFor({
      profiles: { [`${provider}:kept-out`]: { type: "api_key", provider, key: KEPT_OUT_KEY } },
      keptOutOfWebSearch: [`${provider}:kept-out`],
    });
    await expect(resolveWebToolConnection({ tool, provider, use: NAMED_TOOL_USE }, deps)).resolves.toMatchObject({
      ok: true,
      connection: { apiKey: KEPT_OUT_KEY }, // secret-scan-ok: inert fixture
    });
    // Web search choosing the provider by itself would be refused.
    await expect(
      resolveWebToolConnection({ tool, provider, use: { kind: "web-search", automatic: true } }, deps),
    ).resolves.toMatchObject({ ok: false, reason: "kept-out" });
  });
});

describe("a web tool in an outsider's turn (T-1207)", () => {
  const WORK_KEY = "fixture-brave-work-key"; // secret-scan-ok: inert fixture
  const accounts: AuthProfileStore["profiles"] = {
    "brave:work": { type: "api_key", provider: "brave", key: WORK_KEY, metadata: { displayName: "Studio key" } },
    "brave:spare": { type: "api_key", provider: "brave", key: CONNECTION_KEY },
  };
  const onlyWork: AuthProfileStore["profiles"] = { "brave:work": accounts["brave:work"] };
  const OUTSIDE = { unattended: false, outside: true };
  const INSIDE = { unattended: false, outside: false };
  const resolve = (profiles: AuthProfileStore["profiles"]) =>
    resolveWebToolConnection(
      { tool: "web_search (brave)", provider: "brave" },
      depsFor({ profiles, offForOthers: ["brave:work"] }),
    );

  it("runs on the next account that is on, never the one off for others", async () => {
    const resolved = await runInTurnUseScope(OUTSIDE, () => resolve(accounts));
    expect(resolved).toMatchObject({ ok: true, connection: { apiKey: CONNECTION_KEY } });
  });

  it("is refused with the reason only, naming no account, when no account that is on can serve", async () => {
    const resolved = await runInTurnUseScope(OUTSIDE, () => resolve(onlyWork));
    expect(resolved.ok).toBe(false);
    expect(resolved.ok ? undefined : resolved.result).toMatchObject({ error: "provider_not_for_others" });
    const message = String(resolved.ok ? "" : resolved.result.message);
    expect(message).toContain("This isn't used for other people's chats.");
    expect(message).not.toMatch(/Studio key|turn it on|Turn it on|account window/);
  });

  it("runs the operator's own turn on that account", async () => {
    const resolved = await runInTurnUseScope(INSIDE, () => resolve(onlyWork));
    expect(resolved).toMatchObject({ ok: true, connection: { apiKey: WORK_KEY } });
  });
});

describe("connectionEndpoint", () => {
  it("uses the connection's endpoint with every trailing slash taken off", () => {
    expect(
      connectionEndpoint({ apiKey: "k", baseUrl: "https://proxy.example.test/v1///" }, "https://default.test"),
    ).toBe("https://proxy.example.test/v1");
  });

  it("falls back to the provider's own default when the connection names none, or a blank one", () => {
    expect(connectionEndpoint({ apiKey: "k" }, "https://api.default.test/v1/")).toBe("https://api.default.test/v1");
    expect(connectionEndpoint({ apiKey: "k", baseUrl: "   " }, "https://api.default.test/v1")).toBe(
      "https://api.default.test/v1",
    );
  });
});

describe("connectionUnavailableResult", () => {
  it("carries the reason as a value, so a caller never reads the sentence", () => {
    expect(
      connectionUnavailableResult({ tool: "web_search (exa)", provider: "exa", reason: "not-connected" }),
    ).toMatchObject({ error: "provider_not_connected", provider: "exa", reason: "not-connected" });
  });
});
