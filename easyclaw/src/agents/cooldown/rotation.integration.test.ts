import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import {
  __testing as authProfileUsageTesting,
  isProfileInCooldown,
} from "../auth-profiles/usage.js";
import { noteProviderRateLimitAsync, resetCooldownCoordinatorForTests } from "./on-failure.js";
import { resetRateLimitLogForTests } from "./rate-limit-log.js";
import { setAccountUsageProviderForTests } from "./usage-provider.js";

/**
 * Integration: drives the REAL trigger entry (`noteProviderRateLimitAsync`)
 * through the real coordinator, strategies and `markProfileUsageCooldown`
 * writer, then reads back through the real `isProfileInCooldown` -- the exact
 * predicate the auth-profile rotation uses. Only the store's disk I/O is faked
 * (the lock applies the updater to an in-memory store).
 *
 * It encodes the whole point of the per-account design: cooling the account
 * that failed keeps the PROVIDER routable through a sibling, and only sidelines
 * the provider (model fallback) once EVERY account is cooled. This is the
 * behaviour the original provider-level cut got wrong.
 */

const storeMocks = vi.hoisted(() => ({
  saveAuthProfileStore: vi.fn(),
  updateAuthProfileStoreWithLock: vi.fn(),
}));

vi.mock("../auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/store.js")>()),
  updateAuthProfileStoreWithLock: storeMocks.updateAuthProfileStoreWithLock,
  saveAuthProfileStore: storeMocks.saveAuthProfileStore,
}));

const NOW = 1_700_000_000_000;
const WEEK = NOW + 5 * 24 * 60 * 60_000;
const maxed: ProviderUsageSnapshot = {
  provider: "anthropic",
  displayName: "Claude",
  windows: [{ label: "Week", usedPercent: 100, resetAt: WEEK }],
};

const PROFILES = ["anthropic:default", "anthropic:work"];

function makeStore(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "anthropic:default": { type: "api_key", provider: "anthropic", key: "a" },
      "anthropic:work": { type: "api_key", provider: "anthropic", key: "b" },
    },
    usageStats: {},
  };
}

/** Make the cross-process lock apply the updater to the in-memory store (real
 *  writer logic, no disk), so a cooldown actually persists across calls. */
function lockApplies(store: AuthProfileStore) {
  storeMocks.updateAuthProfileStoreWithLock.mockImplementation(
    async ({ updater }: { updater: (s: AuthProfileStore) => boolean }) => {
      const changed = updater(store);
      return changed ? store : null;
    },
  );
}

/** The gate the model-fallback layer applies: a provider is usable while ANY of
 *  its accounts is not cooled. */
function anyAccountAvailable(store: AuthProfileStore, now: number): boolean {
  return PROFILES.some((id) => !isProfileInCooldown(store, id, now));
}

const genuine = () => new Error("Rate limit exceeded");

beforeEach(() => {
  vi.clearAllMocks();
  authProfileUsageTesting.setDepsForTest({
    saveAuthProfileStore: storeMocks.saveAuthProfileStore,
    updateAuthProfileStoreWithLock: storeMocks.updateAuthProfileStoreWithLock,
  });
  resetRateLimitLogForTests();
  resetCooldownCoordinatorForTests();
});

afterEach(() => {
  setAccountUsageProviderForTests(null);
});

describe("per-account cooldown rotation contract (integration)", () => {
  it("cools the failing account, keeps the provider routable via a sibling, sidelines it only when ALL accounts are cooled", async () => {
    const store = makeStore();
    lockApplies(store);
    setAccountUsageProviderForTests(() => ({ getUsageNow: async () => maxed }));

    // Account A (work) hits its meter limit on a genuine rate-limit.
    await noteProviderRateLimitAsync({
      provider: "anthropic",
      profileId: "anthropic:work",
      store,
      error: genuine(),
      now: NOW,
    });
    expect(store.usageStats?.["anthropic:work"]?.usageCooldownUntil).toBe(WEEK);
    expect(isProfileInCooldown(store, "anthropic:work", NOW)).toBe(true);
    expect(isProfileInCooldown(store, "anthropic:default", NOW)).toBe(false);
    // Provider is STILL routable -- rotation serves the same model from the sibling.
    expect(anyAccountAvailable(store, NOW)).toBe(true);

    // Now the sibling (default) maxes out too.
    await noteProviderRateLimitAsync({
      provider: "anthropic",
      profileId: "anthropic:default",
      store,
      error: genuine(),
      now: NOW,
    });
    expect(isProfileInCooldown(store, "anthropic:default", NOW)).toBe(true);
    // Only NOW is the whole provider sidelined -> the router falls to the next model.
    expect(anyAccountAvailable(store, NOW)).toBe(false);
  });
});
