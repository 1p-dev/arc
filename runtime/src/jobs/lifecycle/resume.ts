import { randomUUID } from "node:crypto";
import { liftSessionHalt } from "../../gateway/session-lifecycle-state.js";
import { clearTerminalNotifications } from "../model/safety.js";
import { withdrawJobInboxEntrySafely } from "../orchestrator/job-inbox-entry.js";
import { reviveCancelledJobWork } from "../orchestrator/job-revive.js";
import { getJob, saveJob } from "../store/jobs.js";
import { listMessages, saveMessages } from "../store/mailbox.js";
import { tellRevivedWorker } from "./worker-resume-notice.js";

/**
 * Re-arming a job for its coordinator, owned once.
 *
 * The `job_resume` agent tool and the `job.resume` runtime method behind
 * Resume on the job page are the same operation asked for by two callers. The
 * rules that make it safe -- refuse a pending review, revive cancelled work
 * before re-arming, and reset the resume budget only for a caller that is not
 * the job itself -- are each a bug that was fixed once (#525, #632, and the
 * mai shakedown of 2026-08-16), so they live in one place where a second
 * caller cannot miss them.
 */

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

export type ResumeJobInput = {
  jobId: string;
  reason: string;
  /**
   * The chat asking for the resume. A resume is an operator picking the job
   * back up, so from here on this is the chat the job talks to -- its later
   * questions and callbacks follow the current objective rather than the one
   * the job was created under (#525). Absent for callers with no chat behind
   * them; the orchestrator's own timer resume never comes through here, and
   * neither does the operator's click on the job page.
   */
  callerSessionKey?: string;
  dispatchResume?: ResumeDispatcher;
  /** Tell one revived worker its stop is over; answers whether it was told. The real writer unless a test stands in. */
  tellWorker?: typeof tellRevivedWorker;
};

export type ResumeJobFailure = {
  status: "error";
  error: "not_found" | "pending_review";
  message: string;
};

export type ResumeJobSuccess = {
  status: "ok";
  resumed: true;
  jobId: string;
  needsResume: true;
  jobStatus: string;
  cleared: {
    bailedOutAt: string | null;
    needsOperatorAt: string | null;
    needsOperatorReason: string | null;
    operatorAlertedAt: string | null;
  };
  reason: string;
  /**
   * true = a coordinator turn went out now; false = the 30s tick will pick it
   * up; null = this caller wired no dispatcher.
   */
  dispatchedNow: boolean | null;
  revived?: {
    /**
     * The status the job was actually in. Cancelled work can sit under an
     * active job, so this is not always "cancelled".
     */
    fromStatus: string;
    runs: number;
    tasks: number;
    workers: number;
    activeRunId: string | null;
    workerSessionKeys: string[];
    /**
     * The revived workers that could not be told their stop is over
     * (`worker-resume-notice.ts`): one that has never run has no transcript.
     * Absent when every one was told.
     */
    workersNotTold?: string[];
  };
};

export type ResumeJobOutcome = ResumeJobFailure | ResumeJobSuccess;

