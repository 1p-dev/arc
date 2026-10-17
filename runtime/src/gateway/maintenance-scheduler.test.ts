/**
 * The gateway's maintenance jobs used to own a `setInterval` each, all created in
 * the same tick at boot, so any two of them coincided at every multiple of the
 * LCM of their periods and landed on the event loop as one stall (#13). These
 * pin the properties that replace that: one job at a time, never two in the same
 * tick, a failure or a slow job never stopping the others, a ceiling that
 * releases the queue from a run that never settles, a schedule on the monotonic
 * clock, an hourly summary line, and a stop that waits for every run in flight.
 * The second half pins the late-registration seam the timers started outside the
 * gateway's boot list join through, under those same properties.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetPeriodicTasksForTest } from "../infra/periodic-tasks.js";
import {
  __resetMaintenanceRegistrationsForTest,
  type MaintenanceJob,
  type MaintenanceScheduler,
  registerMaintenanceJob,
  startMaintenanceScheduler,
} from "./maintenance-scheduler.js";
import type { MaintenanceTaskView } from "./maintenance-tasks.js";

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * A job as these tests write it. The operator's label and description (#69)
 * are required on a real job; here they are filled in from the name unless a
 * test sets them.
 */
type TestJob = Omit<MaintenanceJob, "label" | "description"> & Partial<Pick<MaintenanceJob, "label" | "description">>;

const withCopy = (job: TestJob): MaintenanceJob => ({ label: job.name, description: `What ${job.name} does.`, ...job });

const register = (job: TestJob): (() => void) => registerMaintenanceJob(withCopy(job));

function createLog() {
  const info = vi.fn<(message: string) => void>();
  const warn = vi.fn<(message: string) => void>();
  const error = vi.fn<(message: string) => void>();
  return { info, warn, error, log: { info, warn, error } };
}

