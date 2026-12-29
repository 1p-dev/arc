import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatAge } from "@/components/session-helpers";
import { formatRelative } from "@/lib/automations";
import { relativeTime, relativeToNow, timeAgo } from "@/lib/relativeTime";

const NOW = new Date("2026-06-10T12:00:00Z").getTime();
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

beforeEach(() => void vi.useFakeTimers({ now: NOW }));
afterEach(() => void vi.useRealTimers());

describe("how long ago, in its short form", () => {
  it.each([
    [0, "just now"],
    [44 * SECOND, "just now"],
    [45 * SECOND, "just now"],
    [59 * SECOND + 999, "just now"],
    [MINUTE, "1m ago"],
    [59 * MINUTE + 59 * SECOND, "59m ago"],
    [HOUR, "1h ago"],
    [23 * HOUR + 59 * MINUTE, "23h ago"],
    [DAY, "1d ago"],
    [40 * DAY, "40d ago"],
    // A clock out of step.
    [-5 * MINUTE, "just now"],
  ])("says %i ms as %s, the same by every way in", (elapsed, words) => {
    const at = NOW - elapsed;
    expect(timeAgo(elapsed)).toBe(words);
    expect(relativeTime(at)).toBe(words);
    expect(relativeTime(new Date(at).toISOString())).toBe(words);
    expect(formatRelative(at, NOW)).toBe(words);
    expect(formatAge(elapsed)).toBe(words);
  });

  it("says nothing for no time, and for one that can't be read", () => {
    for (const none of [null, undefined, "", "not a time"]) {
      expect(relativeTime(none)).toBe("");
    }
    expect(formatRelative(Number.NaN, NOW)).toBe("");
  });

  it.each([
    [59 * SECOND, "in 59s"],
    [MINUTE, "in 1m"],
    [3 * HOUR, "in 3h"],
    [2 * DAY, "in 2d"],
    [0, "just now"],
    [-5 * MINUTE, "5m ago"],
  ])("says a time %i ms ahead as %s, where it can be either side of now", (ahead, words) => {
    expect(relativeToNow(NOW + ahead)).toBe(words);
  });

  it("shows a dash where such a time is missing", () => {
    expect(relativeToNow(null)).toBe("—");
    expect(relativeToNow(undefined)).toBe("—");
  });
});
