// The service the runtime registers: startup recovery, the poll timer, and
// the end-of-job turns the operator sees.
//
// Split out of `orchestrator.ts` unchanged.
//
// NOTE, and it is load bearing: `createOrchestrationService` must NOT be
// process-globally guarded by its caller. The plugin loader's registries are
// isolated across callsites and the first evaluation may belong to a
// short-lived one the runtime never starts, so a guard would let a throwaway
// registry claim the slot and the real loop would never run -- no sweep, no
// stuck-task recovery, no resume, and nothing in the log to say so. The timer
// is a closure here for the same reason: there is no module state to share.

import { runDbMaintenance } from "../../infra/db-maintenance/maintenance-pass.js";
import { startPeriodicTask } from "../../infra/periodic-tasks.js";
import { createTaggedLogger } from "../../logging/tagged-log.js";
import type { TaggedLogger } from "../../logging/tagged-log.js";
import type { Job, Task, TaskResumeNudge } from "../../orchestration/types.js";
import type { PluginLogger } from "../../plugins/types.js";
import { pollRunningSyncOperations } from "../../workspaces/sync.js";
import { resolveJobOperatorSession } from "../model/operator-address.js";
import { resumeBudgetExhausted } from "../model/safety.js";
import { isJobDeletedError } from "../store/job-deleted.js";
import { jobExists, listJobs, saveJob } from "../store/jobs.js";
import { listRuns } from "../store/runs.js";
import { listTasks } from "../store/tasks.js";
import { canSetNeedsResume, clearCompletedResumeAttention } from "./attention.js";
import { queueJobCancellationTurn, queueJobCompletionTurn } from "./completion-turn.js";
import type { SessionInputDeliver } from "./completion-turn.js";
import { checkJob } from "./health-check.js";
import { governorHoldsRecovery } from "./resource-governor.js";
import { resumeJob } from "./resume.js";
import { resetTask } from "./task-recovery.js";
import { MAX_RESUME_ATTEMPTS, POLL_INTERVAL_MS } from "./timings.js";
import type { SubagentRun } from "./timings.js";

async function startupRecovery(log: TaggedLogger): Promise<void> {
  log.info({ evt: "startup-recovery-scan" });
  const jobs = await listJobs();
  const nowIso = new Date().toISOString();

  for (const job of jobs) {
    if (job.status !== "active") {
      await clearCompletedResumeAttention(job, log);
      continue;
    }

    const tasks = await listTasks(job.id);
    const inFlight = tasks.filter((task) => ["claimed", "planning"].includes(task.status));
    if (inFlight.length === 0) {
      continue;
    }

    log.info(
      { evt: "startup-inflight-detected", job: job.id, count: String(inFlight.length) },
      "in-flight tasks after restart",
    );

    // Split: tasks with a worker sessionKey get an in-session resume nudge
    // (preserve context, just tell the existing worker to continue).
    // Everything else falls back to the reset+coordinator-resume path.
    const inSession: Task[] = [];
    const toReset: Task[] = [];
    for (const task of inFlight) {
      if (task.status === "claimed" && task.sessionKey) {
        inSession.push(task);
      } else {
        toReset.push(task);
      }
    }

    for (const task of toReset) {
      await resetTask(job, task, tasks, `Recovered after gateway restart (was ${task.status})`, log);
    }

    const nudges: TaskResumeNudge[] = inSession.map((task) => ({
      taskId: task.id,
      taskTitle: task.title,
      sessionKey: task.sessionKey!,
      reason: "Gateway restart -- worker session still has context",
      queuedAt: nowIso,
    }));

    // Only re-arm coordinator resume if there's work the coordinator must
    // re-pick up (planning tasks, or claimed tasks we couldn't nudge in
    // place). When every in-flight task has its own session resume,
    // coordinator does not need to wake up -- the workers will report
    // back as they finish.
    const needsCoordinatorResume = toReset.length > 0;

    job.orchestrator = {
      ...job.orchestrator,
      ...(needsCoordinatorResume
        ? {
            needsResume: true,
            needsResumeReason: `Gateway restart: ${toReset.length} task(s) need coordinator recovery`,
            needsResumeSince: nowIso,
            resumeAttempts: 0,
            operatorAlertedAt: undefined,
          }
        : {}),
      taskResumeNudges: [...(job.orchestrator?.taskResumeNudges ?? []), ...nudges],
    };
    await saveJob(job);
  }
}

export interface OrchestrationServiceDeps {
  /** Server-side agent dispatcher; required for autonomous resume. */
  subagentRun?: SubagentRun;
  /** Durable per-chat FIFO for trusted automatic callbacks. */
  sessionInputDeliver?: SessionInputDeliver;
}

