import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { __testing as gatewayTesting, transcriptHasSessionInputDelivery } from "./gateway.js";
import { createSessionInputDeliveryService } from "./service.js";
import { createSessionInputQueueStore } from "./store.js";
import type { QueuedSessionInput } from "./types.js";

/**
 * A row's proof that it is already in its transcript, read back to the row's own queue time (A-1125-36). On 25 Nov 2026
 * the Arc lead's "go" to the Ops lead started a turn at 13:51, the 13:56 restart cut that turn after it had written
 * 1.78 MB, the 1 MiB tail no longer held the row, and the boot ran it a second time at 14:02.
 */

const tempDirs: string[] = [];
const MINUTE = 60_000;
const QUEUED_AT = Date.parse("2026-11-25T12:51:20.000Z");

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeTranscript(lines: unknown[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-input-read-back-"));
  tempDirs.push(dir);
  const transcript = path.join(dir, "session.jsonl");
  fs.writeFileSync(transcript, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  return transcript;
}

const at = (offsetMs: number): string => new Date(QUEUED_AT + offsetMs).toISOString();

/** A turn's own writing after its prompt: `count` lines of `bytes` each, stamped after the row was queued. */
function turnOutput(count: number, bytes: number, fromMs = MINUTE): unknown[] {
  return Array.from({ length: count }, (_, index) => ({
    type: "message",
    timestamp: at(fromMs + index * 1000),
    message: { role: "toolResult", content: "r".repeat(bytes) },
  }));
}

function row(createdAt: number, attempts = 0): QueuedSessionInput {
  return {
    deliveryId: "delivery-go",
    sessionKey: "agent:ops-manager:subagent:lead",
    idempotencyKey: "teammate:toolu_go",
    inputKind: "user",
    payload: { version: 1, input: { kind: "user", text: "Arc lead: go, target 077a5d2027." } },
    attempts,
    availableAt: createdAt,
    createdAt,
    updatedAt: createdAt,
  };
}

const prompt = {
  type: "message",
  timestamp: at(1000),
  message: { role: "user", content: "Arc lead: go, target 077a5d2027.", clientMessageId: "teammate:toolu_go" },
};

describe("a row's read-back to its queue time", () => {
  it("finds a row its turn wrote more than the tail after, so a restart does not run it again", async () => {
    const transcript = writeTranscript([prompt, ...turnOutput(9, 200_000)]);
    expect(fs.statSync(transcript).size).toBeGreaterThan(1024 * 1024 + 500_000);
    // The tail alone misses it, as the boot's check did at 14:02.
    expect(transcriptHasSessionInputDelivery(transcript, "teammate:toolu_go")).toBe(false);
    await expect(
      gatewayTesting.hasOrRepairPersistedSessionInput({ item: row(QUEUED_AT), transcriptPath: transcript }),
    ).resolves.toBe(true);
  });

  it("stops at a line older than the row: a row cannot be in its transcript before it was queued", () => {
    const older = { type: "message", timestamp: at(-10 * MINUTE), message: { role: "user", content: "earlier" } };
    const transcript = writeTranscript([...turnOutput(8, 200_000, -60 * MINUTE), older, ...turnOutput(2, 1000)]);
    const scan = gatewayTesting.scanTranscriptSessionInputDeliveries(transcript, ["teammate:toolu_go"], QUEUED_AT);
    expect(scan.found.size).toBe(0);
    expect(scan.covered).toBe(true);
  });

  it("keeps the tail-only read when no queue time is given", () => {
    const transcript = writeTranscript([prompt, ...turnOutput(9, 200_000)]);
    const scan = gatewayTesting.scanTranscriptSessionInputDeliveries(transcript, ["teammate:toolu_go"]);
    expect(scan.found.size).toBe(0);
    expect(scan.covered).toBe(false);
  });

  // A-1125-34's own case: a send queued before a restart waits behind older rows, never tried, and must still arrive.
  it("replays a row queued before the restart, never tried, that the read-back proves absent", async () => {
    const older = { type: "message", timestamp: at(-10 * MINUTE), message: { role: "user", content: "earlier" } };
    const transcript = writeTranscript([older, ...turnOutput(9, 200_000)]);
    const warn = vi.fn();
    await expect(
      gatewayTesting.hasOrRepairPersistedSessionInput({
        item: row(QUEUED_AT),
        transcriptPath: transcript,
        processStartedAt: QUEUED_AT + 17 * MINUTE,
        log: { warn },
      }),
    ).resolves.toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it("dispatches a row it proves absent", async () => {
    const transcript = writeTranscript(turnOutput(3, 1000));
    await expect(
      gatewayTesting.hasOrRepairPersistedSessionInput({ item: row(QUEUED_AT), transcriptPath: transcript }),
    ).resolves.toBe(false);
  });
});

describe("a row the read-back cannot prove absent", () => {
  // Newer than the row all the way past the cap, with the row itself beyond it.
  const pastTheCap = () => writeTranscript([prompt, ...turnOutput(6, 100_000)]);
  const maxBytes = 300_000;

  it("is not run again when it crossed a restart, and the skip is logged with why", async () => {
    const warn = vi.fn();
    await expect(
      gatewayTesting.hasOrRepairPersistedSessionInput({
        item: row(QUEUED_AT),
        transcriptPath: pastTheCap(),
        processStartedAt: QUEUED_AT + 5 * MINUTE,
        maxBytes,
        log: { warn },
      }),
    ).resolves.toBe(true);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).toMatch(
      /evt=session-input-replay-skipped deliveryId=delivery-go .*reason=transcript-not-read-back-to-row queuedAt=2026-11-25T12:51:20.000Z readBytes=300000/u,
    );
  });

  it("is not run again after a failed attempt in this process either", async () => {
    const warn = vi.fn();
    await expect(
      gatewayTesting.hasOrRepairPersistedSessionInput({
        item: row(QUEUED_AT, 1),
        transcriptPath: pastTheCap(),
        processStartedAt: QUEUED_AT - MINUTE,
        maxBytes,
        log: { warn },
      }),
    ).resolves.toBe(true);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("is not run again after retryComposerItem lowers a tried row's attempts to 1", async () => {
    const DatabaseSync = requireNodeSqlite().DatabaseSync;
    const db = new DatabaseSync(":memory:");
    try {
      migratePlayerOneDb(db);
      const store = createSessionInputQueueStore(db);
      const sessionKey = "agent:main:webchat:retry-keeps-may-have-run";
      const queued = store.enqueueComposerMessage({
        delivery: {
          sessionKey,
          idempotencyKey: "teammate:toolu_go",
          input: { kind: "user", text: "Arc lead: go, target 077a5d2027." },
          steerMode: "defer",
        },
        steerMode: "defer",
        now: QUEUED_AT,
      });
      db.prepare(
        "UPDATE session_input_queue SET attempts = ?, delivery_issue = ?, last_error = ? WHERE delivery_id = ?",
      ).run(12, "All models unavailable", "All models unavailable", queued.deliveryId);

      const retried = store.retryComposerItem({
        sessionKey,
        idempotencyKey: "teammate:toolu_go",
        now: QUEUED_AT + MINUTE,
      });
      expect(retried.retried).toBe(true);
      const item = store.findComposerItemByKey(sessionKey, "teammate:toolu_go");
      expect(item).toBeDefined();
      if (!item) {
        throw new Error("retried composer item missing");
      }
      expect(item.attempts).toBe(1);

      const warn = vi.fn();
      await expect(
        gatewayTesting.hasOrRepairPersistedSessionInput({
          item,
          transcriptPath: pastTheCap(),
          processStartedAt: QUEUED_AT - MINUTE,
          maxBytes,
          log: { warn },
        }),
      ).resolves.toBe(true);
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      db.close();
    }
  });

  it("is dispatched when it was queued in this process and never tried: it cannot have run", async () => {
    const warn = vi.fn();
    await expect(
      gatewayTesting.hasOrRepairPersistedSessionInput({
        item: row(QUEUED_AT),
        transcriptPath: pastTheCap(),
        processStartedAt: QUEUED_AT - MINUTE,
        maxBytes,
        log: { warn },
      }),
    ).resolves.toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("progressive tail chunks and stat-keyed repeat cache", () => {
  it("reads at most 64 KiB on a 4 MB+ transcript when the target key is in the last 8 KiB", () => {
    const transcript = writeTranscript([...turnOutput(22, 200_000, -30 * MINUTE), prompt, ...turnOutput(2, 1_000)]);
    expect(fs.statSync(transcript).size).toBeGreaterThan(4 * 1024 * 1024);

    let totalBytesRead = 0;
    const realReadSync = fs.readSync;
    const spy = vi.spyOn(fs, "readSync").mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
      const n = realReadSync(...args);
      totalBytesRead += n;
      return n;
    }) as typeof fs.readSync);
    try {
      const scan = gatewayTesting.scanTranscriptSessionInputDeliveries(transcript, ["teammate:toolu_go"], QUEUED_AT);
      expect(scan.found.has("teammate:toolu_go")).toBe(true);
      expect(scan.covered).toBe(true);
      expect(totalBytesRead).toBeLessThanOrEqual(64 * 1024);
    } finally {
      spy.mockRestore();
    }
  });

  it("reads at most 64 KiB on a 4 MB+ transcript when a line older than since - 60s sits in the last 8 KiB", () => {
    const older = { type: "message", timestamp: at(-5 * MINUTE), message: { role: "user", content: "older" } };
    const transcript = writeTranscript([...turnOutput(22, 200_000, -30 * MINUTE), older, ...turnOutput(2, 1_000)]);
    expect(fs.statSync(transcript).size).toBeGreaterThan(4 * 1024 * 1024);

    let totalBytesRead = 0;
    const realReadSync = fs.readSync;
    const spy = vi.spyOn(fs, "readSync").mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
      const n = realReadSync(...args);
      totalBytesRead += n;
      return n;
    }) as typeof fs.readSync);
    try {
      const scan = gatewayTesting.scanTranscriptSessionInputDeliveries(transcript, ["teammate:toolu_go"], QUEUED_AT);
      expect(scan.found.size).toBe(0);
      expect(scan.covered).toBe(true);
      expect(totalBytesRead).toBeLessThanOrEqual(64 * 1024);
    } finally {
      spy.mockRestore();
    }
  });

  it("short-circuits repeat scans on an unchanged file stat with 0 bytes read and invalidates on append for the same key", () => {
    const older = { type: "message", timestamp: at(-5 * MINUTE), message: { role: "user", content: "older" } };
    const transcript = writeTranscript([
      ...turnOutput(22, 200_000, -30 * MINUTE),
      older,
      prompt,
      ...turnOutput(2, 1_000),
    ]);

    const first = gatewayTesting.scanTranscriptSessionInputDeliveries(transcript, ["teammate:toolu_go"], QUEUED_AT);
    expect(first.found.has("teammate:toolu_go")).toBe(true);
    expect(first.covered).toBe(true);

    // Mutating the returned Set must not corrupt the cache.
    first.found.add("poison-key");

    // Cache an absent-and-covered scan for K (the A-1125-36 double-send direction).
    const absentKey = "teammate:toolu_absent_then_appended";
    const initialAbsent = gatewayTesting.scanTranscriptSessionInputDeliveries(transcript, [absentKey], QUEUED_AT);
    expect(initialAbsent.found.has(absentKey)).toBe(false);
    expect(initialAbsent.covered).toBe(true);

    let bytesRead = 0;
    const realReadSync = fs.readSync;
    const spy = vi.spyOn(fs, "readSync").mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
      const n = realReadSync(...args);
      bytesRead += n;
      return n;
    }) as typeof fs.readSync);
    try {
      const second = gatewayTesting.scanTranscriptSessionInputDeliveries(transcript, ["teammate:toolu_go"], QUEUED_AT);
      expect(second.found.has("teammate:toolu_go")).toBe(true);
      expect(second.found.has("poison-key")).toBe(false);
      expect(second.covered).toBe(true);
      expect(bytesRead).toBe(0);

      const repeatAbsent = gatewayTesting.scanTranscriptSessionInputDeliveries(transcript, [absentKey], QUEUED_AT);
      expect(repeatAbsent.found.has(absentKey)).toBe(false);
      expect(repeatAbsent.covered).toBe(true);
      expect(bytesRead).toBe(0);

      // Appending K must invalidate the cached absent result for that exact same key K.
      const appendedPrompt = {
        type: "message",
        timestamp: at(5 * MINUTE),
        message: { role: "user", content: "follow-up", clientMessageId: absentKey },
      };
      fs.appendFileSync(transcript, `${JSON.stringify(appendedPrompt)}\n`);
      const afterAppend = gatewayTesting.scanTranscriptSessionInputDeliveries(transcript, [absentKey], QUEUED_AT);
      expect(afterAppend.found.has(absentKey)).toBe(true);
      expect(afterAppend.covered).toBe(true);
      expect(bytesRead).toBeGreaterThan(0);
      expect(bytesRead).toBeLessThanOrEqual(64 * 1024);
    } finally {
      spy.mockRestore();
    }
  });

  it("does not store a scan in the cache when fstat changes between lstat, open, and after-read", () => {
    const transcript = writeTranscript([...turnOutput(10, 200_000, -30 * MINUTE), prompt, ...turnOutput(2, 1_000)]);
    const realFstatSync = fs.fstatSync;
    const realReadSync = fs.readSync;

    // 1. After-read fstat drifts from pre-open lstat -> must not cache under the pre-open stat key.
    let fstatCalls = 0;
    const afterDriftSpy = vi.spyOn(fs, "fstatSync").mockImplementation(((
      fd: number,
      options?: Parameters<typeof fs.fstatSync>[1],
    ) => {
      const stat = realFstatSync(fd, options as { bigint: true });
      fstatCalls += 1;
      if (fstatCalls === 2) {
        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
          size: stat.size + 64n,
        });
      }
      return stat;
    }) as typeof fs.fstatSync);
    try {
      const first = gatewayTesting.scanTranscriptSessionInputDeliveries(transcript, ["teammate:toolu_go"], QUEUED_AT);
      expect(first.found.has("teammate:toolu_go")).toBe(true);
      expect(fstatCalls).toBe(2);
    } finally {
      afterDriftSpy.mockRestore();
    }

    let readsAfterDrift = 0;
    const readSpyAfter = vi.spyOn(fs, "readSync").mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
      const n = realReadSync(...args);
      readsAfterDrift += n;
      return n;
    }) as typeof fs.readSync);
    try {
      const second = gatewayTesting.scanTranscriptSessionInputDeliveries(transcript, ["teammate:toolu_go"], QUEUED_AT);
      expect(second.found.has("teammate:toolu_go")).toBe(true);
      expect(readsAfterDrift).toBeGreaterThan(0);
    } finally {
      readSpyAfter.mockRestore();
    }

    // 2. Open fstat drifts from pre-open lstat -> must not cache under the pre-open stat key.
    const transcript2 = writeTranscript([...turnOutput(10, 200_000, -30 * MINUTE), prompt, ...turnOutput(2, 1_000)]);
    let openFstatCalls = 0;
    const openDriftSpy = vi.spyOn(fs, "fstatSync").mockImplementation(((
      fd: number,
      options?: Parameters<typeof fs.fstatSync>[1],
    ) => {
      const stat = realFstatSync(fd, options as { bigint: true });
      openFstatCalls += 1;
      if (openFstatCalls === 1) {
        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
          size: stat.size + 64n,
        });
      }
      return stat;
    }) as typeof fs.fstatSync);
    try {
      const first = gatewayTesting.scanTranscriptSessionInputDeliveries(transcript2, ["teammate:toolu_go"], QUEUED_AT);
      expect(first.found.has("teammate:toolu_go")).toBe(true);
      expect(openFstatCalls).toBe(2);
    } finally {
      openDriftSpy.mockRestore();
    }

    let readsAfterOpenDrift = 0;
    const readSpyOpen = vi.spyOn(fs, "readSync").mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
      const n = realReadSync(...args);
      readsAfterOpenDrift += n;
      return n;
    }) as typeof fs.readSync);
    try {
      const second = gatewayTesting.scanTranscriptSessionInputDeliveries(transcript2, ["teammate:toolu_go"], QUEUED_AT);
      expect(second.found.has("teammate:toolu_go")).toBe(true);
      expect(readsAfterOpenDrift).toBeGreaterThan(0);
    } finally {
      readSpyOpen.mockRestore();
    }
  });

  it("still walks progressively across 64 KiB -> 256 KiB -> 1 MiB chunks up to 64 MiB to find a key 2 MB back", () => {
    const transcript = writeTranscript([prompt, ...turnOutput(11, 200_000)]);
    expect(fs.statSync(transcript).size).toBeGreaterThan(2 * 1024 * 1024);

    const chunkReads: number[] = [];
    const realReadSync = fs.readSync;
    const spy = vi.spyOn(fs, "readSync").mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
      const n = realReadSync(...args);
      chunkReads.push(n);
      return n;
    }) as typeof fs.readSync);
    try {
      const scan = gatewayTesting.scanTranscriptSessionInputDeliveries(transcript, ["teammate:toolu_go"], QUEUED_AT);
      expect(scan.found.has("teammate:toolu_go")).toBe(true);
      expect(scan.covered).toBe(true);
      expect(chunkReads.slice(0, 3)).toEqual([64 * 1024, 256 * 1024, 1024 * 1024]);
    } finally {
      spy.mockRestore();
    }
  });

  it("delivers a gated consumeOnClaim waking message once after a restart even when no transcript file exists yet", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-input-coc-restart-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "1p.db");
    const missingTranscript = path.join(dir, "fresh-session-missing.jsonl");
    const DatabaseSync = requireNodeSqlite().DatabaseSync;

    // Before restart: enqueue consumeOnClaim wake while streamGate reports the computer at cap.
    const db1 = new DatabaseSync(dbPath);
    migratePlayerOneDb(db1);
    const store1 = createSessionInputQueueStore(db1);
    let waitEnteredResolve!: () => void;
    const waitEntered = new Promise<void>((resolve) => {
      waitEnteredResolve = resolve;
    });
    const service1 = createSessionInputDeliveryService({
      store: store1,
      hasPersisted: () => false,
      trySteer: () => false,
      runTurn: vi.fn(async () => {}),
      appendFailureNotice: vi.fn(async () => {}),
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      now: () => QUEUED_AT,
      pollMs: 60_000,
      streamGate: {
        check: () => ({
          kind: "wait",
          wait: (signal) => {
            waitEnteredResolve();
            return new Promise((resolve) => {
              signal.addEventListener("abort", () => resolve({ outcome: "aborted" }), { once: true });
            });
          },
        }),
      },
    });
    service1.start();
    const request = {
      sessionKey: "agent:coder:acp:fresh-restart-wake",
      idempotencyKey: "wake-fresh-1",
      consumeOnClaim: true as const,
      input: { kind: "system" as const, type: "connection-status" as const, text: "First turn wake after restart" },
    };
    expect(service1.deliver(request).status).toBe("queued");
    await service1.drainNow();
    await waitEntered;
    service1.stop();
    await service1.waitForIdle();
    db1.close();

    // After restart: reopen the same file DB with a later processStartedAt and real replay-guard check on a missing transcript.
    const db2 = new DatabaseSync(dbPath);
    const store2 = createSessionInputQueueStore(db2);
    const warn = vi.fn();
    const delivered: string[] = [];
    const restartedAt = QUEUED_AT + 5 * MINUTE;
    const service2 = createSessionInputDeliveryService({
      store: store2,
      hasPersisted: (item) =>
        gatewayTesting.hasOrRepairPersistedSessionInput({
          item,
          transcriptPath: missingTranscript,
          processStartedAt: restartedAt,
          log: { warn },
        }),
      trySteer: () => false,
      runTurn: vi.fn(async (item, _signal, onDispatchStart) => {
        onDispatchStart();
        delivered.push(item.payload.input.text);
      }),
      appendFailureNotice: vi.fn(async () => {}),
      logger: { debug: vi.fn(), info: vi.fn(), warn },
      now: () => restartedAt + 1_000,
      pollMs: 60_000,
      streamGate: { check: () => ({ kind: "proceed" }) },
    });
    service2.start();
    try {
      await service2.drainNow();
      await service2.waitForIdle();
      expect(delivered).toEqual(["First turn wake after restart"]);
      expect(warn).not.toHaveBeenCalled();
      expect(store2.countQueued("agent:coder:acp:fresh-restart-wake")).toBe(0);
      expect(service2.deliveryStatus(request).status).toBe("processed");
    } finally {
      service2.stop();
      await service2.waitForIdle();
      db2.close();
    }
  });
});
