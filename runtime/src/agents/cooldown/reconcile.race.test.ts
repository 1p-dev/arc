import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import * as storeModule from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { __testing as usageTesting, clearProfileUsageAndRateLimitCooldowns } from "../auth-profiles/usage.js";
import { type CooldownEvent, setCooldownEventSink } from "./events.js";
import { reconcileProviderUsageCooldowns } from "./reconcile.js";

const NOW = 1_700_000_000_000;
const RESET = NOW + 5 * 60 * 60_000;
const COOLDOWN = NOW + 7 * 24 * 60 * 60_000;
const PROFILE_ID = "anthropic:default";

afterEach(() => {
  usageTesting.setDepsForTest(null);
  setCooldownEventSink(null);
  vi.restoreAllMocks();
});

describe("clearProfileUsageAndRateLimitCooldowns lock-time guards", () => {
  it("refuses to clear when a concurrent later 429 wrote a newer lastFailureAt inside the store lock", async () => {
    const staleInMemory: AuthProfileStore = {
      version: 1,
      profiles: {
        [PROFILE_ID]: { type: "oauth", provider: "anthropic", access: "a", refresh: "r", expires: COOLDOWN },
      },
      usageStats: {
        [PROFILE_ID]: {
          usageCooldownUntil: COOLDOWN,
          cooldownUntil: NOW + 60_000,
          lastFailureAt: NOW - 10_000,
        },
      },
    };
    // Disk store received a concurrent 429 AFTER the observation timestamp.
    const freshOnDisk: AuthProfileStore = {
      version: 1,
      profiles: { ...staleInMemory.profiles },
      usageStats: {
        [PROFILE_ID]: {
          usageCooldownUntil: COOLDOWN,
          cooldownUntil: NOW + 120_000,
          lastFailureAt: NOW + 5_000,
        },
      },
    };
    usageTesting.setDepsForTest({
      updateAuthProfileStoreWithLock: async ({ updater }) => (updater(freshOnDisk) ? freshOnDisk : null),
    });

    const changed = await clearProfileUsageAndRateLimitCooldowns({
      store: staleInMemory,
      profileId: PROFILE_ID,
      now: NOW,
      observedAt: NOW,
    });

    expect(changed).toBe(false);
    // Neither disk nor stale snapshot should have been wiped.
    expect(freshOnDisk.usageStats?.[PROFILE_ID]?.cooldownUntil).toBe(NOW + 120_000);
    expect(staleInMemory.usageStats?.[PROFILE_ID]?.cooldownUntil).toBe(NOW + 60_000);
  });

  it("refuses to clear on an equal timestamp (requires strictly newer observedAt > lastFailureAt)", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [PROFILE_ID]: { type: "oauth", provider: "anthropic", access: "a", refresh: "r", expires: COOLDOWN },
      },
      usageStats: {
        [PROFILE_ID]: {
          usageCooldownUntil: COOLDOWN,
          lastFailureAt: NOW,
        },
      },
    };
    usageTesting.setDepsForTest({
      updateAuthProfileStoreWithLock: async ({ updater }) => (updater(store) ? store : null),
    });

    const changed = await clearProfileUsageAndRateLimitCooldowns({
      store,
      profileId: PROFILE_ID,
      now: NOW,
      observedAt: NOW,
    });

    expect(changed).toBe(false);
    expect(store.usageStats?.[PROFILE_ID]?.usageCooldownUntil).toBe(COOLDOWN);
  });

  it("preserves blocked supplemental model holds and disabledUntil when account-wide capacity recovers", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [PROFILE_ID]: { type: "oauth", provider: "anthropic", access: "a", refresh: "r", expires: COOLDOWN },
      },
      usageStats: {
        [PROFILE_ID]: {
          usageCooldownUntil: COOLDOWN,
          cooldownUntil: NOW + 60_000,
          disabledUntil: COOLDOWN,
          disabledReason: "billing",
          modelCooldowns: {
            "claude-fable-5": { until: COOLDOWN, reason: "model_rate_limit" },
          },
          lastFailureAt: NOW - 30_000,
        },
      },
    };
    usageTesting.setDepsForTest({
      updateAuthProfileStoreWithLock: async ({ updater }) => (updater(store) ? store : null),
    });
    vi.spyOn(storeModule, "loadAuthProfileStoreForRuntime").mockReturnValue(store);

    const fired: CooldownEvent[] = [];
    setCooldownEventSink((e) => fired.push(e));

    const snapshot: ProviderUsageSnapshot = {
      provider: "anthropic",
      displayName: "Claude",
      profileId: PROFILE_ID,
      windows: [
        { label: "5h", usedPercent: 15, resetAt: RESET },
        { label: "Week", usedPercent: 40, resetAt: COOLDOWN },
        { label: "Fable 5", usedPercent: 100, resetAt: COOLDOWN, blocked: true, accountWide: false },
      ],
      observedAt: NOW,
      lastSuccessAt: NOW,
    };

    const cleared = await reconcileProviderUsageCooldowns({ updatedAt: NOW, providers: [snapshot] }, NOW);

    expect(cleared).toEqual([PROFILE_ID]);
    expect(fired).toEqual([{ type: "cleared", profileId: PROFILE_ID, provider: "anthropic" }]);
    expect(store.usageStats?.[PROFILE_ID]?.usageCooldownUntil).toBeUndefined();
    expect(store.usageStats?.[PROFILE_ID]?.cooldownUntil).toBeUndefined();
    // Blocked supplemental model hold AND permanent disabledUntil both survive intact.
    expect(store.usageStats?.[PROFILE_ID]?.modelCooldowns).toEqual({
      "claude-fable-5": { until: COOLDOWN, reason: "model_rate_limit" },
    });
    expect(store.usageStats?.[PROFILE_ID]?.disabledUntil).toBe(COOLDOWN);

    // Second poll with only the blocked supplemental model hold left must NOT clear or emit an event.
    fired.length = 0;
    const secondCleared = await reconcileProviderUsageCooldowns(
      { updatedAt: NOW + 1_000, providers: [snapshot] },
      NOW + 1_000,
    );
    expect(secondCleared).toEqual([]);
    expect(fired).toEqual([]);
    expect(store.usageStats?.[PROFILE_ID]?.modelCooldowns).toEqual({
      "claude-fable-5": { until: COOLDOWN, reason: "model_rate_limit" },
    });
  });
});
