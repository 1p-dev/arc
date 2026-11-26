import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPushOutbox, type PushOutbox } from "./outbox.js";

let gateKey = 0;
const warn = vi.fn<(message: string, meta?: Record<string, unknown>) => void>();

function outbox(options: { width?: number; maxQueued?: number; timeoutMs?: number } = {}): PushOutbox {
  gateKey += 1;
  return createPushOutbox({ log: { warn }, gateKey: `push-outbox-test-${gateKey}`, ...options });
}

function warned(evt: string): Array<Record<string, unknown>> {
  return warn.mock.calls.map(([, meta]) => meta ?? {}).filter((meta) => meta.evt === evt);
}

beforeEach(() => {
  vi.useFakeTimers();
  warn.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the notification outbox", () => {
  it("submit returns before the work has started, however slow the work is", async () => {
    const box = outbox();
    let started = false;
    box.submit("reply", async () => {
      started = true;
      await new Promise(() => {});
    });
    // Nothing was awaited: the caller is already past the submit.
    expect(started).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toBe(true);
    expect(box.counters()).toEqual({ done: 0, failed: 0, timedOut: 0, dropped: 0 });
  });

  it("work that throws at once is counted and logged, and submit does not throw", async () => {
    const box = outbox();
    expect(() =>
      box.submit("reply", () => {
        throw new Error("provider exploded");
      }),
    ).not.toThrow();
    await box.settled();
    expect(box.counters()).toMatchObject({ failed: 1, done: 0 });
    expect(warned("push-failed")).toEqual([
      { evt: "push-failed", work: "reply", failed: 1, error: "provider exploded" },
    ]);
  });

  it("work that never ends is cut off at the deadline and its slot is not waited on by the caller", async () => {
    const box = outbox({ timeoutMs: 15_000 });
    let signalled: AbortSignal | undefined;
    box.submit("request", async (signal) => {
      signalled = signal;
      await new Promise(() => {});
    });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(box.counters().timedOut).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    await box.settled();
    expect(box.counters()).toMatchObject({ timedOut: 1, failed: 0 });
    expect(signalled?.aborted).toBe(true);
    expect(warned("push-timed-out")).toEqual([
      { evt: "push-timed-out", work: "request", timeoutMs: 15_000, timedOut: 1 },
    ]);
  });

  it("runs two at a time and drops what does not fit behind them", async () => {
    const box = outbox({ width: 2, maxQueued: 1, timeoutMs: 60_000 });
    const release: Array<() => void> = [];
    const started: string[] = [];
    const slow = (name: string) => async () => {
      started.push(name);
      await new Promise<void>((resolve) => release.push(resolve));
    };
    box.submit("reply", slow("a"));
    box.submit("reply", slow("b"));
    box.submit("reply", slow("c"));
    box.submit("reply", slow("d"));
    await vi.advanceTimersByTimeAsync(0);

    expect(started).toEqual(["a", "b"]);
    expect(box.counters().dropped).toBe(1);
    expect(warned("push-dropped")).toEqual([{ evt: "push-dropped", work: "reply", dropped: 1 }]);

    release.splice(0).forEach((done) => done());
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toEqual(["a", "b", "c"]);
    release.splice(0).forEach((done) => done());
    await box.settled();
    expect(box.counters()).toEqual({ done: 3, failed: 0, timedOut: 0, dropped: 1 });
  });
});
