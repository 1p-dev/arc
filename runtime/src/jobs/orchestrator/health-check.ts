// The per-job health check the loop runs on every active job.
//
// Split out of `orchestrator.ts` unchanged: the stuck-claim classifier, the
// zombie-run reaper and `checkJob` itself, which is the tick's whole decision
// for one job. It stays one function for the same reason `resumeJob` does --
// the gates read each other's outcomes in order.

import { randomUUID } from "crypto";
import { jobNoticeProvenance } from "../../agents/turn-origin.js";
import { readSessionRunRecord } from "../../gateway/active-runs.js";
import type { TaggedLogger } from "../../logging/tagged-log.js";
import type { Job, Task } from "../../orchestration/types.js";
import { isOperatorEngaged, wasSessionInterruptedByOperator } from "../../sessions/operator-engagement.js";
import { sessionRunEnd, transcriptAgeMs } from "../model/coordination-context.js";
import { resolveJobOperatorSession } from "../model/operator-address.js";
import {
  classifyTerminal,
  clearOperatorAttention,
  resolveMaxResumeAttempts,
  resumeBudgetExhausted,
} from "../model/safety.js";
import { appendActivity, buildActivity, listActivities } from "../store/activities.js";
import { getJob, jobExists, saveJob } from "../store/jobs.js";
import { listMessages, saveMessages } from "../store/mailbox.js";
import { listRuns, updateRun } from "../store/runs.js";
import { listTasks } from "../store/tasks.js";
import { getWorkerRunBySession } from "../store/worker-ledger.js";
import {
  alertOperator,
  bubbleAttentionToCaller,
  canSetNeedsResume,
  clearSupersededResumeRequest,
  pauseForOperatorSteering,
  reconcileResumeAttention,
  setNeedsResume,
  syncJobSnapshot,
} from "./attention.js";
import { withdrawJobInboxEntrySafely } from "./job-inbox-entry.js";
import { withJobLock } from "./job-mutex.js";
import { detectLiveWork, listLiveWorkerRuns } from "./live-work.js";
import { hasProgressAfter, resumeTriggerStillApplies } from "./reconciliation.js";
import type { OrchestratorResumeTrigger } from "./reconciliation.js";
import { resetTask } from "./task-recovery.js";
import {
  AGENT,
  CLAIMED_TIMEOUT_MS,
  DIRTY_TERMINAL_REMINDER_MS,
  IDLE_THRESHOLD_MS,
  MAX_RESUME_ATTEMPTS,
  PLANNING_TIMEOUT_MS,
  RECENT_ACTIVITY_MS,
  STALE_RUN_GRACE_MS,
  TASKLESS_RUN_GRACE_MS,
  TASKLESS_RUN_RUNNING_SILENCE_CEILING_MS,
  UNHANDLED_FAILURE_GRACE_MS,
  WORKER_LIVENESS_MS,
} from "./timings.js";
import type { SubagentRun } from "./timings.js";

/**
 * Why is this task still claimed? (#502)
 *
 * Exported and pure so the choice can be tested at its inputs rather than by
 * aging a job past the fifteen-minute ceiling -- the branch that matters is
 * the classification, and driving the whole sweep would test the clock.
 *
 * "agent likely died" is a GUESS assembled from liveness signals. The worker
 * ledger holds the answer whenever the ending was actually observed, so it is
 * consulted first: a recorded terminal failure earns its own reason carrying
 * the real error, and only genuine silence keeps the death notice.
 */
export function classifyStuckClaim(params: { workerSessionKey?: string | null; taskId: string; mins: number }): {
  reason: string;
  classification: "worker-terminal-failure" | "liveness-only";
} {
  const run = params.workerSessionKey ? getWorkerRunBySession(params.workerSessionKey) : null;
  // The ledger is keyed by SESSION, and `workerSessionKey` is UNIQUE, so a
  // long-lived worker keeps ONE row across every task it ever runs. A
  // self-claim does not spawn, so nothing re-points that row at the new task
  // (it can still name a task from days earlier, status
  // `done`). A row that is not about THIS claim is not evidence about it --
  // neither to convict nor to acquit -- so it is ignored rather than read.
  const terminalError = run && run.taskId === params.taskId && run.status === "failed" ? (run.error ?? "").trim() : "";
  if (terminalError) {
    return {
      reason: `Task stuck in claimed for ${params.mins}m after its worker ended: ${terminalError.slice(0, 200)}`,
      classification: "worker-terminal-failure",
    };
  }
  return {
    reason: `Task stuck in claimed for ${params.mins}m (agent likely died)`,
    classification: "liveness-only",
  };
}
/**
 * Detect runs that went zombie because the coordinator spawn never landed:
 * `run.status === "active"` + a `coordinatorSessionKey` was written + age >
 * grace period + zero tasks ever attached + no session file on disk for the
 * recorded key. That combination is the issue-#69 invariant violation -- the
 * orchestrator pre-allocated the session key, the spawn call silently failed
 * (or no browser tab was open to drive it), and the run has been parked
 * "active with nothing in it" forever.
 *
 * On detection: fail the run with a clear summary, then bubble a
 * `[[e:job-needs-input]]` message back to the job's creating session via
 * subagentRun. That makes the failure visible in the SAME chat the operator
 * is sitting in (not just the job's in-app message tray) and reuses the
 * caller's handling of that marker, carried in the bubble text itself and
 * in the job tools' descriptions -- the operator can choose
 * to close or recreate, same affordance as any other coordinator escalation.
 * The existing auto-complete branch closes the job naturally on the next
 * tick because the only run is now terminal.
 *
 * Returns true if a zombie run was reaped (caller should skip the rest of
 * the checks for this tick -- the state has changed and we want a fresh
 * read on the next pass).
 */
