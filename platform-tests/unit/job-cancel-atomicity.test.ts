/**
 * A cancellation that fails part-way must not leave the job half-cancelled.
 *
 * `job_cancel` wrote runs and tasks first, then appended an activity line per
 * cancelled task, then closed the worker ledger, then marked the job itself
 * cancelled. Anything that threw in the middle -- and `reason.slice` on a
 * missing `reason` threw at exactly that point -- left the board `cancelled`,
 * the job row still `active`, the worker ledger untouched at `running`, and no
 * stop delivered to anyone. Observed on mai during the 0.3.175 shakedown: two
 * ledger rows sat `running` with no `endedAt` for six minutes while the run and
 * both tasks read `cancelled`, which reads as "the workers are still going".
 *
 * Cancellation cannot be one database transaction, because the stops are
 * messages to other sessions that fail on their own. So the contract is:
 *
 *   - a missing `reason` is refused BEFORE anything is written;
 *   - the durable state (runs, tasks, job row, worker ledger) is written as one
 *     contiguous block before any delivery;
 *   - a per-item failure below that -- an audit line, one ledger row, one stop
 *     -- is recorded in `stateWarnings` and does not abandon the rest.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const activity = vi.hoisted(() => ({ shouldThrow: false }));
// job_cancel is runtime code now and binds `appendActivity` from the store
// module directly, so a double aimed at the `player-one-jobs` seam is inert against
// it -- the audit line would have been written for real and the throw never
// reached the tool.
vi.mock("../../runtime/src/jobs/store/activities.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../runtime/src/jobs/store/activities.js")>();
  return {
    ...real,
    appendActivity: async (...args: Parameters<typeof real.appendActivity>) => {
      if (activity.shouldThrow) throw new Error("activity store unavailable");
      return real.appendActivity(...args);
    },
  };
});
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { getJob, saveJob } from "../../runtime/src/jobs/store/jobs.js";
import { listRuns, saveRuns } from "../../runtime/src/jobs/store/runs.js";
import { listTasks, saveTasks } from "../../runtime/src/jobs/store/tasks.js";
import { listWorkerRuns, recordWorkerSpawn } from "../../runtime/src/jobs/store/worker-ledger.js";
import { createJobCancelTool } from "../../runtime/src/agents/tools/jobs/job-cancel.js";
import type { Job, Run, Task } from "../../runtime/src/orchestration/types.js";

const JOB_ID = "job-cancel-atomicity";
const RUN_ID = "run-a";
const TASK_ID = "task-a";
const WORKER = `agent:general:subagent:job-${JOB_ID}-${RUN_ID}-worker`;

let directory: string;

function makeJob(): Job {
  return {
    id: JOB_ID,
    title: "Atomicity Probe",
    description: "Cancelled mid-flight.",
    status: "active",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    workspaces: [],
    team: {
      coordinator: { agentId: "coordinator", role: "Coordinator", mode: "normal" },
      members: [],
      config: { planApproval: false },
    },
    runs: [RUN_ID],
  } as Job;
}

async function seed(): Promise<void> {
  await saveJob(makeJob());
  await saveRuns(JOB_ID, [{
    id: RUN_ID,
    jobId: JOB_ID,
    instruction: "Do the work.",
    createdAt: new Date().toISOString(),
    status: "active",
    tasks: [TASK_ID],
    dependsOn: [],
    order: 0,
  } as Run]);
  await saveTasks(JOB_ID, [{
    id: TASK_ID,
    jobId: JOB_ID,
    runId: RUN_ID,
    title: "Count slowly",
    description: "…",
    status: "claimed",
    dependsOn: [],
    createdBy: "coordinator",
    createdAt: new Date().toISOString(),
    sessionKey: WORKER,
  } as Task]);
  recordWorkerSpawn({
    jobId: JOB_ID,
    runId: RUN_ID,
    taskId: TASK_ID,
    agentId: "general",
    workerSessionKey: WORKER,
    coordinatorSessionKey: `agent:coordinator:subagent:job-${JOB_ID}-${RUN_ID}`,
  });
}

function body(result: { content: Array<{ text?: string }> }) {
  return JSON.parse(String(result.content[0].text)) as Record<string, any>;
}

beforeEach(async () => {
  activity.shouldThrow = false;
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "job-cancel-atomicity-"));
  setDbPathForTests(path.join(directory, "orchestration.db"));
  await seed();
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("job_cancel atomicity", () => {
  it("refuses a missing reason and writes nothing at all", async () => {
    const result = await createJobCancelTool("agent:main:aa:operator").execute("cancel", { jobId: JOB_ID });

    expect(body(result)).toMatchObject({ status: "error", error: "reason_required" });
    expect(String(body(result).message)).toContain("Nothing was cancelled.");

    // The whole point: no half-cancelled state.
    expect((await getJob(JOB_ID))?.status).toBe("active");
    expect((await listRuns(JOB_ID))[0].status).toBe("active");
    expect((await listTasks(JOB_ID))[0].status).toBe("claimed");
    expect(listWorkerRuns({ jobId: JOB_ID })[0].status).not.toBe("cancelled");
  });

  it("cancels the job, the board and the ledger together on the happy path", async () => {
    const result = await createJobCancelTool("agent:main:aa:operator").execute("cancel", {
      jobId: JOB_ID,
      reason: "operator asked",
    });

    expect(body(result)).toMatchObject({ status: "ok", runsCancelled: 1, tasksCancelled: 1, workersCancelled: 1 });
    expect(body(result).stateWarnings).toBeUndefined();

    expect((await getJob(JOB_ID))?.status).toBe("cancelled");
    expect((await listRuns(JOB_ID))[0].status).toBe("cancelled");
    expect((await listTasks(JOB_ID))[0].status).toBe("cancelled");
    const ledger = listWorkerRuns({ jobId: JOB_ID, includeTerminal: true })[0];
    expect(ledger.status).toBe("cancelled");
    expect(ledger.endedAt).toBeTruthy();
  });

  it("a stop that fails does not undo the durable state, and is reported", async () => {
    const deliver = vi.fn(async () => {
      throw new Error("session gone");
    });
    const result = await createJobCancelTool("agent:main:aa:operator", undefined, deliver as never)
      .execute("cancel", { jobId: JOB_ID, reason: "operator asked" });

    // The delivery failed for every target...
    expect(body(result).stopMessages[0].error).toContain("session gone");
    // ...and the durable state still landed in full.
    expect((await getJob(JOB_ID))?.status).toBe("cancelled");
    expect((await listTasks(JOB_ID))[0].status).toBe("cancelled");
    const ledger = listWorkerRuns({ jobId: JOB_ID, includeTerminal: true })[0];
    expect(ledger.status).toBe("cancelled");
    expect(ledger.endedAt).toBeTruthy();
  });

  it("finishes the cancellation when an audit line throws, and says which step failed", async () => {
    activity.shouldThrow = true;

    const result = await createJobCancelTool("agent:main:aa:operator").execute("cancel", {
      jobId: JOB_ID,
      reason: "operator asked",
    });

    // The cancellation completed in full despite the failure...
    expect(body(result)).toMatchObject({ status: "ok", tasksCancelled: 1 });
    expect((await getJob(JOB_ID))?.status).toBe("cancelled");
    expect((await listRuns(JOB_ID))[0].status).toBe("cancelled");
    expect((await listTasks(JOB_ID))[0].status).toBe("cancelled");
    const ledger = listWorkerRuns({ jobId: JOB_ID, includeTerminal: true })[0];
    expect(ledger.status).toBe("cancelled");
    expect(ledger.endedAt).toBeTruthy();

    // ...and the failure is reported rather than swallowed.
    expect(body(result).stateWarnings).toEqual([
      { step: "activity", target: TASK_ID, error: "activity store unavailable" },
    ]);
  });
});
