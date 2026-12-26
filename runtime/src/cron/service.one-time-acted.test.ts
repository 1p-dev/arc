/**
 * A one-time job that had already used a tool that can change things is not run again after it fails: it stops, and
 * its owner is told once that part of its work may be done. A job that had done nothing still retries, and a
 * recurring job still runs at its next time. The mark is kept on the stored job, so a restart does not lose it.
 */
import fs from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import type { CronOwnerNotice } from "./owner-notice.js";
import {
  createIsolatedRegressionJob,
  noopLogger,
  setupCronIssueRegressionFixtures,
  writeCronJobs,
} from "./service.issue-regressions.test-helpers.js";
import { CronService } from "./service.js";
import { run } from "./service/ops.js";
import { createCronServiceState } from "./service/state.js";
import { onTimer } from "./service/timer.js";
import type { CronJob } from "./types.js";

type Runner = NonNullable<Parameters<typeof createCronServiceState>[0]["runIsolatedAgentJob"]>;
type RunnerParams = Parameters<Runner>[0];
type Deps = Parameters<typeof createCronServiceState>[0];

const SCHEDULED_AT = Date.parse("2026-02-06T10:00:00.000Z");

function oneTimeJob(id: string, extra: Partial<CronJob> = {}, state: CronJob["state"] = {}): CronJob {
  return {
    ...createIsolatedRegressionJob({
      id,
      name: "Send invoices",
      scheduledAt: SCHEDULED_AT,
      schedule: { kind: "at", at: new Date(SCHEDULED_AT).toISOString() },
      payload: { kind: "agentTurn", message: "send the invoices" },
      state: { nextRunAtMs: SCHEDULED_AT, ...state },
    }),
    ...extra,
  };
}

/** A run that uses a tool that can change things, then fails as `fail` says. */
function actsThen(fail: () => Promise<{ status: "error"; error: string }>) {
  return vi.fn(async (params: RunnerParams) => {
    params.onActed?.();
    return await fail();
  });
}

describe("a one-time job that had acted", () => {
  const { makeStorePath } = setupCronIssueRegressionFixtures();

  async function runOnce(job: CronJob, runIsolatedAgentJob: ReturnType<typeof vi.fn>, deps: Partial<Deps> = {}) {
    const store = makeStorePath();
    await writeCronJobs(store.storePath, [job]);
    let now = SCHEDULED_AT;
    const notices: CronOwnerNotice[] = [];
    const state = createCronServiceState({
      cronEnabled: true,
      storePath: store.storePath,
      log: noopLogger,
      nowMs: () => now,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob: runIsolatedAgentJob as unknown as Runner,
      notifyCronJobOwner: async ({ notice }) => {
        notices.push(notice);
        return "accepted";
      },
      ...deps,
    });
    await onTimer(state);
    // Wherever a retry would land, it is due by now.
    now = SCHEDULED_AT + 3_600_000;
    await onTimer(state);
    const stored = state.store?.jobs.find((entry) => entry.id === job.id);
    const onDisk = JSON.parse(await fs.readFile(store.storePath, "utf-8")) as { jobs: CronJob[] };
    return { stored, onDisk: onDisk.jobs.find((entry) => entry.id === job.id), notices };
  }

  it.each([
    ["a rate limit", async () => ({ status: "error" as const, error: "429 rate limit exceeded" })],
    [
      "a thrown network error",
      async (): Promise<{ status: "error"; error: string }> => {
        throw new Error("fetch failed: ECONNRESET network error");
      },
    ],
  ])("is not run again after %s, stops, and tells its owner once", async (_, fail) => {
    const runner = actsThen(fail);
    const { stored, onDisk, notices } = await runOnce(oneTimeJob("acted-then-fails"), runner);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(stored?.enabled).toBe(false);
    expect(stored?.state.nextRunAtMs).toBeUndefined();
    expect(stored?.state.stoppedAfterActing).toBe(true);
    expect(stored?.state.actedAtMs).toBeUndefined();
    expect(onDisk?.state.stoppedAfterActing).toBe(true);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ jobId: "acted-then-fails", outcome: "failed", acted: true });
  });

  it("with its failure notices turned off, tells nobody but keeps on the job that it stopped after acting", async () => {
    const runner = actsThen(async () => ({ status: "error", error: "429 rate limit exceeded" }));
    const { stored, notices } = await runOnce(oneTimeJob("acted-notices-off", { failureAlert: false }), runner);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(notices).toEqual([]);
    expect(stored?.enabled).toBe(false);
    expect(stored?.state.stoppedAfterActing).toBe(true);
    expect(stored?.state.lastError).toContain("429");
  });

  it("with its failure notices never set, tells its owner", async () => {
    const runner = actsThen(async () => ({ status: "error", error: "429 rate limit exceeded" }));
    const job = oneTimeJob("acted-notices-unset");
    expect(job.failureAlert).toBeUndefined();
    const { notices } = await runOnce(job, runner);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.acted).toBe(true);
  });

  it.each([
    ["", false],
    [", with the rule unreadable as its result is applied", true],
  ])("as a main job in a session of its own%s, stops and names no main chat", async (_, unreadableLater) => {
    const runner = actsThen(async () => ({ status: "error", error: "429 rate limit exceeded" }));
    const job = oneTimeJob("main-own-session", {
      sessionTarget: "main",
      payload: { kind: "systemEvent", text: "Send the invoices" },
    });
    const { stored, notices } = await runOnce(job, runner, {
      mainJobRunsIsolated: () => {
        if (unreadableLater && runner.mock.calls.length > 0) {
          throw new Error("config unreadable");
        }
        return true;
      },
    });
    expect(runner).toHaveBeenCalledTimes(1);
    expect(stored?.state.stoppedAfterActing).toBe(true);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.acted).toBe(true);
    expect(notices[0]?.mainChat).toBeUndefined();
  });

  it("control: a one-time job that had done nothing still retries after a rate limit", async () => {
    const runner = vi
      .fn()
      .mockResolvedValueOnce({ status: "error", error: "429 rate limit exceeded" })
      .mockResolvedValueOnce({ status: "ok", summary: "done" });
    const { stored, notices } = await runOnce(oneTimeJob("did-nothing"), runner);
    expect(runner).toHaveBeenCalledTimes(2);
    expect(stored?.state.lastStatus).toBe("ok");
    expect(stored?.state.stoppedAfterActing).toBeUndefined();
    expect(notices.some((notice) => notice.acted)).toBe(false);
  });

  it("control: a one-time job that acted and finished is done, with no mark left", async () => {
    const runner = vi.fn(async (params: RunnerParams) => {
      params.onActed?.();
      return { status: "ok" as const, summary: "sent" };
    });
    const { stored } = await runOnce(oneTimeJob("acted-ok"), runner);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(stored?.state.lastStatus).toBe("ok");
    expect(stored?.state.actedAtMs).toBeUndefined();
    expect(stored?.state.stoppedAfterActing).toBeUndefined();
  });

  it("control: a recurring job that acted and failed still runs at its next time", async () => {
    const runner = actsThen(async () => ({ status: "error", error: "429 rate limit exceeded" }));
    const job = oneTimeJob("recurring-acted", { schedule: { kind: "every", everyMs: 60_000 } });
    const { stored } = await runOnce(job, runner);
    expect(stored?.enabled).toBe(true);
    expect(stored?.state.nextRunAtMs).toBeGreaterThan(SCHEDULED_AT);
    expect(stored?.state.stoppedAfterActing).toBeUndefined();
  });
});

