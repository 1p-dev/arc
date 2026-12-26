import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { moveColdSessionAccount, placeMovingSession, settleSessionAccountForTurn } from "./place-moving-session.js";
import type { SessionPlacementDeps } from "./place-session-account.js";
import { RecentPlacements } from "./placement-recent.js";
import { selectAuthProfile } from "./select.js";
import type { AuthProfileStore } from "./types.js";

// Account placement, part 6: when an account fills. The sessions its limit moves
// go where the placer says, and a quiet session whose cache has gone cold may
// leave an account past its stop point for free.

const NOW = 1_800_000_000_000;
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const FULL = "anthropic:d3";
const IDS = [FULL, "anthropic:d2", "anthropic:d4", "anthropic:d1"];

function store(over: Partial<AuthProfileStore> = {}): AuthProfileStore {
  return {
    version: 1,
    profiles: Object.fromEntries(
      IDS.map((id) => [
        id,
        { type: "oauth", provider: "anthropic", access: `at-${id}`, refresh: `rt-${id}`, expires: NOW + HOUR },
      ]),
    ),
    order: { anthropic: [...IDS] },
    ...over,
  } as AuthProfileStore;
}

function deps(usage: Record<string, number> = {}, recent = new RecentPlacements()): SessionPlacementDeps {
  return {
    usageOf: (profileId) =>
      profileId in usage
        ? { windows: [{ label: "5h", usedPercent: usage[profileId], accountWide: true }], fresh: true }
        : undefined,
    profileOf: () => ({ weight: 1, stopNewAt: 90, windows: ["5h"] }),
    recent,
    requestRead: () => {},
  };
}

function entry(over: Partial<SessionEntry> = {}): SessionEntry {
  return {
    sessionId: "s",
    updatedAt: 1,
    authProfileOverride: FULL,
    authProfileOverrideSource: "auto",
    ...over,
  };
}

function counts(ids: readonly (string | undefined)[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const id of ids) {
    out[id ?? "none"] = (out[id ?? "none"] ?? 0) + 1;
  }
  return out;
}

describe("the sessions an account's limit moves", () => {
  // One account hits its limit with six sessions on it. Each session's selector
  // passes its cooled account over; the placer picks where it goes.
  const limited = () => store({ usageStats: { [FULL]: { usageCooldownUntil: NOW + HOUR } } });
  const usage = { "anthropic:d2": 10, "anthropic:d4": 15, "anthropic:d1": 20, [FULL]: 100 };

  it("spread over the other accounts by their room, never all to one", () => {
    const shared = deps(usage);
    const auth = limited();
    const moved = Array.from({ length: 6 }, () =>
      selectAuthProfile({
        store: auth,
        provider: "anthropic",
        preferredProfile: FULL,
        now: NOW,
        chooseMove: (available) =>
          placeMovingSession({ store: auth, provider: "anthropic", among: available, now: NOW, deps: shared }),
      }),
    );
    // 10, 15 and 20 percent used, each placement counted as 5: the emptiest takes the most, every account some.
    expect(counts(moved.map((sel) => sel.profileId))).toEqual({
      "anthropic:d2": 3,
      "anthropic:d4": 2,
      "anthropic:d1": 1,
    });
  });

  it("all went to the first free account before (the cascade this replaces)", () => {
    const auth = limited();
    const moved = Array.from({ length: 6 }, () =>
      selectAuthProfile({ store: auth, provider: "anthropic", preferredProfile: FULL, now: NOW }),
    );
    expect(counts(moved.map((sel) => sel.profileId))).toEqual({ "anthropic:d2": 6 });
  });

  it("weighs a smaller plan's room by its weight", () => {
    const shared: SessionPlacementDeps = {
      ...deps({ "anthropic:d2": 10, "anthropic:d4": 10 }),
      profileOf: ({ profileId }) =>
        profileId === "anthropic:d4"
          ? { weight: 0.2, stopNewAt: 75, windows: ["5h"] }
          : { weight: 1, stopNewAt: 90, windows: ["5h"] },
    };
    const moved = Array.from({ length: 4 }, () =>
      placeMovingSession({
        store: store(),
        provider: "anthropic",
        among: ["anthropic:d2", "anthropic:d4"],
        now: NOW,
        deps: shared,
      }),
    );
    expect(counts(moved)).toEqual({ "anthropic:d2": 4 });
  });

  it("never leaves the healthy accounts it was given", () => {
    const moved = placeMovingSession({
      store: store(),
      provider: "anthropic",
      among: ["anthropic:d1"],
      now: NOW,
      deps: deps({ "anthropic:d2": 0, "anthropic:d1": 80 }),
    });
    expect(moved).toBe("anthropic:d1");
    expect(placeMovingSession({ store: store(), provider: "anthropic", among: [], now: NOW, deps: deps() })).toBe(
      undefined,
    );
  });

  it("does not move a session whose account is healthy", () => {
    let asked = 0;
    const sel = selectAuthProfile({
      store: store(),
      provider: "anthropic",
      preferredProfile: FULL,
      now: NOW,
      chooseMove: () => {
        asked += 1;
        return "anthropic:d1";
      },
    });
    expect(sel.profileId).toBe(FULL);
    expect(asked).toBe(0);
  });

  it("ignores a choice outside the healthy accounts", () => {
    const sel = selectAuthProfile({
      store: limited(),
      provider: "anthropic",
      preferredProfile: FULL,
      now: NOW,
      chooseMove: () => FULL,
    });
    expect(sel.profileId).toBe("anthropic:d2");
  });
});

