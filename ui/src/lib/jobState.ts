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
export function deriveJobState(job: JobSummary): JobState {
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
