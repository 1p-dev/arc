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
 *
 * That is `job_cancel`, which asks. `worker_cancel` stops (operator ruling,
 * 2026-11-11): the runtime cuts the worker's turn itself, so its `termination`
 * says what the stop found, "aborted", "not_running" or "failed", and its
 * `controlMode` is "hard_abort". The stop and the notice are stand-ins here,
 * to pin how each outcome is reported; the real ones run in
 * `runtime/src/agents/tools/jobs/worker-cancel.hard-stop.harness.test.ts`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { createJobCancelTool } from "../../runtime/src/agents/tools/jobs/job-cancel.js";
import { createWorkerCancelTool } from "../../runtime/src/agents/tools/jobs/workers.js";
import { recordWorkerSpawn } from "../../runtime/src/jobs/store/worker-ledger.js";
import { saveJob } from "../../runtime/src/jobs/store/jobs.js";
import { saveRuns } from "../../runtime/src/jobs/store/runs.js";
import { saveTasks } from "../../runtime/src/jobs/store/tasks.js";
import { terminationStateFromStops } from "../../runtime/src/jobs/model/termination-state.js";
import type { Job, Run, Task } from "../../runtime/src/orchestration/types.js";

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

/** One `worker_cancel` of the seeded worker, as the payload the caller reads. */
async function workerCancelPayload(tool: ReturnType<typeof createWorkerCancelTool>) {
  const result = (await tool.execute("t", {
    workerSessionKey: WORKER,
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

  it.each([
    ["aborted", { abortedRun: true, harnessSkipped: false, cascadeKilled: 0 }],
    ["not_running", { abortedRun: false, harnessSkipped: false, cascadeKilled: 0 }],
    // A coding-harness turn is left running by this path, so nothing stopped.
    ["failed", { abortedRun: false, harnessSkipped: true, cascadeKilled: 0 }],
  ] as const)("reports the worker tool's hard stop as %s", async (termination, stopped) => {
    await seedJobWithLiveWorker();
    const told: Array<{ termination: string; cancelledBy: string; reason: string; taskId: string }> = [];
    const tool = createWorkerCancelTool("agent:main:test", {
      stopWorker: async () => stopped,
      tellWorker: async (notice) => {
        told.push(notice);
        return "recorded";
      },
    });

    const payload = await workerCancelPayload(tool);

    expect(payload.cancelled).toBe(true);
    expect(payload.termination).toBe(termination);
    expect(payload.controlMode).toBe("hard_abort");
    expect(payload.workerNotice).toBe("recorded");
    expect(Object.hasOwn(payload, "stopError")).toBe(termination === "failed");
    // The worker is told either way, and told the same outcome the caller is.
    expect(told).toEqual([
      expect.objectContaining({
        termination,
        cancelledBy: "agent:main:test",
        reason: "operator stopped it",
        taskId: "t1",
      }),
    ]);
  });

  it("reports failed, and still records and tells, when the stop itself throws", async () => {
    await seedJobWithLiveWorker();
    const tellWorker = vi.fn(async () => "joined_running_turn" as const);
    const tool = createWorkerCancelTool("agent:main:test", {
      stopWorker: async () => {
        throw new Error("session store locked");
      },
      tellWorker,
    });

    const payload = await workerCancelPayload(tool);

    // The ledger row is terminal, but the worker may still be running.
    expect(payload.cancelled).toBe(true);
    expect(payload.termination).toBe("failed");
    expect(payload.stopError).toBe("session store locked");
    expect((payload.worker as { status?: string }).status).toBe("cancelled");
    expect(payload.workerNotice).toBe("joined_running_turn");
    expect(tellWorker).toHaveBeenCalledTimes(1);
  });

  it("says what else the stop ended, and when the worker could not be told", async () => {
    await seedJobWithLiveWorker();
    const tool = createWorkerCancelTool("agent:main:test", {
      stopWorker: async () => ({
        abortedRun: true,
        harnessSkipped: false,
        cascadeKilled: 2,
        wakesRemoved: 1,
        commandsEnded: 3,
      }),
      tellWorker: async () => {
        throw new Error("transcript unreadable");
      },
    });

    const payload = await workerCancelPayload(tool);

    expect(payload).toMatchObject({
      termination: "aborted",
      stoppedBelow: 2,
      wakesRemoved: 1,
      commandsEnded: 3,
      workerNotice: "not_recorded",
      workerNoticeError: "transcript unreadable",
    });
  });

  it("no longer reports killConfirmed from either tool", async () => {
    await seedJobWithLiveWorker();
    const deliver = vi.fn(async () => ({ deliveryId: "d", status: "queued" as const }));

    const jobPayload = await cancelJob(deliver);
    expect(jobPayload).not.toHaveProperty("killConfirmed");

    const workerPayload = await workerCancelPayload(
      createWorkerCancelTool("agent:main:test", {
        stopWorker: async () => ({ abortedRun: true, harnessSkipped: false, cascadeKilled: 0 }),
        tellWorker: async () => "recorded",
      }),
    );
    expect(workerPayload).not.toHaveProperty("killConfirmed");
    // The cooperative receipt went with the message that was its subject.
    expect(workerPayload).not.toHaveProperty("stopMessageRunId");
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
