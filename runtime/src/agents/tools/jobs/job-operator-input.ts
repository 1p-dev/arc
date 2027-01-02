// Operator-input escalation for background coordinators.
//
// A coordinator runs unattended -- the operator who triggered the job is in a
// different thread (the job's createdBySession), not watching the coordinator
// session. When the coordinator hits a decision only the operator can make
// (an external dependency that cannot be safely defaulted -- a roster/contact
// list, an account, a source that doesn't exist), it must NOT ask into its own
// session (nobody reads it) and must NOT silently close or fail. It calls
// `job_request_input`, which:
//   1. records a durable `pendingReview` state on the job (visible, resumable;
//      the orchestrator then leaves the job alone -- no auto-complete, no
//      reap, no stale-active resume),
//   2. delivers a clear report to the calling thread so the operator sees the
//      exact blocker + choices and how to answer.
//
// When the operator answers, the calling agent calls
// `job_provide_input`, which records the answer, clears pendingReview, and arms
// a resume so a fresh coordinator run picks up carrying the decision.
//
// Without it a compile that needs a decision parks where nobody sees it.

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { isSamePath } from "../../../canon/paths.js";
import { inspectFlowdownOperatorPreflight } from "../../../flowdown/builds/operator-preflight.js";
import { replaceFlowdownJobWorkflow } from "../../../jobs/flowdown/workflow-replacement.js";
import { verifyFlowdownWorkflowRequest } from "../../../jobs/flowdown/workflow-verification.js";
import { resolveJobOperatorSession } from "../../../jobs/model/operator-address.js";
import { clearOperatorAttention } from "../../../jobs/model/safety.js";
import { withJobLock } from "../../../jobs/orchestrator/job-mutex.js";
import { listActivities } from "../../../jobs/store/activities.js";
import { getJob, saveJob } from "../../../jobs/store/jobs.js";
import { listRuns } from "../../../jobs/store/runs.js";
import { listTasks } from "../../../jobs/store/tasks.js";
import { getTaggedLogger } from "../../../logging/tagged-log.js";
import type {
  FlowdownCompileWorkflow,
  FlowdownCompileWorkflowRequest,
  FlowdownEmergentInputEvidence,
  Job,
} from "../../../orchestration/types.js";
import { listProjectsForEntity } from "../../../projects/store.js";
import type { InputProvenance } from "../../../sessions/input-provenance.js";
import type { WorkspaceCallerContext } from "../../../workspaces/access.js";
import {
  SHARE_MEMBER_IN_TURN,
  SHARE_WAKE_TURN,
  shareMemberWordsInTurn,
  shareWakeWithoutOperatorWords,
} from "../../share-member-turn.js";
import { jobNoticeProvenance } from "../../turn-origin.js";

/**
 * Has the sealed source or review drifted from what is on disk?
 *
 * Answering a Flowdown compile question without attaching the re-sealed
 * workflow is the single most expensive mistake on this path: it spends the
 * job's one pending-input window, leaves the old seal in place, and the next
 * thing the compiler touches is rejected as `flowdown_compile_plan_locked`.
 * Recovering from there costs a re-seal, and the re-seal cannot be applied
 * because job_run refuses a live run while job_provide_input is no longer
 * pending. Detecting the drift here turns that whole cascade into one refusal
 * naming the fix. Unreadable files fail open: the later gates own that case.
 */
function inspectSealDrift(job: Job): { sourceHash: string; reviewHash: string } | null {
  const workflow = job.team.config.workflow;
  if (workflow?.kind !== "flowdown-compile") {
    return null;
  }
  let current: ReturnType<typeof inspectFlowdownOperatorPreflight>;
  try {
    current = inspectFlowdownOperatorPreflight(workflow.flowPath, fs.readFileSync(workflow.flowPath, "utf8"));
  } catch {
    return null;
  }
  const drifted =
    current.sourceHash !== workflow.verification.sourceHash || current.reviewHash !== workflow.verification.reviewHash;
  return drifted ? { sourceHash: current.sourceHash, reviewHash: current.reviewHash } : null;
}

const log = getTaggedLogger("job-operator-input");

type SubagentRunFn = (params: {
  sessionKey: string;
  message: string;
  deliver: boolean;
  idempotencyKey?: string;
  inputProvenance?: InputProvenance;
}) => Promise<{ runId?: string }>;

