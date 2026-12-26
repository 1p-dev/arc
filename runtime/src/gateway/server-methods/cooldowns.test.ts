import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore, VirtualAccountCredential } from "../../agents/auth-profiles/types.js";
import { type CooldownEvent, setCooldownEventSink } from "../../agents/cooldown/events.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  type VirtualAccountAdapter,
} from "../../agents/providers/virtual-account-adapter.js";
import { cooldownsHandlers } from "./cooldowns.js";
import {
  clearSharedRouterClearApprovalsForTest,
  issueSharedRouterClearApproval,
} from "./shared-router-clear-approval.js";

const mocks = vi.hoisted(() => ({
  loadAuthProfileStoreForRuntime: vi.fn<() => AuthProfileStore>(),
  clearAuthProfileCooldown: vi.fn(async () => {}),
  invalidateProviderUsageSummaryCache: vi.fn(),
  loadProviderUsageSummary: vi.fn(async () => ({ updatedAt: Date.now(), providers: [] })),
  resolveVirtualAccountUsageAuthForProfile: vi.fn(async () => null as unknown),
}));

vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/store.js")>()),
  loadAuthProfileStoreForRuntime: mocks.loadAuthProfileStoreForRuntime,
}));

vi.mock("../../agents/auth-profiles/usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/usage.js")>()),
  clearAuthProfileCooldown: mocks.clearAuthProfileCooldown,
}));

vi.mock("../../infra/provider-usage.load.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/provider-usage.load.js")>()),
  invalidateProviderUsageSummaryCache: mocks.invalidateProviderUsageSummaryCache,
  loadProviderUsageSummary: mocks.loadProviderUsageSummary,
}));

vi.mock("../../infra/provider-usage.auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/provider-usage.auth.js")>()),
  resolveVirtualAccountUsageAuthForProfile: mocks.resolveVirtualAccountUsageAuthForProfile,
}));

const FUTURE = Date.now() + 5 * 60 * 60_000;
const PAST = Date.now() - 60_000;

function makeStore(usageStats: AuthProfileStore["usageStats"]): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "anthropic:default": { type: "api_key", provider: "anthropic", key: "k" },
      "anthropic:work": {
        type: "api_key",
        provider: "anthropic",
        key: "k2",
        metadata: { displayName: "Work Claude" },
      },
      "openai:default": { type: "api_key", provider: "openai", key: "o" },
    },
    usageStats,
  };
}

type Result = { ok: boolean; payload?: unknown; error?: unknown };

async function invoke(
  method: "cooldowns.list" | "cooldowns.clear",
  params: Record<string, unknown>,
  client?: Record<string, unknown> | null,
): Promise<Result> {
  let result: Result | null = null;
  const respond = (ok: boolean, payload?: unknown, error?: unknown) => {
    result = { ok, payload, error };
  };
  const handler = cooldownsHandlers[method];
  await handler({ params, client, respond } as unknown as Parameters<typeof handler>[0]);
  if (!result) {
    throw new Error("handler did not respond");
  }
  return result;
}

function makeOperatorClient() {
  return {
    connect: {
      role: "operator",
      scopes: ["operator.admin", "operator.write", "operator.read"],
      client: { id: "player-one-control-ui", mode: "webchat" },
    },
  };
}

