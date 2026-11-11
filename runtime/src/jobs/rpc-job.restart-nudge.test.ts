import * as path from "node:path";
/**
 * The restart nudge is the runtime's message, sent by the runtime.
 *
 * After a gateway restart every worker that still holds a claimed task has a
 * nudge queued on its job. `job.healthCheck` used to hand those to the browser
 * that polled it, and the browser sent each one through the `agent` method
 * with nothing declared. That method takes an undeclared message from the chat
 * UI for a person's, so each worker's chat was recorded as one a person had
 * written in: the web chat for good, with its skill and the Cards guidance,
 * and operator-engaged for ten minutes.
 *
 * Pinned here: the health check sends the nudge itself and declares it, and
 * the browser is handed nothing to send.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionStore } from "../config/sessions.js";
import { liftSessionHalt } from "../gateway/session-lifecycle-state.js";
import { loadSessionEntry } from "../gateway/session-utils.js";
import {
  closeOrchestrationDb as closeDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { registerJobRpcs } from "./rpc-job.js";
import { getJob, saveJob } from "./store/jobs.js";
import { dropTempStore, makeTempStoreDir, mkJob } from "./store/store-test-support.js";
import { markWorkerTerminal, recordWorkerSpawn, reviveCancelledWorkerRuns } from "./store/worker-ledger.js";

const WORKER = "agent:general:subagent:restart-nudge-worker";

let directory: string | undefined;
type Handler = (ctx: {
  params: Record<string, unknown>;
  respond: (ok: boolean, payload: Record<string, unknown>) => void;
}) => unknown;

let handlers: Map<string, Handler>;
let subagentRun: ReturnType<typeof vi.fn>;

async function healthCheck(): Promise<Record<string, unknown>> {
  const handler = handlers.get("job.healthCheck");
  if (!handler) {
    throw new Error("job.healthCheck is not registered");
  }
  let payload: Record<string, unknown> | undefined;
  await handler({
    params: {},
    respond: (_ok: boolean, body: Record<string, unknown>) => {
      payload = body;
    },
  });
  if (!payload) {
    throw new Error("job.healthCheck did not respond");
  }
  return payload;
}

/** A job as `startupRecovery` leaves it: one claimed task whose worker is to be told to carry on. */
async function seedJobWithQueuedNudge(jobId: string): Promise<void> {
  await saveJob(
    mkJob(jobId, {
      title: "Quarterly report",
      orchestrator: {
        taskResumeNudges: [
          {
            taskId: "task-1",
            taskTitle: "Draft the summary",
            sessionKey: WORKER,
            reason: "Gateway restart -- worker session still has context",
            queuedAt: "2026-11-11T08:00:00.000Z",
          },
        ],
      },
    }),
  );
}

beforeEach(() => {
  directory = makeTempStoreDir("rpc-job-restart-nudge");
  setDbPathForTests(path.join(directory, "orchestration.db"));
  handlers = new Map();
  subagentRun = vi.fn(async () => ({ runId: "r-1" }));
  registerJobRpcs({
    registerGatewayMethod: (name: string, handler: Handler) => handlers.set(name, handler),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    runtime: { subagent: { run: subagentRun } },
  } as never);
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  dropTempStore(directory);
  directory = undefined;
});

