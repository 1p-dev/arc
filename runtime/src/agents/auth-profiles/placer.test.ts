import { describe, expect, it } from "vitest";
import type { UsageWindow } from "../../infra/provider-usage.types.js";
import {
  DEFAULT_PLACEMENT_PROFILE,
  formatPlacementWhy,
  isPastPlanOwnStop,
  isPastStopPoint,
  PLACEMENT_LOG_CANDIDATES,
  placeAccount,
  type PlacementCandidate,
  type PlacementWhy,
} from "./placer.js";

// The placer (account placement, part 4): one pure choice of the account a
// session starts on. These pin its rules; the wiring is in
// place-session-account.test.ts.

const MAX = { weight: 1, stopNewAt: 90, windows: ["5h", "Week"] } as const;
const PRO = { weight: 0.05, stopNewAt: 75, windows: ["5h", "Week"] } as const;

function windows(fiveHour: number, week = 0): UsageWindow[] {
  return [
    { label: "5h", usedPercent: fiveHour, accountWide: true },
    { label: "Week", usedPercent: week, accountWide: true },
  ];
}

function candidate(profileId: string, over: Partial<PlacementCandidate> = {}): PlacementCandidate {
  return { profileId, profile: MAX, windows: windows(0), recentPlacements: 0, ...over };
}

/** Places `count` sessions one after another, counting each placement as the live placer does. */
function placeMany(strategy: "spread" | "fill", accounts: PlacementCandidate[], count: number): string[] {
  const recent = new Map(accounts.map((a) => [a.profileId, a.recentPlacements]));
  const placed: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const chosen = placeAccount({
      strategy,
      candidates: accounts.map((a) => ({ ...a, recentPlacements: recent.get(a.profileId) ?? 0 })),
    }).profileId;
    if (!chosen) {
      throw new Error("nothing placed");
    }
    placed.push(chosen);
    recent.set(chosen, (recent.get(chosen) ?? 0) + 1);
  }
  return placed;
}

describe("spread", () => {
  it("lands six new sessions across three accounts, two on each", () => {
    const placed = placeMany("spread", [candidate("a:d2"), candidate("a:d4"), candidate("a:d1")], 6);
    expect(placed).toEqual(["a:d2", "a:d4", "a:d1", "a:d2", "a:d4", "a:d1"]);
  });

  it("picks the account with the most room left in its primary window", () => {
    const chosen = placeAccount({
      strategy: "spread",
      candidates: [candidate("a:d2", { windows: windows(60) }), candidate("a:d4", { windows: windows(20) })],
    });
    expect(chosen.profileId).toBe("a:d4");
  });

  it("breaks a tie by the operator's order", () => {
    const chosen = placeAccount({
      strategy: "spread",
      candidates: [candidate("a:second", { windows: windows(30) }), candidate("a:first", { windows: windows(30) })],
    });
    expect(chosen.profileId).toBe("a:second");
  });

  it("weights room by what the plan is worth: a Pro at 10% is fuller than a Max at 40%", () => {
    const chosen = placeAccount({
      strategy: "spread",
      candidates: [
        candidate("a:pro", { profile: PRO, windows: windows(10) }),
        candidate("a:max", { profile: MAX, windows: windows(40) }),
      ],
    });
    expect(chosen.profileId).toBe("a:max");
  });

  it("stops placing on a smaller plan before a larger one: at 80% the Pro is out and the Max still takes sessions", () => {
    const pro = candidate("a:pro", { profile: { ...PRO, weight: 1 }, windows: windows(80) });
    const max = candidate("a:max", { profile: MAX, windows: windows(85) });
    // Same weight, so only the stop point tells them apart: the Pro is past its 75%.
    expect(placeAccount({ strategy: "spread", candidates: [pro, max] }).profileId).toBe("a:max");
    // Past 90% the Max stops as well.
    const fullMax = { ...max, windows: windows(91) };
    const fullPro = { ...pro, windows: windows(70) };
    expect(placeAccount({ strategy: "spread", candidates: [fullMax, fullPro] }).profileId).toBe("a:pro");
  });

  it("lets any counted window veto: a weekly window past the stop point keeps the account out", () => {
    const chosen = placeAccount({
      strategy: "spread",
      candidates: [
        candidate("a:weekly-full", { windows: windows(0, 95) }),
        candidate("a:ok", { windows: windows(50) }),
      ],
    });
    expect(chosen.profileId).toBe("a:ok");
  });

  it("still places when every account is past its stop point, on the one with the most room", () => {
    const chosen = placeAccount({
      strategy: "spread",
      candidates: [candidate("a:x", { windows: windows(97) }), candidate("a:y", { windows: windows(92) })],
    });
    expect(chosen).toEqual({ profileId: "a:y", allPastStop: true });
  });

  it("counts recent placements the meter has not seen yet, so a burst does not pile onto one account", () => {
    const chosen = placeAccount({
      strategy: "spread",
      candidates: [
        candidate("a:emptiest", { windows: windows(10), recentPlacements: 3 }),
        candidate("a:next", { windows: windows(20) }),
      ],
    });
    expect(chosen.profileId).toBe("a:next");
  });

  it("counts a provider with no profile on its first account-wide window only", () => {
    const noProfile = placeAccount({
      strategy: "spread",
      candidates: [
        candidate("x:model-meter-full", {
          profile: DEFAULT_PLACEMENT_PROFILE,
          windows: [
            { label: "5h", usedPercent: 10, accountWide: true },
            { label: "Opus", usedPercent: 100, accountWide: false },
          ],
        }),
        candidate("x:other", { profile: DEFAULT_PLACEMENT_PROFILE, windows: windows(40) }),
      ],
    });
    expect(noProfile.profileId).toBe("x:model-meter-full");
  });

  it("skips a week-full account even when the provider has no custom placementProfile", () => {
    const chosen = placeAccount({
      strategy: "spread",
      candidates: [
        candidate("openai-codex:via:cliproxy:a6", {
          profile: DEFAULT_PLACEMENT_PROFILE,
          windows: [
            { label: "5h", usedPercent: 0, accountWide: true },
            { label: "Week", usedPercent: 100, accountWide: true },
          ],
        }),
        candidate("openai-codex:via:cliproxy:a7", {
          profile: DEFAULT_PLACEMENT_PROFILE,
          windows: [
            { label: "5h", usedPercent: 25, accountWide: true },
            { label: "Week", usedPercent: 40, accountWide: true },
          ],
        }),
      ],
    });
    expect(chosen.profileId).toBe("openai-codex:via:cliproxy:a7");
  });

  it("skips a week-full multi-group Antigravity account (D1 a2) in favour of a sibling with room (D2 a8)", () => {
    const chosen = placeAccount({
      strategy: "spread",
      candidates: [
        candidate("google-antigravity:via:cliproxy:a2", {
          profile: DEFAULT_PLACEMENT_PROFILE,
          windows: [
            { label: "Gemini Models · 5h", usedPercent: 0, accountWide: false },
            { label: "Gemini Models · Week", usedPercent: 100, accountWide: false },
            { label: "Claude and GPT models · 5h", usedPercent: 0, accountWide: false },
            { label: "Claude and GPT models · Week", usedPercent: 20, accountWide: false },
          ],
        }),
        candidate("google-antigravity:via:cliproxy:a8", {
          profile: DEFAULT_PLACEMENT_PROFILE,
          windows: [
            { label: "Gemini Models · 5h", usedPercent: 0, accountWide: false },
            { label: "Gemini Models · Week", usedPercent: 45, accountWide: false },
            { label: "Claude and GPT models · 5h", usedPercent: 0, accountWide: false },
            { label: "Claude and GPT models · Week", usedPercent: 10, accountWide: false },
          ],
        }),
      ],
    });
    expect(chosen.profileId).toBe("google-antigravity:via:cliproxy:a8");
  });
});

