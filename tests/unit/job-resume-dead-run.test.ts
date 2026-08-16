/**
 * A resumed job reported success and never completed.
 *
 * Found by the shakedown suite on mai, 2026-08-16 (run tag
 * shakedown-20260816-2000). job_cancel and job_resume both returned ok, then
 * the job sat at runsByStatus {cancelled: 1} with no worker and no progress.
 *
 * The state that produces it, taken from the driver transcript rather than
 * guessed: the JOB is `active` while its RUN and TASKS are `cancelled`. The
 * job_resume response carried no `revived` block, and that key is only emitted
 * for a job whose own status was `cancelled`, so the revive never ran and the
 * board stayed cancelled underneath an active job.
 *
 * resumeJob then finds no active run to inject into and no pending task to read
 * a run id from, and invents one:
 *
 *     const runIdForResume = pendingTasks[0]?.runId ?? `resume-${randomUUID()}`
 *
 * makeCoordinationSessionKey turns that into a coordinator session for a run
 * that does not exist. The coordinator has no run to work in and nothing to
 * claim, so the job can never reach done -- while resume reports success.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { closeDb, setDbPathForTests } from "../../plugin/src/db.js";
import { resumeJob } from "../../plugin/src/orchestrator.js";
import { getJob, listRuns, saveJob, saveRuns, saveTasks } from "../../plugin/src/registry.js";
import type { Job, Run, Task } from "../../plugin/src/types.js";

const JOB_ID = "job-resume-dead-run";
const RUN_ID = "run-dead";

function iso(minutesAgo: number): string {
  return new Date(Date.now() - minutesAgo * 60_000).toISOString();
}

function makeJob(): Job {
  return {
    id: JOB_ID,
    title: "Shakedown Jobs Probe",
    description: "Cancelled mid-flight, then resumed.",
    // The job is ACTIVE. Only the run and tasks below carry the cancellation.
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
    orchestrator: {
      needsResume: true,
      needsResumeReason: "Resume the tagged Jobs probe after cancellation.",
      needsResumeSince: iso(1),
      resumeAttempts: 0,
    },
  } as Job;
}

function makeRun(status: Run["status"]): Run {
  return {
    id: RUN_ID,
    jobId: JOB_ID,
    instruction: "Do the work",
    createdAt: iso(60),
    status,
    tasks: [],
    dependsOn: [],
    order: 0,
    coordinatorSessionKey: `agent:coordinator:subagent:job-${JOB_ID}-${RUN_ID}`,
  } as Run;
}

function makeTask(id: string, status: Task["status"]): Task {
  return {
    id,
    jobId: JOB_ID,
    runId: RUN_ID,
    title: id,
    description: id,
    status,
    dependsOn: [],
    createdBy: "coordinator",
    createdAt: iso(20),
    workspaceIndexes: [],
    artifacts: [],
    recoveryAttempts: 0,
  } as Task;
}

const log = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as never;

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "job-resume-dead-run-"));
  setDbPathForTests(path.join(tmpDir, "test.db"));
  vi.clearAllMocks();
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function seedCancelledBoard(): Promise<Job> {
  await saveJob(makeJob());
  await saveRuns(JOB_ID, [makeRun("cancelled")]);
  await saveTasks(JOB_ID, [makeTask("t-cancelled", "cancelled")]);
  return (await getJob(JOB_ID)) as Job;
}

/** Captures every coordinator session resume tries to drive. */
function recordingSubagentRun() {
  const sessionKeys: string[] = [];
  const run = vi.fn(async (params: { sessionKey: string }) => {
    sessionKeys.push(params.sessionKey);
    return { runId: "spawned" };
  });
  return { run: run as never, sessionKeys };
}

/** The run id embedded in `agent:<id>:subagent:job-<jobId>-<runId>`. */
function runIdFromSessionKey(sessionKey: string): string | undefined {
  const marker = `:subagent:job-${JOB_ID}-`;
  const at = sessionKey.indexOf(marker);
  return at === -1 ? undefined : sessionKey.slice(at + marker.length);
}

describe("resuming a job whose run was cancelled underneath it", () => {
  it("never drives a coordinator session for a run that does not exist", async () => {
    const job = await seedCancelledBoard();
    const { run, sessionKeys } = recordingSubagentRun();

    await resumeJob(job, run, log);

    const realRunIds = new Set((await listRuns(JOB_ID)).map((r) => r.id));
    for (const key of sessionKeys) {
      const runId = runIdFromSessionKey(key);
      // Pre-fix this is `resume-<uuid>`: a coordinator pointed at a run that was
      // never created, so it has nothing to claim and nothing to complete.
      expect({ key, runId, exists: runId ? realRunIds.has(runId) : false }).toMatchObject({
        exists: true,
      });
    }
  });

  it("revives cancelled work even when the job itself is still active", async () => {
    // The gate used to be `job.status === "cancelled"`, so a board cancelled
    // underneath an active job was never revived and every task stayed
    // cancelled. That is the shape the shakedown hit: job_resume returned ok
    // with no `revived` block at all.
    const { createJobResumeTool } = await import("../../plugin/src/tools/job-resume.js");
    await seedCancelledBoard();

    const result = (await createJobResumeTool().execute("t", {
      jobId: JOB_ID,
      reason: "pick it back up",
    })) as { content: Array<{ text: string }> };
    const payload = JSON.parse(result.content[0].text) as Record<string, any>;

    expect(payload.status).toBe("ok");
    expect(payload.revived).toMatchObject({ fromStatus: "active", runs: 1, tasks: 1 });

    const { listTasks } = await import("../../plugin/src/registry.js");
    expect((await listRuns(JOB_ID)).find((r) => r.id === RUN_ID)?.status).toBe("active");
    expect((await listTasks(JOB_ID)).every((t) => t.status === "pending")).toBe(true);
  });

  it("resumes into the coordinator session it already had, end to end", async () => {
    // The whole reported scenario: revive the board, then resume. The
    // coordinator must continue in its original session rather than a fresh
    // one, which is what keeps its context and its run.
    const { createJobResumeTool } = await import("../../plugin/src/tools/job-resume.js");
    await seedCancelledBoard();
    await createJobResumeTool().execute("t", { jobId: JOB_ID, reason: "pick it back up" });

    const job = (await getJob(JOB_ID)) as Job;
    const { run, sessionKeys } = recordingSubagentRun();
    const resumed = await resumeJob(job, run, log);

    expect(resumed).toBe(true);
    expect(sessionKeys).toEqual([`agent:coordinator:subagent:job-${JOB_ID}-${RUN_ID}`]);
  });

  it("does not report a resume it could not actually perform", async () => {
    const job = await seedCancelledBoard();
    const { run } = recordingSubagentRun();

    const resumed = await resumeJob(job, run, log);

    // Either it genuinely resumed real work, or it says it did not. Reporting
    // success while leaving the board cancelled is what let the job sit dead.
    if (resumed) {
      const runs = await listRuns(JOB_ID);
      expect(runs.some((r) => r.status === "active")).toBe(true);
    }
  });
});
