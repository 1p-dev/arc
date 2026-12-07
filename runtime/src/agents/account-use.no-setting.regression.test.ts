import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { AuthProfileStore, VirtualAccountCredential } from "./auth-profiles/types.js";
import { runInTurnUseScope } from "./turn-use-scope.js";

// Use in Arc (T-1206), no regression for an account nobody has set: Roll 84's gate. An `anthropic` API key, an
// `openai-codex` sign-in and a router Claude copy, in a raw per-agent store that no upgrade has touched (no use maps,
// no `accountUseSince`), are chosen, keyed, metered and failed over exactly as before the switches. Every assertion
// in the "no Use in Arc setting" cases holds at the base too: they use nothing the switches added, so they run
// unchanged on main to show it (`-t "no Use in Arc setting"`). The same cases after the upgrade (#1021's
// account-use-upgrade.ts) are #1021's to add. The all-off cases at the end are the switches' own.

vi.mock("./auth-profiles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./auth-profiles.js")>();
  return { ...actual, ensureAuthProfileStore: vi.fn() };
});

// Every way a key is handed out, watched: the all-off cases below must resolve none (the lead's bar for gap 2).
vi.mock("./model-auth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./model-auth.js")>();
  return {
    ...actual,
    getApiKeyForModel: vi.fn(actual.getApiKeyForModel),
    resolveApiKeyForProvider: vi.fn(actual.resolveApiKeyForProvider),
  };
});
vi.mock("./providers/provider-access.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./providers/provider-access.js")>();
  return {
    ...actual,
    resolveProviderAccess: vi.fn(actual.resolveProviderAccess),
    resolveAccountConnection: vi.fn(actual.resolveAccountConnection),
    providerAccessStatus: vi.fn(actual.providerAccessStatus),
  };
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
const { getApiKeyForModel, resolveApiKeyForProvider } = await import("./model-auth.js");
const { runWithModelFallback, _probeThrottleInternals } = await import("./model-fallback.js");
const { runWithAuthProfileRotation, __testing: rotationTesting } = await import("./auth-profile-rotation.js");
const { providerAccessDepsForStore, providerAccessStatus, resolveAccountConnection, resolveProviderAccess } =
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
    // The meters read the store through the same reader the chat does (`ensureAuthProfileStore`), mocked here.
    const store = rawStore(c);
    vi.mocked(ensureAuthProfileStore).mockReturnValue(store);
    replaceRuntimeAuthProfileStoreSnapshots([{ store }]);
    const auths = await resolveProviderAuths({ providers: [c.provider as never], config: {} });
    const read = auths.map((auth) => auth.profileId);
    for (const id of [c.account, c.sibling]) {
      const auth = auths.find((entry) => entry.profileId === id);
      const skip = (auth as { readSkip?: string } | undefined)?.readSkip;
      const path = auth ? (auth.virtualAccount ? "router-management" : (auth.credentialType ?? "plugin")) : "none";
      const held = auth?.token ? "present" : "none"; // secret-scan-ok: whether a credential was found, never its value
      process.stdout.write(
        `METER account=${id} attempted=${Boolean(auth && !skip)} path=${path} credential=${held} skip=${skip ?? "none"}\n`,
      );
    }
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

// Gap 2 of the #1020 review: a provider whose every account is off in Arc. Nothing is attempted and no key is
// resolved, through the rotation (compaction's) or the model walk (chat's), and the reason given is `not_used_in_arc`.
// These cases use the switches, so unlike the rest of this file they hold only with them.
const OFF = { allowed: false, by: "operator", at: "2026-12-06T17:00:00.000Z" };

const ALL_OFF: Array<{ name: string; store: () => AuthProfileStore; off: string[] }> = [
  {
    name: "two router siblings off",
    off: ["anthropic:via:cliproxy:c1", "anthropic:via:cliproxy:c2"],
    store: () => ({
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", key: ROUTER_KEY }, // secret-scan-ok
        "anthropic:via:cliproxy:c1": routerCopy("c1"),
        "anthropic:via:cliproxy:c2": routerCopy("c2"),
        "openai:on": { type: "api_key", provider: "openai", key: "test-openai-on" }, // secret-scan-ok
      },
      arcUse: { "anthropic:via:cliproxy:c1": OFF, "anthropic:via:cliproxy:c2": OFF },
    }),
  },
  {
    name: "a single direct account off",
    off: ["anthropic:key-a"],
    store: () => ({
      version: 1,
      profiles: {
        "anthropic:key-a": { type: "api_key", provider: "anthropic", key: "test-anthropic-a" }, // secret-scan-ok
        "openai:on": { type: "api_key", provider: "openai", key: "test-openai-on" }, // secret-scan-ok
      },
      arcUse: { "anthropic:key-a": OFF },
    }),
  },
];

const ANTHROPIC_MODEL = {
  id: "claude-opus-5-5",
  name: "Claude",
  provider: "anthropic",
  api: "anthropic-messages",
  baseUrl: "https://fixture.invalid",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 8_000,
} as const;

