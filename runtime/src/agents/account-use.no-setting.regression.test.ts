import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { AuthProfileStore, VirtualAccountCredential } from "./auth-profiles/types.js";

// Use in Arc (T-1206), no regression for an account nobody has set: Roll 84's gate. An `anthropic` API key, an
// `openai-codex` sign-in and a router Claude copy, in a raw per-agent store that no upgrade has touched (no use maps,
// no `accountUseSince`), are chosen, keyed, metered and failed over exactly as before the switches. Every assertion
// here holds at the base too: this file imports nothing the switches added, so it runs unchanged on main to show it.
// The same file after the upgrade (#1021's account-use-upgrade.ts) is #1021's to add.

vi.mock("./auth-profiles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./auth-profiles.js")>();
  return { ...actual, ensureAuthProfileStore: vi.fn() };
});

const usage = vi.hoisted(() => ({
  usageKey: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ ok: false, linked: false })),
}));
vi.mock("../gateway/router-panel/usage-key.js", () => ({
  resolveRouterManagementUsageKey: usage.usageKey,
}));

const { ensureAuthProfileStore } = await import("./auth-profiles.js");
const { clearRuntimeAuthProfileStoreSnapshots, replaceRuntimeAuthProfileStoreSnapshots } =
  await import("./auth-profiles.js");
const { resolveAuthProfileOrder, resolveAuthProfileOrderForUse } = await import("./auth-profiles/order.js");
const { evaluateAvailability } = await import("./availability/evaluate.js");
const { resolveApiKeyForProvider } = await import("./model-auth.js");
const { runWithModelFallback, _probeThrottleInternals } = await import("./model-fallback.js");
const { providerAccessDepsForStore, providerAccessStatus, resolveProviderAccess } =
  await import("./providers/provider-access.js");
const { clearVirtualAccountAdaptersForTests, registerVirtualAccountAdapter } =
  await import("./providers/virtual-account-adapter.js");
const { makeModelFallbackCfg, resetModelFallbackFixture } =
  await import("./test-helpers/model-fallback-config-fixture.js");
const { resolveProviderAuths } = await import("../infra/provider-usage.auth.js");

const NOW = 1_796_165_000_000;
const COOL_UNTIL = NOW + 2 * 60 * 60 * 1000;
const ROUTER_KEY = "test-router-client-key"; // secret-scan-ok: inert fixture
const MANAGEMENT_KEY = "test-router-management-key"; // secret-scan-ok: inert fixture

type Case = {
  name: string;
  provider: string;
  model: string;
  account: string;
  sibling: string;
  profiles: AuthProfileStore["profiles"];
};

function routerCopy(ref: string): VirtualAccountCredential {
  return {
    type: "api_key",
    provider: "anthropic",
    key: ROUTER_KEY,
    accountKind: "subscription",
    servedModels: ["claude-opus-5-5"],
    servedKinds: ["chat", "image-description", "pdf-reading"],
    display: { plan: "max", status: "active" },
    via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: ref, ref, label: "CLIProxyAPI" },
  };
}

function signIn(provider: string, access: string) {
  return { type: "oauth" as const, provider, access, refresh: `${access}-refresh`, expires: NOW + 86_400_000 };
}

const CASES: Case[] = [
  {
    name: "an anthropic API key",
    provider: "anthropic",
    model: "claude-opus-5-5",
    account: "anthropic:key-a",
    sibling: "anthropic:key-b",
    profiles: {
      "anthropic:key-a": { type: "api_key", provider: "anthropic", key: "test-anthropic-a" }, // secret-scan-ok
      "anthropic:key-b": { type: "api_key", provider: "anthropic", key: "test-anthropic-b" }, // secret-scan-ok
    },
  },
  {
    name: "an openai-codex sign-in",
    provider: "openai-codex",
    model: "gpt-6-sol",
    account: "openai-codex:a",
    sibling: "openai-codex:b",
    profiles: {
      "openai-codex:a": signIn("openai-codex", "test-codex-a"), // secret-scan-ok
      "openai-codex:b": signIn("openai-codex", "test-codex-b"), // secret-scan-ok
    },
  },
  {
    name: "a router Claude copy",
    provider: "anthropic",
    model: "claude-opus-5-5",
    account: "anthropic:via:cliproxy:c1",
    sibling: "anthropic:via:cliproxy:c2",
    profiles: {
      "cliproxy:default": { type: "api_key", provider: "cliproxy", key: ROUTER_KEY }, // secret-scan-ok
      "anthropic:via:cliproxy:c1": routerCopy("c1"),
      "anthropic:via:cliproxy:c2": routerCopy("c2"),
    },
  },
];

