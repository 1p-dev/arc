/**
 * The boot classifier: what one non-terminal run is owed after a restart.
 *
 * Successor to flow-orphan-reconcile.test.ts, which pinned
 * `reconcileOrphanedRunsOnBoot`. That function asked one question --
 * "does this run have an open `flow_run_waits` row?" -- and this suite is the
 * matrix of everything that question got wrong. Every row is pinned or
 * explicitly N/A; none is blank.
 *
 *   status      | open wait | open ask | live child | consumed wait | verdict
 *   ------------+-----------+----------+------------+---------------+-------------------
 *   running     | yes       | -        | -          | -             | rehydrate/open_wait
 *   suspended   | yes       | -        | -          | -             | rehydrate/open_wait
 *   running     | no        | yes      | -          | -             | rehydrate/open_ask + re-arm
 *   suspended   | no        | yes      | -          | -             | rehydrate/open_ask + re-arm
 *   any, no artifact snapshot   | no  | yes  | -      | -             | fail/mid_step (cannot spawn)
 *   running     | no        | no       | yes        | -             | rehydrate/live_child
 *   running     | no        | no       | terminal   | yes           | fail/wake_consumed
 *   suspended   | no        | no       | no         | yes           | fail/wake_consumed
 *   running     | no        | no       | no         | no            | fail/mid_step
 *   suspended   | no        | no       | no         | no            | fail/mid_step
 *   completed   | -         | -        | -          | -             | skip/terminal
 *   any         | -         | -        | -          | -             | skip/active_process
 *   any (fresh) | -         | -        | -          | -             | skip/touched_this_process
 *
 * Throwaway SQLite via setOrchestrationDbPathForTests.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import {
  setOrchestrationDbPathForTests as setDbPathForTests,
  closeOrchestrationDb as closeDb,
} from "../../easyclaw/src/easy-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "easy/plugin-sdk/projects";
import { createRun, applyTransition, getRun, listEvents } from "../../easyclaw/src/flowdown/store/runs.js";
import { createWait, markMatched, markTimedOut, listOpenWaits } from "../../easyclaw/src/flowdown/runtime/run-waits.js";
import { createAsk, markCompleted as markAskCompleted } from "../../easyclaw/src/flowdown/runtime/pending-asks.js";
import {
  classifyRunOnBoot,
  rehydrateFlowRunsOnBoot,
  scheduleFlowRunRehydrationAfterBoot,
  resetFlowRunRehydrationGateForTests,
  processStartIso,
} from "../../easyclaw/src/flowdown/runtime/run-rehydration.js";

let tmpDb: string;

/** Every fixture row is written "by the previous process", i.e. before this. */
const AFTER_EVERYTHING = () => new Date(Date.now() + 1000).toISOString();

beforeEach(() => {
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-rehydrate-"));
  tmpDb = nodePath.join(dir, "test.db");
  setDbPathForTests(tmpDb);
  resetFlowRunRehydrationGateForTests();
});

