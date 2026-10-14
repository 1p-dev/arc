/**
 * Flow runs survive a platform restart (operator ruling, 2026-09-02).
 *
 * The shape of the pin: build a run on disk, suspend it on a persisted wait,
 * RESTART the runtime -- every timer, every in-memory map, every subscription
 * goes, and only the SQLite file survives -- then boot the same way
 * `install.ts` does (dispatcher first, rehydration after the boot window) and
 * prove the run comes back and finishes.
 *
 * Only the artifact SPAWN is doubled, at the module boundary the dispatcher
 * actually binds (`resumeRunner.js`). The double does what a real artifact
 * does when its work is done -- settles the run `completed` -- so the pin can
 * end on the run's own terminal state rather than on "someone called resume".
 * Everything between (the store, both wait tables, the matcher, the sweep, the
 * bus, the classifier) runs real, because the defect these pins exist for lived
 * in the JOIN between them and not in any one of them.
 *
 * What was red at head before this series (proven by probe, and by the two
 * cases marked RED-AT-HEAD below):
 *   - a run holding an open quorum/approval ASK was failed `orphaned_on_boot`,
 *     because the reaper's resumability test read `flow_run_waits` alone;
 *   - a run whose wake had been CONSUMED sat `suspended` for ever, never
 *     resumed, never failed, counted as live and visible to nobody.
 * What was already green and is pinned here for the first time: a deadline
 * recomputed from a persisted ABSOLUTE time fires after the downtime instead of
 * restarting its clock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";

// The artifact spawn, doubled at the module the dispatcher binds. Settling the
// run is what the real artifact's exit does (settleArtifactExit0 -> completed
// when no waits remain), so the pin can assert on the run rather than on a spy.
const spawned = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }));
vi.mock("../../runtime/src/gateway/player-one-registrations/runtime/resumeRunner.js", () => ({
  resumeArtifactRun: vi.fn(async (params: Record<string, unknown>) => {
    spawned.calls.push(params);
    const { applyTransition } = await import("../../runtime/src/flowdown/store/runs.js");
    const { listOpenWaits } = await import("../../runtime/src/flowdown/runtime/run-waits.js");
    const runId = String(params.runId);
    if (listOpenWaits({ runId }).length > 0) return; // yielded again, still waiting
    await applyTransition(runId, (current) => ({
      runAfter: {
        ...current,
        status: "completed",
        completedAt: new Date().toISOString(),
        terminalReason: "completed",
      },
      events: [],
    }));
  }),
}));

import {
  setOrchestrationDbPathForTests as setDbPathForTests,
  closeOrchestrationDb as closeDb,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "player-one/plugin-sdk/projects";
import { createRun, applyTransition, getRun, listEvents } from "../../runtime/src/flowdown/store/runs.js";
import { createWait, getWait, markMatched, listOpenWaits } from "../../runtime/src/flowdown/runtime/run-waits.js";
import { createAsk, markCompleted as markAskCompleted } from "../../runtime/src/flowdown/runtime/pending-asks.js";
import { getInternalBus, publishEvent } from "../../runtime/src/flowdown/runtime/event-bus.js";
import {
  startDispatcher,
  stopDispatcher,
} from "../../runtime/src/gateway/player-one-registrations/runtime/dispatcher.js";
import {
  scheduleFlowRunRehydrationAfterBoot,
  resetFlowRunRehydrationGateForTests,
} from "../../runtime/src/flowdown/runtime/run-rehydration.js";

const DISPATCHER_STARTED = "__dispatcherV4Started";
const SWEEP_INTERVAL_MS = 10_000;

let tmpDb: string;
let logger: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> };

beforeEach(() => {
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-restart-"));
  tmpDb = nodePath.join(dir, "test.db");
  setDbPathForTests(tmpDb);
  spawned.calls.length = 0;
  logger = { info: vi.fn(), warn: vi.fn() };
  killTheProcess();
  vi.useFakeTimers();
});

afterEach(() => {
  killTheProcess();
  vi.useRealTimers();
  closeDb();
  setDbPathForTests(null);
  try {
    nodeFs.rmSync(nodePath.dirname(tmpDb), { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

/**
 * Everything a restart destroys. The DB file is deliberately NOT touched: the
 * whole question is what survives on disk, so the fixture must be honest about
 * which side of the line each piece of state is on.
 */