/** (a) The raw per-agent store as it was before the switches: no use maps, no upgrade mark. */
function rawStore(c: Case, extra: Partial<AuthProfileStore> = {}): AuthProfileStore {
  const store: AuthProfileStore = {
    version: 1,
    profiles: structuredClone(c.profiles),
    order: { [c.provider]: [c.account, c.sibling] },
    ...extra,
  };
  for (const key of ["arcUse", "agentUse", "unattendedUse", "othersUse", "accountUseSince"]) {
    expect(store).not.toHaveProperty(key);
  }
  return store;
}

function registerRouter(): void {
  registerVirtualAccountAdapter({
    id: "cliproxy",
    listAccounts: async () => [],
    nameAccounts: async () => ({ ok: true, results: [] }),
    prepareRequest: () => ({
      baseUrl: "http://127.0.0.1:8317",
      api: "anthropic-messages",
      token: ROUTER_KEY, // secret-scan-ok: test fixture
      wireModelId: "claude-opus-5-5",
      headers: {},
    }),
    fetchAccountUsage: async () => ({ provider: "anthropic" as never, displayName: "Claude", windows: [] }),
    classifyError: () => ({
      kind: "upstream_error",
      retryable: false,
      reason: "err",
      trace: { connectionProfileId: "cliproxy:default" },
    }),
    connectionHealth: () => ({ healthy: true }),
  });
}

