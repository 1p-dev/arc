/**
 * The Scheduled pages' model (components/cron/scheduled-model.ts): the
 * schedule in plain words, the state each job reads as, the strip of recent
 * runs, and how the list groups, filters and sorts. The Scheduled pages
 * redesign (2026-10-13) rests on these rules, so a change to any of them shows
 * here first.
 */

import { describe, expect, it } from "vitest";

import type { CronJob, CronRunLogEntry } from "@/components/cron/cron-utils";
import {
  deliveryWords,
  describeCron,
  describeOutcomes,
  describeSchedule,
  failureWords,
  formatUntil,
  formatWhen,
  groupJobs,
  jobHealth,
  jobView,
  latestFailure,
  nextRunView,
  nextUp,
  recentOutcomesByJob,
  sessionTargetWords,
  statusCounts,
  stripOutcomes,
} from "@/components/cron/scheduled-model";

const NOW = new Date(2026, 9, 13, 12, 0, 0).getTime();
/** Intl may set a range's dash between thin spaces; the words are what is pinned. */
const flat = (text: string | null) => text?.replace(/\s+/g, " ") ?? null;
const MIN = 60_000;
const HOUR = 60 * MIN;

function job(id: string, overrides: Partial<CronJob> = {}, state: CronJob["state"] = {}): CronJob {
  return {
    id,
    name: overrides.name ?? id,
    enabled: true,
    createdAtMs: 1,
    updatedAtMs: 1,
    schedule: { kind: "cron", expr: "0 7 * * *" },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "Do it" },
    ...overrides,
    state,
  };
}

function run(jobId: string, ts: number, status: CronRunLogEntry["status"]): CronRunLogEntry {
  return { jobId, ts, status, action: "finished" };
}

describe("the schedule in words", () => {
  it("reads the common cron shapes", () => {
    expect(describeCron("0 7 * * *", "en-GB")).toBe("Every day at 07:00");
    expect(describeCron("30 7,19 * * *", "en-GB")).toBe("Every day at 07:30 and 19:30");
    expect(flat(describeCron("0 9 * * 1-5", "en-GB"))).toBe("Mon – Fri at 09:00");
    expect(describeCron("0 9 * * MON,WED", "en-GB")).toBe("Mon and Wed at 09:00");
    expect(describeCron("0 9 * * 1", "en-GB")).toBe("Mon at 09:00");
    expect(describeCron("0 9 * * 0-6", "en-GB")).toBe("Every day at 09:00");
    expect(describeCron("*/15 * * * *")).toBe("Every 15 minutes");
    expect(describeCron("* * * * *")).toBe("Every minute");
    expect(describeCron("0 * * * *")).toBe("Every hour");
    expect(describeCron("5 * * * *")).toBe("Every hour at :05");
    expect(describeCron("0 */2 * * *")).toBe("Every 2 hours");
    expect(describeCron("0 9 1 * *", "en-GB")).toBe("Monthly on day 1 at 09:00");
  });

  it("wraps a weekday range past Saturday", () => {
    // Friday to Monday: Monday first, as the week is written, then the run.
    expect(flat(describeCron("0 22 * * 5-1", "en-GB"))).toBe("Mon and Fri – Sun at 22:00");
  });

  it("leaves anything else as the expression, so nothing is misread", () => {
    expect(describeCron("0 9 * 1 *")).toBeNull(); // a month restriction
    expect(describeCron("0 0 9 * * *")).toBeNull(); // a seconds field
    expect(describeCron("0 9 1 * 1")).toBeNull(); // day of month and weekday together
    expect(describeCron("0-30/5 9 * * *")).toBeNull();
    expect(describeSchedule({ kind: "cron", expr: "0 9 * 1 *" })).toBe("0 9 * 1 *");
  });

  it("says intervals, one-shots and times rules plainly, without the timezone", () => {
    expect(describeSchedule({ kind: "every", everyMs: 30 * MIN })).toBe("Every 30 minutes");
    expect(describeSchedule({ kind: "every", everyMs: HOUR })).toBe("Every hour");
    expect(describeSchedule({ kind: "every", everyMs: 2 * 24 * HOUR })).toBe("Every 2 days");
    expect(describeSchedule({ kind: "every", everyMs: 90 * MIN })).toBe("Every 90 minutes");
    expect(describeSchedule({ kind: "at", at: new Date(2026, 9, 14, 9, 0).toISOString() }, "en-GB"))
      .toBe("Once, Wed 14 Oct at 09:00");
    expect(describeSchedule({
      kind: "times",
      tz: "Europe/London",
      rules: [{ days: ["mon"], times: ["14:00", "16:00"] }, { days: ["thu"], times: ["13:00"] }],
    }, "en-GB")).toBe("Mon 14:00 and 16:00; Thu 13:00");
    expect(describeSchedule({ kind: "cron", expr: "0 7 * * *", tz: "Europe/London" }, "en-GB")).toBe("Every day at 07:00");
  });
});

