import { JobIdInput } from "../tool-schemas.js";
import { getJob, listMessages, listRuns, listTasks } from "../registry.js";
import type { Job, Run, Task } from "../types.js";
import { getAllAgentProfiles, getAgentProfile } from "../agent-registry.js";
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
      recommendedActions: [],
      message: "This job is cancelled. Create a new job/run rather than resuming it.",
    };
  }

  if (flags.some((flag) => flag.kind === "pending_review")) {
    return { state: "needs_input", flags, recommendedActions };
  }
  if (flags.length > 0) {
    return { state: "needs_attention", flags, recommendedActions };
  }
  if (orchestrator?.needsResume) {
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

function deriveRunStatus(run: Run, tasks: Task[]): Run["status"] {
  if (run.status === "planned") return "planned";

  const runTasks = tasks.filter((task) => task.runId === run.id);
  if (runTasks.length === 0) return run.status === "active" ? "active" : run.status === "done" ? "done" : run.status === "failed" ? "failed" : run.status === "cancelled" ? "cancelled" : "pending";
  if (runTasks.every((task) => task.status === "done")) return "done";
  if (runTasks.some((task) => ["planning", "approved", "claimed"].includes(task.status))) return "active";
  if (runTasks.some((task) => task.status === "failed")) return "failed";
  if (runTasks.every((task) => task.status === "cancelled")) return "cancelled";
  return "pending";
}

export function createJobStatusTool() {
  return {
    name: "job_status",
    label: "Job Status",
    description: "Get the current status of a job: team, runs, tasks, and recent messages.",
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

      const runsById = new Map(runs.map((run) => [run.id, run]));
      const orderedRuns = job.runs
        .map((runId) => runsById.get(runId))
        .filter((run): run is Run => Boolean(run))
        .map((run) => ({ ...run, status: deriveRunStatus(run, tasks) }));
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
            tasks: tasksByStatus,
            taskList: enrichedTasks,
            recentMessages: messages.slice(-10),
            availableAgents: getAllAgentProfiles(),
          }, null, 2),
        }],
      };
    },
  };
}
