import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import { createRun } from "../store/runs.js";
import {
  clearRetainedAskEventsOfEndedRuns,
  createAsk,
  markCompleted,
  retainAskEvent,
  takeRetainedAskEvent,
} from "./pending-asks.js";

// The dispatcher's sweep runs `clearRetainedAskEventsOfEndedRuns` every ten
// seconds. As a bare UPDATE on `orchestration.db`, whose connection opens with
// `PRAGMA busy_timeout = 5000`, it took the WAL write lock on every sweep even
// with nothing to drop, and when another process held that lock it sat inside
// the C call on the event-loop thread until the holder let go. The
// runtime-concurrency lane's no-transcript case caught it on 2026-10-16: a
// 1.6 to 2.2 s block at 1% CPU whenever a sweep fell inside its three-second
// cross-process holder, put on this statement by a CPU profile.
//
// The lock is held from a SEPARATE PROCESS, for the reason
// `infra/domain-events/store.contended.test.ts` gives: a synchronous write in
// this process would never let a second connection here release its lock.

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** How long the competing process holds the write lock. */
const HOLD_MS = 1_500;

/**
 * The block a busy wait of `HOLD_MS` produces, with room for the scheduler.
 * Well under `HOLD_MS`, so the old shape cannot pass by luck.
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
 * ticks beyond the interval is the block. Read through `settle()`, so a loop
 * stopped for the whole span still stamps its gap (see the domain-events
 * suite for why a ceiling on `worst` alone would pass a total stall).
 */
function startLoopLagProbe(checkMs = 25): {
  worst: () => number;
  ticks: () => number;
  settle: () => Promise<void>;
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
    settle: async () => {
      await sleep(checkMs * 3);
      clearInterval(handle);
    },
  };
}

/** A settled agent ask owned by `ownerRunId`, with its outcome kept. */
function keepOutcome(ownerRunId: string): string {
  const ask = createAsk({
    kind: "agent",
    ownerRunId,
    target: { agentId: "worker" },
    schema: {},
    hardTimeoutMs: 60_000,
  });
  markCompleted(ask.correlationId, { ok: true });
  const kept = retainAskEvent({
    id: `evt-${ask.correlationId}`,
    type: "ask.completed",
    source: "internal:agent",
    correlationId: ask.correlationId,
    payload: { ok: true },
    when: new Date().toISOString(),
  });
  expect(kept, "the fixture keeps an outcome to drop").toBe(true);
  return ask.correlationId;
}

describe("the sweep's drop of kept ask outcomes under cross-process write contention", () => {
  let root: string;
  let dbFile: string;
  let holder: ChildProcess | null = null;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "pending-asks-contended-"));
    dbFile = path.join(root, "orchestration.db");
    setOrchestrationDbPathForTests(dbFile);
    // Open and migrate before any holder exists: a first open is itself a
    // series of writes, and this measures the steady-state sweep.
    await clearRetainedAskEventsOfEndedRuns();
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

  it("takes no write lock when there is nothing to drop", { timeout: 60_000 }, async () => {
    await holdWriteLock(HOLD_MS);
    const probe = startLoopLagProbe();
    const started = Date.now();
    const dropped = await clearRetainedAskEventsOfEndedRuns();
    const spent = Date.now() - started;
    await probe.settle();

    expect(dropped).toBe(0);
    // A read in WAL mode does not wait for the writer at all.
    expect(spent).toBeLessThan(HOLD_MS / 2);
    expect(probe.worst()).toBeLessThan(BLOCK_CEILING_MS);
  });

  it("waits out the competing writer without stopping the event loop", { timeout: 60_000 }, async () => {
    const correlationId = keepOutcome("run-that-is-gone");
    await holdWriteLock(HOLD_MS);
    const probe = startLoopLagProbe();
    const started = Date.now();
    const dropped = await clearRetainedAskEventsOfEndedRuns();
    const spent = Date.now() - started;
    await probe.settle();

    // The outcome is still dropped: the tolerance for contention is unchanged.
    expect(dropped).toBe(1);
    expect(takeRetainedAskEvent(correlationId, "run-that-is-gone")).toBeNull();
    // It waited for the holder rather than failing fast...
    expect(spent).toBeGreaterThan(HOLD_MS / 2);
    // ...and it waited in JavaScript, not inside the C call.
    expect(probe.worst()).toBeLessThan(BLOCK_CEILING_MS);
    expect(probe.ticks()).toBeGreaterThan(10);
  });

  it("keeps the outcome of a run that is still live, and drops the rest once", { timeout: 30_000 }, async () => {
    // Uncontended, and the other half of the predicate: only an ended or
    // missing run's outcome goes. A run in a live status keeps its own.
    const live = createRun({
      flowName: "kept-outcome",
      flowPath: "flows/kept-outcome/FLOW.md",
      inputs: {},
      triggeredBy: { kind: "manual", ref: "test" },
      agentId: "agent-test",
      sessionId: "session-kept-outcome",
      workspaceId: "ws-test",
      projectId: DEFAULT_PROJECT_ID,
    });
    const liveAsk = keepOutcome(live.id);
    const goneAsk = keepOutcome("run-that-is-gone");

    expect(await clearRetainedAskEventsOfEndedRuns()).toBe(1);
    expect(await clearRetainedAskEventsOfEndedRuns()).toBe(0);
    expect(takeRetainedAskEvent(goneAsk, "run-that-is-gone")).toBeNull();
    expect(takeRetainedAskEvent(liveAsk, live.id)).toMatchObject({ type: "ask.completed", correlationId: liveAsk });
  });
});
