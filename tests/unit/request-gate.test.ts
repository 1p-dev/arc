import { afterEach, describe, expect, it } from "vitest";

import {
  Gate,
  GateQueueFullError,
  GateSkippedError,
  GateTimeoutError,
  deleteGateIfIdle,
  gateWidthFromEnv,
  getGate,
} from "../../plugin/src/request-gate.js";

// Gates are process-wide singletons keyed on globalThis -- give every test
// its own key so runs can't bleed into each other.
let keySeq = 0;
function freshKey(): string {
  return `test-gate-${process.pid}-${++keySeq}`;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

afterEach(() => {
  delete process.env.TEST_GATE_WIDTH;
});

describe("getGate", () => {
  it("respects the width: at most `max` callers run concurrently", async () => {
    const gate = getGate(freshKey(), 2);
    let active = 0;
    let peak = 0;
    const release = deferred();

    const tasks = Array.from({ length: 5 }, () =>
      gate.run({}, async () => {
        active++;
        peak = Math.max(peak, active);
        await release.promise;
        active--;
      }),
    );

    await sleep(20);
    expect(peak).toBe(2);
    release.resolve();
    await Promise.all(tasks);
    expect(peak).toBe(2);
  });

  it("admits queued callers in FIFO order", async () => {
    const gate = getGate(freshKey(), 1);
    const order: number[] = [];
    const first = deferred();

    const t1 = gate.run({}, async () => {
      await first.promise;
      order.push(1);
    });
    const t2 = gate.run({}, async () => {
      order.push(2);
    });
    const t3 = gate.run({}, async () => {
      order.push(3);
    });

    await sleep(10);
    first.resolve();
    await Promise.all([t1, t2, t3]);
    expect(order).toEqual([1, 2, 3]);
  });

  it("sheds a caller not admitted within admitWithinMs (work never starts)", async () => {
    const gate = getGate(freshKey(), 1);
    const release = deferred();
    let secondRan = false;

    const t1 = gate.run({}, async () => {
      await release.promise;
    });
    const t2 = gate.run({ admitWithinMs: 20 }, async () => {
      secondRan = true;
      return "ran";
    });

    await expect(t2).rejects.toBeInstanceOf(GateSkippedError);
    expect(secondRan).toBe(false);

    release.resolve();
    await t1;

    // A shed waiter must not poison the queue: the slot is free again.
    await expect(gate.run({}, async () => "ok")).resolves.toBe("ok");
  });

  it("bounds queued callers without disturbing admitted work", async () => {
    const gate = getGate(freshKey(), 1);
    const release = deferred();
    const first = gate.run({}, async () => {
      await release.promise;
    });
    const queued = gate.run({ maxQueueDepth: 1 }, async () => "queued");
    await expect(gate.run({ maxQueueDepth: 1 }, async () => "never")).rejects.toBeInstanceOf(
      GateQueueFullError,
    );

    release.resolve();
    await expect(queued).resolves.toBe("queued");
    await first;
  });

  it("aborts the signal timeoutMs AFTER admission, not from enqueue time", async () => {
    const gate = getGate(freshKey(), 1);
    const release = deferred();

    const t1 = gate.run({}, async () => {
      await release.promise;
    });

    // Queued for ~50ms, then admitted with a 40ms execution deadline.
    // If the deadline counted queue wait it would already be expired.
    const t2 = gate.run({ timeoutMs: 40 }, async (signal) => {
      expect(signal.aborted).toBe(false);
      await sleep(15);
      expect(signal.aborted).toBe(false); // inside the post-admission window
      await sleep(60);
      return signal.aborted;
    });

    await sleep(50);
    release.resolve();
    await t1;
    expect(await t2).toBe(true);

    // The abort reason names the gate and carries the GateTimeoutError name.
    const t3 = gate.run({ timeoutMs: 10 }, async (signal) => {
      await sleep(40);
      return signal.reason;
    });
    const reason = (await t3) as Error;
    expect(reason).toBeInstanceOf(GateTimeoutError);
    expect(reason.name).toBe("GateTimeoutError");
  });

  it("releases the slot when fn throws", async () => {
    const gate = getGate(freshKey(), 1);
    await expect(
      gate.run({}, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await expect(gate.run({}, async () => "ok")).resolves.toBe("ok");
  });

  it("is unbounded when max <= 0", async () => {
    const gate = getGate(freshKey(), 0);
    let active = 0;
    let peak = 0;
    const release = deferred();
    const tasks = Array.from({ length: 8 }, () =>
      gate.run({}, async () => {
        active++;
        peak = Math.max(peak, active);
        await release.promise;
        active--;
      }),
    );
    await sleep(10);
    release.resolve();
    await Promise.all(tasks);
    expect(peak).toBe(8);
  });

  it("honours a shrunk width under sustained load (release re-checks max)", async () => {
    const key = freshKey();
    const gate = getGate(key, 2);
    let active = 0;
    let peakAfterShrink = 0;
    let shrunk = false;
    const gates: Array<ReturnType<typeof deferred>> = [];

    const tasks = Array.from({ length: 6 }, (_, i) => {
      const d = deferred();
      gates.push(d);
      return gate.run({}, async () => {
        active++;
        if (shrunk) peakAfterShrink = Math.max(peakAfterShrink, active);
        await d.promise;
        active--;
      });
    });

    await sleep(10);
    expect(active).toBe(2);
    // Shrink to 1 while both slots are busy and the queue is non-empty.
    getGate(key, 1);
    shrunk = true;
    gates.forEach((d, i) => setTimeout(() => d.resolve(), (i + 1) * 15));
    await Promise.all(tasks);
    expect(peakAfterShrink).toBeLessThanOrEqual(1);
  });

  it("removes a shed waiter from the queue immediately", async () => {
    const gate = getGate(freshKey(), 1);
    const release = deferred();
    const t1 = gate.run({}, async () => {
      await release.promise;
    });
    const shed = gate.run({ admitWithinMs: 10 }, async () => "never");
    await expect(shed).rejects.toBeInstanceOf(GateSkippedError);

    // Internal state: the cancelled waiter must not linger in the queue.
    const registry = (globalThis as Record<string, unknown>).__easyRequestGates as Map<
      string,
      { queue: unknown[] }
    >;
    const lingering = [...registry.values()].reduce((n, s) => n + s.queue.length, 0);
    expect(lingering).toBe(0);

    release.resolve();
    await t1;
  });

  it("shares state per key across getGate calls (process-wide singleton)", async () => {
    const key = freshKey();
    const a: Gate = getGate(key, 1);
    const b: Gate = getGate(key, 1);
    const release = deferred();
    let bStarted = false;

    const t1 = a.run({}, async () => {
      await release.promise;
    });
    const t2 = b.run({}, async () => {
      bStarted = true;
    });

    await sleep(10);
    expect(bStarted).toBe(false); // b queued behind a's slot
    release.resolve();
    await Promise.all([t1, t2]);
    expect(bStarted).toBe(true);
  });

  it("evicts an explicitly released short-lived gate only when idle", async () => {
    const key = freshKey();
    const gate = getGate(key, 1);
    const release = deferred();
    const running = gate.run({}, async () => {
      await release.promise;
    });

    expect(deleteGateIfIdle(key)).toBe(false);
    release.resolve();
    await running;
    expect(deleteGateIfIdle(key)).toBe(true);

    const registry = (globalThis as Record<string, unknown>).__easyRequestGates as Map<
      string,
      unknown
    >;
    expect(registry.has(key)).toBe(false);
  });
});

describe("gateWidthFromEnv", () => {
  it("falls back when unset or blank, maps <= 0 to unbounded", () => {
    expect(gateWidthFromEnv("TEST_GATE_WIDTH", 3)).toBe(3);
    process.env.TEST_GATE_WIDTH = "  ";
    expect(gateWidthFromEnv("TEST_GATE_WIDTH", 3)).toBe(3);
    process.env.TEST_GATE_WIDTH = "5";
    expect(gateWidthFromEnv("TEST_GATE_WIDTH", 3)).toBe(5);
    process.env.TEST_GATE_WIDTH = "0";
    expect(gateWidthFromEnv("TEST_GATE_WIDTH", 3)).toBe(Infinity);
    process.env.TEST_GATE_WIDTH = "junk";
    expect(gateWidthFromEnv("TEST_GATE_WIDTH", 3)).toBe(3);
  });
});
