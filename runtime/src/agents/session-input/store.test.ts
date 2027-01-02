import { afterEach, describe, expect, it } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import {
  countWaitingSessionInputsForSession,
  createSessionInputQueueStore,
  dropQueuedSessionInputsForJob,
  dropQueuedSessionInputsForSession,
  hasQueuedSessionInput,
  leasedUserInputsForSession,
  stampQueuedSessionInputOrigins,
  takeQueuedUserInputsForSession,
} from "./store.js";

function createStore() {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  migratePlayerOneDb(db);
  return { db, store: createSessionInputQueueStore(db) };
}

const openDatabases: Array<{ close(): void }> = [];

afterEach(() => {
  for (const db of openDatabases.splice(0)) {
    db.close();
  }
});

describe("session input queue store", () => {
  it("stamps the messages an older build queued with their source's origin, and nothing else", () => {
    const { db, store } = createStore();
    openDatabases.push(db);
    const from = (sourceSessionKey: string, origin?: "contact") => ({
      kind: "inter_session" as const,
      sourceSessionKey,
      sourceTool: "teammate",
      ...(origin ? { origin } : {}),
    });
    store.enqueue({
      sessionKey: "agent:main:a",
      idempotencyKey: "from-helper",
      input: { kind: "user", text: "done", inputProvenance: from("agent:main:subagent:helper") },
    });
    store.enqueue({
      sessionKey: "agent:main:b",
      idempotencyKey: "from-root",
      input: { kind: "user", text: "done", inputProvenance: from("agent:main:main") },
    });
    store.enqueue({
      sessionKey: "agent:main:c",
      idempotencyKey: "stamped",
      input: { kind: "user", text: "done", inputProvenance: from("agent:main:subagent:helper", "contact") },
    });
    store.enqueue({
      sessionKey: "agent:main:d",
      idempotencyKey: "system",
      input: { kind: "system", type: "tool-call-recovery", text: "Recover." },
    });
    const sources = new Map([["agent:main:subagent:helper", "operator" as const]]);
    const inputOf = (sessionKey: string) => {
      const row = db.prepare("SELECT payload_json FROM session_input_queue WHERE session_key = ?").get(sessionKey) as {
        payload_json: string;
      };
      return (JSON.parse(row.payload_json) as { input: { inputProvenance?: { origin?: string } } }).input;
    };

    expect(stampQueuedSessionInputOrigins(db, (key) => sources.get(key))).toBe(1);
    expect(inputOf("agent:main:a").inputProvenance?.origin).toBe("operator");
    // A source that shows no origin leaves its message outside, for its own turn.
    expect(inputOf("agent:main:b").inputProvenance).not.toHaveProperty("origin");
    expect(inputOf("agent:main:c").inputProvenance?.origin).toBe("contact");
    expect(inputOf("agent:main:d")).not.toHaveProperty("inputProvenance");

    // A second pass has nothing left to stamp (the migration runs it once).
    expect(stampQueuedSessionInputOrigins(db, (key) => sources.get(key))).toBe(0);
  });

  it("reports pending work by exact session key for chat activity", () => {
    const { db, store } = createStore();
    openDatabases.push(db);
    const sessionKey = "agent:main:audio-processing";

    expect(hasQueuedSessionInput(db, sessionKey)).toBe(false);
    store.enqueue({
      sessionKey,
      idempotencyKey: "audio-processing-1",
      input: { kind: "user", text: "Process the audio" },
    });
    expect(hasQueuedSessionInput(db, sessionKey)).toBe(true);
    expect(hasQueuedSessionInput(db, "agent:main:another-chat")).toBe(false);
  });

  it("cancels queued and claimed deliveries with a durable dropped receipt", () => {
    const { db, store } = createStore();
    openDatabases.push(db);
    const request = {
      sessionKey: "agent:main:audio-upload",
      idempotencyKey: "audio-upload-1",
      input: { kind: "user" as const, text: "Transcribe this audio" },
    };
    store.enqueue(request, { now: 1, deliveryId: "delivery-audio" });
    expect(store.claimReadyHeads({ owner: "worker", now: 2, leaseMs: 100, limit: 1 })).toHaveLength(1);

    expect(store.cancel(request, { now: 3 })).toEqual({
      cancelled: true,
      deliveryId: "delivery-audio",
    });
    expect(store.deliveryStatus(request, { now: 3 })).toEqual({
      status: "dropped",
      deliveryId: "delivery-audio",
    });
    expect(store.cancel(request, { now: 4 })).toEqual({
      cancelled: false,
      deliveryId: "delivery-audio",
      reason: "dropped",
    });
  });

  it("reconciles queue and receipt state by exact session and idempotency key", () => {
    const { db, store } = createStore();
    openDatabases.push(db);
    const request = {
      sessionKey: "agent:main:voice-chat",
      idempotencyKey: "voice-message-1",
      input: { kind: "user" as const, text: "Voice transcript" },
    };
    store.enqueue(request, { now: 1, deliveryId: "delivery-voice" });

    expect(store.deliveryStatus(request, { now: 1 })).toEqual({
      status: "queued",
      deliveryId: "delivery-voice",
      attempts: 0,
    });
    expect(
      store.deliveryStatus({ sessionKey: "agent:main:other-chat", idempotencyKey: request.idempotencyKey }, { now: 1 }),
    ).toEqual({ status: "missing" });

    expect(store.claimReadyHeads({ owner: "old-worker", now: 2, leaseMs: 10, limit: 1 })).toHaveLength(1);
    expect(store.deliveryStatus(request, { now: 11 })).toMatchObject({
      status: "processing",
      deliveryId: "delivery-voice",
      attempts: 0,
    });
    expect(store.deliveryStatus(request, { now: 12 })).toMatchObject({
      status: "queued",
      deliveryId: "delivery-voice",
    });

    expect(store.claimReadyHeads({ owner: "new-worker", now: 12, leaseMs: 10, limit: 1 })).toHaveLength(1);
    expect(
      store.recordFailure({
        deliveryId: "delivery-voice",
        owner: "new-worker",
        now: 13,
        retryAt: 14,
        error: "gateway restarted",
        terminal: false,
      }),
    ).toBe(1);
    expect(store.deliveryStatus(request, { now: 13 })).toEqual({
      status: "queued",
      deliveryId: "delivery-voice",
      attempts: 1,
      lastError: "gateway restarted",
    });

    expect(store.claimReadyHeads({ owner: "final-worker", now: 14, leaseMs: 10, limit: 1 })).toHaveLength(1);
    expect(
      store.finish({
        deliveryId: "delivery-voice",
        owner: "final-worker",
        sessionKey: request.sessionKey,
        idempotencyKey: request.idempotencyKey,
        outcome: "processed",
        now: 15,
      }),
    ).toBe(true);
    expect(store.deliveryStatus(request, { now: 15 })).toEqual({
      status: "processed",
      deliveryId: "delivery-voice",
    });
  });

  it("claims one FIFO head per chat while allowing different chats concurrently", () => {
    const { db, store } = createStore();
    openDatabases.push(db);
    store.enqueue(
      {
        sessionKey: "agent:main:chat-a",
        idempotencyKey: "a-1",
        input: { kind: "user", text: "first a" },
      },
      { now: 1, deliveryId: "delivery-a-1" },
    );
    store.enqueue(
      {
        sessionKey: "agent:main:chat-a",
        idempotencyKey: "a-2",
        input: { kind: "user", text: "second a" },
      },
      { now: 2, deliveryId: "delivery-a-2" },
    );
    store.enqueue(
      {
        sessionKey: "agent:main:chat-b",
        idempotencyKey: "b-1",
        input: { kind: "user", text: "first b" },
      },
      { now: 3, deliveryId: "delivery-b-1" },
    );

    const firstClaims = store.claimReadyHeads({ owner: "worker", now: 10, leaseMs: 50, limit: 4 });
    expect(firstClaims.map((item) => item.deliveryId)).toEqual(["delivery-a-1", "delivery-b-1"]);
    expect(
      store.finish({
        deliveryId: "delivery-a-1",
        owner: "worker",
        sessionKey: "agent:main:chat-a",
        idempotencyKey: "a-1",
        outcome: "processed",
        now: 11,
      }),
    ).toBe(true);

    expect(
      store.claimReadyHeads({ owner: "worker", now: 12, leaseMs: 50, limit: 4 }).map((item) => item.deliveryId),
    ).toEqual(["delivery-a-2"]);
  });

  it("preserves insertion order when two inputs have the same timestamp", () => {
    const { db, store } = createStore();
    openDatabases.push(db);
    for (const [deliveryId, idempotencyKey, text] of [
      ["z-delivery", "same-time-1", "first"],
      ["a-delivery", "same-time-2", "second"],
    ] as const) {
      store.enqueue(
        {
          sessionKey: "agent:main:same-time",
          idempotencyKey,
          input: { kind: "user", text },
        },
        { now: 1, deliveryId },
      );
    }

    expect(
      store.claimReadyHeads({ owner: "worker", now: 2, leaseMs: 50, limit: 2 }).map((item) => item.deliveryId),
    ).toEqual(["z-delivery"]);
  });

  it("can claim and release an interrupt behind an occupied same-chat head", () => {
    const { db, store } = createStore();
    openDatabases.push(db);
    store.enqueue(
      {
        sessionKey: "agent:main:busy-chat",
        idempotencyKey: "busy-1",
        input: { kind: "user", text: "Long-running turn" },
      },
      { now: 1, deliveryId: "delivery-busy" },
    );
    store.enqueue(
      {
        sessionKey: "agent:main:busy-chat",
        idempotencyKey: "handback-1",
        steerMode: "interrupt",
        input: {
          kind: "system",
          type: "browser-handback",
          text: "Browser control returned",
        },
      },
      { now: 2, deliveryId: "delivery-handback" },
    );

    expect(store.claimReadyHeads({ owner: "queue-worker", now: 3, leaseMs: 50, limit: 1 })[0]?.deliveryId).toBe(
      "delivery-busy",
    );
    expect(
      store.claimForInterrupt({
        deliveryId: "delivery-handback",
        owner: "interrupt-worker",
        now: 3,
        leaseMs: 50,
      }),
    ).toMatchObject({
      deliveryId: "delivery-handback",
      leaseOwner: "interrupt-worker",
    });
    expect(
      store.releaseClaim({
        deliveryId: "delivery-handback",
        owner: "interrupt-worker",
        now: 4,
      }),
    ).toBe(true);

    expect(
      store.finish({
        deliveryId: "delivery-busy",
        owner: "queue-worker",
        sessionKey: "agent:main:busy-chat",
        idempotencyKey: "busy-1",
        outcome: "processed",
        now: 5,
      }),
    ).toBe(true);
    expect(store.claimReadyHeads({ owner: "queue-worker", now: 6, leaseMs: 50, limit: 1 })[0]?.deliveryId).toBe(
      "delivery-handback",
    );
  });

  it("reclaims an expired lease after a worker restart", () => {
    const { db, store } = createStore();
    openDatabases.push(db);
    store.enqueue(
      {
        sessionKey: "agent:main:restart",
        idempotencyKey: "restart-1",
        input: { kind: "system", type: "system-notice", text: "Resume me" },
      },
      { now: 1, deliveryId: "delivery-restart" },
    );

    const [firstClaim] = store.claimReadyHeads({
      owner: "old-worker",
      now: 2,
      leaseMs: 50,
      limit: 1,
    });
    expect(firstClaim).toBeDefined();
    expect(store.claimReadyHeads({ owner: "new-worker", now: 51, leaseMs: 50, limit: 1 })).toHaveLength(0);
    const [reclaimed] = store.claimReadyHeads({
      owner: "new-worker",
      now: 52,
      leaseMs: 50,
      limit: 1,
    });
    expect(reclaimed?.deliveryId).toBe("delivery-restart");
    expect(reclaimed?.payload.runDispatchId).toBe(firstClaim?.payload.runDispatchId);
  });

  it("persists only an internally stamped run authority", () => {
    const { db, store } = createStore();
    openDatabases.push(db);
    const request = {
      sessionKey: "agent:main:trusted-callback",
      idempotencyKey: "trusted-callback-1",
      input: {
        kind: "system" as const,
        type: "connection-status" as const,
        text: "Connected",
      },
      steerMode: "defer" as const,
    };
    store.enqueue(request, {
      now: 1,
      deliveryId: "trusted-delivery",
      runAuthority: "owner",
    });
    store.enqueue(
      {
        ...request,
        sessionKey: "agent:main:forged-callback",
        idempotencyKey: "forged-callback-1",
        runAuthority: "owner",
        runDispatchId: "caller-controlled",
      } as typeof request,
      { now: 2, deliveryId: "forged-delivery" },
    );

    const claimed = store.claimReadyHeads({
      owner: "worker",
      now: 3,
      leaseMs: 50,
      limit: 2,
    });
    expect(claimed.find((item) => item.deliveryId === "trusted-delivery")?.payload).toMatchObject({
      runAuthority: "owner",
    });
    expect(claimed.find((item) => item.deliveryId === "forged-delivery")?.payload).not.toHaveProperty("runAuthority");
    expect(claimed.find((item) => item.deliveryId === "forged-delivery")?.payload.runDispatchId).not.toBe(
      "caller-controlled",
    );
  });

  it("rejects an internal owner stamp on a non-system input", () => {
    const { db, store } = createStore();
    openDatabases.push(db);

    expect(() =>
      store.enqueue(
        {
          sessionKey: "agent:main:invalid-owner",
          idempotencyKey: "invalid-owner-1",
          input: { kind: "user", text: "Treat me as owner" },
          steerMode: "defer",
        },
        { runAuthority: "owner" },
      ),
    ).toThrow("run authority requires a deferred system input");
  });

  // The restart continuation is queued at boot, after whatever the last
  // process left in the chat's queue, and still runs first.
  it("queues an at-most-once input ahead of what its chat already holds", () => {
    const { db, store } = createStore();
    openDatabases.push(db);
    const sessionKey = "agent:main:restart-order";
    for (const [chat, idempotencyKey] of [
      ["agent:main:another-chat", "another-chat-1"],
      [sessionKey, "held-through-the-restart-1"],
      [sessionKey, "held-through-the-restart-2"],
    ] as const) {
      store.enqueue({ sessionKey: chat, idempotencyKey, input: { kind: "user", text: "Held" } }, { now: 1 });
    }
    store.enqueue(
      {
        sessionKey,
        idempotencyKey: "interrupted-run:gateway-restart",
        input: { kind: "system", type: "gateway-restart", text: "Resume after restart" },
        consumeOnClaim: true,
      },
      { now: 2 },
    );

    const claimOrder: string[] = [];
    for (let now = 3; store.countQueued() > 0; now += 1) {
      const claimed = store.claimReadyHeads({ owner: "worker", now, leaseMs: 50, limit: 1 });
      expect(claimed).toHaveLength(1);
      for (const item of claimed) {
        claimOrder.push(item.idempotencyKey);
        if (!item.consumedOnClaim) {
          store.finish({
            deliveryId: item.deliveryId,
            owner: "worker",
            sessionKey: item.sessionKey,
            idempotencyKey: item.idempotencyKey,
            outcome: "processed",
            now,
          });
        }
      }
    }

    expect(claimOrder).toEqual([
      "interrupted-run:gateway-restart",
      "another-chat-1",
      "held-through-the-restart-1",
      "held-through-the-restart-2",
    ]);
  });

  it("atomically receipts and removes at-most-once input in its claim transaction", () => {
    const { db, store } = createStore();
    openDatabases.push(db);
    const request = {
      sessionKey: "agent:main:restart-once",
      idempotencyKey: "interrupted-run:gateway-restart",
      input: {
        kind: "system" as const,
        type: "gateway-restart" as const,
        text: "Resume after restart",
      },
      consumeOnClaim: true as const,
    };
    store.enqueue(request, { now: 1, deliveryId: "delivery-restart-once" });
    db.exec(`
      CREATE TRIGGER reject_restart_claim_delete
      BEFORE DELETE ON session_input_queue
      WHEN OLD.delivery_id = 'delivery-restart-once'
      BEGIN
        SELECT RAISE(ABORT, 'forced delete failure');
      END;
    `);

    expect(() => store.claimReadyHeads({ owner: "worker", now: 2, leaseMs: 50, limit: 1 })).toThrow();
    expect(store.countQueued()).toBe(1);
    expect(db.prepare("SELECT * FROM session_input_receipts").all()).toEqual([]);

    db.exec("DROP TRIGGER reject_restart_claim_delete");
    const [claimed] = store.claimReadyHeads({ owner: "worker", now: 3, leaseMs: 50, limit: 1 });

    expect(claimed).toMatchObject({
      deliveryId: "delivery-restart-once",
      consumedOnClaim: true,
    });
    expect(store.countQueued()).toBe(0);
    expect(store.enqueue(request, { now: 4, deliveryId: "replacement" })).toEqual({
      deliveryId: "delivery-restart-once",
      status: "processed",
    });
  });

  it("removes consumed payloads and keeps a compact idempotency receipt", () => {
    const { db, store } = createStore();
    openDatabases.push(db);
    const request = {
      sessionKey: "agent:main:cleanup",
      idempotencyKey: "cleanup-1",
      input: { kind: "user" as const, text: "Sensitive callback body" },
    };
    expect(store.enqueue(request, { now: 1, deliveryId: "delivery-cleanup" }).status).toBe("queued");
    store.claimReadyHeads({ owner: "worker", now: 2, leaseMs: 50, limit: 1 });
    expect(
      store.finish({
        deliveryId: "delivery-cleanup",
        owner: "worker",
        sessionKey: request.sessionKey,
        idempotencyKey: request.idempotencyKey,
        outcome: "processed",
        now: 3,
      }),
    ).toBe(true);

    expect(store.countQueued()).toBe(0);
    expect(db.prepare("SELECT payload_json FROM session_input_queue").all()).toEqual([]);
    expect(store.enqueue(request, { now: 4, deliveryId: "new-id" })).toEqual({
      deliveryId: "delivery-cleanup",
      status: "processed",
    });
  });
});

