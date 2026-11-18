import { afterEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { createSessionInputDeliveryService, type SessionInputSteerCallbacks } from "./service.js";
import { createSessionInputQueueStore } from "./store.js";

/**
 * Cancelling a durable delivery the queue has steered into a running turn
 * (#20). Until that turn reads it, the steer comes back out and the row is
 * cancelled like one still queued; after, the answer says it was read.
 */

function createHarness(overrides: Partial<Parameters<typeof createSessionInputDeliveryService>[0]> = {}) {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  migratePlayerOneDb(db);
  const store = createSessionInputQueueStore(db);
  const deps: Parameters<typeof createSessionInputDeliveryService>[0] = {
    store,
    hasPersisted: vi.fn(() => false),
    trySteer: vi.fn(() => false),
    runTurn: vi.fn(async () => {}),
    appendFailureNotice: vi.fn(async () => {}),
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    now: () => 1_000,
    leaseMs: 1_000,
    pollMs: 60_000,
    retryDelayMs: () => 1,
    ...overrides,
  };
  const service = createSessionInputDeliveryService(deps);
  service.start();
  return { db, store, deps, service };
}

const harnesses: Array<ReturnType<typeof createHarness>> = [];

afterEach(() => {
  for (const harness of harnesses.splice(0)) {
    harness.service.stop();
    harness.db.close();
  }
});

const message = {
  sessionKey: "agent:main:main",
  idempotencyKey: "browser-attachment-1",
  input: { kind: "user" as const, text: "and look at this photo" },
};

/** A delivery steered into a running turn (accepted, not armed): its worker waits for the drain. */
async function steeredDelivery(withdrawSteer: (deliveryId: string) => "withdrawn" | "read" | "stopping" | "unknown") {
  let callbacks: SessionInputSteerCallbacks | undefined;
  const harness = createHarness({
    trySteer: vi.fn((_item, next) => {
      callbacks = next;
      return true;
    }),
    withdrawSteer: vi.fn(withdrawSteer),
  });
  harnesses.push(harness);
  const { deliveryId } = harness.service.deliver(message);
  await harness.service.drainNow();
  await vi.waitFor(() => expect(callbacks).toBeDefined());
  return { harness, deliveryId, callbacks: callbacks! };
}

describe("cancelling a delivery steered into a running turn", () => {
  it("withdraws the unread steer and cancels the row, with no turn of its own", async () => {
    const { harness, deliveryId } = await steeredDelivery(() => "withdrawn");

    expect(harness.service.cancel(message)).toMatchObject({ cancelled: true, deliveryId });
    expect(harness.deps.withdrawSteer).toHaveBeenCalledWith(deliveryId);
    await harness.service.waitForIdle();

    expect(harness.store.countQueued()).toBe(0);
    expect(harness.deps.runTurn).not.toHaveBeenCalled();
    // Its identity is spent as dropped, so a retry of the same send is not run.
    expect(harness.service.deliver(message).status).toBe("dropped");
  });

  it.each(["read", "stopping"] as const)(
    "keeps the row and says %s when the steer cannot come back",
    async (outcome) => {
      const { harness, deliveryId, callbacks } = await steeredDelivery(() => outcome);

      expect(harness.service.cancel(message)).toEqual({ cancelled: false, deliveryId, reason: outcome });
      expect(harness.store.countQueued()).toBe(1);

      callbacks.onDrained();
      await harness.service.waitForIdle();
      expect(harness.service.deliver(message).status).toBe("processed");
    },
  );

  it("says started for a steer it has no record of", async () => {
    const { harness, deliveryId } = await steeredDelivery(() => "unknown");

    expect(harness.service.cancel(message)).toEqual({ cancelled: false, deliveryId, reason: "started" });
  });
});
