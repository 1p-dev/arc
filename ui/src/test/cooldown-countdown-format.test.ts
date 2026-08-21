/**
 * The cooldown tag's countdown. Operator: "i'd prefer to see hours (when it's
 * under a day) ... or at a day", then "show days AND hours", never a bare "1d".
 *
 * A weekly limit rounded to "1d" is the least useful form a countdown can take:
 * it is exactly where the number stops telling you whether to wait or go and do
 * something else, and it then reads "1d" for twenty-three more hours.
 */

import { describe, expect, it } from "vitest";

import { formatCooldownRemaining } from "@/components/settings/ProvidersSection";

const NOW = 1_700_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** `until` this far ahead of a fixed `now`, so no test depends on the clock. */
function inFuture(ms: number): number {
  return NOW + ms;
}

describe("formatCooldownRemaining", () => {
  it("shows days AND hours above a day", () => {
    expect(formatCooldownRemaining(inFuture(26 * HOUR), NOW)).toBe("1d 2h");
  });

  it("shows hours under a day", () => {
    expect(formatCooldownRemaining(inFuture(23 * HOUR), NOW)).toBe("23h");
  });

  it("shows hours and minutes at the bottom of the hour range", () => {
    expect(formatCooldownRemaining(inFuture(90 * MIN), NOW)).toBe("1h 30m");
  });

  it("shows bare minutes under an hour", () => {
    expect(formatCooldownRemaining(inFuture(9 * MIN), NOW)).toBe("9m");
  });

  // The boundary the operator was looking at. 24h exactly is the one moment a
  // bare "1d" is honest, and it is still the least useful thing to say.
  it("says 1d only when there are no hours left over", () => {
    expect(formatCooldownRemaining(inFuture(DAY), NOW)).toBe("1d 0h");
    expect(formatCooldownRemaining(inFuture(DAY + HOUR), NOW)).toBe("1d 1h");
  });

  // A weekly limit: the case that produced the complaint.
  // Beyond two days the hours stop earning their place -- operator's rule.
  it("collapses to days once it is more than two days out", () => {
    expect(formatCooldownRemaining(inFuture(6 * DAY + 5 * HOUR), NOW)).toBe("6d");
    expect(formatCooldownRemaining(inFuture(47 * HOUR), NOW)).toBe("1d 23h");
  });

  it("says expiring rather than a negative countdown", () => {
    expect(formatCooldownRemaining(NOW - 1, NOW)).toBe("expiring");
  });
});
