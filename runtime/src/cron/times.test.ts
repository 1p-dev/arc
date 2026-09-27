import { describe, expect, it } from "vitest";
import {
  coerceCronTimesSchedule,
  cronTimesPatterns,
  describeCronTimesSchedule,
  describeCronTimesScheduleProblem,
  normalizeCronTimesSchedule,
} from "./times.js";

/**
 * The `times` schedule has one canonical form and one set of rules; the wire
 * schema, the normalizer, the service and the evaluator all read them here.
 */

describe("coerceCronTimesSchedule", () => {
  it("pads, dedupes and sorts the times", () => {
    expect(coerceCronTimesSchedule({ kind: "times", times: ["17:30", "8:00", "08:00", " 12:05 "] })).toEqual({
      kind: "times",
      times: ["08:00", "12:05", "17:30"],
    });
  });

  it("reads one string of times as a list", () => {
    expect(coerceCronTimesSchedule({ kind: "times", times: "17:30, 8:00" }).times).toEqual(["08:00", "17:30"]);
  });

  it("keeps a list it cannot read as sent, so the refusal can name the bad entry", () => {
    expect(coerceCronTimesSchedule({ kind: "times", times: ["08:00", "25:00"] }).times).toEqual(["08:00", "25:00"]);
    expect(coerceCronTimesSchedule({ kind: "times", times: ["8am"] }).times).toEqual(["8am"]);
  });

  it("reads ISO weekday numbers and any case of mon..sun, in week order", () => {
    expect(coerceCronTimesSchedule({ kind: "times", times: ["08:00"], days: [5, "1", "Wed"] }).days).toEqual([
      "mon",
      "wed",
      "fri",
    ]);
  });

  it("spells every day as no filter", () => {
    const coerced = coerceCronTimesSchedule({ kind: "times", times: ["08:00"], days: [1, 2, 3, 4, 5, 6, 7] });
    expect(coerced).not.toHaveProperty("days");
  });

  it("passes an unreadable weekday through for the refusal", () => {
    expect(coerceCronTimesSchedule({ kind: "times", times: ["08:00"], days: [0, "mon"] }).days).toEqual([0, "mon"]);
  });

  it("trims the timezone and drops an empty one (the runtime's zone)", () => {
    expect(coerceCronTimesSchedule({ kind: "times", times: ["08:00"], tz: " Europe/London " }).tz).toBe(
      "Europe/London",
    );
    expect(coerceCronTimesSchedule({ kind: "times", times: ["08:00"], tz: "  " })).not.toHaveProperty("tz");
  });
});

/** 00:00, 01:00 ... 23:00: the most a schedule may hold. */
const EVERY_HOUR = Array.from({ length: 24 }, (_, hour) => `${String(hour).padStart(2, "0")}:00`);

describe("describeCronTimesScheduleProblem", () => {
  it("accepts a canonical schedule, up to one time an hour", () => {
    expect(describeCronTimesScheduleProblem({ kind: "times", times: EVERY_HOUR })).toBeUndefined();
    expect(
      describeCronTimesScheduleProblem({
        kind: "times",
        times: ["08:00", "17:30"],
        days: ["mon", "fri"],
        tz: "Europe/Malta",
      }),
    ).toBeUndefined();
  });

  it.each([
    [{ times: [] }, /needs 1 to 24 times/],
    [{ times: "08:00" }, /needs 1 to 24 times/],
    [{ times: ["24:00"] }, /"24:00" is not a time of day/],
    [{ times: ["8:00"] }, /"8:00" is not a time of day/],
    [{ times: [...EVERY_HOUR, "23:30"] }, /25 times, and at most 24/],
    [{ times: ["08:00", "08:00"] }, /same time twice/],
    [{ times: ["17:30", "08:00"] }, /time order/],
    [{ times: ["08:00"], days: [] }, /leave it out to run every day/],
    [{ times: ["08:00"], days: ["monday"] }, /"monday" is not a weekday/],
    [{ times: ["08:00"], days: ["mon", "mon"] }, /same weekday twice/],
    [{ times: ["08:00"], tz: "Mars/Olympus" }, /"Mars\/Olympus" is not a timezone/],
  ])("refuses %j by name", (fields, message) => {
    expect(describeCronTimesScheduleProblem({ kind: "times", ...fields })).toMatch(message);
  });
});

describe("normalizeCronTimesSchedule", () => {
  it("returns the canonical form", () => {
    expect(normalizeCronTimesSchedule({ kind: "times", times: ["17:30", "8:00"], days: [1, 2, 3, 4, 5] })).toEqual({
      ok: true,
      schedule: { kind: "times", times: ["08:00", "17:30"], days: ["mon", "tue", "wed", "thu", "fri"] },
    });
  });

  it("refuses the cron-only fields, since the times are exact", () => {
    const result = normalizeCronTimesSchedule({ kind: "times", times: ["08:00"], staggerMs: 0 });
    expect(result).toEqual({
      ok: false,
      message: expect.stringMatching(/takes only times, days and tz, not staggerMs/),
    });
  });
});

describe("cronTimesPatterns", () => {
  it("groups the hours of each minute into one pattern", () => {
    expect(cronTimesPatterns({ times: ["08:00", "12:00", "17:30"] })).toEqual(["0 8,12 * * *", "30 17 * * *"]);
  });

  it("maps weekdays to croner's numbering, Sunday 0", () => {
    expect(cronTimesPatterns({ times: ["09:15"], days: ["mon", "fri", "sun"] })).toEqual(["15 9 * * 1,5,0"]);
  });
});

describe("describeCronTimesSchedule", () => {
  it.each([
    [{ times: ["08:00"] }, "08:00"],
    [{ times: ["08:00", "17:30"] }, "08:00 and 17:30"],
    [
      { times: ["08:00", "12:00", "17:30"], days: ["mon", "tue", "wed", "thu", "fri"] },
      "08:00, 12:00 and 17:30, Mon to Fri",
    ],
    [{ times: ["08:00", "17:30"], days: ["sat", "sun"] }, "08:00 and 17:30, Sat and Sun"],
    [{ times: ["07:00"], days: ["mon", "tue", "wed", "fri"] }, "07:00, Mon to Wed and Fri"],
  ] as const)("describes %j as %s", (schedule, expected) => {
    expect(
      describeCronTimesSchedule({
        times: [...schedule.times],
        days: "days" in schedule ? [...schedule.days] : undefined,
      }),
    ).toBe(expected);
  });
});
