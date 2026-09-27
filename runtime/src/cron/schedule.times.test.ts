import { beforeEach, describe, expect, it } from "vitest";
import {
  clearCronScheduleCacheForTest,
  computeNextRunAtMs,
  computePreviousRunAtMs,
  isWallClockSchedule,
  resolveCronTimezone,
} from "./schedule.js";
import type { CronTimesSchedule } from "./times.js";

/**
 * A `times` schedule runs at the earliest upcoming time on its list, on an
 * allowed weekday, in its timezone, and exactly once a day per time across a
 * DST change.
 */

const at = (iso: string) => Date.parse(iso);

/** The next `count` runs from `fromIso`, each computed from the one before. */
function runsFrom(schedule: CronTimesSchedule, fromIso: string, count: number): string[] {
  const runs: string[] = [];
  let cursor = at(fromIso);
  for (let index = 0; index < count; index += 1) {
    const next = computeNextRunAtMs(schedule, cursor);
    if (next === undefined) {
      break;
    }
    runs.push(new Date(next).toISOString());
    cursor = next;
  }
  return runs;
}

describe("computeNextRunAtMs for a times schedule", () => {
  beforeEach(() => {
    clearCronScheduleCacheForTest();
  });

  const twiceDaily: CronTimesSchedule = { kind: "times", times: ["08:00", "17:30"], tz: "UTC" };

  it("picks the earliest upcoming time of the day", () => {
    expect(computeNextRunAtMs(twiceDaily, at("2026-09-28T07:59:00Z"))).toBe(at("2026-09-28T08:00:00Z"));
    expect(computeNextRunAtMs(twiceDaily, at("2026-09-28T09:00:00Z"))).toBe(at("2026-09-28T17:30:00Z"));
  });

  it("does not fire again at the time it is fired from", () => {
    expect(computeNextRunAtMs(twiceDaily, at("2026-09-28T08:00:00Z"))).toBe(at("2026-09-28T17:30:00Z"));
  });

  it("crosses the day boundary to the first time of the next day", () => {
    expect(computeNextRunAtMs(twiceDaily, at("2026-09-28T17:30:00Z"))).toBe(at("2026-09-29T08:00:00Z"));
    expect(computeNextRunAtMs(twiceDaily, at("2026-09-28T23:59:59Z"))).toBe(at("2026-09-29T08:00:00Z"));
  });

  it("reads a hand-edited stored list in any order", () => {
    const listedLateFirst = { kind: "times", times: ["17:30", "8:00"], tz: "UTC" } as CronTimesSchedule;
    expect(computeNextRunAtMs(listedLateFirst, at("2026-09-28T07:00:00Z"))).toBe(at("2026-09-28T08:00:00Z"));
  });

  it("skips the weekdays it does not run on", () => {
    const weekdays: CronTimesSchedule = { ...twiceDaily, days: ["mon", "tue", "wed", "thu", "fri"] };
    // Friday 25 September 2026, after the last time: next is Monday morning.
    expect(computeNextRunAtMs(weekdays, at("2026-09-25T18:00:00Z"))).toBe(at("2026-09-28T08:00:00Z"));
    expect(runsFrom(weekdays, "2026-09-25T07:00:00Z", 4)).toEqual([
      "2026-09-25T08:00:00.000Z",
      "2026-09-25T17:30:00.000Z",
      "2026-09-28T08:00:00.000Z",
      "2026-09-28T17:30:00.000Z",
    ]);
  });

  it("runs on a weekend-only schedule on Saturday and Sunday alone", () => {
    const weekend: CronTimesSchedule = { kind: "times", times: ["10:00"], days: ["sat", "sun"], tz: "UTC" };
    expect(runsFrom(weekend, "2026-09-24T00:00:00Z", 3)).toEqual([
      "2026-09-26T10:00:00.000Z",
      "2026-09-27T10:00:00.000Z",
      "2026-10-03T10:00:00.000Z",
    ]);
  });

  it("reads the times and the weekdays in its own timezone", () => {
    // 08:00 in Tokyo (UTC+9) is 23:00 UTC the day before; Monday there is
    // Sunday evening in UTC.
    const tokyoMonday: CronTimesSchedule = { kind: "times", times: ["08:00"], days: ["mon"], tz: "Asia/Tokyo" };
    expect(computeNextRunAtMs(tokyoMonday, at("2026-09-26T12:00:00Z"))).toBe(at("2026-09-27T23:00:00Z"));
    const londonSummer: CronTimesSchedule = { kind: "times", times: ["08:00"], tz: "Europe/London" };
    expect(computeNextRunAtMs(londonSummer, at("2026-07-01T06:00:00Z"))).toBe(at("2026-07-01T07:00:00Z"));
  });

  it("runs in the runtime's timezone when it has none of its own, like cron", () => {
    const withoutZone: CronTimesSchedule = { kind: "times", times: ["08:00", "17:30"] };
    const inRuntimeZone: CronTimesSchedule = { ...withoutZone, tz: resolveCronTimezone() };
    const now = at("2026-09-28T12:00:00Z");
    expect(computeNextRunAtMs(withoutZone, now)).toBe(computeNextRunAtMs(inRuntimeZone, now));
  });

  it("fires a time the clocks skip once, an hour later, on the spring-forward day", () => {
    // Europe/London, 29 March 2026: 01:00 GMT becomes 02:00 BST, so 01:30 does
    // not exist that night.
    const london: CronTimesSchedule = { kind: "times", times: ["01:30", "09:00"], tz: "Europe/London" };
    expect(runsFrom(london, "2026-03-28T12:00:00Z", 4)).toEqual([
      "2026-03-29T01:30:00.000Z", // 02:30 BST: the skipped 01:30, once
      "2026-03-29T08:00:00.000Z", // 09:00 BST
      "2026-03-30T00:30:00.000Z", // 01:30 BST
      "2026-03-30T08:00:00.000Z",
    ]);
  });

  it("fires a time the clocks repeat once, on the fall-back day", () => {
    // Europe/London, 25 October 2026: 02:00 BST becomes 01:00 GMT, so 01:30
    // happens twice that night.
    const london: CronTimesSchedule = { kind: "times", times: ["01:30", "09:00"], tz: "Europe/London" };
    expect(runsFrom(london, "2026-10-24T12:00:00Z", 4)).toEqual([
      "2026-10-25T00:30:00.000Z", // 01:30 BST, the first of the two
      "2026-10-25T09:00:00.000Z", // 09:00 GMT
      "2026-10-26T01:30:00.000Z",
      "2026-10-26T09:00:00.000Z",
    ]);
  });

  it("names a stored schedule it cannot read", () => {
    const corrupt = { kind: "times", times: ["8am"] } as CronTimesSchedule;
    expect(() => computeNextRunAtMs(corrupt, at("2026-09-28T12:00:00Z"))).toThrow(
      /invalid times schedule: schedule.times: "8am" is not a time of day/,
    );
  });
});

