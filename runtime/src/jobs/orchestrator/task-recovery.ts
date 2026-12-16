// Putting stuck work back on the board.
//
// Split out of `orchestrator.ts` unchanged. `resetTask` returns a task the
// recovery ladder can re-dispatch; `parkResumeWithNoRunnableRun` is the case
// where there is nothing to re-dispatch and the job must wait for a human
// rather than spin.

import { randomUUID } from "crypto";
import type { TaggedLogger } from "../../logging/tagged-log.js";
import type { Job, Task } from "../../orchestration/types.js";
import { appendActivity, buildActivity } from "../store/activities.js";
import { getJob, saveJob } from "../store/jobs.js";
import { listMessages, saveMessages } from "../store/mailbox.js";
import { updateTaskFields } from "../store/tasks.js";
import { alertOperator, bubbleAttentionToCaller, syncJobSnapshot } from "./attention.js";
import { withJobLock } from "./job-mutex.js";
import { AGENT } from "./timings.js";
import type { SubagentRun } from "./timings.js";

export async function resetTask(
  job: Job,
  task: Task,
  _tasks: Task[],
  reason: string,
  log: TaggedLogger,
): Promise<void> {
  const hadApprovedPlan = task.plan && task.planApprovedBy;
  const wasPlanning = task.status === "planning";

  task.status = hadApprovedPlan && !wasPlanning ? "approved" : "pending";
  task.assignedTo = undefined;
  task.claimedAt = undefined;
  task.completedAt = undefined;
  task.sessionKey = undefined;
  task.result = undefined;
  if (wasPlanning) {
    task.plan = undefined;
    task.planApprovedBy = undefined;
  }
  task.recoveryAttempts = (task.recoveryAttempts ?? 0) + 1;

  // Atomic single-row reset. The old `saveTasks(job.id, tasks)` rewrote the whole
  // array; an orchestrator reset racing a worker's concurrent task_complete could
  // reinsert a stale snapshot and clobber the completion (job 005b8509 class).
  await updateTaskFields(job.id, task.id, {
    status: task.status,
    assignedTo: undefined,
    claimedAt: undefined,
    completedAt: undefined,
    sessionKey: undefined,
    result: undefined,
    ...(wasPlanning ? { plan: undefined, planApprovedBy: undefined } : {}),
    recoveryAttempts: task.recoveryAttempts,
  });
  await appendActivity(job.id, buildActivity(job.id, task.id, "escalated", AGENT, reason));

  // The coordinator reacts to attempt count per the recovery ladder:
  // 1 = retry as-is, 2 = force decomposition, 3+ = escalate to operator.
  const attempt = task.recoveryAttempts;
  const ladder =
    attempt === 1
      ? "1st recovery: retry as-is (likely infrastructure)."
      : attempt === 2
        ? "2nd recovery: FORCE DECOMPOSITION. Do not retry the same-shape task -- split it along natural seams and dispatch smaller sub-tasks, closing this task as superseded."
        : "3rd+ recovery: escalate to operator. Do not spawn another attempt silently.";

  // Name the dispatch route explicitly. A task reset to "approved" keeps its
  // approved plan, and a coordinator recovering a planApproval job otherwise
  // reaches for task_submit_plan -- which correctly refuses an approved task,
  // leaving the recovery with nowhere to go (#371).
  const route =
    task.status === "approved"
      ? `Its plan is already approved -- do NOT submit another plan. Re-dispatch it directly with task_spawn_worker, or resume the prior worker session and tell it to call task_claim.`
      : `Re-dispatch it with task_spawn_worker, or resume the prior worker session and tell it to call task_claim.`;

  const msgs = await listMessages(job.id);
  msgs.push({
    id: randomUUID(),
    jobId: job.id,
    fromAgentId: AGENT,
    toAgentId: job.team.coordinator.agentId,
    subject: `Auto-recovered: ${task.title} (attempt ${attempt})`,
    body: `${reason}\n\nThe task is now "${task.status}" and ready for re-assignment. ${route}\n\nRecovery attempt: ${attempt}. ${ladder}`,
    sentAt: new Date().toISOString(),
    readBy: [],
  });
  await saveMessages(job.id, msgs);

  log.info({ evt: "task-reset", job: job.id, task: task.id, attempt: String(attempt), status: task.status }, reason);
}

/**
 * Wake the coordinator for a job that has `needsResume=true`. Builds the
 * standard resume prompt and dispatches it through the in-process subagent
 * runtime. Returns true if the dispatch attempt completed (regardless of
 * whether the coordinator did anything useful with it); false if dispatch
 * threw -- the caller should keep `needsResume` set so we retry next tick.
 *
 * Sets `lastResumedAt` and bumps `resumeAttempts`. The resume request remains
 * armed until a later reconciliation sees durable run/task progress. This
 * prevents a terminal-looking planning phase from completing the job in the
 * gap between queueing the coordinator and its first state write (#150).
 */
/**
 * Resume was asked for, but the job has no run it could legitimately resume
 * into: no active run carrying a coordinator session, and no pending or
 * approved task naming a run that exists.
 *
 * Park it in front of the operator rather than dispatching. `needsResume` is
 * cleared deliberately -- the condition is structural, so leaving it armed
 * would re-enter this path every tick and never change the outcome.
 */
export async function parkResumeWithNoRunnableRun(
  job: Job,
  subagentRun: SubagentRun,
  log: TaggedLogger,
  runCount: number,
): Promise<boolean> {
  const headline =
    `Job "${job.title}" cannot resume: it has no runnable run left. ` +
    "Its runs and tasks are all in a finished or cancelled state.";
  if (!job.orchestrator?.needsOperatorAt && !job.orchestrator?.operatorAlertedAt) {
    await alertOperator(job, headline, { waitsOnOperator: true });
  }
  let bubbled = false;
  if (!job.orchestrator?.operatorBubbleAt) {
    bubbled = await bubbleAttentionToCaller(
      job,
      subagentRun,
      {
        headline,
        reason: job.orchestrator?.needsResumeReason || "Resume found no active run and no pending task to resume into.",
        recommendedActions: [
          "Retry: I'll call job_resume to revive the cancelled runs and tasks, then pick the work back up.",
          "Close: I'll call job_close to accept what finished and clear the badge.",
          "Cancel: I'll call job_cancel to abandon what is left.",
        ],
      },
      log,
    );
  }
  const nowIso = new Date().toISOString();
  await withJobLock(job.id, async () => {
    const latest = await getJob(job.id);
    if (!latest || latest.status !== "active") {
      return;
    }
    latest.orchestrator = {
      ...latest.orchestrator,
      needsResume: false,
      needsResumeReason: undefined,
      needsResumeSince: undefined,
      needsOperatorAt: latest.orchestrator?.needsOperatorAt ?? nowIso,
      needsOperatorReason:
        latest.orchestrator?.needsOperatorReason ??
        "Resume found no runnable run: every run and task is finished or cancelled.",
      operatorAlertedAt: latest.orchestrator?.operatorAlertedAt ?? nowIso,
      operatorBubbleAt: latest.orchestrator?.operatorBubbleAt ?? (bubbled ? nowIso : undefined),
    };
    latest.updatedAt = nowIso;
    await saveJob(latest);
    syncJobSnapshot(job, latest);
  });
  log.warn(
    { evt: "resume-no-runnable-run", job: job.id, runs: String(runCount) },
    "resume requested but no active run and no pending task named an existing run",
  );
  return false;
}
