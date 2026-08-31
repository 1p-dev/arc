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
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../easyclaw/src/easy-db/orchestration-store.js";
import { resumeJob } from "../../easyclaw/src/jobs/orchestrator/orchestrator.js";
import { getJob, saveJob } from "../../easyclaw/src/jobs/store/jobs.js";
import { listRuns, saveRuns } from "../../easyclaw/src/jobs/store/runs.js";
import { saveTasks } from "../../easyclaw/src/jobs/store/tasks.js";
import type { Job, Run, Task } from "../../easyclaw/src/orchestration/types.js";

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
    const { createJobResumeTool } = await import("../../easyclaw/src/agents/tools/jobs/job-resume.js");
    await seedCancelledBoard();

    const result = (await createJobResumeTool().execute("t", {
      jobId: JOB_ID,
      reason: "pick it back up",
    })) as { content: Array<{ text: string }> };
    const payload = JSON.parse(result.content[0].text) as Record<string, any>;

    expect(payload.status).toBe("ok");
    expect(payload.revived).toMatchObject({ fromStatus: "active", runs: 1, tasks: 1 });

    const { listTasks } = await import("../../easyclaw/src/jobs/store/tasks.js");
    expect((await listRuns(JOB_ID)).find((r) => r.id === RUN_ID)?.status).toBe("active");
    expect((await listTasks(JOB_ID)).every((t) => t.status === "pending")).toBe(true);
  });

  it("resumes into the coordinator session it already had, end to end", async () => {
    // The whole reported scenario: revive the board, then resume. The
    // coordinator must continue in its original session rather than a fresh
    // one, which is what keeps its context and its run.
    const { createJobResumeTool } = await import("../../easyclaw/src/agents/tools/jobs/job-resume.js");
    await seedCancelledBoard();
    await createJobResumeTool().execute("t", { jobId: JOB_ID, reason: "pick it back up" });

    const job = (await getJob(JOB_ID)) as Job;
    const { run, sessionKeys } = recordingSubagentRun();
    const resumed = await resumeJob(job, run, log);

    expect(resumed).toBe(true);
    expect(sessionKeys).toEqual([`agent:coordinator:subagent:job-${JOB_ID}-${RUN_ID}`]);
  });

  it("resumes into a finished run that never had a coordinator session (#150)", async () => {
    // The case a stricter guard broke. An approved plan whose planning run is
    // already `done`, with no coordinator session recorded and no pending task,
    // has no active run and nothing pending -- and resuming is still exactly
    // what has to happen next so the build can start.
    //
    // The run id must come from that real run. Inventing one (the old
    // `resume-<uuid>`) is what produced a coordinator with nothing to work in,
    // and refusing outright silently drops the operator's approval.
    await saveJob(makeJob());
    await saveRuns(JOB_ID, [{ ...makeRun("done"), coordinatorSessionKey: undefined } as Run]);
    await saveTasks(JOB_ID, [makeTask("t-done", "done")]);
    const job = (await getJob(JOB_ID)) as Job;
    const { run, sessionKeys } = recordingSubagentRun();

    const resumed = await resumeJob(job, run, log);

    expect(resumed).toBe(true);
    expect(sessionKeys).toEqual([`agent:coordinator:subagent:job-${JOB_ID}-${RUN_ID}`]);
  });

  it("parks the job for the operator when there is no run at all", async () => {
    // Parking is for a job with nowhere to go: no run to key a coordinator to.
    // It deliberately does NOT cover "no active run and no pending task" --
    // that shape is legitimate and resuming into an existing terminal run is
    // the correct answer there (#150, an approved plan whose planning run has
    // already finished). Assuming otherwise broke that guarantee.
    //
    // What parking has to avoid is swapping a silently dead job for a silently
    // idle one, so it raises operator attention and clears needsResume rather
    // than re-entering every tick to the same non-answer.
    await saveJob(makeJob());
    await saveRuns(JOB_ID, []);
    await saveTasks(JOB_ID, []);
    const job = (await getJob(JOB_ID)) as Job;
    const { run, sessionKeys } = recordingSubagentRun();

    const resumed = await resumeJob(job, run, log);

    expect(resumed).toBe(false);
    expect(sessionKeys).toEqual([]);

    const after = (await getJob(JOB_ID)) as Job;
    expect(after.orchestrator?.needsResume).toBe(false);
    expect(after.orchestrator?.needsOperatorAt).toBeTruthy();
    expect(after.orchestrator?.needsOperatorReason).toMatch(/no runnable run/i);
  });

  it("survives the real sequence: cancel, then task_add reactivates the job", async () => {
    // How the live job actually got into this shape, from the coordinator
    // transcript. job_cancel stops workers cooperatively but does NOT stop the
    // coordinator, so it kept going and called task_add 2.5s later.
    // reactivateJobIfNeeded flips a cancelled job back to `active` without
    // touching the runs and tasks underneath, which is the exact state that
    // made the old revive gate skip and the resume dead-end.
    const { createJobCancelTool } = await import("../../easyclaw/src/agents/tools/jobs/job-cancel.js");
    const { reactivateJobIfNeeded } = await import("../../easyclaw/src/jobs/model/reactivate.js");
    const { createJobResumeTool } = await import("../../easyclaw/src/agents/tools/jobs/job-resume.js");
    const { listTasks } = await import("../../easyclaw/src/jobs/store/tasks.js");

    await saveJob(makeJob());
    await saveRuns(JOB_ID, [makeRun("active")]);
    await saveTasks(JOB_ID, [makeTask("t-a", "pending")]);

    const cancelTool = createJobCancelTool(
      "agent:main:test",
      vi.fn(async () => ({ runId: "stop" })) as never,
    );
    await cancelTool.execute("t", { jobId: JOB_ID, reason: "cancelled mid-flight" });
    expect((await getJob(JOB_ID))?.status).toBe("cancelled");

    // The coordinator adds a task to the job it was told to stop.
    const reopened = (await getJob(JOB_ID)) as Job;
    await reactivateJobIfNeeded(reopened);
    expect((await getJob(JOB_ID))?.status).toBe("active");

    const result = (await createJobResumeTool().execute("t", {
      jobId: JOB_ID,
      reason: "pick it back up",
    })) as { content: Array<{ text: string }> };
    const payload = JSON.parse(result.content[0].text) as Record<string, any>;

    // The board must come back even though the job's own status is active.
    expect(payload.revived).toMatchObject({ runs: 1, tasks: 1 });
    expect((await listRuns(JOB_ID)).find((r) => r.id === RUN_ID)?.status).toBe("active");
    expect((await listTasks(JOB_ID)).every((t) => t.status === "pending")).toBe(true);
  });

  describe("dispatching the coordinator immediately", () => {
    // Arming needsResume alone leaves the coordinator idle until the
    // orchestrator's next 30s tick, which reads as a job that was told to
    // resume and then sat there. Observed on mai as a multi-second dead gap.
    it("fires the resume now and says so", async () => {
      const { createJobResumeTool } = await import("../../easyclaw/src/agents/tools/jobs/job-resume.js");
      await seedCancelledBoard();
      const dispatch = vi.fn(async () => true);

      const result = (await createJobResumeTool(dispatch).execute("t", {
        jobId: JOB_ID,
        reason: "go",
      })) as { content: Array<{ text: string }> };
      const payload = JSON.parse(result.content[0].text) as Record<string, any>;

      expect(dispatch).toHaveBeenCalledWith(JOB_ID);
      expect(payload.dispatchedNow).toBe(true);
    });

    it("still resumes when the immediate dispatch fails", async () => {
      // The job is already armed at that point, so a dispatch failure costs
      // latency and nothing else: the 30s tick still picks it up.
      const { createJobResumeTool } = await import("../../easyclaw/src/agents/tools/jobs/job-resume.js");
      await seedCancelledBoard();
      const dispatch = vi.fn(async () => {
        throw new Error("subagent runtime unavailable");
      });

      const result = (await createJobResumeTool(dispatch).execute("t", {
        jobId: JOB_ID,
        reason: "go",
      })) as { content: Array<{ text: string }> };
      const payload = JSON.parse(result.content[0].text) as Record<string, any>;

      expect(payload.status).toBe("ok");
      expect(payload.needsResume).toBe(true);
      expect(payload.dispatchedNow).toBe(false);
    });

    it("leaves callers that wired no dispatcher exactly as they were", async () => {
      const { createJobResumeTool } = await import("../../easyclaw/src/agents/tools/jobs/job-resume.js");
      await seedCancelledBoard();

      const result = (await createJobResumeTool().execute("t", {
        jobId: JOB_ID,
        reason: "go",
      })) as { content: Array<{ text: string }> };
      const payload = JSON.parse(result.content[0].text) as Record<string, any>;

      expect(payload.status).toBe("ok");
      expect(payload.dispatchedNow).toBeNull();
    });
  });

  it("only reports a resume it actually drove into a real run", async () => {
    const job = await seedCancelledBoard();
    const { run, sessionKeys } = recordingSubagentRun();

    const resumed = await resumeJob(job, run, log);

    // The invariant that survived #150: a reported resume must have driven a
    // session belonging to a run that exists. It is NOT "an active run must
    // exist" -- resuming into a terminal run is legitimate.
    if (resumed) {
      const realRunIds = new Set((await listRuns(JOB_ID)).map((r) => r.id));
      expect(sessionKeys).not.toHaveLength(0);
      for (const key of sessionKeys) {
        expect(realRunIds.has(runIdFromSessionKey(key) ?? "")).toBe(true);
      }
    }
  });
});