describe("a quiet session's free move", () => {
  const pastStop = { [FULL]: 92, "anthropic:d2": 30, "anthropic:d4": 10, "anthropic:d1": 50 };
  const cold = NOW - MIN;
  const warm = NOW + 10 * MIN;

  it("moves a session whose cache is cold, off an account past its stop point, and writes the move", () => {
    const row = entry({ compactionCount: 2 });
    const moved = moveColdSessionAccount({
      entry: row,
      store: store(),
      provider: "anthropic",
      cacheColdAt: cold,
      now: NOW,
      deps: deps(pastStop),
    });
    expect(moved).toBe("anthropic:d4");
    expect(row).toMatchObject({
      authProfileOverride: "anthropic:d4",
      authProfileOverrideSource: "auto",
      authProfileOverrideCompactionCount: 2,
      authProfileMove: { from: FULL, to: "anthropic:d4", at: NOW, cause: "cache_cold" },
      updatedAt: NOW,
    });
  });

  const maxDeps = (usage: Record<string, number>) => ({
    ...deps(usage),
    profileOf: () => ({ weight: 1, windows: ["5h"] }),
  });
  const operatorStop10: PlayerOneConfig = { auth: { placement: { stopPercentLeft: 10 } } };

  it("never moves a busy session whose cache is warm on a plan without an early stop (Max), however full its account", () => {
    const row = entry();
    expect(
      moveColdSessionAccount({
        entry: row,
        cfg: operatorStop10,
        store: store(),
        provider: "anthropic",
        cacheColdAt: warm,
        now: NOW,
        deps: maxDeps({ ...pastStop, [FULL]: 99 }),
      }),
    ).toBeUndefined();
    expect(row.authProfileOverride).toBe(FULL);
    expect(row.authProfileMove).toBeUndefined();
  });

  it("stays on a plan without an early stop when its cache's end is not known", () => {
    expect(
      moveColdSessionAccount({
        entry: entry(),
        cfg: operatorStop10,
        store: store(),
        provider: "anthropic",
        cacheColdAt: undefined,
        now: NOW,
        deps: maxDeps(pastStop),
      }),
    ).toBeUndefined();
  });

  it("stays on an account under its stop point, or one with no current reading", () => {
    const under = { ...pastStop, [FULL]: 89 };
    expect(
      moveColdSessionAccount({
        entry: entry(),
        store: store(),
        provider: "anthropic",
        cacheColdAt: cold,
        now: NOW,
        deps: deps(under),
      }),
    ).toBeUndefined();
    const { [FULL]: _unread, ...others } = pastStop;
    expect(
      moveColdSessionAccount({
        entry: entry(),
        store: store(),
        provider: "anthropic",
        cacheColdAt: cold,
        now: NOW,
        deps: deps(others),
      }),
    ).toBeUndefined();
  });

  it("stays on a stale reading, however full it read", () => {
    const stale: SessionPlacementDeps = {
      ...deps(pastStop),
      usageOf: (profileId) => ({
        windows: [{ label: "5h", usedPercent: pastStop[profileId as keyof typeof pastStop] ?? 0, accountWide: true }],
        fresh: profileId !== FULL,
      }),
    };
    expect(
      moveColdSessionAccount({
        entry: entry(),
        store: store(),
        provider: "anthropic",
        cacheColdAt: cold,
        now: NOW,
        deps: stale,
      }),
    ).toBeUndefined();
  });

  it("never moves an account the user named, or a row with none", () => {
    for (const row of [entry({ authProfileOverrideSource: "user" }), entry({ authProfileOverride: undefined })]) {
      expect(
        moveColdSessionAccount({
          entry: row,
          store: store(),
          provider: "anthropic",
          cacheColdAt: cold,
          now: NOW,
          deps: deps(pastStop),
        }),
      ).toBeUndefined();
    }
  });

  it("stays when every other account is past its stop point too", () => {
    expect(
      moveColdSessionAccount({
        entry: entry(),
        store: store(),
        provider: "anthropic",
        cacheColdAt: cold,
        now: NOW,
        deps: deps({ [FULL]: 92, "anthropic:d2": 95, "anthropic:d4": 91, "anthropic:d1": 93 }),
      }),
    ).toBeUndefined();
  });

  it("counts a placement only when the session really moves", () => {
    const recent = new RecentPlacements();
    const allFull = { [FULL]: 92, "anthropic:d2": 95, "anthropic:d4": 91, "anthropic:d1": 93 };
    moveColdSessionAccount({
      entry: entry(),
      store: store(),
      provider: "anthropic",
      cacheColdAt: cold,
      now: NOW,
      deps: deps(allFull, recent),
    });
    expect(IDS.map((id) => recent.count(id, NOW))).toEqual([0, 0, 0, 0]);

    moveColdSessionAccount({
      entry: entry(),
      store: store(),
      provider: "anthropic",
      cacheColdAt: cold,
      now: NOW,
      deps: deps(pastStop, recent),
    });
    expect(recent.count("anthropic:d4", NOW)).toBe(1);
  });

  it("never moves onto a cooled account", () => {
    const auth = store({ usageStats: { "anthropic:d4": { usageCooldownUntil: NOW + HOUR } } });
    expect(
      moveColdSessionAccount({
        entry: entry(),
        store: auth,
        provider: "anthropic",
        cacheColdAt: cold,
        now: NOW,
        deps: deps(pastStop),
      }),
    ).toBe("anthropic:d2");
  });
});

