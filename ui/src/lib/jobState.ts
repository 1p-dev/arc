// Derived job state -- the single source of truth for "what is this job
// actually doing right now", shared by the job list and the job detail page.
//
// job.status on the wire stays intentionally coarse. That
// flattens several distinct live states the operator needs to tell apart:
// a job actively working, one parked awaiting an operator answer
// (pendingReview), one the orchestrator is recovering (needsResume), one it
// gave up on or parked for review (bailedOutAt / needsOperatorAt), and one
// that's simply idle. This helper folds
// status + orchestrator flags + run freshness into one labelled state so the
// UI renders it consistently everywhere.

import type { JobSummary } from "@/gateway/jobsApi";

export type JobStateKey =
  | "working"
  | "needs_input"
  | "recovering"
  | "attention"
  | "paused"
  | "completed"
  | "completed_with_failures"
  | "cancelled"
  | "archived";

export type JobStateTone =
  | "running"   // green   -- live work
  | "input"     // amber   -- waiting on the operator
  | "info"      // blue    -- recovering
  | "failed"    // red     -- needs attention
  | "idle"      // warning -- paused
  | "muted";    // grey    -- terminal

export interface JobState {
  key: JobStateKey;
  /** Short chip label. */
  label: string;
  tone: JobStateTone;
  /** Longer hover title. */
  title: string;
}

// A Run stays status="active" until something explicitly sets it done/failed,
// so a crashed coordinator from days ago still trips runsActive>0. Real
// "working now" requires open runs, no pending resume, and a sign of life
// within the window. Kept in sync with the orchestrator's own staleness view.
const ACTIVE_STALE_MS = 15 * 60 * 1000;

// How fresh a WORKER session's lastActiveAt must be to count as "a worker is
// running right now" for the badge. Deliberately tighter than ACTIVE_STALE_MS:
// this exists to stop the badge saying "Paused" while the team panel visibly
// shows a live worker (#114), so it should reflect current activity, not
// recent history. Generous enough to absorb the caller's poll interval.
const WORKER_ACTIVE_FRESH_MS = 2 * 60 * 1000;

export interface DeriveJobStateOptions {
  /**
   * Freshest `lastActiveAt` across the job's WORKER sessions (the same signal
   * the team panel's green activity dot uses). When it is fresh, an otherwise
   * "Paused" job renders as worker-active instead: the coordinator being idle
   * while a worker executes is normal orchestration, not a paused job (#114).
   * Optional -- surfaces without session data (the jobs list) omit it and keep
   * the coordinator-only derivation.
   */
  workerLastActiveAt?: string | null;
}

export function isActuallyRunning(job: JobSummary): boolean {
  if ((job.counts?.runsActive ?? 0) === 0) return false;
  if (job.orchestrator?.needsResume === true) return false;
  if (job.orchestrator?.pendingReview) return false;
  if (job.orchestrator?.needsOperatorAt) return false;
  if (job.orchestrator?.bailedOutAt) return false;
  const lastTouchedAt = new Date(job.updatedAt).getTime();
  if (!Number.isFinite(lastTouchedAt)) return false;
  return Date.now() - lastTouchedAt < ACTIVE_STALE_MS;
}

/**
 * Resolve the single display state for a job. Priority order matters:
 * terminal states first, then the attention-grabbing live states
 * (needs_input / attention / recovering) ahead of the ordinary
 * working/paused split, because those are the ones the operator must act on.
 */
