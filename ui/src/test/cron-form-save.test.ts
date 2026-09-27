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
      { kind: "times", times: ["08:00", "17:30"] },
      { kind: "times", times: ["08:00", "17:30"], days: ["mon", "tue", "wed", "thu", "fri"], tz: "Europe/Malta" },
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
  const weekdays = job({
    kind: "times",
    times: ["08:00", "17:30"],
    days: ["mon", "tue", "wed", "thu", "fri"],
    tz: "Europe/Malta",
  });

  it("opens on the Times tab with its times, weekdays and timezone", () => {
    const form = jobToFormState(weekdays);
    expect(form.scheduleKind).toBe("times");
    expect(form.times).toEqual(["08:00", "17:30"]);
    expect(form.timesDays).toEqual(["mon", "tue", "wed", "thu", "fri"]);
    expect(form.cronTz).toBe("Europe/Malta");
  });

  it("round-trips to the same schedule", () => {
    expect(formToCreatePayload(jobToFormState(weekdays)).schedule).toEqual(weekdays.schedule);
    const everyDay = job({ kind: "times", times: ["07:15"] });
    expect(jobToFormState(everyDay).timesDays).toEqual([...CRON_WEEKDAYS]);
    expect(formToCreatePayload(jobToFormState(everyDay)).schedule).toEqual({ kind: "times", times: ["07:15"] });
  });

  it("is copied with its schedule by Clone", () => {
    expect(formToCreatePayload(cloneJobToFormState(weekdays))).toMatchObject({
      name: "Copy of Morning briefing",
      schedule: weekdays.schedule,
    });
  });

  it("counts the same times in another order, or the same days re-ticked, as unchanged", () => {
    const opened = jobToFormState(weekdays);
    const reordered = {
      ...opened,
      times: ["17:30", "08:00"],
      timesDays: ["fri", "thu", "wed", "tue", "mon"] as typeof opened.timesDays,
    };
    expect(formToUpdatePatch(reordered, weekdays)).not.toHaveProperty("schedule");
  });

  it("sends the schedule when a time, a day or the timezone changes", () => {
    const opened = jobToFormState(weekdays);
    expect(formToUpdatePatch({ ...opened, times: ["08:00", "17:30", "12:00"] }, weekdays).schedule).toEqual({
      ...weekdays.schedule,
      times: ["08:00", "12:00", "17:30"],
    });
    expect(formToUpdatePatch({ ...opened, timesDays: [...CRON_WEEKDAYS] }, weekdays).schedule).toEqual({
      kind: "times",
      times: ["08:00", "17:30"],
      tz: "Europe/Malta",
    });
    expect(formToUpdatePatch({ ...opened, cronTz: "" }, weekdays).schedule).toEqual({
      kind: "times",
      times: ["08:00", "17:30"],
      days: ["mon", "tue", "wed", "thu", "fri"],
    });
  });

  it("becomes a cron job, without the weekdays, when the operator switches tab", () => {
    const patch = formToUpdatePatch(
      { ...jobToFormState(weekdays), scheduleKind: "cron", cronExpr: "0 9 * * *" },
      weekdays,
    );
    expect(patch.schedule).toEqual({ kind: "cron", expr: "0 9 * * *", tz: "Europe/Malta" });
  });
});

describe("creating a times job", () => {
  const base = { ...DEFAULT_FORM, name: "Check-in", payloadText: "Check in", scheduleKind: "times" as const };

  it("sends the times padded, sorted and once each, and leaves out an every-day filter", () => {
    const payload = formToCreatePayload({ ...base, times: ["17:30", "8:00", "08:00", ""], cronTz: "" });
    expect(payload.schedule).toEqual({ kind: "times", times: ["08:00", "17:30"] });
  });

  it("sends the chosen weekdays in week order, and the timezone", () => {
    const payload = formToCreatePayload({ ...base, timesDays: ["sun", "sat"], cronTz: "Asia/Tokyo" });
    expect(payload.schedule).toEqual({ kind: "times", times: ["08:00"], days: ["sat", "sun"], tz: "Asia/Tokyo" });
  });

  it("asks for a time and a day before it saves", () => {
    expect(validateForm({ ...base, times: [""] }).times).toBe("Add at least one time");
    expect(validateForm({ ...base, timesDays: [] }).timesDays).toBe("Pick at least one day");
    expect(validateForm(base)).toEqual({});
  });

  it("starts a new row at the next free hour", () => {
    expect(suggestNextTime(["08:00"])).toBe("09:00");
    expect(suggestNextTime(["08:00", "09:00"])).toBe("10:00");
    expect(suggestNextTime(["23:30"])).toBe("00:00");
    expect(suggestNextTime([])).toBe("08:00");
  });
});

/** ICU spaces a date range with thin spaces; the words are what is pinned here. */
const plainSpaces = (text: string) => text.replace(/\s/g, " ");

describe("the row summary of a times job", () => {
  it("lists the times and the weekdays in the browser's locale", () => {
    expect(
      plainSpaces(
        formatTimesSchedule({ kind: "times", times: ["08:00", "17:30"], days: ["mon", "tue", "wed", "thu", "fri"] }, "en-GB"),
      ),
    ).toBe("08:00 and 17:30, Mon – Fri");
    expect(formatTimesSchedule({ kind: "times", times: ["08:00", "12:00", "17:30"] }, "en-GB")).toBe(
      "08:00, 12:00 and 17:30",
    );
    expect(
      formatTimesSchedule({ kind: "times", times: ["09:00"], days: ["mon", "wed", "sat", "sun"], tz: "Europe/Malta" }, "en-GB"),
    ).toBe("09:00, Mon, Wed, Sat and Sun (Europe/Malta)");
    expect(formatTimesSchedule({ kind: "times", times: ["08:00"], days: ["mon", "tue"] }, "de-DE")).toBe(
      "08:00, Mo und Di",
    );
  });

  it("is what the schedule column shows", () => {
    expect(formatSchedule({ kind: "times", times: ["08:00"] })).toBe(formatTimesSchedule({ kind: "times", times: ["08:00"] }));
  });
});