describe("the account for a turn, on either path", () => {
  const pastStop = { [FULL]: 92, "anthropic:d2": 30, "anthropic:d4": 10, "anthropic:d1": 50 };

  it("moves a cold session for free only when the turn may move", () => {
    const held = entry({ compactionCount: 3, authProfileOverrideCompactionCount: 1 });
    expect(
      settleSessionAccountForTurn({
        entry: held,
        store: store(),
        provider: "anthropic",
        now: NOW,
        deps: deps(pastStop),
      }),
    ).toBeUndefined();
    expect(held.authProfileOverride).toBe(FULL);

    const free = entry();
    expect(
      settleSessionAccountForTurn({
        entry: free,
        store: store(),
        provider: "anthropic",
        coldMove: { cacheColdAt: NOW - MIN },
        now: NOW,
        deps: deps(pastStop),
      }),
    ).toBe("anthropic:d4");
    expect(free.authProfileMove).toMatchObject({ from: FULL, to: "anthropic:d4", cause: "cache_cold" });
  });

  it("keeps a warm session on a Max account past the operator stop after a compaction", () => {
    const row = entry({ compactionCount: 4, authProfileOverrideCompactionCount: 0 });
    expect(
      settleSessionAccountForTurn({
        entry: row,
        cfg: { auth: { placement: { stopPercentLeft: 10 } } },
        store: store(),
        provider: "anthropic",
        coldMove: { cacheColdAt: NOW + 10 * MIN },
        now: NOW,
        deps: { ...deps(pastStop), profileOf: () => ({ weight: 1, windows: ["5h"] }) },
      }),
    ).toBeUndefined();
    expect(row.authProfileOverride).toBe(FULL);
  });

  it("places a session whose account is at a limit, without asking for a free move", () => {
    const row = entry();
    const limited = store({ usageStats: { [FULL]: { usageCooldownUntil: NOW + HOUR } } });
    const moved = settleSessionAccountForTurn({
      entry: row,
      store: limited,
      provider: "anthropic",
      coldMove: { cacheColdAt: NOW - MIN },
      now: NOW,
      deps: deps({ "anthropic:d2": 30, "anthropic:d4": 10, "anthropic:d1": 50 }),
    });
    expect(moved).toBe("anthropic:d4");
    // Recorded as a move at a limit, not as a free one.
    expect(row.authProfileMove).toEqual({ from: FULL, to: "anthropic:d4", at: NOW, cause: "limit" });
  });
});

