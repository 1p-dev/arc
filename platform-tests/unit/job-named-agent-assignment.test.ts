import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createProject, linkEntity } from "player-one/plugin-sdk/projects";
import { clearAgentProfileCache } from "../../runtime/src/agents/agent-registry.js";
import type { AgentProfile } from "../../runtime/src/agents/registry/builtin-profiles.js";
import { createJobStatusTool } from "../../runtime/src/agents/tools/jobs/job-status.js";
import { claimTaskInternal, createTaskClaimTool } from "../../runtime/src/agents/tools/jobs/task-claim.js";
import { createTaskSpawnWorkerTool } from "../../runtime/src/agents/tools/jobs/task-spawn-worker.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  closeOrchestrationDb as closeDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import { MAX_ASSIGNMENT_REASON_LENGTH } from "../../runtime/src/jobs/model/task-assignment.js";
import { getJob, saveJob } from "../../runtime/src/jobs/store/jobs.js";
import { insertRun } from "../../runtime/src/jobs/store/runs.js";
import { getTask, insertTask } from "../../runtime/src/jobs/store/tasks.js";
import type { Job, Run, Task, TeamMember } from "../../runtime/src/orchestration/types.js";

/**
 * #641: a job whose brief split the work between two named specialists had
 * every task assigned to the generic worker, with no roster check and nothing
 * on record to say why. The claim is now the safeguard, on runtime state:
 *
 *   - the job names agents (members it was created with, or roster ids in the
 *     brief or the task): a task given to anyone else is REFUSED without an
 *     `assignmentReason`, and with one the reason is stored and shown;
 *   - the generic worker given coding work while a `code` specialist is on
 *     the roster: allowed, and FLAGGED on the task;
 *   - a brief naming nobody, with no specialist for the work: unchanged.
 *
 * Red on the old code: the refusal did not exist, `task.assignment` was never
 * written and `job_status` had nothing to show.
 */

const SEO = "seo-writer";
const NETLIFY = "netlify-ops";
const CODER = "site-coder";
const ELSEWHERE = "elsewhere-agent";
const COORDINATOR_SESSION = "agent:coordinator:subagent:named-agents";

let directory: string;
let previousConfigPath: string | undefined;
let previousAgentFiles: string | undefined;
let previousStateDir: string | undefined;
let sequence = 0;

function registerAgent(agentId: string, domain = "general"): void {
  const agentDir = join(directory, "agents", agentId);
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "agent.json"), `${JSON.stringify({ schemaVersion: 1, agent: { id: agentId } })}\n`);
  const profile: AgentProfile = {
    agentId,
    name: agentId,
    domain,
    role: "worker",
    capabilities: [],
    strengths: `${agentId} strengths`,
    antiPatterns: [],
  };
  writeFileSync(join(agentDir, "profile.json"), `${JSON.stringify(profile)}\n`);
  clearAgentProfileCache(agentId);
}

function uuid(): string {
  sequence += 1;
  return `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`;
}

/** A job in a Project holding every agent but ELSEWHERE, with one pending task. */
async function seedJob(opts: {
  description: string;
  taskDescription?: string;
  members?: TeamMember[];
}): Promise<{ job: Job; task: Task; run: Run }> {
  const now = new Date().toISOString();
  const jobId = uuid();
  const runId = uuid();
  const job: Job = {
    id: jobId,
    title: "Fix duplicate service-page copy",
    description: opts.description,
    status: "active",
    createdAt: now,
    updatedAt: now,
    workspaces: [],
    team: {
      coordinator: { agentId: "coordinator", role: "coordinator", mode: "delegate", sessionKey: COORDINATOR_SESSION },
      members: opts.members ?? [],
      config: { planApproval: false },
    },
    runs: [runId],
  };
  const task: Task = {
    id: uuid(),
    jobId,
    runId,
    title: "Recover rewrite packs",
    description: opts.taskDescription ?? "Recover the rewrite packs and plan the repair.",
    status: "pending",
    dependsOn: [],
    createdBy: "coordinator",
    createdAt: now,
    workspaceIndexes: [],
    artifacts: [],
    recoveryAttempts: 0,
  };
  const run: Run = {
    id: runId,
    jobId,
    instruction: job.description,
    createdAt: now,
    status: "active",
    tasks: [task.id],
    dependsOn: [],
    order: 0,
    coordinatorSessionKey: COORDINATOR_SESSION,
  };
  await saveJob(job);
  await insertRun(run);
  await insertTask(jobId, task);
  const project = createProject({ name: `Project ${jobId}` });
  const elsewhere = createProject({ name: `Elsewhere ${jobId}` });
  linkEntity("job", jobId, project.id);
  for (const agentId of ["general", SEO, NETLIFY, CODER]) {
    linkEntity("agent", agentId, project.id);
  }
  linkEntity("agent", ELSEWHERE, elsewhere.id);
  return { job, task, run };
}