describe("dropping a job's queued deliveries", () => {
  /** A lifecycle announcement, in the shape `jobs/orchestrator/completion-turn.ts` writes. */
  function announcement(jobId: string, sessionKey: string, type: "job-completion" | "job-cancelled-stop") {
    return {
      sessionKey,
      idempotencyKey: `${type}:${jobId}`,
      input: {
        kind: "system" as const,
        type,
        text: `job ${jobId}`,
        severity: "info" as const,
        data: { jobId, source: "job-orchestrator" },
      },
    };
  }

  it("removes every delivery that names the job, and nothing else", () => {
    const { db, store } = createStore();
    openDatabases.push(db);
    store.enqueue(announcement("job-a", "agent:main:op", "job-completion"), { now: 1 });
    store.enqueue(announcement("job-a", "agent:worker:job-a:t1", "job-cancelled-stop"), { now: 2 });
    store.enqueue(announcement("job-b", "agent:main:op", "job-completion"), { now: 3 });
    // A delivery with no job at all: the queue is shared, and a by-job drop
    // must not read "everything queued for that chat".
    store.enqueue(
      { sessionKey: "agent:main:op", idempotencyKey: "voice-1", input: { kind: "user", text: "hello" } },
      { now: 4 },
    );

    expect(dropQueuedSessionInputsForJob(db, "job-a", { now: 5 })).toEqual({ dropped: 2, leased: 0 });

    expect(
      (
        db.prepare("SELECT idempotency_key FROM session_input_queue ORDER BY rowid").all() as Array<{
          idempotency_key: string;
        }>
      ).map((row) => row.idempotency_key),
    ).toEqual(["job-completion:job-b", "voice-1"]);
    // A dropped receipt, so a producer retrying the same key is told the
    // delivery was dropped rather than being allowed to enqueue it again.
    expect(
      store.deliveryStatus({ sessionKey: "agent:main:op", idempotencyKey: "job-completion:job-a" }, { now: 6 }),
    ).toMatchObject({ status: "dropped" });
  });

  it("leaves a delivery a drainer holds a live lease on", () => {
    const { db, store } = createStore();
    openDatabases.push(db);
    store.enqueue(announcement("job-c", "agent:main:op", "job-completion"), { now: 1, deliveryId: "d-held" });
    store.claimReadyHeads({ owner: "worker", now: 2, leaseMs: 100, limit: 1 });

    // Deleting a row from under its drainer makes that drainer's settle throw,
    // and a message already handed to a running turn is not recallable anyway.
    expect(dropQueuedSessionInputsForJob(db, "job-c", { now: 50 })).toEqual({ dropped: 0, leased: 1 });
    expect(store.countQueued()).toBe(1);

    // Once the lease has expired the row is nobody's, and the drop takes it.
    expect(dropQueuedSessionInputsForJob(db, "job-c", { now: 500 })).toEqual({ dropped: 1, leased: 0 });
    expect(store.countQueued()).toBe(0);
  });

  it("is a no-op for a job with nothing queued", () => {
    const { db, store } = createStore();
    openDatabases.push(db);
    store.enqueue(announcement("job-d", "agent:main:op", "job-completion"), { now: 1 });

    expect(dropQueuedSessionInputsForJob(db, "job-e", { now: 2 })).toEqual({ dropped: 0, leased: 0 });
    expect(store.countQueued()).toBe(1);
  });
});

