import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore, ProfileUsageStats } from "./types.js";
import {
  __testing as authProfileUsageTesting,
  clearAuthProfileCooldown,
  clearExpiredCooldowns,
  clearProfileUsageAndRateLimitCooldowns,
  clearProfileUsageCooldown,
  formatUsageCooldownMessage,
  isProfileInCooldown,
  listActiveUsageCooldowns,
  listReconnectNeededAccounts,
  markAuthProfileFailure,
  markAuthProfileUsed,
  markProfileUsageCooldown,
  resolveProfilesUnavailableReason,
  resolveProfileUnusableUntil,
  resolveProfileUnusableUntilForDisplay,
} from "./usage.js";

const storeMocks = vi.hoisted(() => ({
  updateAuthProfileStoreWithLock: vi.fn().mockResolvedValue(null),
}));

vi.mock("./store.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./store.js")>();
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

function makeStore(usageStats: AuthProfileStore["usageStats"]): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "anthropic:default": { type: "api_key", provider: "anthropic", key: "sk-test" },
      "openai:default": { type: "api_key", provider: "openai", key: "sk-test-2" },
      "openrouter:default": { type: "api_key", provider: "openrouter", key: "sk-or-test" },
      "kilocode:default": { type: "api_key", provider: "kilocode", key: "sk-kc-test" },
    },
    usageStats,
  };
}

function expectProfileErrorStateCleared(stats: NonNullable<AuthProfileStore["usageStats"]>[string] | undefined) {
  expect(stats?.cooldownUntil).toBeUndefined();
  expect(stats?.disabledUntil).toBeUndefined();
  expect(stats?.disabledReason).toBeUndefined();
  expect(stats?.errorCount).toBe(0);
  expect(stats?.failureCounts).toBeUndefined();
}

describe("resolveProfileUnusableUntil", () => {
  it("returns null when both values are missing or invalid", () => {
    expect(resolveProfileUnusableUntil({})).toBeNull();
    expect(resolveProfileUnusableUntil({ cooldownUntil: 0, disabledUntil: Number.NaN })).toBeNull();
  });

  it("returns the latest active timestamp", () => {
    expect(resolveProfileUnusableUntil({ cooldownUntil: 100, disabledUntil: 200 })).toBe(200);
    expect(resolveProfileUnusableUntil({ cooldownUntil: 300 })).toBe(300);
  });
});

describe("resolveProfileUnusableUntilForDisplay", () => {
  it("hides cooldown markers for OpenRouter profiles", () => {
    const store = makeStore({
      "openrouter:default": {
        cooldownUntil: Date.now() + 60_000,
      },
    });

    expect(resolveProfileUnusableUntilForDisplay(store, "openrouter:default")).toBeNull();
  });

  it("keeps cooldown markers visible for other providers", () => {
    const until = Date.now() + 60_000;
    const store = makeStore({
      "anthropic:default": {
        cooldownUntil: until,
      },
    });

    expect(resolveProfileUnusableUntilForDisplay(store, "anthropic:default")).toBe(until);
  });
});

// ---------------------------------------------------------------------------
// isProfileInCooldown
// ---------------------------------------------------------------------------

describe("isProfileInCooldown", () => {
  it("returns false when profile has no usage stats", () => {
    const store = makeStore(undefined);
    expect(isProfileInCooldown(store, "anthropic:default")).toBe(false);
  });

  it("returns true when cooldownUntil is in the future", () => {
    const store = makeStore({
      "anthropic:default": { cooldownUntil: Date.now() + 60_000 },
    });
    expect(isProfileInCooldown(store, "anthropic:default")).toBe(true);
  });

  it("returns false when cooldownUntil has passed", () => {
    const store = makeStore({
      "anthropic:default": { cooldownUntil: Date.now() - 1_000 },
    });
    expect(isProfileInCooldown(store, "anthropic:default")).toBe(false);
  });

  it("returns true when disabledUntil is in the future (even if cooldownUntil expired)", () => {
    const store = makeStore({
      "anthropic:default": {
        cooldownUntil: Date.now() - 1_000,
        disabledUntil: Date.now() + 60_000,
      },
    });
    expect(isProfileInCooldown(store, "anthropic:default")).toBe(true);
  });

  it("returns false for OpenRouter even when cooldown fields exist", () => {
    const store = makeStore({
      "openrouter:default": {
        cooldownUntil: Date.now() + 60_000,
        disabledUntil: Date.now() + 60_000,
        disabledReason: "billing",
      },
    });
    expect(isProfileInCooldown(store, "openrouter:default")).toBe(false);
  });

  it("returns false for Kilocode even when cooldown fields exist", () => {
    const store = makeStore({
      "kilocode:default": {
        cooldownUntil: Date.now() + 60_000,
        disabledUntil: Date.now() + 60_000,
        disabledReason: "billing",
      },
    });
    expect(isProfileInCooldown(store, "kilocode:default")).toBe(false);
  });
});

