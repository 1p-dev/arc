import { describe, expect, it } from "vitest";

import {
  CRON_WEEKDAYS,
  DEFAULT_FORM,
  cloneJobToFormState,
  formToCreatePayload,
  formToUpdatePatch,
  formatSchedule,
  formatTimesSchedule,
  isoToDatetimeLocal,
  jobToFormState,
  suggestNextTime,
  validateForm,
  type CronJob,
  type CronSchedule,
} from "@/components/cron/cron-utils";

// Saving an edited scheduled task re-sent its whole schedule: an interval lost
// its anchor, a cron job with no timezone was given the browser's, and a
// one-shot opened with an empty time field. The patch now carries the schedule
// only when the operator changed it.

function job(schedule: CronSchedule): CronJob {
  return {
    id: "job-1",
    name: "Morning briefing",
    enabled: true,
    createdAtMs: 1,
    updatedAtMs: 1,
    schedule,
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "Brief me" },
    state: {},
  };
}

/** A local wall-clock time as the stored ISO instant, whatever zone the test runs in. */
const localIso = (year: number, month: number, day: number, hour: number, minute: number, second = 0) =>
  new Date(year, month - 1, day, hour, minute, second).toISOString();

describe("saving an edit", () => {
  it("leaves the schedule out when the operator changed something else", () => {
    for (const schedule of [
      { kind: "cron", expr: "0 7 * * *" },
      { kind: "cron", expr: "0 7 * * *", tz: "Europe/Malta", staggerMs: 30_000 },
      { kind: "every", everyMs: 3_600_000, anchorMs: 1_700_000_000_123 },
      { kind: "at", at: localIso(2026, 10, 3, 7, 30, 45) },
      { kind: "times", rules: [{ times: ["08:00", "17:30"] }] },
      {
        kind: "times",
        rules: [
          { days: ["mon"], times: ["14:00", "16:00"] },
          { days: ["thu"], times: ["13:00", "20:00"] },
        ],
        tz: "Europe/Malta",
      },
    ] satisfies CronSchedule[]) {
      const opened = job(schedule);
      const form = { ...jobToFormState(opened), name: "Renamed" };
      const patch = formToUpdatePatch(form, opened);
      expect(patch, schedule.kind).not.toHaveProperty("schedule");
      expect(patch.name, schedule.kind).toBe("Renamed");
    }
  });

  it("sends the schedule when the operator changed it", () => {
    const opened = job({ kind: "cron", expr: "0 7 * * *", tz: "Europe/Malta" });
    const patch = formToUpdatePatch({ ...jobToFormState(opened), cronExpr: "30 8 * * 1-5" }, opened);
    expect(patch.schedule).toEqual({ kind: "cron", expr: "30 8 * * 1-5", tz: "Europe/Malta" });
  });
});

describe("a cron job with no timezone of its own", () => {
  const opened = job({ kind: "cron", expr: "0 7 * * *" });

  it("opens with the timezone field empty, not the browser's", () => {
    expect(jobToFormState(opened).cronTz).toBe("");
  });

  it("is saved without one when the operator changes the time but not the zone", () => {
    const patch = formToUpdatePatch({ ...jobToFormState(opened), cronExpr: "0 9 * * *" }, opened);
    expect(patch.schedule).toEqual({ kind: "cron", expr: "0 9 * * *" });
  });

  it("takes the one the operator types", () => {
    const patch = formToUpdatePatch({ ...jobToFormState(opened), cronTz: " Asia/Tokyo " }, opened);
    expect(patch.schedule).toEqual({ kind: "cron", expr: "0 7 * * *", tz: "Asia/Tokyo" });
  });
});

describe("an interval job", () => {
  const opened = job({ kind: "every", everyMs: 3_600_000, anchorMs: 1_700_000_000_123 });

  it("keeps its anchor when its period changes", () => {
    const patch = formToUpdatePatch({ ...jobToFormState(opened), everyAmount: "2" }, opened);
    expect(patch.schedule).toEqual({ kind: "every", everyMs: 7_200_000, anchorMs: 1_700_000_000_123 });
  });

  it("counts the same period in other units as unchanged", () => {
    const patch = formToUpdatePatch({ ...jobToFormState(opened), everyAmount: "60", everyUnit: "minutes" }, opened);
    expect(patch).not.toHaveProperty("schedule");
  });

  it("leaves the anchor behind when it becomes another kind", () => {
    const patch = formToUpdatePatch(
      { ...jobToFormState(opened), scheduleKind: "cron", cronExpr: "0 7 * * *", cronTz: "" },
      opened,
    );
    expect(patch.schedule).toEqual({ kind: "cron", expr: "0 7 * * *" });
  });
});

