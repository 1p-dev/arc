/**
 * What the runtime itself says to a job's sessions is declared as the
 * runtime's, never left to read as a person's message.
 *
 * The `agent` method takes a message that declares no provenance, on a client
 * with the operator write scope, for a person writing, and the runtime's own
 * in-process client is such a client. An undeclared notice therefore records
 * `lastExternalUserAt` on the session: a worker's chat becomes the web chat
 * for good (its skill, the Cards guidance, a re-bought history), and the
 * operator reads as engaged for ten minutes, which holds job recovery back.
 *
 * `runtime/src/gateway/server-methods/agent.test.ts` proves what the method
 * does with a declared notice. These pin that three job call sites declare:
 * the resume prompt, the fallback stop of a job cancel, and `worker_cancel`'s
 * stop. Remove a declaration and its row fails.
 *
 * No row names a sender session: a message from a chat's manager lifts its
 * halt, and none of these may.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { createJobCancelTool } from "../../runtime/src/agents/tools/jobs/job-cancel.js";
import { createWorkerCancelTool } from "../../runtime/src/agents/tools/jobs/workers.js";
import type { TaggedLogger } from "../../runtime/src/logging/tagged-log.js";
import { resumeJob } from "../../runtime/src/jobs/orchestrator/orchestrator.js";
import { getJob, saveJob } from "../../runtime/src/jobs/store/jobs.js";
import { saveRuns } from "../../runtime/src/jobs/store/runs.js";
import { saveTasks } from "../../runtime/src/jobs/store/tasks.js";
import { recordWorkerSpawn } from "../../runtime/src/jobs/store/worker-ledger.js";
import type { Job, Run, Task } from "../../runtime/src/orchestration/types.js";

// Capacity is not what this suite is about: nothing but the dispatch itself
// stands between a resume and its prompt.
vi.mock("../../runtime/src/jobs/orchestrator/provider-capacity.js", () => ({
  providerCapacityHold: async () => null,
  chainCapacityHold: async () => null,
}));

const JOB_ID = "job-notice-provenance";
const RUN_ID = "run-a";
const COORD = `agent:coordinator:subagent:job-${JOB_ID}-${RUN_ID}`;
const WORKER = "agent:general:subagent:w1";

type Dispatch = {
  sessionKey: string;
  message: string;
  inputProvenance?: { kind?: string; sourceTool?: string; sourceSessionKey?: string };
};

function iso(minutesAgo: number): string {
  return new Date(Date.now() - minutesAgo * 60_000).toISOString();
}

/** An active job with a live coordinator session, one claimed task and its worker. */
async function seedJobWithLiveWorker(): Promise<void> {
  await saveJob({
    id: JOB_ID,
    title: "Notice provenance",
    description: "A job the runtime has to speak to.",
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
    orchestrator: { needsResume: true, needsResumeReason: "worker ended", needsResumeSince: iso(20) },
  } as Job);
  await saveRuns(JOB_ID, [
    {
      id: RUN_ID,
      jobId: JOB_ID,
      instruction: "Do the work",
      createdAt: iso(60),
      status: "active",
      tasks: [],
      dependsOn: [],
      order: 0,
      coordinatorSessionKey: COORD,
    } as Run,
  ]);
  await saveTasks(JOB_ID, [
    {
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
    } as Task,
  ]);
  recordWorkerSpawn({
    jobId: JOB_ID,
    runId: RUN_ID,
    taskId: "t1",
    agentId: "general",
    workerSessionKey: WORKER,
    coordinatorSessionKey: COORD,
  } as never);
}

function recordingSubagentRun(sent: Dispatch[]) {
  return vi.fn(async (params: Dispatch) => {
    sent.push(params);
    return { runId: "run-notice" };
  });
}

const log = { info: vi.fn(), infoDedup: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as TaggedLogger;

const sites: Array<{
  name: string;
  sourceTool: string;
  target: string;
  marker: string;
  send: (subagentRun: ReturnType<typeof recordingSubagentRun>) => Promise<unknown>;
}> = [
  {
    name: "a job's resume prompt",
    sourceTool: "job_resume",
    target: COORD,
    marker: JOB_ID,
    send: async (subagentRun) => resumeJob((await getJob(JOB_ID)) as Job, subagentRun as never, log),
  },
  {
    // No durable delivery wired, as the low-disk safeguard cancels: the stop
    // goes out as a plain message.
    name: "a job cancel's fallback stop",
    sourceTool: "job_cancel",
    target: WORKER,
    marker: "[[oc:job-cancelled]]",
    send: (subagentRun) =>
      createJobCancelTool("agent:main:test", subagentRun as never).execute("t", {
        jobId: JOB_ID,
        reason: "operator stopped it",
      }),
  },
  {
    name: "worker_cancel's stop",
    sourceTool: "worker_cancel",
    target: WORKER,
    marker: "[[oc:worker-cancelled]]",
    send: (subagentRun) =>
      createWorkerCancelTool("agent:main:test", subagentRun as never).execute("t", {
        workerSessionKey: WORKER,
        reason: "operator stopped it",
      }),
  },
];

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "job-notice-provenance-"));
  setDbPathForTests(path.join(tmpDir, "test.db"));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("the runtime's own messages to a job's sessions", () => {
  it.each(sites)("$name is declared as the runtime's, with no sender session", async (site) => {
    await seedJobWithLiveWorker();
    const sent: Dispatch[] = [];

    await site.send(recordingSubagentRun(sent));

    const notice = sent.find((dispatch) => dispatch.sessionKey === site.target && dispatch.message.includes(site.marker));
    expect(notice, `nothing was sent to ${site.target}`).toBeDefined();
    expect(notice?.inputProvenance).toEqual({ kind: "inter_session", sourceTool: site.sourceTool });
  });
});
