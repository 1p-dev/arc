import { describe, expect, it } from "vitest";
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

  it("never moves a busy session whose cache is warm, however full its account", () => {
    const row = entry();
    expect(
      moveColdSessionAccount({
        entry: row,
        store: store(),
        provider: "anthropic",
        cacheColdAt: warm,
        now: NOW,
        deps: deps({ ...pastStop, [FULL]: 99 }),
      }),
    ).toBeUndefined();
    expect(row.authProfileOverride).toBe(FULL);
    expect(row.authProfileMove).toBeUndefined();
  });

  it("stays when its cache's end is not known", () => {
    expect(
      moveColdSessionAccount({
        entry: entry(),
        store: store(),
        provider: "anthropic",
        cacheColdAt: undefined,
        now: NOW,
        deps: deps(pastStop),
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

  it("keeps a warm session on its full account after a compaction", () => {
    const row = entry({ compactionCount: 4, authProfileOverrideCompactionCount: 0 });
    expect(
      settleSessionAccountForTurn({
        entry: row,
        store: store(),
        provider: "anthropic",
        coldMove: { cacheColdAt: NOW + 10 * MIN },
        now: NOW,
        deps: deps(pastStop),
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
    expect(row.authProfileMove).toBeUndefined();
  });
});