describe("a quiet session's free move under fill (T-1211)", () => {
  const fillCfg = { auth: { placement: { strategy: "fill" } } } as PlayerOneConfig;
  const spreadCfg = { auth: { placement: { strategy: "spread" } } } as PlayerOneConfig;
  const cold = NOW - MIN;
  const warm = NOW + 10 * MIN;

  it("moves a cold auto session to the first available account in fill order and writes cache_cold", () => {
    const recent = new RecentPlacements();
    const row = entry({ authProfileOverride: "anthropic:d1", compactionCount: 3 });
    const moved = settleSessionAccountForTurn({
      entry: row,
      cfg: fillCfg,
      store: store(),
      provider: "anthropic",
      coldMove: { cacheColdAt: cold },
      now: NOW,
      deps: deps({ [FULL]: 0, "anthropic:d2": 10, "anthropic:d4": 20, "anthropic:d1": 94 }, recent),
    });
    expect(moved).toBe(FULL);
    expect(row).toMatchObject({
      authProfileOverride: FULL,
      authProfileOverrideSource: "auto",
      authProfileOverrideCompactionCount: 3,
      authProfileMove: { from: "anthropic:d1", to: FULL, at: NOW, cause: "cache_cold" },
      updatedAt: NOW,
    });
    expect(recent.count(FULL, NOW)).toBe(1);

    // Moves back to first-in-order even when the current account is well below stopNewAt.
    const lowUseRow = entry({ authProfileOverride: "anthropic:d1" });
    expect(
      moveColdSessionAccount({
        entry: lowUseRow,
        cfg: fillCfg,
        store: store(),
        provider: "anthropic",
        cacheColdAt: NOW,
        now: NOW,
        deps: deps({ [FULL]: 40, "anthropic:d1": 10 }),
      }),
    ).toBe(FULL);
    expect(lowUseRow.authProfileMove).toEqual({ from: "anthropic:d1", to: FULL, at: NOW, cause: "cache_cold" });
  });

  it("skips cooled or 100%-at-limit earlier accounts under fill and stays when already on the target", () => {
    // First-in-order at 100% (fresh) and second in cooldown -> moves from d1 to d4.
    const auth = store({ usageStats: { "anthropic:d2": { usageCooldownUntil: NOW + HOUR } } });
    const row = entry({ authProfileOverride: "anthropic:d1" });
    expect(
      moveColdSessionAccount({
        entry: row,
        cfg: fillCfg,
        store: auth,
        provider: "anthropic",
        cacheColdAt: cold,
        now: NOW,
        deps: deps({ [FULL]: 100, "anthropic:d2": 0, "anthropic:d4": 60, "anthropic:d1": 20 }),
      }),
    ).toBe("anthropic:d4");
    expect(row.authProfileMove).toEqual({ from: "anthropic:d1", to: "anthropic:d4", at: NOW, cause: "cache_cold" });

    // Already on the first-in-order account (even past stopNewAt, below 100%): stays with no move or placement count.
    const recent = new RecentPlacements();
    const firstRow = entry({ authProfileOverride: FULL });
    expect(
      moveColdSessionAccount({
        entry: firstRow,
        cfg: fillCfg,
        store: store(),
        provider: "anthropic",
        cacheColdAt: cold,
        now: NOW,
        deps: deps({ [FULL]: 95, "anthropic:d2": 0, "anthropic:d4": 0, "anthropic:d1": 0 }, recent),
      }),
    ).toBeUndefined();
    expect(firstRow.authProfileOverride).toBe(FULL);
    expect(firstRow.authProfileMove).toBeUndefined();
    expect(IDS.map((id) => recent.count(id, NOW))).toEqual([0, 0, 0, 0]);

    // Every available account at 100% limit: stays on current.
    const allAtLimitRow = entry({ authProfileOverride: "anthropic:d1" });
    expect(
      moveColdSessionAccount({
        entry: allAtLimitRow,
        cfg: fillCfg,
        store: store(),
        provider: "anthropic",
        cacheColdAt: cold,
        now: NOW,
        deps: deps({ [FULL]: 100, "anthropic:d2": 100, "anthropic:d4": 100, "anthropic:d1": 100 }),
      }),
    ).toBeUndefined();
    expect(allAtLimitRow.authProfileOverride).toBe("anthropic:d1");
    expect(allAtLimitRow.authProfileMove).toBeUndefined();
  });

  it("keeps a warm session on its current account under fill", () => {
    const row = entry({ authProfileOverride: "anthropic:d1" });
    expect(
      settleSessionAccountForTurn({
        entry: row,
        cfg: fillCfg,
        store: store(),
        provider: "anthropic",
        coldMove: { cacheColdAt: warm },
        now: NOW,
        deps: deps({ [FULL]: 0, "anthropic:d2": 0, "anthropic:d4": 0, "anthropic:d1": 95 }),
      }),
    ).toBeUndefined();
    expect(row.authProfileOverride).toBe("anthropic:d1");
    expect(row.authProfileMove).toBeUndefined();

    // Unknown cacheColdAt also stays.
    expect(
      moveColdSessionAccount({
        entry: row,
        cfg: fillCfg,
        store: store(),
        provider: "anthropic",
        cacheColdAt: undefined,
        now: NOW,
        deps: deps({ [FULL]: 0, "anthropic:d1": 95 }),
      }),
    ).toBeUndefined();
    expect(row.authProfileOverride).toBe("anthropic:d1");
  });

  it("keeps a cold session on the account its default or rule names, while that has room", () => {
    const named = "anthropic:d1";
    const settle = (used: number, namedByRoute?: string) => {
      const row = entry({
        authProfileOverride: named,
        authProfileMove: { from: FULL, to: named, at: NOW - HOUR, cause: "back_to_plan" },
      });
      settleSessionAccountForTurn({
        entry: row,
        cfg: fillCfg,
        store: store(),
        provider: "anthropic",
        coldMove: { cacheColdAt: cold },
        ...(namedByRoute ? { namedByRoute } : {}),
        now: NOW,
        deps: deps({ [FULL]: 0, "anthropic:d2": 0, "anthropic:d4": 0, [named]: used }),
      });
      return row.authProfileOverride;
    };
    expect(settle(20, named)).toBe(named);
    // At its limit it is left, and one that nothing names goes to the first in the pool's order.
    expect(settle(100, named)).toBe(FULL);
    expect(settle(20, "anthropic:d2")).toBe(FULL);
    expect(settle(20)).toBe(FULL);
  });

  it("keeps a hand-pinned session on its account under fill even when cold", () => {
    for (const pinned of [
      entry({ authProfileOverride: "anthropic:d1", authProfileOverrideSource: "user" }),
      entry({ authProfileOverride: "anthropic:d1", authProfileOverrideSource: undefined }),
    ]) {
      expect(
        settleSessionAccountForTurn({
          entry: pinned,
          cfg: fillCfg,
          store: store(),
          provider: "anthropic",
          coldMove: { cacheColdAt: cold },
          now: NOW,
          deps: deps({ [FULL]: 0, "anthropic:d2": 0, "anthropic:d4": 0, "anthropic:d1": 95 }),
        }),
      ).toBeUndefined();
      expect(pinned.authProfileOverride).toBe("anthropic:d1");
      expect(pinned.authProfileMove).toBeUndefined();
    }
  });

  it("leaves spread unchanged: stays when under stopNewAt and moves to emptiest sibling when past stopNewAt", () => {
    const underStop = entry({ authProfileOverride: "anthropic:d1" });
    expect(
      settleSessionAccountForTurn({
        entry: underStop,
        cfg: spreadCfg,
        store: store(),
        provider: "anthropic",
        coldMove: { cacheColdAt: cold },
        now: NOW,
        deps: deps({ [FULL]: 0, "anthropic:d2": 10, "anthropic:d4": 20, "anthropic:d1": 50 }),
      }),
    ).toBeUndefined();
    expect(underStop.authProfileOverride).toBe("anthropic:d1");
    expect(underStop.authProfileMove).toBeUndefined();

    const pastStop = entry({ authProfileOverride: "anthropic:d1" });
    expect(
      settleSessionAccountForTurn({
        entry: pastStop,
        cfg: spreadCfg,
        store: store(),
        provider: "anthropic",
        coldMove: { cacheColdAt: cold },
        now: NOW,
        deps: deps({ [FULL]: 30, "anthropic:d2": 40, "anthropic:d4": 10, "anthropic:d1": 92 }),
      }),
    ).toBe("anthropic:d4");
    expect(pastStop.authProfileMove).toEqual({
      from: "anthropic:d1",
      to: "anthropic:d4",
      at: NOW,
      cause: "cache_cold",
    });
  });
});