describe("fill", () => {
  it("keeps today's order: the first account takes every session, even past stopNewAt (90%)", () => {
    const placed = placeMany("fill", [candidate("a:d2", { windows: windows(92) }), candidate("a:d4")], 3);
    expect(placed).toEqual(["a:d2", "a:d2", "a:d2"]);
  });

  it("skips a candidate whose fresh counted window is at or past 100%, taking the next in order", () => {
    const chosen5h = placeAccount({
      strategy: "fill",
      candidates: [
        candidate("anthropic:via:cliproxy:a2", { windows: windows(100, 40) }),
        candidate("anthropic:default", { windows: windows(5, 10) }),
      ],
    });
    expect(chosen5h).toEqual({ profileId: "anthropic:default", allPastStop: false });

    const chosenWeek = placeAccount({
      strategy: "fill",
      candidates: [
        candidate("anthropic:via:cliproxy:a2", { windows: windows(10, 100) }),
        candidate("anthropic:default", { windows: windows(5, 10) }),
      ],
    });
    expect(chosenWeek).toEqual({ profileId: "anthropic:default", allPastStop: false });
  });

  it("does not skip on a stale or unread 100% reading under fill", () => {
    const stale = placeAccount({
      strategy: "fill",
      candidates: [
        candidate("anthropic:via:cliproxy:a2", { windows: windows(100), fresh: false }),
        candidate("anthropic:default", { windows: windows(0) }),
      ],
    });
    expect(stale).toEqual({ profileId: "anthropic:via:cliproxy:a2", allPastStop: false });

    const unread = placeAccount({
      strategy: "fill",
      candidates: [
        candidate("anthropic:via:cliproxy:a2", { windows: undefined }),
        candidate("anthropic:default", { windows: windows(0) }),
      ],
    });
    expect(unread).toEqual({ profileId: "anthropic:via:cliproxy:a2", allPastStop: false });
  });

  it("falls back to the first candidate with allPastStop when every candidate reads 100%", () => {
    const chosen = placeAccount({
      strategy: "fill",
      candidates: [
        candidate("anthropic:via:cliproxy:a2", { windows: windows(100) }),
        candidate("anthropic:default", { windows: windows(100) }),
      ],
    });
    expect(chosen).toEqual({ profileId: "anthropic:via:cliproxy:a2", allPastStop: true });
  });
});

