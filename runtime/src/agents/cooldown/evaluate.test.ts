import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import { projectRouterDerivedUsage } from "../../infra/router-derived-usage.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { __testing as authProfileUsageTesting, isProfileInCooldown } from "../auth-profiles/usage.js";
import { applyProviderCooldownOnFailure } from "./evaluate.js";
import { type CooldownEvent, setCooldownEventSink } from "./events.js";
import type { RateLimitEvent, UsageProvider } from "./types.js";

// markProfileUsageCooldown writes through the locked auth-profile updater. With
// the updater mocked to return null, the caller's in-memory view is still
// updated, but no stale whole-store fallback write occurs.
const storeMocks = vi.hoisted(() => ({
  updateAuthProfileStoreWithLock: vi.fn().mockResolvedValue(null),
}));

vi.mock("../auth-profiles/store.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../auth-profiles/store.js")>();
  return {
    ...original,
    updateAuthProfileStoreWithLock: storeMocks.updateAuthProfileStoreWithLock,
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  storeMocks.updateAuthProfileStoreWithLock.mockResolvedValue(null);
  authProfileUsageTesting.setDepsForTest({
    updateAuthProfileStoreWithLock: storeMocks.updateAuthProfileStoreWithLock,
  });
});

const NOW = 1_700_000_000_000;
const WEEK = NOW + 5 * 24 * 60 * 60_000;

function makeStore(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "anthropic:default": { type: "api_key", provider: "anthropic", key: "k" },
      "anthropic:work": { type: "api_key", provider: "anthropic", key: "k2" },
      "openrouter:default": { type: "api_key", provider: "openrouter", key: "or" },
    },
    usageStats: {},
  };
}

const maxed: ProviderUsageSnapshot = {
  provider: "anthropic",
  displayName: "Claude",
  windows: [{ label: "Week", usedPercent: 100, resetAt: WEEK }],
};
const underLimit: ProviderUsageSnapshot = {
  provider: "anthropic",
  displayName: "Claude",
  windows: [{ label: "Week", usedPercent: 40, resetAt: WEEK }],
};
// 100% but no resetAt (e.g. Claude's per-model share) -> cannot bound -> unreadable.
const noBoundedWindow: ProviderUsageSnapshot = {
  provider: "anthropic",
  displayName: "Claude",
  windows: [{ label: "Opus", usedPercent: 100 }],
};

function fakeUsage(snapshot: ProviderUsageSnapshot | null): UsageProvider {
  return { getUsageNow: async () => snapshot };
}
function events(...ats: number[]): RateLimitEvent[] {
  return ats.map((at) => ({ at }));
}