describe("a one-time job that had acted when Arc restarted mid-run", () => {
  const { makeStorePath } = setupCronIssueRegressionFixtures();

  async function startWith(job: CronJob) {
    const store = makeStorePath();
    await writeCronJobs(store.storePath, [job]);
    const notices: CronOwnerNotice[] = [];
    const runIsolatedAgentJob = vi.fn(async () => ({ status: "ok" as const, summary: "ran" }));
    const cron = new CronService({
      storePath: store.storePath,
      cronEnabled: true,
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob,
      notifyCronJobOwner: async ({ notice }) => {
        notices.push(notice);
        return "accepted";
      },
    });
    await cron.start();
    await vi.advanceTimersByTimeAsync(3_000);
    const jobs = await cron.list({ includeDisabled: true });
    cron.stop();
    return { runIsolatedAgentJob, notices, stored: jobs.find((entry) => entry.id === job.id) };
  }

  it("is not run again on start: it stops and its owner is told once", async () => {
    const { runIsolatedAgentJob, notices, stored } = await startWith(
      oneTimeJob("restart-acted", {}, { runningAtMs: SCHEDULED_AT, actedAtMs: SCHEDULED_AT + 1_000 }),
    );
    expect(runIsolatedAgentJob).not.toHaveBeenCalled();
    expect(stored?.enabled).toBe(false);
    expect(stored?.state.stoppedAfterActing).toBe(true);
    expect(stored?.state.runningAtMs).toBeUndefined();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ jobId: "restart-acted", acted: true });
  });

  it("after an orderly stop, which clears the running marker but keeps the mark, is not run again", async () => {
    const { runIsolatedAgentJob, notices, stored } = await startWith(
      oneTimeJob("stopped-acted", {}, { actedAtMs: SCHEDULED_AT + 1_000 }),
    );
    expect(runIsolatedAgentJob).not.toHaveBeenCalled();
    expect(stored?.enabled).toBe(false);
    expect(stored?.state.stoppedAfterActing).toBe(true);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ jobId: "stopped-acted", acted: true });
  });

  it('a switched-off job\'s "Run now" cut short after acting is settled too', async () => {
    const { runIsolatedAgentJob, stored } = await startWith(
      oneTimeJob("run-now-acted", { enabled: false }, { actedAtMs: SCHEDULED_AT + 1_000 }),
    );
    expect(runIsolatedAgentJob).not.toHaveBeenCalled();
    expect(stored?.state.stoppedAfterActing).toBe(true);
    expect(stored?.state.actedAtMs).toBeUndefined();
  });

  it("a recurring job's mark, kept by an orderly stop, is cleared on start and never settles it", async () => {
    const { notices, stored } = await startWith(
      oneTimeJob(
        "recurring-stopped",
        { schedule: { kind: "every", everyMs: 86_400_000, anchorMs: SCHEDULED_AT } },
        { nextRunAtMs: SCHEDULED_AT + 86_400_000, actedAtMs: SCHEDULED_AT + 1_000 },
      ),
    );
    expect(stored?.enabled).toBe(true);
    expect(stored?.state.actedAtMs).toBeUndefined();
    expect(stored?.state.stoppedAfterActing).toBeUndefined();
    expect(notices).toEqual([]);
  });

  it("control: one that had done nothing starts again as before", async () => {
    const { runIsolatedAgentJob, notices } = await startWith(
      oneTimeJob("restart-did-nothing", {}, { runningAtMs: SCHEDULED_AT }),
    );
    expect(runIsolatedAgentJob).toHaveBeenCalledTimes(1);
    expect(notices.some((notice) => notice.acted)).toBe(false);
  });
});

