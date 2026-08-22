import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __testing,
  consumeGatewaySigusr1RestartAuthorization,
  deferGatewayRestartUntilIdle,
  getGatewayRestartStatus,
  markGatewaySigusr1RestartHandled,
  scheduleGatewaySigusr1Restart,
  setPreRestartDeferralCheck,
} from "./restart.js";

/**
 * #540: a restart request that arrives while a deferral poll is already waiting
 * for in-flight work must join that poll. Before the fix each request started
 * its own poll, every poll emitted SIGUSR1 the instant the work drained, and the
 * run loop (which consumes each signal as it handles it) restarted twice back to
 * back -- the second landing inside the first restart's startup (#539).
 */
describe("scheduleGatewaySigusr1Restart during an in-progress deferral", () => {
  let emitted = 0;
  const onSigusr1 = () => {
    emitted += 1;
    // Mirror the run loop: consume the authorization and mark the cycle handled,
    // so a later emit is not suppressed as "already in-flight".
    consumeGatewaySigusr1RestartAuthorization();
    markGatewaySigusr1RestartHandled();
  };

  beforeEach(() => {
    vi.useFakeTimers();
    __testing.resetSigusr1State();
    emitted = 0;
    process.on("SIGUSR1", onSigusr1);
  });

  afterEach(() => {
    process.removeListener("SIGUSR1", onSigusr1);
    __testing.resetSigusr1State();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("coalesces into the running deferral and emits exactly one restart when the work drains", () => {
    let pending = 3;
    setPreRestartDeferralCheck(() => pending);

    // The reload path's deferral: a restart-required config change while runs are active.
    deferGatewayRestartUntilIdle({ getPendingCount: () => pending, reason: "config-reload" });
    expect(getGatewayRestartStatus()).toMatchObject({
      deferred: true,
      deferredPendingCount: 3,
      reason: "config-reload",
    });

    // An external request (site_admin restart / raw SIGUSR1) two seconds later.
    vi.advanceTimersByTime(2_000);
    const scheduled = scheduleGatewaySigusr1Restart({ delayMs: 0, reason: "SIGUSR1" });
    expect(scheduled.coalesced).toBe(true);
    expect(scheduled.deferred).toBe(true);
    expect(scheduled.deferredPendingCount).toBe(3);
    expect(scheduled.delayMs).toBeLessThanOrEqual(298_000);

    // Still only the one poll, nothing emitted while work is in flight.
    vi.advanceTimersByTime(10_000);
    expect(emitted).toBe(0);

    // Work drains: one restart, not one per request.
    pending = 0;
    vi.advanceTimersByTime(1_000);
    expect(emitted).toBe(1);
    expect(getGatewayRestartStatus().deferred).toBe(false);

    // Nothing else armed behind it.
    vi.advanceTimersByTime(60_000);
    expect(emitted).toBe(1);
  });

  it("still schedules normally when no deferral is running", () => {
    setPreRestartDeferralCheck(() => 0);
    const scheduled = scheduleGatewaySigusr1Restart({ delayMs: 0, reason: "SIGUSR1" });
    expect(scheduled.coalesced).toBe(false);
    expect(scheduled.deferred).toBeUndefined();
    vi.advanceTimersByTime(1);
    expect(emitted).toBe(1);
  });

  it("reports the deferral the scheduler itself starts when work is pending", () => {
    let pending = 2;
    setPreRestartDeferralCheck(() => pending);
    const scheduled = scheduleGatewaySigusr1Restart({ delayMs: 0, reason: "site_admin" });
    expect(scheduled.coalesced).toBe(false);
    vi.advanceTimersByTime(1);
    expect(emitted).toBe(0);
    expect(getGatewayRestartStatus()).toMatchObject({
      deferred: true,
      deferredPendingCount: 2,
      reason: "site_admin",
    });
    pending = 0;
    vi.advanceTimersByTime(1_000);
    expect(emitted).toBe(1);
    expect(getGatewayRestartStatus().deferred).toBe(false);
  });
});