describe("reserve", () => {
  const accounts = [candidate("a:kept", { windows: windows(0) }), candidate("a:shared", { windows: windows(50) })];

  it("keeps the reserved account for sessions that may use it while the others have room", () => {
    expect(
      placeAccount({ strategy: "reserve", candidates: accounts, reserve: { profileId: "a:kept", mayUse: false } })
        .profileId,
    ).toBe("a:shared");
    expect(
      placeAccount({ strategy: "reserve", candidates: accounts, reserve: { profileId: "a:kept", mayUse: true } })
        .profileId,
    ).toBe("a:kept");
  });

  it("opens the reserved account to everyone once the others are past their stop point", () => {
    const full = [accounts[0], { ...accounts[1], windows: windows(95) }];
    expect(
      placeAccount({ strategy: "reserve", candidates: full, reserve: { profileId: "a:kept", mayUse: false } })
        .profileId,
    ).toBe("a:kept");
  });

  it("is spread when no account is reserved", () => {
    expect(placeAccount({ strategy: "reserve", candidates: accounts }).profileId).toBe("a:kept");
  });
});

it("places nothing when there is no account", () => {
  expect(placeAccount({ strategy: "spread", candidates: [] })).toEqual({ profileId: undefined, allPastStop: false });
});

describe("an account with no usable reading never looks emptiest", () => {
  it("an unread Max beside accounts at 60% does not take the next placement, nor more than its share", () => {
    const accounts = [
      candidate("a:unread", { windows: undefined }),
      candidate("a:d2", { windows: windows(60) }),
      candidate("a:d4", { windows: windows(60) }),
    ];
    const placed = placeMany("spread", accounts, 9);
    expect(placed[0]).not.toBe("a:unread");
    expect(placed.filter((id) => id === "a:unread").length).toBeLessThanOrEqual(3);
  });

  it("an unread Pro beside a Max at 60% takes nothing: it is assumed as full, and it is worth less", () => {
    const placed = placeMany(
      "spread",
      [candidate("a:pro", { profile: PRO, windows: undefined }), candidate("a:max", { windows: windows(60) })],
      9,
    );
    expect(placed).not.toContain("a:pro");
  });

  it("an unread account takes the stop point of the figure it is assumed at", () => {
    // Assumed as full as the fullest read account (80%): past a Pro-sized 75% stop, so it is out.
    const pro = candidate("a:pro", { profile: { ...PRO, weight: 1 }, windows: undefined });
    const max = candidate("a:max", { windows: windows(80) });
    expect(placeAccount({ strategy: "spread", candidates: [pro, max] }).profileId).toBe("a:max");
  });

  it("a stale reading counts as at least as full as the fullest fresh one, or its own last reading if higher", () => {
    const stale = candidate("a:stale", { windows: windows(10), fresh: false });
    const fresh = candidate("a:fresh", { windows: windows(50) });
    expect(placeAccount({ strategy: "spread", candidates: [stale, fresh] }).profileId).toBe("a:fresh");
    // Its own last reading, when higher, is what it is taken at: 95% is past the 90% stop.
    const staleFull = candidate("a:stale-full", { windows: windows(95), fresh: false });
    const freshLow = candidate("a:fresh-low", { windows: windows(85) });
    expect(placeAccount({ strategy: "spread", candidates: [staleFull, freshLow] }).profileId).toBe("a:fresh-low");
  });

  it("with no account read at all, spread goes by the order with the placement bump, never piling on one", () => {
    const placed = placeMany(
      "spread",
      [
        candidate("a:d2", { windows: undefined }),
        candidate("a:d4", { windows: undefined }),
        candidate("a:d1", { windows: undefined }),
      ],
      6,
    );
    expect(placed).toEqual(["a:d2", "a:d4", "a:d1", "a:d2", "a:d4", "a:d1"]);
  });
});

