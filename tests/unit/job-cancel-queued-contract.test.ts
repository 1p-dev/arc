/**
 * `job_cancel` reports an intent as an outcome (#461).
 *
 * Observed by the shakedown suite on mai (commit d6b9f3826, run tag
 * shakedown-20260819-1705), job dcf541b6, run 1a82772f:
 *
 *   17:12:46.850Z  job_cancel -> cancelled: true, runsCancelled: 1,
 *                  coordinatorsStopped: 1, termination: requested,
 *                  cancellationTurn: queued
 *   17:12:53.581Z  job_status -> job active, run cancelled, and a task
 *                  whose createdAt was 17:12:53.581Z -- created seven
 *                  seconds AFTER the cancel reported success
 *   17:13:54.718Z  a second job_cancel returns tasksCancelled: 1 and
 *                  contains it
 *
 * The task's createdAt is after the first cancel returned, so this is
 * creation-after-return, not a delayed view of something that already
 * existed. The first describe pins that sequence: it is a characterisation
 * of today's behaviour and passes on unfixed code.
 *
 * The second describe is the contract, and fails without the fix.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../easyclaw/src/easy-db/orchestration-store.js";
import { createJobCancelTool } from "../../easyclaw/src/agents/tools/jobs/job-cancel.js";
import { createTaskAddTool } from "../../easyclaw/src/agents/tools/jobs/task-add.js";
import { getJob, saveJob } from "../../easyclaw/src/jobs/store/jobs.js";
import { listRuns, saveRuns } from "../../easyclaw/src/jobs/store/runs.js";
import { listTasks, saveTasks } from "../../easyclaw/src/jobs/store/tasks.js";
import { recordWorkerSpawn } from "../../easyclaw/src/jobs/store/worker-ledger.js";
import type { Job, Run, Task } from "../../easyclaw/src/orchestration/types.js";

const JOB_ID = "job-cancel-queued";
const RUN_ID = "run-a";
const COORD = `agent:coordinator:subagent:job-${JOB_ID}-${RUN_ID}`;

function iso(minutesAgo: number): string {
  return new Date(Date.now() - minutesAgo * 60_000).toISOString();
}

function makeJob(): Job {
  return {
    id: JOB_ID,
    title: "Shakedown reachability",
    description: "Cancelled while the coordinator was mid-turn.",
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
    tasks: ["t1"],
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
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cancel-queued-"));
  setDbPathForTests(path.join(tmpDir, "test.db"));
  vi.clearAllMocks();
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function seed(): Promise<void> {
  await saveJob(makeJob());
  await saveRuns(JOB_ID, [makeRun()]);
  await saveTasks(JOB_ID, [makeTask()]);
}

/**
 * The coordinator is mid-turn, so the interrupt is accepted for delivery and
 * the turn carries on. This is the live case: `job_cancel` interrupts rather
 * than queues precisely because the coordinator is normally running at this
 * moment, and an interrupt joins the turn WITHOUT removing its tools.
 */
function acceptingDeliver() {
  return vi.fn(async () => ({ deliveryId: "d", status: "queued" as const }));
}

