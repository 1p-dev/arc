/**
 * A cancelled worker is not reminded to carry on.
 *
 * `worker_cancel` marks the worker's ledger row cancelled, stops the worker
 * and tells it why, and it leaves the task claimed for the coordinator to
 * reassign. When the stopped run ends, the silent-exit reminder sees a claimed
 * task with no closing call. Its text is "Continue any remaining work, then
 * close the task with task_complete or task_fail": the opposite of the stop,
 * and both of those tools refuse a cancelled worker.
 *
 * Nothing used to stop it on purpose. The cancel's old stop message went
 * undeclared, the `agent` method took it for the operator's own message, and
 * the reminder's operator-engaged skip covered the next ten minutes. The
 * reminder now reads the ledger itself.
 *
 * The tool as the core install registers it, the real ledger and the real
 * task board over an in-memory DB. The worker here has no session, so the
 * stop finds nothing running; a worker cut in the middle of a tool call is in
 * `agents/tools/jobs/worker-cancel.hard-stop.harness.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearAutoBumpPending } from "../../agents/announce-suppression/auto-bump.js";
import { __testing as abortRecords, recordSessionAbort } from "../../agents/session-abort-record.js";
import { findClaimedTasksForSession } from "../../jobs/store/task-sessions.js";
import { getWorkerRunBySession, recordWorkerSpawn } from "../../jobs/store/worker-ledger.js";
import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb as getDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { coreToolFactories } from "../../plugins/core-registrations.js";
import { installSilentExitReminderHook } from "./silent-exit-reminder.js";

await import("../../agents/tools/core-tools-install.js");

// The cancel sends the worker no message, so nothing reads as the operator
// writing. Nobody is engaged in these cases; that is the state the reminder
// has to handle.
vi.mock("../../sessions/operator-engagement.js", () => ({ isOperatorEngaged: () => false }));

const JOB = "job-cancelled-worker";

type Sent = { sessionKey: string; message: string };
type Tool = { execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }> };

/** `worker_cancel` exactly as the core install registers it, for the session calling it. */
function registeredWorkerCancel(sessionKey: string): Tool {
  for (const factory of coreToolFactories()) {
    try {
      const tool = factory({ sessionKey } as never);
      if (tool && !Array.isArray(tool) && tool.name === "worker_cancel") {
        return tool as unknown as Tool;
      }
    } catch {
      // Another tool's factory that needs more than this context.
    }
  }
  throw new Error("the core install registers no worker_cancel tool");
}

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
  abortRecords.reset();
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

    const cancel = registeredWorkerCancel("agent:coordinator:subagent:job-run");
    const result = await cancel.execute("call-1", { workerSessionKey: worker, reason: "the plan changed" });

    // What the cancellation leaves behind: a cancelled row, and the claim
    // still on the board for the coordinator to reassign.
    expect(JSON.parse(result.content[0].text)).toMatchObject({ cancelled: true, controlMode: "hard_abort" });
    expect(getWorkerRunBySession(worker)?.status).toBe("cancelled");
    expect(findClaimedTasksForSession(worker)).toHaveLength(1);

    endRun({ targetSessionKey: worker, runId: "run-b", outcome: "ok" });
    await settle();

    expect(sent).toEqual([]);
  });

  // The ledger hook records a killed session as cancelled, but it runs after
  // this one, so the reminder reads the hook's own verdict.
  it("sends no reminder for a run the session's manager killed, before the ledger row says cancelled", async () => {
    const worker = "agent:worker:subagent:silent-exit-killed";
    arrangeClaimedTask("task-killed", worker);
    const sent: Sent[] = [];
    const endRun = installReminder(sent);

    endRun({ targetSessionKey: worker, runId: "run-killed", outcome: "killed" });
    await settle();

    expect(getWorkerRunBySession(worker)?.status).not.toBe("cancelled");
    expect(sent).toEqual([]);
  });

  // A stopped run ends with the hook's `timeout`, like a run that ran out of
  // time. The stop the gateway queued for that run tells them apart.
  it.each(["user_stop", "manager_stop"] as const)(
    "sends no reminder for the run a %s ended, and does for a later silent exit",
    async (reason) => {
      const worker = `agent:worker:subagent:silent-exit-${reason}`;
      arrangeClaimedTask(`task-${reason}`, worker);
      const sent: Sent[] = [];
      const endRun = installReminder(sent);
      recordSessionAbort({ sessionKey: worker, runId: "run-stopped", reason });

      endRun({ targetSessionKey: worker, runId: "run-stopped", outcome: "timeout" });
      await settle();
      expect(sent).toEqual([]);

      // The stop spoke for that run only: a later turn that ends without a
      // closing call is a silent exit again.
      endRun({ targetSessionKey: worker, runId: "run-later", outcome: "ok" });
      await settle();
      clearAutoBumpPending(worker);
      expect(sent.map((reminder) => reminder.sessionKey)).toEqual([worker]);
    },
  );

  it("still reminds a worker whose run ran out of time, which no one stopped", async () => {
    const worker = "agent:worker:subagent:silent-exit-timeout";
    arrangeClaimedTask("task-timeout", worker);
    const sent: Sent[] = [];
    const endRun = installReminder(sent);
    recordSessionAbort({ sessionKey: worker, runId: "run-timeout", reason: "request_timeout" });

    endRun({ targetSessionKey: worker, runId: "run-timeout", outcome: "timeout" });
    await settle();
    clearAutoBumpPending(worker);

    expect(sent.map((reminder) => reminder.sessionKey)).toEqual([worker]);
  });
});
