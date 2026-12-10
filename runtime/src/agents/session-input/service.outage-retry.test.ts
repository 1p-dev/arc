// T-1206: on 6 Dec 2026 a router key rotation left every model failing for about two minutes, and teammate messages
// queued in that window were dropped after attempts 1 s and 5 s apart, with their senders never told. A turn that
// failed because no model could serve it now waits the outage out (`outage-retry.ts`): minutes, bounded by a backoff,
// a 10-minute window and a cap of 12, and its sender is told when it is finally dropped. A row arriving behind such a
// head pulls the head's retry forward, once per debounce, so nothing waits on the backoff after the models return.

import { afterEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { OUTAGE_MAX_ATTEMPTS, OUTAGE_RETRY_WINDOW_MS, SessionInputTurnFailedError } from "./outage-retry.js";
import { createSessionInputDeliveryService } from "./service.js";
import { createSessionInputQueueStore } from "./store.js";
import type { QueuedSessionInput } from "./types.js";

type Deps = Parameters<typeof createSessionInputDeliveryService>[0];

const T0 = 1_000_000;
const SESSION = "agent:arc-manager:subagent:lead";

function outageError(reason = "rate_limit"): SessionInputTurnFailedError {
  return new SessionInputTurnFailedError("ModelFallbackFailureError: All models failed (2)", reason);
}

type Harness = {
  db: InstanceType<ReturnType<typeof requireNodeSqlite>["DatabaseSync"]>;
  store: ReturnType<typeof createSessionInputQueueStore>;
  deps: Deps;
  service: ReturnType<typeof createSessionInputDeliveryService>;
  clock: number;
  drain: () => Promise<void>;
};

function createHarness(runTurn: Deps["runTurn"]): Harness {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  migratePlayerOneDb(db);
  const store = createSessionInputQueueStore(db);
  let clock = T0;
  const deps: Deps = {
    store,
    hasPersisted: vi.fn(() => false),
    trySteer: vi.fn(() => false),
    runTurn,
    appendFailureNotice: vi.fn(async () => {}),
    notifySender: vi.fn(async () => {}),
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    now: () => clock,
    leaseMs: 1_000,
    pollMs: 60_000,
    // The ordinary schedule, shortened: an outage must not use it.
    retryDelayMs: () => 1,
  };
  const service = createSessionInputDeliveryService(deps);
  service.start();
  const harness = {
    db,
    store,
    deps,
    service,
    get clock() {
      return clock;
    },
    set clock(value: number) {
      clock = value;
    },
    async drain() {
      await service.drainNow();
      await service.waitForIdle();
    },
  };
  harnesses.push(harness);
  return harness;
}

const harnesses: Harness[] = [];

afterEach(() => {
  for (const harness of harnesses.splice(0)) {
    harness.service.stop();
    harness.db.close();
  }
});

/** Drive the queue to its end: run whatever is due, then jump the clock to the next retry, until nothing is queued. */
async function runToEnd(harness: Harness, deliveryId: string, maxSteps = 40) {
  const retryGaps: number[] = [];
  for (let step = 0; step < maxSteps; step++) {
    await harness.drain();
    const row = harness.store.get(deliveryId);
    if (!row) {
      return retryGaps;
    }
    retryGaps.push(row.availableAt - harness.clock);
    harness.clock = row.availableAt;
  }
  throw new Error("queue did not settle");
}

function teammateMessage(idempotencyKey: string) {
  return {
    sessionKey: SESSION,
    idempotencyKey,
    steerMode: "defer" as const,
    input: { kind: "user" as const, text: "result of the run" },
  };
}

describe("session input outage retry (T-1206)", () => {
  it("delivers a message once a 6-minute outage ends, waiting minutes on a bounded backoff", async () => {
    const outageEnds = T0 + 6 * 60_000;
    const attemptsAt: number[] = [];
    const harness = createHarness(
      vi.fn(async () => {
        attemptsAt.push(harness.clock);
        if (harness.clock < outageEnds) {
          throw outageError();
        }
      }),
    );
    const { deliveryId } = harness.service.deliver(teammateMessage("tc-1"));

    const gaps = await runToEnd(harness, deliveryId);

    expect(harness.service.deliveryStatus({ sessionKey: SESSION, idempotencyKey: "tc-1" }).status).toBe("processed");
    expect(gaps).toEqual([5_000, 15_000, 30_000, 60_000, 120_000, 120_000, 120_000]);
    // Delivered on the first try after the outage: 470 s in, at most one backoff step late.
    expect(attemptsAt.at(-1)).toBe(T0 + 470_000);
    expect(attemptsAt.at(-1)! - outageEnds).toBeLessThanOrEqual(120_000);
    expect(harness.deps.appendFailureNotice).not.toHaveBeenCalled();
    expect(harness.deps.notifySender).not.toHaveBeenCalled();
  });

  it("gives up an endless outage inside its window and cap, and tells the sender once", async () => {
    const attemptsAt: number[] = [];
    const harness = createHarness(
      vi.fn(async () => {
        attemptsAt.push(harness.clock);
        throw outageError("overloaded");
      }),
    );
    const { deliveryId } = harness.service.deliver(teammateMessage("tc-endless"));

    await runToEnd(harness, deliveryId);

    expect(harness.service.deliveryStatus({ sessionKey: SESSION, idempotencyKey: "tc-endless" }).status).toBe(
      "dropped",
    );
    expect(attemptsAt.length).toBeLessThanOrEqual(OUTAGE_MAX_ATTEMPTS);
    expect(attemptsAt.at(-1)).toBe(T0 + OUTAGE_RETRY_WINDOW_MS);
    // Bounded, never a flood: no two attempts closer than the first backoff step.
    for (let i = 1; i < attemptsAt.length; i++) {
      expect(attemptsAt[i] - attemptsAt[i - 1]).toBeGreaterThanOrEqual(5_000);
    }
    expect(harness.deps.notifySender).toHaveBeenCalledOnce();
    expect(harness.deps.notifySender).toHaveBeenCalledWith(
      expect.objectContaining<Partial<QueuedSessionInput>>({ deliveryId }),
      attemptsAt.length,
    );
    expect(harness.deps.appendFailureNotice).toHaveBeenCalledOnce();
  });

  it("stops at the cap of 12 even when the window would allow more", async () => {
    let attempts = 0;
    const harness = createHarness(
      vi.fn(async () => {
        attempts++;
        throw outageError();
      }),
    );
    // A schedule of 1 s steps would fit 600 tries in the window; the cap ends it.
    harness.service.stop();
    const capped = createSessionInputDeliveryService({ ...harness.deps, outageRetry: { delayMs: () => 1_000 } });
    capped.start();
    const { deliveryId } = capped.deliver(teammateMessage("tc-cap"));
    for (let step = 0; step < 30 && harness.store.get(deliveryId); step++) {
      await capped.drainNow();
      await capped.waitForIdle();
      const row = harness.store.get(deliveryId);
      if (row) {
        harness.clock = row.availableAt;
      }
    }
    capped.stop();
    expect(harness.store.get(deliveryId)).toBeUndefined();
    expect(attempts).toBe(OUTAGE_MAX_ATTEMPTS);
  });

  it("keeps three quick attempts for a failure that is not an outage", async () => {
    const harness = createHarness(
      vi.fn(async () => {
        throw new SessionInputTurnFailedError("the provider refused this conversation", "format");
      }),
    );
    const { deliveryId } = harness.service.deliver(teammateMessage("tc-format"));
    const gaps = await runToEnd(harness, deliveryId);
    expect(gaps).toEqual([1, 1]);
    expect(harness.deps.runTurn).toHaveBeenCalledTimes(3);
    expect(harness.deps.notifySender).toHaveBeenCalledOnce();
  });

  it("runs an operator's attachment message within seconds of recovery, after the retrying head, in order", async () => {
    let modelsBack = false;
    const ran: string[] = [];
    const harness = createHarness(
      vi.fn(async (item: QueuedSessionInput) => {
        if (!modelsBack) {
          throw outageError();
        }
        ran.push(item.idempotencyKey);
      }),
    );
    const head = harness.service.deliver(teammateMessage("tc-head"));
    // Two failures: the head now waits 15 s.
    await harness.drain();
    harness.clock = harness.store.get(head.deliveryId)!.availableAt;
    await harness.drain();
    const waitingUntil = harness.store.get(head.deliveryId)!.availableAt;
    expect(waitingUntil - harness.clock).toBe(15_000);

    // The models come back; two seconds later the operator sends a voice note through the queue.
    modelsBack = true;
    harness.clock += 2_000;
    harness.service.deliver({
      sessionKey: SESSION,
      idempotencyKey: "operator-voice-note",
      input: {
        kind: "user",
        text: "listen to this",
        attachments: [
          {
            workspaceId: "ws-1",
            path: "voice/note.webm",
            fileName: "note.webm",
            mimeType: "audio/webm",
            size: 1_024,
            origin: "voice-recorder",
          },
        ],
      },
    });
    await harness.drain();
    await harness.drain();

    // No clock moved: both ran now, the head first.
    expect(harness.clock).toBeLessThan(waitingUntil);
    expect(ran).toEqual(["tc-head", "operator-voice-note"]);
  });

  it("spends one early attempt for a burst of arrivals, not one each", async () => {
    const harness = createHarness(
      vi.fn(async () => {
        throw outageError();
      }),
    );
    const head = harness.service.deliver(teammateMessage("tc-burst-head"));
    await harness.drain();
    expect(harness.store.get(head.deliveryId)!.attempts).toBe(1);

    for (const key of ["b-1", "b-2", "b-3", "b-4"]) {
      harness.service.deliver(teammateMessage(key));
      await harness.drain();
    }
    // One pulled-forward try in the burst: attempts 1 -> 2, and nothing behind the head ran.
    expect(harness.store.get(head.deliveryId)!.attempts).toBe(2);
    expect(harness.deps.runTurn).toHaveBeenCalledTimes(2);

    const info = vi.mocked(harness.deps.logger.info) as unknown as { mock: { calls: string[][] } };
    const pulls = info.mock.calls.filter(([line]) => line.startsWith("evt=session-input-outage-pull-forward"));
    expect(pulls).toHaveLength(1);
    expect(pulls[0][0]).toContain("pulled=true");
  });

  it("holds an unpersisted input until cooldownResetAt instead of dead-lettering at the 10-minute outage cap (T-1210)", async () => {
    const resetAt = T0 + 88 * 60_000; // 1h28m
    let attempts = 0;
    const harness = createHarness(
      vi.fn(async () => {
        attempts += 1;
        if (harness.clock < resetAt) {
          throw new SessionInputTurnFailedError("All credentials cooling down", "rate_limit", resetAt);
        }
      }),
    );
    const { deliveryId } = harness.service.deliver(teammateMessage("tc-cooldown-wait"));
    await harness.drain();

    const row = harness.store.get(deliveryId);
    expect(row).toBeDefined();
    expect(row!.attempts).toBe(1);
    expect(row!.availableAt).toBe(resetAt + 1_000);
    expect(harness.deps.appendFailureNotice).not.toHaveBeenCalled();
    expect(harness.deps.notifySender).not.toHaveBeenCalled();

    // Advance to the reset retry time: succeeds on attempt 2.
    harness.clock = row!.availableAt;
    await harness.drain();
    expect(attempts).toBe(2);
    expect(harness.service.deliveryStatus({ sessionKey: SESSION, idempotencyKey: "tc-cooldown-wait" }).status).toBe(
      "processed",
    );
  });
});
