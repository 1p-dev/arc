import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { __testing as authProfileUsageTesting, isProfileInCooldown } from "../auth-profiles/usage.js";
import { noteProviderRateLimitAsync, resetCooldownCoordinatorForTests, restAccountIfFullAsync } from "./on-failure.js";
import { resetRateLimitLogForTests } from "./rate-limit-log.js";
import { setAccountUsageProviderForTests } from "./usage-provider.js";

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

const NOW = 1_700_000_000_000;
const WEEK = NOW + 5 * 24 * 60 * 60_000;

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
/** Maxed windows, but Anthropic is still serving the account on usage credits. */
const maxedOnExtraUsage: ProviderUsageSnapshot = {
  ...maxed,
  extraUsage: { enabled: true, canServe: true, usedPercent: 42 },
};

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

const genuine = () => new Error("Rate limit exceeded");

beforeEach(() => {
  vi.clearAllMocks();
  storeMocks.updateAuthProfileStoreWithLock.mockResolvedValue(null);
  authProfileUsageTesting.setDepsForTest({
    updateAuthProfileStoreWithLock: storeMocks.updateAuthProfileStoreWithLock,
  });
  resetRateLimitLogForTests();
  resetCooldownCoordinatorForTests();
});

afterEach(() => {
  setAccountUsageProviderForTests(null);
});