describe("startMaintenanceScheduler", () => {
  let scheduler: MaintenanceScheduler | null = null;

  const start = (jobs: TestJob[], log = createLog().log) => {
    scheduler = startMaintenanceScheduler({ jobs: jobs.map(withCopy), log });
    return scheduler;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-17T00:00:00Z"));
  });

  afterEach(() => {
    void scheduler?.stop({ timeoutMs: 0 });
    scheduler = null;
    vi.useRealTimers();
    __resetPeriodicTasksForTest();
  });

  it("runs two jobs due in the same tick one after the other, never concurrently", async () => {
    const events: string[] = [];
    start([
      {
        name: "slow-first",
        intervalMs: 60_000,
        initialDelayMs: 0,
        run: async () => {
          events.push(`slow-first:start@${Date.now()}`);
          await sleep(2_000);
          events.push(`slow-first:end@${Date.now()}`);
        },
      },
      {
        name: "second",
        intervalMs: 60_000,
        initialDelayMs: 0,
        run: () => {
          events.push(`second:start@${Date.now()}`);
        },
      },
    ]);
    const t0 = Date.now();

    await vi.advanceTimersByTimeAsync(1_000);
    // Both were due at t0; the second waits for the first to settle.
    expect(events).toEqual([`slow-first:start@${t0}`]);

    await vi.advanceTimersByTimeAsync(1_100);
    expect(events).toHaveLength(3);
    expect(events[1]).toBe(`slow-first:end@${t0 + 2_000}`);
    const secondStartedAt = Number(events[2]?.split("@")[1]);
    expect(events[2]?.startsWith("second:start@")).toBe(true);
    expect(secondStartedAt).toBeGreaterThanOrEqual(t0 + 2_000);
  });

  it("never starts the next job in the same tick as the one before", async () => {
    // Both are synchronous and due at the same moment. A timer the first job
    // queues must get to run before the second job starts: anything else means
    // the two ran back to back in one macrotask, the stall the scheduler exists
    // to prevent.
    const events: string[] = [];
    start([
      {
        name: "first",
        intervalMs: 60_000,
        initialDelayMs: 0,
        run: () => {
          events.push("first");
          setTimeout(() => events.push("timer queued by first"), 0);
        },
      },
      {
        name: "second",
        intervalMs: 60_000,
        initialDelayMs: 0,
        run: () => {
          events.push("second");
        },
      },
    ]);

    await vi.advanceTimersByTimeAsync(100);

    expect(events).toEqual(["first", "timer queued by first", "second"]);
  });

  it("runs due jobs in declaration order", async () => {
    const order: string[] = [];
    start(
      ["c", "a", "b"].map((name) => ({
        name,
        intervalMs: 60_000,
        initialDelayMs: 0,
        run: () => {
          order.push(name);
        },
      })),
    );

    await vi.advanceTimersByTimeAsync(100);

    expect(order).toEqual(["c", "a", "b"]);
  });

  it("logs a job that throws or rejects and carries on with the next one", async () => {
    const { log, error } = createLog();
    const ran: string[] = [];
    const onError = vi.fn<(err: unknown) => void>();
    const instance = start(
      [
        {
          name: "throws",
          intervalMs: 10_000,
          initialDelayMs: 0,
          run: () => {
            ran.push("throws");
            throw new Error("sync boom");
          },
        },
        {
          name: "rejects",
          intervalMs: 10_000,
          initialDelayMs: 0,
          run: async () => {
            ran.push("rejects");
            throw new Error("async boom");
          },
        },
        {
          name: "handles-its-own",
          intervalMs: 10_000,
          initialDelayMs: 0,
          run: () => {
            ran.push("handles-its-own");
            throw new Error("handled boom");
          },
          onError,
        },
        {
          name: "healthy",
          intervalMs: 10_000,
          initialDelayMs: 0,
          run: () => {
            ran.push("healthy");
          },
        },
      ],
      log,
    );

    await vi.advanceTimersByTimeAsync(100);

    expect(ran).toEqual(["throws", "rejects", "handles-its-own", "healthy"]);
    const lines = error.mock.calls.map(([line]) => line);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("evt=maintenance_job_failed name=throws");
    expect(lines[0]).toContain("sync boom");
    expect(lines[1]).toContain("evt=maintenance_job_failed name=rejects");
    expect(lines[1]).toContain("async boom");
    // A job with its own handler is not logged twice.
    expect(onError).toHaveBeenCalledTimes(1);
    expect(String(onError.mock.calls[0]?.[0])).toContain("handled boom");

    // A failure does not retire the job: it runs again on its interval.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ran.filter((name) => name === "throws")).toHaveLength(2);
    const stats = instance.snapshot().jobs.find((job) => job.name === "throws");
    expect(stats).toMatchObject({ runs: 2, failures: 2, lastOutcome: "failed", lastError: "sync boom" });
  });

  it("lets a slow job delay the others without dropping them or replaying their missed runs", async () => {
    const fastRuns: number[] = [];
    let slowFinishedAt = 0;
    start([
      {
        name: "slow",
        intervalMs: 60_000,
        initialDelayMs: 0,
        run: async () => {
          await sleep(10_000);
          slowFinishedAt = Date.now();
        },
      },
      {
        name: "fast",
        intervalMs: 1_000,
        run: () => {
          fastRuns.push(Date.now());
        },
      },
    ]);
    const t0 = Date.now();

    await vi.advanceTimersByTimeAsync(9_000);
    // Nine of its runs fell due while the slow job held the queue.
    expect(fastRuns).toEqual([]);

    await vi.advanceTimersByTimeAsync(1_100);
    expect(slowFinishedAt).toBe(t0 + 10_000);
    // Delayed, not dropped -- and the missed runs are coalesced into one.
    expect(fastRuns).toHaveLength(1);
    expect(fastRuns[0]).toBeGreaterThanOrEqual(slowFinishedAt);

    // Then it is back on its own cadence.
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fastRuns).toHaveLength(4);
  });

  it("schedules an overrunning job one interval after it finished, not back to back", async () => {
    const starts: number[] = [];
    start([
      {
        name: "overruns",
        intervalMs: 5_000,
        initialDelayMs: 0,
        ceilingMs: 60_000,
        run: async () => {
          starts.push(Date.now());
          await sleep(8_000);
        },
      },
    ]);
    const t0 = Date.now();

    await vi.advanceTimersByTimeAsync(20_000);

    // Start-to-start would have made it due again at t0 + 5s, three seconds
    // before it even finished.
    expect(starts).toEqual([t0, t0 + 8_000 + 5_000]);
  });

  it("warns while a run is past its ceiling, at a doubling gap, and when it finishes", async () => {
    const { log, warn } = createLog();
    const instance = start(
      [
        {
          name: "over-ceiling",
          intervalMs: 60_000,
          initialDelayMs: 0,
          ceilingMs: 1_000,
          run: () => sleep(5_000),
        },
        {
          name: "under-ceiling",
          intervalMs: 60_000,
          initialDelayMs: 0,
          ceilingMs: 1_000,
          run: () => sleep(500),
        },
      ],
      log,
    );

    await vi.advanceTimersByTimeAsync(1_500);
    // Still running: the warning cannot wait for the end, because a run that
    // never settles would never be reported.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain(
      "evt=maintenance_job_over_ceiling name=over-ceiling state=running elapsedMs=1000 ceilingMs=1000",
    );
    expect(warn.mock.calls[0]?.[0]).toContain("the queue moves on without it");

    await vi.advanceTimersByTimeAsync(5_000);
    const lines = warn.mock.calls.map(([line]) => line);
    // Repeated while it runs, each gap twice the last, so a long hang stays in
    // the log without filling it.
    expect(lines).toEqual([
      expect.stringContaining("name=over-ceiling state=running elapsedMs=1000"),
      expect.stringContaining("name=over-ceiling state=running elapsedMs=2000"),
      expect.stringContaining("name=over-ceiling state=running elapsedMs=4000"),
      expect.stringContaining("evt=maintenance_job_over_ceiling name=over-ceiling state=finished durationMs=5000"),
    ]);
    expect(lines[1]).toContain("still running");

    const byName = Object.fromEntries(instance.snapshot().jobs.map((job) => [job.name, job]));
    expect(byName["over-ceiling"]).toMatchObject({
      runs: 1,
      overCeiling: 1,
      lastDurationMs: 5_000,
      inFlightSince: null,
      overrunning: false,
    });
    // The job under its ceiling ran too, and was never reported.
    expect(byName["under-ceiling"]).toMatchObject({ runs: 1, overCeiling: 0, lastDurationMs: 500 });
  });

  it("releases the queue when a run passes its ceiling, so a job that never settles stops none of the others", async () => {
    const { log, warn } = createLog();
    const hungStarts: number[] = [];
    const otherRuns: number[] = [];
    const instance = start(
      [
        {
          name: "hangs",
          intervalMs: 10_000,
          initialDelayMs: 0,
          ceilingMs: 30_000,
          run: () => {
            hungStarts.push(Date.now());
            return new Promise<void>(() => {});
          },
        },
        {
          name: "other",
          intervalMs: 5_000,
          initialDelayMs: 0,
          run: () => {
            otherRuns.push(Date.now());
          },
        },
      ],
      log,
    );
    const t0 = Date.now();

    await vi.advanceTimersByTimeAsync(29_000);
    // Within its ceiling the hung run holds the queue, as any run does.
    expect(otherRuns).toEqual([]);
    expect(instance.snapshot().running).toEqual({ name: "hangs", startedAt: t0 });

    await vi.advanceTimersByTimeAsync(2_000);
    // Past it, the queue moves on.
    expect(otherRuns).toHaveLength(1);
    expect(otherRuns[0]).toBeGreaterThanOrEqual(t0 + 30_000);
    expect(warn.mock.calls[0]?.[0]).toContain("evt=maintenance_job_over_ceiling name=hangs state=running");

    await vi.advanceTimersByTimeAsync(60_000);
    // The other job is back on its own cadence ...
    expect(otherRuns.length).toBeGreaterThanOrEqual(12);
    // ... and the hung job is never started again over its own run, though its
    // interval passed many times.
    expect(hungStarts).toEqual([t0]);
    const snapshot = instance.snapshot();
    expect(snapshot.running).toBeNull();
    expect(snapshot.jobs.find((job) => job.name === "hangs")).toMatchObject({
      runs: 0,
      inFlightSince: t0,
      overrunning: true,
    });
  });

  it("starts an overrunning job again only once its run settles, one interval after it finished", async () => {
    const starts: number[] = [];
    let finishRun = () => {};
    start([
      {
        name: "late",
        intervalMs: 10_000,
        initialDelayMs: 0,
        ceilingMs: 1_000,
        run: () => {
          starts.push(Date.now());
          if (starts.length > 1) {
            return undefined;
          }
          return new Promise<void>((resolve) => {
            finishRun = resolve;
          });
        },
      },
    ]);
    const t0 = Date.now();

    await vi.advanceTimersByTimeAsync(40_000);
    expect(starts).toEqual([t0]);

    finishRun();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(starts).toEqual([t0]);

    await vi.advanceTimersByTimeAsync(1_100);
    expect(starts).toHaveLength(2);
    expect(starts[1]).toBeGreaterThanOrEqual(t0 + 40_000 + 10_000);
  });

  it("records each job's duration and last run for diagnostics", async () => {
    const instance = start([
      {
        name: "measured",
        intervalMs: 60_000,
        initialDelayMs: 0,
        run: () => sleep(250),
      },
      {
        name: "not-yet-due",
        intervalMs: 60_000,
        run: () => {},
      },
    ]);
    const t0 = Date.now();

    await vi.advanceTimersByTimeAsync(100);
    expect(instance.snapshot().running).toEqual({ name: "measured", startedAt: t0 });

    await vi.advanceTimersByTimeAsync(200);
    const snapshot = instance.snapshot();
    expect(snapshot.running).toBeNull();
    expect(snapshot.jobs).toEqual([
      expect.objectContaining({
        name: "measured",
        intervalMs: 60_000,
        runs: 1,
        lastStartedAt: t0,
        lastDurationMs: 250,
        maxDurationMs: 250,
        lastOutcome: "ok",
        nextDueAt: t0 + 60_000,
      }),
      expect.objectContaining({
        name: "not-yet-due",
        runs: 0,
        lastStartedAt: null,
        lastDurationMs: null,
        nextDueAt: t0 + 60_000,
      }),
    ]);
  });

  it("stop() waits for the running job to finish, and nothing runs after it", async () => {
    const ran: string[] = [];
    const instance = start([
      {
        name: "running-at-stop",
        intervalMs: 1_000,
        initialDelayMs: 0,
        run: async () => {
          ran.push("running-at-stop");
          await sleep(3_000);
          ran.push("running-at-stop:end");
        },
      },
      {
        name: "queued-behind-it",
        intervalMs: 1_000,
        initialDelayMs: 0,
        run: () => {
          ran.push("queued-behind-it");
        },
      },
    ]);

    await vi.advanceTimersByTimeAsync(500);
    let settled: unknown = null;
    const stopping = instance.stop().then((result) => {
      settled = result;
    });

    await vi.advanceTimersByTimeAsync(2_000);
    expect(settled).toBeNull();

    await vi.advanceTimersByTimeAsync(1_000);
    await stopping;
    expect(settled).toEqual({ timedOut: false, running: [] });
    expect(ran).toEqual(["running-at-stop", "running-at-stop:end"]);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(ran).toEqual(["running-at-stop", "running-at-stop:end"]);
    expect(instance.snapshot().stopped).toBe(true);
    // A second stop is the same stop.
    await expect(instance.stop()).resolves.toEqual({ timedOut: false, running: [] });
  });

  it("stop() gives up on a job that never settles after its timeout", async () => {
    const { log, warn } = createLog();
    const instance = start(
      [
        {
          name: "hangs",
          intervalMs: 60_000,
          initialDelayMs: 0,
          ceilingMs: 60_000,
          run: () => new Promise<void>(() => {}),
        },
      ],
      log,
    );

    await vi.advanceTimersByTimeAsync(100);
    const stopping = instance.stop({ timeoutMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(stopping).resolves.toEqual({ timedOut: true, running: ["hangs"] });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("evt=maintenance_stop_timed_out name=hangs");
  });

  it("stop() also waits for a run that passed its ceiling and released the queue", async () => {
    let finishOverrun = () => {};
    let finishHolder = () => {};
    const instance = start([
      {
        name: "overruns",
        intervalMs: 60_000,
        initialDelayMs: 0,
        ceilingMs: 1_000,
        run: () =>
          new Promise<void>((resolve) => {
            finishOverrun = resolve;
          }),
      },
      {
        name: "holds-the-queue",
        intervalMs: 60_000,
        initialDelayMs: 0,
        ceilingMs: 60_000,
        run: () =>
          new Promise<void>((resolve) => {
            finishHolder = resolve;
          }),
      },
    ]);

    await vi.advanceTimersByTimeAsync(1_500);
    expect(instance.snapshot().running?.name).toBe("holds-the-queue");
    let settled: unknown = null;
    const stopping = instance.stop({ timeoutMs: 10_000 }).then((result) => {
      settled = result;
    });

    finishHolder();
    await vi.advanceTimersByTimeAsync(1_000);
    // The run holding the queue is done; the released one is still in flight.
    expect(settled).toBeNull();

    finishOverrun();
    await vi.advanceTimersByTimeAsync(0);
    await stopping;
    expect(settled).toEqual({ timedOut: false, running: [] });
  });

  it("stop() with nothing running resolves at once", async () => {
    const ran = vi.fn();
    const instance = start([{ name: "idle", intervalMs: 60_000, run: ran }]);

    await expect(instance.stop()).resolves.toEqual({ timedOut: false, running: [] });

    await vi.advanceTimersByTimeAsync(120_000);
    expect(ran).not.toHaveBeenCalled();
  });

  it("skips a job declared with an unusable interval or a duplicate name, and runs the rest", async () => {
    const { log, error } = createLog();
    const ran: string[] = [];
    const job = (name: string, intervalMs: number): TestJob => ({
      name,
      intervalMs,
      initialDelayMs: 0,
      run: () => {
        ran.push(name);
      },
    });
    const instance = start([job("zero", 0), job("nan", Number.NaN), job("ok", 1_000), job("ok", 1_000)], log);

    await vi.advanceTimersByTimeAsync(100);

    expect(ran).toEqual(["ok"]);
    expect(instance.snapshot().jobs.map((stats) => stats.name)).toEqual(["ok"]);
    const lines = error.mock.calls.map(([line]) => line);
    expect(lines).toEqual([
      expect.stringContaining("evt=maintenance_job_rejected name=zero reason=invalid_timing"),
      expect.stringContaining("evt=maintenance_job_rejected name=nan reason=invalid_timing"),
      expect.stringContaining("evt=maintenance_job_rejected name=ok reason=duplicate_name"),
    ]);
  });

  it("keeps a job's due time when the wall clock steps backwards", async () => {
    // A temp sweep due in a minute must not wait an hour because the wall clock
    // stepped back an hour.
    const runs: number[] = [];
    start([
      {
        name: "clock-step",
        intervalMs: 60 * 60_000,
        run: () => {
          runs.push(Date.now());
        },
      },
    ]);

    await vi.advanceTimersByTimeAsync(59 * 60_000);
    vi.setSystemTime(Date.now() - 60 * 60_000);
    await vi.advanceTimersByTimeAsync(60_000 + 100);

    expect(runs).toHaveLength(1);
  });

  it("does not count a wall-clock step forward into a run's duration", async () => {
    const { log, warn } = createLog();
    const instance = start(
      [
        {
          name: "clock-jumps",
          intervalMs: 60_000,
          initialDelayMs: 0,
          run: async () => {
            vi.setSystemTime(Date.now() + 60 * 60_000);
            await sleep(100);
          },
        },
      ],
      log,
    );

    await vi.advanceTimersByTimeAsync(200);

    expect(warn).not.toHaveBeenCalled();
    expect(instance.snapshot().jobs[0]).toMatchObject({ runs: 1, lastDurationMs: 100, overCeiling: 0 });
  });

  it("writes one summary line an hour with each job's runs, durations and synchronous prefix", async () => {
    const { log, info } = createLog();
    start(
      [
        {
          name: "sync-work",
          intervalMs: 10 * 60_000,
          initialDelayMs: 0,
          // Forty milliseconds of synchronous work, on the fake clock.
          run: () => {
            vi.advanceTimersByTime(40);
          },
        },
        {
          name: "waits",
          intervalMs: 10 * 60_000,
          initialDelayMs: 0,
          run: () => sleep(500),
        },
      ],
      log,
    );

    await vi.advanceTimersByTimeAsync(59 * 60_000);
    expect(info).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(info).toHaveBeenCalledTimes(1);
    const line = info.mock.calls[0]?.[0] ?? "";
    expect(line).toMatch(/^evt=maintenance_summary windowMs=36000\d\d totalMs=\d+ syncMs=280 /);
    expect(line).toContain("sync-work=runs:7,failures:0,totalMs:280,maxMs:40,maxSyncMs:40");
    expect(line).toContain("waits=runs:6,failures:0,totalMs:3000,maxMs:500,maxSyncMs:0");

    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(info).toHaveBeenCalledTimes(2);
  });
});

