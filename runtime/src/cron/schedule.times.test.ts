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
 * A `times` schedule runs at the earliest upcoming time of any of its rules, on
 * that rule's weekdays, in its timezone, and exactly once per listed time
 * across a DST change.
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

/** Mondays at 14:00 and 16:00, Thursdays at 13:00 and 20:00, London time. */
const MON_AND_THU: CronTimesSchedule = {
  kind: "times",
  rules: [
    { days: ["mon"], times: ["14:00", "16:00"] },
    { days: ["thu"], times: ["13:00", "20:00"] },
  ],
  tz: "Europe/London",
};

describe("computeNextRunAtMs for a times schedule", () => {
  beforeEach(() => {
    clearCronScheduleCacheForTest();
  });

  const twiceDaily: CronTimesSchedule = { kind: "times", rules: [{ times: ["08:00", "17:30"] }], tz: "UTC" };

  it("gives each rule only its own days and times, across two weeks and the October clock change", () => {
    // From Sunday 18 October 2026. London leaves summer time at 02:00 BST on
    // Sunday 25 October, so the first week runs an hour earlier in UTC.
    expect(runsFrom(MON_AND_THU, "2026-10-18T12:00:00Z", 8)).toEqual([
      "2026-10-19T13:00:00.000Z", // Mon 14:00 BST
      "2026-10-19T15:00:00.000Z", // Mon 16:00 BST
      "2026-10-22T12:00:00.000Z", // Thu 13:00 BST
      "2026-10-22T19:00:00.000Z", // Thu 20:00 BST
      "2026-10-26T14:00:00.000Z", // Mon 14:00 GMT
      "2026-10-26T16:00:00.000Z", // Mon 16:00 GMT
      "2026-10-29T13:00:00.000Z", // Thu 13:00 GMT
      "2026-10-29T20:00:00.000Z", // Thu 20:00 GMT
    ]);
  });

  it("does not give Monday's times to Thursday or the other way round", () => {
    // Thursday 22 October, 13:30 BST: the next run is Thursday's 20:00, not a
    // Monday time on Thursday afternoon.
    expect(computeNextRunAtMs(MON_AND_THU, at("2026-10-22T12:30:00Z"))).toBe(at("2026-10-22T19:00:00Z"));
    // Monday 19 October, 16:30 BST: nothing more on Monday, so Thursday 13:00.
    expect(computeNextRunAtMs(MON_AND_THU, at("2026-10-19T15:30:00Z"))).toBe(at("2026-10-22T12:00:00Z"));
  });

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

  it("runs a time two rules share once", () => {
    const overlapping: CronTimesSchedule = {
      kind: "times",
      rules: [{ times: ["09:00"] }, { days: ["mon"], times: ["09:00", "12:00"] }],
      tz: "UTC",
    };
    expect(runsFrom(overlapping, "2026-09-28T00:00:00Z", 3)).toEqual([
      "2026-09-28T09:00:00.000Z",
      "2026-09-28T12:00:00.000Z",
      "2026-09-29T09:00:00.000Z",
    ]);
  });

  it("reads a hand-edited stored schedule in any order, and a flat one as one rule", () => {
    const listedLateFirst = { kind: "times", rules: [{ times: ["17:30", "8:00"] }], tz: "UTC" } as CronTimesSchedule;
    expect(computeNextRunAtMs(listedLateFirst, at("2026-09-28T07:00:00Z"))).toBe(at("2026-09-28T08:00:00Z"));
    const flat = { kind: "times", times: ["08:00"], days: ["tue"], tz: "UTC" } as unknown as CronTimesSchedule;
    expect(computeNextRunAtMs(flat, at("2026-09-28T07:00:00Z"))).toBe(at("2026-09-29T08:00:00Z"));
  });

  it("skips the weekdays a rule does not run on", () => {
    const weekdays: CronTimesSchedule = {
      kind: "times",
      rules: [{ days: ["mon", "tue", "wed", "thu", "fri"], times: ["08:00", "17:30"] }],
      tz: "UTC",
    };
    // Friday 25 September 2026, after the last time: next is Monday morning.
    expect(computeNextRunAtMs(weekdays, at("2026-09-25T18:00:00Z"))).toBe(at("2026-09-28T08:00:00Z"));
  });

  it("reads the times and the weekdays in its own timezone", () => {
    // 08:00 in Tokyo (UTC+9) is 23:00 UTC the day before; Monday there is
    // Sunday evening in UTC.
    const tokyoMonday: CronTimesSchedule = {
      kind: "times",
      rules: [{ days: ["mon"], times: ["08:00"] }],
      tz: "Asia/Tokyo",
    };
    expect(computeNextRunAtMs(tokyoMonday, at("2026-09-26T12:00:00Z"))).toBe(at("2026-09-27T23:00:00Z"));
  });

  it("runs in the runtime's timezone when it has none of its own, like cron", () => {
    const withoutZone: CronTimesSchedule = { kind: "times", rules: MON_AND_THU.rules };
    const inRuntimeZone: CronTimesSchedule = { ...withoutZone, tz: resolveCronTimezone() };
    const now = at("2026-09-28T12:00:00Z");
    expect(computeNextRunAtMs(withoutZone, now)).toBe(computeNextRunAtMs(inRuntimeZone, now));
  });

  it("fires a time the clocks skip once, an hour later, on the spring-forward day", () => {
    // Europe/London, 29 March 2026: 01:00 GMT becomes 02:00 BST, so 01:30 does
    // not exist that night.
    const london: CronTimesSchedule = { kind: "times", rules: [{ times: ["01:30", "09:00"] }], tz: "Europe/London" };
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
    const london: CronTimesSchedule = { kind: "times", rules: [{ times: ["01:30", "09:00"] }], tz: "Europe/London" };
    expect(runsFrom(london, "2026-10-24T12:00:00Z", 4)).toEqual([
      "2026-10-25T00:30:00.000Z", // 01:30 BST, the first of the two
      "2026-10-25T09:00:00.000Z", // 09:00 GMT
      "2026-10-26T01:30:00.000Z",
      "2026-10-26T09:00:00.000Z",
    ]);
  });

  it("names a stored schedule it cannot read", () => {
    const corrupt = { kind: "times", rules: [{ times: ["8am"] }] } as CronTimesSchedule;
    expect(() => computeNextRunAtMs(corrupt, at("2026-09-28T12:00:00Z"))).toThrow(
      /invalid times schedule: schedule.rules\[0\].times: "8am" is not a time of day/,
    );
  });
});

