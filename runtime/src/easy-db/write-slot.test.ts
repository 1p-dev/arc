import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireNodeSqlite } from "../memory/sqlite.js";
import { DEFAULT_WRITE_SLOT_BUDGET_MS, isSqliteBusyError, runSqliteWrite } from "./write-slot.js";

// The lock is held from a SEPARATE PROCESS, for the reason
// `agents/store-busy-timeout.test.ts` gives: these opens are synchronous, so a
// second connection in this process could never release its lock while this
// thread sat inside the wait. The test would deadlock and prove the opposite
// of what it claims.

const BUSY_TIMEOUT_MS = 5_000;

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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The measure that matters. A `setInterval` cannot fire while the loop is
 * blocked, so the gap between its ticks beyond the interval IS the block --
 * the same instrument `infra/event-loop-monitor.ts` reports in production as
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

describe("runSqliteWrite", () => {
  let root: string;
  let holder: ChildProcess | null = null;
  let db: DatabaseSync | null = null;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "write-slot-"));
  });

  afterEach(() => {
    holder?.kill();
    holder = null;
    try {
      db?.close();
    } catch {
      // already closed
    }
    db = null;
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  /** A seeded WAL database plus a connection configured the way the stores are. */
  function openStore(): { file: string; conn: DatabaseSync } {
    const sqlite = requireNodeSqlite();
    const file = path.join(root, "store.db");
    const seed = new sqlite.DatabaseSync(file);
    seed.exec("PRAGMA journal_mode = WAL;");
    seed.exec("CREATE TABLE IF NOT EXISTS rows (k TEXT PRIMARY KEY, v TEXT);");
    seed.close();
    const conn = new sqlite.DatabaseSync(file);
    conn.exec("PRAGMA journal_mode = WAL;");
    conn.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
    return { file, conn };
  }

  /** Start the holder and return once its lock is genuinely taken. */
  async function holdWriteLock(file: string, holdMs: number): Promise<void> {
    const marker = `${file}.locked`;
    holder = spawn(process.execPath, ["-e", lockScript(file, marker, holdMs)], { stdio: "ignore" });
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

  /** The write both halves of the comparison perform. */
  function writeOneRow(conn: DatabaseSync): void {
    conn.exec("BEGIN IMMEDIATE");
    try {
      conn.prepare("INSERT OR REPLACE INTO rows (k, v) VALUES (?, ?)").run("a", "1");
      conn.exec("COMMIT");
    } catch (error) {
      try {
        conn.exec("ROLLBACK");
      } catch {
        // no transaction open
      }
      throw error;
    }
  }

  // ── The defect, and the fix, on the same contention ─────────────────────

  it("the pragma's wait stops the event loop for the whole contention", async () => {
    const { file, conn } = openStore();
    db = conn;
    const holdMs = 1_500;
    await holdWriteLock(file, holdMs);

    const probe = startLoopLagProbe();
    // Synchronous, exactly as every store's writers do it today.
    writeOneRow(conn);
    await sleep(100);
    probe.stop();

    // The whole hold lands in one unbroken block. Asserted well under the hold
    // so the shape is what fails, not the timing of the box.
    expect(probe.worst()).toBeGreaterThan(800);
  }, 30_000);

  it("waits out the same contention without blocking the event loop", async () => {
    const { file, conn } = openStore();
    db = conn;
    const holdMs = 1_500;
    await holdWriteLock(file, holdMs);

    const probe = startLoopLagProbe();
    const started = Date.now();
    await runSqliteWrite({ db: conn, busyTimeoutMs: BUSY_TIMEOUT_MS, run: () => writeOneRow(conn) });
    const waited = Date.now() - started;
    await sleep(100);
    probe.stop();

    // It really did wait for the holder rather than racing past it...
    expect(waited).toBeGreaterThan(holdMs * 0.6);
    // ...and the loop kept running throughout, which is the point.
    expect(probe.worst()).toBeLessThan(300);
    expect(probe.ticks()).toBeGreaterThan(20);
    // ...and the write landed.
    expect(conn.prepare("SELECT v FROM rows WHERE k = ?").get("a")).toMatchObject({ v: "1" });
  }, 30_000);

  it("leaves the connection's configured busy timeout in place afterwards", async () => {
    const { conn } = openStore();
    db = conn;
    await runSqliteWrite({ db: conn, busyTimeoutMs: BUSY_TIMEOUT_MS, run: () => writeOneRow(conn) });
    expect(conn.prepare("PRAGMA busy_timeout").get()).toMatchObject({ timeout: BUSY_TIMEOUT_MS });
  });

  it("restores it after a failure too", async () => {
    const { conn } = openStore();
    db = conn;
    await expect(
      runSqliteWrite({
        db: conn,
        busyTimeoutMs: BUSY_TIMEOUT_MS,
        run: () => {
          throw new Error("not a busy error");
        },
      }),
    ).rejects.toThrow("not a busy error");
    expect(conn.prepare("PRAGMA busy_timeout").get()).toMatchObject({ timeout: BUSY_TIMEOUT_MS });
  });

  // ── Retry, budget and passthrough, with the clock and the sleep injected ──

  it("retries a busy failure and returns the first success", async () => {
    const { conn } = openStore();
    db = conn;
    const busy = Object.assign(new Error("database is locked"), { errcode: 5 });
    let attempts = 0;
    const slept: number[] = [];

    const result = await runSqliteWrite({
      db: conn,
      busyTimeoutMs: BUSY_TIMEOUT_MS,
      sleep: async (ms) => {
        slept.push(ms);
      },
      random: () => 0,
      run: () => {
        attempts += 1;
        if (attempts < 4) {
          throw busy;
        }
        return "written";
      },
    });

    expect(result).toBe("written");
    expect(attempts).toBe(4);
    // Backed off between attempts rather than spinning.
    expect(slept).toEqual([5, 10, 20]);
  });

  it("gives up at the budget and raises the busy error the pragma would have raised", async () => {
    const { conn } = openStore();
    db = conn;
    const busy = Object.assign(new Error("database is locked"), { errcode: 5 });
    let clock = 0;
    let attempts = 0;

    await expect(
      runSqliteWrite({
        db: conn,
        busyTimeoutMs: BUSY_TIMEOUT_MS,
        budgetMs: 100,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        random: () => 0,
        run: () => {
          attempts += 1;
          throw busy;
        },
      }),
    ).rejects.toBe(busy);

    // It kept trying for the budget rather than giving up on the first refusal.
    expect(attempts).toBeGreaterThan(1);
  });

  it("defaults its budget to the busy timeout it replaces", () => {
    expect(DEFAULT_WRITE_SLOT_BUDGET_MS).toBe(BUSY_TIMEOUT_MS);
  });

  it("rethrows a non-busy error on the first attempt without retrying", async () => {
    const { conn } = openStore();
    db = conn;
    let attempts = 0;
    const boom = Object.assign(new Error("constraint failed"), { errcode: 19 });

    await expect(
      runSqliteWrite({
        db: conn,
        busyTimeoutMs: BUSY_TIMEOUT_MS,
        run: () => {
          attempts += 1;
          throw boom;
        },
      }),
    ).rejects.toBe(boom);
    expect(attempts).toBe(1);
  });
});

describe("isSqliteBusyError", () => {
  it("matches on the primary result code, not the message", () => {
    // SQLITE_BUSY and SQLITE_LOCKED, whatever the library calls them.
    expect(isSqliteBusyError(Object.assign(new Error("anything at all"), { errcode: 5 }))).toBe(true);
    expect(isSqliteBusyError(Object.assign(new Error("anything at all"), { errcode: 6 }))).toBe(true);
    // The control: the message alone is not enough, because a message is not
    // a contract and a busy that arrives worded differently must still match.
    expect(isSqliteBusyError(new Error("database is locked"))).toBe(false);
    expect(isSqliteBusyError(Object.assign(new Error("constraint failed"), { errcode: 19 }))).toBe(false);
    expect(isSqliteBusyError(null)).toBe(false);
    expect(isSqliteBusyError(undefined)).toBe(false);
  });
});
