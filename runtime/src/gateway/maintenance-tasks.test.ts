import { describe, expect, it } from "vitest";
import {
  buildMaintenanceTasksList,
  describeMaintenanceTaskRefusal,
  MAINTENANCE_TASK_FAILURE_MESSAGE_MAX_CHARS,
  MAINTENANCE_TASK_REFUSALS,
  MAINTENANCE_TASK_STATUSES,
  maintenanceTaskStatus,
  type MaintenanceTaskTimings,
  type MaintenanceTaskView,
  toMaintenanceTaskTimings,
} from "./maintenance-tasks.js";

const HOUR = 60 * 60_000;
const NOW = Date.UTC(2026, 9, 17, 12, 0, 0);

function timings(overrides: Partial<MaintenanceTaskTimings> = {}): MaintenanceTaskTimings {
  return {
    runs: 0,
    failures: 0,
    totalMs: 0,
    averageMs: null,
    longestMs: null,
    syncMs: 0,
    longestSyncMs: null,
    ...overrides,
  };
}

function task(name: string, overrides: Partial<MaintenanceTaskView> = {}): MaintenanceTaskView {
  return {
    name,
    label: name,
    description: `What ${name} does.`,
    intervalMs: 60_000,
    pausable: true,
    status: "waiting",
    pausedAt: null,
    runningSince: null,
    runningLong: false,
    runNowRequestedAt: null,
    nextDueAt: NOW + 30_000,
    lastRun: null,
    lastFailure: null,
    thisHour: timings(),
    sinceStart: timings(),
    ...overrides,
  };
}

describe("maintenanceTaskStatus", () => {
  it("lets a pause win the slot over a run in flight, even one running long", () => {
    expect(maintenanceTaskStatus({ paused: true, running: true, runningLong: true })).toBe("paused");
    expect(maintenanceTaskStatus({ paused: true, running: false, runningLong: false })).toBe("paused");
  });

  it("says running long only for a run in flight past its ceiling", () => {
    expect(maintenanceTaskStatus({ paused: false, running: true, runningLong: true })).toBe("running-long");
    expect(maintenanceTaskStatus({ paused: false, running: true, runningLong: false })).toBe("running");
    // A stale flag with nothing in flight is not a running task.
    expect(maintenanceTaskStatus({ paused: false, running: false, runningLong: true })).toBe("waiting");
  });

  it("names its statuses highest precedence first", () => {
    expect(MAINTENANCE_TASK_STATUSES).toEqual(["paused", "running-long", "running", "waiting"]);
  });
});

describe("toMaintenanceTaskTimings", () => {
  it("averages over the runs and rounds every duration", () => {
    expect(
      toMaintenanceTaskTimings({ runs: 3, failures: 1, totalMs: 100.4, maxMs: 60.6, syncMs: 9.5, maxSyncMs: 4.2 }),
    ).toEqual({
      runs: 3,
      failures: 1,
      totalMs: 100,
      averageMs: 33,
      longestMs: 61,
      syncMs: 10,
      longestSyncMs: 4,
    });
  });

  it("reports no average or longest for a window with no runs, rather than a zero that reads as fast", () => {
    expect(toMaintenanceTaskTimings({ runs: 0, failures: 0, totalMs: 0, maxMs: 0, syncMs: 0, maxSyncMs: 0 })).toEqual(
      timings(),
    );
  });
});