function killTheProcess(): void {
  stopDispatcher(); // the 10s sweep interval
  delete (globalThis as Record<string, unknown>)[DISPATCHER_STARTED];
  getInternalBus().removeAllListeners("runtime_v4.event"); // the bus subscription
  resetFlowRunRehydrationGateForTests(); // the once-per-process boot gate
}

/**
 * Boot, in `install.ts`'s order: the dispatcher starts inside the boot window,
 * rehydration waits for the window to clear and runs after it.
 *
 * `processStartedAt` is passed rather than derived because that IS the restart:
 * everything already on disk was written by the previous process, so it must
 * predate this one. Production derives the same instant from `process.uptime()`.
 */
async function bootRuntime(downtimeMs = 1000): Promise<void> {
  // The downtime is not decoration. `updatedAt` is millisecond-resolution, so a
  // restart taken in the same millisecond as the last write is indistinguishable
  // from this process's own work and the guard skips the row -- which is correct
  // in production (a same-millisecond row IS this process's) and useless in a
  // fixture that writes and reboots in one tick. Advancing the clock is what a
  // real restart does.
  await vi.advanceTimersByTimeAsync(downtimeMs);
  const processStartedAt = new Date().toISOString();
  startDispatcher({ on() {}, logger } as never);
  await scheduleFlowRunRehydrationAfterBoot(logger, {
    hasActiveArtifact: () => false,
    processStartedAt,
    waitForBootWindow: async () => ({ waitedMs: 0, reason: "test" }),
  });
}

/** One turn of the dispatcher's sweep. */
async function tickSweep(times = 1): Promise<void> {
  await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL_MS * times + 1);
}

function newRun(suffix: string) {
  return createRun({
    flowName: `restart-${suffix}`,
    flowPath: `/tmp/restart-${suffix}.flow.md`,
    inputs: {},
    triggeredBy: { kind: "manual", ref: "pin" },
    agentId: "main",
    sessionId: `sess_${suffix}`,
    workspaceId: "ws_pin",
    projectId: DEFAULT_PROJECT_ID,
    artifactSnapshot: { cwd: "/tmp/nowhere", entry: "artifact.mjs" },
  });
}

async function suspend(runId: string): Promise<void> {
  await applyTransition(runId, (c) => ({ runAfter: { ...c, status: "suspended" }, events: [] }));
}

function interruptionEvents(runId: string) {
  return listEvents({ runId }).filter((e) => e.kind === "run_interrupted");
}

