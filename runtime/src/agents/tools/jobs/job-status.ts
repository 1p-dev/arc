import { MAX_LISTED_PLAN_ITEMS, readJobPlanProgress } from "../../../jobs/model/plan-progress.js";
import { orderJobRuns } from "../../../jobs/model/run-order.js";
import { deriveRunStatus } from "../../../jobs/model/safety.js";
import { getJob } from "../../../jobs/store/jobs.js";
import { listMessages } from "../../../jobs/store/mailbox.js";
import { listRuns } from "../../../jobs/store/runs.js";
import { listTasks } from "../../../jobs/store/tasks.js";
import type { FlowdownCompileWorkflow, Job } from "../../../orchestration/types.js";
import { ENGAGEMENT_WINDOW_MS, lastOperatorMessageMs } from "../../../sessions/operator-engagement.js";
import { getAgentProfile } from "../../registry/profiles.js";
import { JobStatusInput } from "../registry/tool-schemas.js";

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

/**
 * The sealed Flowdown compile snapshot, as the coordinator may read it (#654).
 *
 * Everything `flowdown-compile-coordinator` § 1 enumerates -- the source,
 * review, capability-report and ingress-contract digests, the readiness record,
 * the consumed dispatch permit, the credential identities and the server's own
 * verification -- minus the two admission nonces. Those stay server-side: every
 * downstream gate (`task_spawn_worker`, `job_run`, `job_provide_input`)
 * revalidates the STORED snapshot rather than a caller-supplied copy, so a
 * coordinator holding a token could do nothing with it that it cannot already
 * do without one.
 */
function summariseFlowdownWorkflow(workflow: FlowdownCompileWorkflow | undefined): Record<string, unknown> | null {
  if (workflow?.kind !== "flowdown-compile") {
    return null;
  }
  const { token: _preflightToken, ...operatorPreflight } = workflow.operatorPreflight;
  const { token: _permitToken, ...dispatchPermit } = workflow.dispatchPermit;
  return {
    kind: workflow.kind,
    operation: workflow.operation ?? "compile",
    ...(workflow.baseBuildId ? { baseBuildId: workflow.baseBuildId } : {}),
    flowPath: workflow.flowPath,
    ...(workflow.workspaceId ? { workspaceId: workflow.workspaceId } : {}),
    operatorPreflight,
    ...(workflow.readiness ? { readiness: workflow.readiness } : {}),
    dispatchPermit,
    ...(workflow.credentials?.length ? { credentials: workflow.credentials } : {}),
    verification: workflow.verification,
  };
}

