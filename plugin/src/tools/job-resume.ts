import { randomUUID } from "node:crypto";

import {
  getJob,
  listMessages,
  saveJob,
  saveMessages,
} from "../registry.js";
import { clearTerminalNotifications } from "../job-safety.js";
import { reviveCancelledJobWork } from "../job-revive.js";

const JobResumeInput = {
  type: "object",
  required: ["jobId", "reason"],
  properties: {
    jobId: { type: "string" },
    reason: { type: "string", description: "Why the job should resume." },
  },
} as const;

export function createJobResumeTool() {
  return {
    name: "job_resume",
    label: "Resume Job",
    description:
      "Re-arm a job for coordinator resume: clears bailed-out/needs-operator attention flags, sets needsResume, and reactivates the job. " +
      "Works on any job, including a cancelled one -- cancelling pauses work, it does not destroy it, so resuming brings back the " +
      "cancelled runs, tasks and workers with their sessions and workspace intact. " +
      "A job awaiting operator input is the one exception: answer it with job_provide_input instead.",
    parameters: JobResumeInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { jobId, reason } = params as { jobId: string; reason: string };
      const job = await getJob(jobId);
      if (!job) return json({ status: "error", error: "not_found", message: `Job ${jobId} not found.` });
      // The one thing resume must not paper over. A pending review is a live
      // question waiting on a person, not a paused job: clearing it here would
      // resume the coordinator into the same blocked decision and lose the
      // operator's answer path.
      if (job.orchestrator?.pendingReview) {
        return json({
          status: "error",
          error: "pending_review",
          message:
            `Job ${jobId} is awaiting operator input. Use job_provide_input(jobId, answer) to clear pendingReview and resume with the decision.`,
        });
      }
      // Every job status is resumable. Cancellation flips statuses and stops
      // workers cooperatively; it deletes no run, task, session, transcript or
      // workspace, so there is no janky state to protect the operator from --
      // only work they asked to pick back up. The coordinator is an agent and
      // can reconcile a half-finished board far better than a blanket refusal
      // that discarded its entire context and made the operator start over.
      const now = new Date().toISOString();
      // Revive whenever there is cancelled work, not only when the JOB itself
      // carries the cancelled status. A job can sit `active` over a board whose
      // run and tasks are cancelled -- job_cancel writes runs and tasks before
      // the job record, and any later write that reactivates the job leaves
      // exactly that shape. Keying the revival off job.status alone skipped it
      // there, so resume re-armed a job whose every task stayed cancelled and
      // the coordinator had nothing to claim (shakedown, mai, 2026-08-16).
      //
      // reviveCancelledJobWork is a no-op when nothing is cancelled, so this is
      // safe on an ordinary re-arm: it reports null and the response is
      // unchanged.
      const revivedWork = await reviveCancelledJobWork({ jobId, reason });
      const revived =
        revivedWork.runsRevived > 0 ||
        revivedWork.tasksRevived > 0 ||
        revivedWork.workersRevived > 0
          ? revivedWork
          : null;
      const cleared = {
        bailedOutAt: job.orchestrator?.bailedOutAt ?? null,
        needsOperatorAt: job.orchestrator?.needsOperatorAt ?? null,
        needsOperatorReason: job.orchestrator?.needsOperatorReason ?? null,
        operatorAlertedAt: job.orchestrator?.operatorAlertedAt ?? null,
      };
      job.orchestrator = {
        // A resumed job starts a fresh lifecycle, so the previous terminal
        // state's notification stamps must not suppress the next callback.
        ...clearTerminalNotifications(job.orchestrator),
        needsResume: true,
        needsResumeReason: reason,
        needsResumeSince: now,
        resumeAttempts: 0,
        bailedOutAt: undefined,
        operatorAlertedAt: undefined,
        operatorBubbleAt: undefined,
        needsOperatorAt: undefined,
        needsOperatorReason: undefined,
      };
      const priorStatus = job.status;
      job.status = "active";
      job.updatedAt = now;
      await saveJob(job);

      const messages = await listMessages(jobId);
      // Tell the coordinator what it is walking back into. A revived board has
      // tasks it may believe it already stopped, and workers whose last
      // instruction was "stop work now" from the cancellation.
      const revivalNote = revived
        ? `\n\nThis job was cancelled and has now been revived: ${revived.runsRevived} run(s), ` +
          `${revived.tasksRevived} task(s) and ${revived.workersRevived} worker(s) are live again. ` +
          "Re-read job_status and worker_list before dispatching: revived tasks are pending again, " +
          "and any revived worker was told to stop, so steer it back to work rather than assuming it is mid-task."
        : "";
      messages.push({
        id: randomUUID(),
        jobId,
        fromAgentId: "orchestrator",
        toAgentId: job.team.coordinator.agentId,
        inputNeeded: false,
        subject: `Resume job: ${job.title}`,
        body: `Job "${job.title}" has been re-armed for coordinator resume.\n\nReason: ${reason}${revivalNote}`,
        sentAt: now,
        readBy: [],
      });
      await saveMessages(jobId, messages);

      return json({
        status: "ok",
        resumed: true,
        jobId,
        needsResume: true,
        jobStatus: job.status,
        cleared,
        reason,
        ...(revived
          ? {
              revived: {
                // The status the job was actually in. Cancelled work can sit
                // under an active job, so this is not always "cancelled".
                fromStatus: priorStatus,
                runs: revived.runsRevived,
                tasks: revived.tasksRevived,
                workers: revived.workersRevived,
                activeRunId: revived.activeRunId ?? null,
                workerSessionKeys: revived.workerSessionKeys,
              },
            }
          : {}),
      });
    },
  };
}

function json(data: unknown) {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}