// D-1217 (Frank, 17 Dec 2026): a Max names no stop of its
// own, so the operator's stop applies (`auth.placement.stopPercentLeft`, 3% left by default), and room that resets
// soon is used first.
describe("the operator's stop", () => {
  const OPERATOR_MAX = { weight: 1, windows: ["5h", "Week"] } as const;
  const maxAt = (id: string, fiveHour: number, week = 0) =>
    candidate(id, { profile: OPERATOR_MAX, windows: windows(fiveHour, week) });

  it("by default lets a Max take sessions up to 97% used, and stops it at 97%", () => {
    expect(placeAccount({ strategy: "spread", candidates: [maxAt("a:x", 97), maxAt("a:y", 96)] })).toEqual({
      profileId: "a:y",
      allPastStop: false,
    });
    // A weekly window at 95% no longer keeps the account out (it did at the old 90%): beside an account past the stop it
    // still takes the session.
    expect(placeAccount({ strategy: "spread", candidates: [maxAt("a:week-95", 0, 95), maxAt("a:other", 97)] })).toEqual(
      { profileId: "a:week-95", allPastStop: false },
    );
    expect(placeAccount({ strategy: "spread", candidates: [maxAt("a:x", 97), maxAt("a:y", 98)] })).toEqual({
      profileId: "a:x",
      allPastStop: true,
    });
  });

  it("follows the operator's setting: 0 uses an account to its limit, 10 stops it at 90%", () => {
    const accounts = [maxAt("a:full", 99), maxAt("a:fuller", 100)];
    expect(placeAccount({ strategy: "spread", candidates: accounts, stopPercentLeft: 0 })).toEqual({
      profileId: "a:full",
      allPastStop: false,
    });
    expect(
      placeAccount({ strategy: "spread", candidates: [maxAt("a:x", 91), maxAt("a:y", 95)], stopPercentLeft: 10 }),
    ).toEqual({ profileId: "a:x", allPastStop: true });
  });

  it("takes the default for a setting out of bounds or not an integer", () => {
    for (const stopPercentLeft of [-1, 51, 2.5, Number.NaN]) {
      // At the default 3% left, 96% is open and 98% is not.
      expect(
        placeAccount({ strategy: "spread", candidates: [maxAt("a:x", 98), maxAt("a:y", 96)], stopPercentLeft }),
      ).toEqual({ profileId: "a:y", allPastStop: false });
    }
  });

  it("lets a stricter operator stop apply to a plan with its own stop: at 30% left a Pro stops at 70%", () => {
    const pro = candidate("a:pro", { profile: { ...PRO, weight: 1 }, windows: windows(72) });
    const max = maxAt("a:max", 75);
    // Under the default the Pro (72%, its own stop 75%) is open and has the most room.
    expect(placeAccount({ strategy: "spread", candidates: [pro, max] }).profileId).toBe("a:pro");
    // At 30% left both stop at 70%: the Pro is past it, and so is the Max.
    expect(placeAccount({ strategy: "spread", candidates: [pro, max], stopPercentLeft: 30 })).toEqual({
      profileId: "a:pro",
      allPastStop: true,
    });
    expect(isPastStopPoint(pro, 30)).toBe(true);
    expect(isPastStopPoint(pro)).toBe(false);
    // With room for the Max only, the Max takes it.
    const roomyMax = maxAt("a:max", 60);
    expect(placeAccount({ strategy: "spread", candidates: [pro, roomyMax], stopPercentLeft: 30 }).profileId).toBe(
      "a:max",
    );
  });

  it("keeps a provider's own earlier stop whatever the setting: a Pro still stops at 75%", () => {
    const pro = candidate("a:pro", { profile: { ...PRO, weight: 1 }, windows: windows(80) });
    const max = maxAt("a:max", 85);
    expect(placeAccount({ strategy: "spread", candidates: [pro, max], stopPercentLeft: 0 }).profileId).toBe("a:max");
  });
});

