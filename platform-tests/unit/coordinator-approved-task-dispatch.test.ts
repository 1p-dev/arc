// Regression coverage for issue #371 -- a recovered coordinator could not
// dispatch an approved remediation task.
//
// The live failure (instance tenant.example.com, runtime v0.3.142) was a dead-end tool
// refusal, not a broken dispatch path. In a planApproval job the coordinator is
// told once, by `claimTaskInternal`, to "use task_submit_plan first". When a
// worker later died holding a claim, the orchestrator reset the task to
// `approved` (it keeps an approved plan), and the recovering coordinator
// reapplied the only planApproval instruction it had. `task_submit_plan`
// refused with `Task is "approved"; only pending tasks can have plans
// submitted.` and named no alternative, so the recovery had nowhere to go and
// the job was cancelled after three resume attempts.
//
// The refusal is correct -- re-planning an approved task would discard the
// approval on record -- so these tests pin the two halves of the actual fix:
//
//   1. Every plan-lifecycle refusal names the recovering action, in prose and
//      in a machine-readable `nextAction` (task-plan-routing.ts).
//   2. The action it names genuinely works: an `approved` task is claimable and
//      dispatchable, so the coordinator that follows the advice makes progress.
//
// The whole #371 chain is driven end to end below -- submit, approve, claim,
// worker death, orchestrator reset, recovery -- rather than asserting the
// refusal in isolation, because the bug lived in how the steps composed.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { clearAgentProfileCache } from "../../runtime/src/agents/agent-registry.js";
import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { createProject, linkEntity } from "player-one/plugin-sdk/projects";
import { checkJob } from "../../runtime/src/jobs/orchestrator/orchestrator.js";
import { getTask, insertTask, updateTaskFields } from "../../runtime/src/jobs/store/tasks.js";
import { insertRun } from "../../runtime/src/jobs/store/runs.js";
import { listMessages } from "../../runtime/src/jobs/store/mailbox.js";
import { saveJob } from "../../runtime/src/jobs/store/jobs.js";
import { claimTaskInternal } from "../../runtime/src/agents/tools/jobs/task-claim.js";
import { createTaskApprovePlanTool } from "../../runtime/src/agents/tools/jobs/task-approve-plan.js";
import { createTaskRejectPlanTool } from "../../runtime/src/agents/tools/jobs/task-reject-plan.js";
import { createTaskSubmitPlanTool } from "../../runtime/src/agents/tools/jobs/task-submit-plan.js";
import { planLifecycleRejection } from "../../runtime/src/jobs/model/plan-routing.js";
import type { AgentProfile } from "../../runtime/src/agents/registry/builtin-profiles.js";
import type { TaggedLogger } from "../../runtime/src/logging/tagged-log.js";
import type { Job, Run, Task } from "../../runtime/src/orchestration/types.js";

const JOB_ID = "55555555-5555-4555-8555-555555555555";
const RUN_ID = "66666666-6666-4666-8666-666666666666";
const TASK_ID = "task-371-remediation";
const COORDINATOR = "coordinator";
const WORKER = "remediation-worker";
const COORDINATOR_SESSION = "agent:coordinator:subagent:job-371";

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

/** A job with plan approval ON -- the configuration the #371 report ran under. */
function makeJob(): { job: Job; run: Run } {
  const now = new Date().toISOString();
  const job: Job = {
    id: JOB_ID,
    title: "Planned multi-agent job",
    description: "Reproduce the recovered-coordinator dispatch path.",
    status: "active",
    createdAt: now,
    updatedAt: now,
    workspaces: [],
    team: {
      coordinator: {
        agentId: COORDINATOR,
        role: "coordinator",
        mode: "delegate",
        sessionKey: COORDINATOR_SESSION,
      },
      members: [],
      config: { planApproval: true },
    },
    runs: [RUN_ID],
  };
  const run: Run = {
    id: RUN_ID,
    jobId: JOB_ID,
    instruction: job.description,
    createdAt: now,
    status: "active",
    tasks: [TASK_ID],
    dependsOn: [],
    order: 0,
    coordinatorSessionKey: COORDINATOR_SESSION,
  };
  return { job, run };
}

