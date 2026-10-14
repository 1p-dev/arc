import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeSessionsDb,
  dbReadEntry,
  dbUpsertEntry,
  runSessionsDbWrite,
  SESSIONS_DB_BUSY_TIMEOUT_MS,
  setSessionsDbPathForTests,
} from "./sessions-db.js";
import type { SessionEntry } from "./types.js";

// The per-turn session write, measured against a real competing writer.
//
// `sessions.db` opens with `PRAGMA busy_timeout = 5000`. That is not a hint: it
// is a sleep-retry loop inside the C call, on the thread that runs the event
// loop. Every ordinary webchat turn makes several writes through
// `dbUpsertEntry`, and on this platform another PROCESS can hold the WAL
// single-writer lock -- a CLI invocation, a sandboxed runtime principal, an
// `player-one-vault` wrapper. The 0.3.194 shakedown's burst window carried
// `[event-loop] blocked` warnings of 2027, 1828, 1706 and 1201 ms around four
// concurrent turns, with a readiness probe lost to them.
//
// The lock is held from a SEPARATE PROCESS, for the reason
// `agents/store-busy-timeout.test.ts` gives: these writes are synchronous, so a
// second connection in this process could never release its lock while the
// thread sat inside the wait. The test would deadlock and prove the opposite of
// what it claims.

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
 * The measure that matters. A `setInterval` cannot fire while the loop is
 * blocked, so the gap between its ticks beyond the interval IS the block -- the
 * same instrument `infra/event-loop-monitor.ts` reports in production as
 * `[event-loop] blocked for Nms`.
 */
function startLoopLagProbe(checkMs = 25): { worst: () => number; ticks: () => number; stop: () => void } {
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
  return { worst: () => worst, ticks: () => ticks, stop: () => clearInterval(handle) };
}

const STORE_PATH = "/state/agents/main/sessions/sessions.json";
const SESSION_KEY = "agent:main:write-slot";

let stamp = 1_700_000_000_000;

/** A distinct row each time: `updatedAt` is an indexed column, so it round-trips. */
function entry(): SessionEntry {
  stamp += 1;
  return { updatedAt: stamp } as SessionEntry;
}

describe("sessions.db writes under cross-process contention", () => {
  let root: string;
  let dbFile: string;
  let holder: ChildProcess | null = null;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "sessions-db-write-slot-"));
    dbFile = path.join(root, "sessions.db");
    setSessionsDbPathForTests(dbFile);
    // Open and migrate before the holder exists: a first open is itself a
    // series of writes, and this test is about the steady-state hot path.
    dbUpsertEntry(STORE_PATH, `${SESSION_KEY}:seed`, entry());
  });

  afterEach(() => {
    holder?.kill();
    holder = null;
    closeSessionsDb();
    setSessionsDbPathForTests(null);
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

  it("RED: the pragma's wait stops the event loop for the whole contention", async () => {
    await holdWriteLock(1_500);
    const probe = startLoopLagProbe();
    const startedAt = Date.now();
    // Exactly how every session write reached the store before this lane.
    dbUpsertEntry(STORE_PATH, SESSION_KEY, entry());
    const spentMs = Date.now() - startedAt;
    await sleep(60);
    probe.stop();

    expect(spentMs).toBeGreaterThan(800);
    // The loop was gone for the whole wait: no timer fired, so no readiness
    // probe could have been answered either.
    expect(probe.worst()).toBeGreaterThan(800);
    expect(probe.ticks()).toBeLessThan(20);
  }, 30_000);

  it("GREEN: the same upsert waits out the same contention without blocking the loop", async () => {
    await holdWriteLock(1_500);
    const probe = startLoopLagProbe();
    const startedAt = Date.now();
    const written = entry();
    const wrote = await runSessionsDbWrite(() => dbUpsertEntry(STORE_PATH, SESSION_KEY, written));
    const spentMs = Date.now() - startedAt;
    probe.stop();

    expect(wrote).toBe(true);
    // It really waited -- it did not race past the contention.
    expect(spentMs).toBeGreaterThan(900);
    // And the loop kept running the whole time.
    expect(probe.worst()).toBeLessThan(300);
    expect(probe.ticks()).toBeGreaterThan(20);
    // The row landed, which is the point of waiting at all.
    expect(dbReadEntry(STORE_PATH, SESSION_KEY)?.updatedAt).toBe(written.updatedAt);
  }, 30_000);

  it("succeeds at once when nothing is holding the lock", async () => {
    const probe = startLoopLagProbe();
    const startedAt = Date.now();
    const wrote = await runSessionsDbWrite(() => dbUpsertEntry(STORE_PATH, SESSION_KEY, entry()));
    const spentMs = Date.now() - startedAt;
    probe.stop();

    expect(wrote).toBe(true);
    expect(spentMs).toBeLessThan(200);
    expect(probe.worst()).toBeLessThan(200);
  }, 30_000);

  it("a holder that outlives the budget still raises the busy error the pragma raised", async () => {
    await holdWriteLock(3_000);
    const probe = startLoopLagProbe();
    await expect(
      runSessionsDbWrite(() => dbUpsertEntry(STORE_PATH, SESSION_KEY, entry()), { budgetMs: 400 }),
    ).rejects.toThrowError();
    probe.stop();

    // The control that this is a change of BLOCKING and not of tolerance: the
    // loop stayed alive through the refusal too.
    expect(probe.worst()).toBeLessThan(300);
  }, 30_000);

  it("the default budget is the busy timeout it replaces", () => {
    expect(SESSIONS_DB_BUSY_TIMEOUT_MS).toBe(5_000);
  });
});
