import { afterEach, describe, expect, it, vi } from "vitest";
import { clearCommandLane, setCommandLaneConcurrency } from "../process/command-queue.js";
import { CommandLane } from "../process/lanes.js";
import {
  type CronServiceOptions,
  createDueIsolatedJob,
  createIsolatedRegressionJob,
  noopLogger,
  setupCronIssueRegressionFixtures,
  startCronForStore,
  writeCronJobs,
} from "./service.issue-regressions.test-helpers.js";
import { CronService } from "./service.js";
import { createDeferred, createNoopLogger } from "./service.test-harness.js";
import { enqueueRun, remove } from "./service/ops.js";
import { createCronServiceState } from "./service/state.js";

/**
 * Cancelling a schedule must stop the run it is cancelling (#195).
 *
 * Before this, `remove` and `update({enabled:false})` rewrote the store and
 * re-armed the timer while the callback already in flight ran on to
 * completion: the abort plumbing existed but was owned by a local variable
 * inside the timeout wrapper, so nothing outside that one run could reach it.
 * Disabling made it worse by clearing the running marker, leaving the store
 * claiming idle while the execution continued.
 */
describe("Cron cancellation stops in-flight work", () => {
  const { makeStorePath } = setupCronIssueRegressionFixtures();

  afterEach(() => {
    vi.clearAllTimers();
    vi.restoreAllMocks();
    vi.useRealTimers();
    clearCommandLane(CommandLane.Cron);
    setCommandLaneConcurrency(CommandLane.Cron, 1);
  });

  /**
   * A runner that parks until its abort signal fires, so a test can hold a run
   * in flight and then cancel it. `onAbort: "return"` mimics a turn that
   * unwinds cleanly; `onAbort: "throw"` mimics one that rejects on the way out.
   */
  function createParkedRunner(opts?: { onAbort?: "return" | "throw" }) {
    const started = createDeferred<void>();
    let observedAbortSignal: AbortSignal | undefined;
    const runIsolatedAgentJob = vi.fn(async ({ abortSignal }) => {
      observedAbortSignal = abortSignal;
      started.resolve();
      await new Promise<void>((resolve) => {
        if (!abortSignal) {
          return;
        }
        if (abortSignal.aborted) {
          resolve();
          return;
        }
        abortSignal.addEventListener("abort", () => resolve(), { once: true });
      });
      if (opts?.onAbort === "throw") {
        throw new Error("aborted");
      }
      // A late, fully-formed result: the outcome must still be the
      // cancellation, never this.
      return { status: "ok" as const, summary: "late summary", delivered: true };
    }) as CronServiceOptions["runIsolatedAgentJob"];

    return {
      runIsolatedAgentJob,
      started: started.promise,
      abortReason: () => observedAbortSignal?.reason,
      aborted: () => observedAbortSignal?.aborted === true,
    };
  }

  it("aborts the in-flight run when its schedule is removed", async () => {
    vi.useRealTimers();
    const store = makeStorePath();
    const runner = createParkedRunner();
    const cron = await startCronForStore({
      storePath: store.storePath,
      cronEnabled: false,
      runIsolatedAgentJob: runner.runIsolatedAgentJob,
    });

    const job = await cron.add({
      name: "removed mid-run",
      enabled: true,
      schedule: { kind: "every", everyMs: 60_000, anchorMs: Date.now() },
      sessionTarget: "isolated",
      wakeMode: "next-sentry",
      payload: { kind: "agentTurn", message: "work" },
      delivery: { mode: "none" },
    });

    const runPromise = cron.run(job.id, "force");
    await runner.started;

    const removed = await cron.remove(job.id);
    expect(removed).toEqual({ ok: true, removed: true });

    // Without the registry this never settles until the turn finishes on its
    // own -- the whole point of the issue.
    await runPromise;

    expect(runner.aborted()).toBe(true);
    expect(runner.abortReason()).toBe("cron: run cancelled (schedule removed)");
    expect(await cron.list({ includeDisabled: true })).toEqual([]);

    cron.stop();
  });

  it("aborts the in-flight run when its schedule is disabled, and records it truthfully", async () => {
    vi.useRealTimers();
    const store = makeStorePath();
    const sendCronFailureAlert = vi.fn(async () => {});
    // Throws on abort: the cancellation outcome must win over the rejection.
    const runner = createParkedRunner({ onAbort: "throw" });
    // Alerting is armed on the first failure, so a cancellation counted as one
    // would show up immediately.
    const cron = new CronService({
      cronEnabled: false,
      storePath: store.storePath,
      log: noopLogger,
      cronConfig: { failureAlert: { enabled: true, after: 1 } },
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob: runner.runIsolatedAgentJob,
      sendCronFailureAlert,
    });
    await cron.start();

    const job = await cron.add({
      name: "disabled mid-run",
      enabled: true,
      schedule: { kind: "every", everyMs: 60_000, anchorMs: Date.now() },
      sessionTarget: "isolated",
      wakeMode: "next-sentry",
      payload: { kind: "agentTurn", message: "work" },
      delivery: { mode: "none" },
    });

    const runPromise = cron.run(job.id, "force");
    await runner.started;

    await cron.update(job.id, { enabled: false });
    await runPromise;

    expect(runner.aborted()).toBe(true);
    expect(runner.abortReason()).toBe("cron: run cancelled (schedule disabled)");

    const stored = (await cron.list({ includeDisabled: true })).find((j) => j.id === job.id);
    expect(stored?.enabled).toBe(false);
    // A cancelled run is not a failed run: it must not be reported as an
    // error, must not accrue a consecutive-error count and must not earn a
    // backoff slot or a failure alert.
    expect(stored?.state.lastStatus).toBe("skipped");
    expect(stored?.state.lastError).toBe("cron: run cancelled (schedule disabled)");
    expect(stored?.state.consecutiveErrors ?? 0).toBe(0);
    expect(stored?.state.runningAtMs).toBeUndefined();
    expect(sendCronFailureAlert).not.toHaveBeenCalled();
    // The late "ok/delivered" result the turn produced on its way out is
    // suppressed, exactly as it is for a timeout.
    expect(stored?.state.lastDelivered).toBeUndefined();

    cron.stop();
  });

  it("cancels a run that has no timeout at all", async () => {
    vi.useRealTimers();
    const store = makeStorePath();
    const scheduledAt = Date.now();
    // timeoutSeconds <= 0 disables the timeout, which used to mean no
    // AbortController was created for the run at all.
    await writeCronJobs(store.storePath, [
      createIsolatedRegressionJob({
        id: "untimed",
        name: "untimed",
        scheduledAt,
        schedule: { kind: "every", everyMs: 60_000, anchorMs: scheduledAt },
        payload: { kind: "agentTurn", message: "work", timeoutSeconds: 0 },
        state: { nextRunAtMs: scheduledAt },
      }),
    ]);

    const runner = createParkedRunner();
    const cron = await startCronForStore({
      storePath: store.storePath,
      cronEnabled: false,
      runIsolatedAgentJob: runner.runIsolatedAgentJob,
    });

    const runPromise = cron.run("untimed", "force");
    await runner.started;
    await cron.remove("untimed");
    await runPromise;

    expect(runner.aborted()).toBe(true);
    expect(runner.abortReason()).toBe("cron: run cancelled (schedule removed)");

    cron.stop();
  });

  it("does not start a queued manual run whose schedule was removed while it waited", async () => {
    vi.useRealTimers();
    clearCommandLane(CommandLane.Cron);
    setCommandLaneConcurrency(CommandLane.Cron, 1);

    const store = makeStorePath();
    const nowMs = Date.now();
    const holder = createDueIsolatedJob({ id: "lane-holder", nowMs, nextRunAtMs: nowMs });
    const queued = createDueIsolatedJob({ id: "queued-then-removed", nowMs, nextRunAtMs: nowMs });
    await writeCronJobs(store.storePath, [holder, queued]);

    const log = createNoopLogger();
    const holderStarted = createDeferred<void>();
    const holderRun = createDeferred<{ status: "ok"; summary: string }>();
    const runIsolatedAgentJob = vi.fn(async (params: { job: { id: string } }) => {
      if (params.job.id !== holder.id) {
        return { status: "ok" as const, summary: "should never run" };
      }
      holderStarted.resolve();
      return await holderRun.promise;
    });
    const state = createCronServiceState({
      cronEnabled: true,
      storePath: store.storePath,
      log,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob,
    });

    // One lane slot: the second run sits behind the first.
    await enqueueRun(state, holder.id, "force");
    await enqueueRun(state, queued.id, "force");
    await holderStarted.promise;
    expect(runIsolatedAgentJob).toHaveBeenCalledTimes(1);

    // The cancellation boundary lands while the second run is still queued.
    await remove(state, queued.id);
    holderRun.resolve({ status: "ok", summary: "holder done" });

    await vi.waitFor(() =>
      expect(log.info).toHaveBeenCalledWith(
        expect.objectContaining({ jobId: queued.id }),
        "cron: queued manual run dropped; schedule no longer exists",
      ),
    );
    // The queued descendant never started.
    expect(runIsolatedAgentJob).toHaveBeenCalledTimes(1);
    expect(runIsolatedAgentJob.mock.calls[0]?.[0]).toMatchObject({ job: { id: holder.id } });
    expect(log.error).not.toHaveBeenCalled();

    clearCommandLane(CommandLane.Cron);
  });

  it("leaves an untouched schedule's run alone when a sibling is cancelled", async () => {
    vi.useRealTimers();
    const store = makeStorePath();
    const runner = createParkedRunner();
    const cron = await startCronForStore({
      storePath: store.storePath,
      cronEnabled: false,
      runIsolatedAgentJob: runner.runIsolatedAgentJob,
    });

    const keep = await cron.add({
      name: "keep",
      enabled: true,
      schedule: { kind: "every", everyMs: 60_000, anchorMs: Date.now() },
      sessionTarget: "isolated",
      wakeMode: "next-sentry",
      payload: { kind: "agentTurn", message: "work" },
      delivery: { mode: "none" },
    });
    const drop = await cron.add({
      name: "drop",
      enabled: true,
      schedule: { kind: "every", everyMs: 60_000, anchorMs: Date.now() },
      sessionTarget: "isolated",
      wakeMode: "next-sentry",
      payload: { kind: "agentTurn", message: "work" },
      delivery: { mode: "none" },
    });

    const runPromise = cron.run(keep.id, "force");
    await runner.started;

    await cron.remove(drop.id);
    expect(runner.aborted()).toBe(false);

    // Now cancel the right one, so the parked run can finish and the test does
    // not hang on its own fixture.
    await cron.remove(keep.id);
    await runPromise;
    expect(runner.abortReason()).toBe("cron: run cancelled (schedule removed)");

    cron.stop();
  });

  it("cancels an in-flight start() catch-up, clears unstarted running markers, and does not arm the timer", async () => {
    vi.useRealTimers();
    const store = makeStorePath();
    const now = Date.now();
    const firstJob = createDueIsolatedJob({ id: "catchup-1", nowMs: now, nextRunAtMs: now - 10_000 });
    const secondJob = createDueIsolatedJob({ id: "catchup-2", nowMs: now, nextRunAtMs: now - 5_000 });
    await writeCronJobs(store.storePath, [firstJob, secondJob]);

    const runner = createParkedRunner();
    const state = createCronServiceState({
      storePath: store.storePath,
      cronEnabled: true,
      log: createNoopLogger(),
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob: runner.runIsolatedAgentJob,
    });
    const { start, stop } = await import("./service/ops.js");

    const startPromise = start(state);
    await runner.started;

    stop(state);
    await startPromise;

    expect(runner.aborted()).toBe(true);
    expect(runner.abortReason()).toBe("cron: run cancelled (scheduler stopped)");
    // Only the first catch-up job started; the second was never dispatched.
    expect(runner.runIsolatedAgentJob).toHaveBeenCalledTimes(1);
    // Neither the job timer nor the session reaper remains armed after stop().
    expect(state.timer).toBeNull();
    expect(state.reaperUnregister).toBeNull();
    // Unstarted candidate had its runningAtMs marker cleared before settling.
    expect(state.store?.jobs.find((job) => job.id === "catchup-2")?.state.runningAtMs).toBeUndefined();
  });

  it("ignores start() when stop() has already been called", async () => {
    vi.useRealTimers();
    const store = makeStorePath();
    const now = Date.now();
    const due = createDueIsolatedJob({ id: "before-start", nowMs: now, nextRunAtMs: now - 10_000 });
    await writeCronJobs(store.storePath, [due]);

    const runIsolatedAgentJob = vi.fn(async () => ({ status: "ok" as const, summary: "ran" }));
    const state = createCronServiceState({
      storePath: store.storePath,
      cronEnabled: true,
      log: createNoopLogger(),
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob,
    });
    const { start, stop } = await import("./service/ops.js");

    stop(state);
    await start(state);

    expect(runIsolatedAgentJob).not.toHaveBeenCalled();
    expect(state.timer).toBeNull();
    expect(state.reaperUnregister).toBeNull();
  });
});
