/**
 * Deleting a job deletes its worker ledger. Deleting a run deletes that run's.
 *
 * `deleteJob` cleared activities, messages, flow-compile dispatches, tasks, runs
 * and project links inside one transaction — and left `job_worker_runs` alone.
 * On one dev box that came to **244 rows whose job no longer exists**, every one
 * of them terminal. `deleteRun` had the same hole, and it is the UI's "Delete
 * Run" action, so the rows accumulated by two routes.
 *
 * Two costs, and the second is the one that bites later: the table grows
 * monotonically with every job ever deleted, and any diagnostic asking "are
 * there worker rows with no job?" begins with a backlog of false positives it
 * has no reason to expect. `workerSessionKey` is UNIQUE on that table, so the
 * dead rows hold their keys for ever too.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { deleteJob, deleteRun, saveJob } from "../../runtime/src/jobs/store/jobs.js";
import { saveRuns } from "../../runtime/src/jobs/store/runs.js";
import { saveTasks } from "../../runtime/src/jobs/store/tasks.js";
import { listWorkerRuns, recordWorkerSpawn } from "../../runtime/src/jobs/store/worker-ledger.js";
import type { Job, Run, Task } from "../../runtime/src/orchestration/types.js";

const JOB_ID = "job-delete-ledger";
const RUN_A = "run-a";
const RUN_B = "run-b";

let directory: string;

function run(id: string): Run {
  return {
    id,
    jobId: JOB_ID,
    instruction: "Do the work.",
    createdAt: new Date().toISOString(),
    status: "done",
    tasks: [`task-${id}`],
    dependsOn: [],
    order: 0,
  } as Run;
}

function task(runId: string): Task {
  return {
    id: `task-${runId}`,
    jobId: JOB_ID,
    runId,
    title: `Work on ${runId}`,
    description: "…",
    status: "done",
    dependsOn: [],
    createdBy: "coordinator",
    createdAt: new Date().toISOString(),
  } as Task;
}

async function seed(): Promise<void> {
  await saveJob({
    id: JOB_ID,
    title: "Ledger Cleanup",
    description: "…",
    status: "completed",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    workspaces: [],
    team: {
      coordinator: { agentId: "coordinator", role: "Coordinator", mode: "normal" },
      members: [],
      config: { planApproval: false },
    },
    runs: [RUN_A, RUN_B],
  } as Job);
  await saveRuns(JOB_ID, [run(RUN_A), run(RUN_B)]);
  await saveTasks(JOB_ID, [task(RUN_A), task(RUN_B)]);
  for (const runId of [RUN_A, RUN_B]) {
    recordWorkerSpawn({
      jobId: JOB_ID,
      runId,
      taskId: `task-${runId}`,
      agentId: "general",
      workerSessionKey: `agent:general:subagent:job-${JOB_ID}-${runId}-w`,
      coordinatorSessionKey: `agent:coordinator:subagent:job-${JOB_ID}-${runId}`,
    });
  }
}

/** Rows for this job, terminal ones included — the listing filters them by default. */
function ledgerRows(): number {
  const row = getDb()
    .prepare("SELECT COUNT(*) AS n FROM job_worker_runs WHERE jobId = ?")
    .get(JOB_ID) as { n: number };
  return row.n;
}

beforeEach(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "job-delete-ledger-"));
  setDbPathForTests(path.join(directory, "orchestration.db"));
  await seed();
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("job_delete and the worker ledger", () => {
  it("starts with a row per worker", () => {
    expect(ledgerRows()).toBe(2);
    expect(listWorkerRuns({ jobId: JOB_ID, includeTerminal: true })).toHaveLength(2);
  });

  it("deleteJob takes the job's worker rows with it", async () => {
    expect(await deleteJob(JOB_ID)).toEqual({ deleted: true });

    expect(ledgerRows()).toBe(0);
    expect(listWorkerRuns({ jobId: JOB_ID, includeTerminal: true })).toEqual([]);
  });

  it("deleteRun takes only that run's worker rows", async () => {
    expect(await deleteRun(JOB_ID, RUN_A)).toEqual({ deleted: true });

    // One gone, one left -- the other run is untouched.
    expect(ledgerRows()).toBe(1);
    const remaining = listWorkerRuns({ jobId: JOB_ID, includeTerminal: true });
    expect(remaining).toHaveLength(1);
    expect(remaining[0].runId).toBe(RUN_B);
  });

  it("leaves no orphan behind by either route", async () => {
    await deleteRun(JOB_ID, RUN_A);
    await deleteJob(JOB_ID);

    const orphans = getDb()
      .prepare(
        `SELECT COUNT(*) AS n FROM job_worker_runs w
          WHERE NOT EXISTS (SELECT 1 FROM jobs j WHERE j.id = w.jobId)`,
      )
      .get() as { n: number };
    expect(orphans.n).toBe(0);
  });
});
