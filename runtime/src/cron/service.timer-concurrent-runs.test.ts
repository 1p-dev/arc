import fs from "node:fs";
import { describe, expect, it, vi, type MockInstance } from "vitest";
import { CronService, type CronEvent, type CronServiceDeps } from "./service.js";
import {
  createCronStoreHarness,
  createDeferred,
  createNoopLogger,
  installCronTestHooks,
} from "./service.test-harness.js";

const BASE_TIME_ISO = "2026-12-24T21:59:59.000Z";
const BASE_MS = Date.parse(BASE_TIME_ISO);
const SESSION_KEY = "agent:main:aa:timer-check";

const noopLogger = createNoopLogger();
const { makeStorePath } = createCronStoreHarness({ prefix: "player-one-cron-concurrent-timers-" });
installCronTestHooks({
  logger: noopLogger,
  baseTimeIso: BASE_TIME_ISO,
});

type IsolatedResult = Awaited<ReturnType<CronServiceDeps["runIsolatedAgentJob"]>>;
type DeliverSessionInput = NonNullable<CronServiceDeps["deliverSessionInput"]>;

/**
 * Drain in-flight store locks (`claimDueJobs` and `persistCompletedDueJob`) and
 * async microtasks between them without blocking when a broken scheduler never
 * fires a timer.
 */
async function flushScheduledTicks(cron: CronService): Promise<void> {
  for (let round = 0; round < 4; round += 1) {
    await cron.status();
    for (let i = 0; i < 20; i += 1) {
      await Promise.resolve();
    }
  }
}

