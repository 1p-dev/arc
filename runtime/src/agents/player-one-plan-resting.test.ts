import { describe, expect, it } from "vitest";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { playerOnePlanBuyUrl, playerOnePlanTier, playerOnePlanUsedUpWhileResting } from "./player-one-plan-resting.js";
import { isPlayerOnePlanUsedUpError } from "./player-one-plan-used-up.js";
import type { ProviderRecord } from "./providers/store.js";

// A3: is every account of a turn a Player One AI plan resting on its used-up window, and where its buy page is.

const NOW = 1_765_000_000_000;
const PLAN = "player-one-provider:plan-trial";
const UNTIL = NOW + 3_600_000;

function store(stats: Record<string, { usageCooldownUntil?: number; usageCooldownReason?: string }>): AuthProfileStore {
  return { version: 1, profiles: {}, usageStats: stats } as unknown as AuthProfileStore;
}

function row(meta: Record<string, unknown> | undefined): ProviderRecord {
  return { id: "player-one-provider", type: "player-one-provider", enabled: true, discovery: false, position: 0, meta };
}

describe("a plan resting on its used-up window", () => {
  it("gives the used-up refusal for plan-limit and meter-synced allowance cooldown reasons", () => {
    for (const reason of ["plan-limit", "trial allowance-limit", "weekly-limit", "meter"]) {
      const error = playerOnePlanUsedUpWhileResting({
        store: store({ [PLAN]: { usageCooldownUntil: UNTIL, usageCooldownReason: reason } }),
        profileIds: [PLAN],
        model: "claude-haiku-5-5",
        now: NOW,
        buyUrl: () => "https://1p.dev/buy",
      });
      expect(isPlayerOnePlanUsedUpError(error), `reason=${reason}`).toBe(true);
      expect(error, `reason=${reason}`).toMatchObject({
        profileId: PLAN,
        retryAfterMs: 3_600_000,
        buyUrl: "https://1p.dev/buy",
      });
    }
  });

  it("caps retryAfterMs if a stale far-future cooldown timestamp is on disk", () => {
    const year2312 = Date.parse("2312-02-14T06:01:37Z");
    const error = playerOnePlanUsedUpWhileResting({
      store: store({ [PLAN]: { usageCooldownUntil: year2312, usageCooldownReason: "trial allowance-limit" } }),
      profileIds: [PLAN],
      model: "claude-haiku-5-5",
      now: NOW,
      buyUrl: () => "https://1p.dev/buy",
    });
    expect(isPlayerOnePlanUsedUpError(error)).toBe(true);
    expect(error?.retryAfterMs).toBeLessThanOrEqual(31 * 24 * 60 * 60 * 1000);
  });

  it("gives nothing for a transient burst, a rest that is over, another account beside it, or no account", () => {
    const resting = { usageCooldownUntil: UNTIL, usageCooldownReason: "plan-limit" };
    for (const [stats, ids] of [
      [{ [PLAN]: { usageCooldownUntil: UNTIL, usageCooldownReason: "rate-limit-burst" } }, [PLAN]],
      [{ [PLAN]: { usageCooldownUntil: UNTIL } }, [PLAN]],
      [{ [PLAN]: { usageCooldownUntil: NOW - 1, usageCooldownReason: "plan-limit" } }, [PLAN]],
      [{ [PLAN]: resting, "anthropic:work": resting }, [PLAN, "anthropic:work"]],
      [{ "player-one-provider:default": resting }, ["player-one-provider:default"]],
      [{}, []],
    ] as const) {
      expect(
        playerOnePlanUsedUpWhileResting({ store: store(stats), profileIds: ids, now: NOW, buyUrl: () => undefined }),
      ).toBeUndefined();
    }
  });

  it("reads the plan's https buy page off the marker, and nothing else", () => {
    const marker = (buyUrl: unknown) => ({ planCheck: { at: 1, outcome: "ok", plans: [{ id: "trial", buyUrl }] } });
    expect(playerOnePlanBuyUrl(PLAN, () => row(marker("https://1p.dev/buy")))).toBe("https://1p.dev/buy");
    expect(playerOnePlanBuyUrl(PLAN, () => row(marker("http://1p.dev/buy")))).toBeUndefined();
    expect(playerOnePlanBuyUrl(PLAN, () => row(marker("not a url")))).toBeUndefined();
    expect(playerOnePlanBuyUrl(PLAN, () => row(undefined))).toBeUndefined();
    expect(playerOnePlanBuyUrl("player-one-provider:default", () => row(marker("https://1p.dev/buy")))).toBeUndefined();
  });

  it("reads only free-trial or paid tier off the marker and forwards tier on resting used-up errors", () => {
    const marker = (tier: unknown) => ({ planCheck: { at: 1, outcome: "ok", plans: [{ id: "trial", tier }] } });
    expect(playerOnePlanTier(PLAN, () => row(marker("free-trial")))).toBe("free-trial");
    expect(playerOnePlanTier(PLAN, () => row(marker("paid")))).toBe("paid");
    expect(playerOnePlanTier(PLAN, () => row(marker("enterprise")))).toBeUndefined();
    expect(playerOnePlanTier(PLAN, () => row(marker(123)))).toBeUndefined();
    expect(playerOnePlanTier(PLAN, () => row(undefined))).toBeUndefined();
    expect(playerOnePlanTier("player-one-provider:default", () => row(marker("paid")))).toBeUndefined();

    const paidError = playerOnePlanUsedUpWhileResting({
      store: store({ [PLAN]: { usageCooldownUntil: UNTIL, usageCooldownReason: "plan-limit" } }),
      profileIds: [PLAN],
      model: "claude-haiku-5-5",
      now: NOW,
      buyUrl: () => "https://1p.dev/upgrade",
      tier: () => "paid",
    });
    expect(isPlayerOnePlanUsedUpError(paidError)).toBe(true);
    expect(paidError).toMatchObject({
      profileId: PLAN,
      buyUrl: "https://1p.dev/upgrade",
      tier: "paid",
      message: "Your Player One plan allowance is used up.",
    });
  });
});
