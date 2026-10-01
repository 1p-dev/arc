import * as fs from "fs/promises";
import { resolveJobPlanLocation } from "../../../jobs/model/plan-progress.js";
import { validateJobAgentMembership } from "../../../jobs/model/project-scope.js";
import { checkTaskAssignment, readJobSpecialists } from "../../../jobs/model/task-assignment.js";
import { governorCheck } from "../../../jobs/orchestrator/resource-governor.js";
import { appendActivity, buildActivity } from "../../../jobs/store/activities.js";
import { getJob, upsertJobTeamMember } from "../../../jobs/store/jobs.js";
import { recordTaskSession } from "../../../jobs/store/task-sessions.js";
import { getTask, listTasks, claimTaskConditional, updateTaskFields } from "../../../jobs/store/tasks.js";
import { getWorkerRunBySession, resumeWorkerSessionForActiveClaim } from "../../../jobs/store/worker-ledger.js";
import { getTaggedLogger } from "../../../logging/tagged-log.js";
import type { Job } from "../../../orchestration/types.js";
import { workspaceFileUrl } from "../../../workspaces/media-reference-grammar.js";
import { getAgentProfile } from "../../registry/profiles.js";
import { TaskClaimInput } from "../registry/tool-schemas.js";

const log = getTaggedLogger("task-claim");

/**
 * Probe for the job's plan.md and tell the worker either where to read
 * it OR that none exists. We deliberately do NOT inline the content --
 * surfacing an excerpt invites the worker to skim it from the claim
 * response and skip the actual file read. Forcing a `workspace_read_file`
 * call makes them engage with the full plan, which matters when the
 * plan has multiple phases and the worker is responsible for one of
 * them.
 *
 * Trivial jobs intentionally skip the planning phase (see job-coordinator
 * Step 0.5), so absence of plan.md is normal. The "missing" branch tells
 * the worker not to hunt -- absence is intentional.
 */
export async function buildPlanContext(
  job: Job,
): Promise<{ exists: true; path: string; link: string; instruction: string } | { exists: false; note: string }> {
  // One resolver for where the plan lives, shared with the completion-path
  // gate (#272), so a claim and a run_complete can never read different files.
  const location = resolveJobPlanLocation(job);
  if (!location) {
    return { exists: false, note: "Job has no local workspace; proceed from the task description." };
  }
  const { absPath: planAbsPath, relPath: linkPath, basePath, workspaceId } = location;
  try {
    await fs.stat(planAbsPath);
    const link = workspaceId ? workspaceFileUrl(workspaceId, linkPath) : planAbsPath;
    return {
      exists: true,
      path: linkPath,
      link,
      instruction:
        `BEFORE working on this task you MUST read the plan in full via ` +
        `workspace_read_file(workspaceId: "${workspaceId ?? ""}", basePath: "${basePath}", path: "plan.md"). ` +
        `Do not skip this step. Your task is one phase of a larger plan; ` +
        `acting without reading the plan risks duplicating or contradicting other phases.`,
    };
  } catch {
    return {
      exists: false,
      note:
        "No plan.md was written for this job (likely a trivial job that skipped the planning phase). " +
        "Proceed from the task description above. Do NOT wait for or hunt for a plan file -- absence is intentional.",
    };
  }
}

/**
 * Result shape from {@link claimTaskInternal}. Discriminated union: callers
 * branch on `ok` then either build a success response from `task` + `plan`
 * or surface the error code/message/(optional blocked dependencies).
 */
export type ClaimTaskResult =
  | {
      ok: true;
      task: import("../../../orchestration/types.js").Task;
      plan: Awaited<ReturnType<typeof buildPlanContext>>;
      delegated: boolean;
    }
  | {
      ok: false;
      error: string;
      message: string;
      blocked?: { waitingOn: string[] };
    };