/**
 * Most of the timers #13 still has to move start outside the gateway's boot list
 * (a plugin service's start(), a boot module, a feature armed on first use), so
 * they join the running scheduler late, and a plugin's stop() takes them out.
 */
describe("registerMaintenanceJob", () => {
  const started: MaintenanceScheduler[] = [];

  const track = (instance: MaintenanceScheduler) => {
    started.push(instance);
    return instance;
  };
  // The gateway's scheduler: the one registrations go to.
  const startGateway = (jobs: TestJob[] = [], log = createLog().log) =>
    track(startMaintenanceScheduler({ jobs: jobs.map(withCopy), log, acceptRegistrations: true }));

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-17T00:00:00Z"));
    __resetMaintenanceRegistrationsForTest();
  });

  afterEach(() => {
    for (const instance of started.splice(0)) {
      void instance.stop({ timeoutMs: 0 });
    }
    __resetMaintenanceRegistrationsForTest();
    vi.useRealTimers();
    __resetPeriodicTasksForTest();
  });

  it("holds a job registered before the gateway's scheduler starts, and runs it from the start behind the boot list", async () => {
    const order: string[] = [];
    register({
      name: "registered-early",
      intervalMs: 60_000,
      initialDelayMs: 0,
      run: () => {
        order.push("registered-early");
      },
    });
    // A scheduler that does not take registrations leaves it waiting.
    const plain = track(startMaintenanceScheduler({ jobs: [], log: createLog().log }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(order).toEqual([]);
    expect(plain.snapshot().jobs).toEqual([]);

    const gateway = startGateway([
      {
        name: "boot",
        intervalMs: 60_000,
        initialDelayMs: 0,
        run: () => {
          order.push("boot");
        },
      },
    ]);
    await vi.advanceTimersByTimeAsync(100);
    // Due since before the start, it still waits its turn behind the boot list.
    expect(order).toEqual(["boot", "registered-early"]);
    expect(gateway.snapshot().jobs.map((job) => job.name)).toEqual(["boot", "registered-early"]);

    // And then it is on its own interval.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(order.filter((name) => name === "registered-early")).toHaveLength(2);
  });

  it("counts a held job's initial delay from its registration, as its own timer would have", async () => {
    const runs: number[] = [];
    const t0 = Date.now();
    register({
      name: "held",
      intervalMs: 60_000,
      initialDelayMs: 10_000,
      run: () => {
        runs.push(Date.now());
      },
    });

    await vi.advanceTimersByTimeAsync(4_000);
    startGateway();
    await vi.advanceTimersByTimeAsync(5_900);
    expect(runs).toEqual([]);

    await vi.advanceTimersByTimeAsync(200);
    expect(runs).toEqual([t0 + 10_000]);
  });

  it("never runs a held job unregistered before the start, and frees its name", async () => {
    const withdrawn = vi.fn();
    const unregister = register({
      name: "withdrawn",
      intervalMs: 1_000,
      initialDelayMs: 0,
      run: withdrawn,
    });
    unregister();
    unregister();

    const gateway = startGateway();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(withdrawn).not.toHaveBeenCalled();
    expect(gateway.snapshot().jobs).toEqual([]);

    const again = vi.fn();
    register({ name: "withdrawn", intervalMs: 1_000, initialDelayMs: 0, run: again });
    await vi.advanceTimersByTimeAsync(100);
    expect(again).toHaveBeenCalledTimes(1);
    expect(withdrawn).not.toHaveBeenCalled();
  });

  it("joins a job registered while the scheduler runs with its own interval, initial delay and ceiling", async () => {
    const { log, warn } = createLog();
    const starts: number[] = [];
    const gateway = startGateway([{ name: "boot", intervalMs: 60_000, run: () => {} }], log);
    await vi.advanceTimersByTimeAsync(5_000);

    const registeredAt = Date.now();
    register({
      name: "late",
      intervalMs: 10_000,
      initialDelayMs: 2_000,
      ceilingMs: 1_000,
      run: async () => {
        starts.push(Date.now());
        await sleep(1_500);
      },
    });

    await vi.advanceTimersByTimeAsync(1_900);
    expect(starts).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(starts).toEqual([registeredAt + 2_000]);

    // Its own ceiling, not the default thirty seconds.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(warn.mock.calls[0]?.[0]).toContain(
      "evt=maintenance_job_over_ceiling name=late state=running elapsedMs=1000 ceilingMs=1000",
    );

    // Its own interval, start to start.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(starts).toEqual([registeredAt + 2_000, registeredAt + 12_000]);
    expect(gateway.snapshot().jobs.find((job) => job.name === "late")).toMatchObject({
      intervalMs: 10_000,
      ceilingMs: 1_000,
      runs: 1,
    });
  });

  it("never starts a late job while another run holds the queue, nor in the same tick as the job before it", async () => {
    const events: string[] = [];
    startGateway([
      {
        name: "holder",
        intervalMs: 60_000,
        initialDelayMs: 0,
        run: async () => {
          events.push(`holder:start@${Date.now()}`);
          await sleep(2_000);
          events.push(`holder:end@${Date.now()}`);
        },
      },
      {
        name: "first",
        intervalMs: 60_000,
        initialDelayMs: 0,
        run: () => {
          events.push("first");
          setTimeout(() => events.push("timer queued by first"), 0);
          // Registered from inside another job's run, and due at once.
          register({
            name: "late-from-inside",
            intervalMs: 60_000,
            initialDelayMs: 0,
            run: () => {
              events.push("late-from-inside");
            },
          });
        },
      },
    ]);
    const t0 = Date.now();

    await vi.advanceTimersByTimeAsync(500);
    register({
      name: "late-while-held",
      intervalMs: 60_000,
      initialDelayMs: 0,
      run: () => {
        events.push("late-while-held");
      },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    // Due for a second already, it waits for the run holding the queue.
    expect(events).toEqual([`holder:start@${t0}`]);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(events).toEqual([
      `holder:start@${t0}`,
      `holder:end@${t0 + 2_000}`,
      "first",
      // A timer queued during the run before it gets its turn first: the late
      // job starts in a tick of its own.
      "timer queued by first",
      // Earliest due first, so the job registered from inside "first" comes last.
      "late-while-held",
      "late-from-inside",
    ]);
  });

  it("lets a job unregistered mid-run finish that run, holding the queue as before, and never schedules it again", async () => {
    const events: string[] = [];
    const gateway = startGateway([
      {
        name: "behind-it",
        intervalMs: 60_000,
        initialDelayMs: 1_000,
        run: () => {
          events.push(`behind-it@${Date.now()}`);
        },
      },
    ]);
    const t0 = Date.now();
    const unregister = register({
      name: "leaving",
      intervalMs: 5_000,
      initialDelayMs: 0,
      run: async () => {
        events.push(`leaving:start@${Date.now()}`);
        await sleep(3_000);
        events.push(`leaving:end@${Date.now()}`);
      },
    });

    await vi.advanceTimersByTimeAsync(1_500);
    unregister();
    expect(gateway.snapshot().jobs.map((job) => job.name)).toEqual(["behind-it"]);
    // The run in flight is let finish, not abandoned: it still holds the queue.
    expect(gateway.snapshot().running?.name).toBe("leaving");

    await vi.advanceTimersByTimeAsync(2_000);
    expect(events.map((event) => event.split("@")[0])).toEqual(["leaving:start", "leaving:end", "behind-it"]);
    expect(events[1]).toBe(`leaving:end@${t0 + 3_000}`);
    expect(Number(events[2]?.split("@")[1])).toBeGreaterThanOrEqual(t0 + 3_000);

    // Its five-second interval passes many times over, and it never runs again.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events.filter((event) => event.startsWith("leaving:start"))).toHaveLength(1);
    // A second call is harmless.
    unregister();
    expect(gateway.snapshot().jobs.map((job) => job.name)).toEqual(["behind-it"]);
  });

  it("stop() still waits for the run of a job unregistered while it ran", async () => {
    let finishRun = () => {};
    const gateway = startGateway();
    const unregister = register({
      name: "leaving",
      intervalMs: 60_000,
      initialDelayMs: 0,
      run: () =>
        new Promise<void>((resolve) => {
          finishRun = resolve;
        }),
    });
    await vi.advanceTimersByTimeAsync(100);
    unregister();

    let settled: unknown = null;
    const stopping = gateway.stop({ timeoutMs: 10_000 }).then((result) => {
      settled = result;
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toBeNull();

    finishRun();
    await vi.advanceTimersByTimeAsync(0);
    await stopping;
    expect(settled).toEqual({ timedOut: false, running: [] });
  });

  it("starts a job registered again under the same name only once the previous registration's run settles", async () => {
    // A plugin hot reload: stop() takes the old job out while its run is still
    // going past its ceiling, and start() registers the new one at once.
    const starts: string[] = [];
    let finishOld = () => {};
    startGateway();
    const unregisterOld = register({
      name: "reloaded",
      intervalMs: 60_000,
      initialDelayMs: 0,
      ceilingMs: 1_000,
      run: () => {
        starts.push(`old@${Date.now()}`);
        return new Promise<void>((resolve) => {
          finishOld = resolve;
        });
      },
    });
    const t0 = Date.now();
    await vi.advanceTimersByTimeAsync(2_000);

    unregisterOld();
    register({
      name: "reloaded",
      intervalMs: 60_000,
      initialDelayMs: 0,
      run: () => {
        starts.push(`new@${Date.now()}`);
      },
    });
    await vi.advanceTimersByTimeAsync(10_000);
    // The queue moved on from the old run at its ceiling, but the new job does
    // not start over it.
    expect(starts).toEqual([`old@${t0}`]);

    finishOld();
    await vi.advanceTimersByTimeAsync(100);
    expect(starts).toHaveLength(2);
    expect(starts[1]?.startsWith("new@")).toBe(true);
    expect(Number(starts[1]?.split("@")[1])).toBeGreaterThanOrEqual(t0 + 12_000);
  });

  it("refuses a second registration of a name until the first is unregistered", () => {
    const run = () => {};
    const unregisterHeld = register({ name: "twice", intervalMs: 1_000, run });
    // While it is held for a scheduler that has not started ...
    expect(() => register({ name: "twice", intervalMs: 1_000, run })).toThrow(
      'Maintenance job "twice" is already registered. Call the unregister function its registration returned before registering it again',
    );

    startGateway([{ name: "boot-job", intervalMs: 1_000, run }]);
    // ... once it has joined the running one ...
    expect(() => register({ name: "twice", intervalMs: 1_000, run })).toThrow(
      'Maintenance job "twice" is already registered',
    );
    // ... and for a name a boot job has.
    expect(() => register({ name: "boot-job", intervalMs: 1_000, run })).toThrow(
      'Maintenance job "boot-job" is already registered',
    );

    unregisterHeld();
    expect(() => register({ name: "twice", intervalMs: 1_000, run })).not.toThrow();
  });

  it("refuses a registration with unusable timing, and holds no name for it", () => {
    const run = () => {};
    expect(() => register({ name: "bad", intervalMs: 0, run })).toThrow(
      'Maintenance job "bad" cannot be registered: its timing is unusable (intervalMs=0 initialDelayMs=0 ceilingMs=30000)',
    );
    startGateway();
    expect(() => register({ name: "bad", intervalMs: 1_000, ceilingMs: Number.NaN, run })).toThrow("ceilingMs=NaN");
    expect(() => register({ name: "bad", intervalMs: 1_000, initialDelayMs: -1, run })).toThrow("initialDelayMs=-1");
    expect(() => register({ name: "bad", intervalMs: 1_000, run })).not.toThrow();
  });

  it("rejects a held registration whose name a boot job already has, and keeps the boot job", async () => {
    const { log, error } = createLog();
    const heldRun = vi.fn();
    const bootRun = vi.fn();
    const unregister = register({
      name: "shared-name",
      intervalMs: 1_000,
      initialDelayMs: 0,
      run: heldRun,
    });

    const gateway = startGateway([{ name: "shared-name", intervalMs: 1_000, initialDelayMs: 0, run: bootRun }], log);
    await vi.advanceTimersByTimeAsync(100);

    expect(bootRun).toHaveBeenCalledTimes(1);
    expect(heldRun).not.toHaveBeenCalled();
    expect(error.mock.calls.map(([line]) => line)).toEqual([
      expect.stringContaining(
        "evt=maintenance_job_rejected name=shared-name reason=duplicate_name source=registration",
      ),
    ]);
    // Its unregister must not take the boot job out.
    unregister();
    expect(gateway.snapshot().jobs.map((job) => job.name)).toEqual(["shared-name"]);
  });

  // Tenants restart in process, and most registered timers belong to owners that
  // start once per process: a job that ended with the scheduler it joined would
  // end at the first restart, for good.
  it("hands the jobs registered on a scheduler that stops to the next one, each next due where it was", async () => {
    const runs: number[] = [];
    const t0 = Date.now();
    const first = startGateway();
    register({
      name: "process-wide",
      intervalMs: 60_000,
      initialDelayMs: 0,
      run: () => {
        runs.push(Date.now() - t0);
      },
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(runs).toEqual([0]);

    await first.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    const second = startGateway();
    expect(second.snapshot().jobs.map((job) => job.name)).toEqual(["process-wide"]);

    // Not run again at the second start: still due one interval after the last run.
    await vi.advanceTimersByTimeAsync(19_900);
    expect(runs).toEqual([0]);
    await vi.advanceTimersByTimeAsync(200);
    expect(runs).toEqual([0, 60_000]);
  });

  it("counts a job in flight at the stop as due one interval after that run started", async () => {
    const starts: number[] = [];
    const t0 = Date.now();
    const first = startGateway();
    register({
      name: "slow",
      intervalMs: 60_000,
      initialDelayMs: 0,
      run: async () => {
        starts.push(Date.now() - t0);
        await sleep(5_000);
      },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    void first.stop({ timeoutMs: 0 });

    // The second scheduler starts while the first one's run is still going.
    await vi.advanceTimersByTimeAsync(1_000);
    startGateway();
    await vi.advanceTimersByTimeAsync(57_900);
    expect(starts).toEqual([0]);
    await vi.advanceTimersByTimeAsync(200);
    expect(starts).toEqual([0, 60_000]);
  });

  it("holds a job registered while no gateway scheduler runs, after one has stopped, for the next", async () => {
    const run = vi.fn();
    const first = startGateway();
    await first.stop();

    register({ name: "between-restarts", intervalMs: 1_000, initialDelayMs: 0, run });
    // Held, so the name is taken.
    expect(() => register({ name: "between-restarts", intervalMs: 1_000, initialDelayMs: 0, run })).toThrow(
      /already registered/,
    );
    await vi.advanceTimersByTimeAsync(10_000);
    expect(run).not.toHaveBeenCalled();
    expect(first.snapshot().jobs).toEqual([]);

    startGateway();
    await vi.advanceTimersByTimeAsync(100);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("never runs a held job taken out before the next scheduler starts, and frees its name", async () => {
    const { log, info } = createLog();
    const run = vi.fn();
    const first = startGateway([], log);
    const unregister = register({ name: "owner-stopped", intervalMs: 1_000, initialDelayMs: 0, run });
    await vi.advanceTimersByTimeAsync(100);
    expect(run).toHaveBeenCalledTimes(1);

    // The gateway's close stops the scheduler first and the owners after it.
    await first.stop();
    expect(info.mock.calls.map(([line]) => line)).toContain(
      "evt=maintenance_registrations_held names=owner-stopped reason=scheduler_stopped; they join the next gateway scheduler",
    );
    unregister();
    unregister();

    const second = startGateway();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(run).toHaveBeenCalledTimes(1);
    expect(second.snapshot().jobs).toEqual([]);

    const again = vi.fn();
    register({ name: "owner-stopped", intervalMs: 1_000, initialDelayMs: 0, run: again });
    await vi.advanceTimersByTimeAsync(100);
    expect(again).toHaveBeenCalledTimes(1);
  });
});

/**
 * Admin > Background Tasks (#69): the scheduler's read model and the operator's
 * Pause, Resume and Run now, as the header of `maintenance-tasks.ts` defines
 * them, under the rules above.
 */
describe("the operator's controls", () => {
  const started: MaintenanceScheduler[] = [];

  const start = (jobs: TestJob[], opts: { log?: ReturnType<typeof createLog>["log"]; gateway?: boolean } = {}) => {
    const instance = startMaintenanceScheduler({
      jobs: jobs.map(withCopy),
      log: opts.log ?? createLog().log,
      acceptRegistrations: opts.gateway ?? false,
    });
    started.push(instance);
    return instance;
  };

  const task = (instance: MaintenanceScheduler, name: string): MaintenanceTaskView => {
    const found = instance.tasks.listTasks().tasks.find((candidate) => candidate.name === name);
    if (!found) {
      throw new Error(`no task named ${name}`);
    }
    return found;
  };

  const NO_RUNS = {
    runs: 0,
    failures: 0,
    totalMs: 0,
    averageMs: null,
    longestMs: null,
    syncMs: 0,
    longestSyncMs: null,
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-17T00:00:00Z"));
    __resetMaintenanceRegistrationsForTest();
  });

  afterEach(() => {
    for (const instance of started.splice(0)) {
      void instance.stop({ timeoutMs: 0 });
    }
    __resetMaintenanceRegistrationsForTest();
    vi.useRealTimers();
    __resetPeriodicTasksForTest();
  });

  it("will not take a job without the operator's label and description", () => {
    // @ts-expect-error -- a job has to say what it is called and what it does.
    const unnamed: MaintenanceJob = { name: "unnamed", intervalMs: 1_000, run: () => {} };
    expect(unnamed.name).toBe("unnamed");
  });

  it("lists every job in declaration order with its label, description, interval and whether it may be paused", () => {
    const t0 = Date.now();
    const instance = start([
      {
        name: "health",
        label: "Health check",
        description: "Checks health.",
        pausable: false,
        intervalMs: 60_000,
        run: () => {},
      },
      {
        name: "sweep",
        label: "Sweep",
        description: "Sweeps.",
        intervalMs: 300_000,
        initialDelayMs: 10_000,
        run: () => {},
      },
    ]);

    const list = instance.tasks.listTasks();
    expect(list).toMatchObject({ startedAt: t0, hourStartedAt: t0, stopped: false });
    expect(list.tasks).toEqual([
      {
        name: "health",
        label: "Health check",
        description: "Checks health.",
        intervalMs: 60_000,
        pausable: false,
        status: "waiting",
        pausedAt: null,
        runningSince: null,
        runningLong: false,
        runNowRequestedAt: null,
        nextDueAt: t0 + 60_000,
        lastRun: null,
        lastFailure: null,
        thisHour: NO_RUNS,
        sinceStart: NO_RUNS,
      },
      expect.objectContaining({ name: "sweep", label: "Sweep", pausable: true, nextDueAt: t0 + 10_000 }),
    ]);
  });

  it("reports times as wall-clock time while it schedules on the monotonic clock", async () => {
    const run = vi.fn();
    const instance = start([{ name: "clock", intervalMs: 60_000, run }]);
    const t0 = Date.now();
    expect(task(instance, "clock").nextDueAt).toBe(t0 + 60_000);

    vi.setSystemTime(t0 - 60 * 60_000);
    // Still due in a minute, read on the wall clock as it now stands.
    expect(task(instance, "clock").nextDueAt).toBe(t0 + 60_000 - 60 * 60_000);
    expect(instance.tasks.listTasks().startedAt).toBe(t0 - 60 * 60_000);
    await vi.advanceTimersByTimeAsync(60_100);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("keeps the last run that finished apart from the run in flight", async () => {
    let call = 0;
    const instance = start([
      {
        name: "two-runs",
        intervalMs: 10_000,
        initialDelayMs: 0,
        run: async () => {
          call += 1;
          await sleep(call === 1 ? 1_000 : 5_000);
        },
      },
    ]);
    const t0 = Date.now();

    await vi.advanceTimersByTimeAsync(500);
    expect(task(instance, "two-runs")).toMatchObject({
      status: "running",
      runningSince: t0,
      lastRun: null,
      nextDueAt: t0 + 10_000,
    });

    await vi.advanceTimersByTimeAsync(10_000);
    // The second run is in flight; the first is the last one that finished.
    expect(task(instance, "two-runs")).toMatchObject({
      status: "running",
      runningSince: t0 + 10_000,
      lastRun: { startedAt: t0, durationMs: 1_000, result: "ok" },
      nextDueAt: t0 + 20_000,
    });
    expect(instance.snapshot().jobs[0]).toMatchObject({
      lastStartedAt: t0,
      lastDurationMs: 1_000,
      inFlightSince: t0 + 10_000,
    });
  });

  it("keeps the last failure's time and message through the log redaction, after a later run succeeds too", async () => {
    // Built at run time, so no literal key sits in the source.
    const planted = ["sk", "planted", "test", "value", "0000"].join("-");
    let fail = true;
    const instance = start([
      {
        name: "leaks",
        intervalMs: 10_000,
        initialDelayMs: 0,
        run: () => {
          if (fail) {
            throw new Error(`upstream refused OPENAI_API_KEY=${planted} with 401`);
          }
        },
        onError: () => {},
      },
    ]);
    const t0 = Date.now();

    await vi.advanceTimersByTimeAsync(100);
    const failed = task(instance, "leaks");
    expect(failed.lastRun).toMatchObject({ startedAt: t0, result: "failed" });
    expect(failed.lastFailure?.at).toBe(t0);
    expect(failed.lastFailure?.message).toContain("upstream refused OPENAI_API_KEY=");
    expect(failed.lastFailure?.message).not.toContain(planted);
    expect(instance.snapshot().jobs[0]?.lastError).not.toContain(planted);

    fail = false;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(task(instance, "leaks")).toMatchObject({
      lastRun: { startedAt: t0 + 10_000, result: "ok" },
      lastFailure: { at: t0 },
      sinceStart: { runs: 2, failures: 1 },
    });
  });

  // A key far into a long message used to reach the controls' answers (and a
  // refusal's `details.task`), which carried the 8 KB the redaction saw, cut
  // before the key's end line so the redaction missed it. One message is kept
  // now, redacted and then cut, and every answer carries it.
  it("keeps one redacted failure message of at most 500 characters, whichever answer carries it", async () => {
    // A PEM block, built at run time so no literal key sits in the source.
    const line = ["QUJD", "REVG", "R0hJ", "SktM"].join("").repeat(16);
    const body = Array.from({ length: 40 }, () => line).join("\n");
    const label = ["FAKE", "TEST", "KEY"].join(" ");
    const pem = [`-----BEGIN ${label}-----`, body, `-----END ${label}-----`].join("\n");
    let message = `${"x".repeat(7_000)} key: ${pem}`;
    const instance = start([
      {
        name: "leaky",
        intervalMs: 600_000,
        initialDelayMs: 0,
        run: () => {
          throw new Error(message);
        },
        onError: () => {},
      },
    ]);

    await vi.advanceTimersByTimeAsync(100);
    const answers = [
      instance.tasks.runNow("leaky").task?.lastFailure?.message,
      instance.tasks.runNow("leaky").task?.lastFailure?.message,
      instance.tasks.resume("leaky").task?.lastFailure?.message,
      task(instance, "leaky").lastFailure?.message,
      instance.snapshot().jobs[0]?.lastError,
    ];
    for (const answer of answers) {
      expect(answer).toHaveLength(500);
      expect(answer?.endsWith("…")).toBe(true);
      expect(answer).not.toContain(line.slice(0, 32));
    }

    // A key at the start of the message is masked whole before the cut.
    message = `upstream said: ${pem}`;
    await vi.advanceTimersByTimeAsync(100);
    const masked = task(instance, "leaky").lastFailure?.message ?? "";
    expect(masked.startsWith("upstream said: -----BEGIN FAKE TEST KEY-----")).toBe(true);
    expect(masked).toContain("…redacted…");
    expect(masked).not.toContain(line.slice(0, 32));
    expect(masked.length).toBeLessThanOrEqual(500);
  });

  it("counts this hour and since the start apart: the summary line empties the first and never the second", async () => {
    const { log, info } = createLog();
    let fail = false;
    const instance = start(
      [
        {
          name: "sync-work",
          intervalMs: 20 * 60_000,
          initialDelayMs: 0,
          // Forty milliseconds of synchronous work, on the fake clock.
          run: () => {
            vi.advanceTimersByTime(40);
            if (fail) {
              throw new Error("boom");
            }
          },
          onError: () => {},
        },
      ],
      { log },
    );
    const t0 = Date.now();

    await vi.advanceTimersByTimeAsync(59 * 60_000);
    const threeRuns = {
      runs: 3,
      failures: 0,
      totalMs: 120,
      averageMs: 40,
      longestMs: 40,
      syncMs: 120,
      longestSyncMs: 40,
    };
    expect(task(instance, "sync-work")).toMatchObject({ thisHour: threeRuns, sinceStart: threeRuns });

    // The fourth run, at the hour, fails and closes the window.
    fail = true;
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(info.mock.calls.map(([line]) => line)).toEqual([
      "evt=maintenance_summary windowMs=3600040 totalMs=160 syncMs=160 sync-work=runs:4,failures:1,totalMs:160,maxMs:40,maxSyncMs:40",
    ]);
    const list = instance.tasks.listTasks();
    expect(list.startedAt).toBe(t0);
    expect(list.hourStartedAt).toBe(t0 + 60 * 60_000 + 40);
    expect(list.tasks[0]).toMatchObject({
      thisHour: NO_RUNS,
      sinceStart: { runs: 4, failures: 1, totalMs: 160, averageMs: 40, longestMs: 40, syncMs: 160, longestSyncMs: 40 },
      lastFailure: { at: t0 + 60 * 60_000 + 40, message: "boom" },
    });
  });

  it("skips a paused job when it falls due, and lets its run in flight finish with nothing after it", async () => {
    const starts: number[] = [];
    const ends: number[] = [];
    const instance = start([
      {
        name: "paused",
        intervalMs: 10_000,
        initialDelayMs: 0,
        run: async () => {
          starts.push(Date.now());
          await sleep(2_000);
          ends.push(Date.now());
        },
      },
    ]);
    const t0 = Date.now();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(instance.tasks.pause("paused")).toMatchObject({
      ok: true,
      task: { status: "paused", pausedAt: t0 + 1_000, runningSince: t0, nextDueAt: null },
    });

    await vi.advanceTimersByTimeAsync(60_000);
    // Six intervals passed: the run in flight finished, and none started after it.
    expect(starts).toEqual([t0]);
    expect(ends).toEqual([t0 + 2_000]);
    expect(task(instance, "paused")).toMatchObject({
      status: "paused",
      runningSince: null,
      nextDueAt: null,
      lastRun: { startedAt: t0, durationMs: 2_000, result: "ok" },
    });
  });

  it("makes one run on resume for everything it missed while paused, then keeps its cadence", async () => {
    const starts: number[] = [];
    const instance = start([
      {
        name: "resumed",
        intervalMs: 10_000,
        run: () => {
          starts.push(Date.now());
        },
      },
    ]);
    const t0 = Date.now();
    instance.tasks.pause("resumed");

    await vi.advanceTimersByTimeAsync(55_000);
    expect(starts).toEqual([]);

    expect(instance.tasks.resume("resumed")).toMatchObject({ ok: true, task: { status: "waiting", pausedAt: null } });
    // Never in the tick of the resume.
    expect(starts).toEqual([]);
    await vi.advanceTimersByTimeAsync(100);
    // Five runs fell due while it was paused, and one run is made for all of them.
    expect(starts).toEqual([t0 + 55_000]);

    await vi.advanceTimersByTimeAsync(9_800);
    expect(starts).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(300);
    expect(starts).toEqual([t0 + 55_000, t0 + 65_000]);
  });

  it("refuses to pause a job that may not be paused, and still runs it now", async () => {
    const run = vi.fn();
    const instance = start([{ name: "health", pausable: false, intervalMs: 60_000, run }]);
    const t0 = Date.now();

    expect(instance.tasks.pause("health")).toMatchObject({
      ok: false,
      refusal: "not_pausable",
      task: { name: "health", status: "waiting", pausable: false, pausedAt: null },
    });
    expect(instance.tasks.runNow("health")).toMatchObject({ ok: true, task: { runNowRequestedAt: t0 } });
    await vi.advanceTimersByTimeAsync(10);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("never starts a Run now in the tick it was asked for", async () => {
    const events: string[] = [];
    const instance = start([
      {
        name: "asked",
        intervalMs: 60_000,
        run: () => {
          events.push("asked");
        },
      },
    ]);
    const t0 = Date.now();
    setTimeout(() => events.push("timer queued before the ask"), 0);

    instance.tasks.runNow("asked");
    events.push("ask returned");
    expect(events).toEqual(["ask returned"]);

    await vi.advanceTimersByTimeAsync(10);
    expect(events).toEqual(["ask returned", "timer queued before the ask", "asked"]);
    // Used up by its run, after which the job is due one interval later, as after any run.
    expect(task(instance, "asked")).toMatchObject({ runNowRequestedAt: null, nextDueAt: t0 + 60_000 });
  });

  it("runs a Run now ahead of the due jobs, first asked first served, never over a run or in its tick", async () => {
    const events: string[] = [];
    let finishHolder = () => {};
    const instance = start([
      {
        name: "holder",
        intervalMs: 60_000,
        initialDelayMs: 0,
        run: () => {
          events.push("holder");
          return new Promise<void>((resolve) => {
            finishHolder = () => {
              setTimeout(() => events.push("timer queued as the holder ended"), 0);
              resolve();
            };
          });
        },
      },
      {
        name: "due",
        intervalMs: 60_000,
        initialDelayMs: 0,
        run: () => {
          events.push("due");
        },
      },
      {
        name: "asked-second",
        intervalMs: 60_000,
        run: () => {
          events.push("asked-second");
        },
      },
      {
        name: "asked-first",
        intervalMs: 60_000,
        run: () => {
          events.push("asked-first");
        },
      },
    ]);
    const t0 = Date.now();

    await vi.advanceTimersByTimeAsync(100);
    expect(events).toEqual(["holder"]);
    expect(instance.tasks.runNow("asked-first").ok).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(instance.tasks.runNow("asked-second").ok).toBe(true);

    // Queued, and never started over the run holding the queue.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(events).toEqual(["holder"]);
    expect(task(instance, "asked-first")).toMatchObject({ status: "waiting", runNowRequestedAt: t0 + 100 });

    finishHolder();
    await vi.advanceTimersByTimeAsync(100);
    expect(events).toEqual([
      "holder",
      // The loop gets its turn before the next run starts.
      "timer queued as the holder ended",
      "asked-first",
      // Right after a Run now the earliest due job goes before the next one,
      // so Run now requests can never hold the schedule off.
      "due",
      "asked-second",
    ]);
  });

  it("never lets Run now requests that keep coming hold the due jobs off, the one that cannot be paused included", async () => {
    const runs: string[] = [];
    const slow = (name: string, ms: number) => async () => {
      runs.push(name);
      await sleep(ms);
    };
    const instance = start([
      { name: "health", pausable: false, intervalMs: 200, initialDelayMs: 0, run: slow("health", 5) },
      { name: "a", intervalMs: 600_000, run: slow("a", 30) },
      { name: "b", intervalMs: 600_000, run: slow("b", 30) },
    ]);
    await vi.advanceTimersByTimeAsync(100);
    runs.length = 0;

    // Run now on a and on b in turn, each asked for while the other runs, so
    // neither is ever refused as running or queued: a script, or an operator
    // clicking two slow tasks, for two seconds.
    for (let elapsed = 0; elapsed < 2_000; elapsed += 2) {
      instance.tasks.runNow("a");
      instance.tasks.runNow("b");
      await vi.advanceTimersByTimeAsync(2);
    }

    const count = (name: string) => runs.filter((run) => run === name).length;
    // Due ten times over the two seconds, and run each time within one Run now
    // (30 ms) of falling due. Without the rule it ran not once.
    expect(count("health")).toBeGreaterThanOrEqual(8);
    expect(count("a")).toBeGreaterThanOrEqual(20);
    expect(count("b")).toBeGreaterThanOrEqual(20);
  });

  it("tells a run whether the operator asked for it", async () => {
    const asked: boolean[] = [];
    const instance = start([
      {
        name: "throttled",
        intervalMs: 10_000,
        initialDelayMs: 0,
        run: ({ requested }) => {
          asked.push(requested);
        },
      },
    ]);

    await vi.advanceTimersByTimeAsync(100);
    instance.tasks.runNow("throttled");
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(asked).toEqual([false, true, false]);
  });

  it("refuses Run now on a job with a run in flight, past its ceiling too, and lets others run beside that one", async () => {
    const otherRuns: number[] = [];
    const instance = start([
      {
        name: "hangs",
        intervalMs: 60_000,
        initialDelayMs: 0,
        ceilingMs: 1_000,
        run: () => new Promise<void>(() => {}),
      },
      {
        name: "other",
        intervalMs: 60_000,
        run: () => {
          otherRuns.push(Date.now());
        },
      },
    ]);
    const t0 = Date.now();

    await vi.advanceTimersByTimeAsync(100);
    expect(instance.tasks.runNow("hangs")).toMatchObject({
      ok: false,
      refusal: "already_running",
      task: { status: "running", runningSince: t0, runningLong: false, nextDueAt: t0 + 60_000 },
    });

    // Within its ceiling the hung run holds the queue, and a Run now waits for it.
    expect(instance.tasks.runNow("other").ok).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(otherRuns).toEqual([]);

    // Past it the queue is released, so the Run now starts beside it, as a due job would.
    await vi.advanceTimersByTimeAsync(500);
    expect(otherRuns).toHaveLength(1);
    expect(otherRuns[0]).toBeGreaterThanOrEqual(t0 + 1_000);
    expect(instance.tasks.runNow("hangs")).toMatchObject({
      ok: false,
      refusal: "already_running",
      task: { status: "running-long", runningLong: true, nextDueAt: null },
    });
  });

  it("runs a paused job once on Run now and leaves it paused", async () => {
    const starts: number[] = [];
    const instance = start([
      {
        name: "paused",
        intervalMs: 10_000,
        run: () => {
          starts.push(Date.now());
        },
      },
    ]);
    const t0 = Date.now();
    instance.tasks.pause("paused");

    expect(instance.tasks.runNow("paused")).toMatchObject({
      ok: true,
      task: { status: "paused", runNowRequestedAt: t0 },
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(starts).toEqual([t0]);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(starts).toEqual([t0]);
    expect(task(instance, "paused")).toMatchObject({
      status: "paused",
      runNowRequestedAt: null,
      nextDueAt: null,
      lastRun: { startedAt: t0, result: "ok" },
    });
    // Resumed, it is due one interval after that run started, as after any run.
    expect(instance.tasks.resume("paused")).toMatchObject({ ok: true, task: { nextDueAt: t0 + 10_000 } });
  });

  it("drops a Run now still queued when the job is paused", async () => {
    const dropped = vi.fn();
    let finishHolder = () => {};
    const instance = start([
      {
        name: "holder",
        intervalMs: 60_000,
        initialDelayMs: 0,
        run: () =>
          new Promise<void>((resolve) => {
            finishHolder = resolve;
          }),
      },
      { name: "dropped", intervalMs: 60_000, run: dropped },
    ]);

    await vi.advanceTimersByTimeAsync(100);
    expect(instance.tasks.runNow("dropped").ok).toBe(true);
    expect(instance.tasks.pause("dropped")).toMatchObject({
      ok: true,
      task: { status: "paused", runNowRequestedAt: null },
    });

    finishHolder();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(dropped).not.toHaveBeenCalled();
  });

  it("answers each control it will not carry out with the reason and the job as it stands", async () => {
    const instance = start([{ name: "job", intervalMs: 60_000, run: () => {} }]);

    expect(instance.tasks.resume("job")).toMatchObject({ ok: false, refusal: "not_paused", task: { name: "job" } });
    instance.tasks.pause("job");
    expect(instance.tasks.pause("job")).toMatchObject({
      ok: false,
      refusal: "already_paused",
      task: { status: "paused" },
    });
    instance.tasks.runNow("job");
    expect(instance.tasks.runNow("job")).toMatchObject({ ok: false, refusal: "already_queued" });
    for (const act of ["pause", "resume", "runNow"] as const) {
      expect(instance.tasks[act]("no-such-job")).toEqual({ ok: false, refusal: "unknown_task", task: null });
    }

    await instance.stop();
    expect(instance.tasks.listTasks().stopped).toBe(true);
    for (const act of ["pause", "resume", "runNow"] as const) {
      expect(instance.tasks[act]("job")).toMatchObject({
        ok: false,
        refusal: "scheduler_stopped",
        task: { name: "job" },
      });
    }
  });

  it("keeps a job paused when its owner takes it out and registers it again on the same scheduler", async () => {
    const run = vi.fn();
    const gateway = start([], { gateway: true });
    const unregister = register({ name: "reloaded", intervalMs: 1_000, initialDelayMs: 0, run });
    expect(gateway.tasks.pause("reloaded").ok).toBe(true);

    unregister();
    register({ name: "reloaded", intervalMs: 1_000, initialDelayMs: 0, run });
    expect(gateway.tasks.listTasks().tasks).toEqual([expect.objectContaining({ name: "reloaded", status: "paused" })]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(run).not.toHaveBeenCalled();
  });

  // A pause lasts until a resume or a gateway restart, so nothing stays paused
  // for good by being forgotten. Tenants restart in process, and the jobs
  // registered on the stopped scheduler are handed to the next one: they must
  // not bring their pause, nor a Run now queued, with them.
  it("starts every job unpaused after an in-process restart, the registered ones it hands on included", async () => {
    const runs: number[] = [];
    const first = start(
      [
        {
          name: "boot",
          intervalMs: 60_000,
          initialDelayMs: 0,
          ceilingMs: 60_000,
          run: () => new Promise<void>(() => {}),
        },
      ],
      { gateway: true },
    );
    register({
      name: "process-wide",
      intervalMs: 10_000,
      initialDelayMs: 5_000,
      run: () => {
        runs.push(Date.now());
      },
    });
    const t0 = Date.now();
    await vi.advanceTimersByTimeAsync(100);
    first.tasks.pause("boot");
    first.tasks.pause("process-wide");
    expect(first.tasks.runNow("process-wide").ok).toBe(true);
    void first.stop({ timeoutMs: 0 });

    const second = start([{ name: "boot", intervalMs: 60_000, run: () => {} }], { gateway: true });
    // Not paused, which would win the status slot: "boot" shows the run the
    // first scheduler left in flight, which it waits for.
    expect(second.tasks.listTasks().tasks.map((view) => [view.name, view.status, view.runNowRequestedAt])).toEqual([
      ["boot", "running", null],
      ["process-wide", "waiting", null],
    ]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(runs).toEqual([t0 + 5_000]);
  });

  // The stop waits five seconds for runs in flight and then lets shutdown go
  // on. The run it gave up on still runs, and the next scheduler takes the job
  // over: without the hand-over it saw no run in flight, showed the job as
  // waiting and started a second copy beside the first on Run now.
  it("never starts a registered job over the run the stopped scheduler left in flight", async () => {
    const { log, info } = createLog();
    const events: string[] = [];
    let finishRun = () => {};
    const t0 = Date.now();
    const first = start([], { gateway: true });
    register({
      name: "slow-reg",
      intervalMs: 60_000,
      initialDelayMs: 0,
      run: () => {
        events.push(`start@${Date.now() - t0}`);
        return new Promise<void>((resolve) => {
          finishRun = () => {
            events.push(`end@${Date.now() - t0}`);
            resolve();
          };
        });
      },
    });
    await vi.advanceTimersByTimeAsync(100);
    const stopping = first.stop({ timeoutMs: 5_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(stopping).resolves.toEqual({ timedOut: true, running: ["slow-reg"] });

    const second = start([], { gateway: true, log });
    expect(info.mock.calls.map(([message]) => message)).toContain(
      "evt=maintenance_runs_carried_over names=slow-reg; each counts as in flight here until it finishes, so its job does not start over it",
    );
    expect(task(second, "slow-reg")).toMatchObject({ status: "running", runningSince: t0 });
    expect(second.tasks.runNow("slow-reg")).toMatchObject({ ok: false, refusal: "already_running" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(events).toEqual(["start@0"]);

    // Once it settles the job is free again: Run now starts it, after the end.
    finishRun();
    await vi.advanceTimersByTimeAsync(0);
    expect(task(second, "slow-reg")).toMatchObject({ status: "waiting", runningSince: null, nextDueAt: t0 + 60_000 });
    expect(second.tasks.runNow("slow-reg").ok).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(events).toEqual(["start@0", "end@15100", expect.stringMatching(/^start@151\d\d$/)]);
  });

  it("holds a carried run's job off its schedule too, and starts it once that run ends", async () => {
    const starts: number[] = [];
    let finishRun = () => {};
    const t0 = Date.now();
    const first = start([], { gateway: true });
    register({
      name: "slow-reg",
      intervalMs: 60_000,
      initialDelayMs: 0,
      run: () => {
        starts.push(Date.now() - t0);
        return new Promise<void>((resolve) => {
          finishRun = resolve;
        });
      },
    });
    await vi.advanceTimersByTimeAsync(100);
    void first.stop({ timeoutMs: 0 });
    const second = start([], { gateway: true });

    // Due at a minute, and past its ceiling by then: shown running long, never started over.
    await vi.advanceTimersByTimeAsync(70_000);
    expect(starts).toEqual([0]);
    expect(task(second, "slow-reg")).toMatchObject({ status: "running-long", runningLong: true });

    finishRun();
    await vi.advanceTimersByTimeAsync(100);
    expect(starts).toHaveLength(2);
    expect(starts[1]).toBeGreaterThanOrEqual(70_100);
  });

  it("never starts a boot job the next gateway declares again over its previous run", async () => {
    const starts: string[] = [];
    let finishOld = () => {};
    const t0 = Date.now();
    const first = start(
      [
        {
          name: "boot-refresh",
          intervalMs: 60_000,
          initialDelayMs: 0,
          run: () => {
            starts.push(`old@${Date.now() - t0}`);
            return new Promise<void>((resolve) => {
              finishOld = resolve;
            });
          },
        },
      ],
      { gateway: true },
    );
    await vi.advanceTimersByTimeAsync(100);
    void first.stop({ timeoutMs: 0 });

    // Due at once on the second boot, and still not started over the old run.
    const second = start(
      [
        {
          name: "boot-refresh",
          intervalMs: 60_000,
          initialDelayMs: 0,
          run: () => {
            starts.push(`new@${Date.now() - t0}`);
          },
        },
        {
          name: "other",
          intervalMs: 60_000,
          initialDelayMs: 0,
          run: () => {
            starts.push(`other@${Date.now() - t0}`);
          },
        },
      ],
      { gateway: true },
    );
    await vi.advanceTimersByTimeAsync(10_000);
    // The carried run holds no queue here: the others go ahead beside it.
    expect(starts).toEqual(["old@0", "other@100"]);
    expect(task(second, "boot-refresh").status).toBe("running");

    finishOld();
    await vi.advanceTimersByTimeAsync(100);
    expect(starts).toEqual(["old@0", "other@100", "new@10100"]);
  });
});