describe("computePreviousRunAtMs for a times schedule", () => {
  beforeEach(() => {
    clearCronScheduleCacheForTest();
  });

  it("is the latest time already passed, on an allowed weekday", () => {
    const weekdays: CronTimesSchedule = {
      kind: "times",
      times: ["08:00", "17:30"],
      days: ["mon", "tue", "wed", "thu", "fri"],
      tz: "UTC",
    };
    // Sunday 27 September: the last run was Friday evening.
    expect(computePreviousRunAtMs(weekdays, at("2026-09-27T12:00:00Z"))).toBe(at("2026-09-25T17:30:00Z"));
    expect(computePreviousRunAtMs(weekdays, at("2026-09-28T12:00:00Z"))).toBe(at("2026-09-28T08:00:00Z"));
  });
});

describe("isWallClockSchedule", () => {
  it("is true of cron and times, false of at and every", () => {
    expect(isWallClockSchedule({ kind: "times", times: ["08:00"] })).toBe(true);
    expect(isWallClockSchedule({ kind: "cron", expr: "0 8 * * *" })).toBe(true);
    expect(isWallClockSchedule({ kind: "every", everyMs: 60_000 })).toBe(false);
    expect(isWallClockSchedule({ kind: "at", at: "2026-09-28T08:00:00Z" })).toBe(false);
  });
});
