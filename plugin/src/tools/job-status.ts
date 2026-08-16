import { JobIdInput } from "../tool-schemas.js";
import { getJob, listMessages, listRuns, listTasks } from "../registry.js";
import type { Job } from "../types.js";
import { getAgentProfile } from "../agent-registry.js";
import { deriveRunStatus } from "../job-safety.js";
import { MAX_LISTED_PLAN_ITEMS, readJobPlanProgress } from "../job-plan-progress.js";
import { orderJobRuns } from "../job-runs.js";
import {
  ENGAGEMENT_WINDOW_MS,
  lastOperatorMessageMs,
} from "../operator-engagement.js";

function buildAttentionState(job: Job) {
  const flags: Array<Record<string, unknown>> = [];
  const recommendedActions: Array<Record<string, unknown>> = [];
  const orchestrator = job.orchestrator;

  if (orchestrator?.pendingReview) {
    flags.push({
      kind: "pending_review",
      label: "Needs input",
      summary: orchestrator.pendingReview.summary,
      questions: orchestrator.pendingReview.questions,
      requestedAt: orchestrator.pendingReview.requestedAt,
      callingSession: orchestrator.pendingReview.callingSession ?? null,
    });
    recommendedActions.push({
      tool: "job_provide_input",
      when: "the operator has answered the pending question",
      clears: ["pendingReview"],
      effect: "records the answer, clears pendingReview, and resumes the coordinator with the decision",
      params: { jobId: job.id, answer: "<operator decision>" },
    });
  }

  if (orchestrator?.needsOperatorAt) {
    flags.push({
      kind: "needs_operator",
      label: "Needs attention",
      raisedAt: orchestrator.needsOperatorAt,
      reason: orchestrator.needsOperatorReason ?? null,
    });
    recommendedActions.push({
      tool: "job_resume",
      when: "the operator has reviewed the dirty/blocked state and wants the coordinator to continue",
      clears: ["needsOperatorAt", "needsOperatorReason", "bailedOutAt", "operatorAlertedAt"],
      effect: "re-arms the coordinator and returns the job to active if it was attention-parked",
      params: { jobId: job.id, reason: "<what changed / what to do next>" },
    });
  }

  if (orchestrator?.bailedOutAt) {
    flags.push({
      kind: "resume_budget_exhausted",
      label: "Needs attention",
      raisedAt: orchestrator.bailedOutAt,
      reason: orchestrator.needsOperatorReason ?? orchestrator.needsResumeReason ?? null,
      resumeAttempts: orchestrator.resumeAttempts ?? null,
    });
    recommendedActions.push({
      tool: "job_resume",
      when: "the operator has fixed the underlying cause or given new direction",
      clears: ["bailedOutAt", "needsOperatorAt", "needsOperatorReason", "operatorAlertedAt"],
      effect: "resets the resume budget and re-arms the coordinator",
      params: { jobId: job.id, reason: "<new direction / why it is safe to retry>" },
    });
  }

  if (job.status === "cancelled") {
    return {
      state: "cancelled",
      flags,
      recommendedActions: [
        {
          kind: "resume",
          tool: "job_resume",
          args: { jobId: job.id, reason: "<why you are picking it back up>" },
          note: "Brings back the cancelled runs, tasks and workers with their sessions and workspace intact.",
        },
      ],
      message:
        "This job is cancelled. Cancelling paused the work rather than destroying it, so job_resume(jobId, reason) " +
        "revives its runs, tasks and workers; start a new job only if you want to begin from scratch.",
    };
  }

  if (flags.some((flag) => flag.kind === "pending_review")) {
    return { state: "needs_input", flags, recommendedActions };
  }
  if (flags.length > 0) {
    return { state: "needs_attention", flags, recommendedActions };
  }
  if (orchestrator?.needsResume) {
    // A resume that is armed but held because every provider is rate-limited
    // is NOT the same situation as a resume waiting its turn, and reporting
    // both as a bare "recovering" is what makes a held job look like a stalled
    // one. Say plainly that the wait is expected, bounded and self-clearing,
    // and that no resume budget is being spent -- otherwise the honest answer
    // to "are we doing any work?" costs a dig through coordinator transcripts.
    // The state stays "recovering" so nothing switching on it has to change.
    const waitingUntil = orchestrator.waitingOnProviderUntil;
    const waitingMs = waitingUntil ? new Date(waitingUntil).getTime() - Date.now() : NaN;
    if (waitingUntil && Number.isFinite(waitingMs) && waitingMs > 0) {
      return {
        state: "recovering",
        flags,
        recommendedActions: [],
        reason: orchestrator.needsResumeReason ?? null,
        since: orchestrator.needsResumeSince ?? null,
        waitingOnProviderUntil: waitingUntil,
        message:
          `Every configured provider is rate-limited, so auto-resume is paused until ${waitingUntil} ` +
          `(about ${Math.max(1, Math.round(waitingMs / 60_000))} min). No resume attempts are being spent ` +
          "and nothing is stuck: the job resumes on its own once capacity returns. " +
          "Connect another provider only if you do not want to wait.",
      };
    }
    return {
      state: "recovering",
      flags,
      recommendedActions: [],
      reason: orchestrator.needsResumeReason ?? null,
      since: orchestrator.needsResumeSince ?? null,
    };
  }
  return { state: job.status, flags, recommendedActions };
}