describe("applyProviderCooldownOnFailure (per-account)", () => {
  it("cools the maxed account until the window resets, and only that account", async () => {
    const store = makeStore();
    const cooled = await applyProviderCooldownOnFailure(
      { provider: "anthropic", profileId: "anthropic:work", store, now: NOW },
      fakeUsage(maxed),
    );

    expect(cooled).toBe(true);
    expect(store.usageStats?.["anthropic:work"]?.usageCooldownUntil).toBe(WEEK);
    expect(store.usageStats?.["anthropic:work"]?.usageCooldownReason).toBe("weekly-limit");
    expect(isProfileInCooldown(store, "anthropic:work", NOW)).toBe(true);
    // sibling account is untouched
    expect(isProfileInCooldown(store, "anthropic:default", NOW)).toBe(false);
  });

  it("does NOT cool when a fresh read proves the account is under limit", async () => {
    const store = makeStore();
    const cooled = await applyProviderCooldownOnFailure(
      { provider: "anthropic", profileId: "anthropic:work", store, now: NOW },
      fakeUsage(underLimit),
    );
    expect(cooled).toBe(false);
    expect(store.usageStats?.["anthropic:work"]?.usageCooldownUntil).toBeUndefined();
  });

  it("a proven-under-limit read does NOT fall through to the burst path", async () => {
    const store = makeStore();
    // Even with a genuine burst recorded, a healthy meter read wins.
    const cooled = await applyProviderCooldownOnFailure(
      {
        provider: "anthropic",
        profileId: "anthropic:work",
        store,
        now: NOW,
        rateLimitEvents: events(NOW - 60_000, NOW - 30_000, NOW),
      },
      fakeUsage(underLimit),
    );
    expect(cooled).toBe(false);
    expect(store.usageStats?.["anthropic:work"]?.usageCooldownUntil).toBeUndefined();
  });

  it("a router account blocked on one model only (untimed) does NOT fall through to the burst path", async () => {
    // CLIProxyAPI reports `quota_blocked` with no retry time when one model is blocked; the account's other models
    // still serve, so a burst must not bench the whole account (review-739-billing P1).
    const [snapshot] = projectRouterDerivedUsage(
      {
        provider: "cliproxy",
        displayName: "CLIProxyAPI",
        windows: [],
        usageKind: "router-accounts",
        observedAt: NOW,
        lastSuccessAt: NOW,
        routerAccounts: [
          {
            ref: "r1",
            label: "r1",
            type: "claude",
            plan: "Claude Code",
            status: "blocked",
            windows: [{ label: "5h", usedPercent: 10, resetAt: WEEK }],
          },
        ],
      },
      [{ profileId: "cliproxy:a1", ref: "r1", prefix: "a1", type: "claude", disabledInRouter: false, models: [] }],
    );
    const store = makeStore();
    store.profiles["cliproxy:a1"] = { type: "api_key", provider: "cliproxy", key: "k3" }; // secret-scan-ok: fake
    const cooled = await applyProviderCooldownOnFailure(
      {
        provider: "cliproxy",
        profileId: "cliproxy:a1",
        store,
        now: NOW,
        rateLimitEvents: events(NOW - 60_000, NOW - 30_000, NOW),
      },
      fakeUsage(snapshot ?? null),
    );
    expect(cooled).toBe(false);
    expect(store.usageStats?.["cliproxy:a1"]?.usageCooldownUntil).toBeUndefined();
  });

  it("falls through to the generic burst when the meter is UNREADABLE (null)", async () => {
    const store = makeStore();
    const cooled = await applyProviderCooldownOnFailure(
      {
        provider: "anthropic",
        profileId: "anthropic:work",
        store,
        now: NOW,
        rateLimitEvents: events(NOW - 60_000, NOW - 30_000, NOW),
      },
      fakeUsage(null),
    );
    expect(cooled).toBe(true);
    expect(store.usageStats?.["anthropic:work"]?.usageCooldownReason).toBe("rate-limit-burst");
  });

  it("falls through to the generic burst when no window is bounded (no resetAt)", async () => {
    const store = makeStore();
    const cooled = await applyProviderCooldownOnFailure(
      {
        provider: "anthropic",
        profileId: "anthropic:work",
        store,
        now: NOW,
        rateLimitEvents: events(NOW - 60_000, NOW - 30_000, NOW),
      },
      fakeUsage(noBoundedWindow),
    );
    expect(cooled).toBe(true);
    expect(store.usageStats?.["anthropic:work"]?.usageCooldownReason).toBe("rate-limit-burst");
  });

  it("cools a non-meter account on a genuine rate-limit burst", async () => {
    const store = makeStore();
    const cooled = await applyProviderCooldownOnFailure(
      {
        provider: "openrouter",
        profileId: "openrouter:default",
        store,
        now: NOW,
        rateLimitEvents: events(NOW - 60_000, NOW - 30_000, NOW),
      },
      null,
    );
    // decision B: an aggregator account IS cooled on a confirmed burst.
    expect(cooled).toBe(true);
    expect(isProfileInCooldown(store, "openrouter:default", NOW)).toBe(true);
    expect(store.usageStats?.["openrouter:default"]?.usageCooldownReason).toBe("rate-limit-burst");
  });

  it("does not cool a non-meter account below the burst threshold", async () => {
    const store = makeStore();
    const cooled = await applyProviderCooldownOnFailure(
      {
        provider: "openrouter",
        profileId: "openrouter:default",
        store,
        now: NOW,
        rateLimitEvents: events(NOW),
      },
      null,
    );
    expect(cooled).toBe(false);
    expect(store.usageStats?.["openrouter:default"]?.usageCooldownUntil).toBeUndefined();
  });

  it("short-circuits an already-cooled account: no usage read, no write", async () => {
    const store = makeStore();
    store.usageStats = { "anthropic:work": { usageCooldownUntil: WEEK } };
    let usageReads = 0;
    const usage: UsageProvider = {
      getUsageNow: async () => {
        usageReads += 1;
        return maxed;
      },
    };

    const cooled = await applyProviderCooldownOnFailure(
      { provider: "anthropic", profileId: "anthropic:work", store, now: NOW },
      usage,
    );

    expect(cooled).toBe(true);
    expect(usageReads).toBe(0);
    expect(storeMocks.updateAuthProfileStoreWithLock).not.toHaveBeenCalled();
  });
});

describe("applyProviderCooldownOnFailure — cooldowns.changed emit", () => {
  afterEach(() => setCooldownEventSink(null));

  it("emits a per-account `set` event when a meter cooldown is written", async () => {
    const fired: CooldownEvent[] = [];
    setCooldownEventSink((e) => fired.push(e));
    await applyProviderCooldownOnFailure(
      { provider: "anthropic", profileId: "anthropic:work", store: makeStore(), now: NOW },
      fakeUsage(maxed),
    );
    expect(fired).toEqual([
      {
        type: "set",
        profileId: "anthropic:work",
        provider: "anthropic",
        until: WEEK,
        reason: "weekly-limit",
      },
    ]);
  });

  it("emits a `set` event on a generic burst (aggregator account)", async () => {
    const fired: CooldownEvent[] = [];
    setCooldownEventSink((e) => fired.push(e));
    await applyProviderCooldownOnFailure(
      {
        provider: "openrouter",
        profileId: "openrouter:default",
        store: makeStore(),
        now: NOW,
        rateLimitEvents: events(NOW - 60_000, NOW - 30_000, NOW),
      },
      null,
    );
    expect(fired).toEqual([
      {
        type: "set",
        profileId: "openrouter:default",
        provider: "openrouter",
        until: NOW + 60 * 60_000,
        reason: "rate-limit-burst",
      },
    ]);
  });

  it("emits nothing when no cooldown is set (proven under limit)", async () => {
    const fired: CooldownEvent[] = [];
    setCooldownEventSink((e) => fired.push(e));
    await applyProviderCooldownOnFailure(
      { provider: "anthropic", profileId: "anthropic:work", store: makeStore(), now: NOW },
      fakeUsage(underLimit),
    );
    expect(fired).toEqual([]);
  });
});
