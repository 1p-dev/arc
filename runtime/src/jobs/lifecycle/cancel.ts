import { randomUUID } from "node:crypto";
import { jobCallbackTurnOrigin, noticeOriginFor } from "../../agents/turn-origin.js";
import { type InputProvenance, runtimeNoticeInputProvenance } from "../../sessions/input-provenance.js";
import { terminationStateFromStops, type TerminationState } from "../model/termination-state.js";
import {
  queueJobCancellationTurn,
  type JobCancellationTurnResult,
  type SessionInputDeliver,
} from "../orchestrator/completion-turn.js";
import { withdrawJobInboxEntrySafely } from "../orchestrator/job-inbox-entry.js";
import { appendActivity, buildActivity } from "../store/activities.js";
import { readJobOwnerAuthorityWithheldIfStoreOpen } from "../store/job-owner-authority.js";
import { getJob, saveJob } from "../store/jobs.js";
import { listMessages, saveMessages } from "../store/mailbox.js";
import { listRuns, saveRuns } from "../store/runs.js";
import { listTasks, saveTasks } from "../store/tasks.js";
import { listWorkerRuns, markWorkerTerminal } from "../store/worker-ledger.js";

/**
 * Starting a job cancellation, owned once.
 *
 * Two surfaces ask for the same thing: the `job_cancel` agent tool and the
 * `job.cancel` runtime method behind Stop on the job page. They had to be one
 * function -- a cancellation that writes the board but forgets the worker
 * ledger, or stops the workers but not the coordinator, is the exact failure
 * this sequence was built to prevent (#461, #637), and a second copy is where
 * that regression comes back.
 *
 * The caller supplies the delivery surfaces it has. Everything else -- the
 * order of the durable writes, what counts as a delivered stop, what the
 * response may claim -- lives here.
 */

/**
 * Why a target was never signalled when the caller wired no way to signal it.
 *
 * Callers that pass neither `cancellationDeliver` nor `subagentRun` still
 * cancel the store, but cannot tell anyone. Recording that per target is what
 * stops `termination` reporting a delivery that never happened (#461).
 */
const NO_DELIVERY_SURFACE = "no stop signal sent: this caller wired no delivery surface";

export type JobCancelSubagentRun = (params: {
  sessionKey: string;
  message: string;
  deliver: boolean;
  idempotencyKey?: string;
  inputProvenance?: InputProvenance;
}) => Promise<{ runId: string }>;

export type JobCancelStopMessage = {
  workerSessionKey: string;
  runId?: string;
  status?: string;
  error?: string;
};

export type JobCancelCoordinatorStop = {
  sessionKey: string;
  status?: string;
  error?: string;
};

export type JobCancelStateWarning = {
  step: string;
  target?: string;
  error: string;
};

export type CancelJobInput = {
  jobId: string;
  reason: string;
  /** The session asking for the cancellation, when there is one. */
  callerSessionKey?: string;
  /**
   * How the caller is named to the agents being stopped, for a surface where a
   * session key is not the truthful answer.
   *
   * `job_cancel` the tool has a real session and names it. `job.cancel` behind
   * Stop on the job page has none -- the job page is not a chat -- and passed
   * nothing, so the one cancellation that is unambiguously a person's arrived
   * at the worker as "cancelled by unknown session".
   *
   * Deliberately NOT `callerSessionKey` carrying a made-up value: that field is
   * written into the cancellation activity's `sessionKey`, which the operator
   * inbox deep-links from, so a label that is not a session key must not be
   * smuggled through it.
   */
  callerLabel?: string;
  subagentRun?: JobCancelSubagentRun;
  cancellationDeliver?: SessionInputDeliver;
};

export type CancelJobFailure = {
  status: "error";
  error: "reason_required" | "not_found" | "invalid_status";
  message: string;
};

export type CancelJobSuccess = {
  status: "ok";
  /**
   * What this call did, not what became true. Cancellation was designed to
   * START (operator ruling, 2026-08-19): it writes the store and asks the
   * running agents to stop, then returns without waiting for them.
   */
  cancellation: "requested";
  jobId: string;
  runsCancelled: number;
  tasksCancelled: number;
  workersCancelled: number;
  /** Not "did they die" -- "did the stop reach them" (#390). */
  termination: TerminationState;
  cancellationTurn: JobCancellationTurnResult;
  stopMessages: JobCancelStopMessage[];
  coordinatorsStopped: number;
  coordinatorStops: JobCancelCoordinatorStop[];
  stateWarnings?: JobCancelStateWarning[];
};

export type CancelJobOutcome = CancelJobFailure | CancelJobSuccess;

