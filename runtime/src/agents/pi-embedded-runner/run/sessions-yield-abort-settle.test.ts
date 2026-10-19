import { afterEach, describe, expect, it, vi } from "vitest";
import { TimeoutError } from "../../../infra/timeout.js";
import { log } from "../logger.js";
import {
  resolveSessionsYieldAbortSettleTimeoutMs,
  waitForSessionsYieldAbortSettle,
} from "./sessions-yield-abort-settle.js";

const ids = { runId: "run-1", sessionId: "session-1" };

describe("waitForSessionsYieldAbortSettle", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("moves on at the budget when the session abort hangs, and says it timed out", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    let settled = false;
    const wait = waitForSessionsYieldAbortSettle({
      ...ids,
      settlePromise: new Promise<void>(() => {}),
      timeoutMs: 100,
    }).then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(99);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await wait;

    expect(settled).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("sessions_yield abort settle timed out");
    expect(String(warn.mock.calls[0]?.[0])).toContain("timeoutMs=100");
  });

  it("logs a failed abort as a failure, even when it fails with a TimeoutError of its own", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});

    await waitForSessionsYieldAbortSettle({
      ...ids,
      settlePromise: Promise.reject(new TimeoutError("session abort", 10)),
      timeoutMs: 1_000,
    });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("sessions_yield abort settle failed");
  });

  it("returns at once with nothing to wait for, and quietly when the abort settles", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});

    await waitForSessionsYieldAbortSettle({ ...ids, settlePromise: null });
    await waitForSessionsYieldAbortSettle({ ...ids, settlePromise: Promise.resolve() });

    expect(warn).not.toHaveBeenCalled();
  });

  it("keeps the budget above its floor", () => {
    expect(resolveSessionsYieldAbortSettleTimeoutMs(1)).toBe(25);
    expect(resolveSessionsYieldAbortSettleTimeoutMs(500)).toBe(500);
  });
});
