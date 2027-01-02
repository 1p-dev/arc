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

  it("re-offers a teammate steer after a compaction expiry and still falls back on origin_mismatch", async () => {
    let callbacks: SessionInputSteerCallbacks | undefined;
    let calls = 0;
    const harness = createHarness({
      trySteer: vi.fn((_item, next) => {
        calls += 1;
        callbacks = next;
        if (calls <= 2) {
          next.onArmed?.();
          return true;
        }
        next.onRefused?.("origin_mismatch");
        return false;
      }),
    });
    harnesses.push(harness);

    harness.service.deliver({
      ...reply,
      steerMode: "interrupt",
      input: {
        kind: "user",
        text: "still waiting during compaction",
        inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:lead:main", origin: "operator" },
      },
    });
    await vi.waitFor(() => expect(callbacks).toBeDefined());
    expect(calls).toBe(1);
    expect(harness.deps.runTurn).not.toHaveBeenCalled();

    // First max_wait during compaction re-offers synchronously in place without releasing to FIFO.
    callbacks?.onExpired?.("compacting");
    expect(calls).toBe(2);
    expect(harness.deps.runTurn).not.toHaveBeenCalled();

    // Next expiry re-offers and honors origin_mismatch by falling back to a queued turn.
    callbacks?.onExpired?.("compacting");
    await harness.service.waitForIdle();

    expect(calls).toBeGreaterThanOrEqual(3);
    expect(harness.deps.runTurn).toHaveBeenCalledOnce();
    expect(harness.store.countQueued()).toBe(0);
  });

  it.each(["fifo", "interrupt"] as const)(
    "settles cleanly when stop() fires while %s is awaiting hasPersisted",
    async (path) => {
      let releasePersisted: ((persisted: boolean) => void) | undefined;
      const harness = createHarness({
        hasPersisted: vi.fn(
          () =>
            new Promise<boolean>((resolve) => {
              releasePersisted = resolve;
            }),
        ),
      });
      harnesses.push(harness);

      const delivery =
        path === "interrupt"
          ? {
              ...reply,
              steerMode: "interrupt" as const,
              input: {
                kind: "user" as const,
                text: "teammate interrupt",
                inputProvenance: {
                  kind: "inter_session" as const,
                  sourceSessionKey: "agent:lead:main",
                  origin: "operator" as const,
                },
              },
            }
          : reply;

      harness.service.deliver(delivery);
      await harness.service.drainNow();
      await vi.waitFor(() => expect(releasePersisted).toBeDefined());

      harness.service.stop();
      releasePersisted?.(false);
      await harness.service.waitForIdle();

      expect(harness.deps.trySteer).not.toHaveBeenCalled();
      expect(harness.deps.runTurn).not.toHaveBeenCalled();
    },
  );

  it.each(["fifo", "interrupt"] as const)(
    "unblocks the session for the next message when cancel() fires while %s is awaiting hasPersisted",
    async (path) => {
      let releaseFirst: ((persisted: boolean) => void) | undefined;
      const steered: string[] = [];
      const delivered: string[] = [];
      const harness = createHarness({
        hasPersisted: vi.fn((item) => {
          if (item.idempotencyKey === "cancelled-in-preflight") {
            return new Promise<boolean>((resolve) => {
              releaseFirst = resolve;
            });
          }
          return false;
        }),
        trySteer: vi.fn((item) => {
          steered.push(item.idempotencyKey);
          return false;
        }),
        runTurn: vi.fn(async (item) => {
          delivered.push(item.idempotencyKey);
        }),
      });
      harnesses.push(harness);

      const makeDelivery = (idempotencyKey: string, text: string) =>
        path === "interrupt"
          ? {
              sessionKey: reply.sessionKey,
              idempotencyKey,
              steerMode: "interrupt" as const,
              input: {
                kind: "user" as const,
                text,
                inputProvenance: {
                  kind: "inter_session" as const,
                  sourceSessionKey: "agent:lead:main",
                  origin: "operator" as const,
                },
              },
            }
          : {
              sessionKey: reply.sessionKey,
              idempotencyKey,
              input: { kind: "user" as const, text },
            };

      const first = makeDelivery("cancelled-in-preflight", "cancelled message");
      const second = makeDelivery("delivered-after-cancel", "next message in same chat");

      harness.service.deliver(first);
      await harness.service.drainNow();
      await vi.waitFor(() => expect(releaseFirst).toBeDefined());

      expect(harness.service.cancel(first)).toMatchObject({ cancelled: true });
      harness.service.deliver(second);
      releaseFirst?.(false);
      await harness.service.waitForIdle();

      expect(steered).not.toContain("cancelled-in-preflight");
      expect(delivered).toEqual(["delivered-after-cancel"]);
      expect(harness.store.countQueued()).toBe(0);
    },
  );
});