describe("resolveProfilesUnavailableReason", () => {
  // The claim the operator's mai card falsified (2026-08-21): a CLASSIFIABLE
  // all-unusable state must never land in `unknown`. Each row is a store
  // shape that left the provider with no usable account, and its reason.
  it.each([
    {
      name: "every account switched off by the operator",
      store: {
        ...makeStore({}),
        operatorDisabled: {
          "anthropic:default": { setAt: 1 },
          "openai:default": { setAt: 1 },
        },
      },
      profileIds: ["anthropic:default", "openai:default"],
      expected: "no_usable_account",
    },
    {
      name: "every account's refresh chain is terminal (standing disable, no window)",
      store: makeStore({
        "anthropic:default": {
          oauthRefreshFailure: {
            credentialHash: "h1",
            kind: "terminal",
            attemptCount: 3,
            failedAt: 1,
          },
        },
      }),
      profileIds: ["anthropic:default"],
      expected: "auth_permanent",
    },
    {
      name: "one switched off, one usage-cooled: the cooling one speaks (it can recover)",
      store: {
        ...makeStore({ "openai:default": { usageCooldownUntil: Number.MAX_SAFE_INTEGER } }),
        operatorDisabled: { "anthropic:default": { setAt: 1 } },
      },
      profileIds: ["anthropic:default", "openai:default"],
      expected: "rate_limit",
    },
    {
      name: "a usable account among the candidates: not the all-unusable case",
      store: {
        ...makeStore({}),
        operatorDisabled: { "anthropic:default": { setAt: 1 } },
      },
      profileIds: ["anthropic:default", "openai:default"],
      expected: null,
    },
    { name: "no candidates at all", store: makeStore({}), profileIds: [], expected: null },
  ])("never degrades a classifiable state to unknown: $name", ({ store, profileIds, expected }) => {
    expect(
      resolveProfilesUnavailableReason({
        store: store as AuthProfileStore,
        profileIds,
        now: Date.now(),
      }),
    ).toBe(expected);
  });

  it("prefers active disabledReason when profiles are disabled", () => {
    const now = Date.now();
    const store = makeStore({
      "anthropic:default": {
        disabledUntil: now + 60_000,
        disabledReason: "billing",
      },
    });

    expect(
      resolveProfilesUnavailableReason({
        store,
        profileIds: ["anthropic:default"],
        now,
      }),
    ).toBe("billing");
  });

  it("returns auth_permanent for active permanent auth disables", () => {
    const now = Date.now();
    const store = makeStore({
      "anthropic:default": {
        disabledUntil: now + 60_000,
        disabledReason: "auth_permanent",
      },
    });

    expect(
      resolveProfilesUnavailableReason({
        store,
        profileIds: ["anthropic:default"],
        now,
      }),
    ).toBe("auth_permanent");
  });

  it("uses recorded non-rate-limit failure counts for active cooldown windows", () => {
    const now = Date.now();
    const store = makeStore({
      "anthropic:default": {
        cooldownUntil: now + 60_000,
        failureCounts: { auth: 3, rate_limit: 1 },
      },
    });

    expect(
      resolveProfilesUnavailableReason({
        store,
        profileIds: ["anthropic:default"],
        now,
      }),
    ).toBe("auth");
  });

  it("returns overloaded for active overloaded cooldown windows", () => {
    const now = Date.now();
    const store = makeStore({
      "anthropic:default": {
        cooldownUntil: now + 60_000,
        failureCounts: { overloaded: 2, rate_limit: 1 },
      },
    });

    expect(
      resolveProfilesUnavailableReason({
        store,
        profileIds: ["anthropic:default"],
        now,
      }),
    ).toBe("overloaded");
  });

  it("falls back to unknown when active cooldown has no reason history", () => {
    const now = Date.now();
    const store = makeStore({
      "anthropic:default": {
        cooldownUntil: now + 60_000,
      },
    });

    expect(
      resolveProfilesUnavailableReason({
        store,
        profileIds: ["anthropic:default"],
        now,
      }),
    ).toBe("unknown");
  });

  it("ignores expired windows and returns null when no profile is actively unavailable", () => {
    const now = Date.now();
    const store = makeStore({
      "anthropic:default": {
        cooldownUntil: now - 1_000,
        failureCounts: { auth: 5 },
      },
      "anthropic:backup": {
        disabledUntil: now - 500,
        disabledReason: "billing",
      },
    });

    expect(
      resolveProfilesUnavailableReason({
        store,
        profileIds: ["anthropic:default", "anthropic:backup"],
        now,
      }),
    ).toBeNull();
  });

  it("breaks ties by reason priority for equal active failure counts", () => {
    const now = Date.now();
    const store = makeStore({
      "anthropic:default": {
        cooldownUntil: now + 60_000,
        failureCounts: { timeout: 2, auth: 2 },
      },
    });

    expect(
      resolveProfilesUnavailableReason({
        store,
        profileIds: ["anthropic:default"],
        now,
      }),
    ).toBe("auth");
  });

  it("classifies a pure usage cooldown as rate_limit (was silently 'unknown')", () => {
    // The customer store shape: ONLY usageCooldownUntil + reason, no transient
    // cooldownUntil, no failureCounts. Previously scored nothing -> "unknown"
    // -> presented as "request failed" instead of "usage limit reached".
    const now = Date.now();
    const store = makeStore({
      "anthropic:default": {
        lastFailureAt: now - 5_000,
        usageCooldownUntil: now + 60_000,
        usageCooldownReason: "5h-limit",
      },
    });

    expect(
      resolveProfilesUnavailableReason({
        store,
        profileIds: ["anthropic:default"],
        now,
      }),
    ).toBe("rate_limit");
  });

  it("lets an explicit disabled reason outrank a sibling's usage cooldown", () => {
    const now = Date.now();
    const store = makeStore({
      "anthropic:default": {
        disabledUntil: now + 60_000,
        disabledReason: "billing",
      },
      "openai:default": {
        usageCooldownUntil: now + 60_000,
        usageCooldownReason: "weekly-limit",
      },
    });

    expect(
      resolveProfilesUnavailableReason({
        store,
        profileIds: ["anthropic:default", "openai:default"],
        now,
      }),
    ).toBe("billing");
  });

  it("ignores an expired usage cooldown", () => {
    const now = Date.now();
    const store = makeStore({
      "anthropic:default": {
        usageCooldownUntil: now - 1_000,
        usageCooldownReason: "5h-limit",
      },
    });

    expect(
      resolveProfilesUnavailableReason({
        store,
        profileIds: ["anthropic:default"],
        now,
      }),
    ).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// listActiveUsageCooldowns + formatUsageCooldownMessage
// ---------------------------------------------------------------------------

describe("listActiveUsageCooldowns", () => {
  it("returns active usage cooldowns soonest-first with the best account label", () => {
    const now = Date.UTC(2026, 0, 1, 9, 30);
    const store = makeStore({
      "anthropic:default": {
        usageCooldownUntil: now + 50 * 60_000,
        usageCooldownReason: "5h-limit",
      },
      "anthropic:work": {
        usageCooldownUntil: now + 20 * 60_000,
        usageCooldownReason: "weekly-limit",
      },
      "openai:default": { cooldownUntil: now + 60_000 }, // transient only -> excluded
    });
    store.profiles["anthropic:work"] = {
      type: "api_key",
      provider: "anthropic",
      key: "sk-test-3",
      metadata: { displayName: "D2" },
    };
    Object.assign(store, {
      accounts: { "anthropic:default": { email: "max@acme.io" } }, // pii-ok: synthetic fixture
    });

    const rows = listActiveUsageCooldowns(store, ["anthropic:default", "anthropic:work", "openai:default"], now);
    expect(rows.map((r) => r.profileId)).toEqual(["anthropic:work", "anthropic:default"]);
    // Operator display name wins, then the signed-in email.
    expect(rows[0].accountLabel).toBe("D2");
    expect(rows[1].accountLabel).toBe("max@acme.io"); // pii-ok: synthetic fixture
    expect(rows[1].reason).toBe("5h-limit");
  });

  it("falls back to the profile slot name and drops expired windows", () => {
    const now = Date.now();
    const store = makeStore({
      "anthropic:default": { usageCooldownUntil: now + 60_000 },
      "openai:default": { usageCooldownUntil: now - 1_000, usageCooldownReason: "meter" },
    });

    const rows = listActiveUsageCooldowns(store, ["anthropic:default", "openai:default"], now);
    expect(rows).toHaveLength(1);
    expect(rows[0].accountLabel).toBe("default");
  });
});

describe("formatUsageCooldownMessage", () => {
  it("names the single limited account, its limit, and the reset time", () => {
    const until = Date.UTC(2026, 0, 1, 9, 55);
    const now = until - 25 * 60_000;
    const message = formatUsageCooldownMessage({
      providerLabel: "Claude",
      cooldowns: [
        { profileId: "anthropic:default", accountLabel: "max@acme.io", until, reason: "5h-limit" }, // pii-ok: synthetic fixture
      ],
      now,
    });
    expect(message).toBe(
      "Your Claude account (max@acme.io) hit its 5-hour usage limit; it is usable again in about 25 minutes (09:55 UTC).", // pii-ok: synthetic fixture
    );
  });

  it("summarizes multiple limited accounts with the soonest reset", () => {
    const until = Date.UTC(2026, 0, 1, 12, 0);
    const now = until - 2 * 60 * 60_000;
    const message = formatUsageCooldownMessage({
      providerLabel: "Claude",
      cooldowns: [
        { profileId: "anthropic:default", accountLabel: "a@x.io", until, reason: "5h-limit" }, // pii-ok: synthetic fixture
        { profileId: "anthropic:work", accountLabel: "b@x.io", until: until + 60_000 }, // pii-ok: synthetic fixture
      ],
      now,
    });
    expect(message).toBe(
      "All 2 Claude accounts (a@x.io, b@x.io) hit their usage limits; the first is usable again in about 2 hours (12:00 UTC).", // pii-ok: synthetic fixture
    );
  });

  it("returns null when nothing is usage-cooled", () => {
    expect(formatUsageCooldownMessage({ providerLabel: "Claude", cooldowns: [] })).toBeNull();
  });

  it("names the account a reconnect would bring back beside the limited ones", () => {
    const until = Date.UTC(2026, 0, 1, 4, 0);
    const now = until - 7 * 60 * 60_000;
    const message = formatUsageCooldownMessage({
      providerLabel: "Claude",
      cooldowns: [
        { profileId: "anthropic:d3", accountLabel: "D3", until, reason: "weekly-limit" },
        { profileId: "anthropic:d2", accountLabel: "D2", until: until + 38 * 60 * 60_000, reason: "weekly-limit" },
      ],
      reconnectNeeded: [{ profileId: "anthropic:default", accountLabel: "D1" }],
      now,
    });
    expect(message).toBe(
      "2 Claude accounts (D3, D2) hit their usage limits; the first is usable again in about 7 hours (04:00 UTC). " +
        "Your Claude account (D1) needs reconnecting: its sign-in on this instance was rejected. Reconnect it under Admin → Accounts & Pools.",
    );
  });

  it("names the reconnect alone when nothing is usage-cooled", () => {
    expect(
      formatUsageCooldownMessage({
        providerLabel: "Claude",
        cooldowns: [],
        reconnectNeeded: [{ profileId: "anthropic:default", accountLabel: "D1" }],
      }),
    ).toBe(
      "Your Claude account (D1) needs reconnecting: its sign-in on this instance was rejected. Reconnect it under Admin → Accounts & Pools.",
    );
  });
});

describe("listReconnectNeededAccounts", () => {
  it("lists only the accounts with standing terminal refresh evidence", () => {
    const now = Date.now();
    const store = makeStore({
      "anthropic:default": {
        usageCooldownUntil: now - 1_000,
        oauthRefreshFailure: { kind: "terminal", credentialHash: "abc", attemptCount: 1, failedAt: now - 60_000 },
      } as ProfileUsageStats,
      "openai:default": { usageCooldownUntil: now + 60_000 },
    });
    const rows = listReconnectNeededAccounts(store, ["anthropic:default", "openai:default"]);
    expect(rows).toEqual([{ profileId: "anthropic:default", accountLabel: "default" }]);
  });

  it("carries the deadline when the credential still works, and the sentence says so", () => {
    const now = Date.now();
    const until = Date.UTC(2026, 0, 1, 22, 22);
    const store = makeStore({
      "anthropic:default": {
        oauthRefreshFailure: { kind: "terminal", credentialHash: "abc", attemptCount: 1, failedAt: now - 60_000 },
      } as ProfileUsageStats,
    });
    (store.profiles["anthropic:default"] as { expires?: number }).expires = now + 2 * 60 * 60_000;
    const rows = listReconnectNeededAccounts(store, ["anthropic:default"]);
    expect(rows).toHaveLength(1);
    expect(rows[0].until).toBe(now + 2 * 60 * 60_000);
    expect(
      formatUsageCooldownMessage({
        providerLabel: "Claude",
        cooldowns: [],
        reconnectNeeded: [{ profileId: "anthropic:default", accountLabel: "D1", until }],
      }),
    ).toBe(
      "Your Claude account (D1) still works until 22:22 UTC, but its sign-in on this instance can no longer be refreshed. Reconnect it under Admin → Accounts & Pools before then.",
    );
  });
});

// ---------------------------------------------------------------------------
// clearExpiredCooldowns
// ---------------------------------------------------------------------------

describe("clearExpiredCooldowns", () => {
  it("returns false on empty usageStats", () => {
    const store = makeStore(undefined);
    expect(clearExpiredCooldowns(store)).toBe(false);
  });

  it("returns false when no profiles have cooldowns", () => {
    const store = makeStore({
      "anthropic:default": { lastUsed: Date.now() },
    });
    expect(clearExpiredCooldowns(store)).toBe(false);
  });

  it("returns false when cooldown is still active", () => {
    const future = Date.now() + 300_000;
    const store = makeStore({
      "anthropic:default": { cooldownUntil: future, errorCount: 3 },
    });

    expect(clearExpiredCooldowns(store)).toBe(false);
    expect(store.usageStats?.["anthropic:default"]?.cooldownUntil).toBe(future);
    expect(store.usageStats?.["anthropic:default"]?.errorCount).toBe(3);
  });

  it("clears expired cooldownUntil and resets errorCount", () => {
    const store = makeStore({
      "anthropic:default": {
        cooldownUntil: Date.now() - 1_000,
        errorCount: 4,
        failureCounts: { rate_limit: 3, timeout: 1 },
        lastFailureAt: Date.now() - 120_000,
      },
    });

    expect(clearExpiredCooldowns(store)).toBe(true);

    const stats = store.usageStats?.["anthropic:default"];
    expect(stats?.cooldownUntil).toBeUndefined();
    expect(stats?.errorCount).toBe(0);
    expect(stats?.failureCounts).toBeUndefined();
    // lastFailureAt preserved for failureWindowMs decay
    expect(stats?.lastFailureAt).toBeDefined();
  });

  it("clears expired disabledUntil and disabledReason", () => {
    const store = makeStore({
      "anthropic:default": {
        disabledUntil: Date.now() - 1_000,
        disabledReason: "billing",
        errorCount: 2,
        failureCounts: { billing: 2 },
      },
    });

    expect(clearExpiredCooldowns(store)).toBe(true);

    const stats = store.usageStats?.["anthropic:default"];
    expect(stats?.disabledUntil).toBeUndefined();
    expect(stats?.disabledReason).toBeUndefined();
    expect(stats?.errorCount).toBe(0);
    expect(stats?.failureCounts).toBeUndefined();
  });

  /**
   * The account-wide usage window. The branch that drops it has been here since
   * the per-account cooldown redesign but carried no case of its own, which is
   * how two anthropic accounts holding a twenty-hour-stale `usageCooldownUntil`
   * on mai (2026-08-31) read as an unpruned field rather than what they are.
   *
   * Scope worth stating with the pin: this sweep runs on the store the caller
   * holds and nothing writes it back (`resolveAuthProfileOrder` is its only
   * caller), so an expired window is dropped for the resolution in hand and the
   * value on disk survives until some other write replaces it.
   */
  it("clears an expired usage window and its reason", () => {
    const store = makeStore({
      "anthropic:default": {
        usageCooldownUntil: Date.now() - 20 * 3_600_000,
        usageCooldownReason: "5h-limit",
        errorCount: 2,
      },
    });

    expect(clearExpiredCooldowns(store)).toBe(true);

    const stats = store.usageStats?.["anthropic:default"];
    expect(stats?.usageCooldownUntil).toBeUndefined();
    expect(stats?.usageCooldownReason).toBeUndefined();
    expect(stats?.errorCount).toBe(0);
  });

  it("keeps a usage window that has not expired", () => {
    const future = Date.now() + 20 * 3_600_000;
    const store = makeStore({
      "anthropic:default": { usageCooldownUntil: future, usageCooldownReason: "weekly-limit" },
    });

    expect(clearExpiredCooldowns(store)).toBe(false);

    const stats = store.usageStats?.["anthropic:default"];
    expect(stats?.usageCooldownUntil).toBe(future);
    expect(stats?.usageCooldownReason).toBe("weekly-limit");
  });

  it("drops an expired usage window while a live one on another profile stays", () => {
    const future = Date.now() + 3_600_000;
    const store = makeStore({
      "anthropic:default": { usageCooldownUntil: Date.now() - 1_000, usageCooldownReason: "meter" },
      "anthropic:work": { usageCooldownUntil: future, usageCooldownReason: "weekly-limit" },
    });

    expect(clearExpiredCooldowns(store)).toBe(true);

    expect(store.usageStats?.["anthropic:default"]?.usageCooldownUntil).toBeUndefined();
    expect(store.usageStats?.["anthropic:work"]?.usageCooldownUntil).toBe(future);
    expect(store.usageStats?.["anthropic:work"]?.usageCooldownReason).toBe("weekly-limit");
  });

  it("handles independent expiry: cooldown expired but disabled still active", () => {
    const future = Date.now() + 3_600_000;
    const store = makeStore({
      "anthropic:default": {
        cooldownUntil: Date.now() - 1_000,
        disabledUntil: future,
        disabledReason: "billing",
        errorCount: 5,
        failureCounts: { rate_limit: 3, billing: 2 },
      },
    });

    expect(clearExpiredCooldowns(store)).toBe(true);

    const stats = store.usageStats?.["anthropic:default"];
    // cooldownUntil cleared
    expect(stats?.cooldownUntil).toBeUndefined();
    // disabledUntil still active — not touched
    expect(stats?.disabledUntil).toBe(future);
    expect(stats?.disabledReason).toBe("billing");
    // errorCount NOT reset because profile still has an active unusable window
    expect(stats?.errorCount).toBe(5);
    expect(stats?.failureCounts).toEqual({ rate_limit: 3, billing: 2 });
  });

  it("handles independent expiry: disabled expired but cooldown still active", () => {
    const future = Date.now() + 300_000;
    const store = makeStore({
      "anthropic:default": {
        cooldownUntil: future,
        disabledUntil: Date.now() - 1_000,
        disabledReason: "billing",
        errorCount: 3,
      },
    });

    expect(clearExpiredCooldowns(store)).toBe(true);

    const stats = store.usageStats?.["anthropic:default"];
    expect(stats?.cooldownUntil).toBe(future);
    expect(stats?.disabledUntil).toBeUndefined();
    expect(stats?.disabledReason).toBeUndefined();
    // errorCount NOT reset because cooldown is still active
    expect(stats?.errorCount).toBe(3);
  });

  it("resets errorCount only when both cooldown and disabled have expired", () => {
    const store = makeStore({
      "anthropic:default": {
        cooldownUntil: Date.now() - 2_000,
        disabledUntil: Date.now() - 1_000,
        disabledReason: "billing",
        errorCount: 4,
        failureCounts: { rate_limit: 2, billing: 2 },
      },
    });

    expect(clearExpiredCooldowns(store)).toBe(true);

    const stats = store.usageStats?.["anthropic:default"];
    expectProfileErrorStateCleared(stats);
  });

  it("processes multiple profiles independently", () => {
    const store = makeStore({
      "anthropic:default": {
        cooldownUntil: Date.now() - 1_000,
        errorCount: 3,
      },
      "openai:default": {
        cooldownUntil: Date.now() + 300_000,
        errorCount: 2,
      },
    });

    expect(clearExpiredCooldowns(store)).toBe(true);

    // Anthropic: expired → cleared
    expect(store.usageStats?.["anthropic:default"]?.cooldownUntil).toBeUndefined();
    expect(store.usageStats?.["anthropic:default"]?.errorCount).toBe(0);

    // OpenAI: still active → untouched
    expect(store.usageStats?.["openai:default"]?.cooldownUntil).toBeGreaterThan(Date.now());
    expect(store.usageStats?.["openai:default"]?.errorCount).toBe(2);
  });

  it("accepts an explicit `now` timestamp for deterministic testing", () => {
    const fixedNow = 1_700_000_000_000;
    const store = makeStore({
      "anthropic:default": {
        cooldownUntil: fixedNow - 1,
        errorCount: 2,
      },
    });

    expect(clearExpiredCooldowns(store, fixedNow)).toBe(true);
    expect(store.usageStats?.["anthropic:default"]?.cooldownUntil).toBeUndefined();
    expect(store.usageStats?.["anthropic:default"]?.errorCount).toBe(0);
  });

  it("clears cooldownUntil that equals exactly `now`", () => {
    const fixedNow = 1_700_000_000_000;
    const store = makeStore({
      "anthropic:default": {
        cooldownUntil: fixedNow,
        errorCount: 2,
      },
    });

    // ts >= cooldownUntil → should clear (cooldown "until" means the instant
    // at cooldownUntil the profile becomes available again).
    expect(clearExpiredCooldowns(store, fixedNow)).toBe(true);
    expect(store.usageStats?.["anthropic:default"]?.cooldownUntil).toBeUndefined();
    expect(store.usageStats?.["anthropic:default"]?.errorCount).toBe(0);
  });

  it("ignores NaN and Infinity cooldown values", () => {
    const store = makeStore({
      "anthropic:default": {
        cooldownUntil: NaN,
        errorCount: 2,
      },
      "openai:default": {
        cooldownUntil: Infinity,
        errorCount: 3,
      },
    });

    expect(clearExpiredCooldowns(store)).toBe(false);
    expect(store.usageStats?.["anthropic:default"]?.errorCount).toBe(2);
    expect(store.usageStats?.["openai:default"]?.errorCount).toBe(3);
  });

  it("ignores zero and negative cooldown values", () => {
    const store = makeStore({
      "anthropic:default": {
        cooldownUntil: 0,
        errorCount: 1,
      },
      "openai:default": {
        cooldownUntil: -1,
        errorCount: 1,
      },
    });

    expect(clearExpiredCooldowns(store)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// clearAuthProfileCooldown
// ---------------------------------------------------------------------------

describe("clearAuthProfileCooldown", () => {
  it("clears all error state fields including disabledUntil and failureCounts", async () => {
    const store = makeStore({
      "anthropic:default": {
        cooldownUntil: Date.now() + 60_000,
        disabledUntil: Date.now() + 3_600_000,
        disabledReason: "billing",
        errorCount: 5,
        failureCounts: { billing: 3, rate_limit: 2 },
      },
    });

    await clearAuthProfileCooldown({ store, profileId: "anthropic:default" });

    const stats = store.usageStats?.["anthropic:default"];
    expectProfileErrorStateCleared(stats);
  });

  it("preserves lastUsed and lastFailureAt timestamps", async () => {
    const lastUsed = Date.now() - 10_000;
    const lastFailureAt = Date.now() - 5_000;
    const store = makeStore({
      "anthropic:default": {
        cooldownUntil: Date.now() + 60_000,
        errorCount: 3,
        lastUsed,
        lastFailureAt,
      },
    });

    await clearAuthProfileCooldown({ store, profileId: "anthropic:default" });

    const stats = store.usageStats?.["anthropic:default"];
    expect(stats?.lastUsed).toBe(lastUsed);
    expect(stats?.lastFailureAt).toBe(lastFailureAt);
  });

  it("no-ops for unknown profile id", async () => {
    const store = makeStore(undefined);
    await clearAuthProfileCooldown({ store, profileId: "nonexistent" });
    expect(store.usageStats).toBeUndefined();
  });
});

describe("markAuthProfileFailure — active windows do not extend on retry", () => {
  // When all providers are at saturation backoff (60 min) and retries fire every 30 min,
  // each retry was resetting cooldownUntil to now+60m, preventing recovery.
  type WindowStats = ProfileUsageStats;

  async function markFailureAt(params: {
    store: ReturnType<typeof makeStore>;
    now: number;
    reason: "rate_limit" | "billing" | "auth_permanent";
  }): Promise<void> {
    vi.useFakeTimers();
    vi.setSystemTime(params.now);
    try {
      await markAuthProfileFailure({
        store: params.store,
        profileId: "anthropic:default",
        reason: params.reason,
      });
    } finally {
      vi.useRealTimers();
    }
  }

  const activeWindowCases = [
    {
      label: "cooldownUntil",
      reason: "rate_limit" as const,
      buildUsageStats: (now: number): WindowStats => ({
        cooldownUntil: now + 50 * 60 * 1000,
        errorCount: 3,
        lastFailureAt: now - 10 * 60 * 1000,
      }),
      readUntil: (stats: WindowStats | undefined) => stats?.cooldownUntil,
    },
    {
      label: "disabledUntil",
      reason: "billing" as const,
      buildUsageStats: (now: number): WindowStats => ({
        disabledUntil: now + 20 * 60 * 60 * 1000,
        disabledReason: "billing",
        errorCount: 5,
        failureCounts: { billing: 5 },
        lastFailureAt: now - 60_000,
      }),
      readUntil: (stats: WindowStats | undefined) => stats?.disabledUntil,
    },
    {
      label: "disabledUntil(auth_permanent)",
      reason: "auth_permanent" as const,
      buildUsageStats: (now: number): WindowStats => ({
        disabledUntil: now + 20 * 60 * 60 * 1000,
        disabledReason: "auth_permanent",
        errorCount: 5,
        failureCounts: { auth_permanent: 5 },
        lastFailureAt: now - 60_000,
      }),
      readUntil: (stats: WindowStats | undefined) => stats?.disabledUntil,
    },
  ];

  for (const testCase of activeWindowCases) {
    it(`keeps active ${testCase.label} unchanged on retry`, async () => {
      const now = 1_000_000;
      const existingStats = testCase.buildUsageStats(now);
      const existingUntil = testCase.readUntil(existingStats);
      const store = makeStore({ "anthropic:default": existingStats });

      await markFailureAt({
        store,
        now,
        reason: testCase.reason,
      });

      const stats = store.usageStats?.["anthropic:default"];
      expect(testCase.readUntil(stats)).toBe(existingUntil);
    });
  }

  // When a cooldown/disabled window expires, the error count resets to prevent
  // stale counters from escalating the next cooldown (the root cause of
  // infinite cooldown loops — see #40989). The next failure should compute
  // backoff from errorCount=1, not from the accumulated stale count.
  const expiredWindowCases = [
    {
      label: "cooldownUntil",
      reason: "rate_limit" as const,
      buildUsageStats: (now: number): WindowStats => ({
        cooldownUntil: now - 60_000,
        errorCount: 3,
        lastFailureAt: now - 60_000,
      }),
      // errorCount resets → calculateAuthProfileCooldownMs(1) = 60_000
      expectedUntil: (now: number) => now + 60_000,
      readUntil: (stats: WindowStats | undefined) => stats?.cooldownUntil,
    },
    {
      label: "disabledUntil",
      reason: "billing" as const,
      buildUsageStats: (now: number): WindowStats => ({
        disabledUntil: now - 60_000,
        disabledReason: "billing",
        errorCount: 5,
        failureCounts: { billing: 2 },
        lastFailureAt: now - 60_000,
      }),
      // errorCount resets, billing count resets to 1 →
      // calculateAuthProfileBillingDisableMsWithConfig(1, 5h, 24h) = 5h
      expectedUntil: (now: number) => now + 5 * 60 * 60 * 1000,
      readUntil: (stats: WindowStats | undefined) => stats?.disabledUntil,
    },
    {
      label: "disabledUntil(auth_permanent)",
      reason: "auth_permanent" as const,
      buildUsageStats: (now: number): WindowStats => ({
        disabledUntil: now - 60_000,
        disabledReason: "auth_permanent",
        errorCount: 5,
        failureCounts: { auth_permanent: 2 },
        lastFailureAt: now - 60_000,
      }),
      // errorCount resets, auth_permanent count resets to 1 →
      // calculateAuthProfileBillingDisableMsWithConfig(1, 5h, 24h) = 5h
      expectedUntil: (now: number) => now + 5 * 60 * 60 * 1000,
      readUntil: (stats: WindowStats | undefined) => stats?.disabledUntil,
    },
  ];

  for (const testCase of expiredWindowCases) {
    it(`recomputes ${testCase.label} after the previous window expires`, async () => {
      const now = 1_000_000;
      const store = makeStore({
        "anthropic:default": testCase.buildUsageStats(now),
      });

      await markFailureAt({
        store,
        now,
        reason: testCase.reason,
      });

      const stats = store.usageStats?.["anthropic:default"];
      expect(testCase.readUntil(stats)).toBe(testCase.expectedUntil(now));
    });
  }
});

// ---------------------------------------------------------------------------
// markProfileUsageCooldown / clearProfileUsageCooldown + usageCooldownUntil.
//
// These are the per-account usage/burst cooldown (meter at 100% or a genuine
// rate-limit burst), distinct from the transient failover backoff that
// markAuthProfileFailure writes to `cooldownUntil`. Per the operator's
// decision (B), a usage cooldown sidelines the account EVEN for the
// aggregators (openrouter/kilocode) that bypass the transient backoff.
// ---------------------------------------------------------------------------

/** Make the lock helper run the updater against the given store and return it
 * on success, so the test exercises the cross-process mutation path. */
function lockAppliesAgainst(store: AuthProfileStore) {
  storeMocks.updateAuthProfileStoreWithLock.mockImplementation(
    async ({ updater }: { updater: (s: AuthProfileStore) => boolean }) => {
      const changed = updater(store);
      return changed ? store : null;
    },
  );
}

describe("markProfileUsageCooldown", () => {
  it("keeps local usage state but never writes a stale snapshot when the lock fails", async () => {
    const until = Date.now() + 5 * 60 * 60 * 1000;
    const store = makeStore({ "anthropic:default": { lastUsed: Date.now() } });

    await markProfileUsageCooldown({ store, profileId: "anthropic:default", until });

    expect(store.usageStats?.["anthropic:default"]?.usageCooldownUntil).toBe(until);
  });

  it("applies through the cross-process lock when it acquires", async () => {
    const until = Date.now() + 60 * 60 * 1000;
    const store = makeStore({ "anthropic:default": {} });
    lockAppliesAgainst(store);

    await markProfileUsageCooldown({ store, profileId: "anthropic:default", until });

    expect(store.usageStats?.["anthropic:default"]?.usageCooldownUntil).toBe(until);
  });

  it("extends but never shrinks an existing usage cooldown", async () => {
    const longer = Date.now() + 5 * 60 * 60 * 1000;
    const store = makeStore({ "anthropic:default": { usageCooldownUntil: longer } });

    // A shorter (generic 1h) cooldown must not shrink the longer meter window.
    await markProfileUsageCooldown({
      store,
      profileId: "anthropic:default",
      until: Date.now() + 60 * 60 * 1000,
    });
    expect(store.usageStats?.["anthropic:default"]?.usageCooldownUntil).toBe(longer);

    // A later window extends it.
    const evenLonger = longer + 60 * 60 * 1000;
    await markProfileUsageCooldown({
      store,
      profileId: "anthropic:default",
      until: evenLonger,
    });
    expect(store.usageStats?.["anthropic:default"]?.usageCooldownUntil).toBe(evenLonger);
  });

  it("records the reason and keeps it when a shorter window is ignored", async () => {
    const meterUntil = Date.now() + 5 * 60 * 60 * 1000;
    const store = makeStore({ "anthropic:default": {} });

    await markProfileUsageCooldown({
      store,
      profileId: "anthropic:default",
      until: meterUntil,
      reason: "meter",
    });
    expect(store.usageStats?.["anthropic:default"]?.usageCooldownReason).toBe("meter");

    await markProfileUsageCooldown({
      store,
      profileId: "anthropic:default",
      until: Date.now() + 60 * 60 * 1000,
      reason: "burst",
    });
    // Shorter window ignored -> original reason preserved.
    expect(store.usageStats?.["anthropic:default"]?.usageCooldownReason).toBe("meter");
  });

  it("cools an aggregator account (decision B) — not bypassed", async () => {
    const until = Date.now() + 60 * 60 * 1000;
    const store = makeStore({ "openrouter:default": {} });

    await markProfileUsageCooldown({ store, profileId: "openrouter:default", until });

    expect(store.usageStats?.["openrouter:default"]?.usageCooldownUntil).toBe(until);
  });

  it("ignores a non-positive or non-finite until", async () => {
    const store = makeStore({ "anthropic:default": {} });

    await markProfileUsageCooldown({ store, profileId: "anthropic:default", until: 0 });
    await markProfileUsageCooldown({ store, profileId: "anthropic:default", until: Number.NaN });

    expect(store.usageStats?.["anthropic:default"]?.usageCooldownUntil).toBeUndefined();
  });

  it("no-ops for an unknown profile id", async () => {
    const store = makeStore(undefined);
    await markProfileUsageCooldown({ store, profileId: "nope:default", until: Date.now() + 1000 });
    expect(store.usageStats).toBeUndefined();
  });

  it("records usageCooldownStartedAt on a new limit, keeps it on active extension, and resets it days later after expiry", async () => {
    const day1 = Date.parse("2026-12-03T22:57:41Z");
    const day1Reset = day1 + 5 * 60 * 60_000;
    const day12 = Date.parse("2026-12-14T13:21:26Z");
    const day12Reset = Date.parse("2026-12-14T17:00:50Z");
    const store = makeStore({
      "anthropic:default": {
        lastFailureAt: day1,
      },
    });
    lockAppliesAgainst(store);

    // Day 1 meter-driven cooldown records usageCooldownStartedAt without perturbing lastFailureAt.
    await markProfileUsageCooldown({
      store,
      profileId: "anthropic:default",
      until: day1Reset,
      reason: "5h-limit",
      now: day1 + 5_000,
    });
    expect(store.usageStats?.["anthropic:default"]?.usageCooldownStartedAt).toBe(day1 + 5_000);
    expect(store.usageStats?.["anthropic:default"]?.lastFailureAt).toBe(day1);

    // Extending an already-active cooldown keeps the current pause's start timestamp.
    await markProfileUsageCooldown({
      store,
      profileId: "anthropic:default",
      until: day1Reset + 60_000,
      reason: "5h-limit",
      now: day1 + 10 * 60_000,
    });
    expect(store.usageStats?.["anthropic:default"]?.usageCooldownStartedAt).toBe(day1 + 5_000);

    // Eleven days later (previous window long expired): a new limit resets usageCooldownStartedAt.
    await markProfileUsageCooldown({
      store,
      profileId: "anthropic:default",
      until: day12Reset,
      reason: "5h-limit",
      now: day12,
    });
    expect(store.usageStats?.["anthropic:default"]?.usageCooldownUntil).toBe(day12Reset);
    expect(store.usageStats?.["anthropic:default"]?.usageCooldownStartedAt).toBe(day12);
    // Meter-only write still left lastFailureAt untouched.
    expect(store.usageStats?.["anthropic:default"]?.lastFailureAt).toBe(day1);

    // Failure-triggered write advances lastFailureAt monotonically even if the window is not extended.
    await markProfileUsageCooldown({
      store,
      profileId: "anthropic:default",
      until: day12Reset - 10_000,
      reason: "rate-limit-burst",
      now: day12 + 30_000,
      recordFailureAt: true,
    });
    expect(store.usageStats?.["anthropic:default"]?.usageCooldownUntil).toBe(day12Reset);
    expect(store.usageStats?.["anthropic:default"]?.usageCooldownStartedAt).toBe(day12);
    expect(store.usageStats?.["anthropic:default"]?.lastFailureAt).toBe(day12 + 30_000);
  });

  it("leaves usageCooldownStartedAt unset when extending a legacy active cooldown that has none", async () => {
    const day1 = Date.parse("2026-12-03T22:57:41Z");
    const pollAt = Date.parse("2026-12-14T14:00:00Z");
    const existingUntil = Date.parse("2026-12-14T17:00:00Z");
    const extendedUntil = Date.parse("2026-12-14T18:00:00Z");
    const store = makeStore({
      "anthropic:default": {
        usageCooldownUntil: existingUntil,
        usageCooldownReason: "5h-limit",
        lastFailureAt: day1,
      },
    });
    lockAppliesAgainst(store);

    await markProfileUsageCooldown({
      store,
      profileId: "anthropic:default",
      until: extendedUntil,
      reason: "5h-limit",
      now: pollAt,
    });

    expect(store.usageStats?.["anthropic:default"]?.usageCooldownUntil).toBe(extendedUntil);
    expect(store.usageStats?.["anthropic:default"]?.usageCooldownStartedAt).toBeUndefined();
    expect(store.usageStats?.["anthropic:default"]?.lastFailureAt).toBe(day1);
  });

  it("clears usageCooldownStartedAt across expiry and explicit/reconcile clear helpers", async () => {
    const now = Date.parse("2026-12-14T13:21:26Z");
    const until = now + 60_000;

    // 1. clearExpiredCooldowns
    const s1 = makeStore({
      "anthropic:default": {
        usageCooldownUntil: until,
        usageCooldownReason: "5h-limit",
        usageCooldownStartedAt: now,
      },
    });
    expect(clearExpiredCooldowns(s1, until + 1)).toBe(true);
    expect(s1.usageStats?.["anthropic:default"]?.usageCooldownStartedAt).toBeUndefined();

    // 2. clearProfileUsageCooldown
    const s2 = makeStore({
      "anthropic:default": {
        usageCooldownUntil: until,
        usageCooldownReason: "5h-limit",
        usageCooldownStartedAt: now,
      },
    });
    lockAppliesAgainst(s2);
    await clearProfileUsageCooldown({ store: s2, profileId: "anthropic:default" });
    expect(s2.usageStats?.["anthropic:default"]?.usageCooldownStartedAt).toBeUndefined();

    // 3. clearProfileUsageAndRateLimitCooldowns
    const s3 = makeStore({
      "anthropic:default": {
        usageCooldownUntil: until,
        usageCooldownReason: "5h-limit",
        usageCooldownStartedAt: now,
        lastFailureAt: now,
      },
    });
    lockAppliesAgainst(s3);
    const cleared = await clearProfileUsageAndRateLimitCooldowns({
      store: s3,
      profileId: "anthropic:default",
      now: now + 5_000,
      observedAt: now + 5_000,
    });
    expect(cleared).toBe(true);
    expect(s3.usageStats?.["anthropic:default"]?.usageCooldownStartedAt).toBeUndefined();

    // 4. clearAuthProfileCooldown
    const s4 = makeStore({
      "anthropic:default": {
        usageCooldownUntil: until,
        usageCooldownReason: "5h-limit",
        usageCooldownStartedAt: now,
      },
    });
    lockAppliesAgainst(s4);
    await clearAuthProfileCooldown({ store: s4, profileId: "anthropic:default" });
    expect(s4.usageStats?.["anthropic:default"]?.usageCooldownStartedAt).toBeUndefined();
  });
});

describe("isProfileInCooldown — usageCooldownUntil (decision B)", () => {
  it("returns true while a usage cooldown is active (normal provider)", () => {
    const store = makeStore({
      "anthropic:default": { usageCooldownUntil: Date.now() + 60_000 },
    });
    expect(isProfileInCooldown(store, "anthropic:default")).toBe(true);
  });

  it("returns false once the usage cooldown has passed", () => {
    const store = makeStore({
      "anthropic:default": { usageCooldownUntil: Date.now() - 1_000 },
    });
    expect(isProfileInCooldown(store, "anthropic:default")).toBe(false);
  });

  it("cools an aggregator on a usage cooldown even though transient backoff is bypassed", () => {
    const store = makeStore({
      "openrouter:default": {
        // transient backoff still bypassed...
        cooldownUntil: Date.now() + 60_000,
      },
    });
    // ...so a transient cooldown alone does NOT sideline the aggregator,
    expect(isProfileInCooldown(store, "openrouter:default")).toBe(false);

    // but a deliberate usage cooldown does.
    const stats = store.usageStats?.["openrouter:default"];
    if (stats) {
      stats.usageCooldownUntil = Date.now() + 60_000;
    }
    expect(isProfileInCooldown(store, "openrouter:default")).toBe(true);
  });
});

describe("resolveProfileUnusableUntil — usageCooldownUntil", () => {
  it("includes usageCooldownUntil in the latest-active max", () => {
    expect(resolveProfileUnusableUntil({ cooldownUntil: 100, usageCooldownUntil: 500 })).toBe(500);
    expect(resolveProfileUnusableUntil({ usageCooldownUntil: 300 })).toBe(300);
  });
});

describe("resolveProfileUnusableUntilForDisplay — usageCooldownUntil on aggregators", () => {
  it("shows a usage cooldown for an aggregator even though transient backoff is hidden", () => {
    const until = Date.now() + 60_000;
    const store = makeStore({
      "openrouter:default": { cooldownUntil: until, usageCooldownUntil: until },
    });
    expect(resolveProfileUnusableUntilForDisplay(store, "openrouter:default")).toBe(until);
  });
});

describe("clearProfileUsageCooldown", () => {
  it("lifts only the usage cooldown, leaving transient backoff intact", async () => {
    const transient = Date.now() + 60_000;
    const store = makeStore({
      "anthropic:default": {
        cooldownUntil: transient,
        usageCooldownUntil: Date.now() + 5 * 60 * 60 * 1000,
        usageCooldownReason: "meter",
      },
    });

    await clearProfileUsageCooldown({ store, profileId: "anthropic:default" });

    const stats = store.usageStats?.["anthropic:default"];
    expect(stats?.usageCooldownUntil).toBeUndefined();
    expect(stats?.usageCooldownReason).toBeUndefined();
    expect(stats?.cooldownUntil).toBe(transient);
  });

  it("no-ops when no usage cooldown is set", async () => {
    const store = makeStore({ "anthropic:default": { cooldownUntil: Date.now() + 60_000 } });
    await clearProfileUsageCooldown({ store, profileId: "anthropic:default" });
  });

  it("markAuthProfileUsed preserves usage cooldown and OAuth refresh suppression", async () => {
    // Regression: markAuthProfileUsed fires at run-end for the run's profile; on
    // a single-account/pinned run that is the same account that just rate-limited,
    // so it must not wipe the usage cooldown the burst just set.
    const usageUntil = Date.now() + 5 * 60 * 60_000;
    const oauthRefreshFailure = {
      credentialHash: "a".repeat(64),
      kind: "terminal" as const,
      attemptCount: 1,
      failedAt: Date.now(),
    };
    const store = makeStore({
      "anthropic:default": {
        cooldownUntil: Date.now() + 60_000,
        errorCount: 3,
        usageCooldownUntil: usageUntil,
        usageCooldownReason: "weekly-limit",
        oauthRefreshFailure,
      },
    });

    await markAuthProfileUsed({ store, profileId: "anthropic:default" });

    const stats = store.usageStats?.["anthropic:default"];
    expect(stats?.cooldownUntil).toBeUndefined(); // transient backoff cleared
    expect(stats?.errorCount).toBe(0);
    expect(stats?.usageCooldownUntil).toBe(usageUntil); // usage cooldown SURVIVES
    expect(stats?.usageCooldownReason).toBe("weekly-limit");
    expect(stats?.oauthRefreshFailure).toEqual(oauthRefreshFailure);
  });

  it("clearAuthProfileCooldown (full manual reset) DOES lift the usage cooldown", async () => {
    const store = makeStore({
      "anthropic:default": {
        usageCooldownUntil: Date.now() + 5 * 60 * 60_000,
        usageCooldownReason: "weekly-limit",
      },
    });

    await clearAuthProfileCooldown({ store, profileId: "anthropic:default" });

    const stats = store.usageStats?.["anthropic:default"];
    expect(stats?.usageCooldownUntil).toBeUndefined();
    expect(stats?.usageCooldownReason).toBeUndefined();
  });
});

describe("clearExpiredCooldowns — usageCooldownUntil", () => {
  it("clears an expired usage cooldown and its reason", () => {
    const store = makeStore({
      "anthropic:default": {
        usageCooldownUntil: Date.now() - 1_000,
        usageCooldownReason: "burst",
        errorCount: 2,
      },
    });

    expect(clearExpiredCooldowns(store)).toBe(true);
    const stats = store.usageStats?.["anthropic:default"];
    expect(stats?.usageCooldownUntil).toBeUndefined();
    expect(stats?.usageCooldownReason).toBeUndefined();
    expect(stats?.errorCount).toBe(0);
  });

  it("keeps an active usage cooldown", () => {
    const future = Date.now() + 300_000;
    const store = makeStore({
      "anthropic:default": { usageCooldownUntil: future },
    });
    expect(clearExpiredCooldowns(store)).toBe(false);
    expect(store.usageStats?.["anthropic:default"]?.usageCooldownUntil).toBe(future);
  });

  it("does not reset counters while the usage cooldown is still active", () => {
    const future = Date.now() + 300_000;
    const store = makeStore({
      "anthropic:default": {
        cooldownUntil: Date.now() - 1_000,
        usageCooldownUntil: future,
        errorCount: 4,
      },
    });

    expect(clearExpiredCooldowns(store)).toBe(true);
    const stats = store.usageStats?.["anthropic:default"];
    // transient cooldown cleared, but usage cooldown still active -> counters held
    expect(stats?.cooldownUntil).toBeUndefined();
    expect(stats?.usageCooldownUntil).toBe(future);
    expect(stats?.errorCount).toBe(4);
  });
});

describe("a router key's pause after its whole allowance was used up", () => {
  const ID = "cliproxy:default";
  const MINUTE_MS = 60_000;
  const paused = (minutesAgo: number, reason = "plan-limit"): ProfileUsageStats => ({
    usageCooldownUntil: Date.now() + 20 * 24 * 60 * MINUTE_MS,
    usageCooldownReason: reason,
    lastFailureAt: Date.now() - minutesAgo * MINUTE_MS,
  });
  const keyOf = (provider: string) => ({ type: "api_key" as const, provider, key: "sk-fixture" }); // secret-scan-ok: inert fixture
  const behindRouter = {
    ...keyOf("anthropic"),
    accountKind: "api" as const,
    servedModels: ["claude-sonnet-5-6"],
    servedKinds: ["chat" as const],
    display: {},
    via: {
      adapter: "cliproxy",
      connectionProfileId: ID,
      prefix: "a1",
      ref: "8640a1b2c3d4e5f6",
      label: "CLIProxyAPI",
    },
  };

  it.each<[string, string, AuthProfileStore["profiles"][string], ProfileUsageStats, boolean]>([
    ["over after an hour", ID, keyOf("cliproxy"), paused(61), true],
    ["kept within the hour", ID, keyOf("cliproxy"), paused(58), false],
    ["kept for an account behind a router", "anthropic:via:cliproxy:a1", behindRouter, paused(61), false],
    ["kept for a Player One key", "player-one-provider:default", keyOf("player-one-provider"), paused(61), false],
    ["kept when a usage reading set it", "kimi:default", keyOf("kimi"), paused(61, "weekly-limit"), false],
  ])("is %s", (_name, id, credential, stats, over) => {
    const store: AuthProfileStore = { version: 1, profiles: { [id]: credential }, usageStats: { [id]: stats } };
    expect(clearExpiredCooldowns(store)).toBe(over);
    expect(isProfileInCooldown(store, id)).toBe(!over);
  });

  it.each([
    ["stays when a reply comes within the hour, asked for before the refusal", 58, true],
    ["ends when a reply comes after the hour", 61, false],
  ])("on disk %s", async (_name, minutesAgo, stays) => {
    const stats = paused(minutesAgo);
    const disk: AuthProfileStore = {
      version: 1,
      profiles: { [ID]: keyOf("cliproxy") },
      usageStats: { [ID]: stats },
    };
    storeMocks.updateAuthProfileStoreWithLock.mockImplementation(
      async ({ updater }: { updater: (store: AuthProfileStore) => boolean }) => (updater(disk) ? disk : null),
    );
    await markAuthProfileUsed({ store: structuredClone(disk), profileId: ID, provider: "cliproxy" });
    expect(disk.usageStats?.[ID]?.lastUsed).toBeDefined();
    expect(disk.usageStats?.[ID]?.usageCooldownUntil).toBe(stays ? stats.usageCooldownUntil : undefined);
    expect(disk.usageStats?.[ID]?.usageCooldownReason).toBe(stays ? "plan-limit" : undefined);
  });
});
