import { describe, expect, it } from "vitest";
import type { UsageWindow } from "../../infra/provider-usage.types.js";
import { DEFAULT_PLACEMENT_PROFILE, placeAccount, type PlacementCandidate } from "./placer.js";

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
