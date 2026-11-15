import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import {
  holdWriteLockFromAnotherProcess,
  startLoopHoldProbe,
  type WriteLockHolder,
} from "./contended-write.test-helpers.js";
import { DEFAULT_WRITE_SLOT_BUDGET_MS, isSqliteBusyError, runSqliteWrite } from "./write-slot.js";

// The lock is held from a SEPARATE PROCESS, for the reason
// `agents/store-busy-timeout.test.ts` gives: these opens are synchronous, so a
// second connection in this process could never release its lock while this
// thread sat inside the wait. The test would deadlock and prove the opposite
// of what it claims. The held-loop probe, and why it does not read a late tick
// as a hold, are in `contended-write.test-helpers.ts`.

const BUSY_TIMEOUT_MS = 5_000;

describe("runSqliteWrite", () => {
  let root: string;
  let holder: WriteLockHolder | null = null;
  let db: DatabaseSync | null = null;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "write-slot-"));
  });

  afterEach(() => {
    holder?.stop();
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
    holder = await holdWriteLockFromAnotherProcess(file, holdMs);

    const probe = startLoopHoldProbe();
    // Synchronous, exactly as every store's writers do it today.
    writeOneRow(conn);
    await probe.settle();

    // The whole hold lands in one unbroken block, although SQLite spends it
    // asleep rather than on the CPU: the probe counts a sleep as a hold. Asserted
    // well under the hold so the shape is what fails, not the timing of the box.
    expect(probe.worstHoldMs()).toBeGreaterThan(800);
  }, 30_000);

  it("waits out the same contention without blocking the event loop", async () => {
    const { file, conn } = openStore();
    db = conn;
    const holdMs = 1_500;
    holder = await holdWriteLockFromAnotherProcess(file, holdMs);

    const probe = startLoopHoldProbe();
    const started = Date.now();
    await runSqliteWrite({ db: conn, busyTimeoutMs: BUSY_TIMEOUT_MS, run: () => writeOneRow(conn) });
    const waited = Date.now() - started;
    await probe.settle();

    // It really did wait for the holder rather than racing past it...
    expect(waited).toBeGreaterThan(holdMs * 0.6);
    // ...and nothing held the loop while it waited, which is the point. A
    // busy-wait, a sleep or a retry loop that never yields holds it for most of
    // the wait; the cooperative wait holds it for one attempt at a time.
    expect(probe.worstHoldMs()).toBeLessThan(300);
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