export function deriveJobState(job: JobSummary, opts?: DeriveJobStateOptions): JobState {
  // Archived wins over everything -- the operator explicitly tucked it
  // away; honour that even if a stale pendingReview is still attached.
  if (job.status === "archived") {
    return { key: "archived", label: "Archived", tone: "muted", title: "Archived job" };
  }

  // Operator-action signals (pendingReview / bailedOutAt / needsOperatorAt) outrank the
  // wire-level status. A coordinator that asked a question and then the
  // job closed leaves pendingReview set on a completed row -- showing it
  // as "Completed" hides the unanswered question. Keep them surfaced as
  // "Needs input" / "Needs attention" until the operator resolves or
  // archives the job. Matches the server-side jobInView authority.
  const orch = job.orchestrator;
  if (orch?.bailedOutAt || orch?.needsOperatorAt) {
    const reason = orch.needsOperatorReason?.trim() || orch.needsResumeReason?.trim();
    return {
      key: "attention",
      label: "Needs attention",
      tone: "failed",
      title: reason || "The orchestrator parked this job for manual attention.",
    };
  }
  if (orch?.pendingReview) {
    const summary = orch.pendingReview.summary?.trim();
    return {
      key: "needs_input",
      label: "Needs input",
      tone: "input",
      title: summary
        ? `Awaiting operator decision: ${summary}`
        : "Awaiting an operator decision before it can continue.",
    };
  }

  if (job.status === "completed") {
    if ((job.counts?.tasksFailed ?? 0) > 0) {
      return {
        key: "completed_with_failures",
        label: "Completed with failures",
        tone: "failed",
        title: `Completed, but ${job.counts?.tasksFailed} task(s) failed`,
      };
    }
    return { key: "completed", label: "Completed", tone: "muted", title: "Completed" };
  }

  if (job.status === "cancelled") {
    return { key: "cancelled", label: "Cancelled", tone: "failed", title: "Cancelled by operator or orchestration control" };
  }

  // status === "active" from here -- only "recovering" / "working" /
  // "paused" remain, since the operator-action states are handled above.
  if (orch?.needsResume) {
    return {
      key: "recovering",
      label: "Recovering",
      tone: "info",
      title: orch.needsResumeReason?.trim() || "The orchestrator is resuming this job.",
    };
  }
  if (isActuallyRunning(job)) {
    return { key: "working", label: "Working now", tone: "running", title: "Actively working" };
  }
  // A live worker session outranks "Paused": the coordinator sitting idle
  // while a worker executes is normal orchestration, and the badge saying
  // "Paused" next to a visibly-running worker reads as a contradiction (#114).
  const workerAt = opts?.workerLastActiveAt ? Date.parse(opts.workerLastActiveAt) : Number.NaN;
  if (Number.isFinite(workerAt) && Date.now() - workerAt < WORKER_ACTIVE_FRESH_MS) {
    return {
      key: "working",
      label: "Worker active",
      tone: "running",
      title: "A worker session is running right now. The coordinator is idle and picks up when the worker reports back.",
    };
  }
  return { key: "paused", label: "Paused", tone: "idle", title: "Active but idle -- no live run right now." };
}

/**
 * Is this derived state an "active" (non-terminal) one -- the job is live,
 * needs the operator, recovering, or paused-but-open? Shared by the jobs list
 * and the Automations hub so both decide "show the live treatment"
 * (e.g. the rotating border) the same way.
 */
export function isActiveJobStateKey(key: JobStateKey): boolean {
  return key === "working" || key === "needs_input" || key === "attention"
    || key === "recovering" || key === "paused";
}

/**
 * Which lifecycle actions the operator may take on a job right now. Derived
 * here, next to the state itself, so the job page and anything else offering
 * these controls agree on when each one applies, and so an action is only ever
 * offered where the runtime will actually accept it. A control the server is
 * certain to refuse is worse than no control: the operator clicks and gets an
 * error for a decision the UI could have made for them.
 */
export interface JobActionAvailability {
  /**
   * Stop the work. Cancellation is cooperative and reversible: it flips
   * statuses and asks the workers to stop, but deletes no run, task, session or
   * workspace, so a stopped job can be resumed. Only a live job has anything to
   * stop.
   */
  canStop: boolean;
  /**
   * Pick the work back up. The two states an operator resumes from are a job
   * they stopped, and one the orchestrator parked for manual attention (bailed
   * out or needs-operator). A job waiting on an answer is NOT one of them: the
   * question has to be answered, and resume refuses it outright rather than
   * resuming into the same blocked decision.
   */
  canResume: boolean;
  /**
   * Mark the job done: an achieved objective, or one deliberately ended. The
   * runtime closes only an active job and refuses anything already completed,
   * cancelled or archived, so the control follows that rule.
   */
  canClose: boolean;
}

export function jobActionAvailability(job: JobSummary): JobActionAvailability {
  const isActive = job.status === "active";
  const awaitingInput = Boolean(job.orchestrator?.pendingReview);
  const parkedForOperator = deriveJobState(job).key === "attention";
  return {
    canStop: isActive,
    canResume: !awaitingInput && (job.status === "cancelled" || parkedForOperator),
    canClose: isActive,
  };
}

/** Tailwind classes for the small round status dot, by tone. */
export function jobStateDotClass(tone: JobStateTone): string {
  switch (tone) {
    case "running": return "bg-success shadow-[0_0_4px_hsl(var(--success))]";
    case "input":   return "bg-warning shadow-[0_0_4px_hsl(var(--warning))]";
    case "info":    return "bg-info";
    case "failed":  return "bg-destructive";
    case "idle":    return "bg-warning/70";
    case "muted":   return "bg-muted-foreground/40";
  }
}

/** Tailwind classes for the soft-tinted state chip, by tone. */
export function jobStateChipClass(tone: JobStateTone): string {
  switch (tone) {
    case "running": return "bg-success/15 text-success";
    case "input":   return "bg-warning/15 text-warning";
    case "info":    return "bg-info/15 text-info";
    case "failed":  return "bg-destructive/15 text-destructive";
    case "idle":    return "bg-warning/10 text-warning";
    case "muted":   return "bg-muted-foreground/15 text-muted-foreground";
  }
}