describe("times", () => {
  it("counts down to the next run, compactly", () => {
    expect(formatUntil(NOW + 30_000, NOW)).toBe("in <1m");
    expect(formatUntil(NOW + 12 * MIN, NOW)).toBe("in 12m");
    expect(formatUntil(NOW + 3 * HOUR + 5 * MIN, NOW)).toBe("in 3h 5m");
    expect(formatUntil(NOW + 2 * HOUR, NOW)).toBe("in 2h");
    expect(formatUntil(NOW + 50 * HOUR, NOW)).toBe("in 2d");
    expect(formatUntil(NOW - MIN, NOW)).toBe("due now");
  });

  it("names the day only when it is not today", () => {
    expect(formatWhen(new Date(2026, 9, 13, 19, 0).getTime(), NOW, "en-GB")).toBe("19:00");
    expect(formatWhen(new Date(2026, 9, 14, 7, 0).getTime(), NOW, "en-GB")).toBe("Tomorrow 07:00");
    expect(formatWhen(new Date(2026, 9, 12, 7, 0).getTime(), NOW, "en-GB")).toBe("Yesterday 07:00");
    expect(formatWhen(new Date(2026, 9, 16, 7, 0).getTime(), NOW, "en-GB")).toBe("Fri 07:00");
    expect(formatWhen(new Date(2026, 10, 2, 7, 0).getTime(), NOW, "en-GB")).toBe("2 Nov 07:00");
  });
});

describe("one state per job", () => {
  it("ranks running over paused over failing over new and fine", () => {
    expect(jobHealth(job("a", { enabled: false }, { runningAtMs: NOW, lastRunStatus: "error" }))).toBe("running");
    expect(jobHealth(job("a", { enabled: false }, { lastRunStatus: "error" }))).toBe("paused");
    expect(jobHealth(job("a", {}, { lastRunStatus: "error" }))).toBe("failing");
    expect(jobHealth(job("a", {}, { lastRunStatus: "ok", consecutiveErrors: 2 }))).toBe("failing");
    expect(jobHealth(job("a"))).toBe("new");
    expect(jobHealth(job("a", {}, { lastStatus: "ok" }))).toBe("ok");
    expect(jobHealth(job("a", {}, { lastRunStatus: "skipped" }))).toBe("ok");
  });

  it("words a failing job by how many times in a row, with its error", () => {
    const view = jobView(job("a", {}, { lastRunStatus: "error", consecutiveErrors: 3, lastError: "\nModel refused\nstack" }), NOW);
    expect(view).toMatchObject({ tone: "failed", status: "Failed 3 times in a row", detail: "Model refused" });
    expect(jobView(job("a", {}, { lastRunStatus: "error", consecutiveErrors: 1 }), NOW).status).toBe("Failed");
  });

  it("says when a fine job ran, how long it took, and an undelivered result", () => {
    const view = jobView(job("a", {}, {
      lastRunStatus: "ok",
      lastRunAtMs: NOW - 2 * HOUR,
      lastDurationMs: 42_000,
      lastDeliveryStatus: "not-delivered",
    }), NOW);
    expect(view).toMatchObject({ tone: "done", status: "Done", detail: "Ran 2h ago · took 42s · not delivered" });
  });

  it("times a running job against its last run, as the Dashboard does", () => {
    const early = jobView(job("a", {}, { runningAtMs: NOW - 10_000, lastDurationMs: 40_000 }), NOW);
    expect(early.live?.bar).toEqual({ shape: "fill", fraction: 0.25 });
    expect(early.detail).toBe("Last time 40s");
    expect(early.status).toBe("About 30s left");
    const late = jobView(job("a", {}, { runningAtMs: NOW - 60_000, lastDurationMs: 40_000 }), NOW);
    expect(late.live?.bar).toEqual({ shape: "overrun" });
    expect(late.detail).toBe("Last time 40s");
    expect(late.status).toBe("Longer than last time");
    const first = jobView(job("a", {}, { runningAtMs: NOW - 5_000 }), NOW);
    expect(first.live?.bar).toEqual({ shape: "sweep" });
  });

  it("calls a stopped job paused and a new one unrun", () => {
    expect(jobView(job("a", { enabled: false }), NOW)).toMatchObject({ tone: "paused", status: "Paused" });
    expect(jobView(job("a"), NOW)).toMatchObject({ tone: "queued", status: "No runs yet" });
  });

  it("gives the next run or why there is none", () => {
    expect(nextRunView(job("a", { enabled: false }, { nextRunAtMs: NOW + MIN }), NOW)).toMatchObject({ label: "Paused", quiet: true });
    expect(nextRunView(job("a", {}, { runningAtMs: NOW }), NOW)).toMatchObject({ label: "Running" });
    expect(nextRunView(job("a"), NOW)).toMatchObject({ label: "–", quiet: true });
    expect(nextRunView(job("a", {}, { nextRunAtMs: NOW + 12 * MIN }), NOW)).toMatchObject({ label: "in 12m", quiet: false });
  });
});