describe("job.healthCheck and the restart nudge", () => {
  it("sends the nudge to the worker as the runtime's own message, not a person's", async () => {
    await seedJobWithQueuedNudge("restarted");

    await healthCheck();

    expect(subagentRun).toHaveBeenCalledTimes(1);
    const sent = subagentRun.mock.calls[0][0] as {
      sessionKey: string;
      message: string;
      deliver?: boolean;
      inputProvenance?: { kind?: string; sourceTool?: string; sourceSessionKey?: string };
    };
    expect(sent.sessionKey).toBe(WORKER);
    expect(sent.deliver).toBe(false);
    // Undeclared, the `agent` method records the worker's chat as one a person
    // wrote in.
    expect(sent.inputProvenance).toEqual({ kind: "inter_session", sourceTool: "gateway_restart" });
    // The first line is what the web chat's restart card reads.
    const [firstLine, , instruction] = sent.message.split("\n");
    expect(firstLine.startsWith("[[oc:gateway-restart]] ")).toBe(true);
    expect(JSON.parse(firstLine.slice("[[oc:gateway-restart]] ".length))).toEqual({
      taskId: "task-1",
      jobId: "restarted",
      taskTitle: "Draft the summary",
      jobTitle: "Quarterly report",
    });
    expect(instruction).toContain("call task_complete now; otherwise resume");
  });

  it("hands the browser no nudge to send, and sends each one once", async () => {
    await seedJobWithQueuedNudge("restarted");

    const first = await healthCheck();
    const second = await healthCheck();

    // A browser that was handed the nudge would send it undeclared.
    expect(first).not.toHaveProperty("taskResumeAlerts");
    expect(second).not.toHaveProperty("taskResumeAlerts");
    expect(subagentRun).toHaveBeenCalledTimes(1);
    expect((await getJob("restarted"))?.orchestrator?.taskResumeNudges).toEqual([]);
  });

  // `worker_cancel` leaves the task claimed for the coordinator to reassign,
  // so a restart queues a nudge for it like any other. "Pick up where you left
  // off" would undo the stop, and the task tools refuse a cancelled worker.
  it("does not tell a cancelled worker to carry on, though its task is still claimed", async () => {
    await seedJobWithQueuedNudge("restarted");
    recordWorkerSpawn({
      jobId: "restarted",
      runId: "run-1",
      taskId: "task-1",
      agentId: "general",
      workerSessionKey: WORKER,
    });
    markWorkerTerminal({ workerSessionKey: WORKER, status: "cancelled", error: "the plan changed" });

    await healthCheck();

    expect(subagentRun).not.toHaveBeenCalled();
    expect((await getJob("restarted"))?.orchestrator?.taskResumeNudges).toEqual([]);
  });

  // A manager's stop halts the worker and leaves its ledger row alone. Its
  // notice says to do nothing more until that manager resumes it, and "pick
  // up where you left off" from the runtime says the opposite.
  it("does not tell a halted worker to carry on, and does once its halt is lifted", async () => {
    const manager = "agent:coord:subagent:restart-nudge-manager";
    const { storePath, canonicalKey } = loadSessionEntry(WORKER);
    await SessionStore.upsert(storePath, canonicalKey, {
      sessionId: "restart-nudge-halted",
      updatedAt: Date.now(),
      spawnedBy: manager,
      haltedAt: Date.now(),
      haltedBy: manager,
    });
    try {
      await seedJobWithQueuedNudge("halted");
      await healthCheck();
      expect(subagentRun).not.toHaveBeenCalled();
      expect((await getJob("halted"))?.orchestrator?.taskResumeNudges).toEqual([]);

      expect(await liftSessionHalt({ sessionKey: WORKER, from: { sessionKey: manager } })).toBe(true);
      await seedJobWithQueuedNudge("resumed");
      await healthCheck();
      expect(subagentRun).toHaveBeenCalledTimes(1);
    } finally {
      await SessionStore.delete(storePath, [canonicalKey]);
    }
  });

  it("nudges a worker whose cancellation a job resume has revived", async () => {
    await seedJobWithQueuedNudge("restarted");
    recordWorkerSpawn({
      jobId: "restarted",
      runId: "run-1",
      taskId: "task-1",
      agentId: "general",
      workerSessionKey: WORKER,
    });
    markWorkerTerminal({ workerSessionKey: WORKER, status: "cancelled", error: "the job was stopped" });
    reviveCancelledWorkerRuns({ jobId: "restarted" });

    await healthCheck();

    expect(subagentRun).toHaveBeenCalledTimes(1);
    expect((subagentRun.mock.calls[0][0] as { sessionKey: string }).sessionKey).toBe(WORKER);
  });

  it("answers the health check when a nudge cannot be sent, and does not send it again", async () => {
    await seedJobWithQueuedNudge("restarted");
    subagentRun.mockRejectedValueOnce(new Error("session gone"));

    const payload = await healthCheck();
    await healthCheck();

    expect(payload).toEqual({ alerts: [] });
    expect(subagentRun).toHaveBeenCalledTimes(1);
  });
});