describe("a one-shot job", () => {
  const at = localIso(2026, 10, 3, 7, 30);
  const opened = job({ kind: "at", at });

  it("shows its stored time in the date-time field, in local time", () => {
    expect(jobToFormState(opened).scheduleAt).toBe("2026-10-03T07:30");
  });

  it("round-trips that field back to the same instant", () => {
    expect(formToCreatePayload(jobToFormState(opened)).schedule).toEqual({ kind: "at", at });
  });

  it("is moved when the operator picks another time", () => {
    const patch = formToUpdatePatch({ ...jobToFormState(opened), scheduleAt: "2026-10-04T18:05" }, opened);
    expect(patch.schedule).toEqual({ kind: "at", at: localIso(2026, 10, 4, 18, 5) });
  });

  it("shows nothing for a time it cannot read", () => {
    expect(isoToDatetimeLocal("not a time")).toBe("");
  });
});

describe("a times job", () => {
  const monAndThu = job({
    kind: "times",
    rules: [
      { days: ["mon"], times: ["14:00", "16:00"] },
      { days: ["thu"], times: ["13:00", "20:00"] },
    ],
    tz: "Europe/Malta",
  });

  it("opens on the Times tab with one row per rule, and the timezone", () => {
    const form = jobToFormState(monAndThu);
    expect(form.scheduleKind).toBe("times");
    expect(form.timesRules).toEqual([
      { days: ["mon"], times: ["14:00", "16:00"] },
      { days: ["thu"], times: ["13:00", "20:00"] },
    ]);
    expect(form.cronTz).toBe("Europe/Malta");
  });

  it("round-trips to the same schedule", () => {
    expect(formToCreatePayload(jobToFormState(monAndThu)).schedule).toEqual(monAndThu.schedule);
    const everyDay = job({ kind: "times", rules: [{ times: ["07:15"] }] });
    expect(jobToFormState(everyDay).timesRules).toEqual([{ days: [...CRON_WEEKDAYS], times: ["07:15"] }]);
    expect(formToCreatePayload(jobToFormState(everyDay)).schedule).toEqual({
      kind: "times",
      rules: [{ times: ["07:15"] }],
    });
  });

  it("is copied with its rules by Clone", () => {
    expect(formToCreatePayload(cloneJobToFormState(monAndThu))).toMatchObject({
      name: "Copy of Morning briefing",
      schedule: monAndThu.schedule,
    });
  });

  it("counts the same times in another order, or the same days re-ticked, as unchanged", () => {
    const opened = jobToFormState(monAndThu);
    const reordered = {
      ...opened,
      timesRules: [
        { days: ["mon" as const], times: ["16:00", "14:00"] },
        { days: ["thu" as const], times: ["20:00", "13:00"] },
      ],
    };
    expect(formToUpdatePatch(reordered, monAndThu)).not.toHaveProperty("schedule");
  });

  it("sends the schedule when a time, a day, a rule or the timezone changes", () => {
    const opened = jobToFormState(monAndThu);
    const [monday, thursday] = opened.timesRules;
    expect(
      formToUpdatePatch({ ...opened, timesRules: [monday, { ...thursday, times: ["13:00", "20:00", "09:00"] }] }, monAndThu)
        .schedule,
    ).toEqual({
      ...monAndThu.schedule,
      rules: [
        { days: ["mon"], times: ["14:00", "16:00"] },
        { days: ["thu"], times: ["09:00", "13:00", "20:00"] },
      ],
    });
    expect(
      formToUpdatePatch({ ...opened, timesRules: [{ ...monday, days: ["mon", "wed"] }, thursday] }, monAndThu).schedule,
    ).toMatchObject({ rules: [{ days: ["mon", "wed"], times: ["14:00", "16:00"] }, thursday] });
    expect(formToUpdatePatch({ ...opened, timesRules: [monday] }, monAndThu).schedule).toEqual({
      kind: "times",
      rules: [{ days: ["mon"], times: ["14:00", "16:00"] }],
      tz: "Europe/Malta",
    });
    expect(formToUpdatePatch({ ...opened, cronTz: "" }, monAndThu).schedule).toEqual({
      kind: "times",
      rules: monAndThu.schedule.kind === "times" ? monAndThu.schedule.rules : [],
    });
  });

  it("becomes a cron job, keeping the timezone, when the operator switches tab", () => {
    const patch = formToUpdatePatch(
      { ...jobToFormState(monAndThu), scheduleKind: "cron", cronExpr: "0 9 * * *" },
      monAndThu,
    );
    expect(patch.schedule).toEqual({ kind: "cron", expr: "0 9 * * *", tz: "Europe/Malta" });
  });
});

