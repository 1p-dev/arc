import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { appendDomainEvent } from "./store.js";
import type { DomainEvent } from "./types.js";

// The 0.3.195 shakedown's abnormality N2, and the reason it survived four
// event-loop fixes.
//
// `orchestration.db` opens with `PRAGMA busy_timeout = 5000`, which is a
// sleep-retry loop inside the C call on the thread that runs the event loop.
// The 193 lane took `1p.db` off it and the 194 lane took `sessions.db` off
// it; a wrapper for this connection was added and then removed as caller-less,
// on the reading that "no orchestration write is reached from an async caller".
//
// `appendDomainEvent` is that caller, and it is on the write path of EVERY
// mutation in the product: the `sqlite-store` sink is the first INLINE sink on
// the domain-event bus, so `publishDomainEvent` runs this INSERT synchronously,
// on the stack of whichever handler emitted the event. In the 0.3.195 capture
// every one of the eight `session_index.setProject` responses -- on a session
// with no transcript, under load and on a quiet box alike -- is followed on the
// very next line by an `[event-loop] blocked` warning of comparable size.
//
// The lock is held from a SEPARATE PROCESS for the reason
// `session-project-change.initial-contended.test.ts` gives: the write is
// synchronous, so a second connection in this process could never release its
// lock while the thread sat inside the wait.

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** How long the competing process holds the write lock. */
const HOLD_MS = 1_500;

/**
 * The block a busy wait of `HOLD_MS` produces, with room for the scheduler.
 * Well under `HOLD_MS`, so the RED case cannot pass by luck, and well over what
 * a single uncontended INSERT costs.
 */
const BLOCK_CEILING_MS = 400;

function lockScript(file: string, marker: string, holdMs: number): string {
  return `
    const { DatabaseSync } = require("node:sqlite");
    const fs = require("node:fs");
    const db = new DatabaseSync(${JSON.stringify(file)});
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("CREATE TABLE IF NOT EXISTS lock_probe (k TEXT PRIMARY KEY);");
    db.exec("BEGIN IMMEDIATE;");
    db.exec("INSERT OR REPLACE INTO lock_probe (k) VALUES ('held');");
    fs.writeFileSync(${JSON.stringify(marker)}, "held");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${holdMs});
    db.exec("COMMIT;");
    db.close();
  `;
}

/**
 * A `setInterval` cannot fire while the loop is blocked, so the gap between its
 * ticks beyond the interval IS the block -- the same quantity
 * `infra/event-loop-monitor.ts` reports as `[event-loop] blocked for Nms`.
 *
 * Read it through `settle()`, never by stopping the probe the instant the call
 * returns. A loop that was stopped for the WHOLE span dispatched no tick at
 * all, so `worst` is still 0 and only the tick count says what happened -- a
 * ceiling on `worst` alone passes a total stall. Settling lets the overdue tick
 * land and stamp the gap, so both readings are true.
 */
function startLoopLagProbe(checkMs = 25): {
  worst: () => number;
  ticks: () => number;
  settle: () => Promise<void>;
  stop: () => void;
} {
  let worst = 0;
  let ticks = 0;
  let last = Date.now();
  const handle = setInterval(() => {
    const now = Date.now();
    const lag = now - last - checkMs;
    last = now;
    ticks += 1;
    if (lag > worst) {
      worst = lag;
    }
  }, checkMs);
  return {
    worst: () => worst,
    ticks: () => ticks,
    /** Let the overdue tick land, then stop, so `worst` carries the block. */
    settle: async () => {
      await sleep(checkMs * 3);
      clearInterval(handle);
    },
    stop: () => clearInterval(handle),
  };
}

function event(entityId: string): DomainEvent {
  return {
    type: "session_index.updated",
    scopeKey: "session_index",
    entityType: "session_index",
    entityId,
    createdAt: new Date().toISOString(),
    payload: { action: "project" },
  } as DomainEvent;
}