describe("noteProviderRateLimit (per-account trigger)", () => {
  it("ignores a transient throttle (no cooldown, nothing recorded)", async () => {
    const store = makeStore();
    setAccountUsageProviderForTests(() => null);
    await noteProviderRateLimitAsync({
      provider: "openrouter",
      profileId: "openrouter:default",
      store,
      error: new Error("Rate limited"),
      now: NOW,
    });
    expect(isProfileInCooldown(store, "openrouter:default", NOW)).toBe(false);
  });

  it("ignores non-rate-limit failures (timeout)", async () => {
    const store = makeStore();
    setAccountUsageProviderForTests(() => null);
    await noteProviderRateLimitAsync({
      provider: "openrouter",
      profileId: "openrouter:default",
      store,
      error: new Error("request timed out"),
      now: NOW,
    });
    expect(isProfileInCooldown(store, "openrouter:default", NOW)).toBe(false);
  });

  it("does nothing when no profileId is known", async () => {
    const store = makeStore();
    setAccountUsageProviderForTests(() => null);
    await noteProviderRateLimitAsync({
      provider: "openrouter",
      profileId: "",
      store,
      error: genuine(),
      now: NOW,
    });
    expect(storeMocks.updateAuthProfileStoreWithLock).not.toHaveBeenCalled();
  });

  it("cools a generic account after a burst of genuine rate-limits", async () => {
    const store = makeStore();
    setAccountUsageProviderForTests(() => null);
    for (const t of [NOW - 2000, NOW - 1000, NOW]) {
      await noteProviderRateLimitAsync({
        provider: "openrouter",
        profileId: "openrouter:default",
        store,
        error: genuine(),
        now: t,
      });
    }
    expect(isProfileInCooldown(store, "openrouter:default", NOW)).toBe(true);
    expect(store.usageStats?.["openrouter:default"]?.usageCooldownReason).toBe("rate-limit-burst");
  });

  it.each([
    ["with a status", "429: API key concurrency limit reached: 1 active requests of 1 allowed."],
    [
      "as a bare body",
      '{"error":{"type":"rate_limit_error","code":"rate_limit_exceeded","message":"API key concurrency limit reached: 1 active requests of 1 allowed."}}',
    ],
  ])("never cools an account for refusals of simultaneous requests, %s", async (_label, message) => {
    const store = makeStore();
    setAccountUsageProviderForTests(() => null);
    for (const t of [NOW - 2000, NOW, NOW, NOW]) {
      await noteProviderRateLimitAsync({
        provider: "openrouter",
        profileId: "openrouter:default",
        store,
        error: new Error(message),
        now: t,
      });
    }
    expect(isProfileInCooldown(store, "openrouter:default", NOW)).toBe(false);
    expect(store.usageStats?.["openrouter:default"]?.usageCooldownUntil).toBeUndefined();
  });

  it.each([
    ["429 Organization-level TPD limit reached"],
    // Example wordings, not quoted from a provider.
    ["429 Rate limit reached for requests"],
    ["429 Usage limit reached for 5 hour. Your limit will reset at 2026-12-22 12:00:00"],
  ])("still cools an account for an hour after three genuine limits: %s", async (message) => {
    const store = makeStore();
    setAccountUsageProviderForTests(() => null);
    for (const t of [NOW - 2000, NOW - 1000, NOW]) {
      await noteProviderRateLimitAsync({
        provider: "openrouter",
        profileId: "openrouter:default",
        store,
        error: new Error(message),
        now: t,
      });
    }
    expect(store.usageStats?.["openrouter:default"]).toMatchObject({
      usageCooldownUntil: NOW + 60 * 60_000,
      usageCooldownReason: "rate-limit-burst",
    });
  });

  it("does not cool a generic account below the burst threshold", async () => {
    const store = makeStore();
    setAccountUsageProviderForTests(() => null);
    await noteProviderRateLimitAsync({
      provider: "openrouter",
      profileId: "openrouter:default",
      store,
      error: genuine(),
      now: NOW,
    });
    expect(isProfileInCooldown(store, "openrouter:default", NOW)).toBe(false);
  });

  it("confirms live usage and cools a maxed meter account", async () => {
    const store = makeStore();
    setAccountUsageProviderForTests(() => ({ getUsageNow: async () => maxed }));
    await noteProviderRateLimitAsync({
      provider: "anthropic",
      profileId: "anthropic:work",
      store,
      error: genuine(),
      now: NOW,
    });
    expect(store.usageStats?.["anthropic:work"]?.usageCooldownReason).toBe("weekly-limit");
  });

  it("does not cool a meter account whose live usage is under the limit", async () => {
    const store = makeStore();
    setAccountUsageProviderForTests(() => ({ getUsageNow: async () => underLimit }));
    await noteProviderRateLimitAsync({
      provider: "anthropic",
      profileId: "anthropic:work",
      store,
      error: genuine(),
      now: NOW,
    });
    expect(isProfileInCooldown(store, "anthropic:work", NOW)).toBe(false);
  });

  it("cooling one account leaves its sibling usable", async () => {
    const store = makeStore();
    setAccountUsageProviderForTests(() => ({ getUsageNow: async () => maxed }));
    await noteProviderRateLimitAsync({
      provider: "anthropic",
      profileId: "anthropic:work",
      store,
      error: genuine(),
      now: NOW,
    });
    expect(isProfileInCooldown(store, "anthropic:work", NOW)).toBe(true);
    expect(isProfileInCooldown(store, "anthropic:default", NOW)).toBe(false);
  });

  it("does not cool a maxed meter account that extra usage is still serving", async () => {
    // Anthropic returns no 429 at 100% while credits pay, so this path is not
    // the live symptom -- but a 429 from anywhere else must not bench an account
    // the provider is happily serving either.
    const store = makeStore();
    setAccountUsageProviderForTests(() => ({ getUsageNow: async () => maxedOnExtraUsage }));
    await noteProviderRateLimitAsync({
      provider: "anthropic",
      profileId: "anthropic:work",
      store,
      error: genuine(),
      now: NOW,
    });
    expect(isProfileInCooldown(store, "anthropic:work", NOW)).toBe(false);
    expect(store.usageStats?.["anthropic:work"]?.usageCooldownReason).toBeUndefined();
  });

  it("cools a maxed meter account once its extra usage stops paying", async () => {
    const store = makeStore();
    setAccountUsageProviderForTests(() => ({
      getUsageNow: async () => ({
        ...maxed,
        extraUsage: { enabled: true, canServe: false, spendLimitReached: true },
      }),
    }));
    await noteProviderRateLimitAsync({
      provider: "anthropic",
      profileId: "anthropic:work",
      store,
      error: genuine(),
      now: NOW,
    });
    expect(store.usageStats?.["anthropic:work"]?.usageCooldownReason).toBe("weekly-limit");
  });

  // ---- concurrency: the operator's core requirement ----

  it("coalesces N concurrent failures on one account into ONE usage read + ONE write", async () => {
    const store = makeStore();
    let reads = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    setAccountUsageProviderForTests(() => ({
      getUsageNow: async () => {
        reads += 1;
        await gate;
        return maxed;
      },
    }));

    const all = Promise.all(
      [0, 1, 2].map(() =>
        noteProviderRateLimitAsync({
          provider: "anthropic",
          profileId: "anthropic:work",
          store,
          error: genuine(),
          now: NOW,
        }),
      ),
    );
    release();
    await all;

    expect(reads).toBe(1);
    expect(store.usageStats?.["anthropic:work"]?.usageCooldownUntil).toBe(WEEK);
    expect(storeMocks.updateAuthProfileStoreWithLock).toHaveBeenCalledTimes(1);
  });

  it("trips a generic (non-meter) burst that arrives CONCURRENTLY, with a single write", async () => {
    const store = makeStore();
    setAccountUsageProviderForTests(() => null); // non-meter -> generic burst path
    // Three genuine rate-limits on one aggregator account, all at once.
    await Promise.all(
      [0, 1, 2].map(() =>
        noteProviderRateLimitAsync({
          provider: "openrouter",
          profileId: "openrouter:default",
          store,
          error: genuine(),
          now: NOW,
        }),
      ),
    );
    // The burst (3 in 2 min) must trip even though the three failures raced --
    // for an aggregator the generic burst is the ONLY cooldown mechanism.
    expect(isProfileInCooldown(store, "openrouter:default", NOW)).toBe(true);
    expect(store.usageStats?.["openrouter:default"]?.usageCooldownReason).toBe("rate-limit-burst");
    // Coalesced: the leader writes once; the followers short-circuit on the pre-check.
    expect(storeMocks.updateAuthProfileStoreWithLock).toHaveBeenCalledTimes(1);
  });

  it("trips a burst whose threshold is only reached by events that land DURING the leader's in-flight window", async () => {
    const store = makeStore();
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let signalEntered: () => void = () => {};
    const entered = new Promise<void>((resolve) => {
      signalEntered = resolve;
    });
    // A meter account whose live read is gated and returns UNREADABLE (null) so
    // it falls through to the generic burst path. The leader is held inside
    // getUsageNow while later failures arrive, so its burst snapshot is stale.
    setAccountUsageProviderForTests(() => ({
      getUsageNow: async () => {
        signalEntered();
        await gate;
        return null;
      },
    }));

    const note = () =>
      noteProviderRateLimitAsync({
        provider: "anthropic",
        profileId: "anthropic:work",
        store,
        error: genuine(),
        now: NOW,
      });

    const leader = note(); // event 1; becomes the in-flight leader
    await entered; // leader is now inside getUsageNow with a count-of-1 snapshot
    const f1 = note(); // event 2 — lands during the in-flight window
    const f2 = note(); // event 3 — burst threshold now reached
    releaseGate();
    await Promise.all([leader, f1, f2]);

    // The leader saw only 1 event so it did not trip; a follower re-evaluated
    // after awaiting and tripped the now-complete burst.
    expect(isProfileInCooldown(store, "anthropic:work", NOW)).toBe(true);
    expect(store.usageStats?.["anthropic:work"]?.usageCooldownReason).toBe("rate-limit-burst");
  });

  it("still confirms + cools when a TRANSIENT backoff cooldown was set this same failure", async () => {
    // run.ts calls maybeMarkAuthProfileFailure (which sets a short transient
    // `cooldownUntil`) just before the cooldown trigger. The pre-check must look
    // only at `usageCooldownUntil`, so this transient backoff does NOT suppress
    // the meter/burst cooldown.
    const store = makeStore();
    store.usageStats = { "anthropic:work": { cooldownUntil: NOW + 60_000 } };
    let reads = 0;
    setAccountUsageProviderForTests(() => ({
      getUsageNow: async () => {
        reads += 1;
        return maxed;
      },
    }));

    await noteProviderRateLimitAsync({
      provider: "anthropic",
      profileId: "anthropic:work",
      store,
      error: genuine(),
      now: NOW,
    });

    expect(reads).toBe(1); // the transient backoff did not short-circuit the confirm
    expect(store.usageStats?.["anthropic:work"]?.usageCooldownUntil).toBe(WEEK);
  });

  it("makes no usage read when the account is already cooled (pre-check)", async () => {
    const store = makeStore();
    store.usageStats = { "anthropic:work": { usageCooldownUntil: WEEK } };
    let reads = 0;
    setAccountUsageProviderForTests(() => ({
      getUsageNow: async () => {
        reads += 1;
        return maxed;
      },
    }));

    await noteProviderRateLimitAsync({
      provider: "anthropic",
      profileId: "anthropic:work",
      store,
      error: genuine(),
      now: NOW,
    });

    expect(reads).toBe(0);
    expect(storeMocks.updateAuthProfileStoreWithLock).not.toHaveBeenCalled();
  });
});