describe("room about to reset is used first", () => {
  const NOW = Date.UTC(2026, 11, 17, 11, 0, 0);
  const HOUR = 60 * 60 * 1000;
  const OPERATOR_MAX = { weight: 1, windows: ["5h", "Week"] } as const;
  function account(
    id: string,
    use: { fiveHour: number; week: number; weekResetsIn: number },
    over: Partial<PlacementCandidate> = {},
  ): PlacementCandidate {
    return candidate(id, {
      profile: OPERATOR_MAX,
      windows: [
        { label: "5h", usedPercent: use.fiveHour, resetAt: NOW + 2 * HOUR, accountWide: true },
        { label: "Week", usedPercent: use.week, resetAt: NOW + use.weekResetsIn, accountWide: true },
      ],
      ...over,
    });
  }

  it("sends the new session to D3 (91% of its week, resetting in 2 h), not D1 (60%, resetting in 4 days)", () => {
    const d1 = account("a:d1", { fiveHour: 10, week: 60, weekResetsIn: 4 * 24 * HOUR });
    const d3 = account("a:d3", { fiveHour: 40, week: 91, weekResetsIn: 2 * HOUR });
    expect(placeAccount({ strategy: "spread", candidates: [d1, d3], now: NOW })).toEqual({
      profileId: "a:d3",
      allPastStop: false,
    });
  });

  it("leaves room the account would use before its reset anyway to the score: 9% left 17 h out does not jump ahead", () => {
    // Expected use before the reset: 2% an hour for 17 h is 34%, more than the 9% left, so the room is not about to
    // expire and the account with the most room (D1) wins.
    const d1 = account("a:d1", { fiveHour: 10, week: 60, weekResetsIn: 4 * 24 * HOUR });
    const d3 = account("a:d3", { fiveHour: 40, week: 91, weekResetsIn: 17 * HOUR });
    expect(placeAccount({ strategy: "spread", candidates: [d1, d3], now: NOW }).profileId).toBe("a:d1");
  });

  it("prefers an account within a day whose room exceeds its expected use, and not one whose room falls short", () => {
    const roomy = account("a:roomy", { fiveHour: 10, week: 60, weekResetsIn: 4 * 24 * HOUR });
    // 20% left, 5 h out: a weight-1 account is expected to use 10%, so 10% would expire unused.
    const spare = account("a:spare", { fiveHour: 10, week: 80, weekResetsIn: 5 * HOUR });
    expect(placeAccount({ strategy: "spread", candidates: [roomy, spare], now: NOW }).profileId).toBe("a:spare");
    // The same 20% 11 h out: 22% expected, nothing would expire, so the most room wins.
    const short = account("a:short", { fiveHour: 10, week: 80, weekResetsIn: 11 * HOUR });
    expect(placeAccount({ strategy: "spread", candidates: [roomy, short], now: NOW }).profileId).toBe("a:roomy");
  });

  it("scales the expected use by the plan's weight: a Max 5x burns its week four times as fast", () => {
    const roomy = account("a:roomy", { fiveHour: 10, week: 60, weekResetsIn: 4 * 24 * HOUR });
    // 20% left, 5 h out: a quarter-weight plan is expected to use 8% an hour, 40% in all, so nothing would expire.
    const small = account(
      "a:max5x",
      { fiveHour: 10, week: 80, weekResetsIn: 5 * HOUR },
      { profile: { weight: 0.25, windows: ["5h", "Week"] } },
    );
    expect(placeAccount({ strategy: "spread", candidates: [roomy, small], now: NOW }).profileId).toBe("a:roomy");
  });

  it("counts a week only within a day of its reset: at 25 h the most room wins again", () => {
    const d1 = account("a:d1", { fiveHour: 10, week: 60, weekResetsIn: 4 * 24 * HOUR });
    const d3 = account("a:d3", { fiveHour: 40, week: 91, weekResetsIn: 25 * HOUR });
    expect(placeAccount({ strategy: "spread", candidates: [d1, d3], now: NOW }).profileId).toBe("a:d1");
  });

  it("never counts the primary window's reset, which comes within hours on every account", () => {
    // Both 5h windows reset in 2 h (the fixture); neither week does soon, so the most room wins.
    const a = account("a:a", { fiveHour: 50, week: 10, weekResetsIn: 5 * 24 * HOUR });
    const b = account("a:b", { fiveHour: 20, week: 10, weekResetsIn: 5 * 24 * HOUR });
    expect(placeAccount({ strategy: "spread", candidates: [a, b], now: NOW }).profileId).toBe("a:b");
  });

  it("skips an account about to reset once it is past the stop", () => {
    const d1 = account("a:d1", { fiveHour: 10, week: 60, weekResetsIn: 4 * 24 * HOUR });
    const d3 = account("a:d3", { fiveHour: 10, week: 98, weekResetsIn: 17 * HOUR });
    expect(placeAccount({ strategy: "spread", candidates: [d1, d3], now: NOW }).profileId).toBe("a:d1");
  });

  it("spreads among accounts that reset soon by their room and recent placements", () => {
    const d1 = account("a:d1", { fiveHour: 0, week: 10, weekResetsIn: 4 * 24 * HOUR });
    const d2 = account("a:d2", { fiveHour: 30, week: 80, weekResetsIn: 5 * HOUR });
    const d3 = account("a:d3", { fiveHour: 20, week: 70, weekResetsIn: 3 * HOUR });
    expect(placeAccount({ strategy: "spread", candidates: [d1, d2, d3], now: NOW }).profileId).toBe("a:d3");
    const d3Busy = { ...d3, recentPlacements: 3 };
    expect(placeAccount({ strategy: "spread", candidates: [d1, d2, d3Busy], now: NOW }).profileId).toBe("a:d2");
  });

  it("never lets a stale or unread account jump ahead on its reset (Otto's ruling on #198)", () => {
    // D1 has more room; the stale account's 50% left, 5 h out, would put it first if its reading counted.
    const d1 = account("a:d1", { fiveHour: 10, week: 30, weekResetsIn: 4 * 24 * HOUR });
    const stale = account("a:stale", { fiveHour: 0, week: 50, weekResetsIn: 5 * HOUR }, { fresh: false });
    expect(placeAccount({ strategy: "spread", candidates: [d1, stale], now: NOW }).profileId).toBe("a:d1");
  });

  it("never lets a plan its provider stops early (a Pro) jump ahead on its reset", () => {
    const d1 = account("a:d1", { fiveHour: 10, week: 30, weekResetsIn: 4 * 24 * HOUR });
    const pro = account(
      "a:pro",
      { fiveHour: 20, week: 50, weekResetsIn: 5 * HOUR },
      { profile: { ...PRO, weight: 1 } },
    );
    expect(placeAccount({ strategy: "spread", candidates: [d1, pro], now: NOW }).profileId).toBe("a:d1");
  });

  it("leaves fill alone: the first in order takes the session", () => {
    const d1 = account("a:d1", { fiveHour: 10, week: 60, weekResetsIn: 4 * 24 * HOUR });
    const d3 = account("a:d3", { fiveHour: 40, week: 91, weekResetsIn: 17 * HOUR });
    expect(placeAccount({ strategy: "fill", candidates: [d1, d3], now: NOW }).profileId).toBe("a:d1");
  });
});

