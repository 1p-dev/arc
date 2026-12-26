// Cooldown-wait queue bypass, outsider FIFO boundary, and single-shot failure
// when an operator message bypasses a parked cooldown head onto a still-cooled account.

import { afterEach, describe, expect, it, vi } from "vitest";
import { A2A_HOSTED_OWNER_PROVENANCE } from "../../gateway/session-input-runtime.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb, PLAYER_ONE_DB_SCHEMA_VERSION } from "../../player-one-db/schema.js";
import { SessionInputTurnFailedError } from "./outage-retry.js";
import { createSessionInputDeliveryService } from "./service.js";
import { createSessionInputQueueStore } from "./store.js";
import type { QueuedSessionInput } from "./types.js";

type Deps = Parameters<typeof createSessionInputDeliveryService>[0];

const T0 = Date.parse("2026-12-19T12:06:30.000Z");
const RETRY_AT = Date.parse("2026-12-19T15:03:38.000Z");
const SESSION = "agent:manager:subagent:a2a-planner";

type Harness = {
  db: InstanceType<ReturnType<typeof requireNodeSqlite>["DatabaseSync"]>;
  store: ReturnType<typeof createSessionInputQueueStore>;
  deps: Deps;
  service: ReturnType<typeof createSessionInputDeliveryService>;
  clock: number;
  drain: () => Promise<void>;
};

