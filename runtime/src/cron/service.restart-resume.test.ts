import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { beginGatewayInstance, markRunActive, recoverInterruptedRuns } from "../gateway/active-runs.js";
import { clearCommandLane, setCommandLaneConcurrency } from "../process/command-queue.js";
import { CommandLane } from "../process/lanes.js";
import {
  type CronServiceOptions,
  createDueIsolatedJob,
  createIsolatedRegressionJob,
  noopLogger,
  setupCronIssueRegressionFixtures,
  writeCronJobs,
} from "./service.issue-regressions.test-helpers.js";
import { CronService } from "./service.js";
import { createDeferred } from "./service.test-harness.js";

const systemEntryMocks = vi.hoisted(() => ({
  appendSystemEntry: vi.fn(() => ({ ok: true })),
  appendSystemEntryInSessionLane: vi.fn(async () => ({ ok: true })),
}));

vi.mock("../gateway/system-entry.js", () => systemEntryMocks);

type RecoveryDelivery = Parameters<typeof recoverInterruptedRuns>[0]["deliver"];

describe("Cron startup skips recurring jobs whose own interrupted turn was resumed in chat", () => {
  const { makeStorePath } = setupCronIssueRegressionFixtures();
  let stateDir: string;
  let previousStateDir: string | undefined;

  beforeEach(() => {
    vi.useRealTimers();
    previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-cron-restart-resume-"));
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    beginGatewayInstance();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.restoreAllMocks();
    vi.useRealTimers();
    clearCommandLane(CommandLane.Cron);
    setCommandLaneConcurrency(CommandLane.Cron, 1);
    if (previousStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
    }
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it("does not re-run an acted recurring job whose own turn was resumed after an orderly restart", async () => {
    const store = makeStorePath();
    const now = Date.now();
    const dueAtMs = now - 10_000;
    const chatSessionKey = "agent:main:main";
    await writeCronJobs(store.storePath, [
      {
        ...createIsolatedRegressionJob({
          id: "recurring-acted",
          name: "recurring acted in chat",
          scheduledAt: dueAtMs,
          schedule: { kind: "every", everyMs: 60_000, anchorMs: dueAtMs - 60_000 },
          payload: { kind: "agentTurn", message: "send report" },
          state: { nextRunAtMs: dueAtMs },
        }),
        sessionTarget: `session:${chatSessionKey}`,
      },
    ]);

    const started = createDeferred<void>();
    const firstRunner = vi.fn<CronServiceOptions["runIsolatedAgentJob"]>(async ({ abortSignal, onActed }) => {
      markRunActive({ sessionKey: chatSessionKey, runId: "cron-run-1", cronJobId: "recurring-acted" });
      onActed?.();
      started.resolve();
      await new Promise<void>((resolve) => {
        abortSignal?.addEventListener("abort", () => resolve(), { once: true });
      });
      throw new Error("aborted");
    });

    const firstCron = new CronService({
      cronEnabled: true,
      storePath: store.storePath,
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob: firstRunner,
    });

    const firstStart = firstCron.start();
    await started.promise;
    firstCron.stop();
    await firstStart;

    // Boot 2: gateway restarts, resumes the interrupted chat turn, then starts cron.
    beginGatewayInstance();
    const resumedCronJobIds = new Set<string>();
    const deliver = vi.fn<RecoveryDelivery>(() => ({ deliveryId: "del-1", status: "queued" as const }));
    const recovery = await recoverInterruptedRuns({
      deliver,
      deliverWithRunAuthority: (params) => deliver(params),
      onResumed: (run) => {
        if (run.cronJobId) {
          resumedCronJobIds.add(run.cronJobId);
        }
      },
    });
    expect(recovery.queued).toBe(1);
    expect(resumedCronJobIds.has("recurring-acted")).toBe(true);

    const secondRunner = vi.fn<CronServiceOptions["runIsolatedAgentJob"]>(async () => ({
      status: "ok" as const,
      summary: "duplicate run",
    }));
    const secondCron = new CronService({
      cronEnabled: true,
      storePath: store.storePath,
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob: secondRunner,
    });

    await secondCron.start({ resumedJobIds: resumedCronJobIds });
    expect(secondRunner).not.toHaveBeenCalled();

    const afterRestart = (await secondCron.list({ includeDisabled: true })).find((job) => job.id === "recurring-acted");
    expect(afterRestart?.enabled).toBe(true);
    expect(afterRestart?.state.actedAtMs).toBeUndefined();
    expect(afterRestart?.state.runningAtMs).toBeUndefined();
    expect(afterRestart?.state.nextRunAtMs).toBeGreaterThan(now);
    secondCron.stop();
  });

  it("still runs a recurring job that was waiting behind a person's turn in the same chat", async () => {
    const store = makeStorePath();
    const now = Date.now();
    const dueAtMs = now - 10_000;
    const chatSessionKey = "agent:main:main";
    await writeCronJobs(store.storePath, [
      {
        ...createIsolatedRegressionJob({
          id: "waiting-job",
          name: "waiting behind operator turn",
          scheduledAt: dueAtMs,
          schedule: { kind: "every", everyMs: 60_000, anchorMs: dueAtMs - 60_000 },
          payload: { kind: "agentTurn", message: "periodic check" },
          state: { nextRunAtMs: dueAtMs },
        }),
        sessionTarget: `session:${chatSessionKey}`,
      },
    ]);

    // The person's turn owns active-runs.json (no cronJobId). The recurring job
    // queued behind it and never began running before the orderly restart.
    markRunActive({ sessionKey: chatSessionKey, runId: "operator-turn-1" });

    beginGatewayInstance();
    const resumedCronJobIds = new Set<string>();
    const deliver = vi.fn<RecoveryDelivery>(() => ({ deliveryId: "del-op", status: "queued" as const }));
    const recovery = await recoverInterruptedRuns({
      deliver,
      deliverWithRunAuthority: (params) => deliver(params),
      onResumed: (run) => {
        if (run.cronJobId) {
          resumedCronJobIds.add(run.cronJobId);
        }
      },
    });
    expect(recovery.queued).toBe(1);
    expect(resumedCronJobIds.size).toBe(0);

    const secondRunner = vi.fn<CronServiceOptions["runIsolatedAgentJob"]>(async () => ({
      status: "ok" as const,
      summary: "ran waiting job",
    }));
    const secondCron = new CronService({
      cronEnabled: true,
      storePath: store.storePath,
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob: secondRunner,
    });

    await secondCron.start({ resumedJobIds: resumedCronJobIds });
    expect(secondRunner).toHaveBeenCalledTimes(1);
    const afterRestart = (await secondCron.list({ includeDisabled: true })).find((job) => job.id === "waiting-job");
    expect(afterRestart?.state.lastStatus).toBe("ok");
    secondCron.stop();
  });

  it("still runs a recurring job that was waiting behind another job in the same chat", async () => {
    const store = makeStorePath();
    const now = Date.now();
    const dueAtMs = now - 10_000;
    const chatSessionKey = "agent:main:main";
    await writeCronJobs(store.storePath, [
      {
        ...createIsolatedRegressionJob({
          id: "running-job",
          name: "first job",
          scheduledAt: dueAtMs,
          schedule: { kind: "every", everyMs: 60_000, anchorMs: dueAtMs - 60_000 },
          payload: { kind: "agentTurn", message: "first" },
          state: { nextRunAtMs: dueAtMs },
        }),
        sessionTarget: `session:${chatSessionKey}`,
      },
      {
        ...createIsolatedRegressionJob({
          id: "waiting-job",
          name: "second job waiting behind first",
          scheduledAt: dueAtMs + 1_000,
          schedule: { kind: "every", everyMs: 60_000, anchorMs: dueAtMs - 59_000 },
          payload: { kind: "agentTurn", message: "second" },
          state: { nextRunAtMs: dueAtMs + 1_000 },
        }),
        sessionTarget: `session:${chatSessionKey}`,
      },
    ]);

    markRunActive({ sessionKey: chatSessionKey, runId: "cron-run-first", cronJobId: "running-job" });

    beginGatewayInstance();
    const resumedCronJobIds = new Set<string>();
    const deliver = vi.fn<RecoveryDelivery>(() => ({ deliveryId: "del-first", status: "queued" as const }));
    await recoverInterruptedRuns({
      deliver,
      deliverWithRunAuthority: (params) => deliver(params),
      onResumed: (run) => {
        if (run.cronJobId) {
          resumedCronJobIds.add(run.cronJobId);
        }
      },
    });
    expect([...resumedCronJobIds]).toEqual(["running-job"]);

    const ranJobIds: string[] = [];
    const secondRunner = vi.fn<CronServiceOptions["runIsolatedAgentJob"]>(async ({ job }) => {
      ranJobIds.push(job.id);
      return { status: "ok" as const, summary: "ok" };
    });
    const secondCron = new CronService({
      cronEnabled: true,
      storePath: store.storePath,
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob: secondRunner,
    });

    await secondCron.start({ resumedJobIds: resumedCronJobIds });
    expect(ranJobIds).toEqual(["waiting-job"]);
    secondCron.stop();
  });

  it("still runs a cut-off recurring job when restart recovery did not resume it", async () => {
    const store = makeStorePath();
    const now = Date.now();
    const dueAtMs = now - 10_000;
    const chatSessionKey = "agent:main:main";
    await writeCronJobs(store.storePath, [
      {
        ...createIsolatedRegressionJob({
          id: "not-resumed",
          name: "not resumed",
          scheduledAt: dueAtMs,
          schedule: { kind: "every", everyMs: 60_000, anchorMs: dueAtMs - 60_000 },
          payload: { kind: "agentTurn", message: "check" },
          state: { nextRunAtMs: dueAtMs },
        }),
        sessionTarget: `session:${chatSessionKey}`,
      },
    ]);

    markRunActive({ sessionKey: chatSessionKey, runId: "cron-run-dropped", cronJobId: "not-resumed" });

    beginGatewayInstance();
    const resumedCronJobIds = new Set<string>();
    const deliver = vi.fn<RecoveryDelivery>(() => ({ deliveryId: "del-dropped", status: "dropped" as const }));
    const recovery = await recoverInterruptedRuns({
      deliver,
      deliverWithRunAuthority: (params) => deliver(params),
      onResumed: (run) => {
        if (run.cronJobId) {
          resumedCronJobIds.add(run.cronJobId);
        }
      },
    });
    expect(recovery.failed).toBe(1);
    expect(resumedCronJobIds.size).toBe(0);

    const secondRunner = vi.fn<CronServiceOptions["runIsolatedAgentJob"]>(async () => ({
      status: "ok" as const,
      summary: "ran after drop",
    }));
    const secondCron = new CronService({
      cronEnabled: true,
      storePath: store.storePath,
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob: secondRunner,
    });

    await secondCron.start({ resumedJobIds: resumedCronJobIds });
    expect(secondRunner).toHaveBeenCalledTimes(1);
    secondCron.stop();
  });

  it("leaves one-time jobs unchanged even if their id appears in resumedJobIds", async () => {
    const store = makeStorePath();
    const now = Date.now();
    const dueAtMs = now - 5_000;
    await writeCronJobs(store.storePath, [
      createDueIsolatedJob({
        id: "one-time-unacted",
        nowMs: now,
        nextRunAtMs: dueAtMs,
        deleteAfterRun: false,
      }),
    ]);

    const runner = vi.fn<CronServiceOptions["runIsolatedAgentJob"]>(async () => ({
      status: "ok" as const,
      summary: "ran once",
    }));
    const cron = new CronService({
      cronEnabled: true,
      storePath: store.storePath,
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob: runner,
    });

    await cron.start({ resumedJobIds: new Set(["one-time-unacted"]) });
    expect(runner).toHaveBeenCalledTimes(1);
    cron.stop();
  });

  it("does not replay a wall-clock cron job on a second restart before the next slot", async () => {
    const store = makeStorePath();
    // Anchor on a fixed clock: hourly at :00 UTC, T0 = 09:00, T1 = 10:00 (cut off & resumed at 10:05),
    // T2 = 11:00. Second restart at 10:15 must NOT replay T1; third restart at 11:05 MUST run missed T2.
    const t0 = Date.parse("2026-06-15T09:00:00.000Z");
    const t1 = Date.parse("2026-06-15T10:00:00.000Z");
    const boot2Now = Date.parse("2026-06-15T10:05:00.000Z");
    const boot3Now = Date.parse("2026-06-15T10:15:00.000Z");
    const boot4Now = Date.parse("2026-06-15T11:05:00.000Z");

    await writeCronJobs(store.storePath, [
      {
        ...createIsolatedRegressionJob({
          id: "wall-clock-cron",
          name: "hourly wall-clock cron",
          scheduledAt: t1,
          schedule: { kind: "cron", expr: "0 * * * *", tz: "UTC", staggerMs: 0 },
          payload: { kind: "agentTurn", message: "hourly check" },
          state: { lastRunAtMs: t0, lastStatus: "ok", nextRunAtMs: t1 },
        }),
        sessionTarget: "session:agent:main:main",
      },
    ]);

    // Boot 2: job's T1 turn was resumed in chat.
    const boot2Runner = vi.fn<CronServiceOptions["runIsolatedAgentJob"]>(async () => ({
      status: "ok" as const,
      summary: "unexpected",
    }));
    const boot2Cron = new CronService({
      cronEnabled: true,
      storePath: store.storePath,
      nowMs: () => boot2Now,
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob: boot2Runner,
    });
    await boot2Cron.start({ resumedJobIds: new Set(["wall-clock-cron"]) });
    expect(boot2Runner).not.toHaveBeenCalled();
    boot2Cron.stop();

    // Boot 3 (second restart at 10:15, before T2 = 11:00; resumed turn already finished so active-runs is empty).
    const boot3Runner = vi.fn<CronServiceOptions["runIsolatedAgentJob"]>(async () => ({
      status: "ok" as const,
      summary: "unexpected replay",
    }));
    const boot3Cron = new CronService({
      cronEnabled: true,
      storePath: store.storePath,
      nowMs: () => boot3Now,
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob: boot3Runner,
    });
    await boot3Cron.start();
    expect(boot3Runner).not.toHaveBeenCalled();
    boot3Cron.stop();

    // Boot 4 (restart at 11:05, after T2 = 11:00 was genuinely missed while down): MUST run once.
    const boot4Runner = vi.fn<CronServiceOptions["runIsolatedAgentJob"]>(async () => ({
      status: "ok" as const,
      summary: "ran T2",
    }));
    const boot4Cron = new CronService({
      cronEnabled: true,
      storePath: store.storePath,
      nowMs: () => boot4Now,
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob: boot4Runner,
    });
    await boot4Cron.start();
    expect(boot4Runner).toHaveBeenCalledTimes(1);
    const finalJob = (await boot4Cron.list({ includeDisabled: true })).find((j) => j.id === "wall-clock-cron");
    expect(finalJob?.state.resumedAtMs).toBeUndefined();
    boot4Cron.stop();
  });

  it("does not replay a wall-clock times job on a second restart before the next slot", async () => {
    const store = makeStorePath();
    const t0 = Date.parse("2026-06-15T09:00:00.000Z");
    const t1 = Date.parse("2026-06-15T10:00:00.000Z");
    const boot2Now = Date.parse("2026-06-15T10:05:00.000Z");
    const boot3Now = Date.parse("2026-06-15T10:20:00.000Z");

    await writeCronJobs(store.storePath, [
      {
        ...createIsolatedRegressionJob({
          id: "wall-clock-times",
          name: "fixed times job",
          scheduledAt: t1,
          schedule: {
            kind: "times",
            tz: "UTC",
            rules: [{ times: ["09:00", "10:00", "11:00"] }],
          },
          payload: { kind: "agentTurn", message: "times check" },
          state: { lastRunAtMs: t0, lastStatus: "ok", nextRunAtMs: t1 },
        }),
        sessionTarget: "session:agent:main:main",
      },
    ]);

    const boot2Cron = new CronService({
      cronEnabled: true,
      storePath: store.storePath,
      nowMs: () => boot2Now,
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob: vi.fn<CronServiceOptions["runIsolatedAgentJob"]>(async () => ({ status: "ok" })),
    });
    await boot2Cron.start({ resumedJobIds: new Set(["wall-clock-times"]) });
    boot2Cron.stop();

    const boot3Runner = vi.fn<CronServiceOptions["runIsolatedAgentJob"]>(async () => ({
      status: "ok" as const,
      summary: "unexpected replay",
    }));
    const boot3Cron = new CronService({
      cronEnabled: true,
      storePath: store.storePath,
      nowMs: () => boot3Now,
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob: boot3Runner,
    });
    await boot3Cron.start();
    expect(boot3Runner).not.toHaveBeenCalled();
    boot3Cron.stop();
  });
});
