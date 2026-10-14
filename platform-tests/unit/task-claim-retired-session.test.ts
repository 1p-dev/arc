/**
 * #609: retirement was legible but not enforced.
 *
 * `retireClearedFlowdownStages` does two things when a re-sealed workflow
 * clears a compile stage: it marks the worker's ledger row `retired`, and it
 * rolls the task back to pending so a fresh worker can take it. Retiring a row
 * kills no process, so the retired session is still alive and its task is
 * claimable again -- and `claimTaskInternal` consulted only task status, never
 * the ledger. The retired session could simply claim its own task back, which
 * rebuilds the exact phantom retirement exists to end: a worker holding a stage
 * reservation that no longer exists, which `flow_build` can only ever refuse
 * with `flowdown_build_stage_unreserved` (#458, third occurrence).
 *
 * The gate refuses `retired` and nothing else. That boundary is the point, and
 * these tests hold both sides of it: `job-run-safety-and-recovery` fixes that
 * cancellation is a resumable pause whose workers `job_resume` revives, and a
 * session reused across tasks carries a `done` row from the task before.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { clearAgentProfileCache } from "../../runtime/src/agents/agent-registry.js";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { retireClearedFlowdownStages } from "../../runtime/src/jobs/flowdown/workflow-replacement.js";
import { createProject, linkEntity } from "player-one/plugin-sdk/projects";
import { getTask, insertTask } from "../../runtime/src/jobs/store/tasks.js";
import { insertRun } from "../../runtime/src/jobs/store/runs.js";
import { saveJob } from "../../runtime/src/jobs/store/jobs.js";
import { claimTaskInternal } from "../../runtime/src/agents/tools/jobs/task-claim.js";
import { getWorkerRunBySession, markWorkerTerminal, recordWorkerSpawn } from "../../runtime/src/jobs/store/worker-ledger.js";
import type { AgentProfile } from "../../runtime/src/agents/registry/builtin-profiles.js";
import type { FlowdownCompileDispatch } from "../../runtime/src/flowdown/compile-dispatch-registry.js";
import type { Job, Run, Task } from "../../runtime/src/orchestration/types.js";

const WORKER = "flowdown-compiler";
const JOB_ID = "66666666-6666-4666-8666-666666666666";
const RUN_ID = "77777777-7777-4777-8777-777777777777";
const TASK_ID = "88888888-8888-4888-8888-888888888888";
const OTHER_TASK_ID = "99999999-9999-4999-8999-999999999999";
const SESSION = "agent:flowdown-compiler:subagent:compile-stage";

let directory: string;
let previousConfigPath: string | undefined;
let previousAgentFiles: string | undefined;
let previousStateDir: string | undefined;

function registerTestAgent(agentId: string): void {
  const agentDir = join(directory, "agents", agentId);
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(agentDir, "agent.json"),
    `${JSON.stringify({ schemaVersion: 1, agent: { id: agentId } })}\n`,
  );
  const profile: AgentProfile = {
    agentId,
    name: agentId,
    domain: "general",
    role: "worker",
    capabilities: [`${agentId}-capability`],
    strengths: `${agentId} strength marker`,
    antiPatterns: [],
  };
  writeFileSync(join(agentDir, "profile.json"), `${JSON.stringify(profile)}\n`);
  clearAgentProfileCache(agentId);
}

function makeTask(taskId: string): Task {
  return {
    id: taskId,
    jobId: JOB_ID,
    runId: RUN_ID,
    title: `Task ${taskId}`,
    description: "Compile the Flowdown artifact.",
    status: "pending",
    dependsOn: [],
    createdBy: "coordinator",
    createdAt: new Date().toISOString(),
    workspaceIndexes: [],
    artifacts: [],
    recoveryAttempts: 0,
  };
}

/** A job with two claimable tasks and a worker session on the first one. */
async function seedJob(): Promise<void> {
  const now = new Date().toISOString();
  const job: Job = {
    id: JOB_ID,
    title: "Flowdown compile",
    description: "Compile and accept a Flowdown artifact.",
    status: "active",
    createdAt: now,
    updatedAt: now,
    workspaces: [],
    team: {
      coordinator: {
        agentId: "coordinator",
        role: "coordinator",
        mode: "delegate",
        sessionKey: "agent:coordinator:subagent:compile",
      },
      members: [],
      config: { planApproval: false },
    },
    runs: [RUN_ID],
  };
  const run: Run = {
    id: RUN_ID,
    jobId: JOB_ID,
    instruction: job.description,
    createdAt: now,
    status: "active",
    tasks: [TASK_ID, OTHER_TASK_ID],
    dependsOn: [],
    order: 0,
    coordinatorSessionKey: job.team.coordinator.sessionKey,
  };
  await saveJob(job);
  // A job must belong to exactly one Project before any agent can be assigned,
  // and the worker has to be in it -- otherwise every claim here would be
  // refused by the Project gate rather than reaching the one under test.
  const project = createProject({ name: "Compile Project" });
  linkEntity("job", job.id, project.id);
  linkEntity("agent", WORKER, project.id);
  await insertRun(run);
  await insertTask(JOB_ID, makeTask(TASK_ID));
  await insertTask(JOB_ID, makeTask(OTHER_TASK_ID));
}

