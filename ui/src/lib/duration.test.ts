/**
 * The one duration humaniser, replacing four copies that disagreed.
 *
 * Everything here is a pure function of (instant, now), so nothing mocks the
 * clock and nothing depends on the machine's timezone -- which is the point of
 * taking `now` as an argument rather than reading it. The one function that IS
 * timezone-dependent by design (the local hover title) is tested under a fixed
 * TZ set by the runner.
 */

import { describe, expect, it } from "vitest";

import {
  describeInstant,
  formatDurationSpan,
  formatExactInstant,
  formatLocalDayTime,
  formatLocalInstant,
  formatRelativeInstant,
  formatTimeSince,
  formatTimeUntil,
} from "@/lib/duration";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = 1_700_000_000_000;

describe("countdowns", () => {
  // The operator's case: a weekly limit that read "1d" for twenty-three hours.
  // Precision decays with distance, because usefulness does. Under two days the
  // hours change what you do; past that they are decoration on a number nobody
  // will sit out. Operator: "'5d 19h' ... is a bit silly, that should just say
  // 5d - this is for anything below 2d."
  it("keeps hours inside two days and drops them beyond", () => {
    expect(formatDurationSpan(32 * HOUR, "countdown")).toBe("1d 8h");
    expect(formatDurationSpan(47 * HOUR, "countdown")).toBe("1d 23h");
    expect(formatDurationSpan(48 * HOUR, "countdown")).toBe("2d");
    expect(formatDurationSpan(5 * DAY + 19 * HOUR, "countdown")).toBe("5d");
  });

  // "1d 0h", not "1d": inside the band the second unit stays even at zero, so
  // the label's shape does not flicker as the hours tick through the boundary.
  it("keeps the shape steady across the day boundary", () => {
    expect(formatDurationSpan(DAY, "countdown")).toBe("1d 0h");
    expect(formatDurationSpan(DAY + 13 * MIN, "countdown")).toBe("1d 0h");
    expect(formatDurationSpan(DAY + HOUR, "countdown")).toBe("1d 1h");
  });

  it("shows hours, then hours and minutes, then minutes", () => {
    expect(formatDurationSpan(23 * HOUR, "countdown")).toBe("23h");
    expect(formatDurationSpan(90 * MIN, "countdown")).toBe("1h 30m");
    expect(formatDurationSpan(9 * MIN, "countdown")).toBe("9m");
  });

  // Rounding decided once: a countdown rounds UP, so a live cooldown never
  // reads "0m" while it is still running.
  // Rounds UP, so the label means "no more than this". The case that settles
  // it: a nine-minute cooldown. Flooring, it reads "8m" at any measurable
  // moment after it starts -- a meter that can never show the value it was
  // configured with, understating the wait by up to fifty-nine seconds.
  it("rounds up, so a nine-minute wait can actually say nine minutes", () => {
    expect(formatDurationSpan(9 * 60_000 - 3, "countdown")).toBe("9m");
    expect(formatDurationSpan(30_000, "countdown")).toBe("1m");
    expect(formatDurationSpan(61_000, "countdown")).toBe("2m");
    // The price: 3m05s reads "4m". "Up to 4 minutes" is true, and overstating
    // a wait costs patience where understating sends someone back early.
    expect(formatDurationSpan(185_000, "countdown")).toBe("4m");
  });

  it("returns empty once it has passed, leaving the wording to the caller", () => {
    expect(formatDurationSpan(0, "countdown")).toBe("");
    expect(formatTimeUntil(NOW - 1, NOW)).toBe("");
  });
});

describe("elapsed times stay coarse", () => {
  // Nobody acts on the hours in "Updated 3d ago", so a second unit is noise.
  it("gives one unit above a day", () => {
    expect(formatDurationSpan(5 * DAY + 3 * HOUR, "elapsed")).toBe("5d");
    expect(formatDurationSpan(26 * HOUR, "elapsed")).toBe("1d");
  });

  it("gives one unit inside a day", () => {
    expect(formatDurationSpan(90 * MIN, "elapsed")).toBe("1h");
    expect(formatDurationSpan(45_000, "elapsed")).toBe("45s");
  });

  // ...and rounds DOWN, so something 90 seconds old is "1m ago", not "2m ago".
  it("rounds a part-minute down", () => {
    expect(formatDurationSpan(90_000, "elapsed")).toBe("1m");
  });
});

describe("the same span rendered by purpose", () => {
  // The pairing is the test. A change that makes one style precise must not
  // silently make the other precise too -- which is how the four copies drifted.
  it("renders 26h differently for a countdown and an elapsed time", () => {
    expect(formatDurationSpan(26 * HOUR, "countdown")).toBe("1d 2h");
    expect(formatDurationSpan(26 * HOUR, "elapsed")).toBe("1d");
  });
});

describe("instants, not spans", () => {
  it("is a pure function of instant and now, in either direction", () => {
    expect(formatTimeUntil(NOW + 3 * HOUR, NOW)).toBe("3h");
    expect(formatTimeSince(NOW - 3 * HOUR, NOW)).toBe("3h");
  });

  // The wire carries UTC; two viewers in different zones must read the same
  // remaining time from the same instant. Nothing here depends on TZ.
  it("gives the same countdown regardless of the viewer's timezone", () => {
    const instant = NOW + 5 * HOUR;
    expect(formatTimeUntil(instant, NOW)).toBe("5h");
    // Same numbers half a world away: the pair is absolute.
    expect(formatTimeUntil(instant + 12 * HOUR, NOW + 12 * HOUR)).toBe("5h");
  });
});

