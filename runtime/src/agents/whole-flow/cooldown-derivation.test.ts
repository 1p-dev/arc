/**
 * Parts 2 and 3 of the cooldown-sweep scenario (see scenarios.ts, "an expired
 * cooldown is swept..."), asserted the way the ruling directs.
 *
 * PLAN 3.6 ruling, prompted by this suite: the half-open reset is NOT durable.
 * The availability verdict derives effective state from durable timestamps at
 * read time, so the right assertions are against the DERIVATION and the
 * next-persisted-failure correction -- not against the persisted store, which
 * the earlier attempt proved never carries the reset (dispatch holds no save
 * call; that finding is what produced the ruling).
 *
 * Part (a) -- the recovered profile serves -- lives in the flow scenario.
 * Part (b) -- a subsequent failure starts the ladder at rung one -- lives in
 * `markAuthProfileFailure`'s window check (usage.ts): stale on-disk counters
 * from an expired cooldown must not escalate the next failure.
 * Part (c) -- the maintenance needs no trigger -- lives in
 * `resolveAccountAvailability`: an un-swept store whose windows have expired
 * derives `available` directly. The un-swept store IS the arrangement; the
 * pure derivation returning available is the proof that no sweep is required
 * for correctness, which is the ruling's exact content.
 */

import { afterEach, describe, expect, it } from "vitest";
import { isAccountUsable, resolveAccountAvailability } from "../../canon/availability.js";
import type { AuthProfileStore } from "../auth-profiles.js";
import { AUTH_STORE_VERSION } from "../auth-profiles/constants.js";
import { __testing as usageTesting, markAuthProfileFailure } from "../auth-profiles/usage.js";

const HOUR = 60 * 60 * 1000;

function storeWith(stats: Record<string, unknown>): AuthProfileStore {
  return {
    version: AUTH_STORE_VERSION,
    profiles: { "player-one-test-harness:p": { provider: "player-one-test-harness", type: "oauth" } },
    usageStats: { "player-one-test-harness:p": stats },
  } as unknown as AuthProfileStore;
}

/** Route the lock-based updater straight at the arranged store: hermetic, no IO. */
function useArrangedStore(store: AuthProfileStore): void {
  usageTesting.setDepsForTest({
    updateAuthProfileStoreWithLock: async ({ updater }) => {
      const changed = await updater(store);
      return changed ? store : null;
    },
  });
}

afterEach(() => usageTesting.setDepsForTest(null));

describe("cooldown sweep parts 2 and 3, per the non-durability ruling", () => {
  it("part (c): expired windows derive `available` with NO sweep having run", () => {
    const now = Date.now();
    // Un-swept: the store still carries the expired window and the climbed
    // ladder, exactly as disk would after the earlier scenario's flow.
    const availability = resolveAccountAvailability({
      stats: { cooldownUntil: now - HOUR },
      provider: "player-one-test-harness",
      now,
    });
    expect(availability).toEqual({ state: "available" });
    expect(isAccountUsable(availability)).toBe(true);
  });

  it("part (c) contrast: an ACTIVE window still derives cooled -- the derivation can tell", () => {
    const now = Date.now();
    const availability = resolveAccountAvailability({
      stats: { cooldownUntil: now + HOUR },
      provider: "player-one-test-harness",
      now,
    });
    expect(availability.state).toBe("cooled");
    expect(isAccountUsable(availability)).toBe(false);
  });

  it("part (b): after the window expired, the next failure starts at rung one", async () => {
    const store = storeWith({
      errorCount: 3,
      failureCounts: { overloaded: 3 },
      lastFailureAt: Date.now() - 2 * HOUR, // outside the failure window
      cooldownUntil: Date.now() - HOUR, // and the cooldown itself has expired
    });
    useArrangedStore(store);

    await markAuthProfileFailure({ store, profileId: "player-one-test-harness:p", reason: "overloaded" });

    const stats = (store.usageStats as Record<string, { errorCount?: number; failureCounts?: Record<string, number> }>)[
      "player-one-test-harness:p"
    ];
    // Rung one, not rung four: the stale on-disk ladder was discarded before
    // counting the new failure. Without this, a profile that recovered an hour
    // ago escalates 1 min -> 25 min on its first fresh wobble.
    expect(stats?.errorCount).toBe(1);
    expect(stats?.failureCounts).toEqual({ overloaded: 1 });
  });

  it("part (b) contrast: inside the window, the ladder escalates -- the reset is conditional", async () => {
    const store = storeWith({
      errorCount: 3,
      failureCounts: { overloaded: 3 },
      lastFailureAt: Date.now() - 1000, // seconds ago: same failure episode
      cooldownUntil: Date.now() + HOUR, // still cooling
    });
    useArrangedStore(store);

    await markAuthProfileFailure({ store, profileId: "player-one-test-harness:p", reason: "overloaded" });

    const stats = (store.usageStats as Record<string, { errorCount?: number }>)["player-one-test-harness:p"];
    expect(stats?.errorCount).toBe(4);
  });
});
