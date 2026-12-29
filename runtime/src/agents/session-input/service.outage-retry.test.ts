// T-1206: on 6 Dec 2026 a router key rotation left every model failing for about two minutes, and teammate messages
// queued in that window were dropped after attempts 1 s and 5 s apart, with their senders never told. A turn that
// failed because no model could serve it now waits the outage out (`outage-retry.ts`): kept for 24 hours and tried
// again slowly, also after a restart, and its sender is told when it is finally dropped. A row arriving behind such a
// head pulls the head's retry forward, once per debounce. The waiting row is parked as for an account's reset, so the
// chat says that it waits, and another model or *Run now* sends it at once.

import { afterEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import {
  OUTAGE_MAX_ATTEMPTS,
  OUTAGE_PULL_FORWARD_DEBOUNCE_MS,
  OUTAGE_RETRY_WINDOW_MS,
  SessionInputTurnFailedError,
  SHORT_OUTAGE_WAIT,
} from "./outage-retry.js";
import { createSessionInputDeliveryService } from "./service.js";
import { createSessionInputQueueStore, hasActiveQueuedSessionInput, readSessionCooldownWait } from "./store.js";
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
async function runToEnd(harness: Harness, deliveryId: string, maxSteps = 200) {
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
    expect(gaps).toEqual([5_000, 15_000, 30_000, 60_000, 300_000]);
    // Delivered on the first try after the outage: 410 s in, at most one backoff step late.
    expect(attemptsAt.at(-1)).toBe(T0 + 410_000);
    expect(attemptsAt.at(-1)! - outageEnds).toBeLessThanOrEqual(300_000);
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
    // Every 5 minutes in the first hour, then every 15: 109 tries in the 24 hours.
    expect(attemptsAt).toHaveLength(109);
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

  it("reaches the window before the default cap, also with a pull forward at every debounce", () => {
    expect(OUTAGE_MAX_ATTEMPTS).toBeGreaterThan(OUTAGE_RETRY_WINDOW_MS / OUTAGE_PULL_FORWARD_DEBOUNCE_MS);
  });

  it("keeps a message no account has the model for through a 32-minute outage and a restart", async () => {
    let modelsBack = false;
    const runTurn = vi.fn(async () => {
      if (!modelsBack) {
        throw outageError("model_unavailable_on_account");
      }
    });
    const harness = createHarness(runTurn);
    const { deliveryId } = harness.service.deliver(teammateMessage("tc-restart"));
    while (harness.clock < T0 + 32 * 60_000) {
      await harness.drain();
      harness.clock = harness.store.get(deliveryId)!.availableAt;
    }
    harness.service.stop();
    const triesBefore = harness.store.get(deliveryId)!.attempts;

    const restarted = createSessionInputDeliveryService(harness.deps);
    restarted.start();
    try {
      modelsBack = true;
      await restarted.drainNow();
      await restarted.waitForIdle();
      expect(restarted.deliveryStatus({ sessionKey: SESSION, idempotencyKey: "tc-restart" }).status).toBe("processed");
    } finally {
      restarted.stop();
    }
    expect(runTurn).toHaveBeenCalledTimes(triesBefore + 1);
    expect(harness.deps.notifySender).not.toHaveBeenCalled();
  });

  it("goes on trying a message that was already 11 minutes old at its first failure", async () => {
    const harness = createHarness(
      vi.fn(async () => {
        throw outageError("auth");
      }),
    );
    const { deliveryId } = harness.service.deliver(teammateMessage("tc-waited-behind"));
    harness.clock = T0 + 11 * 60_000;
    for (let tries = 1; tries <= 5; tries++) {
      await harness.drain();
      expect(harness.store.get(deliveryId)?.attempts).toBe(tries);
      harness.clock = harness.store.get(deliveryId)!.availableAt;
    }
    expect(harness.deps.notifySender).not.toHaveBeenCalled();
  });

  it("gives a lock's grant up after 10 minutes, since the next in line waits behind it", async () => {
    const attemptsAt: number[] = [];
    const harness = createHarness(
      vi.fn(async () => {
        attemptsAt.push(harness.clock);
        throw outageError("auth");
      }),
    );
    const { deliveryId } = harness.service.deliver({
      sessionKey: SESSION,
      idempotencyKey: "lock:claim-1:granted",
      input: { kind: "system", type: "lock", text: "It is yours.", data: { event: "granted", claimId: "claim-1" } },
    });
    await runToEnd(harness, deliveryId);
    expect(attemptsAt.at(-1)).toBe(T0 + SHORT_OUTAGE_WAIT.windowMs);
  });

  function attachmentMessage(idempotencyKey: string, mimeType: string) {
    const attachment = {
      workspaceId: "ws-1",
      path: "attachments/file",
      fileName: "file",
      mimeType,
      size: 1_024,
    };
    return {
      sessionKey: SESSION,
      idempotencyKey,
      steerMode: "defer" as const,
      input: { kind: "user" as const, text: "see the file", attachments: [attachment] },
    };
  }

  it("tries a message whose recording is transcribed on each try for 10 minutes only, and 12 times at most", async () => {
    const attemptsAt: number[] = [];
    const harness = createHarness(
      vi.fn(async () => {
        attemptsAt.push(harness.clock);
        throw outageError("auth");
      }),
    );
    const plain = harness.service.deliver(attachmentMessage("rec-window", "audio/webm"));
    await runToEnd(harness, plain.deliveryId);
    expect(attemptsAt.at(-1)).toBe(T0 + SHORT_OUTAGE_WAIT.windowMs);
    expect(attemptsAt.length).toBeLessThanOrEqual(12);

    // New messages that keep pulling it forward don't buy it more tries.
    const pulled = harness.service.deliver(attachmentMessage("rec-pulled", "audio/webm"));
    let tries = 0;
    for (let step = 0; step < 40 && harness.store.get(pulled.deliveryId); step++) {
      await harness.drain();
      tries = harness.store.get(pulled.deliveryId)?.attempts ?? tries;
      harness.clock += OUTAGE_PULL_FORWARD_DEBOUNCE_MS;
      harness.service.deliver(teammateMessage(`behind-${step}`));
    }
    expect(harness.store.get(pulled.deliveryId)).toBeUndefined();
    expect(tries).toBeLessThan(12);
  });

  it("keeps the short wait for audio sent as bytes in the chat's own queue, and not for an attached audio file", async () => {
    const harness = createHarness(
      vi.fn(async () => {
        throw outageError("auth");
      }),
    );
    const send = (idempotencyKey: string, file: Record<string, unknown>) =>
      harness.service.enqueueComposerMessage({
        delivery: {
          sessionKey: `${SESSION}:${idempotencyKey}`,
          idempotencyKey,
          input: { kind: "user", text: "see the file", composerAttachments: [{ mimeType: "audio/webm", ...file }] },
        },
        displayText: "see the file",
        steerMode: "defer",
        composerAuthor: { ownerAuthority: true },
      });
    const bytes = send("bytes", { content: "AAAA" });
    const attached = send("attached", { workspaceId: "ws-1", path: "attachments/song.webm" });
    while (harness.clock < T0 + 30 * 60_000) {
      await harness.drain();
      harness.clock += 60_000;
    }
    // Held in its queue with the reason, not tried again; the attached file's message still waits.
    expect(harness.service.getComposerQueueSnapshot(`${SESSION}:bytes`).items[0]?.state).toBe("failed");
    expect(harness.store.get(bytes.deliveryId)!.attempts).toBeLessThanOrEqual(12);
    expect(harness.service.getComposerQueueSnapshot(`${SESSION}:attached`).items[0]?.state).toBe("queued");
    expect(harness.store.get(attached.deliveryId)?.deliveryIssue).toBeUndefined();
  });

  it("gives a recording the ordinary three tries when no account has the model, and a picture the long wait", async () => {
    const harness = createHarness(
      vi.fn(async () => {
        throw outageError("model_unavailable_on_account");
      }),
    );
    const recording = harness.service.deliver(attachmentMessage("rec-no-model", "audio/webm"));
    await runToEnd(harness, recording.deliveryId);
    expect(harness.deps.runTurn).toHaveBeenCalledTimes(3);

    const picture = harness.service.deliver(attachmentMessage("picture", "image/png"));
    const sentAt = harness.clock;
    while (harness.clock < sentAt + 30 * 60_000) {
      await harness.drain();
      harness.clock = harness.store.get(picture.deliveryId)!.availableAt;
    }
    expect(harness.store.get(picture.deliveryId)).toBeDefined();
  });

  it("still counts a try for a damaged row that has no input", async () => {
    const harness = createHarness(vi.fn(async () => {}));
    const { deliveryId } = harness.service.deliver(teammateMessage("tc-damaged"));
    harness.db
      .prepare(
        "UPDATE session_input_queue SET payload_json = json_remove(payload_json, '$.input') WHERE delivery_id = ?",
      )
      .run(deliveryId);
    await harness.drain();
    expect(harness.store.get(deliveryId)).toMatchObject({
      attempts: 1,
      lastError: "stored session input payload is invalid",
    });
    expect(harness.deps.runTurn).not.toHaveBeenCalled();
  });

  it("parks the waiting row with no known reset, and runs it at once when the wait is released", async () => {
    let modelsBack = false;
    const harness = createHarness(
      vi.fn(async () => {
        if (!modelsBack) {
          throw outageError("auth");
        }
      }),
    );
    const { deliveryId } = harness.service.deliver(teammateMessage("tc-parked"));
    await harness.drain();

    const until = harness.store.get(deliveryId)!.availableAt;
    expect(readSessionCooldownWait(harness.db, SESSION, harness.clock)).toEqual({
      until,
      queuedCount: 1,
      outage: true,
    });
    // The chat reads as waiting, not as working, and no account's reset is claimed.
    expect(hasActiveQueuedSessionInput(harness.db, SESSION, harness.clock)).toBe(false);
    expect(harness.store.hasCooldownWait(SESSION, harness.clock)).toBe(false);

    // What another model and *Run now* do.
    modelsBack = true;
    expect(harness.service.releaseCooldownWait(SESSION)).toBe(1);
    await harness.drain();
    expect(harness.clock).toBeLessThan(until);
    expect(harness.store.get(deliveryId)).toBeUndefined();
  });

  it("keeps a message with many tries behind it until a reset that becomes known, and still ends it", async () => {
    let resetAt: number | undefined;
    const attemptsAt: number[] = [];
    const harness = createHarness(
      vi.fn(async () => {
        attemptsAt.push(harness.clock);
        throw new SessionInputTurnFailedError("All credentials cooling down", "rate_limit", resetAt);
      }),
    );
    const { deliveryId } = harness.service.deliver(teammateMessage("tc-reset-later"));
    while (harness.clock < T0 + 2 * 60 * 60_000) {
      await harness.drain();
      harness.clock = harness.store.get(deliveryId)!.availableAt;
    }
    expect(harness.store.get(deliveryId)!.attempts).toBeGreaterThan(12);

    // An account's limit is now the reason: not dropped, and not asked again before its reset.
    resetAt = harness.clock + 3 * 60 * 60_000;
    await harness.drain();
    expect(harness.store.get(deliveryId)?.availableAt).toBe(resetAt + 1_000);

    // Short resets don't quicken the pace, and the 24 hours still end it.
    harness.clock = resetAt + 1_000;
    const triesBefore = attemptsAt.length;
    for (let step = 0; step < 200 && harness.store.get(deliveryId); step++) {
      resetAt = harness.clock + 2_000;
      await harness.drain();
      harness.clock = harness.store.get(deliveryId)?.availableAt ?? harness.clock;
    }
    expect(harness.store.get(deliveryId)).toBeUndefined();
    expect(attemptsAt.length - triesBefore).toBeLessThan(100);
    expect(harness.deps.notifySender).toHaveBeenCalledOnce();
  });

  it("reads the wait of the row that is tried next when one waits for a reset and one does not", () => {
    const harness = createHarness(vi.fn(async () => {}));
    harness.service.stop();
    const park = harness.db.prepare(
      "UPDATE session_input_queue SET available_at = ?, cooldown_until = ? WHERE delivery_id = ?",
    );
    const first = harness.store.enqueue(teammateMessage("tc-a"), { now: T0 });
    const second = harness.store.enqueue(teammateMessage("tc-b"), { now: T0 });
    park.run(T0 + 5_000, 0, first.deliveryId);
    park.run(T0 + 90_000, T0 + 90_000, second.deliveryId);
    expect(readSessionCooldownWait(harness.db, SESSION, T0)).toEqual({
      until: T0 + 5_000,
      queuedCount: 2,
      outage: true,
    });
    park.run(T0 + 5_000, T0 + 5_000, first.deliveryId);
    park.run(T0 + 90_000, 0, second.deliveryId);
    expect(readSessionCooldownWait(harness.db, SESSION, T0)).toEqual({
      until: T0 + 5_000,
      queuedCount: 2,
      outage: false,
    });
  });

  it("drops a nudge and frees a message on Stop while they wait out an outage", async () => {
    const harness = createHarness(
      vi.fn(async () => {
        throw outageError("auth");
      }),
    );
    const nudge = harness.service.deliver({
      sessionKey: SESSION,
      idempotencyKey: "worker-overload:outage",
      steerMode: "defer",
      input: { kind: "system", type: "worker-overload", text: "Worker session overloaded" },
    });
    const { deliveryId } = harness.service.deliver(teammateMessage("tc-stop"));
    await harness.drain();
    expect(harness.service.clearCooldownWaitOnStop(SESSION)).toMatchObject({ cleared: true, droppedCount: 1 });
    expect(harness.store.get(nudge.deliveryId)).toBeUndefined();
    expect(harness.store.get(deliveryId)).toBeDefined();
    expect(harness.store.countReadyHeads({ now: harness.clock })).toBe(1);
  });

  it("lets the owner's message past a waiting one, and keeps the owner's too when no model answers it", async () => {
    let ownerAnswered = false;
    const ran: string[] = [];
    const harness = createHarness(
      vi.fn(async (item: QueuedSessionInput) => {
        ran.push(item.idempotencyKey);
        if (item.idempotencyKey !== "owner-1" || !ownerAnswered) {
          throw outageError("auth");
        }
      }),
    );
    const teammate = harness.service.deliver(teammateMessage("tc-first"));
    await harness.drain();
    const owner = harness.service.enqueueComposerMessage({
      delivery: { sessionKey: SESSION, idempotencyKey: "owner-1", input: { kind: "user", text: "Carry on" } },
      displayText: "Carry on",
      steerMode: "defer",
      composerAuthor: { ownerAuthority: true },
      steerProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
    });
    await harness.drain();
    expect(ran).toContain("owner-1");
    // It waits like any other, listed as queued: not failed, and its queue is not paused.
    const waiting = harness.service.getComposerQueueSnapshot(SESSION);
    expect(waiting.paused).toBe(false);
    expect(waiting.items.map((item) => [item.state, item.cancellable])).toEqual([["queued", true]]);

    ownerAnswered = true;
    harness.clock = harness.store.get(owner.deliveryId)!.availableAt;
    await harness.drain();
    expect(harness.store.get(owner.deliveryId)).toBeUndefined();
    expect(harness.store.get(teammate.deliveryId)).toBeDefined();
  });

  it("stops at the cap even when the window would allow more", async () => {
    let attempts = 0;
    const harness = createHarness(
      vi.fn(async () => {
        attempts++;
        throw outageError();
      }),
    );
    // A schedule of 1 s steps would fit far more tries in the window; the cap ends it.
    harness.service.stop();
    const capped = createSessionInputDeliveryService({
      ...harness.deps,
      outageRetry: { delayMs: () => 1_000, maxAttempts: 12 },
    });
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
    expect(attempts).toBe(12);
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

  it("holds an unpersisted input until cooldownResetAt instead of trying on the outage's backoff", async () => {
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