function makeLoopbackAgentClient() {
  return {
    connect: {
      role: "operator",
      scopes: ["operator.admin", "operator.write", "operator.read"],
      client: { id: "gateway-client", mode: "backend" },
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  clearVirtualAccountAdaptersForTests();
  clearSharedRouterClearApprovalsForTest();
  mocks.clearAuthProfileCooldown.mockResolvedValue(undefined);
  mocks.loadProviderUsageSummary.mockResolvedValue({ updatedAt: Date.now(), providers: [] });
  mocks.resolveVirtualAccountUsageAuthForProfile.mockResolvedValue(null);
});

afterEach(() => {
  setCooldownEventSink(null);
  clearVirtualAccountAdaptersForTests();
  clearSharedRouterClearApprovalsForTest();
});

describe("cooldowns RPC handlers (per-account)", () => {
  it("cooldowns.list returns active per-account cooldowns, filtering expired", async () => {
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(
      makeStore({
        "anthropic:work": { usageCooldownUntil: FUTURE, usageCooldownReason: "weekly-limit" },
        "openai:default": { usageCooldownUntil: PAST, usageCooldownReason: "rate-limit-burst" },
      }),
    );
    const res = await invoke("cooldowns.list", {});
    expect(res.ok).toBe(true);
    const { cooldowns } = res.payload as {
      cooldowns: Array<{ profileId: string; provider: string; label: string; reason: string }>;
    };
    expect(cooldowns).toEqual([
      {
        profileId: "anthropic:work",
        provider: "anthropic",
        label: "Work Claude",
        until: FUTURE,
        reason: "weekly-limit",
        scope: "account",
      },
    ]);
  });

  it("cooldowns.list sorts by soonest expiry and defaults a missing reason", async () => {
    const later = Date.now() + 6 * 60 * 60_000;
    const sooner = Date.now() + 2 * 60 * 60_000;
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(
      makeStore({
        "anthropic:work": { usageCooldownUntil: later, usageCooldownReason: "weekly-limit" },
        "openai:default": { usageCooldownUntil: sooner }, // no reason recorded
      }),
    );
    const res = await invoke("cooldowns.list", {});
    expect(res.ok).toBe(true);
    const { cooldowns } = res.payload as {
      cooldowns: Array<{ profileId: string; until: number; reason: string }>;
    };
    // Soonest-to-expire first.
    expect(cooldowns.map((c) => c.profileId)).toEqual(["openai:default", "anthropic:work"]);
    // Missing usageCooldownReason falls back to a generic label.
    expect(cooldowns[0].reason).toBe("rate-limit");
    expect(cooldowns[1].reason).toBe("weekly-limit");
  });

  it("cooldowns.list distinguishes account-wide cooldowns from model-scoped modelCooldowns and reports the latest model hold", async () => {
    const t1 = Date.now() + 60_000;
    const t2 = Date.now() + 120_000;
    const t3 = Date.now() + 180_000;
    const t4 = Date.now() + 300_000;
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(
      makeStore({
        "anthropic:default": { cooldownUntil: t1 },
        "anthropic:work": { disabledUntil: t4, disabledReason: "auth" },
        "openai:default": {
          modelCooldowns: {
            "gpt-5.4": { until: t2, reason: "model_rate_limit" },
            "claude-opus-5-5": { until: t3, reason: "model_cooldown" },
          },
        },
      }),
    );
    const res = await invoke("cooldowns.list", {});
    expect(res.ok).toBe(true);
    const { cooldowns } = res.payload as {
      cooldowns: Array<{
        profileId: string;
        until: number;
        reason: string;
        scope: "account" | "model";
        models?: string[];
      }>;
    };
    expect(cooldowns).toEqual([
      expect.objectContaining({
        profileId: "anthropic:default",
        until: t1,
        reason: "rate-limit",
        scope: "account",
      }),
      expect.objectContaining({
        profileId: "openai:default",
        until: t3,
        reason: "model_cooldown",
        scope: "model",
        models: ["claude-opus-5-5", "gpt-5.4"],
      }),
      expect.objectContaining({
        profileId: "anthropic:work",
        until: t4,
        reason: "auth",
        scope: "account",
      }),
    ]);
    expect(cooldowns[0].models).toBeUndefined();
    expect(cooldowns[2].models).toBeUndefined();
  });

  it("cooldowns.list extends an active account hold to a later per-model cooldown until the account hold expires (T-1211)", async () => {
    const usageReset = 1_796_959_200_356;
    const modelUntil = 1_796_959_228_912;
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(
      makeStore({
        "anthropic:work": {
          usageCooldownUntil: usageReset,
          usageCooldownReason: "5h-limit",
          modelCooldowns: {
            "claude-sonnet-5-5": { until: modelUntil, reason: "model_cooldown" },
          },
        },
      }),
    );
    vi.useFakeTimers();
    try {
      // While both holds are active: account-scoped (whole account is benched), until = latest hold.
      vi.setSystemTime(usageReset - 60_000);
      const bothActive = await invoke("cooldowns.list", {});
      expect(bothActive.ok).toBe(true);
      expect((bothActive.payload as { cooldowns: unknown[] }).cooldowns).toEqual([
        {
          profileId: "anthropic:work",
          provider: "anthropic",
          label: "Work Claude",
          until: modelUntil,
          reason: "5h-limit",
          scope: "account",
        },
      ]);

      // Once usageCooldownUntil has passed, the later per-model cooldown stays visible as model-scoped.
      vi.setSystemTime(usageReset + 10_000);
      const modelOnly = await invoke("cooldowns.list", {});
      expect(modelOnly.ok).toBe(true);
      expect((modelOnly.payload as { cooldowns: unknown[] }).cooldowns).toEqual([
        {
          profileId: "anthropic:work",
          provider: "anthropic",
          label: "Work Claude",
          until: modelUntil,
          reason: "model_cooldown",
          scope: "model",
          models: ["claude-sonnet-5-5"],
        },
      ]);

      // After both holds expire, the account leaves the list.
      vi.setSystemTime(modelUntil + 1_000);
      const cleared = await invoke("cooldowns.list", {});
      expect(cleared.ok).toBe(true);
      expect((cleared.payload as { cooldowns: unknown[] }).cooldowns).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cooldowns.list always reports the latest active hold across account and per-model layers", async () => {
    const t1 = Date.now() + 60_000;
    const t2 = Date.now() + 120_000;
    const t3 = Date.now() + 180_000;
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(
      makeStore({
        "anthropic:default": {
          usageCooldownUntil: t1,
          usageCooldownReason: "5h-limit",
          disabledUntil: t3,
          disabledReason: "suspended",
        },
        "anthropic:work": {
          cooldownUntil: t1,
          disabledUntil: t2,
          disabledReason: "auth",
          modelCooldowns: {
            "claude-sonnet-5-5": { until: t3, reason: "model_cooldown" },
            "claude-haiku-4-5": { until: PAST, reason: "model_cooldown" },
          },
        },
        "openai:default": {
          usageCooldownUntil: t2,
          usageCooldownReason: "weekly-limit",
          modelCooldowns: {
            "gpt-5.4": { until: t1, reason: "model_rate_limit" },
          },
        },
      }),
    );
    const res = await invoke("cooldowns.list", {});
    expect(res.ok).toBe(true);
    const { cooldowns } = res.payload as {
      cooldowns: Array<{
        profileId: string;
        until: number;
        reason: string;
        scope: "account" | "model";
        models?: string[];
      }>;
    };
    expect(cooldowns).toEqual([
      expect.objectContaining({
        profileId: "openai:default",
        until: t2,
        reason: "weekly-limit",
        scope: "account",
      }),
      expect.objectContaining({
        profileId: "anthropic:default",
        until: t3,
        reason: "suspended",
        scope: "account",
      }),
      expect.objectContaining({
        profileId: "anthropic:work",
        until: t3,
        reason: "auth",
        scope: "account",
      }),
    ]);
    for (const row of cooldowns) {
      expect(row.models).toBeUndefined();
    }
  });

  it("cooldowns.clear lifts all Arc pause layers on one account by profileId and invalidates usage cache", async () => {
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(
      makeStore({ "anthropic:work": { usageCooldownUntil: FUTURE } }),
    );
    const res = await invoke("cooldowns.clear", { profileId: "anthropic:work" });
    expect(res.ok).toBe(true);
    expect(mocks.clearAuthProfileCooldown).toHaveBeenCalledTimes(1);
    expect(mocks.clearAuthProfileCooldown).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: "anthropic:work" }),
    );
    expect(mocks.invalidateProviderUsageSummaryCache).toHaveBeenCalledWith({ profileId: "anthropic:work" });
    expect(mocks.loadProviderUsageSummary).toHaveBeenCalledWith(
      expect.objectContaining({ providers: ["anthropic"], profileId: "anthropic:work", force: true }),
    );
    expect(res.payload).toEqual({ ok: true, cleared: ["anthropic:work"] });
  });

  it("cooldowns.clear lifts every account of a provider", async () => {
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(
      makeStore({
        "anthropic:default": { usageCooldownUntil: FUTURE },
        "anthropic:work": { usageCooldownUntil: FUTURE },
        "openai:default": { usageCooldownUntil: FUTURE },
      }),
    );
    const res = await invoke("cooldowns.clear", { provider: "anthropic" });
    expect(res.ok).toBe(true);
    const cleared = (res.payload as { cleared: string[] }).cleared;
    expect(cleared.toSorted()).toEqual(["anthropic:default", "anthropic:work"]);
    expect(mocks.clearAuthProfileCooldown).toHaveBeenCalledTimes(2);
    expect(mocks.loadProviderUsageSummary).toHaveBeenCalledWith(
      expect.objectContaining({ providers: ["anthropic"], force: true }),
    );
    expect(mocks.loadProviderUsageSummary).toHaveBeenCalledWith(
      expect.not.objectContaining({ profileId: expect.anything() }),
    );
  });

  it("cooldowns.clear invokes adapter.clearCooldown for virtual accounts and reports routerHolds when still held", async () => {
    const virtualCred: VirtualAccountCredential = {
      type: "api_key",
      provider: "anthropic",
      key: "router-client-key", // secret-scan-ok: inert fixture
      accountKind: "subscription",
      servedModels: ["claude-opus-5-5"],
      servedKinds: ["chat"],
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a1",
        ref: "idx-a1",
        label: "CLIProxyAPI",
      },
    };
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:via:cliproxy:a1": virtualCred,
      },
      usageStats: {
        "anthropic:via:cliproxy:a1": { usageCooldownUntil: FUTURE },
      },
    };
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(store);
    mocks.resolveVirtualAccountUsageAuthForProfile.mockResolvedValue({
      provider: "anthropic",
      token: "mgmt-secret", // secret-scan-ok: inert fixture
      profileId: "anthropic:via:cliproxy:a1",
      virtualAccount: {
        via: virtualCred.via,
        connectionProviderId: "cliproxy",
        baseUrl: "https://shared-router.example.test",
        routerRoot: "https://shared-router.example.test",
        upstreamProvider: "anthropic",
        accountKind: "subscription",
      },
    });
    const clearCooldownSpy = vi.fn(async () => ({
      cleared: false,
      routerStillHolding: true,
      requiresConfirm: true,
      retryAt: FUTURE,
      note: "Confirm shared router clear.",
    }));
    const stubAdapter: VirtualAccountAdapter = {
      id: "cliproxy",
      listAccounts: async () => [],
      nameAccounts: async () => ({ ok: true, results: [] }),
      prepareRequest: () => null,
      fetchAccountUsage: async () => ({ provider: "anthropic", displayName: "Claude", windows: [] }),
      classifyError: () => ({
        kind: "upstream_error",
        retryable: false,
        reason: "test",
        trace: { connectionProfileId: "cliproxy:default" },
      }),
      connectionHealth: () => ({ healthy: true }),
      clearCooldown: clearCooldownSpy,
    };
    registerVirtualAccountAdapter(stubAdapter);

    const res = await invoke("cooldowns.clear", { profileId: "anthropic:via:cliproxy:a1" }, makeOperatorClient());
    expect(res.ok).toBe(true);
    expect(clearCooldownSpy).toHaveBeenCalledTimes(1);
    expect(res.payload).toEqual({
      ok: true,
      cleared: ["anthropic:via:cliproxy:a1"],
      routerHolds: [
        {
          profileId: "anthropic:via:cliproxy:a1",
          routerStillHolding: true,
          requiresConfirm: true,
          retryAt: FUTURE,
          note: "Confirm shared router clear.",
        },
      ],
    });
  });

  it("cooldowns.clear emits a per-account `cleared` event for each cleared account", async () => {
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(
      makeStore({ "anthropic:work": { usageCooldownUntil: FUTURE } }),
    );
    const fired: CooldownEvent[] = [];
    setCooldownEventSink((e) => fired.push(e));
    await invoke("cooldowns.clear", { profileId: "anthropic:work" });
    expect(fired).toEqual([{ type: "cleared", profileId: "anthropic:work", provider: "anthropic" }]);
  });

  it("cooldowns.clear rejects when neither profileId nor provider is given", async () => {
    const res = await invoke("cooldowns.clear", {});
    expect(res.ok).toBe(false);
    expect(res.error).toBeTruthy();
    expect(mocks.clearAuthProfileCooldown).not.toHaveBeenCalled();
  });

  it("asks an agent for no approval when the router isn't resting the account, and still does when it is or can't say", async () => {
    const profileId = "anthropic:via:cliproxy:a1";
    const via = {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix: "a1",
      ref: "idx-a1",
      label: "CLIProxyAPI",
    };
    const cred: VirtualAccountCredential = {
      type: "api_key",
      provider: "anthropic",
      key: "router-client-key", // secret-scan-ok: inert fixture
      accountKind: "subscription",
      servedModels: ["claude-opus-5-5"],
      servedKinds: ["chat"],
      via,
    };
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue({
      version: 1,
      profiles: { [profileId]: cred },
      usageStats: { [profileId]: { usageCooldownUntil: FUTURE } },
    } satisfies AuthProfileStore);
    mocks.resolveVirtualAccountUsageAuthForProfile.mockResolvedValue({
      provider: "anthropic",
      token: "test-management", // secret-scan-ok: inert fixture
      profileId,
      virtualAccount: {
        via,
        connectionProviderId: "cliproxy",
        baseUrl: "https://shared-router.example.test",
        routerRoot: "https://shared-router.example.test",
        upstreamProvider: "anthropic",
        accountKind: "subscription",
      },
    });
    const holdsCooldown = vi.fn(async (): Promise<boolean | undefined> => false);
    const clearCooldown = vi.fn(async () => ({ cleared: true, routerStillHolding: false }));
    registerVirtualAccountAdapter({
      id: "cliproxy",
      listAccounts: async () => [],
      nameAccounts: async () => ({ ok: true, results: [] }),
      prepareRequest: () => null,
      fetchAccountUsage: async () => ({ provider: "anthropic", displayName: "Claude", windows: [] }),
      classifyError: () => ({
        kind: "upstream_error",
        retryable: false,
        reason: "test",
        trace: { connectionProfileId: "cliproxy:default" },
      }),
      connectionHealth: () => ({ healthy: true }),
      holdsCooldown,
      clearCooldown,
    });

    const free = await invoke("cooldowns.clear", { profileId }, makeLoopbackAgentClient());
    expect(free.payload).toEqual({ ok: true, cleared: [profileId] });
    for (const answer of [true, undefined]) {
      holdsCooldown.mockResolvedValueOnce(answer);
      const held = await invoke("cooldowns.clear", { profileId }, makeLoopbackAgentClient());
      expect(held.payload, String(answer)).toMatchObject({ routerHolds: [{ profileId, requiresConfirm: true }] });
    }
    // Only the operator's yes changes the router.
    expect(clearCooldown).not.toHaveBeenCalled();
  });

  it("ignores agent-supplied confirmSharedRouter over loopback, allows trusted operator or redeemed one-shot approval, and reports missing clearCooldown hook", async () => {
    const virtualCred: VirtualAccountCredential = {
      type: "api_key",
      provider: "anthropic",
      key: "router-client-key", // secret-scan-ok: inert fixture
      accountKind: "subscription",
      servedModels: ["claude-opus-5-5"],
      servedKinds: ["chat"],
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a1",
        ref: "idx-a1",
        label: "CLIProxyAPI",
      },
    };
    const store: AuthProfileStore = {
      version: 1,
      profiles: { "anthropic:via:cliproxy:a1": virtualCred },
      usageStats: { "anthropic:via:cliproxy:a1": { usageCooldownUntil: FUTURE } },
    };
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(store);
    mocks.resolveVirtualAccountUsageAuthForProfile.mockResolvedValue({
      provider: "anthropic",
      token: "mgmt-secret", // secret-scan-ok: inert fixture
      profileId: "anthropic:via:cliproxy:a1",
      virtualAccount: {
        via: virtualCred.via,
        connectionProviderId: "cliproxy",
        baseUrl: "https://shared-router.example.test",
        routerRoot: "https://shared-router.example.test",
        upstreamProvider: "anthropic",
        accountKind: "subscription",
      },
    });
    const clearCooldownSpy = vi.fn(async (_conn, _via, options?: { confirmSharedRouter?: boolean }) =>
      options?.confirmSharedRouter === true
        ? { cleared: true, routerStillHolding: false }
        : {
            cleared: false,
            routerStillHolding: true,
            requiresConfirm: true,
            retryAt: FUTURE,
            note: "Confirm shared router clear.",
          },
    );
    registerVirtualAccountAdapter({
      id: "cliproxy",
      listAccounts: async () => [],
      nameAccounts: async () => ({ ok: true, results: [] }),
      prepareRequest: () => null,
      fetchAccountUsage: async () => ({ provider: "anthropic", displayName: "Claude", windows: [] }),
      classifyError: () => ({
        kind: "upstream_error",
        retryable: false,
        reason: "test",
        trace: { connectionProfileId: "cliproxy:default" },
      }),
      connectionHealth: () => ({ healthy: true }),
      clearCooldown: clearCooldownSpy,
    });

    // 1. Agent/loopback client spoofing confirmSharedRouter=true MUST NOT invoke adapter.clearCooldown at all.
    const spoofed = await invoke(
      "cooldowns.clear",
      { profileId: "anthropic:via:cliproxy:a1", confirmSharedRouter: true },
      makeLoopbackAgentClient(),
    );
    expect(spoofed.ok).toBe(true);
    expect(clearCooldownSpy).not.toHaveBeenCalled();
    expect(
      (spoofed.payload as { routerHolds?: Array<{ requiresConfirm?: boolean }> }).routerHolds?.[0]?.requiresConfirm,
    ).toBe(true);

    // 2. Genuine operator client with confirmSharedRouter=true SUCCEEDS.
    const opRes = await invoke(
      "cooldowns.clear",
      { profileId: "anthropic:via:cliproxy:a1", confirmSharedRouter: true },
      makeOperatorClient(),
    );
    expect(opRes.ok).toBe(true);
    expect(clearCooldownSpy).toHaveBeenCalledTimes(1);
    expect(clearCooldownSpy).toHaveBeenLastCalledWith(expect.anything(), virtualCred.via, {
      confirmSharedRouter: true,
    });
    expect((opRes.payload as { routerHolds?: unknown }).routerHolds).toBeUndefined();

    // 3. Loopback client with a server-issued one-shot approval token SUCCEEDS ONCE, and replay does NOT call adapter.
    const { token } = issueSharedRouterClearApproval({ profileIds: ["anthropic:via:cliproxy:a1"] });
    const redeemed = await invoke(
      "cooldowns.clear",
      { profileId: "anthropic:via:cliproxy:a1", sharedRouterApprovalToken: token },
      makeLoopbackAgentClient(),
    );
    expect(redeemed.ok).toBe(true);
    expect(clearCooldownSpy).toHaveBeenCalledTimes(2);
    expect(clearCooldownSpy).toHaveBeenLastCalledWith(expect.anything(), virtualCred.via, {
      confirmSharedRouter: true,
    });
    expect((redeemed.payload as { routerHolds?: unknown }).routerHolds).toBeUndefined();

    const replayed = await invoke(
      "cooldowns.clear",
      { profileId: "anthropic:via:cliproxy:a1", sharedRouterApprovalToken: token },
      makeLoopbackAgentClient(),
    );
    expect(replayed.ok).toBe(true);
    expect(clearCooldownSpy).toHaveBeenCalledTimes(2);
    expect(
      (replayed.payload as { routerHolds?: Array<{ requiresConfirm?: boolean }> }).routerHolds?.[0]?.requiresConfirm,
    ).toBe(true);

    // 4. Local (127.0.0.1) router: unapproved agent call STILL must NOT call adapter.clearCooldown,
    // while a direct trusted operator call clears in one step without double-confirming.
    mocks.resolveVirtualAccountUsageAuthForProfile.mockResolvedValue({
      provider: "anthropic",
      token: "mgmt-secret", // secret-scan-ok: inert fixture
      profileId: "anthropic:via:cliproxy:a1",
      virtualAccount: {
        via: virtualCred.via,
        connectionProviderId: "cliproxy",
        baseUrl: "http://127.0.0.1:8317",
        routerRoot: "http://127.0.0.1:8317",
        upstreamProvider: "anthropic",
        accountKind: "subscription",
      },
    });
    const localClearSpy = vi.fn(async () => ({ cleared: true, routerStillHolding: false }));
    clearVirtualAccountAdaptersForTests();
    registerVirtualAccountAdapter({
      id: "cliproxy",
      listAccounts: async () => [],
      nameAccounts: async () => ({ ok: true, results: [] }),
      prepareRequest: () => null,
      fetchAccountUsage: async () => ({ provider: "anthropic", displayName: "Claude", windows: [] }),
      classifyError: () => ({
        kind: "upstream_error",
        retryable: false,
        reason: "test",
        trace: { connectionProfileId: "cliproxy:default" },
      }),
      connectionHealth: () => ({ healthy: true }),
      clearCooldown: localClearSpy,
    });

    const unapprovedLocal = await invoke(
      "cooldowns.clear",
      { profileId: "anthropic:via:cliproxy:a1" },
      makeLoopbackAgentClient(),
    );
    expect(unapprovedLocal.ok).toBe(true);
    expect(localClearSpy).not.toHaveBeenCalled();
    expect(
      (unapprovedLocal.payload as { routerHolds?: Array<{ requiresConfirm?: boolean }> }).routerHolds?.[0]
        ?.requiresConfirm,
    ).toBe(true);

    // Direct operator call on a local 127.0.0.1 router clears in ONE step (without confirmSharedRouter).
    const operatorLocal = await invoke(
      "cooldowns.clear",
      { profileId: "anthropic:via:cliproxy:a1" },
      makeOperatorClient(),
    );
    expect(operatorLocal.ok).toBe(true);
    expect(localClearSpy).toHaveBeenCalledTimes(1);
    expect(localClearSpy).toHaveBeenLastCalledWith(expect.anything(), virtualCred.via, undefined);
    expect((operatorLocal.payload as { routerHolds?: unknown }).routerHolds).toBeUndefined();

    // Agent with a redeemed one-shot approval token on a local 127.0.0.1 router also succeeds once.
    const { token: localToken } = issueSharedRouterClearApproval({ profileIds: ["anthropic:via:cliproxy:a1"] });
    const approvedLocal = await invoke(
      "cooldowns.clear",
      { profileId: "anthropic:via:cliproxy:a1", sharedRouterApprovalToken: localToken },
      makeLoopbackAgentClient(),
    );
    expect(approvedLocal.ok).toBe(true);
    expect(localClearSpy).toHaveBeenCalledTimes(2);
    expect((approvedLocal.payload as { routerHolds?: unknown }).routerHolds).toBeUndefined();

    // 5. Adapter without clearCooldown hook reports plainly that upstream router state was not checked.
    clearVirtualAccountAdaptersForTests();
    registerVirtualAccountAdapter({
      id: "cliproxy",
      listAccounts: async () => [],
      nameAccounts: async () => ({ ok: true, results: [] }),
      prepareRequest: () => null,
      fetchAccountUsage: async () => ({ provider: "anthropic", displayName: "Claude", windows: [] }),
      classifyError: () => ({
        kind: "upstream_error",
        retryable: false,
        reason: "test",
        trace: { connectionProfileId: "cliproxy:default" },
      }),
      connectionHealth: () => ({ healthy: true }),
    });
    const noHook = await invoke("cooldowns.clear", { profileId: "anthropic:via:cliproxy:a1" }, makeOperatorClient());
    expect(noHook.ok).toBe(true);
    expect((noHook.payload as { routerHolds?: unknown[] }).routerHolds).toEqual([
      expect.objectContaining({
        profileId: "anthropic:via:cliproxy:a1",
        routerStillHolding: false,
        upstreamNotChecked: true,
      }),
    ]);
  });
});
