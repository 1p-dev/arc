import { describe, expect, it } from "vitest";

import {
  formToCreatePayload,
  formToUpdatePatch,
  isoToDatetimeLocal,
  jobToFormState,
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