describe("buildMaintenanceTasksList", () => {
  it("adds the scheduler's summary up from its tasks, with the synchronous share of each window", () => {
    const list = buildMaintenanceTasksList(
      {
        startedAt: NOW - 2 * HOUR,
        hourStartedAt: NOW - HOUR / 2,
        stopped: false,
        tasks: [
          task("media-cleanup", {
            thisHour: timings({ runs: 2, failures: 1, totalMs: 900, syncMs: 90 }),
            sinceStart: timings({ runs: 5, failures: 1, totalMs: 2_000, syncMs: 180 }),
          }),
          task("gateway-health-refresh", {
            pausable: false,
            status: "running-long",
            runningSince: NOW - 40_000,
            runningLong: true,
            thisHour: timings({ runs: 30, totalMs: 9_000, syncMs: 1_710 }),
            sinceStart: timings({ runs: 120, failures: 2, totalMs: 36_000, syncMs: 7_020 }),
          }),
          task("usage-retention-prune", { status: "paused", pausedAt: NOW - 1_000, nextDueAt: null }),
        ],
      },
      NOW,
    );

    expect(list.generatedAt).toBe(NOW);
    expect(list.summary).toEqual({
      thisHour: { windowMs: HOUR / 2, runs: 32, failures: 1, totalMs: 9_900, syncMs: 1_800, syncShare: 0.001 },
      sinceStart: { windowMs: 2 * HOUR, runs: 125, failures: 3, totalMs: 38_000, syncMs: 7_200, syncShare: 0.001 },
      tasks: 3,
      running: 1,
      runningLong: 1,
      paused: 1,
    });
    // The rows are passed through as the scheduler reported them, in its order.
    expect(list.tasks.map((row) => row.name)).toEqual([
      "media-cleanup",
      "gateway-health-refresh",
      "usage-retention-prune",
    ]);
  });

  // A paused task still finishing a run shows Paused, so it is one of the
  // paused tasks and not also one of the running ones: four busy tasks used to
  // read "3 running (1 of them running long), 2 paused".
  it("counts each task once, by the status its row shows", () => {
    const list = buildMaintenanceTasksList(
      {
        startedAt: NOW - HOUR,
        hourStartedAt: NOW - HOUR,
        stopped: false,
        tasks: [
          task("running", { status: "running", runningSince: NOW - 2_000 }),
          task("running-long", { status: "running-long", runningSince: NOW - 40_000, runningLong: true }),
          task("paused-finishing", {
            status: "paused",
            pausedAt: NOW - 1_000,
            runningSince: NOW - 50_000,
            runningLong: true,
            nextDueAt: null,
          }),
          task("paused", { status: "paused", pausedAt: NOW - 1_000, nextDueAt: null }),
          task("waiting"),
        ],
      },
      NOW,
    );

    expect(list.summary).toMatchObject({ tasks: 5, running: 2, runningLong: 1, paused: 2 });
    const byStatus = (status: string) => list.tasks.filter((row) => row.status === status).length;
    expect(list.summary.running).toBe(byStatus("running") + byStatus("running-long"));
    expect(list.summary.runningLong).toBe(byStatus("running-long"));
    expect(list.summary.paused).toBe(byStatus("paused"));
    // Running, paused and waiting add up to the rows.
    expect(list.summary.running + list.summary.paused + byStatus("waiting")).toBe(list.summary.tasks);
  });

  it("has no share for a window that has not started yet", () => {
    const list = buildMaintenanceTasksList({ startedAt: NOW, hourStartedAt: NOW + 5, stopped: false, tasks: [] }, NOW);
    expect(list.summary.thisHour).toEqual({
      windowMs: 0,
      runs: 0,
      failures: 0,
      totalMs: 0,
      syncMs: 0,
      syncShare: null,
    });
    expect(list.summary.sinceStart.syncShare).toBeNull();
  });

  it("cuts a long failure message to its limit and leaves a short one alone", () => {
    const long = "x".repeat(MAINTENANCE_TASK_FAILURE_MESSAGE_MAX_CHARS + 50);
    const list = buildMaintenanceTasksList(
      {
        startedAt: NOW - HOUR,
        hourStartedAt: NOW - HOUR,
        stopped: false,
        tasks: [
          task("long", { lastFailure: { at: NOW - 5, message: long } }),
          task("short", { lastFailure: { at: NOW - 5, message: "ENOENT: no such file" } }),
        ],
      },
      NOW,
    );
    const [first, second] = list.tasks;
    expect(first?.lastFailure?.message).toHaveLength(MAINTENANCE_TASK_FAILURE_MESSAGE_MAX_CHARS);
    expect(first?.lastFailure?.message.endsWith("…")).toBe(true);
    expect(first?.lastFailure?.at).toBe(NOW - 5);
    expect(second?.lastFailure?.message).toBe("ENOENT: no such file");
  });
});

describe("describeMaintenanceTaskRefusal", () => {
  it.each(MAINTENANCE_TASK_REFUSALS)("writes a sentence for %s", (refusal) => {
    const { message } = describeMaintenanceTaskRefusal(refusal, "media-cleanup", { label: "Media cleanup" });
    expect(message.length).toBeGreaterThan(10);
  });

  it("names the task by its label, and by the name asked for when there is no task", () => {
    expect(
      describeMaintenanceTaskRefusal("already_paused", "media-cleanup", { label: "Media cleanup" }).message,
    ).toContain('"Media cleanup"');
    expect(describeMaintenanceTaskRefusal("unknown_task", "media-clean", null).message).toContain('"media-clean"');
  });

  it("routes each refusal that has a way forward to the method that takes it", () => {
    const next = (refusal: (typeof MAINTENANCE_TASK_REFUSALS)[number]) =>
      describeMaintenanceTaskRefusal(refusal, "t", null).nextAction;
    expect(next("unknown_task")).toBe("maintenance.tasks.list");
    expect(next("not_pausable")).toBe("maintenance.tasks.runNow");
    expect(next("already_paused")).toBe("maintenance.tasks.resume");
    expect(next("not_paused")).toBeNull();
    expect(next("already_running")).toBeNull();
    expect(next("already_queued")).toBeNull();
    expect(next("scheduler_stopped")).toBeNull();
  });
});
