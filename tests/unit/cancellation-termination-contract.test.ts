/**
 * What cancellation reports about the work it was stopping (#390).
 *
 * Both cancellation tools used to return `killConfirmed: false` as a literal.
 * Nothing computed it, so it could never be `true` and could never distinguish
 * "the stop reached them" from "the stop went nowhere" -- which is exactly the
 * distinction a caller deciding whether it is safe to resume or re-dispatch
 * needs. The name also promised a check the platform never performs: stopping
 * a coordinator or worker is a request, and nothing then observes the target.
 *
 * These tests pin the replacement contract so it cannot drift back:
 *   - the answer is never "confirmed", because nothing observes termination;
 *   - it is "requested" when at least one stop signal was delivered;
 *   - it is "failed" when every delivery threw, so the target never heard it;
 *   - `killConfirmed` is gone rather than left beside the new field.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../easyclaw/src/easy-db/orchestration-store.js";
import { createJobCancelTool } from "../../easyclaw/src/agents/tools/jobs/job-cancel.js";
import { createWorkerCancelTool } from "../../easyclaw/src/agents/tools/jobs/workers.js";
import { recordWorkerSpawn } from "../../easyclaw/src/jobs/store/worker-ledger.js";
import { saveJob } from "../../easyclaw/src/jobs/store/jobs.js";
import { saveRuns } from "../../easyclaw/src/jobs/store/runs.js";
import { saveTasks } from "../../easyclaw/src/jobs/store/tasks.js";
import { terminationStateFromStops } from "../../easyclaw/src/jobs/model/termination-state.js";
import type { Job, Run, Task } from "../../easyclaw/src/orchestration/types.js";

const JOB_ID = "job-termination-contract";
const RUN_ID = "run-a";
const COORD = `agent:coordinator:subagent:job-${JOB_ID}-${RUN_ID}`;
const WORKER = "agent:general:subagent:w1";

function iso(minutesAgo: number): string {
  return new Date(Date.now() - minutesAgo * 60_000).toISOString();
}

function makeJob(): Job {
  return {
    id: JOB_ID,
    title: "Termination contract",
    description: "Cancelled mid-flight.",
    status: "active",
    createdAt: iso(90),
    updatedAt: iso(5),
    workspaces: [],
    team: {
      coordinator: { agentId: "coordinator", role: "Coordinator", mode: "normal" },
      members: [],
      config: { planApproval: false },
    },
    runs: [RUN_ID],
  } as Job;
}

function makeRun(): Run {
  return {
    id: RUN_ID,
    jobId: JOB_ID,
    instruction: "Do the work",
    createdAt: iso(60),
    status: "active",
    tasks: [],
    dependsOn: [],
    order: 0,
    coordinatorSessionKey: COORD,
  } as Run;
}

function makeTask(): Task {
  return {
    id: "t1",
    jobId: JOB_ID,
    runId: RUN_ID,
    title: "t1",
    description: "t1",
    status: "claimed",
    dependsOn: [],
    createdBy: "coordinator",
    createdAt: iso(20),
    workspaceIndexes: [],
    artifacts: [],
    recoveryAttempts: 0,
  } as Task;
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "termination-contract-"));
  setDbPathForTests(path.join(tmpDir, "test.db"));
  vi.clearAllMocks();
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function seedJobWithLiveWorker(): Promise<void> {
  await saveJob(makeJob());
  await saveRuns(JOB_ID, [makeRun()]);
  await saveTasks(JOB_ID, [makeTask()]);
  recordWorkerSpawn({
    jobId: JOB_ID,
    runId: RUN_ID,
    taskId: "t1",
    agentId: "general",
    workerSessionKey: WORKER,
    coordinatorSessionKey: COORD,
  } as never);
}

async function cancelJob(deliver: unknown) {
  const tool = createJobCancelTool(
    "agent:main:test",
    vi.fn(async () => ({ runId: "stop" })) as never,
    deliver as never,
  );
  const result = (await tool.execute("t", {
    jobId: JOB_ID,
    reason: "operator stopped it",
  })) as { content: Array<{ text: string }> };
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

describe("cancellation reports termination honestly", () => {
  it("reports the job's stop as requested, never confirmed, with active workers", async () => {
    await seedJobWithLiveWorker();
    const deliver = vi.fn(async () => ({ deliveryId: "d", status: "queued" as const }));

    const payload = await cancelJob(deliver);

    expect(payload.termination).toBe("requested");
    // The whole point: cancellation never claims the work is dead.
    expect(payload.termination).not.toBe("confirmed");
    expect(payload.workersCancelled).toBe(1);
  });

  it("reports failed when no stop signal reached anything", async () => {
    await seedJobWithLiveWorker();
    // Every coordinator and worker delivery throws: the job is cancelled in
    // the store, but nothing running was ever told.
    const deliver = vi.fn(async () => {
      const err = new Error("no such session");
      err.name = "SessionInputTargetNotFoundError";
      throw err;
    });

    const payload = await cancelJob(deliver);

    // `cancelled: true` became `cancellation: "requested"` under the 2026-08-19
    // ruling that job_cancel STARTS cancellation (#461). The store is written
    // either way; what changed is that the payload no longer claims the work
    // stopped.
    expect(payload.cancellation).toBe("requested");
    expect(payload).not.toHaveProperty("cancelled");
    expect(payload.termination).toBe("failed");
  });

  it("still reports requested when only some targets were unreachable", async () => {
    await seedJobWithLiveWorker();
    // The coordinator's chat is gone, the worker is reachable. A partial
    // delivery is not the same as nothing landing.
    const deliver = vi.fn(async (params: { input?: { data?: { role?: string } } }) => {
      if (params.input?.data?.role === "coordinator") {
        throw new Error("no such session");
      }
      return { deliveryId: "d", status: "queued" as const };
    });

    const payload = await cancelJob(deliver);

    expect(payload.termination).toBe("requested");
  });

  it("reports the worker tool's stop as requested when the message was sent", async () => {
    await seedJobWithLiveWorker();
    const subagentRun = vi.fn(async () => ({ runId: "run-stop-1" }));
    const tool = createWorkerCancelTool("agent:main:test", subagentRun as never);

    const result = (await tool.execute("t", {
      workerSessionKey: WORKER,
      reason: "operator stopped it",
    })) as { content: Array<{ text: string }> };
    const payload = JSON.parse(result.content[0].text) as Record<string, unknown>;

    expect(payload.termination).toBe("requested");
    expect(payload.controlMode).toBe("cooperative_stop_message");
  });

  it("reports failed when the worker's stop message could not be sent", async () => {
    await seedJobWithLiveWorker();
    const subagentRun = vi.fn(async () => {
      throw new Error("session gone");
    });
    const tool = createWorkerCancelTool("agent:main:test", subagentRun as never);

    const result = (await tool.execute("t", {
      workerSessionKey: WORKER,
      reason: "operator stopped it",
    })) as { content: Array<{ text: string }> };
    const payload = JSON.parse(result.content[0].text) as Record<string, unknown>;

    // The ledger row is terminal, but the worker itself never heard about it.
    expect(payload.cancelled).toBe(true);
    expect(payload.termination).toBe("failed");
  });

  it("no longer reports killConfirmed from either tool", async () => {
    await seedJobWithLiveWorker();
    const deliver = vi.fn(async () => ({ deliveryId: "d", status: "queued" as const }));

    const jobPayload = await cancelJob(deliver);
    expect(jobPayload).not.toHaveProperty("killConfirmed");

    const workerTool = createWorkerCancelTool(
      "agent:main:test",
      vi.fn(async () => ({ runId: "run-stop-1" })) as never,
    );
    const workerResult = (await workerTool.execute("t", {
      workerSessionKey: WORKER,
      reason: "operator stopped it",
    })) as { content: Array<{ text: string }> };
    expect(JSON.parse(workerResult.content[0].text)).not.toHaveProperty("killConfirmed");
  });
});

describe("terminationStateFromStops", () => {
  it("treats nothing-to-stop as requested rather than failed", () => {
    // No coordinators and no workers were running. The job's own state is
    // still cancelled; there was simply no target to signal.
    expect(terminationStateFromStops([])).toBe("requested");
  });

  it("needs every delivery to fail before it reports failed", () => {
    expect(terminationStateFromStops([{ error: "gone" }])).toBe("failed");
    expect(terminationStateFromStops([{ error: "gone" }, {}])).toBe("requested");
    expect(terminationStateFromStops([{}, {}])).toBe("requested");
  });
});