async function cancel(deliver: unknown) {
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

/** What the coordinator does with the rest of its turn, as its own session. */
async function coordinatorAddsTask(title: string) {
  const tool = createTaskAddTool("coordinator", COORD);
  const result = (await tool.execute("t", {
    jobId: JOB_ID,
    title,
    description: "Work dispatched after the cancel returned.",
  })) as { content: Array<{ text: string }> };
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

describe("the gap, reproduced", () => {
  it("lets the coordinator create a task after job_cancel returned success", async () => {
    await seed();

    const payload = await cancel(acceptingDeliver());
    const returnedAt = new Date().toISOString();

    // What the caller was told.
    expect(payload.status).toBe("ok");
    expect(payload.cancellation).toBe("requested");
    expect(payload.runsCancelled).toBe(1);
    expect(payload.termination).toBe("requested");
    expect((await getJob(JOB_ID))?.status).toBe("cancelled");

    // The coordinator's turn continues and dispatches more work.
    const task = await coordinatorAddsTask("Record shakedown reachability");
    expect(task.error).toBeUndefined();
    expect(task.id).toBeTruthy();

    // Creation-after-return, established by timestamp rather than inference:
    // this is the distinction between the defect and a stale read.
    expect(new Date(task.createdAt as string).getTime()).toBeGreaterThanOrEqual(
      new Date(returnedAt).getTime(),
    );

    // The exact tri-state the shakedown saw: an ACTIVE job over a CANCELLED
    // run carrying a PENDING task.
    expect((await getJob(JOB_ID))?.status).toBe("active");
    expect((await listRuns(JOB_ID)).find((r) => r.id === RUN_ID)?.status).toBe("cancelled");
    const fresh = (await listTasks(JOB_ID)).find((t) => t.id === task.id);
    expect(fresh?.status).toBe("pending");
  });

  it("is self-healing: a second cancel contains the task the first one missed", async () => {
    await seed();
    await cancel(acceptingDeliver());
    const task = await coordinatorAddsTask("Record shakedown reachability");

    const second = await cancel(acceptingDeliver());

    // The observed second call reported tasksCancelled: 1.
    expect(second.tasksCancelled).toBe(1);
    expect((await getJob(JOB_ID))?.status).toBe("cancelled");
    expect((await listTasks(JOB_ID)).find((t) => t.id === task.id)?.status).toBe("cancelled");
  });
});

const WORKER = "agent:general:subagent:w1";

/** A live worker in the ledger, so there is a real target to signal. */
async function seedWithWorker(): Promise<void> {
  await seed();
  recordWorkerSpawn({
    jobId: JOB_ID,
    runId: RUN_ID,
    taskId: "t1",
    agentId: "general",
    workerSessionKey: WORKER,
    coordinatorSessionKey: COORD,
  } as never);
}

describe("what cancellation may claim about stops it never made", () => {
  /**
   * The low-disk safeguard is the only non-LLM caller, and it builds the tool
   * with no `subagentRun` and no `cancellationDeliver`
   * (disk-safeguard-orchestration.ts:43). Every stop path is then skipped: the
   * worker loop had nowhere to send (job-cancel.ts:136) and the coordinator
   * block is gated on the deliver (:185).
   *
   * Both stop arrays used to end EMPTY, and an empty array means "there was
   * nothing running to stop" -- so terminationStateFromStops answered
   * "requested", documented as "the stop signal was delivered". A safeguard
   * that reached nobody was told it had reached everybody, and it checks
   * `status === "ok"` and never polls (:46), so nothing downstream corrects it.
   *
   * A target we had no way to signal is a target that was never told. That is
   * a FAILED delivery, not an absent one.
   */
  it("reports failed when it had no way to signal anyone", async () => {
    await seedWithWorker();

    const tool = createJobCancelTool("system:disk-safeguard");
    const result = (await tool.execute(`disk-safeguard:${JOB_ID}`, {
      jobId: JOB_ID,
      reason: "Low-disk safeguard entered (episode e1).",
    })) as { content: Array<{ text: string }> };
    const payload = JSON.parse(result.content[0].text) as Record<string, unknown>;

    // The store really is cancelled; that half was always true.
    expect(payload.status).toBe("ok");
    expect(payload.cancellation).toBe("requested");
    expect((await getJob(JOB_ID))?.status).toBe("cancelled");

    // But nobody was told, and the payload must say so.
    expect(payload.termination).toBe("failed");
    expect(payload.coordinatorsStopped).toBe(0);

    // The unreachable targets are recorded rather than dropped, so a reader
    // can see WHICH ones were never told.
    const stops = payload.stopMessages as Array<Record<string, unknown>>;
    expect(stops).toHaveLength(1);
    expect(stops[0].workerSessionKey).toBe(WORKER);
    expect(stops[0].error).toBeTruthy();

    const coordinatorStops = payload.coordinatorStops as Array<Record<string, unknown>>;
    expect(coordinatorStops).toHaveLength(1);
    expect(coordinatorStops[0].sessionKey).toBe(COORD);
    expect(coordinatorStops[0].error).toBeTruthy();
  });

  /**
   * `coordinatorsStopped` was the LENGTH of an array the catch also pushes to
   * (job-cancel.ts:218-221, :279), so a coordinator whose chat was gone counted
   * as one that stopped. The same payload could carry `termination: "failed"`
   * and `coordinatorsStopped: 1`.
   */
  it("does not count a coordinator it failed to reach as one it stopped", async () => {
    await seedWithWorker();
    const deliver = vi.fn(async () => {
      throw new Error("no such session");
    });

    const payload = await cancel(deliver);

    expect(payload.termination).toBe("failed");
    expect(payload.coordinatorsStopped).toBe(0);
    // The attempt is still reported, with its error, so the failure is visible.
    expect(payload.coordinatorStops).toHaveLength(1);
  });

  it("counts only the coordinators it actually reached", async () => {
    await seedWithWorker();
    const deliver = vi.fn(async () => ({ deliveryId: "d", status: "queued" as const }));

    const payload = await cancel(deliver);

    expect(payload.termination).toBe("requested");
    expect(payload.coordinatorsStopped).toBe(1);
  });

  /**
   * Regression guard for the distinction this change is built on. A job with no
   * live worker and no coordinator session key has nothing to signal, which is
   * NOT the same as having no way to signal. That case stays "requested" and
   * `terminationStateFromStops([])` keeps its existing meaning.
   */
  it("still reports requested when there was genuinely nothing to stop", async () => {
    await saveJob(makeJob());
    await saveRuns(JOB_ID, [{ ...makeRun(), coordinatorSessionKey: undefined } as Run]);
    await saveTasks(JOB_ID, [makeTask()]);

    const payload = await cancel(vi.fn(async () => ({ deliveryId: "d", status: "queued" as const })));

    expect(payload.termination).toBe("requested");
    expect(payload.stopMessages).toEqual([]);
    expect(payload.coordinatorStops).toEqual([]);
    expect(payload.coordinatorsStopped).toBe(0);
  });
});
