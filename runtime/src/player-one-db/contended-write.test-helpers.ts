import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";

/**
 * The two instruments every contended-write test in this tree needs: a real
 * cross-process holder of a database file's WAL writer lock, and a probe that
 * measures the event loop the way production measures it.
 *
 * Four suites had already written their own copies of both by the time this
 * lane censused the class (`player-one-db/write-slot.test.ts`,
 * `config/sessions/sessions-db-write-slot.test.ts`,
 * `sessions/session-project-change.initial-contended.test.ts`,
 * `infra/domain-events/store.contended.test.ts`). This module is the fifth
 * copy's replacement, so that a lane converting the next store writes the
 * measurement rather than the scaffolding. The existing four are deliberately
 * left alone: rewriting a passing guard to share a helper is churn, and each
 * carries the reasoning for the store it covers.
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

export type LoopLagProbe = {
  worst: () => number;
  ticks: () => number;
  settle: () => Promise<void>;
  stop: () => void;
};

/**
 * A `setInterval` cannot fire while the loop is blocked, so the gap between its
 * ticks beyond the interval IS the block -- the same quantity
 * `infra/event-loop-monitor.ts` reports as `[event-loop] blocked for Nms`.
 *
 * Read it through `settle()`, never by stopping the probe the instant the call
 * returns. A loop stopped for the WHOLE span dispatched no tick at all, so
 * `worst` is still 0 and only the tick count says what happened: a ceiling on
 * `worst` alone passes a total stall. Settling lets the overdue tick land and
 * stamp the gap, so both readings are true.
 */
export function startLoopLagProbe(checkMs = 25): LoopLagProbe {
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
    settle: async () => {
      await sleep(checkMs * 3);
      clearInterval(handle);
    },
    stop: () => clearInterval(handle),
  };
}

/** Report a measurement to the runner's stdout, past vitest's console capture. */
export function reportMeasurement(label: string, fields: Record<string, string | number>): void {
  const body = Object.entries(fields)
    .map(([key, value]) => `${key}=${value}`)
    .join(" ");
  fs.writeSync(1, `[${label}] ${body}\n`);
}
