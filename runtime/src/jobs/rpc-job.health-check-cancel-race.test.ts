/**
 * A job cancelled while `job.healthCheck` holds a stale `listActiveJobs()`
 * snapshot must not be resurrected, nudged, or resumed.
 *
 * `job.healthCheck` reads `listActiveJobs()` once and iterates over jobs,
 * awaiting `resumeJob` on earlier jobs in the loop. When a later job with
 * queued `taskResumeNudges` is cancelled during that window, `saveJob` drops
 * the stale `active` save and returns `false`, so the loop must skip both
 * `sendTaskResumeNudges` and `resumeJob` for that job.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePlayerOneDb } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { cancelJob } from "./lifecycle/cancel.js";
import { clearJobLocksForTests } from "./orchestrator/job-mutex.js";
import { registerJobRpcs } from "./rpc-job.js";
import { getJob, saveJob } from "./store/jobs.js";
import { saveRuns } from "./store/runs.js";
import { dropTempStore, makeTempStoreDir, mkJob, mkRun, T0 } from "./store/store-test-support.js";
import { saveTasks } from "./store/tasks.js";

vi.mock("./orchestrator/provider-capacity.js", () => ({
  providerCapacityHold: async () => null,
  chainCapacityHold: async () => null,
}));

const JOB_A = "job-hc-earlier";
const JOB_B = "job-hc-cancelled-mid-loop";
const RUN_A = "run-hc-a";
const RUN_B = "run-hc-b";
const COORD_A = `agent:coord:subagent:job-${JOB_A}-${RUN_A}`;
const COORD_B = `agent:coord:subagent:job-${JOB_B}-${RUN_B}`;
const WORKER_B = "agent:general:subagent:worker-hc-b";
const CANCEL_REASON = "Operator cancelled while healthCheck was resuming another job.";
const NOW = new Date("2026-09-13T12:05:00.000Z");

type RpcHandler = (ctx: {
  params: Record<string, unknown>;
  respond: (ok: boolean, payload: Record<string, unknown>) => void;
}) => Promise<void>;

let tmpDir: string | undefined;
let handlers: Map<string, RpcHandler>;
let dispatchedSessions: string[];

beforeEach(() => {
  clearJobLocksForTests();
  tmpDir = makeTempStoreDir("rpc-job-hc-cancel-race");
  setOrchestrationDbPathForTests(path.join(tmpDir, "orchestration.db"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  handlers = new Map();
  dispatchedSessions = [];

  const subagentRun = vi.fn(async (params: { sessionKey: string }) => {
    dispatchedSessions.push(params.sessionKey);
    if (params.sessionKey === COORD_A) {
      const outcome = await cancelJob({ jobId: JOB_B, reason: CANCEL_REASON });
      expect(outcome.status, "cancelling job B while job A resumes must succeed").toBe("ok");
    }
    return { runId: `run-${dispatchedSessions.length}` };
  });

  registerJobRpcs({
    registerGatewayMethod: (name: string, handler: RpcHandler) => {
      handlers.set(name, handler);
    },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    runtime: { subagent: { run: subagentRun } },
  } as never);
});

afterEach(() => {
  vi.useRealTimers();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  clearJobLocksForTests();
  dropTempStore(tmpDir);
  tmpDir = undefined;
});

describe("job.healthCheck cancellation race on stale snapshot", () => {
  it("keeps a cancelled job cancelled and skips its worker nudge and coordinator resume", async () => {
    if (!tmpDir) {
      throw new Error("Expected tmpDir to be set.");
    }
    const wsA = path.join(tmpDir, "ws-a");
    const wsB = path.join(tmpDir, "ws-b");
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });

    // `listActiveJobs()` orders by updatedAt DESC, so JOB_A runs first in the loop.
    await saveJob(
      mkJob(JOB_A, {
        updatedAt: "2026-09-13T12:00:00.000Z",
        runs: [RUN_A],
        workspaces: [{ provider: "local", uri: wsA }],
        orchestrator: {
          needsResume: true,
          needsResumeReason: "Resume earlier job A",
          needsResumeSince: T0,
        },
      }),
    );
    await saveRuns(JOB_A, [mkRun(RUN_A, JOB_A, { status: "active", coordinatorSessionKey: COORD_A })]);
    await saveTasks(JOB_A, []);

    await saveJob(
      mkJob(JOB_B, {
        updatedAt: "2026-09-13T11:00:00.000Z",
        runs: [RUN_B],
        workspaces: [{ provider: "local", uri: wsB }],
        orchestrator: {
          needsResume: true,
          needsResumeReason: "Resume later job B",
          needsResumeSince: T0,
          taskResumeNudges: [
            {
              taskId: "task-b-1",
              taskTitle: "Finish B",
              sessionKey: WORKER_B,
              reason: "Gateway restart",
              queuedAt: T0,
            },
          ],
        },
      }),
    );
    await saveRuns(JOB_B, [mkRun(RUN_B, JOB_B, { status: "active", coordinatorSessionKey: COORD_B })]);
    await saveTasks(JOB_B, []);

    const handler = handlers.get("job.healthCheck");
    if (!handler) {
      throw new Error("job.healthCheck is not registered.");
    }
    let responded = false;
    await handler({
      params: {},
      respond: (ok) => {
        expect(ok).toBe(true);
        responded = true;
      },
    });

    expect(responded).toBe(true);
    const storedB = await getJob(JOB_B);
    expect(storedB?.status, "cancelled job must stay cancelled after stale healthCheck nudge drain").toBe("cancelled");
    expect(storedB?.orchestrator?.cancellationReason).toBe(CANCEL_REASON);
    expect(dispatchedSessions, "neither job B's worker nudge nor its coordinator resume may fire").toEqual([COORD_A]);
  });
});
