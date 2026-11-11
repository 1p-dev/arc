/**
 * A cancelled worker is not reminded to carry on.
 *
 * `worker_cancel` marks the worker's ledger row cancelled and sends it "Stop
 * work now", and it leaves the task claimed for the coordinator to reassign.
 * When the worker's run then ends, the silent-exit reminder sees a claimed
 * task with no closing call. Its text is "Continue any remaining work, then
 * close the task with task_complete or task_fail": the opposite of the stop,
 * and both of those tools refuse a cancelled worker.
 *
 * Nothing used to stop it on purpose. The stop was sent undeclared, the
 * `agent` method took it for the operator's own message, and the reminder's
 * operator-engaged skip covered the next ten minutes. The stop now says it is
 * the runtime's, so the reminder reads the ledger itself.
 *
 * The real tool, the real ledger and the real task board over an in-memory DB.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearAutoBumpPending } from "../../agents/announce-suppression/auto-bump.js";
import { createWorkerCancelTool } from "../../agents/tools/jobs/workers.js";
import { findClaimedTasksForSession } from "../../jobs/store/task-sessions.js";
import { getWorkerRunBySession, recordWorkerSpawn } from "../../jobs/store/worker-ledger.js";
import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb as getDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { installSilentExitReminderHook } from "./silent-exit-reminder.js";

// The stop is declared as the runtime's own message, so it no longer reads as
// the operator writing (pinned in gateway/server-methods/agent.test.ts). Nobody
// is engaged in these cases; that is the state the reminder now has to handle.
vi.mock("../../sessions/operator-engagement.js", () => ({ isOperatorEngaged: () => false }));

const JOB = "job-cancelled-worker";

type Sent = { sessionKey: string; message: string };

/** A claimed task owned by a live worker session, as the spawn path leaves it. */
function arrangeClaimedTask(taskId: string, workerSessionKey: string): void {
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT OR IGNORE INTO jobs (id, title, description, status, createdAt, updatedAt)
     VALUES (?, 'job', 'desc', 'active', ?, ?)`,
  ).run(JOB, now, now);
  db.prepare(
    `INSERT INTO tasks (id, jobId, runId, title, description, status, assignedTo, createdBy, createdAt, claimedAt, sessionKey)
     VALUES (?, ?, 'run-1', 'do the thing', 'desc', 'claimed', 'worker', 'coordinator', ?, ?, ?)`,
  ).run(taskId, JOB, now, now, workerSessionKey);
  recordWorkerSpawn({ jobId: JOB, runId: "run-1", taskId, agentId: "worker", workerSessionKey });
}

/** The hook as the gateway installs it, with every message it sends collected. */
function installReminder(sent: Sent[]): (event: { targetSessionKey: string; runId: string; outcome: string }) => void {
  let onSubagentEnded: ((event: unknown) => void) | undefined;
  installSilentExitReminderHook({
    on: (_name: string, handler: (event: unknown) => void) => {
      onSubagentEnded = handler;
    },
    logger: { info: vi.fn(), warn: vi.fn() },
    runtime: {
      subagent: {
        run: async (params: Sent) => {
          sent.push({ sessionKey: params.sessionKey, message: params.message });
          return { runId: "reminder-run" };
        },
      },
    },
  } as never);
  if (!onSubagentEnded) {
    throw new Error("the reminder did not register for subagent_ended");
  }
  return onSubagentEnded;
}

/** The reminder is sent from a `setImmediate`; let it and its promise settle. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  setDbPathForTests(":memory:");
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
});

describe("the silent-exit reminder and a cancelled worker", () => {
  it("reminds a worker whose run ended with its task still claimed", async () => {
    const worker = "agent:worker:subagent:silent-exit-live";
    arrangeClaimedTask("task-live", worker);
    const sent: Sent[] = [];
    const endRun = installReminder(sent);

    endRun({ targetSessionKey: worker, runId: "run-a", outcome: "ok" });
    await settle();
    clearAutoBumpPending(worker);

    expect(sent).toHaveLength(1);
    expect(sent[0].sessionKey).toBe(worker);
    expect(sent[0].message).toContain("[[oc:silent-exit-reminder]]");
  });

  it("sends no reminder to a worker that worker_cancel stopped, though its task stays claimed", async () => {
    const worker = "agent:worker:subagent:silent-exit-cancelled";
    arrangeClaimedTask("task-cancelled", worker);
    const sent: Sent[] = [];
    const endRun = installReminder(sent);

    const stops: Sent[] = [];
    const cancel = createWorkerCancelTool("agent:coordinator:subagent:job-run", async (params) => {
      stops.push({ sessionKey: params.sessionKey, message: params.message });
      return { runId: "stop-run" };
    });
    await cancel.execute("call-1", { workerSessionKey: worker, reason: "the plan changed" });

    // What the cancellation leaves behind: a stop sent, a cancelled row, and
    // the claim still on the board for the coordinator to reassign.
    expect(stops).toHaveLength(1);
    expect(stops[0].message).toContain("Stop work now");
    expect(getWorkerRunBySession(worker)?.status).toBe("cancelled");
    expect(findClaimedTasksForSession(worker)).toHaveLength(1);

    endRun({ targetSessionKey: worker, runId: "run-b", outcome: "ok" });
    await settle();

    expect(sent).toEqual([]);
  });
});
