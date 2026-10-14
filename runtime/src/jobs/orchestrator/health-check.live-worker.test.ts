/**
 * The bail-out does not fire over a live worker (#722 point 2).
 *
 * The reported shape, rebuilt on a real orchestration database: an active
 * run whose only task is done, a resume budget already spent, and the worker
 * that finished the task still in its session. The old sweep read the task
 * board alone, saw "all tasks terminal", raised stale-active-run, hit the cap
 * and wrote `bailedOutAt` with "awaiting operator action" while the worker
 * ran. The ledger now decides. The control case, with the worker's row aged
 * past the liveness window, proves the fixture reaches the escalation at all.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import type { TaggedLogger } from "../../logging/tagged-log.js";
import type { Job, Run, Task } from "../../orchestration/types.js";
import { getJob, saveJob } from "../store/jobs.js";
import { listMessages } from "../store/mailbox.js";
import { saveRuns } from "../store/runs.js";
import { saveTasks } from "../store/tasks.js";
import { recordWorkerSpawn, recordWorkerSpawnResult } from "../store/worker-ledger.js";
import { checkJob } from "./health-check.js";
import { WORKER_LIVENESS_MS } from "./timings.js";

const JOB_ID = "job-ceda36be";
const RUN_ID = "run-phase-b";
const TASK_ID = "task-390758c7";
const WORKER_SESSION = "agent:coder:subagent:job-ceda36be-worker-a40798d9";
const OLD = "2026-09-10T12:00:00.000Z";

function makeJob(): Job {
  return {
    id: JOB_ID,
    title: "Phase B Nachbesserung Entity-Labels",
    description: "Two agents, sixteen tasks.",
    status: "active",
    createdAt: OLD,
    updatedAt: OLD,
    workspaces: [],
    team: {
      coordinator: { agentId: "coordinator", role: "Coordinator", mode: "normal" },
      members: [],
      config: { planApproval: false, maxResumeAttempts: 3 },
    },
    runs: [RUN_ID],
    createdBySession: "agent:main:aa:operator-chat",
    orchestrator: { resumeAttempts: 3 },
  } as Job;
}

function makeRun(): Run {
  return {
    id: RUN_ID,
    jobId: JOB_ID,
    instruction: "Repair the entity labels",
    createdAt: OLD,
    status: "active",
    tasks: [TASK_ID],
    dependsOn: [],
    order: 0,
    coordinatorSessionKey: "agent:coordinator:subagent:job-ceda36be-run-phase-b",
  };
}

function makeDoneTask(): Task {
  return {
    id: TASK_ID,
    jobId: JOB_ID,
    runId: RUN_ID,
    title: "final QA batch",
    description: "",
    status: "done",
    assignedTo: "coder",
    dependsOn: [],
    createdBy: "coordinator",
    createdAt: OLD,
    claimedAt: OLD,
    completedAt: OLD,
    sessionKey: WORKER_SESSION,
    workspaceIndexes: [],
    artifacts: [],
    recoveryAttempts: 0,
  };
}

type Spy = ReturnType<typeof vi.fn>;
type SpiedLogger = TaggedLogger & { info: Spy; warn: Spy; infoDedup: Spy };

function makeLogger(): SpiedLogger {
  return {
    info: vi.fn(),
    infoDedup: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as SpiedLogger;
}

function spawnRunningWorker(): void {
  recordWorkerSpawn({
    jobId: JOB_ID,
    runId: RUN_ID,
    taskId: TASK_ID,
    agentId: "coder",
    workerSessionKey: WORKER_SESSION,
    coordinatorSessionKey: makeRun().coordinatorSessionKey,
  });
  recordWorkerSpawnResult(WORKER_SESSION, "subagent-run-a40798d9");
}

function ageWorkerRowPastLiveness(): void {
  const stale = new Date(Date.now() - WORKER_LIVENESS_MS - 60_000).toISOString();
  getOrchestrationDb()
    .prepare("UPDATE job_worker_runs SET spawnedAt = ?, linkedAt = NULL, lastSeenAt = ? WHERE workerSessionKey = ?")
    .run(stale, stale, WORKER_SESSION);
}

async function seed(): Promise<Job> {
  const job = makeJob();
  await saveJob(job);
  await saveRuns(JOB_ID, [makeRun()]);
  await saveTasks(JOB_ID, [makeDoneTask()]);
  return job;
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "health-check-live-worker-"));
  setOrchestrationDbPathForTests(path.join(tmpDir, "orchestration.db"));
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("the bail-out over a terminal board with a spent budget", () => {
  it("control: with no live worker it flags the operator, as it always did", async () => {
    const job = await seed();
    spawnRunningWorker();
    ageWorkerRowPastLiveness();
    const log = makeLogger();
    const subagentRun = vi.fn(async () => ({ runId: "bubble" }));

    await checkJob(job, log, subagentRun);

    const stored = await getJob(JOB_ID);
    expect(stored?.orchestrator?.bailedOutAt).toBeTruthy();
    expect(stored?.orchestrator?.needsOperatorAt).toBeTruthy();
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ evt: "bailed-out", job: JOB_ID }),
      "awaiting operator action",
    );
    expect((await listMessages(JOB_ID)).some((m) => m.toAgentId === "operator")).toBe(true);
    expect(subagentRun).toHaveBeenCalledTimes(1);
  });

  it("does not flag the operator while the worker that finished the task is still running", async () => {
    const job = await seed();
    spawnRunningWorker();
    const log = makeLogger();
    const subagentRun = vi.fn(async () => ({ runId: "bubble" }));

    await checkJob(job, log, subagentRun);

    const stored = await getJob(JOB_ID);
    expect(stored?.orchestrator?.bailedOutAt).toBeUndefined();
    expect(stored?.orchestrator?.needsOperatorAt).toBeUndefined();
    expect(stored?.orchestrator?.operatorAlertedAt).toBeUndefined();
    expect(stored?.orchestrator?.needsResume).not.toBe(true);
    expect(log.warn).not.toHaveBeenCalled();
    expect(subagentRun).not.toHaveBeenCalled();
    expect((await listMessages(JOB_ID)).some((m) => m.toAgentId === "operator")).toBe(false);
    // And it says why, once, on the run.
    expect(log.infoDedup).toHaveBeenCalledWith(
      expect.objectContaining({ evt: "stale-active-worker-alive", job: JOB_ID, run: RUN_ID }),
      expect.any(String),
    );
  });

  it("does not raise a second prompt beside a review the coordinator opened meanwhile (point 3)", async () => {
    const job = await seed();
    const log = makeLogger();
    const subagentRun = vi.fn(async () => ({ runId: "bubble" }));

    const checking = checkJob(job, log, subagentRun);
    // The sweep has taken its snapshots; the coordinator parks the job with a
    // question before the locked escalation re-reads it.
    let parking: Promise<void> | undefined;
    queueMicrotask(() => {
      parking = (async () => {
        const current = (await getJob(JOB_ID))!;
        current.orchestrator = {
          ...current.orchestrator,
          pendingReview: { summary: "Which label set?", questions: ["A or B?"], requestedAt: new Date().toISOString() },
        } as Job["orchestrator"];
        await saveJob(current);
      })();
    });
    await checking;
    await parking;

    const stored = await getJob(JOB_ID);
    expect(stored?.orchestrator?.pendingReview).toBeTruthy();
    expect(stored?.orchestrator?.bailedOutAt).toBeUndefined();
    expect(stored?.orchestrator?.needsOperatorAt).toBeUndefined();
    expect(subagentRun).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({ evt: "bail-out-deferred-pending-review", job: JOB_ID }),
      expect.any(String),
    );
  });
});