// D-1217: the operator's stop (`auth.placement.stopPercentLeft`, 3% left by default) reaches the placer and the
// quiet-session move from the config, and room about to reset is used first by the sessions a limit moves too.
describe("the operator's stop, from the config", () => {
  const cold = NOW - MIN;
  const cfgWith = (stopPercentLeft?: number): PlayerOneConfig => ({
    auth: { placement: { strategy: "spread", ...(stopPercentLeft !== undefined ? { stopPercentLeft } : {}) } },
  });
  /** A Max as the Claude provider now gives it: no stop of its own. */
  function maxDeps(
    usage: Record<string, { fiveHour: number; week?: number; weekResetsIn?: number }>,
  ): SessionPlacementDeps {
    return {
      usageOf: (profileId) => {
        const use = usage[profileId];
        return use
          ? {
              windows: [
                { label: "5h", usedPercent: use.fiveHour, accountWide: true },
                {
                  label: "Week",
                  usedPercent: use.week ?? 0,
                  resetAt: NOW + (use.weekResetsIn ?? 5 * 24 * HOUR),
                  accountWide: true,
                },
              ],
              fresh: true,
            }
          : undefined;
      },
      profileOf: () => ({ weight: 1, windows: ["5h", "Week"] }),
      recent: new RecentPlacements(),
      requestRead: () => {},
    };
  }
  const move = (cfg: PlayerOneConfig, usage: Parameters<typeof maxDeps>[0]) => {
    const row = entry({ authProfileOverride: "anthropic:d1" });
    const moved = moveColdSessionAccount({
      entry: row,
      cfg,
      store: store(),
      provider: "anthropic",
      cacheColdAt: cold,
      now: NOW,
      deps: maxDeps(usage),
    });
    return moved;
  };

  it("keeps a quiet session on an account at 95% by default, where the old 90% moved it", () => {
    const usage = { [FULL]: { fiveHour: 30 }, "anthropic:d2": { fiveHour: 40 }, "anthropic:d4": { fiveHour: 10 } };
    expect(move(cfgWith(), { ...usage, "anthropic:d1": { fiveHour: 95 } })).toBeUndefined();
    expect(move(cfgWith(), { ...usage, "anthropic:d1": { fiveHour: 97 } })).toBe("anthropic:d4");
  });

  it("follows the setting: at 10% left it moves off 92%, and at 0 it stays on 99%", () => {
    const usage = { [FULL]: { fiveHour: 30 }, "anthropic:d2": { fiveHour: 40 }, "anthropic:d4": { fiveHour: 10 } };
    expect(move(cfgWith(10), { ...usage, "anthropic:d1": { fiveHour: 92 } })).toBe("anthropic:d4");
    expect(move(cfgWith(0), { ...usage, "anthropic:d1": { fiveHour: 99 } })).toBeUndefined();
  });

  it("does not move when every other account is past the configured stop", () => {
    const others = { [FULL]: { fiveHour: 93 }, "anthropic:d2": { fiveHour: 94 }, "anthropic:d4": { fiveHour: 91 } };
    // At 10% left all others are past it too, so the session stays; at the default they have room.
    expect(move(cfgWith(10), { ...others, "anthropic:d1": { fiveHour: 95 } })).toBeUndefined();
    expect(move(cfgWith(), { ...others, "anthropic:d1": { fiveHour: 98 } })).toBe("anthropic:d4");
  });

  it("sends a session a limit moves to the account whose week resets within a day", () => {
    const chosen = placeMovingSession({
      cfg: cfgWith(),
      store: store(),
      provider: "anthropic",
      among: ["anthropic:d2", "anthropic:d4", "anthropic:d1"],
      now: NOW,
      deps: maxDeps({
        "anthropic:d2": { fiveHour: 10, week: 60, weekResetsIn: 4 * 24 * HOUR },
        "anthropic:d4": { fiveHour: 5, week: 20, weekResetsIn: 6 * 24 * HOUR },
        // 6% left before the 97% stop, 2 h out: more than the 4% it is expected to use, so it would expire unused.
        "anthropic:d1": { fiveHour: 40, week: 91, weekResetsIn: 2 * HOUR },
      }),
    });
    expect(chosen).toBe("anthropic:d1");
  });
});

