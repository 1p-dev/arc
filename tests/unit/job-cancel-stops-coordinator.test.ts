/**
 * Cancelling a job must stop the COORDINATOR, not just the workers.
 *
 * Cancellation used to send workers a cooperative stop and leave the
 * coordinator running. On mai (2026-08-16) it kept executing its plan into a
 * job it had just been told was cancelled: it called `task_add` 2.5 seconds
 * after the cancel, and `task_add` reactivates a non-active job, so the job
 * came back `active` over a run and tasks that stayed `cancelled`. A later
 * resume then had nothing runnable to resume into and the job sat dead.
 *
 * Two properties keep that shut, and both are asserted here:
 *   - the signal is delivered with `steerMode: "interrupt"`, because the
 *     coordinator is typically mid-turn at exactly this moment and a queued
 *     turn would arrive after the damage;
 *   - it is typed `job-cancelled-stop`, which is absent from the gateway's
 *     tool-capable system-entry list, so a turn STARTED by it is tool-free.
 *     That is not a lock: an interrupt joins a running turn and keeps that
 *     turn's tools (measured on mai, 2026-08-16). It tells the agent to stop.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../easyclaw/src/easy-db/orchestration-store.js";
import { createJobCancelTool } from "../../easyclaw/src/agents/tools/jobs/job-cancel.js";
import { saveJob } from "../../easyclaw/src/jobs/store/jobs.js";
import { saveRuns } from "../../easyclaw/src/jobs/store/runs.js";
import { saveTasks } from "../../easyclaw/src/jobs/store/tasks.js";
import type { Job, Run, Task } from "../../easyclaw/src/orchestration/types.js";

const JOB_ID = "job-cancel-stops-coordinator";
const RUN_ID = "run-a";
const OTHER_RUN_ID = "run-b";
const COORD_A = `agent:coordinator:subagent:job-${JOB_ID}-${RUN_ID}`;
const COORD_B = `agent:coordinator:subagent:job-${JOB_ID}-${OTHER_RUN_ID}`;

function iso(minutesAgo: number): string {
  return new Date(Date.now() - minutesAgo * 60_000).toISOString();
}

function makeJob(): Job {
  return {
    id: JOB_ID,
    title: "Shakedown Jobs Probe",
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
    runs: [RUN_ID, OTHER_RUN_ID],
  } as Job;
}

function makeRun(id: string, status: Run["status"], coordinatorSessionKey: string): Run {
  return {
    id,
    jobId: JOB_ID,
    instruction: "Do the work",
    createdAt: iso(60),
    status,
    tasks: [],
    dependsOn: [],
    order: 0,
    coordinatorSessionKey,
  } as Run;
}

function makeTask(id: string, status: Task["status"], runId = RUN_ID): Task {
  return {
    id,
    jobId: JOB_ID,
    runId,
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

type Delivery = {
  sessionKey: string;
  idempotencyKey: string;
  steerMode?: string;
  input: { kind: string; type: string; text: string; data?: Record<string, unknown> };
};

function recordingDeliver() {
  const deliveries: Delivery[] = [];
  const deliver = vi.fn(async (params: Delivery) => {
    deliveries.push(params);
    return { deliveryId: `d-${deliveries.length}`, status: "queued" as const };
  });
  return { deliver: deliver as never, deliveries };
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "job-cancel-coordinator-"));
  setDbPathForTests(path.join(tmpDir, "test.db"));
  vi.clearAllMocks();
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** One cancellable run, so the single-coordinator assertions stay unambiguous. */
async function seed(): Promise<void> {
  await saveJob(makeJob());
  await saveRuns(JOB_ID, [
    makeRun(RUN_ID, "active", COORD_A),
    makeRun(OTHER_RUN_ID, "done", COORD_B),
  ]);
  await saveTasks(JOB_ID, [makeTask("t1", "claimed")]);
}

async function cancel(deliver: never) {
  const tool = createJobCancelTool(
    "agent:main:test",
    vi.fn(async () => ({ runId: "stop" })) as never,
    deliver,
  );
  const result = (await tool.execute("t", {
    jobId: JOB_ID,
    reason: "operator stopped it",
  })) as { content: Array<{ text: string }> };
  return JSON.parse(result.content[0].text) as Record<string, any>;
}

/** Only the coordinator stops, not the originating-chat callback or a worker. */
function coordinatorStops(deliveries: Delivery[]): Delivery[] {
  return deliveries.filter(
    (d) => d.input.type === "job-cancelled-stop" && d.input.data?.role === "coordinator",
  );
}