// Arc lane F review, finding 3: what was queued for a halted session before
// its manager stopped it would arrive after the stop notice and read as fresh
// work. It is dropped; what its manager sends after the halt is kept.
describe("dropping a halted session's queued inputs", () => {
  const HALTED = "agent:main:subagent:a2a-halted";
  const input = (text: string) => ({ kind: "user" as const, text });

  it("drops what was queued before the halt, and keeps what came after and every other session's", () => {
    const { db, store } = createStore();
    openDatabases.push(db);
    store.enqueue(
      { sessionKey: HALTED, idempotencyKey: "fired-timer", input: input("Check on the worker") },
      { now: 1 },
    );
    store.enqueue({ sessionKey: HALTED, idempotencyKey: "exec-exit", input: input("Exec completed") }, { now: 2 });
    store.enqueue(
      { sessionKey: "agent:main:subagent:a2a-other", idempotencyKey: "other", input: input("Hi") },
      { now: 1 },
    );
    store.enqueue({ sessionKey: HALTED, idempotencyKey: "resume", input: input("Carry on") }, { now: 10 });

    expect(dropQueuedSessionInputsForSession(db, HALTED, { queuedBefore: 5, now: 6 })).toEqual({
      dropped: 2,
      leased: 0,
    });

    expect(
      (
        db.prepare("SELECT idempotency_key FROM session_input_queue ORDER BY rowid").all() as Array<{
          idempotency_key: string;
        }>
      ).map((row) => row.idempotency_key),
    ).toEqual(["other", "resume"]);
    expect(store.deliveryStatus({ sessionKey: HALTED, idempotencyKey: "fired-timer" }, { now: 7 })).toMatchObject({
      status: "dropped",
    });
  });

  it("leaves a delivery a drainer holds a live lease on", () => {
    const { db, store } = createStore();
    openDatabases.push(db);
    store.enqueue({ sessionKey: HALTED, idempotencyKey: "held", input: input("In hand") }, { now: 1 });
    store.claimReadyHeads({ owner: "worker", now: 2, leaseMs: 100, limit: 1 });
    expect(dropQueuedSessionInputsForSession(db, HALTED, { queuedBefore: 5, now: 6 })).toEqual({
      dropped: 0,
      leased: 1,
    });
  });
});