describe("a busy session on a plan past its own stopNewAt (Pro)", () => {
  const PRO_ID = "anthropic:d1";
  const warm = NOW + 10 * MIN;
  const cold = NOW - MIN;
  const spreadCfg: PlayerOneConfig = { auth: { placement: { strategy: "spread" } } };
  const fillCfg: PlayerOneConfig = { auth: { placement: { strategy: "fill" } } };

  function mixedDeps(
    usage: Record<string, { fiveHour: number; week?: number; fresh?: boolean }>,
    recent = new RecentPlacements(),
  ): SessionPlacementDeps {
    return {
      usageOf: (profileId) => {
        const reading = usage[profileId];
        return reading
          ? {
              windows: [
                { label: "5h", usedPercent: reading.fiveHour, accountWide: true },
                { label: "Week", usedPercent: reading.week ?? 0, accountWide: true },
              ],
              fresh: reading.fresh ?? true,
            }
          : undefined;
      },
      profileOf: ({ profileId }) =>
        profileId === PRO_ID
          ? { weight: 0.05, stopNewAt: 75, windows: ["5h", "Week"] }
          : { weight: 1, windows: ["5h", "Week"] },
      recent,
      requestRead: () => {},
    };
  }

  const baseUsage = {
    [FULL]: { fiveHour: 30, week: 40 },
    "anthropic:d2": { fiveHour: 40, week: 50 },
    "anthropic:d4": { fiveHour: 10, week: 20 },
    [PRO_ID]: { fiveHour: 20, week: 80 },
  };

  it("moves a warm auto session off a Pro past 75% at turn start under spread and records cause=plan_stop", () => {
    const recent = new RecentPlacements();
    const row = entry({ authProfileOverride: PRO_ID, compactionCount: 2 });
    const moved = settleSessionAccountForTurn({
      entry: row,
      cfg: spreadCfg,
      store: store(),
      provider: "anthropic",
      coldMove: { cacheColdAt: warm },
      now: NOW,
      deps: mixedDeps(baseUsage, recent),
    });
    expect(moved).toBe("anthropic:d4");
    expect(row).toMatchObject({
      authProfileOverride: "anthropic:d4",
      authProfileOverrideSource: "auto",
      authProfileOverrideCompactionCount: 2,
      authProfileMove: { from: PRO_ID, to: "anthropic:d4", at: NOW, cause: "plan_stop" },
      updatedAt: NOW,
    });
    expect(recent.count("anthropic:d4", NOW)).toBe(1);

    // Unknown cache end (cacheColdAt: undefined) also evacuates a Pro past 75% with cause=plan_stop.
    const unknownCacheRow = entry({ authProfileOverride: PRO_ID });
    expect(
      settleSessionAccountForTurn({
        entry: unknownCacheRow,
        cfg: spreadCfg,
        store: store(),
        provider: "anthropic",
        coldMove: { cacheColdAt: undefined },
        now: NOW,
        deps: mixedDeps(baseUsage),
      }),
    ).toBe("anthropic:d4");
    expect(unknownCacheRow.authProfileMove?.cause).toBe("plan_stop");

    // Cold cache keeps cause=cache_cold.
    const coldRow = entry({ authProfileOverride: PRO_ID });
    expect(
      settleSessionAccountForTurn({
        entry: coldRow,
        cfg: spreadCfg,
        store: store(),
        provider: "anthropic",
        coldMove: { cacheColdAt: cold },
        now: NOW,
        deps: mixedDeps(baseUsage),
      }),
    ).toBe("anthropic:d4");
    expect(coldRow.authProfileMove?.cause).toBe("cache_cold");
  });

  it("keeps a warm auto session on Pro under 75% or on a stale/unread reading, and keeps warm Max past operator stop", () => {
    const underRow = entry({ authProfileOverride: PRO_ID });
    expect(
      settleSessionAccountForTurn({
        entry: underRow,
        cfg: spreadCfg,
        store: store(),
        provider: "anthropic",
        coldMove: { cacheColdAt: warm },
        now: NOW,
        deps: mixedDeps({ ...baseUsage, [PRO_ID]: { fiveHour: 74, week: 74 } }),
      }),
    ).toBeUndefined();

    const staleRow = entry({ authProfileOverride: PRO_ID });
    expect(
      settleSessionAccountForTurn({
        entry: staleRow,
        cfg: spreadCfg,
        store: store(),
        provider: "anthropic",
        coldMove: { cacheColdAt: warm },
        now: NOW,
        deps: mixedDeps({ ...baseUsage, [PRO_ID]: { fiveHour: 20, week: 85, fresh: false } }),
      }),
    ).toBeUndefined();

    // Warm Max at 98% (past default 97% operator stop) stays to preserve prompt cache.
    const warmMaxRow = entry({ authProfileOverride: FULL });
    expect(
      settleSessionAccountForTurn({
        entry: warmMaxRow,
        cfg: spreadCfg,
        store: store(),
        provider: "anthropic",
        coldMove: { cacheColdAt: warm },
        now: NOW,
        deps: mixedDeps({ ...baseUsage, [FULL]: { fiveHour: 98, week: 98 } }),
      }),
    ).toBeUndefined();
    expect(warmMaxRow.authProfileOverride).toBe(FULL);
  });

  it("never moves a pinned session, a warm session under fill, a mid-run turn, or when no other account has room", () => {
    // Pinned (user or legacy undefined source) never moves.
    for (const source of ["user", undefined] as const) {
      const pinned = entry({ authProfileOverride: PRO_ID, authProfileOverrideSource: source });
      expect(
        settleSessionAccountForTurn({
          entry: pinned,
          cfg: spreadCfg,
          store: store(),
          provider: "anthropic",
          coldMove: { cacheColdAt: warm },
          now: NOW,
          deps: mixedDeps(baseUsage),
        }),
      ).toBeUndefined();
      expect(pinned.authProfileOverride).toBe(PRO_ID);
    }

    // Warm session under fill stays put.
    const fillRow = entry({ authProfileOverride: PRO_ID });
    expect(
      settleSessionAccountForTurn({
        entry: fillRow,
        cfg: fillCfg,
        store: store(),
        provider: "anthropic",
        coldMove: { cacheColdAt: warm },
        now: NOW,
        deps: mixedDeps(baseUsage),
      }),
    ).toBeUndefined();
    expect(fillRow.authProfileOverride).toBe(PRO_ID);

    // Mid-run (no coldMove passed) never moves.
    const activeRunRow = entry({ authProfileOverride: PRO_ID });
    expect(
      settleSessionAccountForTurn({
        entry: activeRunRow,
        cfg: spreadCfg,
        store: store(),
        provider: "anthropic",
        now: NOW,
        deps: mixedDeps(baseUsage),
      }),
    ).toBeUndefined();
    expect(activeRunRow.authProfileOverride).toBe(PRO_ID);

    // No other account with room (all siblings past stop): stays put, no wasted cache write.
    const allFullRow = entry({ authProfileOverride: PRO_ID });
    expect(
      settleSessionAccountForTurn({
        entry: allFullRow,
        cfg: spreadCfg,
        store: store(),
        provider: "anthropic",
        coldMove: { cacheColdAt: warm },
        now: NOW,
        deps: mixedDeps({
          [FULL]: { fiveHour: 98, week: 98 },
          "anthropic:d2": { fiveHour: 98, week: 98 },
          "anthropic:d4": { fiveHour: 98, week: 98 },
          [PRO_ID]: { fiveHour: 20, week: 80 },
        }),
      }),
    ).toBeUndefined();
    expect(allFullRow.authProfileOverride).toBe(PRO_ID);
  });
});