// Operator-facing notification (the `[[e:*]]` marker family) -- this is the
// coordinator asking the human a question, not an LLM-to-LLM signal.
const REQUEST_MARKER = "[[e:job-needs-input]]";

type JobRequestInputCaller = {
  agentId?: string;
  sessionKey?: string;
};

export const JobRequestInputInput = {
  type: "object",
  required: ["jobId", "summary", "questions"],
  properties: {
    jobId: { type: "string", description: "The job that is blocked." },
    summary: {
      type: "string",
      description: "One line: what the job is blocked on and why you cannot resolve it yourself.",
    },
    questions: {
      type: "array",
      items: { type: "string" },
      description:
        "The specific decision(s) only the operator can make, each with the concrete choices. E.g. \"The standup team contact list doesn't exist. Use list_main as the team / create a new 'team' list / name another existing list.\"",
    },
    emergentEvidence: {
      type: "object",
      description:
        "Required only for a Flowdown compile job. Reference the task_log activity that recorded the genuinely new operator-only decision after the sealed build-chat pre-flight.",
      additionalProperties: false,
      required: ["activityId"],
      properties: {
        activityId: {
          type: "string",
          description: "The activityId returned by task_log in this active Flowdown coordinator run.",
        },
      },
    },
  },
} as const;

export function createJobRequestInputTool(subagentRun?: SubagentRunFn, caller: JobRequestInputCaller = {}) {
  return {
    name: "job_request_input",
    label: "Request Operator Input",
    description:
      "Escalate a job to the operator when you (a background coordinator) hit a decision only they can make. " +
      "Records a durable pending-review state (the orchestrator then leaves the job alone -- no auto-complete, " +
      "no reap, no blind resume) and reports the exact blocker + choices back to the thread that created the job. " +
      "Use ONLY for genuine operator-only decisions you cannot resolve with your own tools or a safe default. " +
      "For a Flowdown compile job, only its active coordinator may call this. First record the post-preflight discovery with task_log, then pass its activityId as emergentEvidence. Foreseeable pre-flight gaps must return to the build chat. " +
      "After calling this, stop -- you will be resumed with the operator's answer.",
    parameters: JobRequestInputInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { jobId, summary, questions, emergentEvidence } = params as {
        jobId: string;
        summary: string;
        questions: string[];
        emergentEvidence?: unknown;
      };
      const qs = Array.isArray(questions) ? questions.filter((q) => typeof q === "string" && q.trim()) : [];
      if (qs.length === 0) {
        return err("missing_questions", "Provide at least one specific operator question with concrete choices.");
      }

      const transition = await withJobLock(jobId, async () => {
        const job = await getJob(jobId);
        if (!job) {
          return { error: "not_found" as const };
        }

        const isFlowdownCompile = job.team.config.workflow?.kind === "flowdown-compile";
        let verifiedEmergentEvidence: FlowdownEmergentInputEvidence | undefined;
        if (isFlowdownCompile) {
          const verification = await verifyFlowdownEmergentInputEvidence({
            job,
            caller,
            value: emergentEvidence,
          });
          if (!verification.ok) {
            return { error: verification.error };
          }
          verifiedEmergentEvidence = verification.evidence;
        }

        const callingSession = resolveJobOperatorSession(job);
        // A coordinator asking a question is a coordinator that is alive. Any
        // operator-attention the orchestrator raised before this -- the
        // resume-cap park, a bail-out -- said the opposite ("could not
        // resume"), and its prompt is still open in the same chat with a
        // different set of options. Two prompts for one job is #722 point 3;
        // this question supersedes the older state, so it is cleared here
        // together with the in-flight resume bookkeeping, and the clearing is
        // said in the log.
        const superseded = (
          [
            ["needsOperatorAt", job.orchestrator?.needsOperatorAt],
            ["operatorAlertedAt", job.orchestrator?.operatorAlertedAt],
            ["operatorBubbleAt", job.orchestrator?.operatorBubbleAt],
            ["bailedOutAt", job.orchestrator?.bailedOutAt],
          ] as const
        )
          .filter(([, value]) => Boolean(value))
          .map(([name]) => name);
        job.orchestrator = {
          ...clearOperatorAttention(job.orchestrator),
          pendingReview: {
            summary,
            questions: qs,
            requestedAt: new Date().toISOString(),
            callingSession,
            emergentEvidence: isFlowdownCompile ? verifiedEmergentEvidence! : undefined,
          },
        };
        job.updatedAt = new Date().toISOString();
        if ((await saveJob(job)) === false) {
          return { error: "invalid_status" as const };
        }
        return { job, callingSession, superseded };
      });
      if ("error" in transition) {
        if (transition.error === "not_found") {
          return err("not_found", `Job ${jobId} not found.`);
        }
        if (transition.error === "invalid_status") {
          return err("invalid_status", `Job ${jobId} has ended and cannot request operator input.`);
        }
        if (transition.error === "flowdown_coordinator_required") {
          return err(
            transition.error,
            "Only the active coordinator session for this Flowdown run may request operator input; this job was not parked.",
          );
        }
        if (transition.error === "flowdown_emergent_evidence_invalid") {
          return err(
            transition.error,
            "The referenced activity is not a post-preflight task_log entry from this active run and coordinator session; this job was not parked.",
          );
        }
        return err(
          "flowdown_emergent_evidence_required",
          "A Flowdown compile may call job_request_input only after its active coordinator records the genuinely new decision with task_log and provides the returned activityId in emergentEvidence. Foreseeable recipient, account, permission, setup or business-choice gaps must return to the build chat and start a newly sealed compile job; this job was not parked.",
        );
      }
      const { job, callingSession, superseded } = transition;
      log.info({ evt: "job-pending-review", job: jobId, calling: callingSession ?? "(none)" }, summary);
      if (superseded.length > 0) {
        log.info(
          { evt: "job-pending-review-superseded-attention", job: jobId, cleared: superseded.join(",") },
          "the coordinator's question replaces the earlier operator-attention prompt for this job",
        );
      }

      // Deliver the report to the calling thread. Best-effort: the durable
      // pendingReview state is the source of truth even if delivery fails.
      if (subagentRun && callingSession) {
        const body =
          `${REQUEST_MARKER} {"jobId":"${jobId}"}\n\n` +
          `**Job "${job.title}" needs your input before it can finish.**\n\n` +
          `${summary}\n\n` +
          qs.map((q, i) => `${i + 1}. ${q}`).join("\n") +
          // The chat's needs-input card strips everything from "Reply with your
          // decision. To unblock" to the end, so the model's instructions go
          // after that sentence and never before it.
          `\n\nReply with your decision. To unblock the job, call ` +
          `job_provide_input(jobId: "${jobId}", answer: "<the operator's decision>"). ` +
          `Do not say you are standing by: explain the question to the operator and ask for their decision.`;
        // Fire and forget; do not block the tool return on delivery.
        // idempotencyKey is REQUIRED by api.runtime.subagent.run -- omitting
        // it fails delivery with "must have required property 'idempotencyKey'"
        // (caught in e2e: the pendingReview state set fine but the operator
        // report never reached the calling thread).
        void subagentRun({
          sessionKey: callingSession,
          message: body,
          deliver: false,
          idempotencyKey: `job-needs-input:${jobId}:${randomUUID()}`,
          // The job's notice, never the chat's door: a job an outside turn created starts no inside turn here.
          inputProvenance: jobNoticeProvenance(jobId, callingSession),
        }).catch((e) => {
          log.warn(
            { evt: "job-pending-review-deliver-failed", job: jobId, calling: callingSession },
            (e as Error)?.message ?? String(e),
          );
        });
      } else if (!callingSession) {
        log.warn(
          { evt: "job-pending-review-no-calling-session", job: jobId },
          "no createdBySession to report to; pending-review state set but operator not notified",
        );
      }

      return ok({
        jobId,
        state: "pending-review",
        reportedTo: callingSession ?? null,
        message:
          "Job is now in pending-review and the operator has been asked. STOP here -- do not retry or close. " +
          "You will be resumed with the answer.",
      });
    },
  };
}