function makeTask(): Task {
  return {
    id: TASK_ID,
    jobId: JOB_ID,
    runId: RUN_ID,
    title: "Remediation task",
    description: "Redo the work the dead worker never delivered.",
    status: "pending",
    dependsOn: [],
    createdBy: COORDINATOR,
    createdAt: new Date().toISOString(),
    workspaceIndexes: [],
    artifacts: [],
    recoveryAttempts: 0,
  };
}

function resultJson(result: { content: Array<{ text?: string }> }): Record<string, unknown> {
  return JSON.parse(String(result.content[0]?.text)) as Record<string, unknown>;
}

/**
 * Age the task off the orchestrator's freshness gates so the stuck-claimed scan
 * reaps it. Both gates have to move: `claimedAt` past the 15-minute claimed
 * timeout, and the last activity past the 5-minute recent-activity window --
 * the plan submit/approve/claim steps each stamp one at the current time.
 */
async function simulateWorkerDeath(): Promise<void> {
  const old = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  await updateTaskFields(JOB_ID, TASK_ID, { claimedAt: old, sessionKey: undefined });
  getDb().prepare("UPDATE activities SET timestamp = ? WHERE taskId = ?").run(old, TASK_ID);
}

function makeLogger(): TaggedLogger {
  return {
    info: vi.fn(),
    infoDedup: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as TaggedLogger;
}

/** Seed the job, run, task and Project binding claims need. */
async function seed(): Promise<Job> {
  const { job, run } = makeJob();
  await saveJob(job);
  await insertRun(run);
  await insertTask(JOB_ID, makeTask());
  const project = createProject({ name: "Job Project" });
  linkEntity("job", JOB_ID, project.id);
  linkEntity("agent", WORKER, project.id);
  linkEntity("agent", COORDINATOR, project.id);
  return job;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "coordinator-approved-dispatch-"));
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
  registerTestAgent(COORDINATOR);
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