describe("an account whose router refused one of its models at a limit", () => {
  const refusedOnce = async (store: AuthProfileStore, at = NOW) =>
    await restAccountIfFullAsync({ provider: "anthropic", profileId: "anthropic:work", store, now: at });
  const meter = (snapshot: ProviderUsageSnapshot | null) =>
    setAccountUsageProviderForTests(() => ({ getUsageNow: async () => snapshot }));

  it("rests for every model until the reset, when its meter says all of it is used up", async () => {
    meter(maxed);
    const store = makeStore();
    await refusedOnce(store);
    expect(store.usageStats?.["anthropic:work"]).toMatchObject({
      usageCooldownUntil: WEEK,
      usageCooldownReason: "weekly-limit",
    });
    expect(isProfileInCooldown(store, "anthropic:default", NOW)).toBe(false);
  });

  it.each([
    ["shows room", underLimit],
    ["says usage credits still serve", maxedOnExtraUsage],
    ["can't be read", null],
    ["is an older reading of a full account", { ...maxed, stale: true }],
    [
      "kept its last reading of a full account after a failed one",
      { ...maxed, refreshIssue: { message: "HTTP 500", observedAt: NOW } } as ProviderUsageSnapshot,
    ],
    ["answers with an error", { ...maxed, error: "HTTP 500" }],
  ])(
    "stays open for its other models when the meter %s, however often one model is refused",
    async (_what, snapshot) => {
      meter(snapshot);
      const store = makeStore();
      for (let refusal = 0; refusal < 10; refusal += 1) {
        await refusedOnce(store, NOW + refusal);
      }
      expect(isProfileInCooldown(store, "anthropic:work", NOW + 10)).toBe(false);
    },
  );

  it("stays open for its other models when it has no meter", async () => {
    setAccountUsageProviderForTests(() => null);
    const store = makeStore();
    await refusedOnce(store);
    expect(isProfileInCooldown(store, "anthropic:work", NOW)).toBe(false);
  });

  it("marks each chat's own copy of the account when several are refused at once", async () => {
    meter(maxed);
    const stores = [makeStore(), makeStore(), makeStore()];
    await Promise.all(stores.map((store) => refusedOnce(store)));
    expect(stores.every((store) => isProfileInCooldown(store, "anthropic:work", NOW))).toBe(true);
  });
});