async function reapZombieRuns(
  job: Job,
  runs: import("../../orchestration/types.js").Run[],
  tasks: Task[],
  subagentRun: SubagentRun | undefined,
  log: TaggedLogger,
): Promise<boolean> {
  const now = Date.now();
  for (const run of runs) {
    if (run.status !== "active") {
      continue;
    }
    if (!run.coordinatorSessionKey) {
      continue;
    }
    const ageMs = now - new Date(run.createdAt).getTime();
    if (ageMs < STALE_RUN_GRACE_MS) {
      continue;
    }
    if (tasks.some((t) => t.runId === run.id)) {
      continue;
    }
    // Final gate: a real (even if briefly idle) coordinator would have a
    // session entry. transcriptAgeMs returns null when the session store
    // has no entry for the key -- i.e. the spawn never produced a session.
    if (transcriptAgeMs(run.coordinatorSessionKey) !== null) {
      continue;
    }

    const ageMin = Math.round(ageMs / 60_000);
    const reason = `Coordinator spawn never started (run ${run.id}, age ${ageMin}m, no session, no tasks).`;
    log.warn({ evt: "zombie-active-run", job: job.id, run: run.id, ageMin: String(ageMin) }, reason);
    await updateRun(run.id, {
      status: "failed",
      summary: "Coordinator spawn never started -- run produced no work.",
    });

    // Bubble to the calling session using the same marker + shape
    // job_request_input uses. The bubble text tells the caller how to surface
    // the marker to the operator, as every job event text does since nano-jobs
    // left the base prompt (2026-11-11); reusing
    // it means zero new UI work and identical UX to a healthy coordinator
    // escalation. We do NOT set pendingReview here because pendingReview
    // is for "coordinator alive, waiting on a decision" -- a dead coord
    // can't be resumed, so the next tick's auto-complete is what closes
    // the job; the operator's choice is to either let it close or
    // recreate from chat.
    const callingSession = resolveJobOperatorSession(job);
    // Same rule as `bubbleAttentionToCaller`: this snapshot may be older than a
    // delete, and once dispatched the bubble cannot be recalled.
    if (subagentRun && callingSession && jobExists(job.id)) {
      const body =
        `[[e:job-needs-input]] {"jobId":"${job.id}"}\n\n` +
        `**Job "${job.title}" could not start.**\n\n` +
        `${reason}\n\n` +
        `The run has been marked failed and the job will close. Tell the operator and ask:\n` +
        `1. Recreate the job with the same instruction? (call job_create again)\n` +
        `2. Or drop it?\n\n` +
        `Do NOT call job_provide_input for this -- there is no live coordinator to resume.`;
      void subagentRun({
        sessionKey: callingSession,
        message: body,
        deliver: false,
        idempotencyKey: `zombie-run:${run.id}:${randomUUID()}`,
        // The job's notice, never the chat's door (`bubbleAttentionToCaller`).
        inputProvenance: jobNoticeProvenance(job.id, callingSession),
      }).catch((err: any) => {
        log.warn(
          { evt: "zombie-run-bubble-failed", job: job.id, run: run.id, calling: callingSession },
          err?.message ?? String(err),
        );
      });
    } else if (!callingSession) {
      // No calling session recorded -- fall back to the in-job operator
      // alert tray so the failure isn't silent.
      await alertOperator(
        job,
        `Job "${job.title}" could not start: ${reason}. No calling session was recorded, so this notice goes only to the job's message tray.`,
      );
    }
    return true;
  }
  return false;
}

/**
 * What the gateway's own records say about a coordinator session (#577).
 *
 * `running`: a run is in flight on the session in this process and the
 * session has not recorded an end since it started. `stopped`: a stop or
 * restart cut the run short, or the session recorded its last run's end after
 * this job run began (the coordinator session key carries the run id, so that
 * end is this run's). Null when neither record says anything, and the
 * transcript's age decides as it did before.
 */
export function coordinatorRunState(sessionKey: string, runCreatedAtMs: number): "running" | "stopped" | null {
  const marker = readSessionRunRecord(sessionKey);
  const ended = sessionRunEnd(sessionKey);
  if (marker?.state === "running") {
    // A marker whose run the session has since recorded as ended is one the
    // best-effort clear missed; the recorded end is the later fact.
    return ended && ended.endedAt >= marker.startedAt ? "stopped" : "running";
  }
  if (marker?.state === "interrupted") {
    return "stopped";
  }
  return ended && Number.isFinite(runCreatedAtMs) && ended.endedAt >= runCreatedAtMs ? "stopped" : null;
}