export function createJobStatusTool() {
  return {
    name: "job_status",
    label: "Job Status",
    description:
      "Get current job, stored run lifecycle, task progress, attention and recent messages. " +
      "An active run with taskProgressStatus=done still requires run_complete.",
    parameters: JobIdInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { jobId } = params as { jobId: string };

      const job = await getJob(jobId);
      if (!job) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `Job ${jobId} not found.` }) }],
        };
      }

      const tasks = await listTasks(jobId);
      const runs = await listRuns(jobId);
      const messages = await listMessages(jobId);

      const tasksByStatus: Record<string, number> = {
        pending: 0,
        planning: 0,
        approved: 0,
        claimed: 0,
        done: 0,
        failed: 0,
        dropped: 0,
        cancelled: 0,
      };

      for (const task of tasks) {
        tasksByStatus[task.status] = (tasksByStatus[task.status] ?? 0) + 1;
      }

      const orderedRuns = orderJobRuns(job, runs)
        .map((run) => ({
          ...run,
          taskProgressStatus: deriveRunStatus(run, tasks),
        }));
      const runsByStatus: Record<string, number> = {
        planned: 0,
        pending: 0,
        active: 0,
        done: 0,
        failed: 0,
        cancelled: 0,
      };
      for (const run of orderedRuns) {
        runsByStatus[run.status] = (runsByStatus[run.status] ?? 0) + 1;
      }
      // The plan is what carries the objective; the task board only carries the
      // work that was actually created from it. Recommending run_complete off
      // the board alone is issue #272 -- a job whose mandatory review,
      // verification and synthesis stages were never turned into tasks reads as
      // finished. Say what is still outstanding instead of asserting done.
      const planProgress = await readJobPlanProgress(job);
      const planOutstanding = planProgress.outstanding.length;

      const runsAwaitingCompletion = orderedRuns
        .filter((run) => run.status === "active" && run.taskProgressStatus === "done")
        .map((run) => ({
          runId: run.id,
          action: planOutstanding > 0 ? "check_plan_then_run_complete" : "run_complete",
          reason:
            planOutstanding > 0
              ? `Every task on this run is terminal, but ${planProgress.location?.relPath ?? "plan.md"} ` +
                `still has ${planOutstanding} unchecked item(s). Create the outstanding work, or tick / ` +
                "strike the items that are done or not needed, before completing the run."
              : "All tasks are done, but the stored coordinator run is still active.",
          ...(planOutstanding > 0
            ? {
                planPath: planProgress.location?.relPath ?? null,
                outstanding: planProgress.outstanding.slice(0, MAX_LISTED_PLAN_ITEMS),
                outstandingCount: planOutstanding,
              }
            : {}),
        }));

      // Enrich team members with capability data from the registry
      const enrichedMembers = job.team.members.map((m) => {
        const profile = getAgentProfile(m.agentId);
        if (profile && !m.capabilities?.length) {
          return { ...m, capabilities: profile.capabilities };
        }
        return m;
      });
      const enrichedJob = {
        ...job,
        runs: orderedRuns.map((run) => run.id),
        team: { ...job.team, members: enrichedMembers },
      };

      // Enrich claimed tasks with operator-engagement state so the
      // coordinator can see when the operator is driving a worker
      // directly. While `operatorEngaged` is true the coordinator must
      // NOT call task_fail / task_retry on that task -- the operator
      // owns the conversation until the window expires (~10min of no
      // operator messages). Coordinator skill prose covers this branch.
      const now = Date.now();
      const enrichedTasks = tasks.map((task) => {
        if (task.status !== "claimed" || !task.sessionKey) return task;
        const lastMs = lastOperatorMessageMs(task.sessionKey);
        if (lastMs === null) return task;
        return {
          ...task,
          operatorEngagedAt: new Date(lastMs).toISOString(),
          operatorEngaged: now - lastMs < ENGAGEMENT_WINDOW_MS,
        };
      });

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            job: enrichedJob,
            attention: buildAttentionState(enrichedJob),
            runs: orderedRuns,
            runsByStatus,
            runsAwaitingCompletion,
            tasks: tasksByStatus,
            taskList: enrichedTasks,
            recentMessages: messages.slice(-10),
          }, null, 2),
        }],
      };
    },
  };
}