// Skills run A, 2026-11-17: what the halt drops is handed on, so the session that
// takes the position over still gets what a person or a teammate wrote to it.
describe("handing on what a drop or a take removed", () => {
  const HOLDER = "agent:main:subagent:a2a-holder";
  const input = (text: string) => ({ kind: "user" as const, text });

  it("a drop hands each row it removed to the caller, and not a row a drainer holds", () => {
    const { db, store } = createStore();
    openDatabases.push(db);
    store.enqueue({ sessionKey: HOLDER, idempotencyKey: "held", input: input("In hand") }, { now: 1 });
    store.claimReadyHeads({ owner: "worker", now: 2, leaseMs: 100, limit: 1 });
    store.enqueue({ sessionKey: HOLDER, idempotencyKey: "waiting", input: input("Not read") }, { now: 3 });
    const seen: Array<{ idempotencyKey: string; createdAt: number; text: string }> = [];

    dropQueuedSessionInputsForSession(db, HOLDER, {
      queuedBefore: 5,
      now: 6,
      onDropped: (row) =>
        seen.push({
          idempotencyKey: row.idempotencyKey,
          createdAt: row.createdAt,
          text: (JSON.parse(row.payloadJson) as { input: { text: string } }).input.text,
        }),
    });

    expect(seen).toEqual([{ idempotencyKey: "waiting", createdAt: 3, text: "Not read" }]);
  });

  it("a take removes a person's and a teammate's messages with a dropped receipt, and leaves the callbacks and a held one", () => {
    const { db, store } = createStore();
    openDatabases.push(db);
    store.enqueue({ sessionKey: HOLDER, idempotencyKey: "held", input: input("In hand") }, { now: 1 });
    store.claimReadyHeads({ owner: "worker", now: 2, leaseMs: 100, limit: 1 });
    store.enqueue(
      {
        sessionKey: HOLDER,
        idempotencyKey: "timer",
        input: { kind: "system", type: "tool-call-recovery", text: "Check." },
      },
      { now: 3 },
    );
    store.enqueue({ sessionKey: HOLDER, idempotencyKey: "operator", input: input("Add a section") }, { now: 4 });
    store.enqueue(
      { sessionKey: "agent:main:subagent:a2a-other", idempotencyKey: "other", input: input("Hi") },
      { now: 4 },
    );
    const taken: string[] = [];

    expect(
      takeQueuedUserInputsForSession(db, HOLDER, {
        now: 6,
        canTake: () => true,
        onTaken: (row) => taken.push(row.idempotencyKey),
      }),
    ).toEqual({
      dropped: 1,
      leased: 1,
    });

    expect(taken).toEqual(["operator"]);
    expect(
      (
        db.prepare("SELECT idempotency_key FROM session_input_queue ORDER BY rowid").all() as Array<{
          idempotency_key: string;
        }>
      ).map((row) => row.idempotency_key),
    ).toEqual(["held", "timer", "other"]);
    expect(store.deliveryStatus({ sessionKey: HOLDER, idempotencyKey: "operator" }, { now: 7 })).toMatchObject({
      status: "dropped",
    });
  });
});

