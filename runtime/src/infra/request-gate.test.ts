// Tests for the process-wide request gate. They pin the four things callers
// actually depend on and that nothing else in the tree re-implements: FIFO
// admission under a width, load shedding that never starts the work, an
// execution deadline that begins AFTER admission, and the globalThis registry
// that makes one key mean one gate per process.
//
// Every test uses a unique gate key. The registry is deliberately process-wide,
// so a shared key would leak state between cases in the same file.

import { describe, expect, it } from "vitest";
import {
  abortReasonError,
  deleteGateIfIdle,
  Gate,
  gateWidthFromEnv,
  GateQueueFullError,
  GateSkippedError,
  GateTimeoutError,
  getGate,
} from "./request-gate.js";

let keySeq = 0;
function uniqueKey(name: string): string {
  keySeq += 1;
  return `test-${name}-${keySeq}-${Math.random().toString(36).slice(2, 8)}`;
}

/** A promise plus the resolver, so a test can hold work inside the gate. */
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("getGate", () => {
  it("returns a gate bound to one shared state per key", async () => {
    const key = uniqueKey("shared-state");
    const first = getGate(key, 1);
    const second = getGate(key, 1);
    expect(first).not.toBe(second);

    const held = deferred();
    const order: string[] = [];
    const a = first.run({}, async () => {
      order.push("a-start");
      await held.promise;
      order.push("a-end");
    });
    await sleep(5);
    const b = second.run({}, async () => {
      order.push("b-start");
    });
    await sleep(5);

    // Two Gate objects, one width of one: b has not started.
    expect(order).toEqual(["a-start"]);
    held.resolve();
    await Promise.all([a, b]);
    expect(order).toEqual(["a-start", "a-end", "b-start"]);
  });

  it("refreshes the width on every call, and a shrunk width drains instead of back-filling", async () => {
    const key = uniqueKey("shrink");
    const started: number[] = [];
    const held = [deferred(), deferred(), deferred()];
    const wide = getGate(key, 3);
    const runs = held.map((h, i) =>
      wide.run({}, async () => {
        started.push(i);
        await h.promise;
      }),
    );
    await sleep(5);
    expect(started).toEqual([0, 1, 2]);

    // Shrink to one and queue a fourth caller behind the three in flight.
    const narrow = getGate(key, 1);
    let fourthStarted = false;
    const fourth = narrow.run({}, async () => {
      fourthStarted = true;
    });

    held[0].resolve();
    await runs[0];
    await sleep(5);
    // active (2) is still >= max (1), so releasing one slot admits nobody.
    expect(fourthStarted).toBe(false);

    held[1].resolve();
    held[2].resolve();
    await Promise.all([runs[1], runs[2], fourth]);
    expect(fourthStarted).toBe(true);
  });

  it("treats a non-finite or non-positive width as unbounded", async () => {
    for (const width of [0, -1, Number.NaN]) {
      const key = uniqueKey("unbounded");
      const gate = getGate(key, width);
      const held = deferred();
      let inFlight = 0;
      const runs = [0, 1, 2, 3, 4].map(() =>
        gate.run({}, async () => {
          inFlight += 1;
          await held.promise;
        }),
      );
      await sleep(5);
      expect(inFlight).toBe(5);
      held.resolve();
      await Promise.all(runs);
    }
  });
});

