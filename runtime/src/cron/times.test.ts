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

/** 00:00, 01:00 ... 23:00: the most one rule may hold. */
const EVERY_HOUR = Array.from({ length: 24 }, (_, hour) => `${String(hour).padStart(2, "0")}:00`);

const MON_AND_THU = {
  kind: "times",
  rules: [
    { days: ["mon"], times: ["14:00", "16:00"] },
    { days: ["thu"], times: ["13:00", "20:00"] },
  ],
};

describe("coerceCronTimesSchedule", () => {
  it("pads, dedupes and sorts each rule's times", () => {
    expect(
      coerceCronTimesSchedule({
        kind: "times",
        rules: [{ days: ["thu"], times: ["20:00", "13:00", "8:00", "08:00"] }],
      }),
    ).toEqual({ kind: "times", rules: [{ days: ["thu"], times: ["08:00", "13:00", "20:00"] }] });
  });

  it("keeps the rules in the order given, and drops an exact repeat", () => {
    const coerced = coerceCronTimesSchedule({
      kind: "times",
      rules: [
        { days: ["thu"], times: ["13:00"] },
        { days: ["mon"], times: ["14:00"] },
        { days: ["thu"], times: ["13:00"] },
      ],
    });
    expect(coerced.rules).toEqual([
      { days: ["thu"], times: ["13:00"] },
      { days: ["mon"], times: ["14:00"] },
    ]);
  });

  it("reads a flat times and days as one rule", () => {
    expect(coerceCronTimesSchedule({ kind: "times", times: "17:30, 8:00", days: [5, 1], tz: "UTC" })).toEqual({
      kind: "times",
      rules: [{ days: ["mon", "fri"], times: ["08:00", "17:30"] }],
      tz: "UTC",
    });
  });

  it("keeps a list it cannot read as sent, so the refusal can name the bad entry", () => {
    const coerced = coerceCronTimesSchedule({ kind: "times", rules: [{ times: ["08:00", "25:00"] }] });
    expect(coerced.rules).toEqual([{ times: ["08:00", "25:00"] }]);
  });

  it("reads ISO weekday numbers and any case of mon..sun, in week order", () => {
    const coerced = coerceCronTimesSchedule({ kind: "times", rules: [{ days: [5, "1", "Wed"], times: ["08:00"] }] });
    expect(coerced.rules).toEqual([{ days: ["mon", "wed", "fri"], times: ["08:00"] }]);
  });

  it("spells every day as no filter", () => {
    const coerced = coerceCronTimesSchedule({
      kind: "times",
      rules: [{ days: [1, 2, 3, 4, 5, 6, 7], times: ["08:00"] }],
    });
    expect(coerced.rules).toEqual([{ times: ["08:00"] }]);
  });

  it("trims the timezone and drops an empty one (the runtime's zone)", () => {
    expect(coerceCronTimesSchedule({ ...MON_AND_THU, tz: " Europe/London " }).tz).toBe("Europe/London");
    expect(coerceCronTimesSchedule({ ...MON_AND_THU, tz: "  " })).not.toHaveProperty("tz");
  });
});

