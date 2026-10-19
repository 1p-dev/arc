import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import { performance } from "node:perf_hooks";

/**
 * The two instruments every contended-write test in this tree needs: a real
 * cross-process holder of a database file's WAL writer lock, and a probe that
 * says how long the event loop was held while a write waited for it.
 *
 * The `*.contended.test.ts` suites for routing, the chat catalogue, domain
 * events and kept ask outcomes, and `write-slot.test.ts`, take both from here.
 * Older suites that still carry their own copies, with a wall-clock lag probe,
 * are `config/sessions/sessions-db-write-slot.test.ts` and the
 * `sessions/session-project-change.*contended.test.ts` files.
 *
 * The lock is held from a SEPARATE PROCESS, always, and the reason is not
 * fastidiousness. These writes are synchronous, so a second connection inside
 * this process could never release its lock while the thread sat inside the
 * wait -- the test would deadlock and prove the opposite of what it claims.
 */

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

export type WriteLockHolder = { stop: () => void };

/**
 * Take the write lock on `file` from another process and return only once it
 * is genuinely held, so a test that starts measuring cannot race the holder's
 * own startup and measure an uncontended write by accident.
 */
export async function holdWriteLockFromAnotherProcess(file: string, holdMs: number): Promise<WriteLockHolder> {
  const marker = `${file}.locked`;
  try {
    fs.rmSync(marker, { force: true });
  } catch {
    // best effort
  }
  const holder: ChildProcess = spawn(process.execPath, ["-e", lockScript(file, marker, holdMs)], { stdio: "ignore" });
  const deadline = Date.now() + 10_000;
  while (!fs.existsSync(marker)) {
    if (Date.now() > deadline) {
      holder.kill();
      throw new Error("the lock holder never took its lock");
    }
    if (holder.exitCode !== null) {
      throw new Error(`the lock holder exited early (${holder.exitCode})`);
    }
    await sleep(20);
  }
  return {
    stop: () => {
      holder.kill();
    },
  };
}

export type LoopHoldProbe = {
  /** The longest time the loop was held between two readings. Assert on this. */
  worstHoldMs: () => number;
  /**
   * The worst wall-clock lateness of a tick. For reports only: it also counts
   * the time the thread waited for a CPU, so asserting on it measures the
   * runner (a 651 ms tick on a loaded battery runner, with nothing held).
   */
  worstLagMs: () => number;
  /** Let an overdue tick land, then stop, taking a last reading. */
  settle: () => Promise<void>;
};

/**
 * How long the event loop was HELD between two ticks of an interval, which is
 * not how late the interval ran.
 *
 * A late tick is not proof of a hold. On a busy machine the loop can sit idle
 * in its poll with the timer due while its thread waits for a CPU, and the tick
 * then runs late with nothing in this process holding anything. The old
 * wall-clock probe failed `write-slot.test.ts` that way on a loaded battery
 * runner (651 ms against a 300 ms ceiling, run 39267402957) with the
 * cooperative wait intact.
 *
 * So each gap is counted as the loop's active time from
 * `performance.eventLoopUtilization()`: the time it spent anywhere but waiting
 * in its poll. Waiting there, CPU starvation included, is idle and does not
 * count. A synchronous wait does count, whatever it is made of: a busy-wait
 * burns the time on the thread, SQLite's `busy_timeout` and `Atomics.wait`
 * sleep through it, and all three keep the loop out of its poll. Thread CPU
 * time would miss the two sleeps, and the sleep inside `busy_timeout` is the
 * defect these suites exist for.
 *
 * A thread stopped by the scheduler in the middle of a callback still counts,
 * which is what a ceiling's margin is for: a cooperative wait holds the loop
 * for a few milliseconds at a time, a blocking one for the whole contention.
 * How often the interval ticked is not offered, because it counts the runner's
 * spare CPU rather than anything the code did.
 *
 * The last reading is taken when the probe stops, so a loop held for the whole
 * span, with no tick dispatched at all, still reports the hold.
 */
export function startLoopHoldProbe(checkMs = 25): LoopHoldProbe {
  let worstHoldMs = 0;
  let worstLagMs = 0;
  let lastUtilization = performance.eventLoopUtilization();
  let lastTickAt = performance.now();
  const read = () => {
    const utilization = performance.eventLoopUtilization();
    worstHoldMs = Math.max(worstHoldMs, performance.eventLoopUtilization(utilization, lastUtilization).active);
    lastUtilization = utilization;
  };
  const handle = setInterval(() => {
    read();
    const now = performance.now();
    worstLagMs = Math.max(worstLagMs, now - lastTickAt - checkMs);
    lastTickAt = now;
  }, checkMs);
  return {
    worstHoldMs: () => Math.round(worstHoldMs),
    worstLagMs: () => Math.round(worstLagMs),
    settle: async () => {
      await sleep(checkMs * 3);
      clearInterval(handle);
      read();
    },
  };
}

/** Report a measurement to the runner's stdout, past vitest's console capture. */
export function reportMeasurement(label: string, fields: Record<string, string | number>): void {
  const body = Object.entries(fields)
    .map(([key, value]) => `${key}=${value}`)
    .join(" ");
  fs.writeSync(1, `[${label}] ${body}\n`);
}