describe.each(ALL_OFF)("every account of a provider off in Arc: $name", (c) => {
  let realDateNow: () => number;

  function keysHandedOut(): unknown[] {
    return [
      ...vi.mocked(getApiKeyForModel).mock.calls,
      ...vi.mocked(resolveApiKeyForProvider).mock.calls,
      ...vi.mocked(resolveProviderAccess).mock.calls,
      ...vi.mocked(resolveAccountConnection).mock.calls,
      ...vi.mocked(providerAccessStatus).mock.calls,
    ].filter((call) => JSON.stringify(call).includes("anthropic"));
  }

  beforeEach(() => {
    clearVirtualAccountAdaptersForTests();
    registerRouter();
    realDateNow = Date.now;
    Date.now = vi.fn(() => NOW);
    _probeThrottleInternals.lastProbeAttempt.clear();
    vi.mocked(getApiKeyForModel).mockClear();
    vi.mocked(resolveApiKeyForProvider).mockClear();
    vi.mocked(resolveProviderAccess).mockClear();
    vi.mocked(resolveAccountConnection).mockClear();
    vi.mocked(providerAccessStatus).mockClear();
  });

  afterEach(() => {
    Date.now = realDateNow;
    rotationTesting.setDepsForTest(null);
    clearVirtualAccountAdaptersForTests();
    resetModelFallbackFixture();
    vi.mocked(ensureAuthProfileStore).mockReset();
  });

  it("the rotation (compaction) makes no attempt, resolves no key and refuses with not_used_in_arc", async () => {
    const store = c.store();
    rotationTesting.setDepsForTest({ loadAuthProfileStoreForRuntime: () => store });
    const attempt = vi.fn(async () => "sent");
    const rotate = () =>
      runWithAuthProfileRotation({
        model: ANTHROPIC_MODEL as never,
        fallback: { apiKey: "test-fallback-binding-key" }, // secret-scan-ok: the caller's own binding, never used
        attempt,
      }).catch((err: unknown) => err);
    // The operator's own run (the compaction runs in its scope): the refusal names the account (T-1207).
    const refused = await runInTurnUseScope({ outside: false, unattended: false }, rotate);
    expect(refused).toMatchObject({ reason: "no_usable_account", code: "not_used_in_arc", provider: "anthropic" });
    expect(String((refused as Error).message)).toMatch(/is not used in Arc/u);
    // No turn at all (unknown, judged outside): refused the same, told the reason only.
    const unknown = await rotate();
    expect(unknown).toMatchObject({ reason: "no_usable_account", code: "not_used_in_arc" });
    expect(String((unknown as Error).message)).toBe("This isn't available.");
    expect(attempt).not.toHaveBeenCalled();
    expect(keysHandedOut()).toEqual([]);
  });

  it("the model walk (chat) passes the provider over before run, with not_used_in_arc, and serves the next", async () => {
    const store = c.store();
    vi.mocked(ensureAuthProfileStore).mockReturnValue(store);
    const cfg = makeModelFallbackCfg({
      agents: { defaults: { model: { primary: "anthropic/claude-opus-5-5", fallbacks: ["openai/gpt-5.4"] } } },
    } as unknown as Partial<PlayerOneConfig>);
    const run = vi.fn(async (_provider: string, _model: string) => "ok");
    const result = await runWithModelFallback({
      cfg,
      provider: "anthropic",
      model: "claude-opus-5-5",
      fallbacksOverride: ["openai/gpt-5.4"],
      run,
    });
    expect(run.mock.calls.map(([p, m]) => `${p}/${m}`)).toEqual(["openai/gpt-5.4"]);
    expect(result.attempts).toEqual([
      expect.objectContaining({
        provider: "anthropic",
        model: "claude-opus-5-5",
        reason: "no_usable_account",
        code: "not_used_in_arc",
      }),
    ]);
    expect(keysHandedOut()).toEqual([]);
  });

  it("the model walk with a payer set gives not_used_in_arc too, not auth", async () => {
    const store = c.store();
    vi.mocked(ensureAuthProfileStore).mockReturnValue(store);
    const cfg = makeModelFallbackCfg({
      agents: { defaults: { model: { primary: `anthropic/claude-opus-5-5@${c.off[0]}`, fallbacks: [] } } },
    } as unknown as Partial<PlayerOneConfig>);
    const run = vi.fn(async (_provider: string, _model: string) => "ok");
    const refused = await runWithModelFallback({
      cfg,
      provider: "anthropic",
      model: "claude-opus-5-5",
      fallbacksOverride: [],
      run,
    }).catch((err: unknown) => err);
    expect(run).not.toHaveBeenCalled();
    expect(JSON.stringify(refused)).not.toMatch(/allowed payer set/u);
    expect(keysHandedOut()).toEqual([]);
  });
});

function store0(c: Case): AuthProfileStore {
  return { version: 1, profiles: c.profiles };
}