describe("describeCronTimesScheduleProblem", () => {
  it("accepts two rules with their own days and times, and a rule of one time an hour", () => {
    expect(describeCronTimesScheduleProblem({ ...MON_AND_THU, tz: "Europe/Malta" })).toBeUndefined();
    expect(describeCronTimesScheduleProblem({ kind: "times", rules: [{ times: EVERY_HOUR }] })).toBeUndefined();
  });

  it.each([
    [{ rules: [] }, /schedule.rules needs 1 to 24 rules/],
    [{ rules: Array.from({ length: 25 }, () => ({ times: ["08:00"] })) }, /25 rules, and at most 24/],
    [{ rules: ["08:00"] }, /schedule.rules\[0\] is a rule/],
    [{ rules: [{ times: [] }] }, /schedule.rules\[0\].times needs 1 to 24 times/],
    [
      { rules: [{ days: ["mon"], times: ["08:00"] }, { times: ["24:00"] }] },
      /schedule.rules\[1\].times: "24:00" is not a time of day/,
    ],
    [{ rules: [{ times: [...EVERY_HOUR, "23:30"] }] }, /25 times, and at most 24/],
    [{ rules: [{ times: ["08:00", "08:00"] }] }, /same time twice/],
    [{ rules: [{ times: ["17:30", "08:00"] }] }, /time order/],
    [{ rules: [{ days: [], times: ["08:00"] }] }, /leave it out to run every day/],
    [{ rules: [{ days: ["monday"], times: ["08:00"] }] }, /"monday" is not a weekday/],
    [{ rules: [{ days: ["mon", "mon"], times: ["08:00"] }] }, /same weekday twice/],
    [{ rules: [{ times: ["08:00"], tz: "UTC" }] }, /schedule.rules\[0\] takes only days and times, not tz/],
    [{ rules: [{ times: ["08:00"] }], tz: "Mars/Olympus" }, /"Mars\/Olympus" is not a timezone/],
    [{ rules: [{ times: ["08:00"] }], staggerMs: 0 }, /takes only rules and tz, not staggerMs/],
    [{ rules: [{ times: ["08:00"] }], times: ["09:00"] }, /takes only rules and tz, not times/],
  ])("refuses %j by name", (fields, message) => {
    expect(describeCronTimesScheduleProblem({ kind: "times", ...fields })).toMatch(message);
  });
});

describe("normalizeCronTimesSchedule", () => {
  it("returns the canonical form", () => {
    expect(
      normalizeCronTimesSchedule({
        kind: "times",
        rules: [
          { times: ["16:00", "14:00"], days: [1] },
          { days: ["Thu"], times: ["20:00", "13:00"] },
        ],
      }),
    ).toEqual({ ok: true, schedule: MON_AND_THU });
  });

  it("refuses rules given alongside a flat list, rather than guessing which was meant", () => {
    const result = normalizeCronTimesSchedule({ kind: "times", rules: [{ times: ["08:00"] }], times: ["09:00"] });
    expect(result.ok).toBe(false);
  });
});

describe("cronTimesPatterns", () => {
  it("gives each rule its own patterns, grouping the hours of each minute", () => {
    expect(cronTimesPatterns(MON_AND_THU as never)).toEqual(["0 14,16 * * 1", "0 13,20 * * 4"]);
    expect(cronTimesPatterns({ rules: [{ times: ["08:00", "12:00", "17:30"] }] })).toEqual([
      "0 8,12 * * *",
      "30 17 * * *",
    ]);
  });

  it("maps weekdays to croner's numbering, Sunday 0", () => {
    expect(cronTimesPatterns({ rules: [{ times: ["09:15"], days: ["mon", "fri", "sun"] }] })).toEqual([
      "15 9 * * 1,5,0",
    ]);
  });
});

describe("describeCronTimesSchedule", () => {
  it.each([
    [MON_AND_THU.rules, "Mon 14:00 and 16:00; Thu 13:00 and 20:00"],
    [[{ times: ["08:00", "17:30"] }], "08:00 and 17:30"],
    [
      [{ days: ["mon", "tue", "wed", "thu", "fri"], times: ["08:00", "12:00", "17:30"] }],
      "Mon to Fri 08:00, 12:00 and 17:30",
    ],
    [[{ days: ["sat", "sun"], times: ["10:00"] }, { times: ["07:00"] }], "Sat and Sun 10:00; 07:00"],
    [[{ days: ["mon", "tue", "wed", "fri"], times: ["07:00"] }], "Mon to Wed and Fri 07:00"],
  ] as const)("describes %j as %s", (rules, expected) => {
    expect(describeCronTimesSchedule({ rules: rules as never })).toBe(expected);
  });
});
