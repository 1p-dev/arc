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

/**
 * Dispatch the coordinator turn now instead of waiting for the orchestrator's
 * 30s tick. Returns whether a turn actually went out.
 *
 * Deliberately the SAME funnel the timer uses (`resumeJob`), not a direct
 * message to the coordinator: that is where the per-job resume cap, the load
 * governor, the provider-capacity hold, workspace setup and the resume prompt
 * live. A hand-rolled wake would skip all of them.
 */
export type ResumeDispatcher = (jobId: string) => Promise<boolean>;

export function createJobResumeTool(
  dispatchResume?: ResumeDispatcher,
  /**
   * The chat asking for the resume. A resume is an operator picking the job
   * back up, so from here on this is the chat the job talks to -- its later
   * questions and callbacks follow the current objective rather than the one
   * the job was created under (#525). Absent for callers with no chat behind
   * them; the orchestrator's own timer resume never comes through this tool.
   */
  callerSessionKey?: string,
) {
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
      const resumingSession = callerSessionKey?.trim();
      if (resumingSession) {
        job.operatorSession = resumingSession;
      }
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

      // Arming `needsResume` alone leaves the coordinator idle until the
      // orchestrator's next 30s tick, which reads as a job that was told to
      // resume and then did nothing for half a minute. Dispatch now through the
      // same funnel the timer uses. resumeJob stamps `lastResumedAt`, and the
      // tick's cooldown keys off that, so the timer will not double-fire.
      //
      // Best-effort by design: the job is already armed, so a failure here
      // costs latency rather than the resume itself.
      let dispatched: boolean | null = null;
      if (dispatchResume) {
        try {
          dispatched = await dispatchResume(jobId);
        } catch {
          dispatched = false;
        }
      }

      return json({
        status: "ok",
        resumed: true,
        jobId,
        needsResume: true,
        jobStatus: job.status,
        cleared,
        reason,
        // true = a coordinator turn went out now; false = the 30s tick will
        // pick it up; null = this caller wired no dispatcher.
        dispatchedNow: dispatched,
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
