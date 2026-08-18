import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFullSweepRetryScheduler } from "../full-sweep-retry.js";

const DELAY_MS = 5 * 60 * 1000;

type Overrides = Partial<Parameters<typeof createFullSweepRetryScheduler>[0]>;

function makeScheduler(overrides: Overrides = {}) {
  const deps = {
    delayMs: DELAY_MS,
    maxAttempts: 3,
    hasActiveRun: vi.fn(() => false),
    hasPendingFullSweep: vi.fn(() => true),
    probeGatewayHealthy: vi.fn(async () => true),
    resume: vi.fn(async () => true),
    ...overrides,
  };
  return { scheduler: createFullSweepRetryScheduler(deps), deps };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("full-sweep retry scheduler (#424)", () => {
  it("resumes an interrupted full sweep after the delay, not before", async () => {
    const { scheduler, deps } = makeScheduler();
    scheduler.onRunFinished({ mode: "full", ok: false });

    await vi.advanceTimersByTimeAsync(DELAY_MS - 1);
    expect(deps.resume).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(deps.resume).toHaveBeenCalledTimes(1);
  });

  it("ignores delta failures: those belong to the periodic tick", async () => {
    const { scheduler, deps } = makeScheduler();
    scheduler.onRunFinished({ mode: "delta", ok: false });

    await vi.advanceTimersByTimeAsync(DELAY_MS * 2);
    expect(deps.resume).not.toHaveBeenCalled();
  });

  it("keeps a single timer when failures arrive while a retry is pending", async () => {
    const { scheduler, deps } = makeScheduler();
    scheduler.onRunFinished({ mode: "full", ok: false });
    scheduler.onRunFinished({ mode: "full", ok: false });

    await vi.advanceTimersByTimeAsync(DELAY_MS * 2);
    expect(deps.resume).toHaveBeenCalledTimes(1);
  });

  it("cancels the pending retry when any run completes successfully", async () => {
    const { scheduler, deps } = makeScheduler();
    scheduler.onRunFinished({ mode: "full", ok: false });
    scheduler.onRunFinished({ mode: "delta", ok: true });

    await vi.advanceTimersByTimeAsync(DELAY_MS * 2);
    expect(deps.resume).not.toHaveBeenCalled();
  });

  it("skips the resume when a run is already active, without rescheduling itself", async () => {
    const hasActiveRun = vi.fn(() => true);
    const { scheduler, deps } = makeScheduler({ hasActiveRun });
    scheduler.onRunFinished({ mode: "full", ok: false });

    await vi.advanceTimersByTimeAsync(DELAY_MS * 3);
    expect(deps.resume).not.toHaveBeenCalled();
    // The active run's own outcome re-arms it: a later failure schedules again.
    hasActiveRun.mockReturnValue(false);
    scheduler.onRunFinished({ mode: "full", ok: false });
    await vi.advanceTimersByTimeAsync(DELAY_MS);
    expect(deps.resume).toHaveBeenCalledTimes(1);
  });

  it("skips and resets when the tick already finished the sweep while it waited", async () => {
    const hasPendingFullSweep = vi.fn(() => false);
    const { scheduler, deps } = makeScheduler({ hasPendingFullSweep });
    scheduler.onRunFinished({ mode: "full", ok: false });

    await vi.advanceTimersByTimeAsync(DELAY_MS);
    expect(deps.resume).not.toHaveBeenCalled();

    // The skip reset the episode: a fresh failure gets a fresh retry.
    hasPendingFullSweep.mockReturnValue(true);
    scheduler.onRunFinished({ mode: "full", ok: false });
    await vi.advanceTimersByTimeAsync(DELAY_MS);
    expect(deps.resume).toHaveBeenCalledTimes(1);
  });

  it("defers to the tick instead of hammering an unhealthy gateway", async () => {
    const { scheduler, deps } = makeScheduler({ probeGatewayHealthy: vi.fn(async () => false) });
    scheduler.onRunFinished({ mode: "full", ok: false });

    // Each unhealthy probe reschedules until the attempt cap, and never resumes.
    await vi.advanceTimersByTimeAsync(DELAY_MS * 10);
    expect(deps.probeGatewayHealthy).toHaveBeenCalledTimes(3);
    expect(deps.resume).not.toHaveBeenCalled();
  });

  it("stops after maxAttempts consecutive failed resumes and hands back to the tick", async () => {
    const { scheduler, deps } = makeScheduler();
    scheduler.onRunFinished({ mode: "full", ok: false });
    for (let round = 0; round < 5; round += 1) {
      await vi.advanceTimersByTimeAsync(DELAY_MS);
      scheduler.onRunFinished({ mode: "full", ok: false });
    }

    expect(deps.resume).toHaveBeenCalledTimes(3);

    // A success (e.g. the hourly tick's own resume) resets the episode.
    scheduler.onRunFinished({ mode: "full", ok: true });
    scheduler.onRunFinished({ mode: "full", ok: false });
    await vi.advanceTimersByTimeAsync(DELAY_MS);
    expect(deps.resume).toHaveBeenCalledTimes(4);
  });

  it("does nothing when disabled with delayMs 0", async () => {
    const { scheduler, deps } = makeScheduler({ delayMs: 0 });
    scheduler.onRunFinished({ mode: "full", ok: false });

    await vi.advanceTimersByTimeAsync(DELAY_MS);
    expect(deps.resume).not.toHaveBeenCalled();
  });

  it("stop() cancels the pending retry", async () => {
    const { scheduler, deps } = makeScheduler();
    scheduler.onRunFinished({ mode: "full", ok: false });
    scheduler.stop();

    await vi.advanceTimersByTimeAsync(DELAY_MS * 2);
    expect(deps.resume).not.toHaveBeenCalled();
  });

  it("survives a rejecting resume without an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const { scheduler, deps } = makeScheduler({
        resume: vi.fn(async () => {
          throw new Error("resume blew up");
        }),
      });
      scheduler.onRunFinished({ mode: "full", ok: false });
      await vi.advanceTimersByTimeAsync(DELAY_MS);
      expect(deps.resume).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