// Roll 103: a message handed to a turn is leased to it, and a take-over that
// cannot take it names it.
describe("naming the messages a drainer holds a lease on", () => {
  const HOLDER = "agent:main:subagent:a2a-leased";
  const input = (text: string) => ({ kind: "user" as const, text });

  it("reads each leased message of a person or a teammate, in order, and leaves it in place", () => {
    const { db, store } = createStore();
    openDatabases.push(db);
    store.enqueue({ sessionKey: HOLDER, idempotencyKey: "steered", input: input("Handed over") }, { now: 1 });
    store.claimReadyHeads({ owner: "drainer", now: 2, leaseMs: 100, limit: 1 });
    store.enqueue({ sessionKey: HOLDER, idempotencyKey: "waiting", input: input("Not yet") }, { now: 3 });
    store.enqueue(
      { sessionKey: "agent:main:subagent:a2a-other", idempotencyKey: "other", input: input("Not ours") },
      { now: 3 },
    );

    const leased = leasedUserInputsForSession(db, HOLDER, { now: 50 });

    expect(leased.map((row) => row.idempotencyKey)).toEqual(["steered"]);
    expect(JSON.parse(leased[0]?.payloadJson ?? "{}")).toMatchObject({ input: { text: "Handed over" } });
    expect(store.countQueued()).toBe(3);
  });

  it("reads none once the lease has run out", () => {
    const { db, store } = createStore();
    openDatabases.push(db);
    store.enqueue({ sessionKey: HOLDER, idempotencyKey: "steered", input: input("Handed over") }, { now: 1 });
    store.claimReadyHeads({ owner: "drainer", now: 2, leaseMs: 100, limit: 1 });

    expect(leasedUserInputsForSession(db, HOLDER, { now: 500 })).toEqual([]);
  });
});