function spawnWorker(taskId: string): void {
  recordWorkerSpawn({
    jobId: JOB_ID,
    runId: RUN_ID,
    taskId,
    agentId: WORKER,
    workerSessionKey: SESSION,
  });
}

function clearedStage(taskId: string): FlowdownCompileDispatch {
  return {
    jobId: JOB_ID,
    stage: "compiler",
    taskId,
    sourceHash: "sha-source",
    planHash: null,
    reservedAt: Date.now(),
  };
}

function claim(taskId: string) {
  return claimTaskInternal({
    jobId: JOB_ID,
    taskId,
    callerAgentId: WORKER,
    callerSessionKey: SESSION,
  });
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "task-claim-retired-"));
  previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  previousAgentFiles = process.env.PLAYER_ONE_AGENT_FILES;
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = directory;
  process.env.PLAYER_ONE_CONFIG_PATH = join(directory, "1p.json");
  process.env.PLAYER_ONE_AGENT_FILES = "only";
  writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, "{}\n");
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  registerTestAgent(WORKER);
  await seedJob();
});

afterEach(() => {
  clearAgentProfileCache();
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  if (previousConfigPath === undefined) delete process.env.PLAYER_ONE_CONFIG_PATH;
  else process.env.PLAYER_ONE_CONFIG_PATH = previousConfigPath;
  if (previousAgentFiles === undefined) delete process.env.PLAYER_ONE_AGENT_FILES;
  else process.env.PLAYER_ONE_AGENT_FILES = previousAgentFiles;
  if (previousStateDir === undefined) delete process.env.PLAYER_ONE_STATE_DIR;
  else process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  rmSync(directory, { recursive: true, force: true });
});

describe("#609 a retired session cannot claim", () => {
  it("refuses the re-claim that retirement's own rollback makes possible", async () => {
    spawnWorker(TASK_ID);
    // The worker owns the task, exactly as it would mid-compile.
    expect((await claim(TASK_ID)).ok).toBe(true);

    // A re-seal clears the stage: the row is retired AND the task goes back to
    // pending, which is what puts the re-claim within reach.
    await retireClearedFlowdownStages(JOB_ID, [clearedStage(TASK_ID)]);
    expect(getWorkerRunBySession(SESSION)?.status).toBe("retired");
    expect((await getTask(TASK_ID, JOB_ID))?.status).toBe("pending");

    const result = await claim(TASK_ID);

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toBe("worker_retired");
    // Refused before the claim, so the task stays free for a fresh worker
    // rather than being locked by a session that can never accept a build.
    const task = await getTask(TASK_ID, JOB_ID);
    expect(task?.status).toBe("pending");
    expect(task?.assignedTo).toBeFalsy();
  });

  it("says why it was retired and what the legal next move is", async () => {
    spawnWorker(TASK_ID);
    await retireClearedFlowdownStages(JOB_ID, [clearedStage(TASK_ID)]);

    const result = await claim(TASK_ID);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    // The cause the ledger recorded, carried through to the caller.
    expect(result.message).toContain("re-sealed");
    // ...that resuming is not the way out...
    expect(result.message).toContain("not revivable");
    // ...and the one move that is.
    expect(result.message).toContain("task_spawn_worker");
  });

  it("refuses a retired session on any task, not just the one it lost", async () => {
    spawnWorker(TASK_ID);
    await retireClearedFlowdownStages(JOB_ID, [clearedStage(TASK_ID)]);

    // A retired session is finished, so it cannot sidestep by taking the next
    // task in the run either.
    const result = await claim(OTHER_TASK_ID);

    expect(result.ok === false && result.error).toBe("worker_retired");
  });

  it("still lets a cancelled session claim, because a pause is resumable", async () => {
    spawnWorker(TASK_ID);
    markWorkerTerminal({ workerSessionKey: SESSION, status: "cancelled" });

    // `job_cancel` is a cooperative pause that `job_resume` reverses; refusing
    // it here would break revival, which prefers the existing worker session.
    const result = await claim(TASK_ID);

    expect(result.ok).toBe(true);
  });

  it("still lets a session reused after a finished task claim the next one", async () => {
    spawnWorker(TASK_ID);
    markWorkerTerminal({ workerSessionKey: SESSION, status: "done" });

    const result = await claim(OTHER_TASK_ID);

    expect(result.ok).toBe(true);
  });

  it("lets a session with no ledger row at all claim", async () => {
    const result = await claim(TASK_ID);

    expect(result.ok).toBe(true);
  });
});