export const JobProvideInputInput = {
  type: "object",
  required: ["jobId", "answer"],
  properties: {
    jobId: { type: "string", description: "The job awaiting operator input." },
    answer: {
      type: "string",
      description: "The operator's decision, verbatim and specific enough for the coordinator to act on.",
    },
    workflow: {
      type: "object",
      description:
        "For an active Flowdown compile whose operator answer amended FLOW.md or REVIEW.md, pass the fresh operation 'compile' workflow with the same permit shape as job_create.workflow (flowPath, credentials, workspaceId, operatorPreflight, readiness when required, and dispatchPermit from flowdown_check_capabilities). Verified server-side before replacing this job's snapshot and resuming it. Omit for ordinary jobs and answers that do not change the sealed files.",
      properties: {
        kind: {
          type: "string",
          enum: ["flowdown-compile"],
          description: "Identifies this as a managed Flowdown compile job.",
        },
        operation: {
          type: "string",
          enum: ["compile"],
          description: "Refreshes the active compile seal.",
        },
      },
    },
  },
} as const;

/** `SHARE_MEMBER_IN_TURN` for a job's question: it has no answer button and no Inbox row, so only the chat answers it. */
const JOB_STILL_WAITING =
  "Not passed on, and the job is still waiting. What a member of a share sent has joined this turn, so nothing can be " +
  "answered in the operator's name for the rest of this turn. Tell the operator now that the job is still waiting for " +
  "their decision, and that they can give it by typing it again here in their next message.";