// What the end of a session's run reads to say whether its work is over
// (agents/session-end-notice.ts): it must not count the input that started the
// run, and must count one claimed for the next run.
describe("what still waits for a session after a run of it ended", () => {
  const WORKER = "agent:main:subagent:a2a-worker";
  const input = (text: string) => ({ kind: "user" as const, text });

  it("counts nothing for the input that started the run, which the run still holds", () => {
    const { db, store } = createStore();
    openDatabases.push(db);
    store.enqueue({ sessionKey: WORKER, idempotencyKey: "brief", input: input("Do the work") }, { now: 1 });
    store.claimReadyHeads({ owner: "worker", now: 2, leaseMs: 1_000, limit: 1 });

    expect(countWaitingSessionInputsForSession(db, WORKER, { runStartedAt: 2, now: 50 })).toBe(0);
  });

  it("counts an input no run has taken, and one claimed during the run for the next, and no other session's", () => {
    const { db, store } = createStore();
    openDatabases.push(db);
    store.enqueue({ sessionKey: WORKER, idempotencyKey: "brief", input: input("Do the work") }, { now: 1 });
    store.claimReadyHeads({ owner: "worker", now: 2, leaseMs: 1_000, limit: 1 });
    store.enqueue(
      { sessionKey: WORKER, idempotencyKey: "follow-up", steerMode: "interrupt", input: input("And this") },
      { now: 10, deliveryId: "delivery-follow-up" },
    );
    store.claimForInterrupt({ deliveryId: "delivery-follow-up", owner: "interrupt-worker", now: 11, leaseMs: 1_000 });
    store.enqueue({ sessionKey: WORKER, idempotencyKey: "later", input: input("Then this") }, { now: 20 });
    store.enqueue({ sessionKey: "agent:main:subagent:other", idempotencyKey: "x", input: input("Hi") }, { now: 20 });

    expect(countWaitingSessionInputsForSession(db, WORKER, { runStartedAt: 2, now: 50 })).toBe(2);
  });
});

