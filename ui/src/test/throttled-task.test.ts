import { afterEach, describe, expect, it, vi } from "vitest";
import { createThrottledTask } from "@/lib/throttledTask";

afterEach(() => {
  vi.useRealTimers();
});

describe("a throttled task", () => {
  it("leading: runs the first request at once and folds a burst into one run at the window's end", () => {
    vi.useFakeTimers();
    const run = vi.fn();
    const task = createThrottledTask(run, { windowMs: 1_000, leading: true });

    task.request();
    vi.advanceTimersByTime(0);
    expect(run).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 100; i += 1) task.request();
    vi.advanceTimersByTime(999);
    expect(run).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(2);

    // Quiet for a window: the next request runs at once again.
    vi.advanceTimersByTime(5_000);
    task.request();
    vi.advanceTimersByTime(0);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("trailing: waits a fixed window from the first request, so a steady stream runs once per window", () => {
    vi.useFakeTimers();
    const run = vi.fn();
    const task = createThrottledTask(run, { windowMs: 500, leading: false });

    task.request();
    vi.advanceTimersByTime(499);
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(1);

    for (let t = 0; t < 5_000; t += 50) {
      task.request();
      vi.advanceTimersByTime(50);
    }
    vi.advanceTimersByTime(500);
    expect(run.mock.calls.length).toBeGreaterThanOrEqual(10);
    expect(run.mock.calls.length).toBeLessThanOrEqual(12);
  });

  it("cancel drops the waiting run", () => {
    vi.useFakeTimers();
    const run = vi.fn();
    const task = createThrottledTask(run, { windowMs: 500, leading: false });
    task.request();
    expect(task.pending()).toBe(true);
    task.cancel();
    expect(task.pending()).toBe(false);
    vi.advanceTimersByTime(1_000);
    expect(run).not.toHaveBeenCalled();
  });
});
