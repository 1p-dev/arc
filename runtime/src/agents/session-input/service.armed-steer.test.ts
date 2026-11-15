import { afterEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { createSessionInputDeliveryService, type SessionInputSteerCallbacks } from "./service.js";
import { createSessionInputQueueStore } from "./store.js";

/**
 * The delivery queue's half of the 2026-09-06 ruling.
 *
 * A steer that the handler ARMS for the next run is still this delivery: the
 * row stays claimed, no turn is dispatched, and it settles when the steer
 * drains. If nothing collects it, `onExpired` puts the delivery back on the
 * path it had before -- one queued turn, once.
 */

function createHarness(overrides: Partial<Parameters<typeof createSessionInputDeliveryService>[0]> = {}) {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  migratePlayerOneDb(db);
  const store = createSessionInputQueueStore(db);
  let clock = 1_000;
  const deps: Parameters<typeof createSessionInputDeliveryService>[0] = {
    store,
    hasPersisted: vi.fn(() => false),
    trySteer: vi.fn(() => false),
    runTurn: vi.fn(async () => {}),
    appendFailureNotice: vi.fn(async () => {}),
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    now: () => clock,
    leaseMs: 1_000,
    pollMs: 60_000,
    retryDelayMs: () => 1,
    ...overrides,
  };
  const service = createSessionInputDeliveryService(deps);
  service.start();
  return { db, store, deps, service, advance: (ms: number) => (clock += ms) };
}

const harnesses: Array<ReturnType<typeof createHarness>> = [];

afterEach(() => {
  for (const harness of harnesses.splice(0)) {
    harness.service.stop();
    harness.db.close();
  }
});

const reply = {
  sessionKey: "agent:main:dashboard:busy-receiver",
  idempotencyKey: "teammate-reply-1",
  input: { kind: "user" as const, text: "verdict: 2.1 passed" },
};

describe("session input delivery with an armed steer", () => {
  it("dispatches no turn while a steer is armed, and consumes the row when it drains", async () => {
    let callbacks: SessionInputSteerCallbacks | undefined;
    const harness = createHarness({
      trySteer: vi.fn((_item, next) => {
        callbacks = next;
        next.onArmed?.();
        return true;
      }),
    });
    harnesses.push(harness);

    harness.service.deliver(reply);
    await harness.service.drainNow();
    await vi.waitFor(() => expect(callbacks).toBeDefined());

    expect(harness.deps.runTurn).not.toHaveBeenCalled();
    expect(harness.store.countQueued()).toBe(1);
    // Armed, not dispatched: the operator can still take it back.
    expect(harness.service.cancel(reply)).toMatchObject({ cancelled: true });
  });

  it("falls back to exactly one queued turn when nothing collects the armed steer", async () => {
    let callbacks: SessionInputSteerCallbacks | undefined;
    const harness = createHarness({
      trySteer: vi.fn((_item, next) => {
        callbacks = next;
        next.onArmed?.();
        return true;
      }),
    });
    harnesses.push(harness);

    harness.service.deliver(reply);
    await harness.service.drainNow();
    await vi.waitFor(() => expect(callbacks).toBeDefined());
    expect(harness.deps.runTurn).not.toHaveBeenCalled();

    callbacks?.onExpired?.();
    await harness.service.waitForIdle();

    expect(harness.deps.runTurn).toHaveBeenCalledOnce();
    expect(harness.store.countQueued()).toBe(0);
  });

  it("delivers an armed steer exactly once: a drain consumes the row and starts no turn", async () => {
    let callbacks: SessionInputSteerCallbacks | undefined;
    const harness = createHarness({
      trySteer: vi.fn((_item, next) => {
        callbacks = next;
        next.onArmed?.();
        return true;
      }),
    });
    harnesses.push(harness);

    harness.service.deliver(reply);
    await harness.service.drainNow();
    await vi.waitFor(() => expect(callbacks).toBeDefined());

    callbacks?.onDrained();
    await harness.service.waitForIdle();

    expect(harness.store.countQueued()).toBe(0);
    expect(harness.deps.runTurn).not.toHaveBeenCalled();
    // The receipt makes a repeat of the same identity a no-op, not a re-run.
    expect(harness.service.deliver(reply).status).toBe("processed");
    expect(harness.deps.trySteer).toHaveBeenCalledOnce();
  });

  it("releases the armed steer when the delivery settles, so no run can take it afterwards", async () => {
    let callbacks: SessionInputSteerCallbacks | undefined;
    const releaseArmedSteer = vi.fn();
    const harness = createHarness({
      trySteer: vi.fn((_item, next) => {
        callbacks = next;
        next.onArmed?.();
        return true;
      }),
      releaseArmedSteer,
    });
    harnesses.push(harness);

    harness.service.deliver(reply);
    await harness.service.drainNow();
    await vi.waitFor(() => expect(callbacks).toBeDefined());
    expect(releaseArmedSteer).not.toHaveBeenCalled();

    callbacks?.onExpired?.();
    await harness.service.waitForIdle();
    expect(releaseArmedSteer).toHaveBeenCalledTimes(1);
  });

  it("leaves an unarmed steer alone: accepted is still dispatched, refused still runs a turn", async () => {
    const accepted = createHarness({
      trySteer: vi.fn(() => true),
    });
    harnesses.push(accepted);
    accepted.service.deliver(reply);
    await accepted.service.drainNow();
    await vi.waitFor(() => expect(accepted.deps.trySteer).toHaveBeenCalledOnce());
    expect(accepted.deps.runTurn).not.toHaveBeenCalled();
    // Accepted without arming means dispatched, so cancellation is refused.
    expect(accepted.service.cancel(reply)).toMatchObject({ cancelled: false, reason: "started" });

    const refused = createHarness();
    harnesses.push(refused);
    refused.service.deliver(reply);
    await refused.service.drainNow();
    await refused.service.waitForIdle();
    expect(refused.deps.runTurn).toHaveBeenCalledOnce();
  });
});