describe("isPastStopPoint (part 6's quiet-session move) follows the operator's stop", () => {
  const OPERATOR_MAX = { weight: 1, windows: ["5h", "Week"] } as const;
  it("is not past it at 95% by default, and is at 97%; at a 10% setting 91% is past it", () => {
    expect(isPastStopPoint(candidate("a:x", { profile: OPERATOR_MAX, windows: windows(95) }))).toBe(false);
    expect(isPastStopPoint(candidate("a:x", { profile: OPERATOR_MAX, windows: windows(0, 97) }))).toBe(true);
    expect(isPastStopPoint(candidate("a:x", { profile: OPERATOR_MAX, windows: windows(91) }), 10)).toBe(true);
    expect(isPastStopPoint(candidate("a:x", { profile: OPERATOR_MAX, windows: windows(99) }), 0)).toBe(false);
  });

  it("keeps a Pro's 75% stop", () => {
    expect(isPastStopPoint(candidate("a:pro", { profile: PRO, windows: windows(80) }), 0)).toBe(true);
  });
});

// 18 Dec 2026 on mai: spread scored only the 5-hour window, so D1 (93% of its week used, reset 66 h away) kept taking
// coders' sessions until it hit its limit four hours later, while D3 had 98% of its week left. Spread now scores the
// scarcer of the two windows (D-1217: the account with the most room).
describe("spread scores the scarcer window", () => {
  const NOW = Date.UTC(2026, 11, 18, 11, 13, 0);
  const HOUR = 60 * 60 * 1000;
  const MAX20 = { weight: 1, windows: ["5h", "Week"] } as const;
  function account(id: string, fiveHour: number, week: number, weekResetsIn: number): PlacementCandidate {
    return candidate(id, {
      profile: MAX20,
      windows: [
        { label: "5h", usedPercent: fiveHour, resetAt: NOW + 3 * HOUR, accountWide: true },
        { label: "Week", usedPercent: week, resetAt: NOW + weekResetsIn, accountWide: true },
      ],
    });
  }
  const today = () => [
    account("a:a5-d3", 30, 2, 160 * HOUR),
    account("a:a4-d1", 5, 93, 66 * HOUR),
    account("a:a7-d4", 20, 82, 68 * HOUR),
    account("a:a3-d2", 10, 96, 68 * HOUR),
  ];

  it("sends today's sessions to D3 (2% of its week) and not to D1 (93%), though D1's 5-hour window is emptier", () => {
    expect(placeAccount({ strategy: "spread", candidates: today(), stopPercentLeft: 0, now: NOW })).toEqual({
      profileId: "a:a5-d3",
      allPastStop: false,
    });
    const placed = placeMany("spread", today(), 8);
    expect(placed.filter((id) => id === "a:a4-d1" || id === "a:a3-d2")).toEqual([]);
  });

  it("keeps the stop where it was: at the operator's 0% left, D1 at 99% of its week is open, at 100% it is not", () => {
    const d1 = account("a:d1", 0, 99, 66 * HOUR);
    const full = account("a:full", 0, 100, 66 * HOUR);
    expect(placeAccount({ strategy: "spread", candidates: [full, d1], stopPercentLeft: 0, now: NOW })).toEqual({
      profileId: "a:d1",
      allPastStop: false,
    });
    expect(isPastStopPoint(full, 0)).toBe(true);
    expect(isPastStopPoint(d1, 0)).toBe(false);
  });

  it("still weighs the plan: a Pro with 98% of its week left is fuller than a Max with 70% left", () => {
    const pro = candidate("a:pro", { profile: PRO, windows: windows(0, 2) });
    const max = candidate("a:max", { profile: { weight: 1, windows: ["5h", "Week"] }, windows: windows(0, 30) });
    expect(placeAccount({ strategy: "spread", candidates: [pro, max] }).profileId).toBe("a:max");
  });
});