describe("admission", () => {
  it("is FIFO", async () => {
    const key = uniqueKey("fifo");
    const gate = getGate(key, 1);
    const order: number[] = [];
    const held = deferred();

    const first = gate.run({}, async () => {
      order.push(0);
      await held.promise;
    });
    await sleep(5);
    const queued = [1, 2, 3].map((n) =>
      gate.run({}, async () => {
        order.push(n);
      }),
    );
    held.resolve();
    await Promise.all([first, ...queued]);
    expect(order).toEqual([0, 1, 2, 3]);
  });

  it("sheds with GateSkippedError, and the shed caller's work never starts", async () => {
    const key = uniqueKey("shed");
    const gate = getGate(key, 1);
    const held = deferred();
    let shedWorkRan = false;

    const first = gate.run({}, async () => {
      await held.promise;
    });
    await sleep(5);

    await expect(
      gate.run({ admitWithinMs: 20 }, async () => {
        shedWorkRan = true;
      }),
    ).rejects.toBeInstanceOf(GateSkippedError);
    expect(shedWorkRan).toBe(false);

    held.resolve();
    await first;
  });

  it("names the gate and the wait in the shed error", async () => {
    const key = uniqueKey("shed-message");
    const gate = getGate(key, 1);
    const held = deferred();
    const first = gate.run({}, async () => {
      await held.promise;
    });
    await sleep(5);

    const error = await gate.run({ admitWithinMs: 15 }, async () => undefined).catch((e) => e);
    expect(error).toBeInstanceOf(GateSkippedError);
    expect((error as Error).name).toBe("GateSkippedError");
    expect((error as Error).message).toContain(key);
    expect((error as Error).message).toContain("15ms");

    held.resolve();
    await first;
  });

  it("rejects with GateQueueFullError once maxQueueDepth callers are waiting", async () => {
    const key = uniqueKey("queue-full");
    const gate = getGate(key, 1);
    const held = deferred();
    const first = gate.run({}, async () => {
      await held.promise;
    });
    await sleep(5);

    const waiting = [0, 1].map(() => gate.run({ maxQueueDepth: 2 }, async () => undefined));
    await sleep(5);

    await expect(gate.run({ maxQueueDepth: 2 }, async () => undefined)).rejects.toBeInstanceOf(GateQueueFullError);

    held.resolve();
    await Promise.all([first, ...waiting]);
  });

  it("frees the queue slot a shed caller held, so a later caller is not rejected as full", async () => {
    const key = uniqueKey("shed-frees-slot");
    const gate = getGate(key, 1);
    const held = deferred();
    const first = gate.run({}, async () => {
      await held.promise;
    });
    await sleep(5);

    // One waiter that sheds quickly; it must leave the queue when it does,
    // rather than sitting there until a release() sweeps past it.
    await expect(gate.run({ admitWithinMs: 10, maxQueueDepth: 1 }, async () => undefined)).rejects.toBeInstanceOf(
      GateSkippedError,
    );

    const later = gate.run({ maxQueueDepth: 1 }, async () => "ok");
    held.resolve();
    await expect(later).resolves.toBe("ok");
    await first;
  });

  it("waits indefinitely when admitWithinMs is omitted", async () => {
    const key = uniqueKey("wait-forever");
    const gate = getGate(key, 1);
    const held = deferred();
    const first = gate.run({}, async () => {
      await held.promise;
    });
    await sleep(5);
    const second = gate.run({}, async () => "admitted");
    await sleep(30);
    held.resolve();
    await expect(second).resolves.toBe("admitted");
    await first;
  });
});

