import { describe, expect, it } from "vitest";

import {
  WORKSPACE_SYNC_FAILURE_CIRCUIT_THRESHOLD,
  isScheduledSyncCircuitOpen,
  scheduledSyncBackoffMs,
  scheduledSyncPacingMs,
  shouldSkipScheduledSync,
} from "../../plugin/src/tools/workspace-mounts.js";

/**
 * Two independent brakes on the scheduler, both added after live incidents and
 * both easy to lose in a relocation because they are pure arithmetic.
 *
 * The failure circuit (six consecutive failures, 2026-08-01) stops a broken
 * mount from being retried every tick forever. The duration-aware pacing
 * (2026-07-07, seen on mai) stops a mount whose pass takes longer than the
 * schedule interval from showing "syncing..." most of the time.
 *
 * Neither applies to a manual "sync now": that is the CALLER's rule, and it is
 * kept out of these functions deliberately, so nothing here can be read as
 * pinning it.
 */

describe("the failure circuit opens at six", () => {
  it("is closed below the threshold and open at it", () => {
    expect(WORKSPACE_SYNC_FAILURE_CIRCUIT_THRESHOLD).toBe(6);
    expect(isScheduledSyncCircuitOpen(0)).toBe(false);
    expect(isScheduledSyncCircuitOpen(5)).toBe(false);
    expect(isScheduledSyncCircuitOpen(6)).toBe(true);
    expect(isScheduledSyncCircuitOpen(60)).toBe(true);
  });

  it("backs off in three steps: free, ten minutes, then never", () => {
    expect(scheduledSyncBackoffMs(0)).toBe(0);
    expect(scheduledSyncBackoffMs(2)).toBe(0);
    expect(scheduledSyncBackoffMs(3)).toBe(10 * 60 * 1000);
    expect(scheduledSyncBackoffMs(5)).toBe(10 * 60 * 1000);
    expect(scheduledSyncBackoffMs(6)).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("pacing is twice the last pass, capped at an hour", () => {
  it("doubles a finished pass and caps the result", () => {
    expect(scheduledSyncPacingMs(1_000)).toBe(2_000);
    expect(scheduledSyncPacingMs(4 * 60 * 1000)).toBe(8 * 60 * 1000);
    expect(scheduledSyncPacingMs(90 * 60 * 1000)).toBe(60 * 60 * 1000);
  });

  it("asks for no gap when there is no usable duration", () => {
    expect(scheduledSyncPacingMs(null)).toBe(0);
    expect(scheduledSyncPacingMs(undefined)).toBe(0);
    expect(scheduledSyncPacingMs(0)).toBe(0);
    expect(scheduledSyncPacingMs(-5)).toBe(0);
    expect(scheduledSyncPacingMs(Number.NaN)).toBe(0);
    expect(scheduledSyncPacingMs(Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe("either brake can skip a tick, and they do not depend on each other", () => {
  const base = {
    consecutiveFailures: 0,
    lastAttemptAtMs: null as number | null,
    nowMs: 10_000_000,
    lastCompletedAtMs: null as number | null,
    lastDurationMs: null as number | null,
  };

  it("runs when nothing has failed and nothing has run", () => {
    expect(shouldSkipScheduledSync(base)).toBe(false);
  });

  it("skips forever once the circuit is open, whatever the timings say", () => {
    expect(
      shouldSkipScheduledSync({ ...base, consecutiveFailures: 6, lastAttemptAtMs: 0 }),
    ).toBe(true);
  });

  it("holds a failing mount for the backoff window and releases it after", () => {
    const failing = { ...base, consecutiveFailures: 3 };
    expect(
      shouldSkipScheduledSync({ ...failing, lastAttemptAtMs: failing.nowMs - 9 * 60 * 1000 }),
    ).toBe(true);
    expect(
      shouldSkipScheduledSync({ ...failing, lastAttemptAtMs: failing.nowMs - 11 * 60 * 1000 }),
    ).toBe(false);
  });

  it("does not hold a failing mount that has never been attempted", () => {
    expect(shouldSkipScheduledSync({ ...base, consecutiveFailures: 3 })).toBe(false);
  });

  it("paces a healthy mount off its last pass alone", () => {
    const slow = { ...base, lastDurationMs: 4 * 60 * 1000 };
    expect(
      shouldSkipScheduledSync({ ...slow, lastCompletedAtMs: slow.nowMs - 5 * 60 * 1000 }),
    ).toBe(true);
    expect(
      shouldSkipScheduledSync({ ...slow, lastCompletedAtMs: slow.nowMs - 9 * 60 * 1000 }),
    ).toBe(false);
  });

  it("keeps a fast mount at its normal freshness", () => {
    expect(
      shouldSkipScheduledSync({
        ...base,
        lastDurationMs: 2_000,
        lastCompletedAtMs: base.nowMs - 60_000,
      }),
    ).toBe(false);
  });
});