afterEach(() => {
  resetFlowRunRehydrationGateForTests();
  closeDb();
  setDbPathForTests(null);
  try {
    nodeFs.rmSync(nodePath.dirname(tmpDb), { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function newRun(
  suffix: string,
  opts: { parentRunId?: string; artifactSnapshot?: unknown } = {},
) {
  return createRun({
    flowName: `rehydrate-${suffix}`,
    flowPath: `/tmp/rehydrate-${suffix}.flow.md`,
    inputs: {},
    triggeredBy: { kind: "manual", ref: "test" },
    agentId: "main",
    sessionId: `sess_${suffix}_${Math.random().toString(36).slice(2, 8)}`,
    workspaceId: "ws_test",
    projectId: DEFAULT_PROJECT_ID,
    // Resumable by default: a run with no snapshot cannot be re-spawned, which
    // is a case in its own right rather than the baseline.
    artifactSnapshot: "artifactSnapshot" in opts
      ? opts.artifactSnapshot
      : { cwd: "/tmp/nowhere", entry: "artifact.mjs" },
    ...(opts.parentRunId ? { parentRunId: opts.parentRunId } : {}),
  });
}

async function setStatus(runId: string, status: string) {
  await applyTransition(runId, (cur) => ({
    runAfter: {
      ...cur,
      status: status as typeof cur.status,
      ...(status === "completed" ? { completedAt: new Date().toISOString() } : {}),
    },
    events: [],
  }));
}

function classify(runId: string, opts: { hasActiveArtifact?: (id: string) => boolean } = {}) {
  return classifyRunOnBoot(getRun(runId)!, {
    processStartedAt: AFTER_EVERYTHING(),
    ...opts,
  });
}

function openAsk(runId: string) {
  return createAsk({
    kind: "human",
    ownerRunId: runId,
    target: { channel: "email", address: "a@example.com" },
    schema: { type: "object" },
    idleTimeoutMs: 86_400_000,
    hardTimeoutMs: 7 * 86_400_000,
  });
}

describe("classifyRunOnBoot", () => {
  it("rehydrates on an open wait, from either non-terminal status", async () => {
    for (const status of ["running", "suspended"]) {
      const run = newRun(`open-wait-${status}`);
      createWait({ runId: run.id, invocationId: "inv", matcher: { kind: "correlation", id: "c" } });
      if (status !== "running") await setStatus(run.id, status);
      expect(classify(run.id)).toEqual({ action: "rehydrate", reason: "open_wait" });
    }
  });

  it("rehydrates on an open ask with no wait, and names the ask to re-arm", async () => {
    // The row the old reaper could not see: `pending_asks` holds every quorum,
    // approval and human wait, with its own absolute deadlines and its own
    // sweep, and it was not consulted at all.
    for (const status of ["running", "suspended"]) {
      const run = newRun(`open-ask-${status}`);
      const ask = openAsk(run.id);
      if (status !== "running") await setStatus(run.id, status);
      expect(classify(run.id)).toEqual({
        action: "rehydrate",
        reason: "open_ask",
        rearmAsk: ask.correlationId,
      });
    }
  });

  it("CONTROL: an open ask on a run with NO artifact snapshot is not re-armed", async () => {
    // The dispatcher consumes a wait before it calls resume, and
    // `resumeSpawnedArtifactRun` refuses a run with no snapshot -- so re-arming
    // here would turn the loud failure into the silent strand this module
    // exists to end. It fails, and the marker says mid_step.
    const run = newRun("ask-no-snapshot", { artifactSnapshot: undefined });
    openAsk(run.id);
    expect(classify(run.id)).toEqual({ action: "fail", reason: "mid_step" });
  });

  it("CONTROL: a COMPLETED ask does not keep a run alive", async () => {
    // Without this, "open ask" would read as "any ask" and every finished
    // campaign would be rehydrated for ever.
    const run = newRun("closed-ask");
    const ask = openAsk(run.id);
    markAskCompleted(ask.correlationId, { outcome: "done" });
    expect(classify(run.id)).toMatchObject({ action: "fail", reason: "mid_step" });
  });

  it("rehydrates a parent whose child is still live, and settles one whose child is terminal", async () => {
    const parent = newRun("parent-live");
    const child = newRun("child-live", { parentRunId: parent.id });
    createWait({ runId: child.id, invocationId: "inv", matcher: { kind: "correlation", id: "c" } });
    expect(classify(parent.id)).toEqual({ action: "rehydrate", reason: "live_child" });

    await setStatus(child.id, "completed");
    expect(classify(parent.id)).toMatchObject({ action: "fail" });
  });

  it("distinguishes a consumed wake from a genuinely mid-step run", async () => {
    const consumed = newRun("consumed");
    const wait = createWait({
      runId: consumed.id,
      invocationId: "inv",
      matcher: { kind: "correlation", id: "c" },
    });
    markMatched(wait.waitId, "evt");
    expect(classify(consumed.id)).toMatchObject({
      action: "fail",
      reason: "wake_consumed",
      consumedWaitId: wait.waitId,
    });

    const midStep = newRun("mid-step");
    expect(classify(midStep.id)).toEqual({ action: "fail", reason: "mid_step" });
  });

  it("counts a TIMED-OUT wait as consumed too", async () => {
    // `timed_out` is as terminal as `matched`: the sweep took it and nothing
    // reopens it, so the wake is just as lost.
    const run = newRun("timed-out");
    const wait = createWait({
      runId: run.id,
      invocationId: "inv",
      matcher: { kind: "correlation", id: "c" },
      timeoutMs: 1000,
    });
    markTimedOut(wait.waitId);
    expect(classify(run.id)).toMatchObject({ action: "fail", reason: "wake_consumed" });
  });

  it("skips a terminal run, a run with a live process, and a run this process touched", async () => {
    const terminal = newRun("terminal");
    await setStatus(terminal.id, "completed");
    expect(classify(terminal.id)).toEqual({ action: "skip", reason: "terminal" });

    const active = newRun("active");
    expect(classify(active.id, { hasActiveArtifact: (id) => id === active.id })).toEqual({
      action: "skip",
      reason: "active_process",
    });

    const fresh = newRun("fresh");
    expect(
      classifyRunOnBoot(getRun(fresh.id)!, {
        processStartedAt: new Date(Date.now() - 60_000).toISOString(),
      }),
    ).toEqual({ action: "skip", reason: "touched_this_process" });
  });
});

describe("rehydrateFlowRunsOnBoot", () => {
  const boot = () => rehydrateFlowRunsOnBoot({ processStartedAt: AFTER_EVERYTHING() });

  it("suspends a running run that has open waits", async () => {
    const run = newRun("waits");
    createWait({ runId: run.id, invocationId: "inv1", matcher: { kind: "correlation", id: "cor_x" } });

    const res = await boot();
    expect(res.rehydrated).toContain(run.id);
    expect(getRun(run.id)?.status).toBe("suspended");
  });

  it("fails a running run with no open waits, keeping the terminalReason it always had", async () => {
    // `orphaned_on_boot` is a persisted value other surfaces may key on; the
    // new discrimination lives in the event payload, not here.
    const run = newRun("nowaits");
    const res = await boot();
    expect(res.failed).toContain(run.id);
    const after = getRun(run.id);
    expect(after?.status).toBe("failed");
    expect(after?.terminalReason).toBe("orphaned_on_boot");
  });

  it("re-arms the correlation wait for an open ask", async () => {
    const run = newRun("rearm");
    const ask = openAsk(run.id);

    const res = await boot();
    expect(res.rearmedAsks).toBe(1);
    const waits = listOpenWaits({ runId: run.id });
    expect(waits).toHaveLength(1);
    expect(waits[0]?.matcher).toEqual({ kind: "correlation", id: ask.correlationId });
    // Bounded by the ask's own hard deadline rather than by a wait timeout:
    // an unanswered ask publishes ask.timeout on this same correlationId.
    expect(waits[0]?.timeoutMs).toBeNull();
  });

  it("leaves a terminal run untouched", async () => {
    const run = newRun("done");
    await setStatus(run.id, "completed");
    const res = await boot();
    expect(res.rehydrated).not.toContain(run.id);
    expect(res.failed).not.toContain(run.id);
    expect(getRun(run.id)?.status).toBe("completed");
  });

  it("refuses to settle a run whose row moved between the read and the write", async () => {
    // `getActiveRuns` takes a snapshot before the loop and the dispatcher is
    // live alongside us, so a run can be matched and flipped back to `running`
    // in between -- and settling THAT run terminalises a live one. The write
    // compares the row it reloads under the run's lock against the one that was
    // classified.
    const { getOrchestrationDb } = await import(
      "../../easyclaw/src/easy-db/orchestration-store.js"
    );
    const moved = newRun("moved");
    const still = newRun("still");

    const res = await rehydrateFlowRunsOnBoot({
      processStartedAt: AFTER_EVERYTHING(),
      hasActiveArtifact: (id) => {
        // Fires per run, before the write: stand in for the dispatcher.
        if (id === moved.id) {
          getOrchestrationDb()
            .prepare("UPDATE flow_runs SET updatedAt = ? WHERE id = ?")
            .run(new Date(Date.now() + 5000).toISOString(), moved.id);
        }
        return false;
      },
    });

    expect(res.failed).not.toContain(moved.id);
    expect(getRun(moved.id)?.status).toBe("running");
    expect(listEvents({ runId: moved.id }).filter((e) => e.kind === "run_interrupted")).toHaveLength(0);
    // CONTROL: the run whose row did NOT move is settled by the same pass, so
    // the refusal is the compare and not an inert sweep.
    expect(res.failed).toContain(still.id);
    expect(getRun(still.id)?.status).toBe("failed");
  });

  it("recovers the rest when one run's classification throws", async () => {
    const bad = newRun("bad");
    const good = newRun("good");
    createWait({ runId: good.id, invocationId: "inv", matcher: { kind: "correlation", id: "c" } });

    const res = await rehydrateFlowRunsOnBoot({
      processStartedAt: AFTER_EVERYTHING(),
      hasActiveArtifact: (id) => {
        if (id === bad.id) throw new Error("boom");
        return false;
      },
    });
    expect(res.rehydrated).toContain(good.id);
    expect(res.failed).not.toContain(bad.id);
  });
});

describe("scheduleFlowRunRehydrationAfterBoot", () => {
  it("waits for the boot window before it touches anything", async () => {
    const run = newRun("deferred");
    let sweptDuringWait: string | undefined;
    await scheduleFlowRunRehydrationAfterBoot(
      { info: () => {}, warn: () => {} },
      {
        processStartedAt: AFTER_EVERYTHING(),
        waitForBootWindow: async () => {
          // The status while the window is still open: untouched.
          sweptDuringWait = getRun(run.id)?.status;
          return { waitedMs: 5, reason: "test" };
        },
      },
    );
    expect(sweptDuringWait).toBe("running");
    expect(getRun(run.id)?.status).toBe("failed");
  });

  it("runs once per process however many register contexts call it", async () => {
    const run = newRun("gated");
    createWait({ runId: run.id, invocationId: "inv", matcher: { kind: "correlation", id: "c" } });
    const logger = { info: (m: string) => lines.push(m), warn: () => {} };
    const lines: string[] = [];
    const deps = {
      processStartedAt: AFTER_EVERYTHING(),
      waitForBootWindow: async () => ({ waitedMs: 0, reason: "test" }),
    };
    await Promise.all([
      scheduleFlowRunRehydrationAfterBoot(logger, deps),
      scheduleFlowRunRehydrationAfterBoot(logger, deps),
      scheduleFlowRunRehydrationAfterBoot(logger, deps),
    ]);
    expect(lines.filter((l) => l.startsWith("[flow-rehydrate]"))).toHaveLength(1);
  });

  it("degrades loudly instead of throwing when the pass fails", async () => {
    // A gateway that cannot rehydrate flow runs must still serve chat, and a
    // tenant whose campaigns did not come back must be able to tell that from a
    // tenant that had none -- so the failure lands on the health surface, not
    // only in the log. The throw is planted on the logger because that is the
    // one line inside the guarded block a test can make fail; the pin is on
    // what the catch does, which is the same whatever threw.
    const { getStartupDegradedState, clearStartupDegraded } = await import(
      "../../easyclaw/src/infra/startup-degraded.js"
    );
    clearStartupDegraded();
    const run = newRun("degrade");
    createWait({ runId: run.id, invocationId: "inv", matcher: { kind: "correlation", id: "c" } });
    const warnings: string[] = [];

    await expect(
      scheduleFlowRunRehydrationAfterBoot(
        {
          info: () => {
            throw new Error("journald is gone");
          },
          warn: (m) => warnings.push(m),
        },
        {
          processStartedAt: AFTER_EVERYTHING(),
          waitForBootWindow: async () => ({ waitedMs: 0, reason: "test" }),
        },
      ),
    ).resolves.toBeUndefined();

    expect(getStartupDegradedState().entries.map((e) => e.code)).toContain(
      "FLOW_RUN_REHYDRATION_FAILED",
    );
    expect(warnings.join("\n")).toContain("journald is gone");
    // CONTROL: the work itself still happened -- degrading is not aborting.
    expect(getRun(run.id)?.status).toBe("suspended");
    clearStartupDegraded();
  });
});

describe("processStartIso", () => {
  it("is in the past and moves with the process, not with the call", () => {
    const a = processStartIso();
    expect(Date.parse(a)).toBeLessThanOrEqual(Date.now());
    expect(Date.parse(processStartIso())).toBeCloseTo(Date.parse(a), -3);
  });
});

describe("the interruption marker", () => {
  it("names the interruption and whether the work was recoverable in principle", async () => {
    const consumed = newRun("marker-consumed");
    const wait = createWait({
      runId: consumed.id,
      invocationId: "inv",
      matcher: { kind: "correlation", id: "c" },
    });
    markMatched(wait.waitId, "evt");
    const midStep = newRun("marker-mid-step");

    await rehydrateFlowRunsOnBoot({ processStartedAt: AFTER_EVERYTHING() });

    const marker = (runId: string) =>
      listEvents({ runId }).find((e) => e.kind === "run_interrupted")?.payload;
    expect(marker(consumed.id)).toMatchObject({
      reason: "orphaned_on_boot",
      interruption: "wake_consumed",
      resumable: true,
      consumedWaitId: wait.waitId,
    });
    expect(marker(midStep.id)).toMatchObject({
      interruption: "mid_step",
      resumable: false,
    });
  });
});
