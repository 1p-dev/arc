import fs from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { CronService, type CronServiceDeps } from "./service.js";
import {
  createCronStoreHarness,
  createDeferred,
  createNoopLogger,
  installCronTestHooks,
  writeCronStoreSnapshot,
} from "./service.test-harness.js";
import { createCronServiceState } from "./service/state.js";
import { ensureLoaded } from "./service/store.js";
import type { CronJob } from "./types.js";

const BASE_TIME_ISO = "2026-12-29T17:59:59.000Z";
const BASE_MS = Date.parse(BASE_TIME_ISO);
const DUE_AT_MS = Date.parse("2026-12-29T18:00:00.000Z");
const NEXT_SLOT_MS = Date.parse("2026-12-29T21:00:00.000Z");
const SESSION_KEY = "agent:main:aa:waiting-job-check";

const noopLogger = createNoopLogger();
const { makeStorePath } = createCronStoreHarness({ prefix: "player-one-cron-waiting-job-" });
installCronTestHooks({
  logger: noopLogger,
  baseTimeIso: BASE_TIME_ISO,
});

type IsolatedResult = Awaited<ReturnType<CronServiceDeps["runIsolatedAgentJob"]>>;
type DeliverSessionInput = NonNullable<CronServiceDeps["deliverSessionInput"]>;

async function flushScheduledTicks(cron: CronService): Promise<void> {
  for (let round = 0; round < 4; round += 1) {
    await cron.status();
    for (let i = 0; i < 20; i += 1) {
      await Promise.resolve();
    }
  }
}