describe("a flow run suspended on a persisted wait survives a restart", () => {
  it("HEADLINE: a multi-day approval wait re-arms after a restart and the run completes", async () => {
    // A campaign suspended on a human approval: the ask is durable and so is
    // the correlation wait that subscribes to its answer.
    const run = newRun("approval");
    const ask = createAsk({
      kind: "human",
      ownerRunId: run.id,
      target: { channel: "email", address: "approver@example.com" },
      goal: "approve the spend",
      schema: { type: "object" },
      idleTimeoutMs: 2 * 86_400_000,
      hardTimeoutMs: 7 * 86_400_000,
    });
    createWait({
      runId: run.id,
      invocationId: "inv_approval",
      matcher: { kind: "correlation", id: ask.correlationId },
    });
    await suspend(run.id);

    // --- the platform restarts, days later ---
    killTheProcess();
    await bootRuntime();

    // The run is still suspended and still listening: the subscription is the
    // DB row, so there was never anything in memory to lose.
    expect(getRun(run.id)?.status).toBe("suspended");
    expect(listOpenWaits({ runId: run.id })).toHaveLength(1);

    // The approver replies.
    markAskCompleted(ask.correlationId, { outcome: "approved" });
    publishEvent({
      type: "ask.completed",
      source: "internal:mediator",
      correlationId: ask.correlationId,
      payload: { outcome: "approved" },
    });
    await vi.advanceTimersByTimeAsync(1);

    expect(spawned.calls).toHaveLength(1);
    expect(spawned.calls[0]?.runId).toBe(run.id);
    expect(getRun(run.id)?.status).toBe("completed");
  });

  it("a deadline that EXPIRED during the downtime fires on the first sweep, not silently skipped", async () => {
    // The deadline is a persisted ABSOLUTE wallclock, so the downtime counts
    // against it. An elapsed-relative timer would restart its clock here and
    // the run would sit for another full period.
    const run = newRun("expired-timer");
    const firedAt = new Date(Date.now() - 3 * 86_400_000).toISOString();
    const wait = createWait({
      runId: run.id,
      invocationId: "inv_timer",
      matcher: { kind: "timer", at: firedAt },
    });
    expect(getWait(wait.waitId)?.awakeAt).toBe(firedAt); // absolute, on disk
    await suspend(run.id);

    killTheProcess();
    await bootRuntime();
    expect(spawned.calls).toHaveLength(0); // nothing fires before a sweep runs
    await tickSweep();

    expect(spawned.calls).toHaveLength(1);
    expect(getRun(run.id)?.status).toBe("completed");
  });

  it("an expired deadline fires ONCE, not once per missed interval and not again next boot", async () => {
    // The anti-loop half of "expired during downtime fires immediately". The
    // wait is a week overdue; a runtime that replayed the missed intervals, or
    // that re-fired what it had already fired, would wake this run over and
    // over for ever. Firing marks the row `matched`, which is terminal, and the
    // sweep only ever selects `open`.
    const run = newRun("fire-once");
    createWait({
      runId: run.id,
      invocationId: "inv_timer",
      matcher: { kind: "timer", at: new Date(Date.now() - 7 * 86_400_000).toISOString() },
    });
    await suspend(run.id);

    killTheProcess();
    await bootRuntime();
    await tickSweep(20); // twenty sweeps, a week of missed hourly intervals
    expect(spawned.calls).toHaveLength(1);

    // And a second restart does not re-fire it either.
    killTheProcess();
    await bootRuntime();
    await tickSweep(5);
    expect(spawned.calls).toHaveLength(1);
  });

  it("CONTROL: a deadline still in the future does NOT fire on the same sweep", async () => {
    // Without this the case above passes for a runtime that wakes everything.
    const run = newRun("future-timer");
    createWait({
      runId: run.id,
      invocationId: "inv_timer",
      matcher: { kind: "timer", at: new Date(Date.now() + 3 * 86_400_000).toISOString() },
    });
    await suspend(run.id);

    killTheProcess();
    await bootRuntime();
    await tickSweep(3);

    expect(spawned.calls).toHaveLength(0);
    expect(getRun(run.id)?.status).toBe("suspended");
  });

  it("RED-AT-HEAD: a run interrupted holding an open ask has its subscription re-registered", async () => {
    // The artifact was killed between `rt.askHuman` and the `rt.await` that
    // subscribes to it, so the question is durable and answerable but nothing
    // is listening. The old reaper read `flow_run_waits` alone, found none, and
    // failed the run `orphaned_on_boot`.
    const run = newRun("ask-no-wait");
    const ask = createAsk({
      kind: "human",
      ownerRunId: run.id,
      target: { channel: "email", address: "approver@example.com" },
      goal: "approve the spend",
      schema: { type: "object" },
      idleTimeoutMs: 2 * 86_400_000,
      hardTimeoutMs: 7 * 86_400_000,
    });
    // left `running` by the crash, with no wait row at all
    expect(listOpenWaits({ runId: run.id })).toHaveLength(0);

    killTheProcess();
    await bootRuntime();

    expect(getRun(run.id)?.status).toBe("suspended");
    const rearmed = listOpenWaits({ runId: run.id });
    expect(rearmed).toHaveLength(1);
    expect(rearmed[0]?.matcher).toEqual({ kind: "correlation", id: ask.correlationId });

    markAskCompleted(ask.correlationId, { outcome: "approved" });
    publishEvent({
      type: "ask.completed",
      source: "internal:mediator",
      correlationId: ask.correlationId,
      payload: { outcome: "approved" },
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(getRun(run.id)?.status).toBe("completed");
  });

  it("a parent awaiting a live child is rehydrated, not settled", async () => {
    const parent = newRun("parent");
    const child = createRun({
      flowName: "restart-child",
      flowPath: "/tmp/restart-child.flow.md",
      inputs: {},
      triggeredBy: { kind: "manual", ref: "pin" },
      agentId: "main",
      sessionId: "sess_child",
      workspaceId: "ws_pin",
      projectId: DEFAULT_PROJECT_ID,
      parentRunId: parent.id,
    });
    createWait({ runId: child.id, invocationId: "inv_c", matcher: { kind: "correlation", id: "cor_c" } });
    await suspend(child.id);

    killTheProcess();
    await bootRuntime();

    expect(getRun(parent.id)?.status).toBe("suspended");
    expect(getRun(parent.id)?.terminalReason).toBeUndefined();
  });
});

describe("a run with nothing outstanding is settled, and says why", () => {
  it("CONTROL: a genuinely mid-step run is still cleaned", async () => {
    // The reaper's original job, unchanged: no wait, no ask, no child, and no
    // wake was ever consumed. Its process is gone and nothing will finish it.
    const run = newRun("mid-step");

    killTheProcess();
    await bootRuntime();

    const after = getRun(run.id);
    expect(after?.status).toBe("failed");
    expect(after?.terminalReason).toBe("orphaned_on_boot");
    const [event] = interruptionEvents(run.id);
    expect(event?.payload).toMatchObject({ interruption: "mid_step", resumable: false });
  });

  it("RED-AT-HEAD: a suspended run whose wake was consumed is failed loudly, not left invisible", async () => {
    // The dispatcher took the wait (`matched` is terminal; no sweep reopens it)
    // and handed it to a process that died with the runtime. At head this run
    // sat `suspended` with nothing listening: not reaped, but never resumed
    // either, and counted as live for ever.
    const run = newRun("consumed-wake");
    const wait = createWait({
      runId: run.id,
      invocationId: "inv_consumed",
      matcher: { kind: "correlation", id: "cor_consumed" },
    });
    await suspend(run.id);
    markMatched(wait.waitId, "evt_reply");

    killTheProcess();
    await bootRuntime();

    const after = getRun(run.id);
    expect(after?.status).toBe("failed");
    const [event] = interruptionEvents(run.id);
    expect(event?.payload).toMatchObject({
      interruption: "wake_consumed",
      resumable: true,
      consumedWaitId: wait.waitId,
      statusBefore: "suspended",
    });
  });
});

describe("restarting twice changes nothing the first restart already settled", () => {
  it("is idempotent across a double restart", async () => {
    const suspended = newRun("idem-suspended");
    createWait({
      runId: suspended.id,
      invocationId: "inv_i",
      matcher: { kind: "timer", at: new Date(Date.now() - 60_000).toISOString() },
    });
    await suspend(suspended.id);
    const dead = newRun("idem-dead");

    killTheProcess();
    await bootRuntime();
    const afterFirst = { suspended: getRun(suspended.id)?.status, dead: getRun(dead.id)?.status };

    killTheProcess();
    await bootRuntime();

    expect({ suspended: getRun(suspended.id)?.status, dead: getRun(dead.id)?.status }).toEqual(
      afterFirst,
    );
    // One settlement, not two: a second `run_interrupted` on the same run would
    // mean the second boot re-settled a run the first had already finished.
    expect(interruptionEvents(dead.id)).toHaveLength(1);

    // And the surviving run is still driveable after both restarts.
    await tickSweep();
    expect(getRun(suspended.id)?.status).toBe("completed");
  });

  it("CONTROL: a run this process has already touched is left to this process", async () => {
    // Rehydration runs AFTER the boot window, by which time the dispatcher has
    // been live for seconds and may have consumed a wait and spawned a resume.
    // Classifying such a run would fail one that is actively resuming.
    const run = newRun("touched");
    const wait = createWait({
      runId: run.id,
      invocationId: "inv_t",
      matcher: { kind: "correlation", id: "cor_t" },
    });
    await suspend(run.id);
    markMatched(wait.waitId, "evt_reply"); // would classify as wake_consumed -> failed

    killTheProcess();
    const { rehydrateFlowRunsOnBoot } = await import(
      "../../runtime/src/flowdown/runtime/run-rehydration.js"
    );

    // Touched by this process: skipped.
    const skipped = await rehydrateFlowRunsOnBoot({
      hasActiveArtifact: () => false,
      processStartedAt: new Date(Date.now() - 60_000).toISOString(),
    });
    expect(skipped.failed).not.toContain(run.id);
    expect(getRun(run.id)?.status).toBe("suspended");

    // The control that the guard is what did it, not an inert classifier: the
    // same row, classified as the previous process's, IS settled.
    const settled = await rehydrateFlowRunsOnBoot({
      hasActiveArtifact: () => false,
      processStartedAt: new Date(Date.now() + 1000).toISOString(),
    });
    expect(settled.failed).toContain(run.id);
    expect(getRun(run.id)?.status).toBe("failed");
  });
});