/**
 * Write a job the tick is holding from a snapshot, unless it has been deleted
 * since that snapshot was taken.
 *
 * `runPoll` reads `listJobs()` once and then iterates, awaiting delivery, health
 * checks and resumes for each job in turn. A `job_delete` landing anywhere in
 * that window leaves live in-memory `Job` objects behind it, and the store's
 * upsert would write one of them back as a NEW row -- the job the operator
 * deleted, resurrected by the sweep that was announcing it
 * (planning/job-stale-events.md). The store refuses that outright; this check
 * is the cheap read that keeps the refusal off the normal path, and it is why
 * the sweep's own writes are re-checked rather than assumed.
 */
async function saveJobFromTickSnapshot(job: Job, log: TaggedLogger): Promise<boolean> {
  if (!jobExists(job.id)) {
    log.info(
      { evt: "job-write-skipped-deleted", job: job.id },
      "job was deleted during this tick; dropping the pending write",
    );
    return false;
  }
  await saveJob(job);
  return true;
}

async function deliverCompletedJobTurn(job: Job, deliver: SessionInputDeliver, log: TaggedLogger): Promise<void> {
  if (!jobExists(job.id)) {
    log.info(
      { evt: "job-completion-turn-skipped-deleted", job: job.id },
      "job was deleted during this tick; not announcing it",
    );
    return;
  }
  const runs = await listRuns(job.id);
  const summary = [...runs].toReversed().find((run) => run.status === "done")?.summary ?? "Job completed.";
  try {
    const result = await queueJobCompletionTurn({
      job,
      summary,
      deliver,
      onDuplicate: ({ idempotencyKey, generation, receiptStatus }) =>
        log.warn(
          {
            evt: "job-completion-turn-duplicate",
            job: job.id,
            idempotencyKey,
            generation,
            receiptStatus,
          },
          "queue already knew this callback key while the job looked un-notified; " +
            "legitimate only if a previous attempt enqueued and the stamp never persisted",
        ),
    });
    if (result === "queued") {
      job.updatedAt = new Date().toISOString();
      await saveJobFromTickSnapshot(job, log);
      log.info({ evt: "job-completion-turn-queued", job: job.id, session: resolveJobOperatorSession(job) }, job.title);
    } else if (result === "abandoned") {
      job.updatedAt = new Date().toISOString();
      await saveJobFromTickSnapshot(job, log);
      log.warn(
        {
          evt: "job-completion-turn-abandoned",
          job: job.id,
          session: resolveJobOperatorSession(job),
          reason: job.orchestrator?.notifyAbandonedReason,
        },
        "originating chat no longer exists; abandoning the completion callback (logged once)",
      );
    } else if (result === "retry") {
      log.warn(
        { evt: "job-completion-turn-dropped", job: job.id, session: resolveJobOperatorSession(job) },
        "durable session-input queue dropped the completion callback; retrying next tick",
      );
    }
  } catch (error) {
    log.warn(
      {
        evt: "job-completion-turn-failed",
        job: job.id,
        session: resolveJobOperatorSession(job),
      },
      error instanceof Error ? error.message : String(error),
    );
  }
}

async function deliverCancelledJobTurn(job: Job, deliver: SessionInputDeliver, log: TaggedLogger): Promise<void> {
  if (!jobExists(job.id)) {
    log.info(
      { evt: "job-cancellation-turn-skipped-deleted", job: job.id },
      "job was deleted during this tick; not announcing it",
    );
    return;
  }
  const runs = await listRuns(job.id);
  const runReason = [...runs]
    .toReversed()
    .find((run) => run.status === "cancelled" && run.summary?.trim())
    ?.summary?.replace(/^Cancelled:\s*/i, "")
    .trim();
  const reason = job.orchestrator?.cancellationReason?.trim() || runReason || "Cancelled by the operator.";
  try {
    const result = await queueJobCancellationTurn({
      job,
      reason,
      deliver,
      onDuplicate: ({ idempotencyKey, generation, receiptStatus }) =>
        log.warn(
          {
            evt: "job-cancellation-turn-duplicate",
            job: job.id,
            idempotencyKey,
            generation,
            receiptStatus,
          },
          "queue already knew this callback key while the job looked un-notified; " +
            "legitimate only if a previous attempt enqueued and the stamp never persisted",
        ),
    });
    if (result === "queued") {
      job.updatedAt = new Date().toISOString();
      await saveJobFromTickSnapshot(job, log);
      log.info(
        { evt: "job-cancellation-turn-queued", job: job.id, session: resolveJobOperatorSession(job) },
        job.title,
      );
    } else if (result === "abandoned") {
      job.updatedAt = new Date().toISOString();
      await saveJobFromTickSnapshot(job, log);
      log.warn(
        {
          evt: "job-cancellation-turn-abandoned",
          job: job.id,
          session: resolveJobOperatorSession(job),
          reason: job.orchestrator?.notifyAbandonedReason,
        },
        "originating chat no longer exists; abandoning the cancellation callback (logged once)",
      );
    } else if (result === "retry") {
      log.warn(
        { evt: "job-cancellation-turn-dropped", job: job.id, session: resolveJobOperatorSession(job) },
        "durable session-input queue dropped the cancellation callback; retrying next tick",
      );
    }
  } catch (error) {
    log.warn(
      {
        evt: "job-cancellation-turn-failed",
        job: job.id,
        session: resolveJobOperatorSession(job),
      },
      error instanceof Error ? error.message : String(error),
    );
  }
}