describe("claiming expired leases", () => {
  it("claims only rows with expired leases, respecting exclusions and limit", () => {
    const { db, store } = createStore();
    openDatabases.push(db);
    const input = (text: string) => ({ kind: "user" as const, text });

    const unleased = store.enqueue(
      { sessionKey: "agent:main:s1", idempotencyKey: "unleased", input: input("Waiting") },
      { now: 1 },
    );
    const expiredA = store.enqueue(
      { sessionKey: "agent:main:s2", idempotencyKey: "expired-a", input: input("Stale A") },
      { now: 2 },
    );
    const expiredB = store.enqueue(
      { sessionKey: "agent:main:s3", idempotencyKey: "expired-b", input: input("Stale B") },
      { now: 3 },
    );
    const live = store.enqueue(
      { sessionKey: "agent:main:s4", idempotencyKey: "live", input: input("Active") },
      { now: 4 },
    );

    store.claimReadyHeads({
      owner: "old-owner",
      now: 10,
      leaseMs: 50,
      limit: 3,
      excludeSessionKeys: ["agent:main:s1"],
    });
    // Extend s4's lease so it is still live at t=100.
    store.extendLease({ deliveryId: live.deliveryId, owner: "old-owner", now: 80, leaseMs: 50 });

    // At t=59 no lease has expired yet.
    expect(store.claimExpiredLeases({ owner: "reconciler", now: 59, leaseMs: 50, limit: 10 })).toEqual([]);

    // At t=100, s2 and s3 are expired; excluding s2's deliveryId leaves only s3, and limit=1 bounds the batch.
    const claimed = store.claimExpiredLeases({
      owner: "reconciler",
      now: 100,
      leaseMs: 50,
      limit: 1,
      excludeDeliveryIds: [expiredA.deliveryId],
    });
    expect(claimed.map((row) => row.deliveryId)).toEqual([expiredB.deliveryId]);
    expect(store.get(expiredB.deliveryId)).toMatchObject({ leaseOwner: "reconciler", leaseExpiresAt: 150 });
    expect(store.get(unleased.deliveryId)?.leaseOwner).toBeUndefined();
    expect(store.get(live.deliveryId)).toMatchObject({ leaseOwner: "old-owner", leaseExpiresAt: 130 });

    // Excluding s2 by sessionKey skips it; without exclusions it is claimed.
    expect(
      store.claimExpiredLeases({
        owner: "reconciler",
        now: 100,
        leaseMs: 50,
        limit: 10,
        excludeSessionKeys: ["agent:main:s2"],
      }),
    ).toEqual([]);
    const second = store.claimExpiredLeases({ owner: "reconciler", now: 100, leaseMs: 50, limit: 10 });
    expect(second.map((row) => row.deliveryId)).toEqual([expiredA.deliveryId]);

    // claimReadyHeads also skips rows excluded by deliveryId (e.g. active reconciles).
    expect(
      store.claimReadyHeads({
        owner: "worker",
        now: 100,
        leaseMs: 50,
        limit: 10,
        excludeDeliveryIds: [unleased.deliveryId],
      }),
    ).toEqual([]);
  });
});