function workerStops(deliveries: Delivery[]): Delivery[] {
  return deliveries.filter(
    (d) => d.input.type === "job-cancelled-stop" && d.input.data?.role === "worker",
  );
}

describe("cancelling a job stops its coordinator", () => {
  it("interrupts the coordinator instead of queueing behind its current turn", async () => {
    await seed();
    const { deliver, deliveries } = recordingDeliver();

    await cancel(deliver);

    const stops = coordinatorStops(deliveries);
    expect(stops).toHaveLength(1);
    // Queued would arrive after the coordinator finished the very turn in which
    // it was calling task_add. Interrupt is the whole point.
    expect(stops[0].steerMode).toBe("interrupt");
    expect(stops[0].sessionKey).toBe(COORD_A);
  });

  it("tells the coordinator plainly not to add or dispatch more work", async () => {
    await seed();
    const { deliver, deliveries } = recordingDeliver();

    await cancel(deliver);

    const stop = coordinatorStops(deliveries)[0];
    expect(stop.input.type).toBe("job-cancelled-stop");
    expect(stop.input.text).toMatch(/stop work on it now/i);
    expect(stop.input.text).toMatch(/do not add, retry or dispatch/i);
    expect(stop.input.data).toMatchObject({ jobId: JOB_ID, reason: "operator stopped it" });
  });

  it("reaches every run it actually cancelled, and no others", async () => {
    // run-b is `pending`, so job_cancel cancels it too and its coordinator
    // must be stopped as well. A run that was already terminal must not be.
    await saveJob(makeJob());
    await saveRuns(JOB_ID, [
      makeRun(RUN_ID, "active", COORD_A),
      makeRun(OTHER_RUN_ID, "pending", COORD_B),
      makeRun("run-done", "done", "agent:coordinator:subagent:job-done"),
    ]);
    await saveTasks(JOB_ID, []);
    const { deliver, deliveries } = recordingDeliver();

    await cancel(deliver);

    const keys = coordinatorStops(deliveries).map((d) => d.sessionKey).sort();
    expect(keys).toEqual([COORD_A, COORD_B].sort());
  });

  it("interrupts live workers too, tool-free, instead of queueing behind their turn", async () => {
    // The old worker stop went through subagentRun, which queues a turn: a
    // worker that was mid-turn -- the normal case when someone cancels --
    // carried on to the end of it. Worse, the stop text ASKS it not to call
    // task_complete on a cancelled task, which a queued message cannot even
    // deliver until the turn is over.
    const { recordWorkerSpawn } = await import("../../easyclaw/src/jobs/store/worker-ledger.js");
    await seed();
    recordWorkerSpawn({
      jobId: JOB_ID,
      runId: RUN_ID,
      taskId: "t1",
      agentId: "general",
      workerSessionKey: "agent:general:subagent:w1",
      coordinatorSessionKey: COORD_A,
    } as never);
    const { deliver, deliveries } = recordingDeliver();

    const payload = await cancel(deliver);

    const stops = workerStops(deliveries);
    expect(stops).toHaveLength(1);
    expect(stops[0].sessionKey).toBe("agent:general:subagent:w1");
    expect(stops[0].steerMode).toBe("interrupt");
    expect(stops[0].input.text).toMatch(/do not call task_complete/i);
    expect(payload.workersCancelled).toBe(1);

    // Coordinator and worker are stopped by the same mechanism, once each.
    expect(coordinatorStops(deliveries)).toHaveLength(1);
  });

  it("still cancels the job when the coordinator's chat is gone", async () => {
    await seed();
    const deliver = vi.fn(async (params: Delivery) => {
      if (params.input.type === "job-cancelled-stop") {
        const err = new Error("no such session");
        err.name = "SessionInputTargetNotFoundError";
        throw err;
      }
      return { deliveryId: "d", status: "queued" as const };
    });

    const payload = await cancel(deliver as never);

    // The runs and tasks are already cancelled; a missing coordinator chat is
    // not a reason to fail the operator's cancellation.
    expect(payload.status).toBe("ok");
    // Renamed from `cancelled: true` under the 2026-08-19 ruling that
    // job_cancel STARTS cancellation rather than completing it (#461).
    expect(payload.cancellation).toBe("requested");
    expect(payload.coordinatorStops[0].error).toMatch(/no such session/);
  });
});