describe('"Run now" on a one-time job that stopped after acting', () => {
  const { makeStorePath } = setupCronIssueRegressionFixtures();

  it("keeps the mark when the page lists jobs mid-run, so a failure after acting is told and shown", async () => {
    const store = makeStorePath();
    await writeCronJobs(store.storePath, [
      oneTimeJob("stopped-run-now", { enabled: false }, { lastStatus: "error", stoppedAfterActing: true }),
    ]);
    const notices: CronOwnerNotice[] = [];
    let cron: CronService | undefined;
    const runIsolatedAgentJob = vi.fn(async (params: RunnerParams) => {
      // The page reads the list while the run goes on; a read of a switched-off job clears its running marker.
      await cron?.list({ includeDisabled: true });
      params.onActed?.();
      return { status: "error" as const, error: "429 rate limit exceeded" };
    });
    cron = new CronService({
      storePath: store.storePath,
      cronEnabled: true,
      log: noopLogger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob,
      notifyCronJobOwner: async ({ notice }) => {
        notices.push(notice);
        return "accepted";
      },
    });
    await cron.start();
    try {
      await cron.run("stopped-run-now", "force");
      const jobs = await cron.list({ includeDisabled: true });
      const stored = jobs.find((entry) => entry.id === "stopped-run-now");
      expect(runIsolatedAgentJob).toHaveBeenCalledTimes(1);
      expect(stored?.state.stoppedAfterActing).toBe(true);
      expect(notices.filter((notice) => notice.acted)).toHaveLength(1);
    } finally {
      cron.stop();
    }
  });
});

describe("a one-time job that has acted and is still running", () => {
  const { makeStorePath } = setupCronIssueRegressionFixtures();

  it("is not started a second time when its running marker is cleared as stuck", async () => {
    const store = makeStorePath();
    const dueAt = SCHEDULED_AT + 30 * 60_000;
    const job = oneTimeJob("long-run", {
      schedule: { kind: "at", at: new Date(dueAt).toISOString() },
      payload: { kind: "agentTurn", message: "send the invoices", timeoutSeconds: 0 },
    });
    job.state.nextRunAtMs = dueAt;
    await writeCronJobs(store.storePath, [job]);
    let now = SCHEDULED_AT;
    let finish = () => {};
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let begin = () => {};
    const begun = new Promise<void>((resolve) => {
      begin = resolve;
    });
    const runIsolatedAgentJob = vi.fn(async (params: RunnerParams) => {
      params.onActed?.();
      begin();
      if (runIsolatedAgentJob.mock.calls.length === 1) {
        await finished;
      }
      return { status: "ok" as const, summary: "sent" };
    });
    const state = createCronServiceState({
      cronEnabled: true,
      storePath: store.storePath,
      log: noopLogger,
      nowMs: () => now,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob: runIsolatedAgentJob as unknown as Runner,
    });
    // Started by hand before its time, and still going when that time and the stuck limit (2 h) have passed.
    const manual = run(state, "long-run", "force");
    await begun;
    now = SCHEDULED_AT + 125 * 60_000;
    // The first tick clears the marker as stuck; the second would find the job due.
    await onTimer(state);
    await onTimer(state);
    const starts = runIsolatedAgentJob.mock.calls.length;
    const held = state.store?.jobs.find((entry) => entry.id === "long-run");
    expect(held?.state.runningAtMs).toBeUndefined();
    finish();
    await manual;
    expect(starts).toBe(1);
    const stored = state.store?.jobs.find((entry) => entry.id === "long-run");
    expect(stored?.state.lastStatus).toBe("ok");
    expect(stored?.state.actedAtMs).toBeUndefined();
  });
});
