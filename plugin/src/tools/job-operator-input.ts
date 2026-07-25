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
// See planning/coordinator-stability/README.md for the incident that motivated
// this (compiles parking invisibly on contact-list:team / contact-list:finance).

import { randomUUID } from "node:crypto";

import { withJobLock } from "../job-mutex.js";
import { getJob, saveJob } from "../registry.js";
import { getTaggedLogger } from "../log.js";

const log = getTaggedLogger("job-operator-input");

type SubagentRunFn = (params: {
  sessionKey: string;
  message: string;
  deliver: boolean;
  idempotencyKey?: string;
}) => Promise<{ runId?: string }>;

// Operator-facing notification (the `[[e:*]]` marker family) -- this is the
// coordinator asking the human a question, not an LLM-to-LLM signal.
const REQUEST_MARKER = "[[e:job-needs-input]]";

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
  },
} as const;

export function createJobRequestInputTool(subagentRun?: SubagentRunFn) {
  return {
    name: "job_request_input",
    label: "Request Operator Input",
    description:
      "Escalate a job to the operator when you (a background coordinator) hit a decision only they can make. " +
      "Records a durable pending-review state (the orchestrator then leaves the job alone -- no auto-complete, " +
      "no reap, no blind resume) and reports the exact blocker + choices back to the thread that created the job. " +
      "Use ONLY for genuine operator-only decisions you cannot resolve with your own tools or a safe default. " +
      "After calling this, stop -- you will be resumed with the operator's answer.",
    parameters: JobRequestInputInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { jobId, summary, questions } = params as {
        jobId: string;
        summary: string;
        questions: string[];
      };
      const qs = Array.isArray(questions) ? questions.filter((q) => typeof q === "string" && q.trim()) : [];
      if (qs.length === 0) {
        return err("missing_questions", "Provide at least one specific operator question with concrete choices.");
      }

      const transition = await withJobLock(jobId, async () => {
        const job = await getJob(jobId);
        if (!job) return { error: "not_found" as const };

        const callingSession = job.createdBySession || undefined;
        job.orchestrator = {
          ...job.orchestrator,
          pendingReview: {
            summary,
            questions: qs,
            requestedAt: new Date().toISOString(),
            callingSession,
          },
          // Clear any in-flight resume bookkeeping so the orchestrator doesn't
          // fight the pending-review state.
          needsResume: false,
          needsResumeReason: undefined,
          needsResumeSince: undefined,
        };
        job.updatedAt = new Date().toISOString();
        await saveJob(job);
        return { job, callingSession };
      });
      if ("error" in transition) {
        return err("not_found", `Job ${jobId} not found.`);
      }
      const { job, callingSession } = transition;
      log.info(
        { evt: "job-pending-review", job: jobId, calling: callingSession ?? "(none)" },
        summary,
      );

      // Deliver the report to the calling thread. Best-effort: the durable
      // pendingReview state is the source of truth even if delivery fails.
      if (subagentRun && callingSession) {
        const body =
          `${REQUEST_MARKER} {"jobId":"${jobId}"}\n\n` +
          `**Job "${job.title}" needs your input before it can finish.**\n\n` +
          `${summary}\n\n` +
          qs.map((q, i) => `${i + 1}. ${q}`).join("\n") +
          `\n\nReply with your decision. To unblock the job, call ` +
          `job_provide_input(jobId: "${jobId}", answer: "<the operator's decision>").`;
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
  },
} as const;

export function createJobProvideInputTool(subagentRun?: SubagentRunFn) {
  return {
    name: "job_provide_input",
    label: "Provide Operator Input",
    description:
      "Deliver the operator's answer to a job that is in pending-review (it asked a question via job_request_input). " +
      "Records the answer, clears the pending-review block, and resumes the coordinator carrying the decision so it " +
      "can resolve the dependency and finish the job.",
    parameters: JobProvideInputInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { jobId, answer } = params as { jobId: string; answer: string };
      const transition = await withJobLock(jobId, async () => {
        const job = await getJob(jobId);
        if (!job) return { error: "not_found" as const };
        const pending = job.orchestrator?.pendingReview;
        if (!pending) return { error: "not_pending" as const };

        // Clear the block and arm a resume carrying the answer. The resume
        // prompt (built by buildJobResumePrompt / dispatched by the
        // orchestrator) surfaces needsResumeReason to the coordinator, so we
        // pack the answer there.
        const resumeReason =
          `Operator answered the pending-review question for this job. ` +
          `Apply this decision, resolve the dependency it unblocks, and continue the compile:\n\n` +
          `Question(s): ${pending.questions.join(" | ")}\n` +
          `Operator's answer: ${answer}`;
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
        if (job.status !== "active") job.status = "active";
        job.updatedAt = new Date().toISOString();
        await saveJob(job);
        return { resumeReason };
      });
      if ("error" in transition) {
        return transition.error === "not_found"
          ? err("not_found", `Job ${jobId} not found.`)
          : err("not_pending", `Job ${jobId} is not awaiting operator input.`);
      }
      log.info({ evt: "job-input-provided", job: jobId }, answer.slice(0, 200));

      return ok({
        jobId,
        state: "resuming",
        message: "Answer recorded; the coordinator will resume and apply it on the next orchestrator tick.",
      });
    },
  };
}

function ok(data: Record<string, unknown>) {
  return { content: [{ type: "text", text: JSON.stringify({ status: "ok", ...data }, null, 2) }] };
}
function err(code: string, message: string) {
  return { content: [{ type: "text", text: JSON.stringify({ status: "error", error: code, message }) }] };
}