const harnesses: Harness[] = [];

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
    retryDelayMs: () => 1,
  };
  const service = createSessionInputDeliveryService(deps);
  service.start();
  const harness: Harness = {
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

afterEach(() => {
  for (const harness of harnesses.splice(0)) {
    harness.service.stop();
    harness.db.close();
  }
});

function workerOverloadNudge(idempotencyKey = "worker-overload:nudge-1") {
  return {
    sessionKey: SESSION,
    idempotencyKey,
    steerMode: "defer" as const,
    input: {
      kind: "system" as const,
      type: "worker-overload" as const,
      text: "Worker session has accumulated many tasks.",
    },
  };
}

function cooldownFailure(): SessionInputTurnFailedError {
  return new SessionInputTurnFailedError("Configured models hit their usage limits", "rate_limit", RETRY_AT);
}

describe("session input cooldown wait", () => {
  it("runs an owner message immediately past a parked cooldown-wait head item instead of waiting for retryAt", async () => {
    const ran: string[] = [];
    const harness = createHarness(
      vi.fn(async (item: QueuedSessionInput) => {
        ran.push(item.idempotencyKey);
        if (item.idempotencyKey === "worker-overload:nudge-1" && harness.clock < RETRY_AT) {
          throw cooldownFailure();
        }
      }),
    );

    const parked = harness.service.deliver(workerOverloadNudge());
    await harness.drain();
    expect(ran).toEqual(["worker-overload:nudge-1"]);
    expect(harness.store.get(parked.deliveryId)?.availableAt).toBe(RETRY_AT + 1_000);

    // Owner sends a message via composer queue while the head nudge is parked until RETRY_AT.
    harness.clock = T0 + 60_000;
    const ownerQueued = harness.service.enqueueComposerMessage({
      delivery: {
        sessionKey: SESSION,
        idempotencyKey: "owner-msg-1",
        input: { kind: "user", text: "Continue with the plan" },
      },
      displayText: "Continue with the plan",
      steerMode: "defer",
      composerAuthor: { ownerAuthority: true },
      steerProvenance: {
        kind: "external_user",
        sourceChannel: "webchat",
        origin: "operator",
      },
    });
    expect(ownerQueued.status).toBe("queued");

    await harness.drain();

    expect(ran).toEqual(["worker-overload:nudge-1", "owner-msg-1"]);
    // The parked system nudge stays parked until RETRY_AT while the owner's message already completed.
    expect(harness.store.get(ownerQueued.deliveryId)).toBeUndefined();
    expect(harness.store.get(parked.deliveryId)?.availableAt).toBe(RETRY_AT + 1_000);
  });

  it("keeps an outsider external_user message parked in FIFO behind the cooldown-wait head while an owner message bypasses", async () => {
    const ran: string[] = [];
    const harness = createHarness(
      vi.fn(async (item: QueuedSessionInput) => {
        ran.push(item.idempotencyKey);
        if (item.idempotencyKey === "worker-overload:nudge-1" && harness.clock < RETRY_AT) {
          throw cooldownFailure();
        }
      }),
    );

    const parked = harness.service.deliver(workerOverloadNudge());
    await harness.drain();
    expect(ran).toEqual(["worker-overload:nudge-1"]);

    // An outside contact's message is also `external_user`, with no owner flag/origin.
    harness.clock = T0 + 30_000;
    const outsider = harness.service.deliver({
      sessionKey: SESSION,
      idempotencyKey: "outsider-msg-1",
      steerMode: "defer",
      input: {
        kind: "user",
        text: "Hello from an external contact",
        inputProvenance: {
          kind: "external_user",
          sourceChannel: "telegram",
          origin: "direct",
        },
      },
    });
    await harness.drain();
    expect(ran).toEqual(["worker-overload:nudge-1"]);
    expect(harness.store.get(outsider.deliveryId)).toBeDefined();

    // An owner-flagged message bypasses both the parked head and the queued outsider.
    harness.clock = T0 + 60_000;
    const owner = harness.service.deliverWithOwnerTurnAuthorization({
      sessionKey: SESSION,
      idempotencyKey: "owner-hosted-msg-1",
      steerMode: "defer",
      input: {
        kind: "user",
        text: "Owner check-in",
        inputProvenance: A2A_HOSTED_OWNER_PROVENANCE,
      },
    });
    await harness.drain();

    expect(ran).toEqual(["worker-overload:nudge-1", "owner-hosted-msg-1"]);
    expect(harness.store.get(owner.deliveryId)).toBeUndefined();
    expect(harness.store.get(outsider.deliveryId)).toBeDefined();
    expect(harness.store.get(parked.deliveryId)).toBeDefined();

    // Once the reset arrives, the parked head and the outsider message drain in FIFO order.
    harness.clock = RETRY_AT + 1_000;
    await harness.drain();
    expect(ran).toEqual(["worker-overload:nudge-1", "owner-hosted-msg-1", "worker-overload:nudge-1", "outsider-msg-1"]);
  });

  it("keeps a user row with inputProvenance.origin='operator' but no server owner authorization parked in FIFO", async () => {
    const ran: string[] = [];
    const harness = createHarness(
      vi.fn(async (item: QueuedSessionInput) => {
        ran.push(item.idempotencyKey);
        if (item.idempotencyKey === "worker-overload:nudge-1" && harness.clock < RETRY_AT) {
          throw cooldownFailure();
        }
      }),
    );

    const parked = harness.service.deliver(workerOverloadNudge());
    await harness.drain();
    expect(ran).toEqual(["worker-overload:nudge-1"]);

    // A user row carrying origin="operator" (e.g. a mislabeled harness reply)
    // without server-set ownerTurnAuthorized or owner composerAuthor must NOT jump the park.
    harness.clock = T0 + 30_000;
    const spoofed = harness.service.deliver({
      sessionKey: SESSION,
      idempotencyKey: "coder-reply-origin-only-1",
      steerMode: "defer",
      input: {
        kind: "user",
        text: "Reply carrying origin operator without owner authorization",
        inputProvenance: {
          kind: "external_user",
          origin: "operator",
        },
      },
    });
    await harness.drain();

    expect(ran).toEqual(["worker-overload:nudge-1"]);
    expect(harness.store.get(spoofed.deliveryId)).toBeDefined();
    expect(harness.store.get(parked.deliveryId)).toBeDefined();
  });

  it("fails an owner message once visibly without retrying or silently parking when the account is still cooled", async () => {
    const ownerAttempts: number[] = [];
    const harness = createHarness(
      vi.fn(async (item: QueuedSessionInput) => {
        if (item.idempotencyKey === "owner-still-cooled-1") {
          ownerAttempts.push(harness.clock);
        }
        throw cooldownFailure();
      }),
    );

    const parked = harness.service.deliver(workerOverloadNudge());
    await harness.drain();
    expect(harness.store.get(parked.deliveryId)?.availableAt).toBe(RETRY_AT + 1_000);

    harness.clock = T0 + 60_000;
    const owner = harness.service.enqueueComposerMessage({
      delivery: {
        sessionKey: SESSION,
        idempotencyKey: "owner-still-cooled-1",
        input: { kind: "user", text: "Try running anyway" },
      },
      displayText: "Try running anyway",
      steerMode: "defer",
      composerAuthor: { ownerAuthority: true },
      steerProvenance: {
        kind: "external_user",
        sourceChannel: "webchat",
        origin: "operator",
      },
    });
    await harness.drain();

    // Ran exactly once, surfaced the failure visibly, and did not park itself for RETRY_AT.
    expect(owner.status).toBe("queued");
    expect(harness.store.get(owner.deliveryId)?.cooldownUntil).toBeUndefined();
    expect(ownerAttempts).toEqual([T0 + 60_000]);
    expect(harness.deps.appendFailureNotice).toHaveBeenCalledTimes(1);
    const snap = harness.service.getComposerQueueSnapshot(SESSION);
    expect(snap.paused).toBe(false);
    expect(snap.items[0]?.state).toBe("failed");
    expect(snap.items[0]?.deliveryIssue).toContain("usage limits");

    // Advancing time does not enter a retry loop for the failed owner message.
    harness.clock = T0 + 10 * 60_000;
    await harness.drain();
    expect(ownerAttempts).toEqual([T0 + 60_000]);
    // The earlier parked system nudge stays parked until RETRY_AT.
    expect(harness.store.get(parked.deliveryId)?.availableAt).toBe(RETRY_AT + 1_000);
  });

  it("keeps a non-composer owner-authorized message parked for reset instead of dropping it on cooldown failure", async () => {
    const attempts: number[] = [];
    const harness = createHarness(
      vi.fn(async () => {
        attempts.push(harness.clock);
        if (harness.clock < RETRY_AT) {
          throw cooldownFailure();
        }
      }),
    );

    const hostedOwner = harness.service.deliverWithOwnerTurnAuthorization({
      sessionKey: SESSION,
      idempotencyKey: "hosted-owner-waits-1",
      steerMode: "defer",
      input: {
        kind: "user",
        text: "Important owner message in a hosted chat",
        inputProvenance: A2A_HOSTED_OWNER_PROVENANCE,
      },
    });
    await harness.drain();

    // Must not drop the non-composer owner row or write a skipped failure notice.
    expect(attempts).toEqual([T0]);
    expect(harness.deps.appendFailureNotice).not.toHaveBeenCalled();
    expect(harness.store.get(hostedOwner.deliveryId)?.availableAt).toBe(RETRY_AT + 1_000);
    expect(harness.store.get(hostedOwner.deliveryId)?.cooldownUntil).toBe(RETRY_AT + 1_000);

    // Once the reset arrives, the message delivers normally.
    harness.clock = RETRY_AT + 1_000;
    await harness.drain();
    expect(attempts).toEqual([T0, RETRY_AT + 1_000]);
    expect(harness.store.get(hostedOwner.deliveryId)).toBeUndefined();
  });

  it("claimExpiredLeases respects a future cooldown_until on a stale-lease row", () => {
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    try {
      migratePlayerOneDb(db);
      const store = createSessionInputQueueStore(db);
      const enqueued = store.enqueue(workerOverloadNudge("stale-lease-cooldown-1"), { now: T0 });
      db.prepare(
        `UPDATE session_input_queue
            SET lease_owner = 'crashed-owner',
                lease_expires_at = ?,
                available_at = ?,
                cooldown_until = ?
          WHERE delivery_id = ?`,
      ).run(T0 - 1_000, RETRY_AT, RETRY_AT, enqueued.deliveryId);

      // Still before cooldown_until: must not be reclaimed prematurely.
      expect(store.claimExpiredLeases({ owner: "fresh-owner", now: T0, leaseMs: 1_000, limit: 10 })).toEqual([]);

      // Once cooldown_until passes, the expired lease can be reclaimed.
      const reclaimed = store.claimExpiredLeases({ owner: "fresh-owner", now: RETRY_AT, leaseMs: 1_000, limit: 10 });
      expect(reclaimed.map((row) => row.deliveryId)).toEqual([enqueued.deliveryId]);
    } finally {
      db.close();
    }
  });

  it("migrates the nullable cooldown_until column idempotently", () => {
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    try {
      migratePlayerOneDb(db);
      migratePlayerOneDb(db);
      const columns = db.prepare("PRAGMA table_info(session_input_queue)").all() as Array<{
        name: string;
        notnull: number;
      }>;
      const col = columns.find((entry) => entry.name === "cooldown_until");
      expect(col).toBeDefined();
      expect(col?.notnull).toBe(0);
      const version = db.prepare("SELECT value FROM player_one_meta WHERE key = 'schema_version'").get() as
        | { value: string }
        | undefined;
      expect(Number(version?.value)).toBe(PLAYER_ONE_DB_SCHEMA_VERSION);
    } finally {
      db.close();
    }
  });
});