describe("CronService preserves waiting due jobs across mutations", () => {
  it("runs a waiting due job once right after the running job when a third job is added", async () => {
    const store = await makeStorePath();
    const firstStarted = createDeferred<void>();
    const firstDeferred = createDeferred<IsolatedResult>();
    const callsByName = new Map<string, number>();
    const startedAtByName = new Map<string, number>();

    const deliverSessionInput = vi.fn<DeliverSessionInput>(async () => "accepted" as const);
    const runIsolatedAgentJob = vi.fn<CronServiceDeps["runIsolatedAgentJob"]>(async ({ job }) => {
      callsByName.set(job.name, (callsByName.get(job.name) ?? 0) + 1);
      startedAtByName.set(job.name, Date.now());
      if (job.name === "first-running-job") {
        firstStarted.resolve();
        return await firstDeferred.promise;
      }
      return { status: "ok" as const, summary: "waiting job done" };
    });

    const cron = new CronService({
      storePath: store.storePath,
      cronEnabled: true,
      cronConfig: { maxConcurrentRuns: 1 },
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      deliverSessionInput,
      runIsolatedAgentJob,
    });

    await cron.start();
    try {
      await cron.add({
        name: "first-running-job",
        enabled: true,
        deleteAfterRun: false,
        schedule: { kind: "cron", expr: "0 */3 * * *", tz: "UTC", staggerMs: 0 },
        sessionTarget: "isolated",
        wakeMode: "next-sentry",
        payload: { kind: "agentTurn", message: "first task" },
        delivery: { mode: "none" },
      });
      const waitingJob = await cron.add({
        name: "waiting-due-job",
        enabled: true,
        deleteAfterRun: false,
        schedule: { kind: "cron", expr: "0 */3 * * *", tz: "UTC", staggerMs: 0 },
        sessionTarget: "isolated",
        wakeMode: "next-sentry",
        payload: { kind: "agentTurn", message: "waiting task" },
        delivery: { mode: "none" },
      });
      expect(waitingJob.state.nextRunAtMs).toBe(DUE_AT_MS);

      // 18:00:00: first job takes the single concurrency slot; second job waits.
      await vi.advanceTimersByTimeAsync(1_000);
      await firstStarted.promise;
      await flushScheduledTicks(cron);
      expect(callsByName.get("first-running-job")).toBe(1);
      expect(callsByName.get("waiting-due-job") ?? 0).toBe(0);

      // 18:01:15: add a third job (a timer) while the first job is still running.
      await vi.advanceTimersByTimeAsync(75_000);
      await flushScheduledTicks(cron);
      const timerDueAt = DUE_AT_MS + 5 * 60_000 + 29_000;
      await cron.add({
        name: "Timer: check back",
        enabled: true,
        deleteAfterRun: true,
        schedule: { kind: "at", at: new Date(timerDueAt).toISOString() },
        sessionKey: SESSION_KEY,
        sessionTarget: `session:${SESSION_KEY}`,
        wakeMode: "now",
        payload: {
          kind: "sessionInput",
          systemMessage: "Check back timer fired.",
          uiMessage: "Check back",
          maxRuns: 1,
        },
        delivery: { mode: "none" },
      });

      const waitingMidRun = (await cron.list({ includeDisabled: true })).find((job) => job.id === waitingJob.id);
      expect(waitingMidRun?.state.nextRunAtMs).toBe(DUE_AT_MS);

      // 18:01:23: first job finishes; waiting job must run right away, once.
      await vi.advanceTimersByTimeAsync(8_000);
      const finishAt = Date.now();
      firstDeferred.resolve({ status: "ok", summary: "first done" });
      await flushScheduledTicks(cron);

      expect(callsByName.get("waiting-due-job")).toBe(1);
      expect(startedAtByName.get("waiting-due-job")).toBe(finishAt);

      // Step past the refire gap to confirm the waiting job is not run a second time.
      await vi.advanceTimersByTimeAsync(5_000);
      await flushScheduledTicks(cron);
      expect(callsByName.get("waiting-due-job")).toBe(1);

      const waitingAfter = (await cron.list({ includeDisabled: true })).find((job) => job.id === waitingJob.id);
      expect(waitingAfter?.state.lastStatus).toBe("ok");
      expect(waitingAfter?.state.nextRunAtMs).toBe(NEXT_SLOT_MS);
    } finally {
      cron.stop();
      await store.cleanup();
    }
  });

  it("runs a waiting due job once right after the running job when a third job is restored", async () => {
    const store = await makeStorePath();
    const firstStarted = createDeferred<void>();
    const firstDeferred = createDeferred<IsolatedResult>();
    const callsByName = new Map<string, number>();
    const startedAtByName = new Map<string, number>();

    const runIsolatedAgentJob = vi.fn<CronServiceDeps["runIsolatedAgentJob"]>(async ({ job }) => {
      callsByName.set(job.name, (callsByName.get(job.name) ?? 0) + 1);
      startedAtByName.set(job.name, Date.now());
      if (job.name === "first-running-job") {
        firstStarted.resolve();
        return await firstDeferred.promise;
      }
      return { status: "ok" as const, summary: "waiting job done" };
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
    try {
      await cron.add({
        name: "first-running-job",
        enabled: true,
        deleteAfterRun: false,
        schedule: { kind: "cron", expr: "0 */3 * * *", tz: "UTC", staggerMs: 0 },
        sessionTarget: "isolated",
        wakeMode: "next-sentry",
        payload: { kind: "agentTurn", message: "first task" },
        delivery: { mode: "none" },
      });
      const waitingJob = await cron.add({
        name: "waiting-due-job",
        enabled: true,
        deleteAfterRun: false,
        schedule: { kind: "cron", expr: "0 */3 * * *", tz: "UTC", staggerMs: 0 },
        sessionTarget: "isolated",
        wakeMode: "next-sentry",
        payload: { kind: "agentTurn", message: "waiting task" },
        delivery: { mode: "none" },
      });
      expect(waitingJob.state.nextRunAtMs).toBe(DUE_AT_MS);

      await vi.advanceTimersByTimeAsync(1_000);
      await firstStarted.promise;
      await flushScheduledTicks(cron);
      expect(callsByName.get("first-running-job")).toBe(1);
      expect(callsByName.get("waiting-due-job") ?? 0).toBe(0);

      // 18:01:15: restore a third job while the first job is still running.
      await vi.advanceTimersByTimeAsync(75_000);
      await flushScheduledTicks(cron);
      const portableJob: CronJob = {
        id: "restored-third-job",
        name: "Restored reminder",
        enabled: true,
        deleteAfterRun: false,
        createdAtMs: BASE_MS,
        updatedAtMs: BASE_MS,
        schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC", staggerMs: 0 },
        sessionTarget: "main",
        wakeMode: "next-sentry",
        payload: { kind: "systemEvent", text: "restored check" },
        state: {},
      };
      await cron.restorePortable(portableJob, { overwrite: false });

      const waitingMidRun = (await cron.list({ includeDisabled: true })).find((job) => job.id === waitingJob.id);
      expect(waitingMidRun?.state.nextRunAtMs).toBe(DUE_AT_MS);

      // 18:01:23: first job finishes; waiting job must run right away, once.
      await vi.advanceTimersByTimeAsync(8_000);
      const finishAt = Date.now();
      firstDeferred.resolve({ status: "ok", summary: "first done" });
      await flushScheduledTicks(cron);

      expect(callsByName.get("waiting-due-job")).toBe(1);
      expect(startedAtByName.get("waiting-due-job")).toBe(finishAt);

      await vi.advanceTimersByTimeAsync(5_000);
      await flushScheduledTicks(cron);
      expect(callsByName.get("waiting-due-job")).toBe(1);

      const waitingAfter = (await cron.list({ includeDisabled: true })).find((job) => job.id === waitingJob.id);
      expect(waitingAfter?.state.lastStatus).toBe("ok");
      expect(waitingAfter?.state.nextRunAtMs).toBe(NEXT_SLOT_MS);
    } finally {
      cron.stop();
      await store.cleanup();
    }
  });

  it("preserves a past-due job when removing another job before the store is loaded", async () => {
    const store = await makeStorePath();
    const pastDueAt = BASE_MS - 60_000;
    await writeCronStoreSnapshot({
      storePath: store.storePath,
      jobs: [
        {
          id: "waiting-due-job",
          name: "waiting-due-job",
          enabled: true,
          deleteAfterRun: false,
          createdAtMs: pastDueAt - 3 * 60 * 60_000,
          updatedAtMs: pastDueAt - 3 * 60 * 60_000,
          schedule: { kind: "cron", expr: "0 */3 * * *", tz: "UTC", staggerMs: 0 },
          sessionTarget: "isolated",
          wakeMode: "next-sentry",
          payload: { kind: "agentTurn", message: "waiting task" },
          delivery: { mode: "none" },
          state: { nextRunAtMs: pastDueAt },
        },
        {
          id: "removable-job",
          name: "removable-job",
          enabled: true,
          deleteAfterRun: false,
          createdAtMs: pastDueAt,
          updatedAtMs: pastDueAt,
          schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC", staggerMs: 0 },
          sessionTarget: "main",
          wakeMode: "next-sentry",
          payload: { kind: "systemEvent", text: "remove me" },
          state: { nextRunAtMs: NEXT_SLOT_MS },
        },
      ],
    });

    const cron = new CronService({
      storePath: store.storePath,
      cronEnabled: false,
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
    });

    try {
      await expect(cron.remove("removable-job")).resolves.toEqual({ ok: true, removed: true });
      const raw = JSON.parse(await fs.readFile(store.storePath, "utf-8")) as {
        jobs: Array<{ id: string; state?: { nextRunAtMs?: number } }>;
      };
      const persisted = raw.jobs.find((job) => job.id === "waiting-due-job");
      expect(persisted?.state?.nextRunAtMs).toBe(pastDueAt);
    } finally {
      cron.stop();
      await store.cleanup();
    }
  });

  it("ensureLoaded without skipRecompute keeps past-due jobs due while filling missing nextRunAtMs", async () => {
    const store = await makeStorePath();
    const pastDueAt = BASE_MS - 60_000;
    await writeCronStoreSnapshot({
      storePath: store.storePath,
      jobs: [
        {
          id: "past-due-job",
          name: "past-due-job",
          enabled: true,
          deleteAfterRun: false,
          createdAtMs: pastDueAt - 3 * 60 * 60_000,
          updatedAtMs: pastDueAt - 3 * 60 * 60_000,
          schedule: { kind: "cron", expr: "0 */3 * * *", tz: "UTC", staggerMs: 0 },
          sessionTarget: "isolated",
          wakeMode: "next-sentry",
          payload: { kind: "agentTurn", message: "past due" },
          delivery: { mode: "none" },
          state: { nextRunAtMs: pastDueAt },
        },
        {
          id: "missing-next-job",
          name: "missing-next-job",
          enabled: true,
          deleteAfterRun: false,
          createdAtMs: pastDueAt,
          updatedAtMs: pastDueAt,
          schedule: { kind: "cron", expr: "0 */3 * * *", tz: "UTC", staggerMs: 0 },
          sessionTarget: "main",
          wakeMode: "next-sentry",
          payload: { kind: "systemEvent", text: "fill missing next" },
          state: {},
        },
      ],
    });

    const state = createCronServiceState({
      storePath: store.storePath,
      cronEnabled: true,
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
    });

    await ensureLoaded(state);
    const pastDue = state.store?.jobs.find((job) => job.id === "past-due-job");
    const missingNext = state.store?.jobs.find((job) => job.id === "missing-next-job");
    expect(pastDue?.state.nextRunAtMs).toBe(pastDueAt);
    expect(missingNext?.state.nextRunAtMs).toBe(DUE_AT_MS);
  });

  it("does not re-run startup-interrupted or resumed recurring jobs when add() arms the timer during catch-up", async () => {
    const store = await makeStorePath();
    const bootNow = DUE_AT_MS + 5 * 60_000; // 18:05:00 (past 18:00 slot, well before 21:00)
    vi.setSystemTime(new Date(bootNow));
    const pastDueAt = DUE_AT_MS;
    await writeCronStoreSnapshot({
      storePath: store.storePath,
      jobs: [
        {
          id: "missed-catchup-job",
          name: "missed-catchup-job",
          enabled: true,
          deleteAfterRun: false,
          createdAtMs: pastDueAt - 3 * 60 * 60_000,
          updatedAtMs: pastDueAt - 3 * 60 * 60_000,
          schedule: { kind: "cron", expr: "0 */3 * * *", tz: "UTC", staggerMs: 0 },
          sessionTarget: "isolated",
          wakeMode: "next-sentry",
          payload: { kind: "agentTurn", message: "missed catch-up" },
          delivery: { mode: "none" },
          state: { nextRunAtMs: pastDueAt },
        },
        {
          id: "resumed-in-chat-job",
          name: "resumed-in-chat-job",
          enabled: true,
          deleteAfterRun: false,
          createdAtMs: pastDueAt - 3 * 60 * 60_000,
          updatedAtMs: pastDueAt - 3 * 60 * 60_000,
          schedule: { kind: "cron", expr: "0 */3 * * *", tz: "UTC", staggerMs: 0 },
          sessionTarget: "isolated",
          wakeMode: "next-sentry",
          payload: { kind: "agentTurn", message: "already resumed" },
          delivery: { mode: "none" },
          state: { nextRunAtMs: pastDueAt },
        },
        {
          id: "stale-running-job",
          name: "stale-running-job",
          enabled: true,
          deleteAfterRun: false,
          createdAtMs: pastDueAt - 3 * 60 * 60_000,
          updatedAtMs: pastDueAt - 3 * 60 * 60_000,
          schedule: { kind: "cron", expr: "0 */3 * * *", tz: "UTC", staggerMs: 0 },
          sessionTarget: "isolated",
          wakeMode: "next-sentry",
          payload: { kind: "agentTurn", message: "stale running" },
          delivery: { mode: "none" },
          state: { nextRunAtMs: pastDueAt, runningAtMs: pastDueAt + 1_000 },
        },
      ],
    });

    const catchupStarted = createDeferred<void>();
    const catchupFinish = createDeferred<IsolatedResult>();
    const callsById = new Map<string, number>();

    const cron = new CronService({
      storePath: store.storePath,
      cronEnabled: true,
      cronConfig: { maxConcurrentRuns: 1 },
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      deliverSessionInput: vi.fn<DeliverSessionInput>(async () => "accepted" as const),
      runIsolatedAgentJob: vi.fn<CronServiceDeps["runIsolatedAgentJob"]>(async ({ job }) => {
        callsById.set(job.id, (callsById.get(job.id) ?? 0) + 1);
        if (job.id === "missed-catchup-job") {
          catchupStarted.resolve();
          return await catchupFinish.promise;
        }
        return { status: "ok" as const, summary: "unexpected" };
      }),
    });

    try {
      const startPromise = cron.start({ resumedJobIds: new Set(["resumed-in-chat-job"]) });
      await catchupStarted.promise;

      // Adding a timer while startup catch-up is running arms the timer loop.
      await cron.add({
        name: "Timer: during startup catch-up",
        enabled: true,
        deleteAfterRun: true,
        schedule: { kind: "at", at: new Date(bootNow + 10 * 60_000).toISOString() },
        sessionKey: SESSION_KEY,
        sessionTarget: `session:${SESSION_KEY}`,
        wakeMode: "now",
        payload: {
          kind: "sessionInput",
          systemMessage: "Check back",
          uiMessage: "Check back",
          maxRuns: 1,
        },
        delivery: { mode: "none" },
      });

      // Advance past MIN_REFIRE_GAP_MS (2 s) while catch-up is still in flight.
      await vi.advanceTimersByTimeAsync(5_000);
      await flushScheduledTicks(cron);

      expect(callsById.get("resumed-in-chat-job") ?? 0).toBe(0);
      expect(callsById.get("stale-running-job") ?? 0).toBe(0);

      catchupFinish.resolve({ status: "ok", summary: "catch-up done" });
      await startPromise;
      await vi.advanceTimersByTimeAsync(5_000);
      await flushScheduledTicks(cron);

      expect(callsById.get("missed-catchup-job")).toBe(1);
      expect(callsById.get("resumed-in-chat-job") ?? 0).toBe(0);
      expect(callsById.get("stale-running-job") ?? 0).toBe(0);

      const jobs = await cron.list({ includeDisabled: true });
      const resumed = jobs.find((job) => job.id === "resumed-in-chat-job");
      const stale = jobs.find((job) => job.id === "stale-running-job");
      expect(resumed?.state.nextRunAtMs).toBe(NEXT_SLOT_MS);
      expect(stale?.state.nextRunAtMs).toBe(NEXT_SLOT_MS);
    } finally {
      cron.stop();
      await store.cleanup();
    }
  });

  it("does not re-run a startup-deferred missed job if a timer tick already ran it during catch-up", async () => {
    const store = await makeStorePath();
    const pastDueFirst = BASE_MS - 60_000;
    const pastDueDeferred = BASE_MS - 30_000;
    await writeCronStoreSnapshot({
      storePath: store.storePath,
      jobs: [
        {
          id: "missed-immediate",
          name: "missed-immediate",
          enabled: true,
          deleteAfterRun: false,
          createdAtMs: pastDueFirst - 3 * 60 * 60_000,
          updatedAtMs: pastDueFirst - 3 * 60 * 60_000,
          schedule: { kind: "cron", expr: "0 */3 * * *", tz: "UTC", staggerMs: 0 },
          sessionTarget: "isolated",
          wakeMode: "next-sentry",
          payload: { kind: "agentTurn", message: "first missed" },
          delivery: { mode: "none" },
          state: { nextRunAtMs: pastDueFirst },
        },
        {
          id: "missed-deferred",
          name: "missed-deferred",
          enabled: true,
          deleteAfterRun: false,
          createdAtMs: pastDueDeferred - 3 * 60 * 60_000,
          updatedAtMs: pastDueDeferred - 3 * 60 * 60_000,
          schedule: { kind: "cron", expr: "0 */3 * * *", tz: "UTC", staggerMs: 0 },
          sessionTarget: "isolated",
          wakeMode: "next-sentry",
          payload: { kind: "agentTurn", message: "deferred missed" },
          delivery: { mode: "none" },
          state: { nextRunAtMs: pastDueDeferred },
        },
      ],
    });

    const catchupStarted = createDeferred<void>();
    const catchupFinish = createDeferred<IsolatedResult>();
    const callsById = new Map<string, number>();

    const cron = new CronService({
      storePath: store.storePath,
      cronEnabled: true,
      cronConfig: { maxConcurrentRuns: 1 },
      maxMissedJobsPerRestart: 1,
      missedJobStaggerMs: 5_000,
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      deliverSessionInput: vi.fn<DeliverSessionInput>(async () => "accepted" as const),
      runIsolatedAgentJob: vi.fn<CronServiceDeps["runIsolatedAgentJob"]>(async ({ job }) => {
        callsById.set(job.id, (callsById.get(job.id) ?? 0) + 1);
        if (job.id === "missed-immediate") {
          catchupStarted.resolve();
          return await catchupFinish.promise;
        }
        return { status: "ok" as const, summary: "deferred ran once" };
      }),
    });

    try {
      const startPromise = cron.start();
      await catchupStarted.promise;

      // Add a timer while catch-up runs, arming the timer loop so the deferred
      // past-due job runs on the tick at +2 s (now = 18:00:01 -> next slot = 21:00:00).
      await cron.add({
        name: "Timer: triggers tick during catch-up",
        enabled: true,
        deleteAfterRun: true,
        schedule: { kind: "at", at: new Date(BASE_MS + 10 * 60_000).toISOString() },
        sessionKey: SESSION_KEY,
        sessionTarget: `session:${SESSION_KEY}`,
        wakeMode: "now",
        payload: {
          kind: "sessionInput",
          systemMessage: "Check back",
          uiMessage: "Check back",
          maxRuns: 1,
        },
        delivery: { mode: "none" },
      });

      await vi.advanceTimersByTimeAsync(2_000);
      await flushScheduledTicks(cron);
      expect(callsById.get("missed-deferred")).toBe(1);

      // Finish catch-up; applyStartupCatchupOutcomes must not overwrite the
      // already-executed deferred job's nextRunAtMs with baseNow + staggerMs.
      catchupFinish.resolve({ status: "ok", summary: "immediate done" });
      await startPromise;

      await vi.advanceTimersByTimeAsync(10_000);
      await flushScheduledTicks(cron);

      expect(callsById.get("missed-deferred")).toBe(1);
      const deferredAfter = (await cron.list({ includeDisabled: true })).find((job) => job.id === "missed-deferred");
      expect(deferredAfter?.state.nextRunAtMs).toBe(NEXT_SLOT_MS);
    } finally {
      cron.stop();
      await store.cleanup();
    }
  });

  it("does not skip a job that becomes due while startup catch-up is running", async () => {
    const store = await makeStorePath();
    const pastDueAt = BASE_MS - 5 * 60_000;
    await writeCronStoreSnapshot({
      storePath: store.storePath,
      jobs: [
        {
          id: "missed-before-boot",
          name: "missed-before-boot",
          enabled: true,
          deleteAfterRun: false,
          createdAtMs: pastDueAt - 3 * 60 * 60_000,
          updatedAtMs: pastDueAt - 3 * 60 * 60_000,
          schedule: { kind: "cron", expr: "0 */3 * * *", tz: "UTC", staggerMs: 0 },
          sessionTarget: "isolated",
          wakeMode: "next-sentry",
          payload: { kind: "agentTurn", message: "missed before boot" },
          delivery: { mode: "none" },
          state: { nextRunAtMs: pastDueAt },
        },
        {
          id: "becomes-due-during-catchup",
          name: "becomes-due-during-catchup",
          enabled: true,
          deleteAfterRun: false,
          createdAtMs: pastDueAt,
          updatedAtMs: pastDueAt,
          schedule: { kind: "cron", expr: "0 */3 * * *", tz: "UTC", staggerMs: 0 },
          sessionTarget: "isolated",
          wakeMode: "next-sentry",
          payload: { kind: "agentTurn", message: "due during catch-up" },
          delivery: { mode: "none" },
          state: { nextRunAtMs: DUE_AT_MS },
        },
      ],
    });

    const catchupStarted = createDeferred<void>();
    const catchupFinish = createDeferred<IsolatedResult>();
    const callsById = new Map<string, number>();

    const cron = new CronService({
      storePath: store.storePath,
      cronEnabled: true,
      cronConfig: { maxConcurrentRuns: 1 },
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob: vi.fn<CronServiceDeps["runIsolatedAgentJob"]>(async ({ job }) => {
        callsById.set(job.id, (callsById.get(job.id) ?? 0) + 1);
        if (job.id === "missed-before-boot") {
          catchupStarted.resolve();
          return await catchupFinish.promise;
        }
        return { status: "ok" as const, summary: "ran after catch-up" };
      }),
    });

    try {
      const startPromise = cron.start();
      await catchupStarted.promise;

      // Advance wall clock past DUE_AT_MS (18:00:00) while catch-up is running.
      vi.setSystemTime(new Date(DUE_AT_MS + 30_000));
      catchupFinish.resolve({ status: "ok", summary: "missed done" });
      await startPromise;

      const rightAfterStart = (await cron.list({ includeDisabled: true })).find(
        (job) => job.id === "becomes-due-during-catchup",
      );
      expect(rightAfterStart?.state.nextRunAtMs).toBe(DUE_AT_MS);

      // Let the armed timer fire and execute the job that became due during catch-up.
      await vi.advanceTimersByTimeAsync(5_000);
      await flushScheduledTicks(cron);

      expect(callsById.get("becomes-due-during-catchup")).toBe(1);
      const afterRun = (await cron.list({ includeDisabled: true })).find(
        (job) => job.id === "becomes-due-during-catchup",
      );
      expect(afterRun?.state.lastStatus).toBe("ok");
      expect(afterRun?.state.nextRunAtMs).toBe(NEXT_SLOT_MS);
    } finally {
      cron.stop();
      await store.cleanup();
    }
  });

  it("clears already-succeeded enabled one-time jobs at startup without dropping rescheduled ones", async () => {
    const store = await makeStorePath();
    const bootNow = DUE_AT_MS + 5 * 60_000; // 18:05:00
    vi.setSystemTime(new Date(bootNow));
    const pastAt = DUE_AT_MS; // 18:00:00
    const rescheduledAt = DUE_AT_MS + 2 * 60_000; // 18:02:00 (> lastRunAtMs, <= bootNow)
    await writeCronStoreSnapshot({
      storePath: store.storePath,
      jobs: [
        {
          id: "missed-catchup-job",
          name: "missed-catchup-job",
          enabled: true,
          deleteAfterRun: false,
          createdAtMs: pastAt - 3 * 60 * 60_000,
          updatedAtMs: pastAt - 3 * 60 * 60_000,
          schedule: { kind: "cron", expr: "0 */3 * * *", tz: "UTC", staggerMs: 0 },
          sessionTarget: "isolated",
          wakeMode: "next-sentry",
          payload: { kind: "agentTurn", message: "missed catch-up" },
          delivery: { mode: "none" },
          state: { nextRunAtMs: pastAt },
        },
        {
          id: "already-succeeded-at",
          name: "already-succeeded-at",
          enabled: true,
          deleteAfterRun: false,
          createdAtMs: pastAt - 60_000,
          updatedAtMs: pastAt,
          schedule: { kind: "at", at: new Date(pastAt).toISOString() },
          sessionTarget: "isolated",
          wakeMode: "next-sentry",
          payload: { kind: "agentTurn", message: "already succeeded once" },
          delivery: { mode: "none" },
          state: { nextRunAtMs: pastAt, lastRunAtMs: pastAt, lastStatus: "ok" },
        },
        {
          id: "rescheduled-after-ok-at",
          name: "rescheduled-after-ok-at",
          enabled: true,
          deleteAfterRun: false,
          createdAtMs: pastAt - 60_000,
          updatedAtMs: rescheduledAt,
          schedule: { kind: "at", at: new Date(rescheduledAt).toISOString() },
          sessionTarget: "isolated",
          wakeMode: "next-sentry",
          payload: { kind: "agentTurn", message: "rescheduled after ok" },
          delivery: { mode: "none" },
          state: { nextRunAtMs: rescheduledAt, lastRunAtMs: pastAt, lastStatus: "ok" },
        },
      ],
    });

    const catchupStarted = createDeferred<void>();
    const catchupFinish = createDeferred<IsolatedResult>();
    const callsById = new Map<string, number>();

    const cron = new CronService({
      storePath: store.storePath,
      cronEnabled: true,
      cronConfig: { maxConcurrentRuns: 1 },
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      deliverSessionInput: vi.fn<DeliverSessionInput>(async () => "accepted" as const),
      runIsolatedAgentJob: vi.fn<CronServiceDeps["runIsolatedAgentJob"]>(async ({ job }) => {
        callsById.set(job.id, (callsById.get(job.id) ?? 0) + 1);
        if (job.id === "missed-catchup-job") {
          catchupStarted.resolve();
          return await catchupFinish.promise;
        }
        return { status: "ok" as const, summary: "ran" };
      }),
    });

    try {
      const startPromise = cron.start();
      await catchupStarted.promise;

      // Arm the timer while catch-up is still in flight; already-succeeded-at
      // must already have its nextRunAtMs cleared so the tick cannot re-run it.
      await cron.add({
        name: "Timer: during catch-up",
        enabled: true,
        deleteAfterRun: true,
        schedule: { kind: "at", at: new Date(bootNow + 10 * 60_000).toISOString() },
        sessionKey: SESSION_KEY,
        sessionTarget: `session:${SESSION_KEY}`,
        wakeMode: "now",
        payload: {
          kind: "sessionInput",
          systemMessage: "Check back",
          uiMessage: "Check back",
          maxRuns: 1,
        },
        delivery: { mode: "none" },
      });

      await vi.advanceTimersByTimeAsync(5_000);
      await flushScheduledTicks(cron);
      expect(callsById.get("already-succeeded-at") ?? 0).toBe(0);

      catchupFinish.resolve({ status: "ok", summary: "catch-up done" });
      await startPromise;
      await vi.advanceTimersByTimeAsync(5_000);
      await flushScheduledTicks(cron);

      expect(callsById.get("already-succeeded-at") ?? 0).toBe(0);
      expect(callsById.get("rescheduled-after-ok-at")).toBe(1);

      const jobs = await cron.list({ includeDisabled: true });
      const succeededAt = jobs.find((job) => job.id === "already-succeeded-at");
      expect(succeededAt?.state.nextRunAtMs).toBeUndefined();
    } finally {
      cron.stop();
      await store.cleanup();
    }
  });

  it("advances already-executed expired slots at startup while keeping unexecuted missed slots due", async () => {
    const store = await makeStorePath();
    const bootNow = DUE_AT_MS + 5 * 60_000; // 18:05:00
    vi.setSystemTime(new Date(bootNow));
    const pastAt = DUE_AT_MS; // 18:00:00
    await writeCronStoreSnapshot({
      storePath: store.storePath,
      jobs: [
        {
          id: "already-executed-recurring",
          name: "already-executed-recurring",
          enabled: true,
          deleteAfterRun: false,
          createdAtMs: pastAt - 3 * 60 * 60_000,
          updatedAtMs: pastAt,
          schedule: { kind: "cron", expr: "0 */3 * * *", tz: "UTC", staggerMs: 0 },
          sessionTarget: "isolated",
          wakeMode: "next-sentry",
          payload: { kind: "agentTurn", message: "expired already executed" },
          delivery: { mode: "none" },
          state: { nextRunAtMs: pastAt, lastRunAtMs: pastAt + 1_000, lastStatus: "ok" },
        },
        {
          id: "unexecuted-missed",
          name: "unexecuted-missed",
          enabled: true,
          deleteAfterRun: false,
          createdAtMs: pastAt - 3 * 60 * 60_000,
          updatedAtMs: pastAt - 3 * 60 * 60_000,
          schedule: { kind: "cron", expr: "0 */3 * * *", tz: "UTC", staggerMs: 0 },
          sessionTarget: "isolated",
          wakeMode: "next-sentry",
          payload: { kind: "agentTurn", message: "still due" },
          delivery: { mode: "none" },
          state: { nextRunAtMs: pastAt },
        },
      ],
    });

    const cron = new CronService({
      storePath: store.storePath,
      cronEnabled: true,
      skipStartupCatchup: () => true,
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
    });

    try {
      await cron.start();
      const jobs = await cron.list({ includeDisabled: true });
      const executed = jobs.find((job) => job.id === "already-executed-recurring");
      const unexecuted = jobs.find((job) => job.id === "unexecuted-missed");
      expect(executed?.state.nextRunAtMs).toBe(NEXT_SLOT_MS);
      expect(unexecuted?.state.nextRunAtMs).toBe(pastAt);
    } finally {
      cron.stop();
      await store.cleanup();
    }
  });
});
