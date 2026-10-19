import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deadlineSignal, TimeoutError, withTimeout } from "./timeout.js";

/** A promise that never settles, standing in for work that ignores its signal. */
function never<T>(): Promise<T> {
  return new Promise<T>(() => {});
}

/** Collect the error a promise rejects with, without leaving it unhandled while timers advance. */
function settle<T>(pending: Promise<T>): Promise<unknown> {
  return pending.then(
    () => undefined,
    (error: unknown) => error,
  );
}

describe("withTimeout", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("aborts the work's signal at the deadline with the TimeoutError it rejects with", async () => {
    let seen: AbortSignal | undefined;
    const outcome = settle(
      withTimeout(
        (signal) => {
          seen = signal;
          return never();
        },
        { timeoutMs: 50, label: "probe" },
      ),
    );

    await vi.advanceTimersByTimeAsync(49);
    expect(seen?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    const error = await outcome;
    expect(error).toBeInstanceOf(TimeoutError);
    expect(seen?.aborted).toBe(true);
    expect(seen?.reason).toBe(error);
  });

  it("stops waiting at the deadline even when the work ignores its signal", async () => {
    const outcome = settle(withTimeout(() => never(), { timeoutMs: 10 }));
    await vi.advanceTimersByTimeAsync(10);
    expect(TimeoutError.is(await outcome)).toBe(true);
  });

  it("fails with a typed error that names the work and its budget", async () => {
    const outcome = settle(withTimeout(() => never(), { timeoutMs: 1500, label: "Slack probe" }));
    await vi.advanceTimersByTimeAsync(1500);
    const error = await outcome;

    expect(error).toMatchObject({
      name: "TimeoutError",
      label: "Slack probe",
      timeoutMs: 1500,
      message: "Slack probe timed out after 1500ms",
    });
  });

  it("clears its timer when the work settles first", async () => {
    await expect(withTimeout(async () => "done", { timeoutMs: 60_000 })).resolves.toBe("done");
    expect(vi.getTimerCount()).toBe(0);

    await expect(
      withTimeout(
        async () => {
          throw new Error("work failed");
        },
        { timeoutMs: 60_000 },
      ),
    ).rejects.toThrow("work failed");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("unrefs its timer so a pending deadline never holds the process open", async () => {
    const armed = vi.spyOn(globalThis, "setTimeout");
    const pending = settle(withTimeout(() => never(), { timeoutMs: 1000 }));
    const timer = armed.mock.results[0]?.value as NodeJS.Timeout | undefined;
    armed.mockRestore();

    expect(timer?.hasRef()).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    await pending;
  });

  it("passes a caller's abort through with the caller's reason, never a TimeoutError", async () => {
    const caller = new AbortController();
    const reason = new Error("operator pressed stop");
    let seen: AbortSignal | undefined;
    const outcome = settle(
      withTimeout(
        (signal) => {
          seen = signal;
          return never();
        },
        { timeoutMs: 1000, signal: caller.signal },
      ),
    );

    caller.abort(reason);
    expect(await outcome).toBe(reason);
    expect(seen?.reason).toBe(reason);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects before the work starts when the caller's signal is already aborted", async () => {
    const caller = new AbortController();
    caller.abort(new Error("already canceled"));
    const work = vi.fn(async () => "ran");

    await expect(withTimeout(work, { timeoutMs: 1000, signal: caller.signal })).rejects.toThrow("already canceled");
    expect(work).not.toHaveBeenCalled();
  });

  it("removes its relay listener from the caller's signal when the work settles", async () => {
    const caller = new AbortController();
    const add = vi.spyOn(caller.signal, "addEventListener");
    const remove = vi.spyOn(caller.signal, "removeEventListener");

    await withTimeout(async () => "done", { timeoutMs: 1000, signal: caller.signal });

    expect(add).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith("abort", add.mock.calls[0]?.[1]);
  });

  it("hands the work a defined signal with no deadline, and the caller's signal still cancels it", async () => {
    const caller = new AbortController();
    let seen: AbortSignal | undefined;
    const outcome = settle(
      withTimeout(
        (signal) => {
          seen = signal;
          return never();
        },
        { signal: caller.signal },
      ),
    );

    expect(seen).toBeInstanceOf(AbortSignal);
    expect(vi.getTimerCount()).toBe(0);
    caller.abort("canceled");
    expect(await outcome).toBe("canceled");
  });

  it.each([undefined, Number.POSITIVE_INFINITY, Number.NaN])("arms no deadline for timeoutMs %s", async (timeoutMs) => {
    let seen: AbortSignal | undefined;
    void withTimeout(
      (signal) => {
        seen = signal;
        return never();
      },
      { timeoutMs },
    );
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(seen).toBeInstanceOf(AbortSignal);
    expect(seen?.aborted).toBe(false);
  });

  it.each([0, -5, 0.4])("clamps timeoutMs %s to 1 ms, so an expired budget fails at once", async (timeoutMs) => {
    const outcome = settle(withTimeout(() => never(), { timeoutMs, label: "spent" }));
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toMatchObject({ name: "TimeoutError", timeoutMs: 1 });
  });

  it("absorbs a rejection the work makes after the deadline", async () => {
    let failLate: ((error: Error) => void) | undefined;
    const outcome = settle(
      withTimeout(
        () =>
          new Promise<never>((_, reject) => {
            failLate = reject;
          }),
        { timeoutMs: 5 },
      ),
    );
    await vi.advanceTimersByTimeAsync(5);
    expect(TimeoutError.is(await outcome)).toBe(true);

    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      failLate?.(new Error("late failure"));
      // Real timers for the wait: Node reports an unhandled rejection only after
      // the microtask queue drains, and a faked setImmediate would never run.
      vi.useRealTimers();
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off("unhandledRejection", unhandled);
    }
    expect(unhandled).not.toHaveBeenCalled();
  });

  it("rejects with a synchronous throw from the work and clears its timer", async () => {
    await expect(
      withTimeout(
        () => {
          throw new Error("threw before returning");
        },
        { timeoutMs: 1000 },
      ),
    ).rejects.toThrow("threw before returning");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("deadlineSignal", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("outlives the call that made it and aborts at the deadline with a TimeoutError", async () => {
    const deadline = deadlineSignal({ timeoutMs: 100, label: "fetch" });
    await vi.advanceTimersByTimeAsync(100);
    expect(deadline.signal.aborted).toBe(true);
    expect(deadline.signal.reason).toMatchObject({ name: "TimeoutError", message: "fetch timed out after 100ms" });
  });

  it("never aborts once cleared, and detaches from the caller's signal", async () => {
    const caller = new AbortController();
    const deadline = deadlineSignal({ timeoutMs: 100, signal: caller.signal });
    deadline.clear();
    deadline.clear();

    await vi.advanceTimersByTimeAsync(1000);
    caller.abort();
    expect(deadline.signal.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("carries the caller's reason when the caller aborts first", () => {
    const caller = new AbortController();
    const deadline = deadlineSignal({ timeoutMs: 100, signal: caller.signal });
    caller.abort("superseded");
    expect(deadline.signal.reason).toBe("superseded");
    deadline.clear();
  });

  it("starts aborted, with no timer, when the caller's signal already is", () => {
    const caller = new AbortController();
    caller.abort("gone");
    const deadline = deadlineSignal({ timeoutMs: 100, signal: caller.signal });
    expect(deadline.signal.reason).toBe("gone");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("TimeoutError.is", () => {
  it("recognizes a copy of the class from another plugin bundle by its shape", () => {
    class BundledTimeoutError extends Error {
      override readonly name = "TimeoutError";
      readonly label = "copy";
      readonly timeoutMs = 5;
    }
    expect(TimeoutError.is(new BundledTimeoutError("copy timed out after 5ms"))).toBe(true);
  });

  it("does not claim the platform's DOMException or an error that only says timed out", () => {
    expect(TimeoutError.is(new DOMException("signal timed out", "TimeoutError"))).toBe(false);
    expect(TimeoutError.is(new Error("request timed out"))).toBe(false);
    expect(TimeoutError.is("TimeoutError")).toBe(false);
    expect(TimeoutError.is(null)).toBe(false);
  });
});