describe("creating a times job", () => {
  const base = { ...DEFAULT_FORM, name: "Check-in", payloadText: "Check in", scheduleKind: "times" as const };

  it("sends each rule's times padded, sorted and once each, and leaves out an every-day filter", () => {
    const payload = formToCreatePayload({
      ...base,
      timesRules: [{ days: [...CRON_WEEKDAYS], times: ["17:30", "8:00", "08:00", ""] }],
      cronTz: "",
    });
    expect(payload.schedule).toEqual({ kind: "times", rules: [{ times: ["08:00", "17:30"] }] });
  });

  it("sends two rules with their own weekdays, in week order, and the timezone", () => {
    const payload = formToCreatePayload({
      ...base,
      timesRules: [
        { days: ["mon"], times: ["16:00", "14:00"] },
        { days: ["sun", "thu"], times: ["13:00"] },
      ],
      cronTz: "Asia/Tokyo",
    });
    expect(payload.schedule).toEqual({
      kind: "times",
      rules: [
        { days: ["mon"], times: ["14:00", "16:00"] },
        { days: ["thu", "sun"], times: ["13:00"] },
      ],
      tz: "Asia/Tokyo",
    });
  });

  it("drops a row that repeats another exactly", () => {
    const payload = formToCreatePayload({
      ...base,
      timesRules: [
        { days: ["mon"], times: ["14:00"] },
        { days: ["mon"], times: ["14:00"] },
      ],
    });
    expect(payload.schedule).toMatchObject({ rules: [{ days: ["mon"], times: ["14:00"] }] });
  });

  it("asks for a time and a day in each row before it saves", () => {
    expect(
      validateForm({
        ...base,
        timesRules: [
          { days: ["mon"], times: ["14:00"] },
          { days: [], times: [""] },
        ],
      }),
    ).toEqual({ "timesRules.1.days": "Pick at least one day", "timesRules.1.times": "Add at least one time" });
    expect(validateForm({ ...base, timesRules: [] }).timesRules).toBe("Add at least one rule");
    expect(validateForm(base)).toEqual({});
  });

  it("starts a new time at the next free hour", () => {
    expect(suggestNextTime(["08:00"])).toBe("09:00");
    expect(suggestNextTime(["08:00", "09:00"])).toBe("10:00");
    expect(suggestNextTime(["23:30"])).toBe("00:00");
    expect(suggestNextTime([])).toBe("08:00");
  });
});

/** ICU spaces a date range with thin spaces; the words are what is pinned here. */
const plainSpaces = (text: string) => text.replace(/\s/g, " ");

describe("the row summary of a times job", () => {
  it("gives one clause per rule, in the browser's locale", () => {
    expect(
      formatTimesSchedule(
        {
          kind: "times",
          rules: [
            { days: ["mon"], times: ["14:00", "16:00"] },
            { days: ["thu"], times: ["13:00", "20:00"] },
          ],
        },
        "en-GB",
      ),
    ).toBe("Mon 14:00 and 16:00; Thu 13:00 and 20:00");
    expect(
      plainSpaces(
        formatTimesSchedule(
          { kind: "times", rules: [{ days: ["mon", "tue", "wed", "thu", "fri"], times: ["08:00", "17:30"] }] },
          "en-GB",
        ),
      ),
    ).toBe("Mon – Fri 08:00 and 17:30");
    expect(formatTimesSchedule({ kind: "times", rules: [{ times: ["08:00", "12:00", "17:30"] }] }, "en-GB")).toBe(
      "08:00, 12:00 and 17:30",
    );
    expect(
      formatTimesSchedule(
        { kind: "times", rules: [{ days: ["mon", "wed", "sat", "sun"], times: ["09:00"] }], tz: "Europe/Malta" },
        "en-GB",
      ),
    ).toBe("Mon, Wed, Sat and Sun 09:00 (Europe/Malta)");
    expect(formatTimesSchedule({ kind: "times", rules: [{ days: ["mon", "tue"], times: ["08:00"] }] }, "de-DE")).toBe(
      "Mo und Di 08:00",
    );
  });

  it("is what the schedule column shows", () => {
    const schedule = { kind: "times" as const, rules: [{ times: ["08:00"] }] };
    expect(formatSchedule(schedule)).toBe(formatTimesSchedule(schedule));
  });
});