describe("computePreviousRunAtMs for a times schedule", () => {
  beforeEach(() => {
    clearCronScheduleCacheForTest();
  });

  it("is the latest time already passed across the rules", () => {
    // Sunday 25 October 2026 (GMT from 01:00 UTC): the last run was Thursday 20:00 BST.
    expect(computePreviousRunAtMs(MON_AND_THU, at("2026-10-25T12:00:00Z"))).toBe(at("2026-10-22T19:00:00Z"));
    // Monday 26 October, 15:00 GMT: Monday's 14:00 GMT.
    expect(computePreviousRunAtMs(MON_AND_THU, at("2026-10-26T15:00:00Z"))).toBe(at("2026-10-26T14:00:00Z"));
  });
});

describe("isWallClockSchedule", () => {
  it("is true of cron and times, false of at and every", () => {
    expect(isWallClockSchedule({ kind: "times", rules: [{ times: ["08:00"] }] })).toBe(true);
    expect(isWallClockSchedule({ kind: "cron", expr: "0 8 * * *" })).toBe(true);
    expect(isWallClockSchedule({ kind: "every", everyMs: 60_000 })).toBe(false);
    expect(isWallClockSchedule({ kind: "at", at: "2026-09-28T08:00:00Z" })).toBe(false);
  });
});
