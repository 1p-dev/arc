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
 *   - it is typed `job-cancelled-stop`, which is deliberately absent from the
 *     gateway's tool-capable system-entry list, so the interrupted coordinator
 *     has no tools to call task_add with even if it decides to.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { closeDb, setDbPathForTests } from "../../plugin/src/db.js";
import { createJobCancelTool } from "../../plugin/src/tools/job-cancel.js";
import { saveJob, saveRuns, saveTasks } from "../../plugin/src/registry.js";
import type { Job, Run, Task } from "../../plugin/src/types.js";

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

/** Only the coordinator stops, not the originating-chat cancellation callback. */
function coordinatorStops(deliveries: Delivery[]): Delivery[] {
  return deliveries.filter((d) => d.input.type === "job-cancelled-stop");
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
    expect(payload.cancelled).toBe(true);
    expect(payload.coordinatorStops[0].error).toMatch(/no such session/);
  });
});