describe("#371 recovered coordinator dispatching an approved task", () => {
  it("routes the approved task to task_spawn_worker instead of dead-ending", async () => {
    const job = await seed();

    // --- Step 1: the planApproval round trip that produces an approved task.
    const submitted = resultJson(
      await createTaskSubmitPlanTool(WORKER).execute("t", {
        jobId: JOB_ID,
        taskId: TASK_ID,
        plan: "Rebuild the missing deliverable.",
      }),
    );
    expect(submitted.status).toBe("submitted");
    expect((await getTask(TASK_ID, JOB_ID))?.status).toBe("planning");

    const approved = resultJson(
      await createTaskApprovePlanTool(COORDINATOR).execute("t", {
        jobId: JOB_ID,
        taskId: TASK_ID,
      }),
    );
    expect(approved.approved).toBe(true);
    expect((await getTask(TASK_ID, JOB_ID))?.status).toBe("approved");

    // --- Step 2: dispatch, then the worker dies holding the claim. Claiming
    // through the real path also proves an approved task is claimable at all.
    const claim = await claimTaskInternal({
      jobId: JOB_ID,
      taskId: TASK_ID,
      callerAgentId: COORDINATOR,
      callerSessionKey: COORDINATOR_SESSION,
      explicitAgentId: WORKER,
    });
    expect(claim.ok).toBe(true);
    await simulateWorkerDeath();

    // --- Step 3: the orchestrator recovers the task. The property that makes
    // #371 reachable: an approved plan survives, so the task returns to
    // `approved`, NOT `pending`.
    await checkJob({ ...job, runs: [RUN_ID] }, makeLogger());
    expect((await getTask(TASK_ID, JOB_ID))?.status).toBe("approved");

    // The recovery message must name the dispatch route, since this is what a
    // recovering coordinator actually reads.
    const recovery = (await listMessages(JOB_ID)).find((message) =>
      message.subject?.startsWith("Auto-recovered:"),
    );
    expect(recovery?.body).toMatch(/do NOT submit another plan/i);
    expect(recovery?.body).toContain("task_spawn_worker");

    // --- Step 4: the coordinator's wrong instinct. Still refused (approval is
    // not re-entrant) but no longer a dead end: it names the way out.
    const refusal = resultJson(
      await createTaskSubmitPlanTool(COORDINATOR).execute("t", {
        jobId: JOB_ID,
        taskId: TASK_ID,
        plan: "Re-plan the remediation.",
      }),
    );
    expect(refusal.error).toBe("invalid_status");
    expect(refusal.taskStatus).toBe("approved");
    expect(refusal.nextAction).toBe("task_spawn_worker");
    expect(String(refusal.message)).toContain("task_spawn_worker");
    // The approval must survive the refused re-submission.
    expect((await getTask(TASK_ID, JOB_ID))?.status).toBe("approved");

    // --- Step 5: the advice is actionable. Following it dispatches the task,
    // which is precisely what the live job could never do.
    const redispatch = await claimTaskInternal({
      jobId: JOB_ID,
      taskId: TASK_ID,
      callerAgentId: COORDINATOR,
      callerSessionKey: COORDINATOR_SESSION,
      explicitAgentId: WORKER,
    });
    expect(redispatch.ok).toBe(true);
    expect((await getTask(TASK_ID, JOB_ID))?.status).toBe("claimed");
  });

  it("still refuses a claim on a pending task and points at plan submission", async () => {
    // Non-regression: the planApproval gate itself is unchanged, so a pending
    // task is not silently dispatchable just because the refusals got clearer.
    await seed();

    const result = await claimTaskInternal({
      jobId: JOB_ID,
      taskId: TASK_ID,
      callerAgentId: COORDINATOR,
      callerSessionKey: COORDINATOR_SESSION,
      explicitAgentId: WORKER,
    });

    expect(result).toMatchObject({ ok: false, error: "plan_required" });
    expect((await getTask(TASK_ID, JOB_ID))?.status).toBe("pending");
  });

  it("keeps the happy path intact: pending accepts a plan, planning accepts review", async () => {
    // Non-regression for the statuses each tool still requires.
    await seed();

    expect(
      resultJson(
        await createTaskSubmitPlanTool(WORKER).execute("t", {
          jobId: JOB_ID,
          taskId: TASK_ID,
          plan: "The plan.",
        }),
      ).status,
    ).toBe("submitted");

    const rejected = resultJson(
      await createTaskRejectPlanTool(COORDINATOR).execute("t", {
        jobId: JOB_ID,
        taskId: TASK_ID,
        reason: "Not specific enough.",
      }),
    );
    expect(rejected.rejected ?? rejected.status).toBeTruthy();
    expect((await getTask(TASK_ID, JOB_ID))?.status).toBe("pending");
  });

  it("names a next action for every refusal a plan tool can return", async () => {
    // The routing table is a pure function, so pin it directly. The rule that
    // matters is the invariant: no refusal is ever a dead end.
    const actions = ["submit", "approve", "reject"] as const;
    const statuses = [
      "pending",
      "planning",
      "approved",
      "claimed",
      "done",
      "failed",
      "dropped",
      "cancelled",
    ] as const;

    for (const action of actions) {
      for (const status of statuses) {
        const rejection = planLifecycleRejection(action, status);
        expect(rejection.error).toBe("invalid_status");
        expect(rejection.taskStatus).toBe(status);
        // Either a tool to call next, or an explicit statement that the task is
        // terminal -- never a bare status report.
        if (rejection.nextAction === null) {
          expect(rejection.message).toMatch(/terminal|task_add/i);
        } else {
          expect(rejection.message).toContain(rejection.nextAction);
        }
      }
    }
  });

  it("sends an approved task to dispatch and a claimed one to the worker ledger", async () => {
    // The two routes that were previously indistinguishable dead ends.
    expect(planLifecycleRejection("submit", "approved")).toMatchObject({
      nextAction: "task_spawn_worker",
    });
    expect(planLifecycleRejection("approve", "approved")).toMatchObject({
      nextAction: "task_spawn_worker",
    });
    expect(planLifecycleRejection("submit", "claimed")).toMatchObject({
      nextAction: "worker_list",
    });
    expect(planLifecycleRejection("approve", "pending")).toMatchObject({
      nextAction: "task_submit_plan",
    });
    expect(planLifecycleRejection("submit", "failed")).toMatchObject({
      nextAction: "task_retry",
    });
    expect(planLifecycleRejection("submit", "done").nextAction).toBeNull();

    // Approval is not re-entrant, and the message has to say so -- that is the
    // sentence that stops a recovering coordinator retrying the same call.
    expect(planLifecycleRejection("submit", "approved").message).toMatch(
      /not re-entrant|discard the approval/i,
    );
  });
});
