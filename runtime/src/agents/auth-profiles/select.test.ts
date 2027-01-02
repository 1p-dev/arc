import { describe, expect, it } from "vitest";
import { selectAuthProfile } from "./select.js";
import type { AuthProfileStore } from "./types.js";

const HOUR = 60 * 60 * 1000;

/**
 * Two anthropic accounts in an explicit order so the test controls which is
 * "first". `cooled` lists the accounts whose `usageCooldownUntil` is set an hour
 * out, so `isProfileInCooldown` benches them without touching eligibility.
 */
function makeStore(cooled: string[] = []): AuthProfileStore {
  const now = Date.now();
  const usageStats: NonNullable<AuthProfileStore["usageStats"]> = {};
  for (const id of cooled) {
    usageStats[id] = { usageCooldownUntil: now + HOUR, usageCooldownReason: "rate-limit-burst" };
  }
  return {
    version: 1,
    profiles: {
      "anthropic:default": { type: "api_key", provider: "anthropic", key: "sk-a" },
      "anthropic:work": { type: "api_key", provider: "anthropic", key: "sk-b" },
    },
    order: { anthropic: ["anthropic:default", "anthropic:work"] },
    usageStats,
  };
}

describe("selectAuthProfile", () => {
  it("picks the first available account when there is no preference", () => {
    const sel = selectAuthProfile({ store: makeStore(), provider: "anthropic" });
    expect(sel.profileId).toBe("anthropic:default");
    expect(sel.allInCooldown).toBe(false);
    expect(sel.isProbe).toBe(false);
    expect(sel.yieldedFromPin).toBeUndefined();
  });

  describe("with an account the owner keeps back", () => {
    const held = (strategy: "spread" | "reserve") => ({
      auth: { placement: { strategy, reserve: "anthropic:default" } },
    });
    const pick = (params: Partial<Parameters<typeof selectAuthProfile>[0]> = {}) =>
      selectAuthProfile({
        cfg: held("reserve"),
        store: makeStore(),
        provider: "anthropic",
        routableFor: "chat",
        ...params,
      }).profileId;

    it("asks it after the others, whether they have an order or not", () => {
      expect(pick()).toBe("anthropic:work");
      const { order: _order, ...unordered } = makeStore();
      expect(pick({ store: unordered })).toBe("anthropic:work");
      expect(pick({ cfg: held("spread") })).toBe("anthropic:default");
    });

    it("asks it once the others have no room", () => {
      expect(pick({ store: makeStore(["anthropic:work"]) })).toBe("anthropic:default");
      expect(pick({ isPastPlanStop: (id) => id === "anthropic:work" })).toBe("anthropic:default");
    });

    it("keeps a chat that is on it there, picked or placed", () => {
      for (const preferredSource of ["user", "auto"] as const) {
        expect(pick({ preferredProfile: "anthropic:default", preferredSource })).toBe("anthropic:default");
      }
    });
  });

  it("honours a healthy preferred account", () => {
    const sel = selectAuthProfile({
      store: makeStore(),
      provider: "anthropic",
      preferredProfile: "anthropic:work",
      preferredSource: "user",
    });
    expect(sel.profileId).toBe("anthropic:work");
    expect(sel.yieldedFromPin).toBeUndefined();
  });

  it("YIELDS a cooled user pin to a healthy sibling and records the yield", () => {
    const sel = selectAuthProfile({
      store: makeStore(["anthropic:work"]),
      provider: "anthropic",
      preferredProfile: "anthropic:work",
      preferredSource: "user",
    });
    expect(sel.profileId).toBe("anthropic:default");
    expect(sel.yieldedFromPin).toBe("anthropic:work");
    expect(sel.allInCooldown).toBe(false);
  });

  it("yields a cooled AUTO preference without recording a pin-yield (no user notice)", () => {
    const sel = selectAuthProfile({
      store: makeStore(["anthropic:work"]),
      provider: "anthropic",
      preferredProfile: "anthropic:work",
      preferredSource: "auto",
    });
    expect(sel.profileId).toBe("anthropic:default");
    expect(sel.yieldedFromPin).toBeUndefined();
  });

  it("skips an account in the exclude set (rotation)", () => {
    const sel = selectAuthProfile({
      store: makeStore(),
      provider: "anthropic",
      exclude: new Set(["anthropic:default"]),
    });
    expect(sel.profileId).toBe("anthropic:work");
  });

  it("signals all-in-cooldown without a probe when probing is not allowed", () => {
    const sel = selectAuthProfile({
      store: makeStore(["anthropic:default", "anthropic:work"]),
      provider: "anthropic",
      preferredProfile: "anthropic:work",
      preferredSource: "user",
    });
    expect(sel.allInCooldown).toBe(true);
    expect(sel.isProbe).toBe(false);
    // The probe target stays on the user's pin even though it is cooled.
    expect(sel.profileId).toBe("anthropic:work");
  });

  it("returns the pinned account as a one-shot probe when all are cooled and probing is allowed", () => {
    const sel = selectAuthProfile({
      store: makeStore(["anthropic:default", "anthropic:work"]),
      provider: "anthropic",
      preferredProfile: "anthropic:work",
      preferredSource: "user",
      allowCooldownProbe: true,
    });
    expect(sel.allInCooldown).toBe(true);
    expect(sel.isProbe).toBe(true);
    expect(sel.profileId).toBe("anthropic:work");
  });

  it("returns no account when the provider has no eligible profiles", () => {
    const sel = selectAuthProfile({ store: makeStore(), provider: "groq" });
    expect(sel.profileId).toBeUndefined();
    expect(sel.order).toEqual([]);
  });

  it("returns no account when the exclude set covers every candidate (exhausted)", () => {
    const sel = selectAuthProfile({
      store: makeStore(),
      provider: "anthropic",
      exclude: new Set(["anthropic:default", "anthropic:work"]),
    });
    expect(sel.profileId).toBeUndefined();
    expect(sel.allInCooldown).toBe(false);
  });

  it("ignores a preferred account that does not belong to the provider", () => {
    const sel = selectAuthProfile({
      store: makeStore(),
      provider: "anthropic",
      preferredProfile: "openai:default",
      preferredSource: "user",
    });
    expect(sel.profileId).toBe("anthropic:default");
    expect(sel.yieldedFromPin).toBeUndefined();
  });

  it("never chooses or probes an account with terminal refresh evidence (ruling 27): a healthy sibling serves", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai:dead": { type: "oauth", provider: "openai", access: "a", refresh: "r", expires: 1 },
        "openai:live": { type: "api_key", provider: "openai", key: "k" },
      },
      usageStats: {
        "openai:dead": {
          oauthRefreshFailure: {
            credentialHash: "h",
            kind: "terminal",
            attemptCount: 14,
            failedAt: 1,
          },
        },
      },
    };
    expect(selectAuthProfile({ store, provider: "openai", preferredProfile: "openai:dead", now: 10 })).toMatchObject({
      profileId: "openai:live",
      allInCooldown: false,
      isProbe: false,
    });
    // Alone and dead: no probe target, nothing to select.
    const dead: AuthProfileStore = {
      ...store,
      profiles: { "openai:dead": store.profiles["openai:dead"] },
    };
    expect(selectAuthProfile({ store: dead, provider: "openai", allowCooldownProbe: true, now: 10 })).toMatchObject({
      profileId: undefined,
      allInCooldown: true,
      isProbe: false,
    });
  });

  it("demotes an account past its plan's own stop behind open accounts on walks and failovers, including chooseMove", () => {
    const now = Date.now();
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:limited": { type: "api_key", provider: "anthropic", key: "sk-l" }, // secret-scan-ok: test fixture
        "anthropic:pro": { type: "api_key", provider: "anthropic", key: "sk-p" }, // secret-scan-ok: test fixture
        "anthropic:max": { type: "api_key", provider: "anthropic", key: "sk-m" }, // secret-scan-ok: test fixture
      },
      order: { anthropic: ["anthropic:limited", "anthropic:pro", "anthropic:max"] },
      usageStats: {
        "anthropic:limited": { usageCooldownUntil: now + HOUR, usageCooldownReason: "rate-limit-burst" },
      },
    };
    const isPastPlanStop = (id: string) => id === "anthropic:pro";

    // Plain walk (no chooseMove, e.g. harness endpoint): skips pro and picks open max first.
    const plain = selectAuthProfile({ store, provider: "anthropic", now, isPastPlanStop });
    expect(plain.profileId).toBe("anthropic:max");
    expect(plain.order).toEqual(["anthropic:max", "anthropic:pro", "anthropic:limited"]);

    // Failover with chooseMove (e.g. fill pool): chooseMove only receives open tier-1 accounts while any exist.
    const seenByMove: string[][] = [];
    const moved = selectAuthProfile({
      store,
      provider: "anthropic",
      preferredProfile: "anthropic:limited",
      preferredSource: "auto",
      chooseMove: (avail) => {
        seenByMove.push([...avail]);
        return avail[0];
      },
      now,
      isPastPlanStop,
    });
    expect(seenByMove).toEqual([["anthropic:max"]]);
    expect(moved.profileId).toBe("anthropic:max");

    // Cooled user pin yields to open max, skipping pro.
    const pinYield = selectAuthProfile({
      store,
      provider: "anthropic",
      preferredProfile: "anthropic:limited",
      preferredSource: "user",
      now,
      isPastPlanStop,
    });
    expect(pinYield.profileId).toBe("anthropic:max");
    expect(pinYield.yieldedFromPin).toBe("anthropic:limited");

    // Healthy user pin on pro past stop is still honoured first.
    const healthyPin = selectAuthProfile({
      store,
      provider: "anthropic",
      preferredProfile: "anthropic:pro",
      preferredSource: "user",
      now,
      isPastPlanStop,
    });
    expect(healthyPin.profileId).toBe("anthropic:pro");
    expect(healthyPin.yieldedFromPin).toBeUndefined();

    // When every open account is excluded/cooled, tries pro last rather than failing the turn.
    const lastResort = selectAuthProfile({
      store,
      provider: "anthropic",
      preferredProfile: "anthropic:limited",
      preferredSource: "auto",
      exclude: new Set(["anthropic:max"]),
      now,
      isPastPlanStop,
    });
    expect(lastResort.profileId).toBe("anthropic:pro");
    expect(lastResort.allInCooldown).toBe(false);
  });
});
