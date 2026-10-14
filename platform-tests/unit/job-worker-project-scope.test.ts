import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { clearAgentProfileCache } from "../../runtime/src/agents/agent-registry.js";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { buildJobSystemPrompt } from "../../runtime/src/jobs/model/prompt.js";
import { createProject, linkEntity } from "player-one/plugin-sdk/projects";
import { getJob, saveJob } from "../../runtime/src/jobs/store/jobs.js";
import { getTask, insertTask } from "../../runtime/src/jobs/store/tasks.js";
import { insertRun } from "../../runtime/src/jobs/store/runs.js";
import { claimTaskInternal } from "../../runtime/src/agents/tools/jobs/task-claim.js";
import { createTaskSpawnWorkerTool } from "../../runtime/src/agents/tools/jobs/task-spawn-worker.js";
import type { AgentProfile } from "../../runtime/src/agents/registry/builtin-profiles.js";
import type { Job, Run, Task } from "../../runtime/src/orchestration/types.js";

const PROJECT_AGENT = "project-agent";
const OTHER_PROJECT_AGENT = "other-project-agent";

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
  // profile.json IS the registry -- the runtime reads it per call.
  writeFileSync(join(agentDir, "profile.json"), `${JSON.stringify(profile)}\n`);
  clearAgentProfileCache(agentId);
}

function makeJob(jobId: string, runId: string, coordinatorSessionKey: string): {
  job: Job;
  run: Run;
} {
  const now = new Date().toISOString();
  const job: Job = {
    id: jobId,
    title: "Project-scoped workers",
    description: "Use only workers available in this job's Project.",
    status: "active",
    createdAt: now,
    updatedAt: now,
    workspaces: [],
    team: {
      coordinator: {
        agentId: "coordinator",
        role: "coordinator",
        mode: "delegate",
        sessionKey: coordinatorSessionKey,
      },
      members: [],
      config: { planApproval: false },
    },
    runs: [runId],
  };
  const run: Run = {
    id: runId,
    jobId,
    instruction: job.description,
    createdAt: now,
    status: "active",
    tasks: [],
    dependsOn: [],
    order: 0,
    coordinatorSessionKey,
  };
  return { job, run };
}

function makeTask(jobId: string, runId: string, taskId: string): Task {
  return {
    id: taskId,
    jobId,
    runId,
    title: `Task ${taskId}`,
    description: "Complete the assigned work.",
    status: "pending",
    dependsOn: [],
    createdBy: "coordinator",
    createdAt: new Date().toISOString(),
    workspaceIndexes: [],
    artifacts: [],
    recoveryAttempts: 0,
  };
}

function resultJson(result: { content: Array<{ text?: string }> }): Record<string, unknown> {
  return JSON.parse(String(result.content[0]?.text)) as Record<string, unknown>;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "job-worker-project-scope-"));
  previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  previousAgentFiles = process.env.PLAYER_ONE_AGENT_FILES;
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = directory;
  process.env.PLAYER_ONE_CONFIG_PATH = join(directory, "1p.json");
  process.env.PLAYER_ONE_AGENT_FILES = "only";
  writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, "{}\n");
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  registerTestAgent(PROJECT_AGENT);
  registerTestAgent(OTHER_PROJECT_AGENT);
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

describe("job worker Project scope", () => {
  it("injects only the job Project's agents into the coordinator prompt", async () => {
    const jobProject = createProject({ name: "Job Project" });
    const otherProject = createProject({ name: "Other Project" });
    const { job, run } = makeJob(
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
      "agent:coordinator:subagent:project-roster",
    );
    await saveJob(job);
    linkEntity("job", job.id, jobProject.id);
    linkEntity("agent", PROJECT_AGENT, jobProject.id);
    linkEntity("agent", OTHER_PROJECT_AGENT, otherProject.id);

    const prompt = await buildJobSystemPrompt(job, run, "captain");

    expect(prompt).toContain(`**${PROJECT_AGENT}**`);
    expect(prompt).not.toContain(`**${OTHER_PROJECT_AGENT}**`);
    expect(prompt).toContain("Assign tasks only to agents listed above.");
  });

  it("rejects an out-of-Project worker before claim, team mutation, or spawn", async () => {
    const jobProject = createProject({ name: "Job Project" });
    const otherProject = createProject({ name: "Other Project" });
    const { job, run } = makeJob(
      "33333333-3333-4333-8333-333333333333",
      "44444444-4444-4444-8444-444444444444",
      "agent:coordinator:subagent:project-guard",
    );
    const task = makeTask(
      job.id,
      run.id,
      "55555555-5555-4555-8555-555555555555",
    );
    run.tasks.push(task.id);
    await saveJob(job);
    await insertRun(run);
    await insertTask(job.id, task);
    linkEntity("job", job.id, jobProject.id);
    linkEntity("agent", PROJECT_AGENT, jobProject.id);
    linkEntity("agent", OTHER_PROJECT_AGENT, otherProject.id);
    const spawn = vi.fn();

    const result = await createTaskSpawnWorkerTool(
      "coordinator",
      run.coordinatorSessionKey,
      spawn,
    ).execute("spawn-out-of-project", {
      jobId: job.id,
      taskId: task.id,
      agentId: OTHER_PROJECT_AGENT,
      brief: "Do the work.",
      taskType: "general",
    });

    expect(resultJson(result)).toMatchObject({
      status: "error",
      error: "agent_not_in_job_project",
    });
    expect(spawn).not.toHaveBeenCalled();
    expect((await getTask(task.id, job.id))?.status).toBe("pending");
    expect((await getJob(job.id))?.team.members).toEqual([]);
  });

  it("keeps every team member when two valid task claims run concurrently", async () => {
    const jobProject = createProject({ name: "Job Project" });
    const { job, run } = makeJob(
      "66666666-6666-4666-8666-666666666666",
      "77777777-7777-4777-8777-777777777777",
      "agent:coordinator:subagent:parallel-claims",
    );
    const firstTask = makeTask(
      job.id,
      run.id,
      "88888888-8888-4888-8888-888888888888",
    );
    const secondTask = makeTask(
      job.id,
      run.id,
      "99999999-9999-4999-8999-999999999999",
    );
    run.tasks.push(firstTask.id, secondTask.id);
    await saveJob(job);
    await insertRun(run);
    await insertTask(job.id, firstTask);
    await insertTask(job.id, secondTask);
    linkEntity("job", job.id, jobProject.id);
    linkEntity("agent", PROJECT_AGENT, jobProject.id);
    linkEntity("agent", OTHER_PROJECT_AGENT, jobProject.id);

    const [first, second] = await Promise.all([
      claimTaskInternal({
        jobId: job.id,
        taskId: firstTask.id,
        callerAgentId: "coordinator",
        callerSessionKey: run.coordinatorSessionKey,
        explicitAgentId: PROJECT_AGENT,
      }),
      claimTaskInternal({
        jobId: job.id,
        taskId: secondTask.id,
        callerAgentId: "coordinator",
        callerSessionKey: run.coordinatorSessionKey,
        explicitAgentId: OTHER_PROJECT_AGENT,
      }),
    ]);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect((await getJob(job.id))?.team.members.map((member) => member.agentId).sort())
      .toEqual([OTHER_PROJECT_AGENT, PROJECT_AGENT].sort());
  });
});