async function addTask(job: Job, run: Run, description: string): Promise<Task> {
  const task: Task = {
    id: uuid(),
    jobId: job.id,
    runId: run.id,
    title: "Establish the production baseline",
    description,
    status: "pending",
    dependsOn: [],
    createdBy: "coordinator",
    createdAt: new Date().toISOString(),
    workspaceIndexes: [],
    artifacts: [],
    recoveryAttempts: 0,
  };
  await insertTask(job.id, task);
  return task;
}

function spawnOk() {
  return vi.fn(async (params: { sessionKey?: string }) => ({ runId: "run-1", childSessionKey: params.sessionKey ?? "" }));
}

function json(result: { content: Array<{ text?: string }> }): Record<string, unknown> {
  return JSON.parse(String(result.content[0]?.text)) as Record<string, unknown>;
}

async function spawn(
  spawnFn: ReturnType<typeof spawnOk>,
  args: { jobId: string; taskId: string; agentId: string; taskType?: string; assignmentReason?: unknown },
) {
  return json(
    await createTaskSpawnWorkerTool("coordinator", COORDINATOR_SESSION, spawnFn).execute("spawn", {
      brief: "Do the work.",
      taskType: "general",
      ...args,
    }),
  );
}

const SPLIT_BRIEF =
  `Fix the duplicate copy on the service pages. ${SEO} rewrites the copy from the recovered packs; ` +
  `${NETLIFY} establishes the production baseline and ships the fix.`;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "job-named-agent-assignment-"));
  previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  previousAgentFiles = process.env.PLAYER_ONE_AGENT_FILES;
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = directory;
  process.env.PLAYER_ONE_CONFIG_PATH = join(directory, "1p.json");
  process.env.PLAYER_ONE_AGENT_FILES = "only";
  writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, "{}\n");
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  registerAgent("general");
  registerAgent(SEO, "seo");
  registerAgent(NETLIFY, "operations");
  registerAgent(CODER, "code");
  registerAgent(ELSEWHERE, "code");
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

