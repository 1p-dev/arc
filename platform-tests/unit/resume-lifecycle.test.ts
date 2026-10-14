/**
 * Regression for the chained-ask resume bug (v6 conductor / general spawned
 * shapes). settleArtifactExit0 is the shared close-handler tail for a clean
 * (exit 0) artifact process — used by BOTH the start and resume paths:
 *   - open waits remain → the artifact yielded, so move the run to `suspended`
 *     (the dispatcher resumes it on the next match);
 *   - none             → it finished, so settle `completed` (idempotent).
 *
 * The bug: the RESUME close handler used to only emit artifact_yielded and
 * never transitioned the run. A resume that suspended AGAIN on a fresh ask (a
 * chained ask) was left in `running` forever and never woke — the second ask's
 * completion had no `suspended` run to resume. These tests drive the full
 * start → resume → re-suspend → resume → complete lifecycle through the real
 * registry + wait store (throwaway SQLite), proving the run is `suspended`
 * between every yield and `completed` only at the end.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { setOrchestrationDbPathForTests as setDbPathForTests, closeOrchestrationDb as closeDb } from "../../runtime/src/player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "player-one/plugin-sdk/projects";
import { createRun, applyTransition, getRun, listEvents } from "../../runtime/src/flowdown/store/runs.js";
import { createWait, markMatched, listOpenWaits } from "../../runtime/src/flowdown/runtime/run-waits.js";
import { settleArtifactExit0 } from "../../runtime/src/flowdown/runtime/artifact-runner.js";

let tmpDb: string;

beforeEach(() => {
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "resume-life-"));
  tmpDb = nodePath.join(dir, "test.db");
  setDbPathForTests(tmpDb);
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  try {
    nodeFs.rmSync(nodePath.dirname(tmpDb), { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function newRun() {
  return createRun({
    flowName: "resume-life",
    flowPath: "/tmp/resume-life.flow.md",
    inputs: {},
    triggeredBy: { kind: "manual", ref: "test" },
    agentId: "main",
    sessionId: `sess_${Math.random().toString(36).slice(2, 8)}`,
    workspaceId: "ws_test",
    projectId: DEFAULT_PROJECT_ID,
  });
}

function addAsk(runId: string, id: string) {
  return createWait({ runId, invocationId: `inv_${id}`, matcher: { kind: "correlation", id } as any });
}

// Mimic the resume spawn: a suspended run flips back to `running` for the
// duration of the resume process (resumeSpawnedArtifactRun does this).
async function toRunning(runId: string) {
  await applyTransition(runId, (cur) => ({ runAfter: { ...cur, status: "running" }, events: [] }));
}

describe("settleArtifactExit0 — artifact clean-exit lifecycle", () => {
  it("open waits → suspended, with an artifact_yielded event carrying the wait count", async () => {
    const run = newRun(); // createRun starts it `running`
    addAsk(run.id, "cor1");

    await settleArtifactExit0(run.id, 0, null);

    expect(getRun(run.id)?.status).toBe("suspended");
    const yielded = listEvents({ runId: run.id }).filter((e) => e.kind === "artifact_yielded");
    expect(yielded).toHaveLength(1);
    expect((yielded[0].payload as { waits?: number }).waits).toBe(1);
  });

  it("no open waits → completed", async () => {
    const run = newRun();
    await settleArtifactExit0(run.id, 0, null);
    expect(getRun(run.id)?.status).toBe("completed");
  });

  it("does not overwrite a run already terminal (rt.result won the race)", async () => {
    const run = newRun();
    addAsk(run.id, "corX"); // an open wait exists...
    await applyTransition(run.id, (cur) => ({
      runAfter: { ...cur, status: "completed", completedAt: new Date().toISOString() },
      events: [],
    }));
    await settleArtifactExit0(run.id, 0, null);
    // ...but the terminal guard wins: stays completed, not flipped to suspended.
    expect(getRun(run.id)?.status).toBe("completed");
  });

  it("walks a chained-ask flow: start → suspend → resume → re-suspend → resume → complete", async () => {
    const run = newRun();

    // Start process: registers ask 1, exits 0 -> suspended.
    addAsk(run.id, "cor1");
    await settleArtifactExit0(run.id, 0, null);
    expect(getRun(run.id)?.status).toBe("suspended");

    // Dispatcher matches cor1 and resumes: run flips to running for the resume.
    markMatched(listOpenWaits({ runId: run.id })[0].waitId, "evt1");
    await toRunning(run.id);
    expect(getRun(run.id)?.status).toBe("running");

    // Resume process does step 1, suspends AGAIN on ask 2, exits 0. THIS is the
    // regression: pre-fix the run stayed `running` and never woke. Post-fix it
    // settles back to `suspended` with the fresh wait open.
    addAsk(run.id, "cor2");
    await settleArtifactExit0(run.id, 0, null);
    expect(getRun(run.id)?.status).toBe("suspended");
    expect(listOpenWaits({ runId: run.id }).map((w) => (w.matcher as any).id)).toEqual(["cor2"]);

    // Dispatcher matches cor2 and resumes the final step.
    markMatched(listOpenWaits({ runId: run.id })[0].waitId, "evt2");
    await toRunning(run.id);

    // Final resume: no fresh wait (rt.result terminal path leaves none) -> completed.
    await settleArtifactExit0(run.id, 0, null);
    expect(getRun(run.id)?.status).toBe("completed");
  });
});