export async function checkJob(job: Job, log: TaggedLogger, subagentRun?: SubagentRun): Promise<void> {
  // Hard stop: the orchestrator already gave up on this job. Do not poll,
  // do not spawn, do not log "idle coordinator" once per tick (that line
  // alone burned through one instance's quota overnight). Sticky across restarts;
  // an operator must clear `bailedOutAt` to re-arm the loop.
  if (job.orchestrator?.bailedOutAt) {
    if (!(await reconcileResumeAttention(job, log))) {
      return;
    }
  }

  // Same hard stop for a job that closed dirty (terminal with failed work) and
  // is awaiting operator attention (#29). Don't auto-complete, resume, or spawn.
  if (job.orchestrator?.needsOperatorAt) {
    if (!(await reconcileResumeAttention(job, log))) {
      return;
    }
  }

  // Pending operator input: the coordinator hit a decision only the operator
  // can make and bubbled it to the calling thread via job_request_input. The
  // job is parked AWAITING the operator -- by design. Do nothing: no
  // auto-complete (it is NOT done), no reap, no stale-active resume (that
  // would just re-block on the same unmet dependency). job_provide_input
  // clears pendingReview and arms needsResume when the operator answers.
  if (job.orchestrator?.pendingReview) {
    log.infoDedup(
      { evt: "job-pending-review", job: job.id, sig: job.id },
      "awaiting operator input; orchestrator standing by",
    );
    return;
  }

  // An explicit resume request outranks terminal-looking work. This is the
  // answered-approval hand-off: the planning run may already be done, but the
  // coordinator still has to consume the answer and start the execution phase.
  // Reconcile first so genuine progress can retire a stale request; otherwise
  // leave it armed for the service's resume dispatcher below (#150).
  if (job.orchestrator?.needsResume) {
    await clearSupersededResumeRequest(job, log);
    if (job.orchestrator?.needsResume) {
      return;
    }
  }

  const tasks = await listTasks(job.id);
  const runs = await listRuns(job.id);
  const activities = await listActivities(job.id);
  const now = Date.now();

  // Auto-complete only when terminal AND clean (#29). A job whose runs ended
  // with failures must NOT silently flip to `completed` -- that is the "appeared
  // completed while internal state was dirty" symptom. Park it for the operator.
  {
    const term = classifyTerminal(runs, tasks);
    if (term.allClean) {
      // The snapshots above can race with job_request_input/job_provide_input.
      // Re-read under the same per-job lock those tools use before committing
      // a terminal transition, otherwise a stale whole-row save can erase a
      // newly raised review or an answered review's resume request.
      const completed = await withJobLock(job.id, async () => {
        const currentJob = await getJob(job.id);
        if (!currentJob || currentJob.status !== "active") {
          return;
        }
        if (currentJob.orchestrator?.pendingReview || currentJob.orchestrator?.needsResume) {
          syncJobSnapshot(job, currentJob);
          return;
        }

        const [currentRuns, currentTasks] = await Promise.all([listRuns(job.id), listTasks(job.id)]);
        if (!classifyTerminal(currentRuns, currentTasks).allClean) {
          syncJobSnapshot(job, currentJob);
          return;
        }

        currentJob.status = "completed";
        // Clean completion clears any stale operator-attention flag so the
        // finished job does not keep showing "Needs attention" (dd90e750).
        currentJob.orchestrator = clearOperatorAttention(currentJob.orchestrator);
        currentJob.updatedAt = new Date().toISOString();
        await saveJob(currentJob);
        syncJobSnapshot(job, currentJob);
        log.info({ evt: "job-auto-completed", job: job.id }, "all runs done");
        return true;
      });
      if (completed) {
        await withdrawJobInboxEntrySafely(job.id, "job_completed");
      }
      return;
    }
    if (term.allTerminal && term.hasFailures) {
      const nowIso = new Date().toISOString();
      const reason = "Job finished with failed runs; not marking complete.";
      const trayMsg = `Job "${job.title}" finished but some runs failed. It needs your review before it can be considered done.`;
      // The tick reaches this block on every pass until the operator acts, so
      // everything in it is keyed on the parking, not on the pass: the tray
      // alert and the log warning go out once per parking, the bubble whenever
      // it has not landed yet, and the stamp that says WHEN the job was parked
      // is written once and kept. It used to be rewritten every 30 s
      // (job_status showed raisedAt moving while the bubble carried the first
      // tick's time) and the warning was logged every 30 s with it.
      //
      // "Once per parking" is not "the pass that stamped it". A board that
      // closes dirty is parked by `run_complete` itself, so the tick that
      // follows always finds `needsOperatorAt` already set and, keyed on that,
      // the warning never fired at all: 0 lines on mai and on the tenant for
      // the whole life of a parked job (delta-231 abnormality A3). The tray
      // alert stays keyed on the stamp, because run_complete posts its own
      // "Job needs review" row and a second tray line would be the duplicate;
      // the log has no such line, so the warning is keyed on the parking time
      // it has already reported.
      const firstDetection = !job.orchestrator?.needsOperatorAt;
      const parkedAt = job.orchestrator?.needsOperatorAt ?? nowIso;
      const warnNow = job.orchestrator?.dirtyTerminalWarnedAt !== parkedAt;
      if (firstDetection) {
        await alertOperator(job, trayMsg, { waitsOnOperator: true });
      }
      let bubbled = false;
      if (!job.orchestrator?.operatorBubbleAt) {
        bubbled = await bubbleAttentionToCaller(
          job,
          subagentRun,
          {
            headline: trayMsg,
            reason,
            recommendedActions: [
              "Retry: I'll call job_resume so the coordinator picks the failed runs back up.",
              "Close: I'll call job_close to accept the partial result and clear the badge.",
              "Cancel: I'll call job_cancel to abandon what's left.",
            ],
          },
          log,
        );
      }
      const operatorBubbleAt = job.orchestrator?.operatorBubbleAt ?? (bubbled ? nowIso : undefined);
      const dirtyTerminalWarnedAt = warnNow ? parkedAt : job.orchestrator?.dirtyTerminalWarnedAt;
      const unchanged =
        job.orchestrator?.needsOperatorAt === parkedAt &&
        job.orchestrator?.needsOperatorReason === reason &&
        job.orchestrator?.operatorBubbleAt === operatorBubbleAt &&
        job.orchestrator?.dirtyTerminalWarnedAt === dirtyTerminalWarnedAt;
      if (!unchanged) {
        job.orchestrator = {
          ...job.orchestrator,
          needsOperatorAt: parkedAt,
          needsOperatorReason: reason,
          operatorBubbleAt,
          dirtyTerminalWarnedAt,
        };
        job.updatedAt = nowIso;
        if ((await saveJob(job)) === false) {
          return;
        }
      }
      if (warnNow) {
        log.warn({ evt: "job-dirty-terminal", job: job.id }, reason);
      } else if (now - new Date(parkedAt).getTime() >= DIRTY_TERMINAL_REMINDER_MS) {
        // The dedup window and the age gate together: the first reminder is
        // an hour after the parking, not one tick after the warning, and a
        // restart inside the window (an empty dedup cache) does not add one.
        log.infoDedup(
          { evt: "job-dirty-terminal", job: job.id, sig: parkedAt, parkedAt },
          `${reason} Still awaiting operator review.`,
          DIRTY_TERMINAL_REMINDER_MS,
        );
      }
      return;
    }
  }

  // Zombie-run watchdog (issue #69). If a run has been parked active with
  // a coordinator session key but no on-disk session and no tasks past the
  // grace period, fail it and bubble the failure to the creating chat.
  // Returning here lets the next tick see the updated state cleanly.
  if (await reapZombieRuns(job, runs, tasks, subagentRun, log)) {
    return;
  }

  let needsResume = false;
  let resumeReason = "";
  let resumeTrigger: OrchestratorResumeTrigger | null = null;

  for (const task of tasks) {
    if (task.status !== "claimed" || !task.claimedAt) {
      continue;
    }
    const age = now - new Date(task.claimedAt).getTime();
    if (age < CLAIMED_TIMEOUT_MS) {
      continue;
    }

    const taskActivities = activities.filter((activity) => activity.taskId === task.id);
    const latest = taskActivities[taskActivities.length - 1];
    if (latest && now - new Date(latest.timestamp).getTime() < RECENT_ACTIVITY_MS) {
      continue;
    }

    // Worker-liveness gate: a compile/build worker runs long single
    // turns that produce no task-board activity but DO keep writing to
    // the session transcript (every tool call appends). If the
    // transcript was touched within the liveness window, the worker is
    // alive -- skip the reap. This is the deterministic fix for the
    // false "agent likely died" respawn (job cfc7d92a); the proof-of-
    // life task_log prompt in the worker skill narrows the gaps further
    // but the transcript mtime is what actually prevents the duplicate.
    if (task.sessionKey) {
      const tAge = transcriptAgeMs(task.sessionKey);
      if (tAge !== null && tAge < WORKER_LIVENESS_MS) {
        log.infoDedup(
          {
            evt: "task-worker-alive",
            job: job.id,
            task: task.id,
            sig: task.id,
            transcriptAgeSec: String(Math.round(tAge / 1000)),
          },
          "worker transcript fresh; deferring stuck-claimed recovery",
        );
        continue;
      }
    }

    // Operator-engaged gate: if a real user message is fresh in the
    // worker's transcript, the operator is driving this task directly.
    // Skip the auto-recovery -- the operator owns the conversation
    // until they pause for the full engagement window. The orchestrator's
    // max-attempt + operator-alert safety net still triggers if this
    // engagement gate keeps the task pinned past reasonable limits.
    if (task.sessionKey && isOperatorEngaged(task.sessionKey)) {
      await pauseForOperatorSteering(
        job,
        task.sessionKey,
        `Operator is steering task "${task.title}" directly; auto-recovery paused.`,
        log,
      );
      return;
    }

    if (task.sessionKey && wasSessionInterruptedByOperator(task.sessionKey)) {
      await pauseForOperatorSteering(
        job,
        task.sessionKey,
        `Operator interrupted task "${task.title}"; awaiting further instruction before auto-resume.`,
        log,
      );
      return;
    }

    const mins = Math.round(age / 60_000);
    // #502: "likely died" is a GUESS from liveness signals -- activity
    // recency, transcript mtime, operator engagement. The worker ledger holds
    // the answer when there is one, so consult it before guessing. A worker
    // that ended with a recorded terminal failure is a different animal from
    // a process that vanished: it deserves its own reason on the task, and
    // the coordinator deserves the real error rather than a death notice.
    //
    // With the release path in place this branch should rarely see a
    // terminalised worker at all; it still can when the ending was never
    // observed (runtime restart mid-flight, a hook that never fired), which is
    // exactly when telling the truth matters most.
    const classified = classifyStuckClaim({ workerSessionKey: task.sessionKey, taskId: task.id, mins });
    const reason = classified.reason;
    log.info(
      {
        evt: "task-stuck-claimed",
        job: job.id,
        task: task.id,
        ageMin: String(mins),
        classification: classified.classification,
      },
      reason,
    );
    await resetTask(job, task, tasks, reason, log);
    needsResume = true;
    resumeReason = reason;
    resumeTrigger = { kind: "task-reset", taskId: task.id };
  }

  for (const task of tasks) {
    if (task.status !== "planning") {
      continue;
    }
    const taskActivities = activities.filter((activity) => activity.taskId === task.id);
    const latest = taskActivities[taskActivities.length - 1];
    const lastTime = latest ? new Date(latest.timestamp).getTime() : new Date(task.createdAt).getTime();
    if (now - lastTime < PLANNING_TIMEOUT_MS) {
      continue;
    }

    // Worker-liveness gate (same rationale as the claimed loop): a plan
    // agent doing deep discovery writes to its transcript continuously
    // even without task-board activity. Fresh transcript = alive.
    if (task.sessionKey) {
      const tAge = transcriptAgeMs(task.sessionKey);
      if (tAge !== null && tAge < WORKER_LIVENESS_MS) {
        log.infoDedup(
          {
            evt: "task-worker-alive",
            job: job.id,
            task: task.id,
            sig: task.id,
            transcriptAgeSec: String(Math.round(tAge / 1000)),
          },
          "worker transcript fresh; deferring stuck-planning recovery",
        );
        continue;
      }
    }

    // Same engagement gate as for claimed tasks -- a planner the
    // operator is talking to should not be reset under them.
    if (task.sessionKey && isOperatorEngaged(task.sessionKey)) {
      await pauseForOperatorSteering(
        job,
        task.sessionKey,
        `Operator is steering planning task "${task.title}" directly; auto-recovery paused.`,
        log,
      );
      return;
    }

    if (task.sessionKey && wasSessionInterruptedByOperator(task.sessionKey)) {
      await pauseForOperatorSteering(
        job,
        task.sessionKey,
        `Operator interrupted planning task "${task.title}"; awaiting further instruction before auto-resume.`,
        log,
      );
      return;
    }

    const reason = "Task stuck in planning (no activity for 10m)";
    log.info({ evt: "task-stuck-planning", job: job.id, task: task.id }, reason);
    await resetTask(job, task, tasks, reason, log);
    needsResume = true;
    resumeReason = reason;
    resumeTrigger = { kind: "task-reset", taskId: task.id };
  }

  for (const task of tasks) {
    if (task.status !== "failed") {
      continue;
    }
    const failedAt = task.completedAt ? new Date(task.completedAt).getTime() : 0;
    if (failedAt > 0 && now - failedAt < UNHANDLED_FAILURE_GRACE_MS) {
      continue;
    }
    const taskActivities = activities.filter((activity) => activity.taskId === task.id);
    const hasEscalation = taskActivities.some(
      (activity) =>
        (activity.kind === "escalated" || activity.kind === "retried") && activity.agent !== task.assignedTo,
    );
    if (hasEscalation) {
      continue;
    }

    log.info({ evt: "task-unhandled-failure", job: job.id, task: task.id });
    await appendActivity(
      job.id,
      buildActivity(job.id, task.id, "escalated", AGENT, "Unhandled failure detected by orchestrator"),
    );

    const msgs = await listMessages(job.id);
    msgs.push({
      id: randomUUID(),
      jobId: job.id,
      fromAgentId: AGENT,
      toAgentId: job.team.coordinator.agentId,
      subject: `Unhandled failure: ${task.title}`,
      body: `Task "${task.title}" (${task.id}) failed but was never escalated.\n\nResult: ${task.result ?? "(none)"}`,
      sentAt: new Date().toISOString(),
      readBy: [],
    });
    await saveMessages(job.id, msgs);
    await alertOperator(
      job,
      `Task "${task.title}" in job "${job.title}" failed with no escalation. Result: ${task.result?.slice(0, 200) ?? "(none)"}`,
      { taskId: task.id },
    );
    needsResume = true;
    resumeReason = `Unhandled failure: "${task.title}"`;
    resumeTrigger = { kind: "unhandled-failure", taskId: task.id };
  }

  if (!needsResume) {
    const pendingCount = tasks.filter((task) => ["pending", "approved"].includes(task.status)).length;
    const claimedCount = tasks.filter((task) => task.status === "claimed").length;
    if (pendingCount > 0 && claimedCount === 0) {
      const allRecent = activities.filter(
        (activity) => now - new Date(activity.timestamp).getTime() < IDLE_THRESHOLD_MS,
      );
      if (allRecent.length === 0) {
        needsResume = true;
        resumeReason = `${pendingCount} pending task(s) with no active work`;
        resumeTrigger = { kind: "idle-tasks" };
        // Dedup so a multi-minute idle window doesn't dump one line every 30s.
        // `sig` includes the pending count so a transition (4 -> 3) re-emits.
        log.infoDedup(
          { evt: "idle-coordinator", job: job.id, pending: String(pendingCount), sig: String(pendingCount) },
          resumeReason,
        );
      }
    }
  }

  if (!needsResume) {
    const pendingRuns = runs.filter((run) => run.status === "pending").length;
    const activeRuns = runs.filter((run) => run.status === "active").length;
    if (pendingRuns > 0 && activeRuns === 0) {
      needsResume = true;
      resumeReason = `${pendingRuns} pending run(s) awaiting coordinator start`;
      resumeTrigger = { kind: "pending-runs" };
      log.infoDedup(
        { evt: "pending-run", job: job.id, pendingRuns: String(pendingRuns), sig: String(pendingRuns) },
        resumeReason,
      );
    }
  }

  // Detect runs that should have been completed: status=active with no
  // in-flight tasks. The coordinator finished the work but never called
  // run_complete (e.g. ended its turn after operator_notify and never
  // returned). Without this, the job stays stuck active forever and the
  // completion-notification path never fires.
  //
  // Grace period: skip when the latest task completion is recent, because
  // the coordinator is almost certainly mid-turn planning the next batch
  // -- firing a "call run_complete" message at this point overrides what
  // the coordinator was about to do and causes wrong-agent assignments.
  if (!needsResume) {
    for (const run of runs) {
      if (run.status !== "active") {
        continue;
      }
      const runTasks = tasks.filter((task) => task.runId === run.id);
      if (runTasks.length === 0) {
        continue;
      }
      const inFlight = runTasks.filter((task) => ["pending", "approved", "claimed", "planning"].includes(task.status));
      if (inFlight.length > 0) {
        continue;
      }
      // A terminal task board is not a finished run while a worker is still
      // in its session: task_complete lands before the worker's turn ends,
      // and a worker writing its report has a done task and a running ledger
      // row. Nudging the coordinator to run_complete here -- and, with the
      // budget spent, flagging the operator -- is the "awaiting operator
      // action while the worker was running" of #722.
      const liveWorkers = listLiveWorkerRuns({ jobId: job.id, runId: run.id });
      if (liveWorkers.length > 0) {
        log.infoDedup(
          { evt: "stale-active-worker-alive", job: job.id, run: run.id, worker: liveWorkers[0].id, sig: run.id },
          "all tasks terminal but a worker session is still live; not treating the run as finalising",
        );
        continue;
      }
      // Find the most recent terminal-task timestamp -- either completedAt
      // on a done/failed task, or claimedAt as a fallback. Include the job's
      // updatedAt because resuming an old terminal run deliberately reopens
      // coordinator work before any task has been retried. Without that
      // timestamp the watchdog immediately replays the run's old completion.
      let latestActivityMs = new Date(job.updatedAt).getTime();
      if (!Number.isFinite(latestActivityMs)) {
        latestActivityMs = 0;
      }
      for (const t of runTasks) {
        const ts = t.completedAt ?? t.claimedAt ?? t.createdAt;
        if (!ts) {
          continue;
        }
        const tsMs = new Date(ts).getTime();
        if (tsMs > latestActivityMs) {
          latestActivityMs = tsMs;
        }
      }
      if (latestActivityMs > 0 && now - latestActivityMs < STALE_RUN_GRACE_MS) {
        continue;
      }
      // The run is finalising: all its tasks are terminal, it is just waiting for
      // the coordinator to call run_complete. If the operator is engaged with /
      // interrupting the coordinator, back off (don't reap or nudge under them) --
      // but do NOT raise a needs-operator attention flag. There is no operator
      // ACTION pending here, and a flag set in this window sticks on the job after
      // it completes, leaving a finished job showing "Needs attention" (job
      // dd90e750). Attention is owned by the orchestrator + operator close/resume;
      // the cleanest fix is to never set the spurious flag. (The in-progress-task
      // steering pauses above still flag, because there the work is NOT done.)
      if (
        run.coordinatorSessionKey &&
        (wasSessionInterruptedByOperator(run.coordinatorSessionKey) || isOperatorEngaged(run.coordinatorSessionKey))
      ) {
        log.infoDedup(
          { evt: "stale-active-operator-engaged", job: job.id, run: run.id, sig: `${job.id}:${run.id}` },
          `Operator engaged with finalising run ${run.id}; deferring auto-resume without flagging.`,
        );
        return;
      }
      needsResume = true;
      // A terminal task board is not a met objective (#272). job_status now
      // reports what the plan still has outstanding, so send the coordinator
      // there rather than asserting the run is finished -- the plan check lives
      // in the tools, and the sweep stays free of per-tick file reads.
      resumeReason =
        `Re-read job_status. Only if run ${run.id} is still listed in runsAwaitingCompletion ` +
        `and has no active or pending tasks, call run_complete(jobId, runId="${run.id}", summary=...) to finalise it. ` +
        "If that entry reports outstanding plan items, the run is NOT finished: create the missing " +
        "work, or tick / strike the items in plan.md, before completing. " +
        "If the response says the job completed, do not call job_close.";
      resumeTrigger = { kind: "stale-active-run", runId: run.id };
      log.infoDedup(
        { evt: "stale-active-run", job: job.id, run: run.id, sig: run.id },
        "all tasks terminal; coordinator must reconcile the plan and complete the run",
      );
      break;
    }
  }

  // Taskless-active-run watchdog (issue #315). A coordinator that planned and
  // then stopped -- because it asked the operator something through a channel
  // that does not park the job, or simply ended its turn -- leaves an active
  // run with zero tasks. Every other watchdog above needs a task to fire on:
  // idle-tasks counts pending tasks, stale-active-run skips a run with none,
  // pending-runs wants a pending run, and the zombie reaper only claims a run
  // whose coordinator never produced a session at all. So this shape sat
  // unattended for eight hours in the report. Nudge the coordinator, and name
  // the escalation route so a genuine blocker parks the job where the operator
  // can see it instead of stalling silently again.
  if (!needsResume) {
    for (const run of runs) {
      if (run.status !== "active") {
        continue;
      }
      if (tasks.some((task) => task.runId === run.id)) {
        continue;
      }
      const ageMs = now - new Date(run.createdAt).getTime();
      if (!Number.isFinite(ageMs)) {
        continue;
      }

      // The gateway's own record comes first (#577): it knows within seconds
      // whether the coordinator's run is in flight, was cut short, or ended,
      // where the transcript's age can only be waited on. A coordinator inside
      // a long provider retry writes nothing and is still running; one killed
      // by a restart may have a fresh transcript, because the interruption
      // notice lands in it.
      let recorded = run.coordinatorSessionKey
        ? coordinatorRunState(run.coordinatorSessionKey, new Date(run.createdAt).getTime())
        : null;

      // With no record, the transcript's age decides, as before. A transcript
      // written recently means the coordinator is mid-turn. Planning writes to
      // the transcript on every tool call while the task board stays empty, so
      // this is the signal that separates "thinking" from "stopped". A null
      // age is the zombie reaper's case, not ours.
      const tAge = run.coordinatorSessionKey ? transcriptAgeMs(run.coordinatorSessionKey) : null;

      // A turn hung inside the gateway keeps its marker, so "running" alone
      // could hold the watchdog off for as long as the turn hangs. Past the
      // ceiling of silence the transcript's verdict applies again.
      if (recorded === "running" && tAge !== null && tAge >= TASKLESS_RUN_RUNNING_SILENCE_CEILING_MS) {
        log.infoDedup(
          { evt: "taskless-run-running-marker-silent", job: job.id, run: run.id, sig: run.id },
          `the gateway still has the coordinator's run in flight, but its transcript has been silent for ` +
            `${Math.round(tAge / 60_000)}m; judging from the transcript instead`,
        );
        recorded = null;
      }
      if (recorded === "running") {
        log.infoDedup(
          { evt: "taskless-run-coordinator-running", job: job.id, run: run.id, sig: run.id },
          "the gateway has the coordinator's run in flight; deferring taskless-run recovery",
        );
        continue;
      }

      // The grace exists because planning looks exactly like a stall from out
      // here. It does not need serving once the coordinator is KNOWN to have
      // stopped (#568): a run interrupted at its first turn otherwise reads
      // `active` with no tasks and nothing on its trail for fifteen minutes.
      //
      // `tAge <= ageMs` is not belt-and-braces. The coordinator session key
      // carries the run id, so a transcript on it belongs to THIS run and
      // cannot predate it; a reading that says otherwise is not evidence of a
      // stall and must not be treated as one.
      const coordinatorSilent =
        recorded === "stopped" || (recorded === null && tAge !== null && tAge >= WORKER_LIVENESS_MS && tAge <= ageMs);
      if (ageMs < TASKLESS_RUN_GRACE_MS && !coordinatorSilent) {
        continue;
      }

      // A job waiting on provider capacity is not a job whose coordinator
      // died. The holds live in `resumeJob`, which runs AFTER this branch has
      // armed `needsResume`, so they cannot stop the watchdog firing -- only
      // refuse to spend it. Without this the operator gets a notice saying the
      // coordinator stopped whilst the job is merely queued.
      const waitingUntil = job.orchestrator?.waitingOnProviderUntil;
      if (waitingUntil) {
        const waitingUntilMs = new Date(waitingUntil).getTime();
        if (Number.isFinite(waitingUntilMs) && waitingUntilMs > now) {
          log.infoDedup(
            { evt: "taskless-run-capacity-hold", job: job.id, run: run.id, sig: run.id },
            `Job is waiting on provider capacity until ${waitingUntil}; deferring taskless-run recovery.`,
          );
          continue;
        }
      }

      if (run.coordinatorSessionKey) {
        if (recorded === null && tAge !== null && tAge < WORKER_LIVENESS_MS) {
          log.infoDedup(
            { evt: "taskless-run-coordinator-alive", job: job.id, run: run.id, sig: run.id },
            "coordinator transcript fresh; deferring taskless-run recovery",
          );
          continue;
        }
        // Same rule as the finalising-run path: back off under a live operator
        // without raising an attention flag, because no operator ACTION is
        // pending -- they are already here.
        if (
          isOperatorEngaged(run.coordinatorSessionKey) ||
          wasSessionInterruptedByOperator(run.coordinatorSessionKey)
        ) {
          log.infoDedup(
            { evt: "taskless-run-operator-engaged", job: job.id, run: run.id, sig: run.id },
            `Operator engaged with coordinator for run ${run.id}; deferring taskless-run recovery.`,
          );
          return;
        }
      }

      const ageMin = Math.round(ageMs / 60_000);
      needsResume = true;
      resumeReason =
        `Run ${run.id} has been active for ${ageMin}m and still has no tasks. ` +
        "Re-read job_status, then do one of two things before your turn ends: " +
        "create the first task with task_add and dispatch it, or -- if you are " +
        "blocked on a decision only the operator can make -- call job_request_input " +
        "so the job parks visibly for review. Asking through any other channel " +
        "leaves the job looking active whilst nothing runs.";
      resumeTrigger = { kind: "taskless-active-run", runId: run.id };

      // Say on the job's own record that this happened (#568). The reason above
      // reaches the coordinator as a resume prompt, which survives nowhere the
      // operator reads: before this, a run interrupted at its first turn left
      // `lastResumedAt` and `resumeAttempts` and a log line, and the trail began
      // with the task created fifteen minutes late and no explanation of the gap.
      //
      // A message rather than an activity, because every activity carries a
      // taskId (`buildActivity`, `TaskActivity.taskId`) and this case is defined
      // by having no task; a run id in that slot would put a row on the trail
      // that belongs to no task. Messages are job-scoped and are the surface the
      // operator already reads for run and job completion.
      //
      // Once per run, not once per tick: `needsResume` is a local initialised to
      // false each pass rather than seeded from the persisted flag, so a job
      // armed but not yet resumed -- held for capacity, or waiting on the
      // dispatch -- re-enters this branch every poll.
      const msgs = await listMessages(job.id);
      const subject = `Auto-resumed: run ${run.id} had no tasks`;
      if (!msgs.some((message) => message.subject === subject)) {
        msgs.push({
          id: randomUUID(),
          jobId: job.id,
          fromAgentId: AGENT,
          toAgentId: job.team.coordinator.agentId,
          subject,
          body: `${resumeReason}\n\nThe orchestrator resumed the coordinator after ${ageMin}m without a first task.`,
          sentAt: new Date().toISOString(),
          readBy: [],
        });
        await saveMessages(job.id, msgs);
      }

      log.infoDedup(
        { evt: "taskless-active-run", job: job.id, run: run.id, ageMin: String(ageMin), sig: run.id },
        "active run has produced no tasks; coordinator must dispatch or escalate",
      );
      break;
    }
  }

  if (!needsResume) {
    await clearSupersededResumeRequest(job, log);
    return;
  }

  if (!resumeTrigger) {
    return;
  }

  await withJobLock(job.id, async () => {
    const currentJob = await getJob(job.id);
    if (!currentJob || currentJob.status !== "active") {
      return;
    }
    const [latestTasks, latestRuns, latestActivities] = await Promise.all([
      listTasks(job.id),
      listRuns(job.id),
      listActivities(job.id),
    ]);
    const liveWorkers = listLiveWorkerRuns({ jobId: job.id });
    if (
      !resumeTriggerStillApplies({
        trigger: resumeTrigger,
        tasks: latestTasks,
        runs: latestRuns,
        activities: latestActivities,
        workerRuns: liveWorkers,
        now: Date.now(),
        idleThresholdMs: IDLE_THRESHOLD_MS,
      })
    ) {
      if (
        currentJob.orchestrator?.needsResume &&
        hasProgressAfter(currentJob.orchestrator.needsResumeSince, latestTasks, latestActivities, latestRuns)
      ) {
        currentJob.orchestrator = {
          ...currentJob.orchestrator,
          needsResume: false,
          needsResumeReason: undefined,
          needsResumeSince: undefined,
        };
        currentJob.updatedAt = new Date().toISOString();
        await saveJob(currentJob);
      }
      syncJobSnapshot(job, currentJob);
      log.info(
        { evt: "resume-trigger-superseded", job: job.id, trigger: resumeTrigger.kind },
        "latest job state no longer requires coordinator recovery",
      );
      return;
    }

    if (canSetNeedsResume(currentJob)) {
      setNeedsResume(currentJob, resumeReason);
      await saveJob(currentJob);
      syncJobSnapshot(job, currentJob);
      return;
    }

    if (
      !resumeBudgetExhausted(currentJob, MAX_RESUME_ATTEMPTS) ||
      currentJob.orchestrator?.needsResume ||
      currentJob.orchestrator?.operatorAlertedAt
    ) {
      syncJobSnapshot(job, currentJob);
      return;
    }

    // The budget is spent and the trigger stands, so this is the bail-out.
    // Two things outrank it (#722). A review the coordinator raised since the
    // snapshot above is already the operator's prompt; a second one with a
    // different option set beside it is the "competing prompts" report. And
    // a coordinator mid-turn is not a coordinator that failed to resume: its
    // transcript says so, and the board catches up when the turn ends.
    if (currentJob.orchestrator?.pendingReview) {
      syncJobSnapshot(job, currentJob);
      log.info(
        { evt: "bail-out-deferred-pending-review", job: job.id, trigger: resumeTrigger.kind },
        "resume budget spent but the job is awaiting operator input; not raising a second prompt",
      );
      return;
    }
    const liveWork = detectLiveWork({
      jobId: job.id,
      tasks: latestTasks,
      runs: latestRuns,
      workerRuns: liveWorkers,
    });
    if (liveWork.live) {
      syncJobSnapshot(job, currentJob);
      log.infoDedup(
        { evt: "bail-out-deferred-live-work", job: job.id, trigger: resumeTrigger.kind, sig: resumeTrigger.kind },
        `resume budget spent but ${liveWork.reason}; not flagging operator action over live work`,
      );
      return;
    }

    const cap = resolveMaxResumeAttempts(currentJob, MAX_RESUME_ATTEMPTS);
    // cap === 0 means the job forbade auto-resume entirely; phrase the alert
    // for that case rather than "failed after 0 attempts".
    const trayMsg =
      cap === 0
        ? `Job "${currentJob.title}" needs to resume coordinator work, but its safety config disables automatic resume (maxResumeAttempts=0). Paused for operator action: ${resumeReason}`
        : `Coordinator for job "${currentJob.title}" has failed to resume after ${cap} attempts. Manual intervention required.`;
    await alertOperator(currentJob, trayMsg, { waitsOnOperator: true });
    const bubbled = await bubbleAttentionToCaller(
      currentJob,
      subagentRun,
      {
        headline: trayMsg,
        reason: resumeReason,
        recommendedActions: [
          "Retry: I'll call job_resume once you tell me what was fixed.",
          "Close: I'll call job_close to mark it done and clear the badge.",
          "Cancel: I'll call job_cancel to abandon the work.",
        ],
      },
      log,
    );
    const nowIso = new Date().toISOString();
    currentJob.orchestrator = {
      ...currentJob.orchestrator,
      needsOperatorAt: nowIso,
      needsOperatorReason: `Resume blocked by maxResumeAttempts=${cap}.`,
      operatorAlertedAt: nowIso,
      operatorBubbleAt: bubbled ? nowIso : undefined,
      // Bail out for good. Without this gate, the orchestrator keeps
      // logging "idle coordinator" every 30s and any reset of
      // resumeAttempts (e.g. a partially successful coordinator run that
      // immediately rate-limits again) would let the alert spam back to
      // life. Bailing here puts the burden on the operator: clear
      // bailedOutAt manually before the loop runs again.
      bailedOutAt: nowIso,
    };
    currentJob.updatedAt = nowIso;
    await saveJob(currentJob);
    syncJobSnapshot(job, currentJob);
    log.warn({ evt: "bailed-out", job: currentJob.id, cap: String(cap) }, "awaiting operator action");
  });
}
