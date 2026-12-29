/**
 * Resuming held composer queue messages lowers their attempt count to at most 1 so earlier
 * holds never exhaust the claim-attempt safety limit before the retried message can run,
 * while keeping previously tried rows marked (`attempts > 0`) for `mayHaveRun` and still
 * stopping real runaway loops without running.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { __testing as gatewayTesting } from "./gateway.js";
import { OUTAGE_MAX_ATTEMPTS, SessionInputTurnFailedError } from "./outage-retry.js";
import { createSessionInputDeliveryService } from "./service.js";
import { createSessionInputQueueStore } from "./store.js";

type Deps = Parameters<typeof createSessionInputDeliveryService>[0];

const T0 = 1_000_000;
const SESSION = "agent:main:webchat:resume-attempts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

function createHarness(
  runTurn: Deps["runTurn"],
  overrides: Partial<Pick<Deps, "hasPersisted" | "maxAttempts" | "outageRetry" | "retryDelayMs">> = {},
) {
  const db = new DatabaseSync(":memory:");
  migratePlayerOneDb(db);
  const store = createSessionInputQueueStore(db);
  let clock = T0;
  const appendFailureNotice = vi.fn(() => Promise.resolve());
  const service = createSessionInputDeliveryService({
    store,
    hasPersisted: () => false,
    trySteer: () => false,
    runTurn,
    appendFailureNotice,
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    now: () => clock,
    leaseMs: 1_000,
    pollMs: 60_000,
    retryDelayMs: () => 1,
    onComposerQueueSnapshot: () => {},
    ...overrides,
  });
  service.start();
  cleanups.push(() => {
    service.stop();
    db.close();
  });
  return {
    db,
    store,
    service,
    appendFailureNotice,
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
}

async function runUntilHeldOrSettled(
  harness: ReturnType<typeof createHarness>,
  deliveryId: string,
  maxSteps = 40,
): Promise<void> {
  for (let step = 0; step < maxSteps; step += 1) {
    await harness.drain();
    const row = harness.store.get(deliveryId);
    if (!row || row.deliveryIssue) {
      return;
    }
    if (row.availableAt > harness.clock) {
      harness.clock = row.availableAt;
    }
  }
  throw new Error("queue did not hold or settle");
}

describe("resuming held composer messages clears the claim limit while preserving mayHaveRun", () => {
  it("retries a held message across more Resumes than the claim limit and delivers on recovery", async () => {
    let shouldFail = true;
    let runs = 0;
    const harness = createHarness(async (_item, _signal, onDispatchStart) => {
      onDispatchStart();
      runs += 1;
      if (shouldFail) {
        throw new Error("provider down");
      }
    });

    const { deliveryId } = harness.service.enqueueComposerMessage({
      delivery: {
        sessionKey: SESSION,
        idempotencyKey: "msg-ordinary",
        input: { kind: "user", text: "Send once the provider recovers" },
        steerMode: "defer",
      },
      steerMode: "defer",
    });

    await runUntilHeldOrSettled(harness, deliveryId);
    expect(runs).toBe(3);
    expect(harness.store.get(deliveryId)?.attempts).toBe(3);
    expect(harness.store.get(deliveryId)?.deliveryIssue).toBe("provider down");
    expect(harness.appendFailureNotice).not.toHaveBeenCalled();

    // Resume past the 12-attempt claim ceiling: each Resume lowers attempts to 1 (2 tries before re-hold).
    for (let round = 1; round <= 14; round += 1) {
      harness.service.resumeComposerQueue({ sessionKey: SESSION });
      expect(harness.store.get(deliveryId)?.attempts).toBe(1);
      expect(harness.store.get(deliveryId)?.deliveryIssue).toBeUndefined();
      await runUntilHeldOrSettled(harness, deliveryId);
      expect(runs).toBe(3 + 2 * round);
      expect(harness.store.get(deliveryId)?.attempts).toBe(3);
      expect(harness.store.get(deliveryId)?.deliveryIssue).toBe("provider down");
      expect(harness.appendFailureNotice).not.toHaveBeenCalled();
    }

    shouldFail = false;
    harness.service.resumeComposerQueue({ sessionKey: SESSION });
    await runUntilHeldOrSettled(harness, deliveryId);

    expect(runs).toBe(32);
    expect(harness.store.get(deliveryId)).toBeUndefined();
    expect(harness.service.getComposerQueueSnapshot(SESSION).items).toEqual([]);
    expect(harness.service.deliveryStatus({ sessionKey: SESSION, idempotencyKey: "msg-ordinary" })).toMatchObject({
      status: "processed",
    });
    expect(harness.appendFailureNotice).not.toHaveBeenCalled();
  });

  it("runs a composer message held after a full outage (12 attempts) on the very first Resume", async () => {
    const outageLimit = 12;
    let outage = true;
    let runs = 0;
    const harness = createHarness(
      async (_item, _signal, onDispatchStart) => {
        onDispatchStart();
        runs += 1;
        if (outage) {
          throw new SessionInputTurnFailedError("All models failed", "rate_limit");
        }
      },
      { outageRetry: { delayMs: () => 1, maxAttempts: outageLimit } },
    );

    const { deliveryId } = harness.service.enqueueComposerMessage({
      delivery: {
        sessionKey: SESSION,
        idempotencyKey: "msg-outage",
        input: { kind: "user", text: "Retry after outage" },
        steerMode: "defer",
      },
      steerMode: "defer",
    });

    await runUntilHeldOrSettled(harness, deliveryId);
    expect(runs).toBe(outageLimit);
    expect(harness.store.get(deliveryId)?.attempts).toBe(outageLimit);
    expect(harness.store.get(deliveryId)?.deliveryIssue).toContain("All models failed");
    expect(harness.appendFailureNotice).not.toHaveBeenCalled();

    outage = false;
    harness.service.resumeComposerQueue({ sessionKey: SESSION });
    expect(harness.store.get(deliveryId)?.attempts).toBe(1);
    expect(harness.store.get(deliveryId)?.deliveryIssue).toBeUndefined();
    await runUntilHeldOrSettled(harness, deliveryId);

    expect(runs).toBe(outageLimit + 1);
    expect(harness.store.get(deliveryId)).toBeUndefined();
    expect(harness.service.getComposerQueueSnapshot(SESSION).items).toEqual([]);
    expect(harness.service.deliveryStatus({ sessionKey: SESSION, idempotencyKey: "msg-outage" })).toMatchObject({
      status: "processed",
    });
    expect(harness.appendFailureNotice).not.toHaveBeenCalled();
  });

  it("lowers attempts to 1 on Resume for a held command that paused the queue with pauseReason error", async () => {
    const outageLimit = 12;
    let outage = true;
    let runs = 0;
    const harness = createHarness(
      async (_item, _signal, onDispatchStart) => {
        onDispatchStart();
        runs += 1;
        if (outage) {
          throw new SessionInputTurnFailedError("All models failed", "overloaded");
        }
      },
      { outageRetry: { delayMs: () => 1, maxAttempts: outageLimit } },
    );

    const { deliveryId } = harness.service.enqueueComposerMessage({
      delivery: {
        sessionKey: SESSION,
        idempotencyKey: "cmd-outage",
        input: { kind: "user", text: "/compact", isSlashCommand: true },
        steerMode: "defer",
      },
      steerMode: "defer",
    });

    await runUntilHeldOrSettled(harness, deliveryId);
    expect(runs).toBe(outageLimit);
    expect(harness.store.get(deliveryId)?.attempts).toBe(outageLimit);
    const heldSnap = harness.service.getComposerQueueSnapshot(SESSION);
    expect(heldSnap.paused).toBe(true);
    expect(heldSnap.pauseReason).toBe("error");
    expect(heldSnap.items[0]?.state).toBe("failed");

    outage = false;
    harness.service.resumeComposerQueue({ sessionKey: SESSION });
    expect(harness.store.get(deliveryId)?.attempts).toBe(1);
    await runUntilHeldOrSettled(harness, deliveryId);

    expect(runs).toBe(outageLimit + 1);
    expect(harness.service.getComposerQueueSnapshot(SESSION)).toMatchObject({ paused: false, items: [] });
    expect(harness.service.deliveryStatus({ sessionKey: SESSION, idempotencyKey: "cmd-outage" })).toMatchObject({
      status: "processed",
    });
    expect(harness.appendFailureNotice).not.toHaveBeenCalled();
  });

  it("does not replay a resumed, previously tried row when the transcript cannot prove it absent", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-input-resume-replay-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const transcriptPath = path.join(dir, "session.jsonl");
    fs.writeFileSync(transcriptPath, "");

    const warn = vi.fn();
    let runs = 0;
    const processStartedAt = T0 - 60_000;
    const harness = createHarness(
      async (_item, _signal, onDispatchStart) => {
        onDispatchStart();
        runs += 1;
        throw new Error("provider down");
      },
      {
        hasPersisted: (item) =>
          gatewayTesting.hasOrRepairPersistedSessionInput({
            item,
            transcriptPath,
            processStartedAt,
            maxBytes: 300_000,
            log: { warn },
          }),
      },
    );

    const { deliveryId } = harness.service.enqueueComposerMessage({
      delivery: {
        sessionKey: SESSION,
        idempotencyKey: "msg-may-have-run",
        input: { kind: "user", text: "Only run this once" },
        steerMode: "defer",
      },
      steerMode: "defer",
    });

    await runUntilHeldOrSettled(harness, deliveryId);
    expect(runs).toBe(3);
    expect(harness.store.get(deliveryId)?.attempts).toBe(3);
    expect(warn).not.toHaveBeenCalled();

    // Write more than the 300 KB read-back cap after the row's queue time so the scan cannot prove absence.
    // Because createdAt >= processStartedAt, `mayHaveRun` relies on attempts > 0 staying set across Resume.
    const lines = [
      {
        type: "message",
        timestamp: new Date(T0 + 1_000).toISOString(),
        message: { role: "user", content: "Only run this once", clientMessageId: "msg-may-have-run" },
      },
      ...Array.from({ length: 6 }, (_, index) => ({
        type: "message",
        timestamp: new Date(T0 + 60_000 + index * 1_000).toISOString(),
        message: { role: "toolResult", content: "r".repeat(100_000) },
      })),
    ];
    fs.writeFileSync(transcriptPath, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);

    harness.service.resumeComposerQueue({ sessionKey: SESSION });
    expect(harness.store.get(deliveryId)?.attempts).toBe(1);
    await harness.drain();

    expect(runs).toBe(3);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toMatch(
      /evt=session-input-replay-skipped .*reason=transcript-not-read-back-to-row/u,
    );
    expect(harness.store.get(deliveryId)).toBeUndefined();
    expect(harness.service.deliveryStatus({ sessionKey: SESSION, idempotencyKey: "msg-may-have-run" })).toMatchObject({
      status: "processed",
    });
    expect(harness.appendFailureNotice).not.toHaveBeenCalled();
  });

  it("leaves a held message's error and attempts untouched when resuming with keepFailed", async () => {
    let runs = 0;
    const harness = createHarness(async (_item, _signal, onDispatchStart) => {
      onDispatchStart();
      runs += 1;
      throw new Error("provider down");
    });

    const { deliveryId } = harness.service.enqueueComposerMessage({
      delivery: {
        sessionKey: SESSION,
        idempotencyKey: "msg-keep-failed",
        input: { kind: "user", text: "Stay held on stop" },
        steerMode: "defer",
      },
      steerMode: "defer",
    });

    await runUntilHeldOrSettled(harness, deliveryId);
    expect(runs).toBe(3);

    harness.service.resumeComposerQueue({ sessionKey: SESSION, keepFailed: true });
    await harness.drain();

    expect(runs).toBe(3);
    expect(harness.store.get(deliveryId)?.attempts).toBe(3);
    expect(harness.store.get(deliveryId)?.deliveryIssue).toBe("provider down");
    expect(harness.service.getComposerQueueSnapshot(SESSION).items[0]).toMatchObject({
      idempotencyKey: "msg-keep-failed",
      state: "failed",
      deliveryIssue: "provider down",
    });
  });

  it("still dead-letters a non-composer runaway row at the claim attempt limit without running", async () => {
    let runs = 0;
    const harness = createHarness(async (_item, _signal, onDispatchStart) => {
      onDispatchStart();
      runs += 1;
    });

    const { deliveryId } = harness.store.enqueue(
      {
        sessionKey: SESSION,
        idempotencyKey: "teammate-runaway",
        input: { kind: "user", text: "automated wake" },
        steerMode: "defer",
      },
      { now: T0 },
    );
    harness.db
      .prepare("UPDATE session_input_queue SET attempts = ?, last_error = ? WHERE delivery_id = ?")
      .run(OUTAGE_MAX_ATTEMPTS, "runaway error", deliveryId);

    await harness.drain();

    expect(runs).toBe(0);
    expect(harness.appendFailureNotice).toHaveBeenCalledTimes(1);
    expect(harness.store.get(deliveryId)).toBeUndefined();
    expect(harness.service.deliveryStatus({ sessionKey: SESSION, idempotencyKey: "teammate-runaway" })).toMatchObject({
      status: "dropped",
    });
  });

  it("holds a composer row already at the claim limit without running or dropping it until Resume", async () => {
    let runs = 0;
    const harness = createHarness(async (_item, _signal, onDispatchStart) => {
      onDispatchStart();
      runs += 1;
    });

    const { deliveryId } = harness.store.enqueueComposerMessage({
      delivery: {
        sessionKey: SESSION,
        idempotencyKey: "composer-runaway",
        input: { kind: "user", text: "Keep my typed words" },
        steerMode: "defer",
      },
      steerMode: "defer",
      now: T0,
    });
    harness.db
      .prepare("UPDATE session_input_queue SET attempts = ?, last_error = ? WHERE delivery_id = ?")
      .run(OUTAGE_MAX_ATTEMPTS, "stuck failure", deliveryId);

    await harness.drain();
    harness.clock += 60_000;
    await harness.drain();

    expect(runs).toBe(0);
    expect(harness.appendFailureNotice).not.toHaveBeenCalled();
    expect(harness.store.get(deliveryId)).toMatchObject({
      attempts: OUTAGE_MAX_ATTEMPTS,
      deliveryIssue: "stuck failure",
    });
    expect(harness.service.getComposerQueueSnapshot(SESSION).items[0]).toMatchObject({
      idempotencyKey: "composer-runaway",
      state: "failed",
      deliveryIssue: "stuck failure",
    });

    harness.service.resumeComposerQueue({ sessionKey: SESSION });
    expect(harness.store.get(deliveryId)?.attempts).toBe(1);
    await harness.drain();

    expect(runs).toBe(1);
    expect(harness.store.get(deliveryId)).toBeUndefined();
    expect(harness.service.deliveryStatus({ sessionKey: SESSION, idempotencyKey: "composer-runaway" })).toMatchObject({
      status: "processed",
    });
  });

  it("lowers attempts to at most 1 and pulls available_at forward only for unleased held composer rows", () => {
    const db = new DatabaseSync(":memory:");
    cleanups.push(() => db.close());
    migratePlayerOneDb(db);
    const store = createSessionInputQueueStore(db);

    const heldUntried = store.enqueueComposerMessage({
      delivery: {
        sessionKey: SESSION,
        idempotencyKey: "held-untried",
        input: { kind: "user", text: "Held before first turn" },
        steerMode: "defer",
      },
      steerMode: "defer",
      now: T0,
    });
    const heldTried = store.enqueueComposerMessage({
      delivery: {
        sessionKey: SESSION,
        idempotencyKey: "held-unleased",
        input: { kind: "user", text: "Held after retries" },
        steerMode: "defer",
      },
      steerMode: "defer",
      now: T0,
    });
    const heldExpired = store.enqueueComposerMessage({
      delivery: {
        sessionKey: SESSION,
        idempotencyKey: "held-expired-lease",
        input: { kind: "user", text: "Held expired lease" },
        steerMode: "defer",
      },
      steerMode: "defer",
      now: T0,
    });
    const heldLeased = store.enqueueComposerMessage({
      delivery: {
        sessionKey: SESSION,
        idempotencyKey: "held-active-lease",
        input: { kind: "user", text: "Held active lease" },
        steerMode: "defer",
      },
      steerMode: "defer",
      now: T0,
    });
    const waiting = store.enqueueComposerMessage({
      delivery: {
        sessionKey: SESSION,
        idempotencyKey: "waiting-retry",
        input: { kind: "user", text: "Normal retry" },
        steerMode: "defer",
      },
      steerMode: "defer",
      now: T0,
    });
    const nonComposer = store.enqueue(
      {
        sessionKey: SESSION,
        idempotencyKey: "internal-row",
        input: { kind: "user", text: "Internal" },
        steerMode: "defer",
      },
      { now: T0 },
    );

    const resumeAt = T0 + 1_000;
    db.prepare(
      `UPDATE session_input_queue
          SET attempts = 0, delivery_issue = 'audio invalid', available_at = ?
        WHERE delivery_id = ?`,
    ).run(T0 + 30_000, heldUntried.deliveryId);
    db.prepare(
      `UPDATE session_input_queue
          SET attempts = 12, delivery_issue = 'provider down', available_at = ?
        WHERE delivery_id = ?`,
    ).run(T0 + 30_000, heldTried.deliveryId);
    db.prepare(
      `UPDATE session_input_queue
          SET attempts = 9, delivery_issue = 'stale lease',
              lease_owner = 'old', lease_expires_at = ?, available_at = ?
        WHERE delivery_id = ?`,
    ).run(T0 + 500, T0 + 30_000, heldExpired.deliveryId);
    db.prepare(
      `UPDATE session_input_queue
          SET attempts = 4, delivery_issue = 'in flight',
              lease_owner = 'live', lease_expires_at = ?, available_at = ?
        WHERE delivery_id = ?`,
    ).run(T0 + 60_000, T0 + 30_000, heldLeased.deliveryId);
    db.prepare("UPDATE session_input_queue SET attempts = 2, available_at = ? WHERE delivery_id = ?").run(
      T0 + 5_000,
      waiting.deliveryId,
    );
    db.prepare("UPDATE session_input_queue SET attempts = 5, available_at = ? WHERE delivery_id = ?").run(
      T0 + 5_000,
      nonComposer.deliveryId,
    );

    store.setComposerQueuePaused({ sessionKey: SESSION, paused: false, pauseReason: null, now: resumeAt });

    expect(store.get(heldUntried.deliveryId)?.attempts).toBe(0);
    expect(store.get(heldUntried.deliveryId)?.deliveryIssue).toBeUndefined();
    expect(store.get(heldUntried.deliveryId)?.availableAt).toBe(resumeAt);

    expect(store.get(heldTried.deliveryId)?.attempts).toBe(1);
    expect(store.get(heldTried.deliveryId)?.deliveryIssue).toBeUndefined();
    expect(store.get(heldTried.deliveryId)?.availableAt).toBe(resumeAt);

    expect(store.get(heldExpired.deliveryId)?.attempts).toBe(1);
    expect(store.get(heldExpired.deliveryId)?.deliveryIssue).toBeUndefined();
    expect(store.get(heldExpired.deliveryId)?.availableAt).toBe(resumeAt);

    expect(store.get(heldLeased.deliveryId)?.attempts).toBe(4);
    expect(store.get(heldLeased.deliveryId)?.deliveryIssue).toBe("in flight");
    expect(store.get(heldLeased.deliveryId)?.availableAt).toBe(T0 + 30_000);

    expect(store.get(waiting.deliveryId)?.attempts).toBe(2);
    expect(store.get(waiting.deliveryId)?.availableAt).toBe(T0 + 5_000);

    expect(store.get(nonComposer.deliveryId)?.attempts).toBe(5);
    expect(store.get(nonComposer.deliveryId)?.availableAt).toBe(T0 + 5_000);
  });
});