/**
 * Core task-claim logic, factored out of the tool wrapper so other tools
 * (e.g. `task_spawn_worker`) can reuse the same rules without round-tripping
 * through the tool registry. Identical behaviour to `createTaskClaimTool`'s
 * `execute()` body -- dependency check, status check, plan-approval gate,
 * delegated-vs-worker session-stamping, agent auto-registration, activity
 * log entry, task_sessions row, and plan-context probe.
 *
 * `callerAgentId` is the agent that invoked the tool (worker self-claiming
 * passes its own id; coordinator delegating passes the coordinator's id).
 * `callerSessionKey` is the session that invoked it. `explicitAgentId` is
 * the optional `agentId` parameter on the tool call -- when present and
 * different from `callerAgentId`, this is a delegated claim.
 *
 * `assignmentReason` and `taskType` feed the assignment check
 * (`jobs/model/task-assignment.ts`, #641): a claim that passes over the agents
 * the job names is refused without a reason, and one that gives the generic
 * worker a specialist's kind of work is recorded. Either note is stored on the
 * task with the claim.
 */
export async function claimTaskInternal(input: {
  jobId: string;
  taskId: string;
  callerAgentId?: string;
  callerSessionKey?: string;
  explicitAgentId?: string;
  /** Why this agent gets the task, when it is not one the job names. */
  assignmentReason?: unknown;
  /** The task type a `task_spawn_worker` call declared. */
  taskType?: string;
}): Promise<ClaimTaskResult> {
  const { jobId, taskId, callerAgentId, callerSessionKey, explicitAgentId, assignmentReason, taskType } = input;

  // Load governor (#138 Phase 3): under high memory pressure no NEW claims
  // are accepted (existing claims and their workers are untouched). Checked
  // before the claim exists, so a refusal needs no rollback and a retry
  // after pressure clears re-evaluates cleanly.
  const governor = await governorCheck("job-claim", { sessionKey: callerSessionKey });
  if (governor && !governor.allow) {
    return {
      ok: false,
      error: "resource_pressure",
      message:
        governor.reason ?? "Memory pressure is high: new task claims are paused by the load governor. Retry later.",
    };
  }

  // #609: a retired session may not claim. Retirement means a structural change
  // deleted the compile stage this session held, and `retireClearedFlowdownStages`
  // rolls its task back to pending -- so the task is claimable again and the
  // session is still alive to try, since retiring a row kills no process. A
  // re-claim would rebuild the exact phantom retirement exists to end: a worker
  // holding a reservation that no longer exists, which acceptance can only ever
  // refuse (#458). Only `retired` is refused. `cancelled` is a resumable pause
  // that `job_resume` reverses through `reviveCancelledWorkerRuns`, and a reused
  // session's earlier `done` row must stay claimable -- `getWorkerRunBySession`
  // returns the newest row, so both keep working.
  const callerRun = callerSessionKey ? getWorkerRunBySession(callerSessionKey) : null;
  if (callerRun?.status === "retired") {
    return {
      ok: false,
      error: "worker_retired",
      message:
        `This session was retired${callerRun.endedAt ? ` at ${callerRun.endedAt}` : ""}` +
        ` and cannot claim task ${taskId}` +
        (callerRun.error ? `: ${callerRun.error}` : ".") +
        " A retired session is not revivable -- `job_resume` revives cancelled workers, not retired ones." +
        " Stop here and report this to the coordinator: the work needs a fresh worker" +
        " (`task_spawn_worker`), not this session.",
    };
  }

  const job = await getJob(jobId);
  if (!job) {
    return { ok: false, error: "not_found", message: `Job ${jobId} not found.` };
  }
  const resolvedAgentId = explicitAgentId || callerAgentId || "unknown";
  const membership = validateJobAgentMembership(jobId, resolvedAgentId);
  if (!membership.ok) {
    return {
      ok: false,
      error: membership.error,
      message: membership.message,
    };
  }

  const tasks = await listTasks(jobId);
  const task = tasks.find((candidate) => candidate.id === taskId);
  if (!task) {
    return { ok: false, error: "not_found", message: `Task ${taskId} not found.` };
  }

  if (job.team.config.planApproval && task.status === "pending") {
    return {
      ok: false,
      error: "plan_required",
      message: "This job requires a plan submission before claiming. Use task_submit_plan first.",
    };
  }

  if (task.status !== "pending" && task.status !== "approved") {
    return {
      ok: false,
      error: "invalid_status",
      message: `Task is in "${task.status}" status; only pending or approved tasks can be claimed.`,
    };
  }

  if (task.dependsOn.length > 0) {
    const waiting = task.dependsOn.filter((depId) => {
      const dep = tasks.find((candidate) => candidate.id === depId);
      return !dep || dep.status !== "done";
    });
    if (waiting.length > 0) {
      return {
        ok: false,
        error: "blocked",
        message: `Task is blocked on ${waiting.length} unfinished dependency task(s).`,
        blocked: { waitingOn: waiting },
      };
    }
  }

  // Every claim passes this, delegated or not: a worker that claims for itself
  // is as much an assignment as a coordinator naming it, and a check only the
  // coordinator's path met would be a check a self-claim walks round.
  const assignment = checkTaskAssignment({
    job,
    task,
    agentId: resolvedAgentId,
    taskType,
    reason: assignmentReason,
    roster: readJobSpecialists(membership.agentIds, job.team.coordinator.agentId),
  });
  if (!assignment.ok) {
    log.warn(
      {
        evt: "task-assignment-refused",
        job: jobId,
        task: taskId,
        agent: resolvedAgentId,
        namedAgents: assignment.namedAgents.join(","),
      },
      task.title,
    );
    return { ok: false, error: assignment.error, message: assignment.message };
  }

  // `main` is the operator chat agent. Worker tasks claimed by `main`
  // typically result in the agent loading tools and chatting instead
  // of producing the deliverable (observed job 2bcf587a). Warn loudly
  // so the source becomes visible in journald; the skill enforces the
  // soft rule, this server-side log catches drift.
  if (resolvedAgentId === "main" && resolvedAgentId !== job.team.coordinator.agentId) {
    console.warn(
      `[team-orchestration] main agent claimed worker task ${taskId} (${task.title}) in job ${jobId}. ` +
        `main should only handle operator dialogue; coordinator should route worker tasks to general or a specialist.`,
    );
  }
  // Only stamp the caller's session onto the task when the caller is
  // actually the worker. Coordinators routinely call task_claim with
  // an explicit agentId to delegate -- in that case ctxSessionKey is
  // the COORDINATOR's session and assigning it would mis-point the
  // UI "Open session" link until a follow-up task_link_session call
  // overwrites it. Leave sessionKey null until the worker links its
  // own session.
  const delegated = Boolean(explicitAgentId) && explicitAgentId !== callerAgentId;
  const claimSessionKey = callerSessionKey && !delegated ? callerSessionKey : undefined;

  // Atomic claim: flips pending/approved -> claimed only if the row is STILL
  // unclaimed. Race-free at the SQL level -- if a concurrent caller (a
  // duplicate spawn, a self-claim) already moved it, `won` is false and we
  // report invalid_status rather than double-claiming. This replaces the old
  // `task.status = "claimed"; ...; saveTasks(jobId, tasks)` cycle, whose
  // full-array overwrite silently reverted *sibling* claims when several
  // workers claimed/linked within seconds (job 005b8509).
  const won = await claimTaskConditional(jobId, taskId, {
    assignedTo: resolvedAgentId,
    sessionKey: claimSessionKey,
    claimedAt: new Date().toISOString(),
    assignment: assignment.note,
  });
  if (!won) {
    const fresh = await getTask(taskId, jobId);
    return {
      ok: false,
      error: "invalid_status",
      message: `Task is in "${fresh?.status ?? "unknown"}" status; only pending or approved tasks can be claimed.`,
    };
  }

  // Auto-register the agent as a team member through a narrow atomic update.
  // Two parallel claims may have loaded the same Job snapshot, so mutating and
  // saving that snapshot would let the last writer erase the other member.
  if (resolvedAgentId !== job.team.coordinator.agentId) {
    const profile = getAgentProfile(resolvedAgentId);
    upsertJobTeamMember(jobId, {
      agentId: resolvedAgentId,
      role: "worker",
      capabilities: profile?.capabilities,
    });
  }

  await appendActivity(jobId, buildActivity(jobId, taskId, "claimed", resolvedAgentId, task.title, callerSessionKey));
  recordTaskSession({
    jobId,
    taskId,
    sessionKey: callerSessionKey,
    role: "claim",
    // The session that called task_claim isn't always the worker -- for
    // delegated claims (coordinator delegating to a specialist), this
    // records the COORDINATOR's session under role=claim. The worker's
    // own session arrives later via task_link_session (role=link).
    agentId: callerAgentId,
  });
  log.info(
    {
      evt: "task-claimed",
      job: jobId,
      task: taskId,
      session: callerSessionKey,
      assignedTo: resolvedAgentId,
      delegated: String(delegated),
      // What the assignment note says, without the reason's own text: the
      // reason is on the task row, and a log line carries no written content.
      ...(assignment.note
        ? {
            namedAgents: assignment.note.namedAgents?.join(",") ?? "",
            matchingSpecialists: assignment.note.matchingSpecialists?.join(",") ?? "",
            reasonGiven: String(Boolean(assignment.note.reason)),
          }
        : {}),
    },
    task.title,
  );

  // Surface plan context so the worker has it in scope. If the job has
  // no plan.md (trivial job, skipped planning phase), the response says
  // so explicitly -- prevents workers from ending the session looking
  // for a plan that was never written (observed job 5619d0b3, the
  // worker died after loading tools without writing the deliverable).
  const plan = await buildPlanContext(job);

  // Return the freshly persisted row (status=claimed, sessionKey stamped),
  // not the pre-claim in-memory snapshot.
  const claimedTask = (await getTask(taskId, jobId)) ?? task;
  if (!delegated && claimSessionKey) {
    resumeWorkerSessionForActiveClaim({
      workerSessionKey: claimSessionKey,
      allowFailed: true,
    });
  }
  return { ok: true, task: claimedTask, plan, delegated };
}