describe("why the placer chose, for the placement log", () => {
  const NOW = Date.UTC(2026, 11, 18, 11, 13, 0);
  const HOUR = 60 * 60 * 1000;
  const MAX20 = { weight: 1, windows: ["5h", "Week"] } as const;
  function explained(params: Parameters<typeof placeAccount>[0]): PlacementWhy {
    let why: PlacementWhy | undefined;
    placeAccount({ ...params, explain: (next) => (why = next) });
    if (!why) {
      throw new Error("not explained");
    }
    return why;
  }

  it("names the deciding rule: most room, the operator's order on a tie, reset-soon, every account past its stop", () => {
    expect(
      explained({
        strategy: "spread",
        candidates: [candidate("a:x", { windows: windows(40) }), candidate("a:y", { windows: windows(20) })],
      }).reason,
    ).toBe("most-room");
    expect(
      explained({
        strategy: "spread",
        candidates: [candidate("a:x", { windows: windows(30) }), candidate("a:y", { windows: windows(30) })],
      }).reason,
    ).toBe("order");
    const soon = candidate("a:soon", {
      profile: MAX20,
      windows: [
        { label: "5h", usedPercent: 50, accountWide: true },
        { label: "Week", usedPercent: 70, resetAt: NOW + 3 * HOUR, accountWide: true },
      ],
    });
    expect(
      explained({ strategy: "spread", candidates: [candidate("a:x", { windows: windows(10) }), soon], now: NOW })
        .reason,
    ).toBe("reset-soon");
    expect(explained({ strategy: "spread", candidates: [candidate("a:x", { windows: windows(95) })] }).reason).toBe(
      "all-past-stop",
    );
    expect(explained({ strategy: "fill", candidates: [candidate("a:x")] }).reason).toBe("fill");
  });

  it("writes the candidates by score, with windows, resets and flags, on one key=value line", () => {
    const why = explained({
      strategy: "spread",
      now: NOW,
      stopPercentLeft: 0,
      candidates: [
        candidate("anthropic:via:cliproxy:a4", {
          profile: MAX20,
          windows: [
            { label: "5h", usedPercent: 5, accountWide: true },
            { label: "Week", usedPercent: 93, resetAt: Date.UTC(2026, 11, 21, 7, 0, 0), accountWide: true },
          ],
          recentPlacements: 1,
        }),
        candidate("anthropic:via:cliproxy:a5", { profile: MAX20, windows: windows(30, 2) }),
        // Unread: weighed as full as the fullest fresh reading (the group account's 100%), so past the stop too.
        candidate("x:stale", { profile: MAX20, windows: windows(0, 0), fresh: false }),
        candidate("x:group", {
          profile: DEFAULT_PLACEMENT_PROFILE,
          windows: [{ label: "Claude and GPT models (pro)", usedPercent: 100, accountWide: true }],
        }),
      ],
    });
    expect(formatPlacementWhy(why)).toBe(
      "reason=most-room candidates=" +
        "anthropic:via:cliproxy:a5(score=30,5h=30%,Week=2%);" +
        "anthropic:via:cliproxy:a4(score=98,5h=5%,Week=93%@2026-12-21T07:00Z);" +
        "x:stale(score=100,5h=100%,Week=0%,stale,stop);" +
        "x:group(score=100,Claude_and_GPT_models_pro_=100%,stop)",
    );
  });
});