describe("the local hover title", () => {
  // Operator: "I guess on hover they could show the times in local time also."
  // This one IS timezone-dependent on purpose -- it answers "when", in the
  // reader's own clock -- so it is pinned under the runner's fixed TZ.
  // Asserted by CONTENT, not by shape. `toLocaleDateString` orders and
  // punctuates by locale -- "Sat, 14 Nov" here, "Sat, Nov 14" there -- so a
  // regex pinning the order would pass on the runner and fail on someone's
  // machine, which is a test failing for a reason that is not a defect.
  it("renders the absolute instant with a weekday, a date, a time and a zone", () => {
    const title = formatLocalInstant(NOW);
    const date = new Date(NOW);

    expect(title).toContain(
      date.toLocaleDateString(undefined, { weekday: "short" }).replace(/[,\s]*$/, ""),
    );
    expect(title).toContain(String(date.getDate()));
    expect(title).toMatch(/\d{1,2}:\d{2}/);
    // The zone travels with it, so a screenshot pasted into a thread is not
    // ambiguous about whose afternoon it was.
    expect(title.replace(/.*\d{1,2}:\d{2}\s*/, "").trim().length).toBeGreaterThan(0);
  });

  it("pairs a label with its title so a meter cannot show one and forget the other", () => {
    const described = describeInstant(NOW + 2 * HOUR, NOW, "countdown");
    expect(described.label).toBe("2h");
    expect(described.title).toBe(formatLocalInstant(NOW + 2 * HOUR));
  });
});

describe("formatLocalDayTime", () => {
  it("is the weekday and the clock time, in the viewer's locale, with no date or zone", () => {
    const label = formatLocalDayTime(NOW);
    const date = new Date(NOW);
    expect(label).toContain(date.toLocaleDateString(undefined, { weekday: "short" }));
    expect(label).toMatch(/\d{1,2}:\d{2}/);
    expect(label).toBe(
      `${date.toLocaleDateString(undefined, { weekday: "short" })} ${date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`,
    );
    // Shorter than the hover title, which keeps the date and the zone.
    expect(label.length).toBeLessThan(formatLocalInstant(NOW).length);
  });
});

// Operator, 2026-11-15, on the Vault's Activity: "human readable time". Built
// from the viewer's own calendar (local Date fields), so the day words hold in
// any zone the runner sets.
describe("formatRelativeInstant", () => {
  const now = new Date(2026, 10, 15, 19, 30, 0).getTime();
  const at = (day: number, hours: number, minutes: number) => new Date(2026, 10, day, hours, minutes, 8).getTime();
  const clock = (instant: number) => new Date(instant).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

  it("says minutes and hours while it is recent", () => {
    expect(formatRelativeInstant(now - 20_000, now)).toBe("Just now");
    expect(formatRelativeInstant(now - MIN, now)).toBe("1 minute ago");
    expect(formatRelativeInstant(now - 2 * MIN - 5_000, now)).toBe("2 minutes ago");
    expect(formatRelativeInstant(now - 3 * HOUR, now)).toBe("3 hours ago");
  });

  it("names yesterday and the last week's days with the clock time", () => {
    const yesterday = at(14, 19, 8);
    expect(formatRelativeInstant(yesterday, now)).toBe(`Yesterday at ${clock(yesterday)}`);
    const tuesday = at(10, 9, 5);
    expect(formatRelativeInstant(tuesday, now)).toBe(
      `${new Date(tuesday).toLocaleDateString(undefined, { weekday: "long" })} at ${clock(tuesday)}`,
    );
  });

  it("gives older instants a date, and the year once it is not this one", () => {
    const november = at(3, 8, 0);
    expect(formatRelativeInstant(november, now)).toBe(
      `${new Date(november).toLocaleDateString(undefined, { day: "numeric", month: "short" })} at ${clock(november)}`,
    );
    const lastYear = new Date(2025, 10, 3, 8, 0).getTime();
    expect(formatRelativeInstant(lastYear, now)).toBe(
      new Date(lastYear).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }),
    );
  });

  it("reads a later instant forwards, lowercasing only its own words mid-sentence", () => {
    expect(formatRelativeInstant(now + 5 * MIN, now)).toBe("In 5 minutes");
    const tomorrow = at(16, 10, 0);
    expect(formatRelativeInstant(tomorrow, now)).toBe(`Tomorrow at ${clock(tomorrow)}`);
    expect(formatRelativeInstant(tomorrow, now, { midSentence: true })).toBe(`tomorrow at ${clock(tomorrow)}`);
    const friday = at(20, 10, 0);
    expect(formatRelativeInstant(friday, now, { midSentence: true })).toMatch(/^[A-Z]/);
  });

  it("keeps the exact instant to the second for the tooltip", () => {
    const instant = at(15, 19, 8);
    expect(formatExactInstant(instant)).toBe(new Date(instant).toLocaleString(undefined, { dateStyle: "full", timeStyle: "long" }));
    expect(formatExactInstant(instant)).toMatch(/19:08:08|7:08:08/);
  });
});