export async function cancelJob(input: CancelJobInput): Promise<CancelJobOutcome> {
  const { jobId, callerSessionKey, callerLabel, subagentRun, cancellationDeliver } = input;
  const reason = input.reason;
  // `reason` is schema-required on the tool and is dereferenced below, but the
  // schema is not enforced on every path that reaches here. A missing one used
  // to throw on `reason.slice` PART-WAY THROUGH the cancellation, after runs and
  // tasks were already written -- leaving the board cancelled, the worker
  // ledger untouched and no stop delivered. Refuse before anything is written,
  // and say which field is missing.
  if (typeof reason !== "string" || !reason.trim()) {
    return {
      status: "error",
      error: "reason_required",
      message: "`reason` is required -- a short note saying why the job is being cancelled. Nothing was cancelled.",
    };
  }
  const job = await getJob(jobId);
  if (!job) {
    return { status: "error", error: "not_found", message: `Job ${jobId} not found.` };
  }
  if (job.status !== "active") {
    return {
      status: "error",
      error: "invalid_status",
      message: `Job is ${job.status}; only active jobs can be cancelled.`,
    };
  }

  const now = new Date().toISOString();
  const runs = await listRuns(jobId);
  const tasks = await listTasks(jobId);
  const activeRunIds = new Set<string>();
  for (const run of runs) {
    if (run.status === "planned" || run.status === "pending" || run.status === "active") {
      run.status = "cancelled";
      run.summary = `Cancelled: ${reason}`;
      activeRunIds.add(run.id);
    }
  }

  const cancelledTaskIds: string[] = [];
  for (const task of tasks) {
    if (
      task.status === "pending" ||
      task.status === "planning" ||
      task.status === "approved" ||
      task.status === "claimed"
    ) {
      task.status = "cancelled";
      task.completedAt = now;
      task.result = `Cancelled: ${reason}`;
      cancelledTaskIds.push(task.id);
    }
  }

  // The durable state -- runs, tasks, the job row and the worker ledger --
  // is written as one contiguous block, BEFORE any delivery. Cancellation
  // cannot be a database transaction (the stops are messages to other
  // sessions, which can fail on their own), but the part that IS durable
  // must never be left half-applied: a throw after the board was cancelled
  // and before the ledger was closed reads as "the workers are still
  // running", which is exactly the state a failed cancel produced.
  //
  // Anything below that is per-item and fallible -- an audit line, one
  // ledger row, one stop -- records its failure and lets the rest proceed.
  // A cancellation that reaches nine workers out of ten and says so beats
  // one that abandons the sequence on the first bad row.
  const workers = listWorkerRuns({ jobId, includeTerminal: false, limit: 500 });
  await saveRuns(jobId, runs);
  await saveTasks(jobId, tasks);

  const stateWarnings: JobCancelStateWarning[] = [];
  for (const worker of workers) {
    try {
      markWorkerTerminal({
        workerSessionKey: worker.workerSessionKey,
        status: "cancelled",
        error: reason.slice(0, 500),
      });
    } catch (err) {
      stateWarnings.push({
        step: "worker_ledger",
        target: worker.workerSessionKey,
        error: (err as Error)?.message ?? String(err),
      });
    }
  }

  job.status = "cancelled";
  job.orchestrator = {
    ...job.orchestrator,
    needsResume: false,
    needsResumeReason: undefined,
    needsResumeSince: undefined,
    bailedOutAt: undefined,
    needsOperatorAt: undefined,
    needsOperatorReason: undefined,
    dirtyTerminalWarnedAt: undefined,
    operatorAlertedAt: undefined,
    operatorBubbleAt: undefined,
    pendingReview: undefined,
    cancellationReason: reason,
  };
  job.updatedAt = now;
  await saveJob(job);

  for (const taskId of cancelledTaskIds) {
    try {
      await appendActivity(
        jobId,
        buildActivity(jobId, taskId, "cancelled", "orchestrator", reason.slice(0, 120), callerSessionKey),
      );
    } catch (err) {
      stateWarnings.push({
        step: "activity",
        target: taskId,
        error: (err as Error)?.message ?? String(err),
      });
    }
  }

  // Who the worker is told stopped it. A label from the caller wins, because
  // the surface that has one has one precisely BECAUSE it has no session key.
  // Absent both, "unknown session" stays: it is honest about a caller that
  // identified itself with nothing.
  const cancelledBy = callerLabel?.trim() || (callerSessionKey ?? "unknown session");
  let ownerAuthorityWithheld = job.ownerAuthorityWithheld === true;
  if (!ownerAuthorityWithheld) {
    try {
      ownerAuthorityWithheld = readJobOwnerAuthorityWithheldIfStoreOpen(jobId);
    } catch {
      ownerAuthorityWithheld = true;
    }
  }

  const stopMessages: JobCancelStopMessage[] = [];
  for (const worker of workers) {
    const stopText = [
      `Job ${jobId} has been cancelled by ${cancelledBy}.`,
      `Reason: ${reason}`,
      "Stop work now. Do not call task_complete, task_fail, task_drop, or task_log for cancelled tasks.",
    ].join("\n");

    // Same interrupt the coordinator gets. The old path queued a turn
    // through subagentRun, so a worker that was mid-turn -- which is the
    // normal case when someone cancels -- carried on to the end of it, and
    // the "do not call task_complete" line above was a request the worker
    // could simply not honour. A tool-free interrupt removes those tools
    // instead of asking, and lands during the turn rather than after it.
    if (cancellationDeliver) {
      try {
        const stopOrigin = jobCallbackTurnOrigin(jobId, worker.workerSessionKey);
        const receipt = await cancellationDeliver({
          sessionKey: worker.workerSessionKey,
          idempotencyKey: `job-cancel-stop:${jobId}:${worker.workerSessionKey}:${job.orchestrator?.notifyGeneration ?? 0}`,
          steerMode: "interrupt",
          input: {
            kind: "system",
            type: "job-cancelled-stop",
            text: stopText,
            severity: "info",
            ...(stopOrigin ? { origin: stopOrigin } : {}),
            ...(ownerAuthorityWithheld ? { ownerAuthorityWithheld: true as const } : {}),
            data: {
              jobId,
              jobTitle: job.title,
              reason,
              role: "worker",
              ...(ownerAuthorityWithheld ? { ownerAuthorityWithheld: true } : {}),
            },
          },
        });
        stopMessages.push({
          workerSessionKey: worker.workerSessionKey,
          status: receipt.status,
        });
      } catch (err) {
        stopMessages.push({
          workerSessionKey: worker.workerSessionKey,
          error: (err as Error)?.message ?? String(err),
        });
      }
      continue;
    }

    // No delivery surface at all. The low-disk safeguard constructs the
    // cancellation exactly this way, so this branch is live in production.
    //
    // This used to `continue`, which dropped the target from `stopMessages`
    // entirely -- and an EMPTY array means "there was nothing running to
    // stop", so a cancellation that reached nobody reported `requested`,
    // documented as "the stop signal was delivered" (#461). A worker we had
    // no way to signal was never told: that is a failed delivery, not an
    // absent one, and the distinction is the whole of `termination`.
    if (!subagentRun) {
      stopMessages.push({
        workerSessionKey: worker.workerSessionKey,
        error: NO_DELIVERY_SURFACE,
      });
      continue;
    }
    try {
      const result = await subagentRun({
        sessionKey: worker.workerSessionKey,
        deliver: false,
        idempotencyKey: `job-cancel:${jobId}:${worker.workerSessionKey}:${Date.now()}`,
        message: `[[oc:job-cancelled]]\n${stopText}`,
        inputProvenance: {
          ...runtimeNoticeInputProvenance("job_cancel", undefined, noticeOriginFor(worker.workerSessionKey)),
          ...(ownerAuthorityWithheld ? { ownerAuthorityWithheld: true as const } : {}),
        },
      });
      stopMessages.push({ workerSessionKey: worker.workerSessionKey, runId: result.runId });
    } catch (err) {
      stopMessages.push({
        workerSessionKey: worker.workerSessionKey,
        error: (err as Error)?.message ?? String(err),
      });
    }
  }

  // Stop the COORDINATOR too, not just the workers.
  //
  // Cancellation used to send workers a cooperative stop and leave the
  // coordinator running. It kept executing its plan into a job it had just
  // been told was cancelled: on mai (2026-08-16) it called task_add 2.5s
  // after the cancel, and task_add reactivates a non-active job, so the job
  // came back `active` over a run and tasks that stayed `cancelled`. Resume
  // then had nothing runnable to resume into.
  //
  // `interrupt` is what makes this work: the coordinator is typically
  // mid-turn at exactly this moment, and a queued turn would arrive after
  // the damage.
  //
  // The entry type is tool-free, but do NOT read that as "it cannot call
  // task_add". Tool classification governs a turn the entry STARTS; an
  // interrupt joins the running turn and keeps its tools (measured on mai,
  // 2026-08-16). This tells the coordinator to stop; it does not disarm it.
  const coordinatorStops: JobCancelCoordinatorStop[] = [];
  const coordinatorSessionKeys = [
    ...new Set(
      runs
        .filter((run) => activeRunIds.has(run.id) && run.coordinatorSessionKey)
        .map((run) => run.coordinatorSessionKey as string),
    ),
  ];
  if (cancellationDeliver) {
    for (const sessionKey of coordinatorSessionKeys) {
      try {
        const stopOrigin = jobCallbackTurnOrigin(jobId, sessionKey);
        const receipt = await cancellationDeliver({
          sessionKey,
          // Scoped to the lifecycle so a cancel after a reactivation is a
          // new signal rather than a suppressed duplicate.
          idempotencyKey: `job-cancel-stop:${jobId}:${sessionKey}:${job.orchestrator?.notifyGeneration ?? 0}`,
          steerMode: "interrupt",
          input: {
            kind: "system",
            type: "job-cancelled-stop",
            text: [
              `Job "${job.title}" has been cancelled. Stop work on it now.`,
              `Reason: ${reason}`,
              "Do not add, retry or dispatch any further tasks, and do not create runs for this job.",
              "If the operator wants it picked back up they will resume it, which revives this run and its tasks.",
            ].join("\n"),
            severity: "info",
            ...(stopOrigin ? { origin: stopOrigin } : {}),
            ...(ownerAuthorityWithheld ? { ownerAuthorityWithheld: true as const } : {}),
            data: {
              jobId,
              jobTitle: job.title,
              reason,
              role: "coordinator",
              ...(ownerAuthorityWithheld ? { ownerAuthorityWithheld: true } : {}),
            },
          },
        });
        coordinatorStops.push({ sessionKey, status: receipt.status });
      } catch (err) {
        // A coordinator whose chat no longer exists is not a reason to fail
        // the cancellation: the runs and tasks are already cancelled.
        coordinatorStops.push({
          sessionKey,
          error: (err as Error)?.message ?? String(err),
        });
      }
    }
  } else {
    // Same reasoning as the worker fallback. A coordinator we had no way to
    // reach was never told, and it is still mid-turn holding every tool it
    // had -- which is exactly how a task gets created after cancellation
    // reported success. Recording it keeps `termination` honest for the one
    // caller that has no operator watching to issue a second cancel.
    for (const sessionKey of coordinatorSessionKeys) {
      coordinatorStops.push({ sessionKey, error: NO_DELIVERY_SURFACE });
    }
  }

  const messages = await listMessages(jobId);
  messages.push({
    id: randomUUID(),
    jobId,
    fromAgentId: "orchestrator",
    toAgentId: "operator",
    inputNeeded: false,
    subject: `Job cancelled: ${job.title}`,
    body: [
      `Job "${job.title}" has been cancelled.`,
      `Reason: ${reason}`,
      `Runs cancelled: ${activeRunIds.size}`,
      `Tasks cancelled: ${cancelledTaskIds.length}`,
      `Worker stop messages sent/requested: ${stopMessages.length}`,
    ].join("\n\n"),
    sentAt: now,
    readBy: [],
  });
  await saveMessages(jobId, messages);
  await withdrawJobInboxEntrySafely(jobId, "job_cancelled");

  let cancellationTurn: JobCancellationTurnResult = "skipped";
  if (cancellationDeliver) {
    try {
      cancellationTurn = await queueJobCancellationTurn({
        job,
        reason,
        deliver: cancellationDeliver,
      });
      // "abandoned" must persist too: the stamp is what stops the 30s
      // orchestrator sweep retrying a callback that can never land.
      if (cancellationTurn === "queued" || cancellationTurn === "abandoned") {
        job.updatedAt = new Date().toISOString();
        await saveJob(job);
      }
    } catch {
      // The durable orchestrator sweep retries any cancellation that was
      // not accepted here. Cancelling the job itself must still succeed.
      cancellationTurn = "retry";
    }
  }

  return {
    status: "ok",
    // This replaces `cancelled: true`, a bare literal that named an outcome
    // the call does not deliver. It read as "done" to every caller,
    // including a shakedown suite that then watched the coordinator create a
    // task seven seconds later (#461). Removing the old key rather than
    // re-pointing it is deliberate: any surviving `if (result.cancelled)`
    // now reads `undefined` and fails closed, rather than quietly coming to
    // mean something else.
    cancellation: "requested",
    jobId,
    runsCancelled: activeRunIds.size,
    tasksCancelled: cancelledTaskIds.length,
    workersCancelled: workers.length,
    termination: terminationStateFromStops([...coordinatorStops, ...stopMessages]),
    cancellationTurn,
    stopMessages,
    // Stops that LANDED. This was the array's LENGTH, but the catch above
    // pushes to the same array, so a coordinator whose chat was gone counted
    // as one that stopped -- letting a single payload carry
    // `termination: "failed"` beside `coordinatorsStopped: 1` (#461). The
    // failed attempts are still reported, in `coordinatorStops`.
    coordinatorsStopped: coordinatorStops.filter((stop) => stop.error === undefined).length,
    coordinatorStops,
    // Durable writes that failed WITHOUT stopping the cancellation. Absent
    // when everything landed. A caller that sees these should re-read the
    // job status and cancel again: cancellation is safe to repeat, and
    // repeating is how a partially written ledger gets closed.
    ...(stateWarnings.length ? { stateWarnings } : {}),
  };
}
