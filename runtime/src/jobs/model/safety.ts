/**
 * Platform-level job/orchestrator safety helpers (#29).
 *
 * Pure + dependency-free so the resume-limit and dirty-completion rules can be
 * unit-tested without the orchestrator's I/O. The orchestrator and the
 * run/task completion tools all funnel their decisions through here so the
 * behaviour is consistent and honours per-job config.
 */

import type { Job, Run, Task } from "../../orchestration/types.js";

/**
 * Per-job cap on automatic coordinator resume attempts. A job may set
 * `team.config.maxResumeAttempts` (including 0 = never auto-resume) to override
 * the platform default; `job_create` writes it from `config.maxResumeAttempts`
 * (an integer 0-10, validated there) and nothing else writes it. Returns the
 * effective cap, clamped to >= 0.
 */
export function resolveMaxResumeAttempts(job: Job, fallback: number): number {
  const v = job.team?.config?.maxResumeAttempts;
  if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
    return Math.floor(v);
  }
  return fallback;
}

/** True when the job has reached/exceeded its resume cap (so no more auto-resumes). */
export function resumeBudgetExhausted(job: Job, fallback: number): boolean {
  return (job.orchestrator?.resumeAttempts ?? 0) >= resolveMaxResumeAttempts(job, fallback);
}

/**
 * Clear every operator-attention / resume flag from a job's orchestrator state,
 * preserving all other fields (completionNotifiedAt, queued completion
 * deliveries, resume counters, etc.).
 *
 * The UI's deriveJobState (ui/src/lib/jobState.ts) ranks bailedOutAt /
 * needsOperatorAt / pendingReview ABOVE the wire status, so ANY terminal
 * transition that leaves them set keeps the job showing "Needs attention" /
 * "Needs input". Observed on job dd90e750: the orchestrator flagged "operator is
 * steering" during the window where the run was still `active` but every task
 * was already `done`, then the run completed without clearing the flag -- a
 * `completed` job stuck showing "Needs attention".
 *
 * Single source of truth: job_close, the job.close RPC, run_complete, the
 * task_complete auto-complete, and the orchestrator's own auto-complete all
 * funnel through here, so they cannot diverge (the RPC was previously a
 * hand-copied duplicate of the tool). Pass `job.orchestrator` and assign the
 * result straight back.
 */
export function clearOperatorAttention(orchestrator: Job["orchestrator"]): NonNullable<Job["orchestrator"]> {
  return {
    ...orchestrator,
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
  };
}

/**
 * Clear the terminal-notification stamps so a job returning to `active` can
 * notify its originating chat again when it next reaches a terminal state.
 *
 * `clearOperatorAttention` deliberately PRESERVES these, and that is right for a
 * terminal transition -- a completed job must not re-announce itself on every
 * sweep. It is wrong for reactivation. A resumed job starts a fresh lifecycle
 * and will reach a fresh terminal state, which deserves its own callback.
 *
 * Without this, `queueJobCompletionTurn` sees the stale `completionNotifiedAt`,
 * returns "skipped", and the operator is never told the resumed job finished.
 * Observed live on 2026-08-13: job 9599bdc9 was completed and notified at
 * 10:59:07Z, resumed at 11:19:15Z to add a fourth agent's haiku, and carried the
 * old stamp into its second run.
 *
 * Also clears the `*NotifyAbandonedAt` stamps: if the originating chat was gone
 * and the callback was abandoned, a reactivation is exactly the moment to
 * re-test that -- the job may have been re-pointed at a live chat.
 */
export function clearTerminalNotifications(orchestrator: Job["orchestrator"]): NonNullable<Job["orchestrator"]> {
  return {
    ...orchestrator,
    completionNotifiedAt: undefined,
    cancellationNotifiedAt: undefined,
    completionNotifyAbandonedAt: undefined,
    cancellationNotifyAbandonedAt: undefined,
    notifyAbandonedReason: undefined,
    // Bump the lifecycle counter so the next callback gets a fresh idempotency
    // key. Clearing the stamps alone is not enough: the durable session-input
    // queue retains delivery receipts for 90 days, so a re-sent callback with
    // the old key is discarded as a duplicate and the operator is never told.
    // Observed live on job 9599bdc9, 2026-08-13.
    notifyGeneration: (orchestrator?.notifyGeneration ?? 0) + 1,
  };
}

export type TerminalClassification = {
  /** Every item is in a terminal state (nothing still running/pending). */
  allTerminal: boolean;
  /** Terminal AND every item succeeded -- safe to mark the job completed. */
  allClean: boolean;
  /** At least one item ended failed/dropped -- a "dirty" close, needs operator. */
  hasFailures: boolean;
};

const RUN_TERMINAL = new Set(["done", "failed", "cancelled"]);
const TASK_TERMINAL = new Set(["done", "failed", "dropped", "cancelled"]);

/**
 * Summarise a run from its task board for display. This is not the stored run
 * lifecycle status: an active coordinator run whose tasks are all done still
 * needs `run_complete`.
 */
export function deriveRunStatus(run: Run, tasks: Task[]): Run["status"] {
  if (run.status === "planned") {
    return "planned";
  }

  const runTasks = tasks.filter((task) => task.runId === run.id);
  if (runTasks.length === 0) {
    if (run.status === "active") {
      return "active";
    }
    if (run.status === "done") {
      return "done";
    }
    if (run.status === "failed") {
      return "failed";
    }
    if (run.status === "cancelled") {
      return "cancelled";
    }
    return "pending";
  }
  if (runTasks.every((task) => task.status === "done")) {
    return "done";
  }
  if (runTasks.some((task) => ["planning", "approved", "claimed"].includes(task.status))) {
    return "active";
  }
  if (runTasks.some((task) => task.status === "failed")) {
    return "failed";
  }
  if (runTasks.every((task) => task.status === "cancelled")) {
    return "cancelled";
  }
  return "pending";
}

/**
 * True while a job has an unresolved operator decision, or an answered
 * decision is still waiting for durable resumed work. Terminal-looking run
 * and task rows must not auto-complete the job in either state.
 */
export function hasPendingOperatorWork(job: Job): boolean {
  return Boolean(job.orchestrator?.pendingReview || job.orchestrator?.needsResume);
}

/**
 * Classify a set of runs (and optionally tasks). A job is only "cleanly
 * complete" when there is real work and all of it succeeded. If anything ended
 * failed/dropped the close is dirty -- the orchestrator must surface it to the
 * operator instead of silently marking the job `completed` (#29).
 */
export function classifyTerminal(runs: Run[], tasks?: Task[]): TerminalClassification {
  const hasRuns = runs.length > 0;
  const runsTerminal = hasRuns && runs.every((r) => RUN_TERMINAL.has(r.status));
  const runsClean = hasRuns && runs.every((r) => r.status === "done");
  const runsFailed = runs.some((r) => r.status === "failed" || r.status === "cancelled");

  if (!tasks) {
    return { allTerminal: runsTerminal, allClean: runsClean, hasFailures: runsFailed };
  }

  // `every` is already true for an empty board, which is what the dropped
  // `tasks.length === 0 ||` said; `allClean` below has always relied on that.
  const tasksTerminal = tasks.every((t) => TASK_TERMINAL.has(t.status));
  const tasksClean = tasks.every((t) => t.status === "done" || t.status === "dropped");
  const tasksFailed = tasks.some((t) => t.status === "failed" || t.status === "cancelled");

  return {
    allTerminal: runsTerminal && tasksTerminal,
    allClean: runsClean && tasksClean,
    hasFailures: runsFailed || tasksFailed,
  };
}