describe("the execution deadline", () => {
  it("rejects with GateTimeoutError at the deadline, counted only after admission, and aborts the work's signal", async () => {
    const key = uniqueKey("deadline");
    const gate = getGate(key, 1);
    const held = deferred();
    const first = gate.run({}, async () => {
      await held.promise;
    });
    await sleep(5);

    // Queued for ~40ms behind `first`, then given a 30ms deadline. If the queue
    // wait ate the deadline the signal would already be aborted on entry.
    let seen: AbortSignal | undefined;
    let enteredAborted: boolean | undefined;
    const second = gate.run({ timeoutMs: 30 }, async (signal) => {
      seen = signal;
      enteredAborted = signal.aborted;
      await sleep(60);
      return "late";
    });
    const outcome = second.catch((error: unknown) => error);
    await sleep(40);
    held.resolve();

    const error = await outcome;
    expect(enteredAborted).toBe(false);
    expect(error).toBeInstanceOf(GateTimeoutError);
    expect((error as Error).message).toContain(key);
    expect(seen?.aborted).toBe(true);
    expect(seen?.reason).toMatchObject({ name: "TimeoutError" });
    await first;
  });

  it("stops waiting at the deadline for work that ignores its signal, and holds the slot until that work ends", async () => {
    const key = uniqueKey("ignores-signal");
    const gate = getGate(key, 1);
    const stuck = deferred();
    const started = Date.now();

    await expect(gate.run({ timeoutMs: 20 }, async () => await stuck.promise)).rejects.toBeInstanceOf(GateTimeoutError);
    expect(Date.now() - started).toBeLessThan(1_000);

    // The abandoned work still occupies the backend, so the slot is still held.
    await expect(gate.run({ admitWithinMs: 20 }, async () => "ok")).rejects.toBeInstanceOf(GateSkippedError);
    stuck.resolve();
    await sleep(5);
    await expect(gate.run({ admitWithinMs: 20 }, async () => "ok")).resolves.toBe("ok");
  });

  it("leaves the signal alone when the work finishes first", async () => {
    const key = uniqueKey("no-deadline-hit");
    const gate = getGate(key, 1);
    const signal = await gate.run({ timeoutMs: 200 }, async (s) => {
      await sleep(5);
      return s;
    });
    expect(signal.aborted).toBe(false);
  });

  it("ignores a non-positive or non-finite deadline", async () => {
    for (const timeoutMs of [0, -5, Number.POSITIVE_INFINITY]) {
      const gate = getGate(uniqueKey("bad-deadline"), 1);
      const signal = await gate.run({ timeoutMs }, async (s) => {
        await sleep(5);
        return s;
      });
      expect(signal.aborted).toBe(false);
    }
  });

  it("releases the slot when the work throws", async () => {
    const key = uniqueKey("release-on-throw");
    const gate = getGate(key, 1);
    await expect(
      gate.run({}, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    // The slot is free again: a second caller with a short admission window
    // would shed if release() had been skipped.
    await expect(gate.run({ admitWithinMs: 20 }, async () => "ok")).resolves.toBe("ok");
  });
});

describe("deleteGateIfIdle", () => {
  it("removes an idle gate and reports it", async () => {
    const key = uniqueKey("idle");
    const gate = getGate(key, 1);
    await gate.run({}, async () => undefined);
    expect(deleteGateIfIdle(key)).toBe(true);
    // Gone: a second delete finds nothing.
    expect(deleteGateIfIdle(key)).toBe(false);
  });

  it("refuses while a caller is running or queued", async () => {
    const key = uniqueKey("busy");
    const gate = getGate(key, 1);
    const held = deferred();
    const first = gate.run({}, async () => {
      await held.promise;
    });
    await sleep(5);
    expect(deleteGateIfIdle(key)).toBe(false);

    const queued = gate.run({}, async () => undefined);
    expect(deleteGateIfIdle(key)).toBe(false);

    held.resolve();
    await Promise.all([first, queued]);
    expect(deleteGateIfIdle(key)).toBe(true);
  });

  it("reports false for a key that was never used", () => {
    expect(deleteGateIfIdle(uniqueKey("never"))).toBe(false);
  });
});

describe("abortReasonError", () => {
  it("passes a gate error through un-wrapped so callers can classify by name", () => {
    const controller = new AbortController();
    const reason = new GateTimeoutError("k", 10);
    controller.abort(reason);
    const error = abortReasonError(controller.signal);
    expect(error).toBe(reason);
    expect(error.name).toBe("GateTimeoutError");
  });

  it("wraps a non-Error reason", () => {
    const controller = new AbortController();
    controller.abort("cancelled by operator");
    expect(abortReasonError(controller.signal).message).toBe("cancelled by operator");
  });

  it("renders an aborted signal with no reason", () => {
    const controller = new AbortController();
    controller.abort(undefined);
    // AbortController.abort(undefined) installs a DOMException reason of its
    // own, so this asserts only that the helper always yields an Error.
    expect(abortReasonError(controller.signal)).toBeInstanceOf(Error);
  });
});

describe("gateWidthFromEnv", () => {
  const ENV = "PLAYER_ONE_TEST_GATE_WIDTH";
  const withEnv = <T>(value: string | undefined, fn: () => T): T => {
    const previous = process.env[ENV];
    if (value === undefined) {
      delete process.env[ENV];
    } else {
      process.env[ENV] = value;
    }
    try {
      return fn();
    } finally {
      if (previous === undefined) {
        delete process.env[ENV];
      } else {
        process.env[ENV] = previous;
      }
    }
  };

  it("falls back when unset or blank", () => {
    expect(withEnv(undefined, () => gateWidthFromEnv(ENV, 4))).toBe(4);
    expect(withEnv("   ", () => gateWidthFromEnv(ENV, 4))).toBe(4);
  });

  it("reads a positive width", () => {
    expect(withEnv("7", () => gateWidthFromEnv(ENV, 4))).toBe(7);
    expect(withEnv(" 7 ", () => gateWidthFromEnv(ENV, 4))).toBe(7);
  });

  it("treats zero and negatives as unbounded", () => {
    expect(withEnv("0", () => gateWidthFromEnv(ENV, 4))).toBe(Infinity);
    expect(withEnv("-3", () => gateWidthFromEnv(ENV, 4))).toBe(Infinity);
  });

  it("falls back on a value that is not a number", () => {
    expect(withEnv("wide", () => gateWidthFromEnv(ENV, 4))).toBe(4);
  });
});

describe("the exported Gate class", () => {
  it("is the type getGate hands back", () => {
    expect(getGate(uniqueKey("instance"), 1)).toBeInstanceOf(Gate);
  });
});