export function createJobStatusTool() {
  return {
    name: "job_status",
    label: "Job Status",
    description:
      "Summary of a job: identity and workspace, task and run counts, the attention state with its recommended actions, any run awaiting completion, and a one-line board of every task. " +
      "It does NOT return the job brief, run instructions, task descriptions, results or messages -- ask for those with `detail` or `taskId` when you actually need them. " +
      "An active run with taskProgressStatus=done still requires run_complete. " +
      "`waitingOnProviderUntil` means every provider is rate-limited and the job resumes itself at that time: report that it will return, do not cancel or recreate it.",
    parameters: JobStatusInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { jobId } = params as { jobId: string };
      // A single string is accepted as well as an array: a model that reads
      // `"tasks" | "runs" | "messages"` in the description will send one.
      const rawDetail = (params as { detail?: unknown }).detail;
      const detail = new Set<string>(
        Array.isArray(rawDetail)
          ? rawDetail.filter((value): value is string => typeof value === "string")
          : typeof rawDetail === "string"
            ? [rawDetail]
            : [],
      );
      const requestedTaskId =
        typeof (params as { taskId?: unknown }).taskId === "string" ? (params as { taskId: string }).taskId.trim() : "";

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

      const orderedRuns = orderJobRuns(job, runs).map((run) => ({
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
        if (task.status !== "claimed" || !task.sessionKey) {
          return task;
        }
        const lastMs = lastOperatorMessageMs(task.sessionKey);
        if (lastMs === null) {
          return task;
        }
        return {
          ...task,
          operatorEngagedAt: new Date(lastMs).toISOString(),
          operatorEngaged: now - lastMs < ENGAGEMENT_WINDOW_MS,
        };
      });

      const summaryWorkflow = summariseFlowdownWorkflow(enrichedJob.team.config.workflow);

      // The summary is the answer. The whole job document used to come back on
      // every call -- the brief, every run repeating it as `instruction`, every
      // task's description, result and logs, and the last ten messages. A
      // coordinator polling a large job kept a full copy in its transcript each
      // time, and on one 202-task job that was ~77k characters per call, 86
      // times in a single thread. What the coordinator acts on is the attention
      // state, the runs awaiting completion and the board; the prose it already
      // wrote is what it least needs read back to it.
      const summaryJob = {
        id: enrichedJob.id,
        slug: enrichedJob.slug,
        title: enrichedJob.title,
        status: enrichedJob.status,
        createdAt: enrichedJob.createdAt,
        updatedAt: enrichedJob.updatedAt,
        // The reconciled run order stays. It is a handful of ids, and it is the
        // authoritative order rather than the denormalised one stored on the
        // job, which is a distinction a previous fix exists to preserve.
        runs: enrichedJob.runs,
        // The workspace list passes through as it is. It carries no prose --
        // provider, uri, workspaceId, path, an optional label -- and callers
        // read `job.workspaces[0].uri` and `.path` to locate plan.md and the
        // job directory. Collapsing it to a single `workspace` object, which is
        // what a first pass here did, silently drops every workspace after the
        // first and breaks those callers for no saving worth having.
        workspaces: enrichedJob.workspaces,
        // Who is on the team stays: an assignment decision needs the roster,
        // and it is a handful of ids.
        team: {
          coordinator: enrichedJob.team.coordinator.agentId,
          members: enrichedMembers.map((member) => ({ agentId: member.agentId, role: member.role })),
          // ...and so does the sealed Flowdown workflow (#654). Trimming
          // `team.config` away took the compile coordinator's only route to the
          // snapshot `job_create` verified -- its own system context never
          // carried it -- while `flowdown-compile-coordinator` § 1 is told to
          // require exactly that record. Left with nothing, a coordinator fell
          // back to re-deriving the pre-flight, which without the sealed ingress
          // contract cannot answer ready, and returned `preflight_incomplete`
          // with no worker dispatched. It is a fixed handful of hashes and ids,
          // so it does not reopen the size problem this summary exists to fix.
          ...(summaryWorkflow ? { config: { workflow: summaryWorkflow } } : {}),
        },
      };

      const taskBoard = enrichedTasks.map((task) => ({
        id: task.id,
        title: task.title,
        status: task.status,
        ...(task.assignedTo ? { assignedTo: task.assignedTo } : {}),
        // The tail is enough to tell two workers apart and to match a row in
        // the worker ledger; the whole key is ~90 characters of repetition.
        ...(task.sessionKey ? { session: task.sessionKey.slice(-12) } : {}),
        ...(task.dependsOn?.length ? { dependsOn: task.dependsOn } : {}),
        // Both engagement fields stay, spelled exactly as the coordinator skill
        // documents them -- including `operatorEngaged: false`, which is how it
        // is told to notice the window ageing out. They exist only on claimed
        // tasks and cost two short values there.
        ...((task as { operatorEngaged?: boolean }).operatorEngaged !== undefined
          ? {
              operatorEngaged: (task as { operatorEngaged?: boolean }).operatorEngaged,
              operatorEngagedAt: (task as { operatorEngagedAt?: string }).operatorEngagedAt,
            }
          : {}),
        ...(task.recoveryAttempts ? { recoveryAttempts: task.recoveryAttempts } : {}),
        // Why the assignee got the task, when the claim had to say (#641).
        ...(task.assignment ? { assignment: task.assignment } : {}),
      }));

      const runBoard = orderedRuns.map((run) => ({
        id: run.id,
        status: run.status,
        taskProgressStatus: run.taskProgressStatus,
        order: run.order,
        taskCount: run.tasks.length,
      }));

      const payload: Record<string, unknown> = {
        job: summaryJob,
        attention: buildAttentionState(enrichedJob),
        runsAwaitingCompletion,
        tasks: tasksByStatus,
        runsByStatus,
        runs: runBoard,
        taskBoard,
      };

      if (requestedTaskId) {
        const found = enrichedTasks.find((task) => task.id === requestedTaskId);
        payload.task = found ?? { error: "task_not_found", taskId: requestedTaskId };
      }
      if (detail.has("tasks")) {
        payload.taskList = enrichedTasks;
      }
      if (detail.has("runs")) {
        payload.runDetail = orderedRuns;
      }
      if (detail.has("messages")) {
        payload.recentMessages = messages.slice(-10);
      }

      if (!requestedTaskId && detail.size === 0) {
        payload.more =
          'Summary only. For task descriptions, results and artifacts call job_status with detail: ["tasks"] ' +
          '(or taskId for one task); detail: ["runs"] adds run instructions, plans and summaries; ' +
          'detail: ["messages"] adds the last 10 job messages. The job brief is in the coordinator\'s own ' +
          "instruction and is not repeated here.";
      }

      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
      };
    },
  };
}