describe("CronService concurrent timers and scheduled tasks", () => {
  it("starts due timers on time while a long-running scheduled task runs for minutes", async () => {
    const store = await makeStorePath();
    const longTaskStartAt = BASE_MS + 1_000; // 22:00:00
    const quickTimerDueAt = longTaskStartAt + 11_000; // 22:00:11
    const laterTimerDueAt = longTaskStartAt + 2 * 60_000 + 25_000; // 22:02:25 (past two 60 s clamps + 14 s remainder)
    const longTaskFinishAt = longTaskStartAt + 6 * 60_000; // 22:06:00

    const longTaskStarted = createDeferred<void>();
    const longTaskDeferred = createDeferred<IsolatedResult>();
    let longTaskFinished = false;

    const delivered: Array<{
      sessionKey: string;
      idempotencyKey: string;
      firedAtMs?: unknown;
      scheduledAtMs?: unknown;
    }> = [];
    const deliverSessionInput = vi.fn<DeliverSessionInput>(async ({ sessionKey, idempotencyKey, data }) => {
      delivered.push({
        sessionKey,
        idempotencyKey,
        firedAtMs: data.firedAtMs,
        scheduledAtMs: data.scheduledAtMs,
      });
      return "accepted" as const;
    });
    const runIsolatedAgentJob = vi.fn<CronServiceDeps["runIsolatedAgentJob"]>(async () => {
      longTaskStarted.resolve();
      return await longTaskDeferred.promise;
    });

    let longJobId = "";
    const cron = new CronService({
      storePath: store.storePath,
      cronEnabled: true,
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      deliverSessionInput,
      runIsolatedAgentJob,
      onEvent: (evt: CronEvent) => {
        if (evt.jobId === longJobId && evt.action === "finished") {
          longTaskFinished = true;
        }
      },
    });

    await cron.start();
    try {
      const longJob = await cron.add({
        name: "long scheduled task",
        enabled: true,
        deleteAfterRun: false,
        schedule: { kind: "at", at: new Date(longTaskStartAt).toISOString() },
        sessionTarget: "isolated",
        wakeMode: "next-sentry",
        payload: { kind: "agentTurn", message: "ten minute report" },
        delivery: { mode: "none" },
      });
      longJobId = longJob.id;

      const quickTimer = await cron.add({
        name: "Timer: quick callback",
        enabled: true,
        deleteAfterRun: true,
        schedule: { kind: "at", at: new Date(quickTimerDueAt).toISOString() },
        sessionKey: SESSION_KEY,
        sessionTarget: `session:${SESSION_KEY}`,
        wakeMode: "now",
        payload: {
          kind: "sessionInput",
          systemMessage: "Quick timer fired.",
          uiMessage: "Quick callback",
          maxRuns: 1,
        },
        delivery: { mode: "none" },
      });

      const laterTimer = await cron.add({
        name: "Timer: later callback",
        enabled: true,
        deleteAfterRun: true,
        schedule: { kind: "at", at: new Date(laterTimerDueAt).toISOString() },
        sessionKey: SESSION_KEY,
        sessionTarget: `session:${SESSION_KEY}`,
        wakeMode: "now",
        payload: {
          kind: "sessionInput",
          systemMessage: "Later timer fired.",
          uiMessage: "Later callback",
          maxRuns: 1,
        },
        delivery: { mode: "none" },
      });

      // Start the long-running scheduled task at 22:00:00.
      await vi.advanceTimersByTimeAsync(1_000);
      await longTaskStarted.promise;
      expect(runIsolatedAgentJob).toHaveBeenCalledTimes(1);
      expect(deliverSessionInput).not.toHaveBeenCalled();

      // Advance 11 seconds to 22:00:11 while the long task is still running.
      await vi.advanceTimersByTimeAsync(11_000);
      await flushScheduledTicks(cron);

      expect(deliverSessionInput).toHaveBeenCalledTimes(1);
      expect(delivered[0]).toMatchObject({
        sessionKey: SESSION_KEY,
        idempotencyKey: `timer:${quickTimer.id}:1`,
        scheduledAtMs: quickTimerDueAt,
        firedAtMs: quickTimerDueAt,
      });
      expect(longTaskFinished).toBe(false);

      // Step across two 60 s timer-clamp boundaries plus the 14 s remainder to
      // 22:02:25 while the long task is still running.
      await vi.advanceTimersByTimeAsync(60_000);
      await flushScheduledTicks(cron);
      await vi.advanceTimersByTimeAsync(60_000);
      await flushScheduledTicks(cron);
      await vi.advanceTimersByTimeAsync(14_000);
      await flushScheduledTicks(cron);
      expect(deliverSessionInput).toHaveBeenCalledTimes(2);
      expect(delivered[1]).toMatchObject({
        sessionKey: SESSION_KEY,
        idempotencyKey: `timer:${laterTimer.id}:1`,
        scheduledAtMs: laterTimerDueAt,
        firedAtMs: laterTimerDueAt,
      });
      expect(longTaskFinished).toBe(false);

      const midRunJobs = await cron.list({ includeDisabled: true });
      expect(midRunJobs.map((job) => job.id)).toEqual([longJob.id]);
      expect(midRunJobs[0]?.state.runningAtMs).toBe(longTaskStartAt);

      // Complete the long task 6 minutes after it started.
      vi.setSystemTime(new Date(longTaskFinishAt));
      longTaskDeferred.resolve({ status: "ok", summary: "done" });
      await flushScheduledTicks(cron);

      expect(longTaskFinished).toBe(true);
      const completed = (await cron.list({ includeDisabled: true })).find((job) => job.id === longJob.id);
      expect(completed?.state.lastStatus).toBe("ok");
      expect(completed?.state.lastDurationMs).toBe(6 * 60_000);
      expect(completed?.state.runningAtMs).toBeUndefined();
    } finally {
      cron.stop();
      await store.cleanup();
    }
  });

  it("starts a due timer on time even when all maxConcurrentRuns slots are occupied", async () => {
    const store = await makeStorePath();
    const tasksStartAt = BASE_MS + 1_000;
    const timerDueAt = tasksStartAt + 11_000;

    const taskAStarted = createDeferred<void>();
    const taskBStarted = createDeferred<void>();
    const taskADeferred = createDeferred<IsolatedResult>();
    const taskBDeferred = createDeferred<IsolatedResult>();
    const deliveredAt: number[] = [];

    const deliverSessionInput = vi.fn<DeliverSessionInput>(async ({ data }) => {
      if (typeof data.firedAtMs === "number") {
        deliveredAt.push(data.firedAtMs);
      }
      return "accepted" as const;
    });
    const runIsolatedAgentJob = vi.fn<CronServiceDeps["runIsolatedAgentJob"]>(async ({ job }) => {
      if (job.name === "task-a") {
        taskAStarted.resolve();
        return await taskADeferred.promise;
      }
      taskBStarted.resolve();
      return await taskBDeferred.promise;
    });

    const cron = new CronService({
      storePath: store.storePath,
      cronEnabled: true,
      cronConfig: { maxConcurrentRuns: 2 },
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      deliverSessionInput,
      runIsolatedAgentJob,
    });

    await cron.start();
    try {
      await cron.add({
        name: "task-a",
        enabled: true,
        deleteAfterRun: false,
        schedule: { kind: "at", at: new Date(tasksStartAt).toISOString() },
        sessionTarget: "isolated",
        wakeMode: "next-sentry",
        payload: { kind: "agentTurn", message: "first long task" },
        delivery: { mode: "none" },
      });
      await cron.add({
        name: "task-b",
        enabled: true,
        deleteAfterRun: false,
        schedule: { kind: "at", at: new Date(tasksStartAt).toISOString() },
        sessionTarget: "isolated",
        wakeMode: "next-sentry",
        payload: { kind: "agentTurn", message: "second long task" },
        delivery: { mode: "none" },
      });
      await cron.add({
        name: "Timer: while two tasks run",
        enabled: true,
        deleteAfterRun: true,
        schedule: { kind: "at", at: new Date(timerDueAt).toISOString() },
        sessionKey: SESSION_KEY,
        sessionTarget: `session:${SESSION_KEY}`,
        wakeMode: "now",
        payload: {
          kind: "sessionInput",
          systemMessage: "Due while both slots are full.",
          uiMessage: "Check in",
          maxRuns: 1,
        },
        delivery: { mode: "none" },
      });

      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.all([taskAStarted.promise, taskBStarted.promise]);
      expect(runIsolatedAgentJob).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(11_000);
      await flushScheduledTicks(cron);

      expect(deliverSessionInput).toHaveBeenCalledTimes(1);
      expect(deliveredAt).toEqual([timerDueAt]);

      vi.setSystemTime(new Date(tasksStartAt + 6 * 60_000));
      taskADeferred.resolve({ status: "ok", summary: "a done" });
      taskBDeferred.resolve({ status: "ok", summary: "b done" });
      await flushScheduledTicks(cron);

      const finalJobs = await cron.list({ includeDisabled: true });
      expect(finalJobs).toHaveLength(2);
      expect(finalJobs.every((job) => job.state.lastStatus === "ok")).toBe(true);
    } finally {
      cron.stop();
      await store.cleanup();
    }
  });

  it("starts a later due scheduled task on time when a slot is free and enforces maxConcurrentRuns across ticks", async () => {
    const store = await makeStorePath();
    const firstDueAt = BASE_MS + 1_000; // 22:00:00
    const secondDueAt = firstDueAt + 30_000; // 22:00:30
    const thirdDueAt = firstDueAt + 60_000; // 22:01:00
    const secondFinishAt = firstDueAt + 90_000; // 22:01:30

    const startedAtByName = new Map<string, number>();
    const deferredByName = new Map<string, ReturnType<typeof createDeferred<IsolatedResult>>>([
      ["job-1", createDeferred<IsolatedResult>()],
      ["job-2", createDeferred<IsolatedResult>()],
      ["job-3", createDeferred<IsolatedResult>()],
    ]);
    const firstStarted = createDeferred<void>();

    let active = 0;
    let peakActive = 0;
    const runIsolatedAgentJob = vi.fn<CronServiceDeps["runIsolatedAgentJob"]>(async ({ job }) => {
      active += 1;
      peakActive = Math.max(peakActive, active);
      startedAtByName.set(job.name, Date.now());
      if (job.name === "job-1") {
        firstStarted.resolve();
      }
      try {
        const deferred = deferredByName.get(job.name);
        if (!deferred) {
          return { status: "ok" as const };
        }
        return await deferred.promise;
      } finally {
        active -= 1;
      }
    });

    const cron = new CronService({
      storePath: store.storePath,
      cronEnabled: true,
      cronConfig: { maxConcurrentRuns: 2 },
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob,
    });

    await cron.start();
    try {
      await cron.add({
        name: "job-1",
        enabled: true,
        deleteAfterRun: false,
        schedule: { kind: "at", at: new Date(firstDueAt).toISOString() },
        sessionTarget: "isolated",
        wakeMode: "next-sentry",
        payload: { kind: "agentTurn", message: "first" },
        delivery: { mode: "none" },
      });
      await cron.add({
        name: "job-2",
        enabled: true,
        deleteAfterRun: false,
        schedule: { kind: "at", at: new Date(secondDueAt).toISOString() },
        sessionTarget: "isolated",
        wakeMode: "next-sentry",
        payload: { kind: "agentTurn", message: "second" },
        delivery: { mode: "none" },
      });
      await cron.add({
        name: "job-3",
        enabled: true,
        deleteAfterRun: false,
        schedule: { kind: "at", at: new Date(thirdDueAt).toISOString() },
        sessionTarget: "isolated",
        wakeMode: "next-sentry",
        payload: { kind: "agentTurn", message: "third" },
        delivery: { mode: "none" },
      });

      // 22:00:00: job-1 starts (1 of 2 slots).
      await vi.advanceTimersByTimeAsync(1_000);
      await firstStarted.promise;
      expect(startedAtByName.get("job-1")).toBe(firstDueAt);
      expect(startedAtByName.has("job-2")).toBe(false);

      // 22:00:30: job-2 starts on time (2 of 2 slots) while job-1 is still running.
      await vi.advanceTimersByTimeAsync(30_000);
      await flushScheduledTicks(cron);
      expect(startedAtByName.get("job-2")).toBe(secondDueAt);
      expect(peakActive).toBe(2);

      // 22:01:00: job-3 is due, but both slots are occupied so it must wait.
      await vi.advanceTimersByTimeAsync(30_000);
      await flushScheduledTicks(cron);
      expect(startedAtByName.has("job-3")).toBe(false);
      expect(peakActive).toBe(2);

      // 22:01:30: job-2 finishes while job-1 still runs; job-3 starts right away.
      await vi.advanceTimersByTimeAsync(30_000);
      await flushScheduledTicks(cron);
      deferredByName.get("job-2")?.resolve({ status: "ok", summary: "second done" });
      await flushScheduledTicks(cron);
      expect(startedAtByName.get("job-3")).toBe(secondFinishAt);
      expect(peakActive).toBe(2);

      // Finish job-3 and job-1.
      deferredByName.get("job-3")?.resolve({ status: "ok", summary: "third done" });
      vi.setSystemTime(new Date(firstDueAt + 6 * 60_000));
      deferredByName.get("job-1")?.resolve({ status: "ok", summary: "first done" });
      await flushScheduledTicks(cron);

      const finalJobs = await cron.list({ includeDisabled: true });
      expect(finalJobs).toHaveLength(3);
      expect(finalJobs.every((job) => job.state.lastStatus === "ok")).toBe(true);
      expect(peakActive).toBe(2);
    } finally {
      cron.stop();
      await store.cleanup();
    }
  });

  it("fires a timer added after a long-running scheduled task has already started", async () => {
    const store = await makeStorePath();
    const longTaskStartAt = BASE_MS + 1_000; // 22:00:00
    const timerDueAt = longTaskStartAt + 11_000; // 22:00:11

    const longTaskStarted = createDeferred<void>();
    const longTaskDeferred = createDeferred<IsolatedResult>();
    const deliveredAt: number[] = [];

    const deliverSessionInput = vi.fn<DeliverSessionInput>(async ({ data }) => {
      if (typeof data.firedAtMs === "number") {
        deliveredAt.push(data.firedAtMs);
      }
      return "accepted" as const;
    });
    const runIsolatedAgentJob = vi.fn<CronServiceDeps["runIsolatedAgentJob"]>(async () => {
      longTaskStarted.resolve();
      return await longTaskDeferred.promise;
    });

    const cron = new CronService({
      storePath: store.storePath,
      cronEnabled: true,
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      deliverSessionInput,
      runIsolatedAgentJob,
    });

    await cron.start();
    try {
      await cron.add({
        name: "long running task",
        enabled: true,
        deleteAfterRun: false,
        schedule: { kind: "at", at: new Date(longTaskStartAt).toISOString() },
        sessionTarget: "isolated",
        wakeMode: "next-sentry",
        payload: { kind: "agentTurn", message: "slow work" },
        delivery: { mode: "none" },
      });

      await vi.advanceTimersByTimeAsync(1_000);
      await longTaskStarted.promise;

      // Add a one-shot timer 5 seconds into the long task's run.
      await vi.advanceTimersByTimeAsync(5_000);
      await cron.add({
        name: "Timer: added mid-run",
        enabled: true,
        deleteAfterRun: true,
        schedule: { kind: "at", at: new Date(timerDueAt).toISOString() },
        sessionKey: SESSION_KEY,
        sessionTarget: `session:${SESSION_KEY}`,
        wakeMode: "now",
        payload: {
          kind: "sessionInput",
          systemMessage: "Added while another task was running.",
          uiMessage: "Mid-run callback",
          maxRuns: 1,
        },
        delivery: { mode: "none" },
      });

      await vi.advanceTimersByTimeAsync(6_000);
      await flushScheduledTicks(cron);

      expect(deliverSessionInput).toHaveBeenCalledTimes(1);
      expect(deliveredAt).toEqual([timerDueAt]);

      vi.setSystemTime(new Date(longTaskStartAt + 10 * 60_000));
      longTaskDeferred.resolve({ status: "ok", summary: "done" });
      await flushScheduledTicks(cron);

      const finalJobs = await cron.list({ includeDisabled: true });
      expect(finalJobs).toHaveLength(1);
      expect(finalJobs[0]?.state.lastStatus).toBe("ok");
    } finally {
      cron.stop();
      await store.cleanup();
    }
  });

  it("does not start claimed jobs when cron.stop() lands while claimDueJobs persists runningAtMs", async () => {
    const store = await makeStorePath();
    const dueAt = BASE_MS + 1_000;

    const runIsolatedAgentJob = vi.fn<CronServiceDeps["runIsolatedAgentJob"]>(async () => ({
      status: "ok" as const,
      summary: "ran",
    }));
    const deliverSessionInput = vi.fn<DeliverSessionInput>(async () => "accepted" as const);

    const cron = new CronService({
      storePath: store.storePath,
      cronEnabled: true,
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      deliverSessionInput,
      runIsolatedAgentJob,
    });

    await cron.start();
    const originalRename = fs.promises.rename.bind(fs.promises);
    let stoppedOnClaim = false;
    let renameSpy: MockInstance<typeof fs.promises.rename> | undefined;
    try {
      await cron.add({
        name: "stop-race-task",
        enabled: true,
        deleteAfterRun: false,
        schedule: { kind: "at", at: new Date(dueAt).toISOString() },
        sessionTarget: "isolated",
        wakeMode: "next-sentry",
        payload: { kind: "agentTurn", message: "should not run after stop" },
        delivery: { mode: "none" },
      });
      await cron.add({
        name: "Timer: stop-race-timer",
        enabled: true,
        deleteAfterRun: true,
        schedule: { kind: "at", at: new Date(dueAt).toISOString() },
        sessionKey: SESSION_KEY,
        sessionTarget: `session:${SESSION_KEY}`,
        wakeMode: "now",
        payload: {
          kind: "sessionInput",
          systemMessage: "Should not deliver after stop.",
          uiMessage: "Stop race",
          maxRuns: 1,
        },
        delivery: { mode: "none" },
      });

      renameSpy = vi.spyOn(fs.promises, "rename").mockImplementation(async (oldPath, newPath) => {
        if (!stoppedOnClaim && String(newPath) === store.storePath) {
          const raw = await fs.promises.readFile(oldPath, "utf-8");
          if (raw.includes('"runningAtMs"')) {
            stoppedOnClaim = true;
            cron.stop();
          }
        }
        return await originalRename(oldPath, newPath);
      });

      await vi.advanceTimersByTimeAsync(1_000);
      await flushScheduledTicks(cron);

      expect(stoppedOnClaim).toBe(true);
      expect(runIsolatedAgentJob).not.toHaveBeenCalled();
      expect(deliverSessionInput).not.toHaveBeenCalled();

      renameSpy.mockRestore();
      renameSpy = undefined;

      const persisted = JSON.parse(await fs.promises.readFile(store.storePath, "utf-8")) as {
        jobs: Array<{
          name: string;
          enabled: boolean;
          state: { runningAtMs?: number; lastStatus?: string; nextRunAtMs?: number };
        }>;
      };
      expect(persisted.jobs).toHaveLength(2);
      for (const job of persisted.jobs) {
        expect(job.enabled).toBe(true);
        expect(job.state.runningAtMs).toBeUndefined();
        expect(job.state.lastStatus).toBeUndefined();
        expect(job.state.nextRunAtMs).toBe(dueAt);
      }

      // A restarted scheduler picks up both jobs cleanly via startup catch-up.
      const secondRunIsolated = vi.fn<CronServiceDeps["runIsolatedAgentJob"]>(async () => ({
        status: "ok" as const,
        summary: "ran on restart",
      }));
      const secondDeliver = vi.fn<DeliverSessionInput>(async () => "accepted" as const);
      const secondCron = new CronService({
        storePath: store.storePath,
        cronEnabled: true,
        log: noopLogger,
        enqueueSystemEvent: vi.fn(),
        requestSentryNow: vi.fn(),
        deliverSessionInput: secondDeliver,
        runIsolatedAgentJob: secondRunIsolated,
      });
      try {
        await secondCron.start();
        expect(secondRunIsolated).toHaveBeenCalledTimes(1);
        expect(secondDeliver).toHaveBeenCalledTimes(1);
      } finally {
        secondCron.stop();
      }
    } finally {
      renameSpy?.mockRestore();
      cron.stop();
      await store.cleanup();
    }
  });

  it("does not start a waiting same-tick job when cron.stop() lands during slot handoff persist", async () => {
    const store = await makeStorePath();
    const dueAt = BASE_MS + 1_000;

    const firstStarted = createDeferred<void>();
    const firstDeferred = createDeferred<IsolatedResult>();
    let secondCalls = 0;

    const runIsolatedAgentJob = vi.fn<CronServiceDeps["runIsolatedAgentJob"]>(async ({ job }) => {
      if (job.name === "handoff-1") {
        firstStarted.resolve();
        return await firstDeferred.promise;
      }
      secondCalls += 1;
      return { status: "ok" as const, summary: "should not run" };
    });

    const cron = new CronService({
      storePath: store.storePath,
      cronEnabled: true,
      cronConfig: { maxConcurrentRuns: 1 },
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob,
    });

    await cron.start();
    const originalRename = fs.promises.rename.bind(fs.promises);
    let stoppedOnHandoff = false;
    let renameSpy: MockInstance<typeof fs.promises.rename> | undefined;
    try {
      await cron.add({
        name: "handoff-1",
        enabled: true,
        deleteAfterRun: false,
        schedule: { kind: "at", at: new Date(dueAt).toISOString() },
        sessionTarget: "isolated",
        wakeMode: "next-sentry",
        payload: { kind: "agentTurn", message: "first" },
        delivery: { mode: "none" },
      });
      await cron.add({
        name: "handoff-2",
        enabled: true,
        deleteAfterRun: false,
        schedule: { kind: "at", at: new Date(dueAt).toISOString() },
        sessionTarget: "isolated",
        wakeMode: "next-sentry",
        payload: { kind: "agentTurn", message: "second" },
        delivery: { mode: "none" },
      });

      await vi.advanceTimersByTimeAsync(1_000);
      await firstStarted.promise;

      renameSpy = vi.spyOn(fs.promises, "rename").mockImplementation(async (oldPath, newPath) => {
        if (!stoppedOnHandoff && String(newPath) === store.storePath) {
          const raw = await fs.promises.readFile(oldPath, "utf-8");
          const parsed = JSON.parse(raw) as {
            jobs?: Array<{ name?: string; state?: { runningAtMs?: number } }>;
          };
          if (
            parsed.jobs?.some((entry) => entry.name === "handoff-2" && typeof entry.state?.runningAtMs === "number")
          ) {
            stoppedOnHandoff = true;
            cron.stop();
          }
        }
        return await originalRename(oldPath, newPath);
      });

      firstDeferred.resolve({ status: "ok", summary: "first done" });
      await flushScheduledTicks(cron);

      expect(stoppedOnHandoff).toBe(true);
      expect(secondCalls).toBe(0);

      renameSpy.mockRestore();
      renameSpy = undefined;

      const persisted = JSON.parse(await fs.promises.readFile(store.storePath, "utf-8")) as {
        jobs: Array<{
          name: string;
          enabled: boolean;
          state: { runningAtMs?: number; lastStatus?: string };
        }>;
      };
      const secondStored = persisted.jobs.find((entry) => entry.name === "handoff-2");
      expect(secondStored?.enabled).toBe(true);
      expect(secondStored?.state.runningAtMs).toBeUndefined();
      expect(secondStored?.state.lastStatus).toBeUndefined();
    } finally {
      renameSpy?.mockRestore();
      cron.stop();
      await store.cleanup();
    }
  });

  it("does not clear runningAtMs or start a duplicate run while a live timer job runs past 2 hours", async () => {
    const store = await makeStorePath();
    const startAt = BASE_MS + 1_000;
    const everyMs = 15 * 60_000;

    const runStarted = createDeferred<void>();
    const runDeferred = createDeferred<IsolatedResult>();
    let calls = 0;
    let active = 0;
    let peakActive = 0;

    const runIsolatedAgentJob = vi.fn<CronServiceDeps["runIsolatedAgentJob"]>(async () => {
      calls += 1;
      active += 1;
      peakActive = Math.max(peakActive, active);
      if (calls === 1) {
        runStarted.resolve();
      }
      try {
        return await runDeferred.promise;
      } finally {
        active -= 1;
      }
    });

    const cron = new CronService({
      storePath: store.storePath,
      cronEnabled: true,
      cronConfig: { maxConcurrentRuns: 2 },
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob,
    });

    await cron.start();
    try {
      const job = await cron.add({
        name: "long-untimed-job",
        enabled: true,
        deleteAfterRun: false,
        schedule: { kind: "every", everyMs, anchorMs: startAt - everyMs },
        sessionTarget: "isolated",
        wakeMode: "next-sentry",
        payload: { kind: "agentTurn", message: "two-hour job", timeoutSeconds: 0 },
        delivery: { mode: "none" },
      });

      await vi.advanceTimersByTimeAsync(1_000);
      await runStarted.promise;
      expect(calls).toBe(1);
      expect(peakActive).toBe(1);

      // Jump past STUCK_RUN_MS (2 hours) while the live run is still executing,
      // then drive watchdog and refire ticks.
      vi.setSystemTime(new Date(startAt + 125 * 60_000));
      await vi.advanceTimersByTimeAsync(60_000);
      await flushScheduledTicks(cron);
      await vi.advanceTimersByTimeAsync(2_000);
      await flushScheduledTicks(cron);
      await vi.advanceTimersByTimeAsync(60_000);
      await flushScheduledTicks(cron);

      expect(calls).toBe(1);
      expect(peakActive).toBe(1);
      const midRun = (await cron.list({ includeDisabled: true })).find((entry) => entry.id === job.id);
      expect(midRun?.state.runningAtMs).toBe(startAt);

      runDeferred.resolve({ status: "ok", summary: "completed after 2h" });
      await flushScheduledTicks(cron);

      expect(calls).toBe(1);
      expect(peakActive).toBe(1);
      const finished = (await cron.list({ includeDisabled: true })).find((entry) => entry.id === job.id);
      expect(finished?.state.lastStatus).toBe("ok");
      expect(finished?.state.runningAtMs).toBeUndefined();
    } finally {
      cron.stop();
      await store.cleanup();
    }
  });

  it("does not overlap a job or exceed maxConcurrentRuns when disabled and re-enabled while unwinding", async () => {
    const store = await makeStorePath();
    const startAt = BASE_MS + 1_000;

    const jobAStarted = createDeferred<void>();
    const abortObserved = createDeferred<void>();
    const allowUnwind = createDeferred<void>();
    const jobBDeferred = createDeferred<IsolatedResult>();
    const jobCDeferred = createDeferred<IsolatedResult>();

    let jobACalls = 0;
    let jobAActive = 0;
    let peakJobAActive = 0;
    let jobBCalls = 0;
    let jobCCalls = 0;
    let totalActive = 0;
    let peakTotalActive = 0;

    const runIsolatedAgentJob = vi.fn<CronServiceDeps["runIsolatedAgentJob"]>(async ({ job, abortSignal }) => {
      totalActive += 1;
      peakTotalActive = Math.max(peakTotalActive, totalActive);
      try {
        if (job.name === "unwind-job-a") {
          jobACalls += 1;
          jobAActive += 1;
          peakJobAActive = Math.max(peakJobAActive, jobAActive);
          try {
            if (jobACalls === 1) {
              jobAStarted.resolve();
              await new Promise<void>((resolve) => {
                if (!abortSignal || abortSignal.aborted) {
                  resolve();
                  return;
                }
                abortSignal.addEventListener("abort", () => resolve(), { once: true });
              });
              abortObserved.resolve();
              await allowUnwind.promise;
              throw new Error("aborted");
            }
            return { status: "ok" as const, summary: "second run ok" };
          } finally {
            jobAActive -= 1;
          }
        }
        if (job.name === "unwind-job-b") {
          jobBCalls += 1;
          return await jobBDeferred.promise;
        }
        jobCCalls += 1;
        return await jobCDeferred.promise;
      } finally {
        totalActive -= 1;
      }
    });

    const cron = new CronService({
      storePath: store.storePath,
      cronEnabled: true,
      cronConfig: { maxConcurrentRuns: 2 },
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob,
    });

    await cron.start();
    try {
      const jobA = await cron.add({
        name: "unwind-job-a",
        enabled: true,
        deleteAfterRun: false,
        schedule: { kind: "every", everyMs: 60_000, anchorMs: startAt - 60_000 },
        sessionTarget: "isolated",
        wakeMode: "next-sentry",
        payload: { kind: "agentTurn", message: "first task" },
        delivery: { mode: "none" },
      });

      await vi.advanceTimersByTimeAsync(1_000);
      await jobAStarted.promise;
      expect(jobACalls).toBe(1);

      // Disable job A (aborts Run 1 and clears runningAtMs), leaving Run 1 unwinding.
      await vi.advanceTimersByTimeAsync(2_000);
      await cron.update(jobA.id, { enabled: false });
      await abortObserved.promise;

      // Immediately re-enable job A with a schedule due in 2 s, alongside two
      // sibling jobs due at the same instant.
      const nextDueAt = startAt + 4_000;
      await cron.update(jobA.id, {
        enabled: true,
        schedule: { kind: "every", everyMs: 2_000, anchorMs: startAt + 2_000 },
      });
      await cron.add({
        name: "unwind-job-b",
        enabled: true,
        deleteAfterRun: false,
        schedule: { kind: "at", at: new Date(nextDueAt).toISOString() },
        sessionTarget: "isolated",
        wakeMode: "next-sentry",
        payload: { kind: "agentTurn", message: "sibling b" },
        delivery: { mode: "none" },
      });
      await cron.add({
        name: "unwind-job-c",
        enabled: true,
        deleteAfterRun: false,
        schedule: { kind: "at", at: new Date(nextDueAt).toISOString() },
        sessionTarget: "isolated",
        wakeMode: "next-sentry",
        payload: { kind: "agentTurn", message: "sibling c" },
        delivery: { mode: "none" },
      });

      // Advance to nextDueAt while Run 1 is still unwinding: job A must NOT
      // start a second concurrent run, job B takes slot 2, and job C waits so
      // maxConcurrentRuns (2) is never exceeded.
      await vi.advanceTimersByTimeAsync(2_000);
      await flushScheduledTicks(cron);

      expect(jobACalls).toBe(1);
      expect(peakJobAActive).toBe(1);
      expect(jobBCalls).toBe(1);
      expect(jobCCalls).toBe(0);
      expect(peakTotalActive).toBe(2);

      // Advance past the exact anchor boundary so Run 1's completion sets job
      // A's next slot to startAt + 6_000, then let Run 1 finish unwinding.
      await vi.advanceTimersByTimeAsync(500);
      allowUnwind.resolve();
      await flushScheduledTicks(cron);

      // Run 1 freed slot 1 without evicting job B's slot, so job C starts now.
      expect(jobCCalls).toBe(1);
      expect(peakTotalActive).toBe(2);
      expect(peakJobAActive).toBe(1);

      jobBDeferred.resolve({ status: "ok", summary: "b done" });
      jobCDeferred.resolve({ status: "ok", summary: "c done" });
      await flushScheduledTicks(cron);

      // Job A's next scheduled run proceeds cleanly after Run 1 settled.
      await vi.advanceTimersByTimeAsync(1_500);
      await flushScheduledTicks(cron);

      expect(jobACalls).toBe(2);
      expect(peakJobAActive).toBe(1);
      expect(peakTotalActive).toBe(2);
    } finally {
      cron.stop();
      await store.cleanup();
    }
  });
});