describe("appendDomainEvent under cross-process write contention", () => {
  let root: string;
  let dbFile: string;
  let holder: ChildProcess | null = null;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "domain-event-contended-"));
    dbFile = path.join(root, "orchestration.db");
    setOrchestrationDbPathForTests(dbFile);
    // Open and migrate before the holder exists: a first open is itself a
    // series of writes, and this measures the steady-state append.
    void appendDomainEvent(event("warmup"));
  });

  afterEach(() => {
    holder?.kill();
    holder = null;
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  /** Start the holder and return once its lock is genuinely taken. */
  async function holdWriteLock(holdMs: number): Promise<void> {
    const marker = `${dbFile}.locked`;
    holder = spawn(process.execPath, ["-e", lockScript(dbFile, marker, holdMs)], { stdio: "ignore" });
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(marker)) {
      if (Date.now() > deadline) {
        throw new Error("the lock holder never took its lock");
      }
      if (holder.exitCode !== null) {
        throw new Error(`the lock holder exited early (${holder.exitCode})`);
      }
      await sleep(20);
    }
  }

  it("waits out the competing writer without stopping the event loop", { timeout: 60_000 }, async () => {
    await holdWriteLock(HOLD_MS);
    const probe = startLoopLagProbe();
    const started = Date.now();
    const seq = await appendDomainEvent(event("contended"));
    const spent = Date.now() - started;
    await probe.settle();

    fs.writeSync(1, `[domain-event append] spent=${spent}ms worstBlock=${probe.worst()}ms ticks=${probe.ticks()}\n`);

    // The event still lands: the tolerance for contention is unchanged.
    expect(seq).toBeGreaterThan(0);
    // It waited for the holder rather than failing fast...
    expect(spent).toBeGreaterThan(HOLD_MS / 2);
    // ...and it waited in JavaScript, not inside the C call.
    expect(probe.worst()).toBeLessThan(BLOCK_CEILING_MS);
    // A blocked loop cannot dispatch a timer: ticks are the control that the
    // probe was alive at all, and the readiness probe with it.
    expect(probe.ticks()).toBeGreaterThan(10);
  });

  it(
    "CONTROL: the same INSERT on the pragma stops the loop for the whole contention",
    { timeout: 60_000 },
    async () => {
      // The shape this file exists to end, driven directly so the instrument is
      // proved able to fail. This is byte-for-byte what `appendDomainEvent` did
      // before the write slot: one synchronous statement on a connection whose
      // `busy_timeout` is 5000, from an `async` caller.
      const { getOrchestrationDb } = await import("../../player-one-db/orchestration-store.js");
      const db = getOrchestrationDb();
      await holdWriteLock(HOLD_MS);
      const probe = startLoopLagProbe();
      const started = Date.now();
      let threw: unknown;
      try {
        db.prepare(
          `INSERT INTO domain_events (type, scopeKey, entityType, entityId, payload, createdAt)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run("session_index.updated", "session_index", "session_index", "control", null, new Date().toISOString());
      } catch (error) {
        threw = error;
      }
      const spent = Date.now() - started;
      await probe.settle();

      fs.writeSync(
        1,
        `[domain-event append CONTROL] spent=${spent}ms worstBlock=${probe.worst()}ms ticks=${probe.ticks()} threw=${threw ? "yes" : "no"}\n`,
      );

      expect(spent).toBeGreaterThan(HOLD_MS / 2);
      expect(probe.worst()).toBeGreaterThan(HOLD_MS / 2);
      expect(probe.ticks()).toBeLessThan(10);
    },
  );

  it("an uncontended append is unchanged", { timeout: 30_000 }, async () => {
    const probe = startLoopLagProbe();
    const started = Date.now();
    const seq = await appendDomainEvent(event("uncontended"));
    const spent = Date.now() - started;
    await probe.settle();
    expect(seq).toBeGreaterThan(0);
    expect(spent).toBeLessThan(1_000);
    expect(probe.worst()).toBeLessThan(BLOCK_CEILING_MS);
  });
});