// Review of the scarcer-window change: every rule that read the primary window alone, or a window by its position,
// had to follow the score.
describe("unread accounts, later windows and the log, under the scarcer-window score", () => {
  const NOW = Date.UTC(2026, 11, 18, 11, 13, 0);
  const HOUR = 60 * 60 * 1000;
  const MAX20 = { weight: 1, windows: ["5h", "Week"] } as const;
  const PRO75 = { weight: 0.05, stopNewAt: 75, windows: ["5h", "Week"] } as const;
  function read(fiveHour: number, week: number, weekResetsIn = 100 * HOUR): UsageWindow[] {
    return [
      { label: "5h", usedPercent: fiveHour, resetAt: NOW + 2 * HOUR, accountWide: true },
      { label: "Week", usedPercent: week, resetAt: NOW + weekResetsIn, accountWide: true },
    ];
  }
  function why(params: Parameters<typeof placeAccount>[0]): { placed?: string; why: PlacementWhy } {
    let told: PlacementWhy | undefined;
    const placed = placeAccount({ ...params, explain: (next) => (told = next) }).profileId;
    if (!told) {
      throw new Error("not explained");
    }
    return { ...(placed ? { placed } : {}), why: told };
  }

  it("takes an unread Max as full as the fullest fresh week, so it never looks emptiest beside accounts near their wall", () => {
    const candidates = [
      candidate("a:d1", { profile: MAX20, windows: read(20, 93) }),
      candidate("a:d4", { profile: MAX20, windows: read(20, 82) }),
      candidate("a:unread", { profile: MAX20, windows: undefined }),
    ];
    expect(placeAccount({ strategy: "spread", candidates, now: NOW }).profileId).toBe("a:d4");
  });

  it("keeps an unread Pro out beside a fresh Max with an empty 5-hour window and 90% of its week used", () => {
    const candidates = [
      candidate("a:max", { profile: MAX20, windows: read(0, 90) }),
      candidate("a:pro", { profile: PRO75, windows: undefined }),
    ];
    expect(placeAccount({ strategy: "spread", candidates, now: NOW }).profileId).toBe("a:max");
  });

  it("puts an unread account past the stop when every fresh one is past it on its week alone", () => {
    const candidates = [
      candidate("a:x", { profile: MAX20, windows: read(5, 98) }),
      candidate("a:y", { profile: MAX20, windows: read(5, 99) }),
      candidate("a:unread", { profile: MAX20, windows: undefined }),
    ];
    expect(placeAccount({ strategy: "spread", candidates, now: NOW })).toEqual({
      profileId: "a:x",
      allPastStop: true,
    });
  });

  it("lets an account read with its week alone jump ahead on its reset, matched by the window's label", () => {
    const weekOnly = candidate("a:week-only", {
      profile: MAX20,
      windows: [{ label: "Week", usedPercent: 70, resetAt: NOW + 3 * HOUR, accountWide: true }],
    });
    const roomy = candidate("a:roomy", { profile: MAX20, windows: read(10, 30) });
    const told = why({ strategy: "spread", candidates: [roomy, weekOnly], now: NOW });
    expect(told).toMatchObject({ placed: "a:week-only", why: { reason: "reset-soon" } });
  });

  it("never takes a 5-hour window as a later one when a provider names no windows (multi-group meters)", () => {
    const groups = candidate("x:groups", {
      profile: DEFAULT_PLACEMENT_PROFILE,
      windows: [
        { label: "Gemini Models · Week", usedPercent: 60, resetAt: NOW + 90 * HOUR },
        { label: "Gemini Models · 5h", usedPercent: 40, resetAt: NOW + HOUR },
        { label: "Claude and GPT models · 5h", usedPercent: 30, resetAt: NOW + HOUR },
      ],
    });
    const roomy = candidate("x:roomy", { profile: DEFAULT_PLACEMENT_PROFILE, windows: windows(20) });
    const told = why({ strategy: "spread", candidates: [roomy, groups], now: NOW });
    expect(told).toMatchObject({ placed: "x:roomy", why: { reason: "most-room" } });
  });

  it("counts recent placements against reset-soon room, so a burst in the meter's lag does not pile onto one account", () => {
    // 20% left, 5 h out: 10% expected. One unseen placement (5%) leaves 15% > 10%; two leave 10%, nothing to spare.
    const soon = (recentPlacements: number) =>
      candidate("a:soon", { profile: MAX20, windows: read(10, 80, 5 * HOUR), recentPlacements });
    const roomy = candidate("a:roomy", { profile: MAX20, windows: read(10, 30) });
    expect(placeAccount({ strategy: "spread", candidates: [roomy, soon(1)], now: NOW }).profileId).toBe("a:soon");
    expect(placeAccount({ strategy: "spread", candidates: [roomy, soon(2)], now: NOW }).profileId).toBe("a:roomy");
  });

  it("writes no reset for a reset time that is not a finite date, and never throws", () => {
    for (const resetAt of [Number.NaN, Number.POSITIVE_INFINITY, 9e15]) {
      const odd = candidate("a:odd", {
        profile: MAX20,
        windows: [
          { label: "5h", usedPercent: 10, resetAt, accountWide: true },
          { label: "Week", usedPercent: 20, resetAt, accountWide: true },
        ],
      });
      const told = why({ strategy: "spread", candidates: [odd], now: NOW });
      expect(told.placed).toBe("a:odd");
      expect(formatPlacementWhy(told.why)).toBe("reason=most-room candidates=a:odd(score=20,5h=10%,Week=20%)");
    }
  });

  it("keeps the placement when explaining it fails", () => {
    const placement = placeAccount({
      strategy: "spread",
      candidates: [candidate("a:x", { windows: windows(10) })],
      explain: () => {
        throw new Error("log sink down");
      },
    });
    expect(placement).toEqual({ profileId: "a:x", allPastStop: false });
  });

  it("caps the logged candidates at the lowest scores, always keeps the chosen one, and counts the rest", () => {
    const many = Array.from({ length: 8 }, (_, i) =>
      candidate(`a:${i}`, { profile: MAX20, windows: read(10, 10 + i * 5) }),
    );
    // The fullest account is the one about to reset with room to spare: chosen, though it scores worst.
    const chosen = candidate("a:soon", { profile: MAX20, windows: read(10, 80, 3 * HOUR) });
    const told = why({ strategy: "spread", candidates: [...many, chosen], now: NOW });
    expect(told.placed).toBe("a:soon");
    const line = formatPlacementWhy(told.why);
    expect(line.match(/a:[0-9a-z]+\(/g)).toEqual(["a:0(", "a:1(", "a:2(", "a:3(", "a:4(", "a:soon("]);
    expect(line.endsWith(" more=3")).toBe(true);
    expect(PLACEMENT_LOG_CANDIDATES).toBe(6);
  });
});

describe("isPastPlanOwnStop (provider-declared early stop)", () => {
  const OPERATOR_MAX = { weight: 1, windows: ["5h", "Week"] } as const;

  it("is true only for plans with a provider stopNewAt on a fresh reading at or past that stop", () => {
    expect(isPastPlanOwnStop(candidate("a:pro", { profile: PRO, windows: windows(74, 74) }))).toBe(false);
    expect(isPastPlanOwnStop(candidate("a:pro", { profile: PRO, windows: windows(75, 20) }), 0)).toBe(true);
    expect(isPastPlanOwnStop(candidate("a:pro", { profile: PRO, windows: windows(10, 80) }), 0)).toBe(true);
    // Stricter operator stop (30% left -> 70% used) also applies to early-stop plans.
    expect(isPastPlanOwnStop(candidate("a:pro", { profile: PRO, windows: windows(10, 72) }), 30)).toBe(true);
  });

  it("is always false for plans without a provider stopNewAt (such as Max) and for stale or unread meters", () => {
    expect(isPastPlanOwnStop(candidate("a:max", { profile: OPERATOR_MAX, windows: windows(98, 99) }))).toBe(false);
    expect(isPastPlanOwnStop(candidate("a:pro", { profile: PRO, windows: windows(85), fresh: false }))).toBe(false);
    expect(isPastPlanOwnStop(candidate("a:pro", { profile: PRO, windows: undefined }))).toBe(false);
  });
});