/** `SHARE_WAKE_TURN` for a job's question. */
const JOB_WAITS_FOR_OPERATOR =
  "Not passed on, and the job is still waiting. A share started this turn, and the operator has typed nothing in it " +
  "yet. Tell the operator now that the job is still waiting for their decision, and that they can give it by typing " +
  "it here.";

export function createJobProvideInputTool(
  subagentRun?: SubagentRunFn,
  workspaceDir: string = process.cwd(),
  callerContext: WorkspaceCallerContext = {},
) {
  return {
    name: "job_provide_input",
    label: "Provide Operator Input",
    description:
      "Deliver the operator's answer to a job that is in pending-review (it asked a question via job_request_input). " +
      "Records the answer, clears the pending-review block, and resumes the coordinator carrying the decision so it " +
      "can resolve the dependency and finish the job. If the answer changed a Flowdown source or review, attach the " +
      "fresh typed workflow from flowdown_check_capabilities so this same job resumes against the new seal.",
    parameters: JobProvideInputInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { jobId, answer, workflow } = params as {
        jobId: string;
        answer: string;
        workflow?: FlowdownCompileWorkflowRequest;
      };
      if (shareMemberWordsInTurn(callerContext.sessionId)) {
        return err(SHARE_MEMBER_IN_TURN.code, JOB_STILL_WAITING);
      }
      if (shareWakeWithoutOperatorWords(callerContext.sessionId)) {
        return err(SHARE_WAKE_TURN.code, JOB_WAITS_FOR_OPERATOR);
      }
      const transition = await withJobLock(jobId, async () => {
        const job = await getJob(jobId);
        if (!job) {
          return { error: "not_found" as const };
        }
        const pending = job.orchestrator?.pendingReview;
        if (!pending) {
          return { error: "not_pending" as const, job };
        }

        let verifiedWorkflow: FlowdownCompileWorkflow | undefined;
        if (!workflow) {
          const drift = inspectSealDrift(job);
          if (drift) {
            return { error: "flowdown_seal_drifted" as const, drift, job };
          }
        }
        if (workflow) {
          const currentWorkflow = job.team.config.workflow;
          if (
            currentWorkflow?.kind !== "flowdown-compile" ||
            !pending.emergentEvidence ||
            (currentWorkflow.operation ?? "compile") !== "compile" ||
            (workflow.operation ?? "compile") !== "compile" ||
            workflow.baseBuildId
          ) {
            return { error: "flowdown_workflow_refresh_invalid" as const };
          }
          const projects = listProjectsForEntity("job", jobId);
          if (projects.length !== 1) {
            return { error: "flowdown_workflow_refresh_project_invalid" as const };
          }
          const verification = await verifyFlowdownWorkflowRequest({
            workflow,
            workspaceDir,
            callerContext,
            projectId: projects[0].id,
            allowConsumedByJobId: jobId,
          });
          if (!verification.ok) {
            return {
              error: "flowdown_workflow_refresh_rejected" as const,
              detail: verification,
            };
          }
          if (
            !isSamePath(currentWorkflow.flowPath, verification.workflow.flowPath) ||
            (currentWorkflow.workspaceId ?? "") !== (verification.workflow.workspaceId ?? "") ||
            currentWorkflow.verification.complexity.mode !== verification.workflow.verification.complexity.mode
          ) {
            return { error: "flowdown_workflow_refresh_scope_changed" as const };
          }
          verifiedWorkflow = verification.workflow;
        }

        // Clear the block and arm a resume carrying the answer. The resume
        // prompt (built by buildJobResumePrompt / dispatched by the
        // orchestrator) surfaces needsResumeReason to the coordinator, so we
        // pack the answer there.
        const workflowRefreshReason = verifiedWorkflow
          ? `\nThe job's verified Flowdown workflow was refreshed to sourceHash ${verifiedWorkflow.verification.sourceHash}. ` +
            "Its compile-stage plan binding is unlocked. Update the existing plan.md to the current source hash and decision, " +
            "then retry the failed compiler task and resume its existing worker session. Do not create another job or repeat unaffected work."
          : "";
        const resumeReason =
          `Operator answered the pending-review question for this job. ` +
          `Apply this decision, resolve the dependency it unblocks, and continue the compile:\n\n` +
          `Question(s): ${pending.questions.join(" | ")}\n` +
          `Operator's answer: ${answer}${workflowRefreshReason}`;
        // The chat that answers is the chat that is now steering this job:
        // its later questions and callbacks belong here, not wherever the job
        // was first created (#525).
        const answeringSession = callerContext.sessionKey?.trim();
        if (answeringSession) {
          job.operatorSession = answeringSession;
        }
        job.orchestrator = {
          ...job.orchestrator,
          pendingReview: undefined,
          needsResume: true,
          needsResumeReason: resumeReason,
          needsResumeSince: new Date().toISOString(),
          resumeAttempts: 0,
          operatorAlertedAt: undefined,
          bailedOutAt: undefined,
        };
        if (job.status !== "active") {
          job.status = "active";
        }
        if (verifiedWorkflow) {
          const replacement = await replaceFlowdownJobWorkflow({
            job,
            workflow: verifiedWorkflow,
            mode: "refresh-active-stage",
            allowReactivate: true,
          });
          if (!replacement.ok) {
            return {
              error: "flowdown_workflow_refresh_persistence_failed" as const,
              detail: replacement,
            };
          }
        } else {
          job.updatedAt = new Date().toISOString();
          await saveJob(job, { allowReactivate: true });
        }
        return { resumeReason, verifiedWorkflow };
      });
      if ("error" in transition) {
        if (transition.error === "not_found") {
          return err("not_found", `Job ${jobId} not found.`);
        }
        if (transition.error === "not_pending") {
          // Saying only "not pending" sent the last caller round a loop: it
          // went to job_run, which said "not terminal", and pointed it back
          // here. Name the run's actual state and the one call that works.
          const j = transition.job;
          const live = j.team.config.workflow?.kind === "flowdown-compile";
          return err("not_pending", `Job ${jobId} is not awaiting operator input.`, {
            jobStatus: j.status,
            sealedWorkflow: live ? "flowdown-compile" : null,
            nextAction: live
              ? `job_run({ jobId: "${jobId}", resumeRunId: "<the live run>", workflow: <re-sealed workflow>, supersedeActiveStage: true })`
              : null,
          });
        }
        if (transition.error === "flowdown_seal_drifted") {
          const { drift, job: j } = transition;
          const sealed =
            j.team.config.workflow?.kind === "flowdown-compile" ? j.team.config.workflow.verification : null;
          return err(
            "flowdown_seal_drifted",
            "FLOW.md or REVIEW.md has changed since this job was sealed, so an answer alone would resume the coordinator against a stale seal and lock its plan. Re-run flowdown_check_capabilities and attach the fresh workflow to this same call.",
            {
              sealedSourceHash: sealed?.sourceHash ?? null,
              currentSourceHash: drift.sourceHash,
              sealedReviewHash: sealed?.reviewHash ?? null,
              currentReviewHash: drift.reviewHash,
              nextAction: `job_provide_input({ jobId: "${jobId}", answer: "<the same decision>", workflow: <fresh workflow from flowdown_check_capabilities> })`,
            },
          );
        }
        if (transition.error === "flowdown_workflow_refresh_project_invalid") {
          return err(
            transition.error,
            "The Flowdown job must belong to exactly one Project before its sealed workflow can be refreshed.",
          );
        }
        if (transition.error === "flowdown_workflow_refresh_rejected") {
          return err(transition.detail.error, transition.detail.message);
        }
        if (transition.error === "flowdown_workflow_refresh_scope_changed") {
          return err(
            transition.error,
            "The amended Flowdown workflow changed path, Workspace or compile complexity. Start a newly sealed compile job for that structural change.",
          );
        }
        if (transition.error === "flowdown_workflow_refresh_persistence_failed") {
          return err(transition.detail.error, transition.detail.message);
        }
        return err(
          "flowdown_workflow_refresh_invalid",
          "A pending Flowdown compile can refresh only its own pre-acceptance operation compile workflow after verified emergent input.",
        );
      }
      log.info({ evt: "job-input-provided", job: jobId, chars: answer.length }, "job input provided");

      return ok({
        jobId,
        state: "resuming",
        workflowUpdated: Boolean(transition.verifiedWorkflow),
        sourceHash: transition.verifiedWorkflow?.verification.sourceHash ?? null,
        message: transition.verifiedWorkflow
          ? "Answer and refreshed Flowdown seal recorded; the original coordinator will update its plan and resume the existing compiler task."
          : "Answer recorded; the coordinator will resume and apply it on the next orchestrator tick.",
      });
    },
  };
}

