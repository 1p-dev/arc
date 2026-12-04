import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore, VirtualAccountCredential } from "../../agents/auth-profiles/types.js";
import { type CooldownEvent, setCooldownEventSink } from "../../agents/cooldown/events.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  type VirtualAccountAdapter,
} from "../../agents/providers/virtual-account-adapter.js";
import { cooldownsHandlers } from "./cooldowns.js";

const mocks = vi.hoisted(() => ({
  loadAuthProfileStoreForRuntime: vi.fn<() => AuthProfileStore>(),
  clearAuthProfileCooldown: vi.fn(async () => {}),
  invalidateProviderUsageSummaryCache: vi.fn(),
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

async function invoke(method: "cooldowns.list" | "cooldowns.clear", params: Record<string, unknown>): Promise<Result> {
  let result: Result | null = null;
  const respond = (ok: boolean, payload?: unknown, error?: unknown) => {
    result = { ok, payload, error };
  };
  const handler = cooldownsHandlers[method];
  await handler({ params, respond } as unknown as Parameters<typeof handler>[0]);
  if (!result) {
    throw new Error("handler did not respond");
  }
  return result;
}

beforeEach(() => {
  vi.clearAllMocks();
  clearVirtualAccountAdaptersForTests();
  mocks.clearAuthProfileCooldown.mockResolvedValue(undefined);
  mocks.resolveVirtualAccountUsageAuthForProfile.mockResolvedValue(null);
});

afterEach(() => {
  setCooldownEventSink(null);
  clearVirtualAccountAdaptersForTests();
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

  it("cooldowns.list also surfaces transient cooldownUntil, disabledUntil, and active modelCooldowns", async () => {
    const t1 = Date.now() + 60_000;
    const t2 = Date.now() + 120_000;
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(
      makeStore({
        "anthropic:default": { cooldownUntil: t1 },
        "openai:default": {
          modelCooldowns: {
            "gpt-5.4": { until: t2, reason: "model_rate_limit" },
          },
        },
      }),
    );
    const res = await invoke("cooldowns.list", {});
    expect(res.ok).toBe(true);
    const { cooldowns } = res.payload as {
      cooldowns: Array<{ profileId: string; until: number; reason: string }>;
    };
    expect(cooldowns).toEqual([
      expect.objectContaining({ profileId: "anthropic:default", until: t1, reason: "rate-limit" }),
      expect.objectContaining({ profileId: "openai:default", until: t2, reason: "model_rate_limit" }),
    ]);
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

    const res = await invoke("cooldowns.clear", { profileId: "anthropic:via:cliproxy:a1" });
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
});