export async function rearmJobForResume(input: ResumeJobInput): Promise<ResumeJobOutcome> {
  const { jobId, reason, callerSessionKey, dispatchResume } = input;
  const job = await getJob(jobId);
  if (!job) {
    return { status: "error", error: "not_found", message: `Job ${jobId} not found.` };
  }
  // The one thing resume must not paper over. A pending review is a live
  // question waiting on a person, not a paused job: clearing it here would
  // resume the coordinator into the same blocked decision and lose the
  // operator's answer path.
  if (job.orchestrator?.pendingReview) {
    return {
      status: "error",
      error: "pending_review",
      message: `Job ${jobId} is awaiting operator input. Use job_provide_input(jobId, answer) to clear pendingReview and resume with the decision.`,
    };
  }
  // Every job status is resumable. Cancellation flips statuses and stops
  // workers cooperatively; it deletes no run, task, session, transcript or
  // workspace, so there is no janky state to protect the operator from --
  // only work they asked to pick back up. The coordinator is an agent and
  // can reconcile a half-finished board far better than a blanket refusal
  // that discarded its entire context and made the operator start over.
  // Who is asking. A job's own coordinator and workers run in sessions keyed
  // `agent:<id>:subagent:job-<jobId>-…` (`makeCoordinationSessionKey`), so a
  // caller carrying this job's id in that position IS the job resuming
  // itself. Everything else -- an operator chat, the UI with no session key,
  // another agent -- is an outside resume and keeps the original behaviour.
  //
  // This matters because the resume budget and the bail-out gate exist to
  // stop a job that cannot make progress from waking forever, and until now
  // `job_resume` reset both for ANY caller. The coordinator's own skill tells
  // it to call this tool to clear an attention flag, so each pass through the
  // loop refilled the budget it had just spent: one prod job dispatched ten
  // resumes in 27 minutes with the attempt counter reading 1,1,1,3,3,1,2,1,2,1
  // and never reached a cap of three (#632). The gate at orchestrator.ts:1016
  // is written against a manual operator reset; an agent was never meant to
  // be able to clear it.
  const callerIsThisJobsAgent = Boolean(callerSessionKey && callerSessionKey.includes(`:subagent:job-${jobId}`));
  const now = new Date().toISOString();
  // Revive whenever there is cancelled work, not only when the JOB itself
  // carries the cancelled status. A job can sit `active` over a board whose
  // run and tasks are cancelled -- cancellation writes runs and tasks before
  // the job record, and any later write that reactivates the job leaves
  // exactly that shape. Keying the revival off job.status alone skipped it
  // there, so resume re-armed a job whose every task stayed cancelled and
  // the coordinator had nothing to claim (shakedown, mai, 2026-08-16).
  //
  // reviveCancelledJobWork is a no-op when nothing is cancelled, so this is
  // safe on an ordinary re-arm: it reports null and the response is
  // unchanged.
  const revivedWork = await reviveCancelledJobWork({ jobId, reason });
  // A hard `worker_cancel` halts the worker it stops, and a halt stands until
  // it is lifted. Reviving the worker reverses the cancellation, so it lifts
  // that halt too: otherwise the session read `halted` beside a ledger row
  // that said `running`, until its own manager happened to message it. Best
  // effort: a lift that fails leaves the mark, and the coordinator's steer
  // still lifts it.
  for (const sessionKey of revivedWork.workerSessionKeys) {
    await liftSessionHalt({ sessionKey, from: { jobResume: true } }).catch(() => false);
  }
  // The stores now say "go" and each worker's transcript still ends on its
  // stop, so each is told the stop is over, by an entry written the way the
  // stop was. Written here, before the coordinator is dispatched, so it is in
  // the transcript ahead of the coordinator's message. Best effort, and the
  // coordinator is told which workers it did not reach.
  const resumedBy = callerSessionKey?.trim() || undefined;
  const tellWorker = input.tellWorker ?? tellRevivedWorker;
  const told = await Promise.all(
    revivedWork.workerSessionKeys.map((workerSessionKey) =>
      tellWorker({ workerSessionKey, jobId, reason, resumedAt: now, ...(resumedBy ? { resumedBy } : {}) }).catch(
        () => false,
      ),
    ),
  );
  const workersNotTold = revivedWork.workerSessionKeys.filter((_, index) => !told[index]);
  const revived =
    revivedWork.runsRevived > 0 || revivedWork.tasksRevived > 0 || revivedWork.workersRevived > 0 ? revivedWork : null;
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
    // The attention flag clears either way: a coordinator told to clear it
    // and get back to work still can.
    operatorAlertedAt: undefined,
    operatorBubbleAt: undefined,
    needsOperatorAt: undefined,
    needsOperatorReason: undefined,
    dirtyTerminalWarnedAt: undefined,
    // The budget and the bail-out are the operator's to reset, and only the
    // operator's. A job resuming itself keeps whatever it has spent.
    ...(callerIsThisJobsAgent ? {} : { resumeAttempts: 0, bailedOutAt: undefined }),
  };
  const resumingSession = resumedBy;
  // "The chat the job talks to" (#525) means a person's chat. Pointing it at
  // the job's own coordinator would send the job's questions to the agent
  // that is asking them.
  if (resumingSession && !callerIsThisJobsAgent) {
    job.operatorSession = resumingSession;
  }
  const priorStatus = job.status;
  job.status = "active";
  job.updatedAt = now;
  await saveJob(job, { allowReactivate: true });

  const messages = await listMessages(jobId);
  // Tell the coordinator what it is walking back into. A revived board has
  // tasks it may believe it already stopped, and workers that were stopped:
  // each has been told its stop is over, and none has been told what to do.
  const revivalNote = revived
    ? `\n\nThis job was cancelled and has now been revived: ${revived.runsRevived} run(s), ` +
      `${revived.tasksRevived} task(s) and ${revived.workersRevived} worker(s) are live again. ` +
      "Re-read job_status and worker_list before dispatching: revived tasks are pending again, " +
      "and any revived worker was told to stop. Each now has a notice in its own chat that the stop is over and " +
      "that its task tools work again" +
      (workersNotTold.length > 0 ? `, except ${workersNotTold.join(", ")}, where it could not be written` : "") +
      ". Nothing has started any of them: message a worker to bring it back to work rather than assuming it is mid-task." +
      (workersNotTold.length > 0
        ? " Look at a worker without the notice before you steer it: one that never ran has no stop in its chat " +
          "and starts as usual, and one that had run still ends on its stop, so give its task to a fresh worker."
        : "")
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
  await withdrawJobInboxEntrySafely(jobId, "job_resumed");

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

  return {
    status: "ok",
    resumed: true,
    jobId,
    needsResume: true,
    jobStatus: job.status,
    cleared,
    reason,
    dispatchedNow: dispatched,
    ...(revived
      ? {
          revived: {
            fromStatus: priorStatus,
            runs: revived.runsRevived,
            tasks: revived.tasksRevived,
            workers: revived.workersRevived,
            activeRunId: revived.activeRunId ?? null,
            workerSessionKeys: revived.workerSessionKeys,
            ...(workersNotTold.length > 0 ? { workersNotTold } : {}),
          },
        }
      : {}),
  };
}