function ok(data: Record<string, unknown>) {
  return { content: [{ type: "text", text: JSON.stringify({ status: "ok", ...data }, null, 2) }] };
}
function err(code: string, message: string, state?: Record<string, unknown>) {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({ status: "error", error: code, message, ...state }),
      },
    ],
  };
}

async function verifyFlowdownEmergentInputEvidence(params: {
  job: Job;
  caller: JobRequestInputCaller;
  value: unknown;
}): Promise<
  | { ok: true; evidence: FlowdownEmergentInputEvidence }
  | {
      ok: false;
      error:
        | "flowdown_coordinator_required"
        | "flowdown_emergent_evidence_required"
        | "flowdown_emergent_evidence_invalid";
    }
> {
  const callerSessionKey = params.caller.sessionKey?.trim();
  const callerAgentId = params.caller.agentId?.trim();
  if (
    params.job.status !== "active" ||
    !callerSessionKey ||
    (callerAgentId && callerAgentId !== params.job.team.coordinator.agentId)
  ) {
    return { ok: false, error: "flowdown_coordinator_required" };
  }

  const runs = await listRuns(params.job.id);
  const activeRun = runs.find((run) => run.status === "active" && run.coordinatorSessionKey === callerSessionKey);
  if (!activeRun) {
    return { ok: false, error: "flowdown_coordinator_required" };
  }

  if (!params.value || typeof params.value !== "object" || Array.isArray(params.value)) {
    return { ok: false, error: "flowdown_emergent_evidence_required" };
  }
  const record = params.value as Record<string, unknown>;
  const activityId = typeof record.activityId === "string" ? record.activityId.trim() : "";
  if (!activityId) {
    return { ok: false, error: "flowdown_emergent_evidence_required" };
  }

  const [activities, tasks] = await Promise.all([listActivities(params.job.id), listTasks(params.job.id)]);
  const activity = activities.find((entry) => entry.id === activityId);
  const task = activity ? tasks.find((entry) => entry.id === activity.taskId) : undefined;
  const verifiedAt = Date.parse(params.job.team.config.workflow?.verification.verifiedAt ?? "");
  const activityAt = Date.parse(activity?.timestamp ?? "");
  if (
    !activity ||
    activity.kind !== "log" ||
    activity.sessionKey !== callerSessionKey ||
    (callerAgentId && activity.agent !== callerAgentId) ||
    !activity.message?.trim() ||
    !task ||
    task.runId !== activeRun.id ||
    !Number.isFinite(verifiedAt) ||
    !Number.isFinite(activityAt) ||
    activityAt < verifiedAt
  ) {
    return { ok: false, error: "flowdown_emergent_evidence_invalid" };
  }

  return {
    ok: true,
    evidence: {
      activityId: activity.id,
      runId: activeRun.id,
      taskId: task.id,
      recordedAt: activity.timestamp,
    },
  };
}
