import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  holdWriteLockFromAnotherProcess,
  reportMeasurement,
  startLoopHoldProbe,
  type WriteLockHolder,
} from "../../player-one-db/contended-write.test-helpers.js";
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
// `player-one-db/contended-write.test-helpers.ts` gives: a synchronous write in
// this process would never let a second connection here release its lock.

/** How long the competing process holds the write lock. */
const HOLD_MS = 1_500;

/**
 * The longest the loop may be held while the sweep waits. Well under
 * `HOLD_MS`, so a wait inside the C call cannot pass.
 */
const BLOCK_CEILING_MS = 400;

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
  let holder: WriteLockHolder | null = null;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "pending-asks-contended-"));
    dbFile = path.join(root, "orchestration.db");
    setOrchestrationDbPathForTests(dbFile);
    // Open and migrate before any holder exists: a first open is itself a
    // series of writes, and this measures the steady-state sweep.
    await clearRetainedAskEventsOfEndedRuns();
  });

  afterEach(() => {
    holder?.stop();
    holder = null;
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  it("takes no write lock when there is nothing to drop", { timeout: 60_000 }, async () => {
    holder = await holdWriteLockFromAnotherProcess(dbFile, HOLD_MS);
    const probe = startLoopHoldProbe();
    const started = Date.now();
    const dropped = await clearRetainedAskEventsOfEndedRuns();
    const spent = Date.now() - started;
    await probe.settle();

    reportMeasurement("kept-outcome sweep, nothing to drop", {
      spent,
      held: probe.worstHoldMs(),
      lag: probe.worstLagMs(),
    });

    expect(dropped).toBe(0);
    // A read in WAL mode does not wait for the writer at all.
    expect(spent).toBeLessThan(HOLD_MS / 2);
    expect(probe.worstHoldMs()).toBeLessThan(BLOCK_CEILING_MS);
  });

  it("waits out the competing writer without stopping the event loop", { timeout: 60_000 }, async () => {
    const correlationId = keepOutcome("run-that-is-gone");
    holder = await holdWriteLockFromAnotherProcess(dbFile, HOLD_MS);
    const probe = startLoopHoldProbe();
    const started = Date.now();
    const dropped = await clearRetainedAskEventsOfEndedRuns();
    const spent = Date.now() - started;
    await probe.settle();

    reportMeasurement("kept-outcome sweep", { spent, held: probe.worstHoldMs(), lag: probe.worstLagMs() });

    // The outcome is still dropped: the tolerance for contention is unchanged.
    expect(dropped).toBe(1);
    expect(takeRetainedAskEvent(correlationId, "run-that-is-gone")).toBeNull();
    // It waited for the holder rather than failing fast...
    expect(spent).toBeGreaterThan(HOLD_MS / 2);
    // ...and it waited in JavaScript, not inside the C call.
    expect(probe.worstHoldMs()).toBeLessThan(BLOCK_CEILING_MS);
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