describe("the strip of recent runs", () => {
  it("keeps each job's latest runs, oldest first, up to the cap", () => {
    const entries = [
      run("a", 5, "error"),
      run("b", 4, "ok"),
      run("a", 3, "ok"),
      run("a", 2, "skipped"),
      run("a", 1, "ok"),
    ];
    const byJob = recentOutcomesByJob(entries, 3);
    expect(byJob.get("a")).toEqual(["skipped", "done", "failed"]);
    expect(byJob.get("b")).toEqual(["done"]);
  });

  it("falls back to the job's own last outcome when its runs missed the page", () => {
    expect(stripOutcomes(job("a", {}, { lastRunStatus: "error" }), undefined)).toEqual(["failed"]);
    expect(stripOutcomes(job("a"), [])).toEqual([]);
    expect(stripOutcomes(job("a", {}, { lastRunStatus: "error" }), ["done"])).toEqual(["done"]);
  });

  it("names what the strip shows", () => {
    expect(describeOutcomes([])).toBe("No runs yet");
    expect(describeOutcomes(["done"])).toBe("Last run: 1 done");
    expect(describeOutcomes(["done", "failed", "done", "skipped"])).toBe("Last 4 runs: 2 done, 1 failed, 1 skipped");
  });

  it("finds the latest failure for the failing notice's link", () => {
    expect(latestFailure([run("a", 9, "ok"), run("a", 8, "error"), run("a", 7, "error")])?.ts).toBe(8);
    expect(latestFailure([run("a", 9, "ok")])).toBeUndefined();
  });
});

describe("the list", () => {
  const jobs = [
    job("up-late", { name: "Weekly digest" }, { lastRunStatus: "ok", nextRunAtMs: NOW + 5 * HOUR, lastRunAtMs: NOW - HOUR }),
    job("up-soon", { name: "Morning briefing" }, { nextRunAtMs: NOW + 10 * MIN, lastRunAtMs: NOW - 3 * HOUR }),
    job("broken", { name: "Inbox sweep" }, { lastRunStatus: "error", nextRunAtMs: NOW + HOUR }),
    job("busy", { name: "Report" }, { runningAtMs: NOW - MIN }),
    job("off", { name: "Quarterly tidy-up", enabled: false }, { lastRunStatus: "ok" }),
  ];

  it("groups running, needs attention, up next and paused, in that order", () => {
    const groups = groupJobs(jobs, "all", "next");
    expect(groups.map((group) => [group.label, group.jobs.map((item) => item.id)])).toEqual([
      ["Running now", ["busy"]],
      ["Needs attention", ["broken"]],
      ["Up next", ["up-soon", "up-late"]],
      ["Paused", ["off"]],
    ]);
  });

  it("filters by status and leaves empty groups out", () => {
    expect(groupJobs(jobs, "paused", "next").map((group) => group.key)).toEqual(["paused"]);
    expect(groupJobs(jobs, "attention", "next").map((group) => group.key)).toEqual(["attention"]);
    expect(groupJobs(jobs, "active", "next").map((group) => group.key)).toEqual(["running", "attention", "upcoming"]);
    expect(statusCounts(jobs)).toEqual({ all: 5, active: 4, attention: 1, paused: 1 });
  });

  it("sorts each group by next run, last run or name", () => {
    expect(groupJobs(jobs, "all", "last").find((group) => group.key === "upcoming")?.jobs.map((item) => item.id))
      .toEqual(["up-late", "up-soon"]);
    expect(groupJobs(jobs, "all", "name").find((group) => group.key === "upcoming")?.jobs.map((item) => item.name))
      .toEqual(["Morning briefing", "Weekly digest"]);
  });

  it("names the enabled job that runs soonest", () => {
    expect(nextUp(jobs, NOW)?.id).toBe("up-soon");
    expect(nextUp([job("off", { enabled: false }, { nextRunAtMs: NOW + MIN })], NOW)).toBeNull();
  });
});

describe("a job's page", () => {
  it("says where it runs, where its result goes and what happens when it fails", () => {
    expect(sessionTargetWords("isolated")).toBe("Its own session each run");
    expect(sessionTargetWords("main")).toBe("The agent's main chat");
    expect(sessionTargetWords("session:abc")).toBe("A saved session");
    expect(deliveryWords(job("a", { delivery: { mode: "announce", channel: "telegram", to: "ops" } }))).toBe("Posted to telegram, ops");
    expect(deliveryWords(job("a", { delivery: { mode: "webhook", to: "https://example.test" } }))).toBe("Sent to a webhook");
    expect(deliveryWords(job("a"))).toBe("Kept in its run history");
    expect(failureWords(job("a"))).toBe("A notice in its chat");
    expect(failureWords(job("a", { failureAlert: false }))).toBe("No notice");
    expect(failureWords(job("a", { failureAlert: { after: 3, channel: "slack" } })))
      .toBe("A notice in its chat, and an alert on slack after 3 failures in a row");
  });
});