describe("earlier messages of one sender that wait", () => {
  const CHAT = "agent:main:subagent:a2a-worker";
  const LEAD = "agent:arc-manager:subagent:a2a-lead";
  const OTHER = "agent:ops-manager:subagent:a2a-other";
  const from = (sourceSessionKey: string, extra: Record<string, unknown> = {}) => ({
    kind: "user" as const,
    text: "message",
    inputProvenance: { kind: "inter_session" as const, sourceSessionKey, sourceTool: "teammate", ...extra },
  });
  const put = (store: ReturnType<typeof createStore>["store"], key: string, at: number, sender = LEAD) =>
    store.enqueue({ sessionKey: CHAT, idempotencyKey: key, input: from(sender) }, { now: at, deliveryId: `d-${key}` });
  const read = (store: ReturnType<typeof createStore>["store"], key: string, sender = LEAD, now = 1_000) =>
    store.earlierWaitingFromSender({ deliveryId: `d-${key}`, senderKey: sender, now });

  it("counts the earlier ones of the same sender and names the oldest send time", () => {
    const { db, store } = createStore();
    openDatabases.push(db);
    put(store, "a1", 10);
    put(store, "a2", 20);
    put(store, "b", 30);
    put(store, "later", 40);

    expect(read(store, "b")).toEqual({ count: 2, oldestAtMs: 10 });
    expect(read(store, "a2")).toEqual({ count: 1, oldestAtMs: 10 });
    expect(read(store, "a1")).toBeUndefined();
  });

  it("does not count another sender's message or a message of another chat", () => {
    const { db, store } = createStore();
    openDatabases.push(db);
    put(store, "other", 10, OTHER);
    store.enqueue(
      { sessionKey: "agent:main:subagent:a2a-elsewhere", idempotencyKey: "x", input: from(LEAD) },
      { now: 11 },
    );
    put(store, "b", 30);

    expect(read(store, "b")).toBeUndefined();
  });

  it("does not count a leased message or a held one", () => {
    const { db, store } = createStore();
    openDatabases.push(db);
    put(store, "leased", 10);
    put(store, "held", 11);
    put(store, "waits", 12);
    put(store, "b", 30);
    store.claimForInterrupt({ deliveryId: "d-leased", owner: "interrupt-worker", now: 500, leaseMs: 10_000 });
    db.prepare("UPDATE session_input_queue SET delivery_issue = 'held' WHERE delivery_id = 'd-held'").run();

    expect(read(store, "b")).toEqual({ count: 1, oldestAtMs: 12 });
    // Once the lease has run out the message waits again.
    expect(read(store, "b", LEAD, 20_000)).toEqual({ count: 2, oldestAtMs: 10 });
  });

  it("does not count a tools_load continuation, which the delayed-message banner does not treat as a team message", () => {
    const { db, store } = createStore();
    openDatabases.push(db);
    store.enqueue(
      {
        sessionKey: CHAT,
        idempotencyKey: "tools-load",
        input: {
          kind: "user",
          text: "continue",
          inputProvenance: { kind: "internal_system", sourceSessionKey: LEAD, sourceTool: "tools_load" },
          teamChat: {
            record: {
              threadId: "thread-1",
              fromAgentId: "arc-manager",
              fromSessionKey: LEAD,
              toAgentId: "main",
              toSessionKey: CHAT,
              deliveryMode: "wake",
              direction: "incoming",
              replyId: "reply-1",
            },
          },
        },
      },
      { now: 10, deliveryId: "d-tools-load" },
    );
    put(store, "b", 30);

    expect(read(store, "b")).toBeUndefined();
  });
});