/**
 * Roll back a claim that was made via {@link claimTaskInternal}. Used by
 * `task_spawn_worker` when the spawn step fails after the claim succeeded
 * -- without this the task would be stuck "claimed" with no worker on it
 * and the orchestrator's stuck-task scan would only reset it after 15 min.
 *
 * Returns to "pending" (or "approved" if an approved plan exists). Does
 * NOT bump recoveryAttempts -- this is a clean rollback, not a recovery.
 */
export async function rollbackClaim(input: {
  jobId: string;
  taskId: string;
  callerAgentId?: string;
  callerSessionKey?: string;
  reason: string;
}): Promise<void> {
  const { jobId, taskId, callerAgentId, callerSessionKey, reason } = input;
  const tasks = await listTasks(jobId);
  const task = tasks.find((t) => t.id === taskId);
  if (!task || task.status !== "claimed") {
    return;
  }

  const hadApprovedPlan = task.plan && task.planApprovedBy;
  // Atomic single-row clear -- no full-array overwrite that could revert a
  // concurrent sibling mutation.
  await updateTaskFields(jobId, taskId, {
    status: hadApprovedPlan ? "approved" : "pending",
    assignedTo: undefined,
    claimedAt: undefined,
    sessionKey: undefined,
    assignment: undefined,
  });
  await appendActivity(
    jobId,
    buildActivity(
      jobId,
      taskId,
      "escalated",
      callerAgentId ?? "coordinator",
      `claim rolled back: ${reason}`,
      callerSessionKey,
    ),
  );
  log.warn({ evt: "task-claim-rolled-back", job: jobId, task: taskId, session: callerSessionKey }, reason);
}

export function createTaskClaimTool(agentId?: string, ctxSessionKey?: string) {
  return {
    name: "task_claim",
    label: "Claim Task",
    description:
      "Claim a pending task. Blocks if dependency tasks are not done. Returns the updated task or a blocked status.",
    parameters: TaskClaimInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const {
        taskId,
        jobId,
        agentId: explicitAgentId,
        assignmentReason,
      } = params as { taskId: string; jobId: string; agentId?: string; assignmentReason?: unknown };
      const result = await claimTaskInternal({
        jobId,
        taskId,
        callerAgentId: agentId,
        callerSessionKey: ctxSessionKey,
        explicitAgentId,
        assignmentReason,
      });
      if (!result.ok) {
        if (result.blocked) {
          return {
            content: [{ type: "text", text: JSON.stringify({ blocked: true, waitingOn: result.blocked.waitingOn }) }],
          };
        }
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ status: "error", error: result.error, message: result.message, taskId }),
            },
          ],
        };
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ task: result.task, plan: result.plan }, null, 2),
          },
        ],
      };
    },
  };
}
