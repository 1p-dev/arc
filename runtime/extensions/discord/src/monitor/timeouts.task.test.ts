import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runDiscordTaskWithTimeout } from "./timeouts.js";

/** A task that runs until its signal aborts, then fails with `failWith(signal)`. */
function abortableTask(failWith: (signal: AbortSignal) => unknown) {
  let seen: AbortSignal | undefined;
  const run = vi.fn(
    (signal: AbortSignal | undefined) =>
      new Promise<void>((_, reject) => {
        seen = signal;
        signal?.addEventListener("abort", () => reject(failWith(signal)), { once: true });
      }),
  );
  return { run, signal: () => seen };
}

/**
 * The wait runs under infra/timeout.ts's withTimeout, and the task's own signal
 * still aborts with a plain AbortError at the deadline: the handlers and the
 * agent runs they start read an abort by that name.
 */
describe("runDiscordTaskWithTimeout", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reports the deadline, aborts the task with an AbortError, and routes the abort that follows", async () => {
    const task = abortableTask((signal) => signal.reason);
    const onTimeout = vi.fn();
    const onAbortAfterTimeout = vi.fn();
    const onErrorAfterTimeout = vi.fn();

    const outcome = runDiscordTaskWithTimeout({
      run: task.run,
      timeoutMs: 1000,
      onTimeout,
      onAbortAfterTimeout,
      onErrorAfterTimeout,
    });
    await vi.advanceTimersByTimeAsync(1000);

    await expect(outcome).resolves.toBe(true);
    expect(onTimeout).toHaveBeenCalledWith(1000);
    expect(task.signal()?.reason).toMatchObject({ name: "AbortError" });
    expect(onAbortAfterTimeout).toHaveBeenCalledTimes(1);
    expect(onErrorAfterTimeout).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("routes a failure after the deadline that is not the abort to onErrorAfterTimeout", async () => {
    const failure = new Error("send failed");
    const task = abortableTask(() => failure);
    const onErrorAfterTimeout = vi.fn();

    const outcome = runDiscordTaskWithTimeout({
      run: task.run,
      timeoutMs: 1000,
      onTimeout: () => {},
      onErrorAfterTimeout,
    });
    await vi.advanceTimersByTimeAsync(1000);

    await expect(outcome).resolves.toBe(true);
    expect(onErrorAfterTimeout).toHaveBeenCalledWith(failure);
  });

  it("throws a task's own failure before the deadline and reports no timeout", async () => {
    const onTimeout = vi.fn();

    await expect(
      runDiscordTaskWithTimeout({
        run: async () => {
          throw new Error("handler exploded");
        },
        timeoutMs: 1000,
        onTimeout,
      }),
    ).rejects.toThrow("handler exploded");
    expect(onTimeout).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for the task with no deadline when timeoutMs is unset", async () => {
    const run = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    });
    const outcome = runDiscordTaskWithTimeout({ run, onTimeout: () => {} });
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(outcome).resolves.toBe(false);
  });
});