describe("a job that names its agents (#641)", () => {
  it("refuses the generic worker without a reason, before any claim, team change or spawn", async () => {
    const { job, task } = await seedJob({ description: SPLIT_BRIEF });
    const spawnFn = spawnOk();

    const result = await spawn(spawnFn, { jobId: job.id, taskId: task.id, agentId: "general" });

    expect(result).toMatchObject({ status: "error", error: "assignment_reason_required" });
    expect(String(result.message)).toContain(`"${NETLIFY}", "${SEO}"`);
    expect(spawnFn).not.toHaveBeenCalled();
    const after = await getTask(task.id, job.id);
    expect(after?.status).toBe("pending");
    expect(after?.assignedTo).toBeUndefined();
    expect((await getJob(job.id))?.team.members).toEqual([]);
  });

  it("refuses an unnamed specialist too: the rule is the names, not the generic worker", async () => {
    const { job, task } = await seedJob({ description: SPLIT_BRIEF });
    const spawnFn = spawnOk();

    const result = await spawn(spawnFn, { jobId: job.id, taskId: task.id, agentId: CODER, taskType: "coding" });

    expect(result).toMatchObject({ error: "assignment_reason_required" });
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it("refuses a plain task_claim and a worker's own claim the same way", async () => {
    const { job, task } = await seedJob({ description: SPLIT_BRIEF });

    const delegated = json(
      await createTaskClaimTool("coordinator", COORDINATOR_SESSION).execute("claim", {
        jobId: job.id,
        taskId: task.id,
        agentId: "general",
      }),
    );
    const own = await claimTaskInternal({
      jobId: job.id,
      taskId: task.id,
      callerAgentId: "general",
      callerSessionKey: "agent:general:subagent:self-claim",
    });

    expect(delegated).toMatchObject({ error: "assignment_reason_required" });
    expect(own).toMatchObject({ ok: false, error: "assignment_reason_required" });
    expect((await getTask(task.id, job.id))?.status).toBe("pending");
  });

  it("assigns a named agent with no reason and leaves no note", async () => {
    const { job, task } = await seedJob({ description: SPLIT_BRIEF });
    const spawnFn = spawnOk();

    const result = await spawn(spawnFn, { jobId: job.id, taskId: task.id, agentId: SEO });

    expect(result).toMatchObject({ status: "ok", agentId: SEO });
    expect(spawnFn).toHaveBeenCalledOnce();
    const after = await getTask(task.id, job.id);
    expect(after).toMatchObject({ status: "claimed", assignedTo: SEO });
    expect(after?.assignment).toBeUndefined();
  });

  it("with a reason, claims, stores the reason and the names on the task, and job_status shows them", async () => {
    const { job, task } = await seedJob({ description: SPLIT_BRIEF });
    const spawnFn = spawnOk();
    const reason = "Both named agents are in other jobs' runs; the recovery is mechanical.";

    const result = await spawn(spawnFn, { jobId: job.id, taskId: task.id, agentId: "general", assignmentReason: reason });

    expect(result).toMatchObject({ status: "ok", agentId: "general" });
    expect(spawnFn).toHaveBeenCalledOnce();
    const expected = { reason, namedAgents: [NETLIFY, SEO] };
    expect((await getTask(task.id, job.id))?.assignment).toEqual(expected);
    expect((result.task as Task).assignment).toEqual(expected);

    const status = json(await createJobStatusTool().execute("status", { jobId: job.id }));
    const row = (status.taskBoard as Array<Record<string, unknown>>).find((entry) => entry.id === task.id);
    expect(row).toMatchObject({ assignedTo: "general", assignment: expected });
  });

  it("names agents by a task's text as well as the brief's", async () => {
    const { job, run } = await seedJob({ description: "Fix the duplicate copy on the service pages." });
    const task = await addTask(job, run, `For ${NETLIFY}: record the current production deploy.`);

    const result = await spawn(spawnOk(), { jobId: job.id, taskId: task.id, agentId: "general" });

    expect(result).toMatchObject({ error: "assignment_reason_required" });
    expect(String(result.message)).toContain(`"${NETLIFY}"`);
  });

  it("names agents by the members the job was created with, and never by one a claim added", async () => {
    const { job, task, run } = await seedJob({
      description: "Fix the duplicate copy on the service pages.",
      members: [{ agentId: SEO, role: "copy", named: true }],
    });
    const first = await spawn(spawnOk(), {
      jobId: job.id,
      taskId: task.id,
      agentId: NETLIFY,
      assignmentReason: "This task is the deploy baseline, which is operations work.",
    });
    expect(first).toMatchObject({ status: "ok" });
    // The claim registered NETLIFY as a member WITHOUT the mark, so the first
    // assignment does not become the rule for the rest of the job.
    expect((await getJob(job.id))?.team.members).toEqual([
      { agentId: SEO, role: "copy", named: true },
      { agentId: NETLIFY, role: "worker", capabilities: [] },
    ]);
    const second = await addTask(job, run, "Record the production baseline.");

    const refused = await spawn(spawnOk(), { jobId: job.id, taskId: second.id, agentId: NETLIFY });

    expect(refused).toMatchObject({ error: "assignment_reason_required" });
    expect(String(refused.message)).toContain(`This job names "${SEO}" for its work, and "${NETLIFY}" is not one of them.`);
  });

  it("matches an id whole, never part of a longer word, and never an agent outside the job's Project", async () => {
    const { job, task } = await seedJob({
      description: `The ${SEO}s team wrote this last year. ${ELSEWHERE} once looked at it.`,
      taskDescription: "Recover the packs.",
    });

    const result = await spawn(spawnOk(), { jobId: job.id, taskId: task.id, agentId: "general" });

    expect(result).toMatchObject({ status: "ok" });
    expect((await getTask(task.id, job.id))?.assignment).toBeUndefined();
  });

  it("does not accept a reason that is not a sentence: an object, or whitespace", async () => {
    const { job, task } = await seedJob({ description: SPLIT_BRIEF });

    for (const assignmentReason of [{ because: "x" }, "   ", 42]) {
      const result = await spawn(spawnOk(), { jobId: job.id, taskId: task.id, agentId: "general", assignmentReason });
      expect(result).toMatchObject({ error: "assignment_reason_required" });
    }
    expect((await getTask(task.id, job.id))?.status).toBe("pending");
  });

  it("stores a reason no longer than the cap", async () => {
    const { job, task } = await seedJob({ description: SPLIT_BRIEF });

    await spawn(spawnOk(), {
      jobId: job.id,
      taskId: task.id,
      agentId: "general",
      assignmentReason: "x".repeat(MAX_ASSIGNMENT_REASON_LENGTH * 4),
    });

    expect((await getTask(task.id, job.id))?.assignment?.reason).toHaveLength(MAX_ASSIGNMENT_REASON_LENGTH);
  });

  it("drops the note when a failed spawn rolls the claim back", async () => {
    const { job, task } = await seedJob({ description: SPLIT_BRIEF });
    const failing = vi.fn(async () => {
      throw new Error("no capacity");
    });

    const result = await spawn(failing as unknown as ReturnType<typeof spawnOk>, {
      jobId: job.id,
      taskId: task.id,
      agentId: "general",
      assignmentReason: "Named agents are offline.",
    });

    expect(result).toMatchObject({ error: "spawn_failed" });
    const after = await getTask(task.id, job.id);
    expect(after?.status).toBe("pending");
    expect(after?.assignment).toBeUndefined();
  });
});

describe("a job that names nobody (#641)", () => {
  it("is unchanged: the generic worker takes general work with no reason and no note", async () => {
    const { job, task } = await seedJob({ description: "Fix the duplicate copy on the service pages." });
    const spawnFn = spawnOk();

    const result = await spawn(spawnFn, { jobId: job.id, taskId: task.id, agentId: "general", taskType: "general" });

    expect(result).toMatchObject({ status: "ok", agentId: "general" });
    expect(spawnFn).toHaveBeenCalledOnce();
    expect((await getTask(task.id, job.id))?.assignment).toBeUndefined();
  });

  it("flags, without refusing, coding work given to the generic worker while a code specialist is on the roster", async () => {
    const { job, task } = await seedJob({ description: "Fix the duplicate copy on the service pages." });

    const result = await spawn(spawnOk(), { jobId: job.id, taskId: task.id, agentId: "general", taskType: "coding" });

    expect(result).toMatchObject({ status: "ok" });
    // ELSEWHERE declares `code` too, but is not on this job's roster.
    expect((await getTask(task.id, job.id))?.assignment).toEqual({ matchingSpecialists: [CODER] });
  });

  it("keeps the coordinator's reason beside the flag", async () => {
    const { job, task } = await seedJob({ description: "Fix the duplicate copy on the service pages." });

    await spawn(spawnOk(), {
      jobId: job.id,
      taskId: task.id,
      agentId: "general",
      taskType: "coding",
      assignmentReason: "A one-line config edit.",
    });

    expect((await getTask(task.id, job.id))?.assignment).toEqual({
      reason: "A one-line config edit.",
      matchingSpecialists: [CODER],
    });
  });

  it("does not flag coding work that goes to the specialist", async () => {
    const { job, task } = await seedJob({ description: "Fix the duplicate copy on the service pages." });

    await spawn(spawnOk(), { jobId: job.id, taskId: task.id, agentId: CODER, taskType: "coding" });

    expect((await getTask(task.id, job.id))?.assignment).toBeUndefined();
  });
});