describe.each(CASES)("$name with no Use in Arc setting, in a store no upgrade touched", (c) => {
  let realDateNow: () => number;

  beforeEach(() => {
    clearVirtualAccountAdaptersForTests();
    clearRuntimeAuthProfileStoreSnapshots();
    registerRouter();
    usage.usageKey.mockResolvedValue({ ok: true, secret: MANAGEMENT_KEY, routerRoot: "https://router.example.test" });
    realDateNow = Date.now;
    Date.now = vi.fn(() => NOW);
    _probeThrottleInternals.lastProbeAttempt.clear();
  });

  afterEach(() => {
    Date.now = realDateNow;
    clearVirtualAccountAdaptersForTests();
    clearRuntimeAuthProfileStoreSnapshots();
    resetModelFallbackFixture();
    vi.mocked(ensureAuthProfileStore).mockReset();
  });

  it("1. gets an automatic verdict that picks it", () => {
    const verdict = evaluateAvailability(
      { kind: "chat", modelRef: { provider: c.provider, model: c.model }, caller: "automatic", now: NOW },
      {
        store: rawStore(c),
        providers: [],
        readPool: () => undefined,
        readLegacyProviderOrder: () => [],
        ignoredModelKeys: new Set(),
        modelSwitches: { allowed: [], blocked: [], off: [] },
        getAdapter: () => ({ connectionHealth: () => ({ healthy: true }) }),
        isExtensionInstalled: () => true,
        now: () => NOW,
      },
    );
    expect(verdict.pickable).toBe(true);
    expect(verdict.readyProfiles).toContain(c.account);
  });

  it("2. is in the order: plain, a named pin and a rule's model@profile", () => {
    const store = rawStore(c);
    expect(resolveAuthProfileOrder({ store, provider: c.provider })).toEqual([c.account, c.sibling]);
    expect(
      resolveAuthProfileOrderForUse({ store, provider: c.provider, routableFor: "chat", use: "automatic" }).order,
    ).toEqual([c.account, c.sibling]);
    const pinned = resolveAuthProfileOrderForUse({
      store,
      provider: c.provider,
      routableFor: "chat",
      named: [c.sibling],
      preferredProfile: c.sibling,
    }).order;
    expect(pinned[0]).toBe(c.sibling);
    expect(pinned).toContain(c.account);
    expect(
      resolveAuthProfileOrderForUse({
        store,
        provider: c.provider,
        routableFor: "chat",
        modelId: c.model,
        named: [c.account],
        allowedProfiles: [c.account],
      }).order,
    ).toEqual([c.account]);
  });

  it("3. gets its key, named and unnamed, and through provider access", async () => {
    const store = rawStore(c);
    const named = await resolveApiKeyForProvider({ provider: c.provider, profileId: c.account, store });
    expect(named.profileId).toBe(c.account);
    expect(named.apiKey).toBeTruthy();
    const unnamed = await resolveApiKeyForProvider({ provider: c.provider, store, routableFor: "chat" });
    expect(unnamed.profileId).toBe(c.account);

    const deps = { ...providerAccessDepsForStore(store), providerRow: () => undefined, now: () => NOW };
    const status = providerAccessStatus({ provider: c.provider, preferredProfile: c.account, kind: "chat" }, deps);
    if (store.profiles[c.account]?.type === "api_key" && !c.account.includes(":via:")) {
      // A direct key serves provider access, as before.
      expect(status).toEqual({ ok: true, provider: c.provider, profileId: c.account });
      const access = await resolveProviderAccess(
        { provider: c.provider, preferredProfile: c.account, kind: "chat" },
        deps,
      );
      expect(access).toMatchObject({ ok: true, profileId: c.account, apiKey: "test-anthropic-a" }); // secret-scan-ok
    } else {
      // A sign-in or a subscription copy never served API-key-only access: the same answer as before.
      expect(status).toEqual({ ok: false, provider: c.provider, reason: "needs-api-key" });
    }
  });

  it("4. is metered: its usage read is made", async () => {
    replaceRuntimeAuthProfileStoreSnapshots([{ store: rawStore(c) }]);
    const auths = await resolveProviderAuths({ providers: [c.provider as never], config: {} });
    const read = auths.map((auth) => auth.profileId);
    if (c.account.includes(":via:") || store0(c).profiles[c.account]?.type === "oauth") {
      expect(read).toEqual(expect.arrayContaining([c.account, c.sibling]));
    } else {
      // The anthropic usage reader meters sign-ins only: a direct key had no usage read before either.
      expect(read).not.toContain(c.account);
    }
  });

  it("5. fails over to its healthy sibling in the same turn when it cools", async () => {
    const store = rawStore(c, {
      usageStats: {
        [c.account]: { errorCount: 1, usageCooldownUntil: COOL_UNTIL, usageCooldownReason: "weekly-limit" },
      },
    });
    vi.mocked(ensureAuthProfileStore).mockReturnValue(store);
    replaceRuntimeAuthProfileStoreSnapshots([{ store }]);
    expect(resolveAuthProfileOrder({ store, provider: c.provider, now: NOW })).toEqual([c.sibling, c.account]);

    const cfg = makeModelFallbackCfg({
      agents: { defaults: { model: { primary: `${c.provider}/${c.model}`, fallbacks: ["groq/llama-test"] } } },
    } as unknown as Partial<PlayerOneConfig>);
    const run = vi.fn(async (_provider: string, _model: string) => "ok");
    const result = await runWithModelFallback({
      cfg,
      provider: c.provider,
      model: c.model,
      fallbacksOverride: ["groq/llama-test"],
      run,
    });
    expect(result.result).toBe("ok");
    expect(run.mock.calls.map(([p, m]) => `${p}/${m}`)).toEqual([`${c.provider}/${c.model}`]);
  });
});

function store0(c: Case): AuthProfileStore {
  return { version: 1, profiles: c.profiles };
}