export function createOrchestrationService(deps: OrchestrationServiceDeps = {}) {
  let timer: ReturnType<typeof setInterval> | null = null;

  return {
    id: "team-orchestration",

    async start(ctx: { logger: PluginLogger }) {
      const log = createTaggedLogger(ctx.logger, "orch");
      await startupRecovery(log);

      const runPoll = async () => {
        try {
          // Throttled (self-limiting to hourly) DB maintenance: prune the
          // domain_events outbox and truncate the WAL. Best-effort, never throws.
          await runDbMaintenance(log);
          await pollRunningSyncOperations(ctx.logger);
          // Resource controls: the memory governor at shed/halt, or the hard
          // low-disk safeguard, hold auto-recovery for the whole tick. A worker
          // stopped by either control looks dead to checkJob's reapers, and
          // resetting it turns a safety pause into claim/rollback churn.
          // Completion deliveries still drain; resumeJob has its own gate.
          const recoveryHeld = await governorHoldsRecovery();
          if (recoveryHeld) {
            log.info({ evt: "recovery-held-by-governor" }, "resource safeguard: skipping job recovery this tick");
          }
          const jobs = await listJobs();
          for (const job of jobs) {
            // A delete that landed EARLIER IN THIS TICK leaves this snapshot
            // behind it: the job object is live in memory and its row is gone.
            // Re-read before touching it, so the sweep neither announces nor
            // writes a job the operator has removed.
            if (!jobExists(job.id)) {
              log.info({ evt: "job-skipped-deleted", job: job.id }, "job was deleted during this tick; skipping it");
              continue;
            }
            try {
              if (
                job.status === "completed" &&
                resolveJobOperatorSession(job) &&
                !job.orchestrator?.completionNotifiedAt &&
                !job.orchestrator?.completionNotifyAbandonedAt &&
                deps.sessionInputDeliver
              ) {
                await deliverCompletedJobTurn(job, deps.sessionInputDeliver, log);
              }

              if (
                job.status === "cancelled" &&
                resolveJobOperatorSession(job) &&
                !job.orchestrator?.cancellationNotifiedAt &&
                !job.orchestrator?.cancellationNotifyAbandonedAt &&
                deps.sessionInputDeliver
              ) {
                await deliverCancelledJobTurn(job, deps.sessionInputDeliver, log);
              }

              if (job.status !== "active") {
                continue;
              }
              if (recoveryHeld) {
                continue;
              }
              await checkJob(job, log, deps.subagentRun);

              // Server-side resume: as soon as a check flagged needsResume
              // and the cooldown allows, dispatch the resume in-process.
              // Without this the coordinator sits idle until a browser tab
              // opens and polls job.healthCheck -- which is exactly what
              // wedged job 474d0ec4 for ~25 minutes.
              // Route to resumeJob when the cooldown allows OR the budget is
              // exhausted -- in the latter case resumeJob's guard parks the job
              // (alert + needsOperatorAt) instead of resuming, so a cap-hit job
              // doesn't sit in limbo with needsResume stuck on (#29).
              if (
                deps.subagentRun &&
                job.orchestrator?.needsResume &&
                (resumeBudgetExhausted(job, MAX_RESUME_ATTEMPTS) || canSetNeedsResume(job))
              ) {
                await resumeJob(job, deps.subagentRun, log);
              }
            } catch (err) {
              // The store's refusal for a delete that landed mid-iteration,
              // contained to the job it belongs to: one deleted job must not
              // cost every job after it in this tick its sweep. Anything else
              // still reaches the poll-error handler unchanged.
              if (!isJobDeletedError(err)) {
                throw err;
              }
              log.info(
                { evt: "job-deleted-mid-tick", job: job.id },
                "job was deleted mid-iteration; the store refused the pending write",
              );
            }
          }
        } catch (err) {
          log.error({ evt: "poll-error", error: String(err) });
        }
      };
      // Through the periodic seam, so a block on this poll's 30s cadence names
      // it. Its first statement is an await, so the prefix charged to
      // `timer:job-orchestration-poll` is nothing and the evidence is the
      // in-flight name against the CPU share on the same line.
      timer = startPeriodicTask({
        name: "job-orchestration-poll",
        intervalMs: POLL_INTERVAL_MS,
        run: runPoll,
      });
    },

    async stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}
