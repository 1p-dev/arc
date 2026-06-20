/**
 * Lightweight hook for "is this job currently asking for the operator's
 * attention?" Used by chat-side cards (task-event, etc.) that want to
 * suppress themselves when their owning job has already shown a louder
 * card (JobNeedsInputCard / the red "Needs attention" banner) for the
 * same situation. Avoids stacking three redundant cards on one parked
 * job.
 *
 * Reactive: uses useJobDetail under the hood, which polls every
 * POLL_INTERVAL AND subscribes to OrchestrationEvent for the matching
 * jobId. So when the coordinator parks the job (or the operator
 * answers and clears it), the returned key flips on the next refresh
 * and any consumer's render reacts.
 *
 * The returned `attentionSince` is the timestamp the attention was
 * raised -- callers use it to scope suppression to cards that arrived
 * AT OR AFTER that moment, preserving historical evidence (e.g. the
 * three successful task-event cards above a JobNeedsInputCard tell the
 * story; only events AFTER the park should hide).
 */
import { useMemo } from "react";

import { useJobDetail } from "@/gateway/jobsApi";
import { deriveJobState, type JobStateKey } from "@/lib/jobState";

export interface JobAttentionState {
  key: JobStateKey | null;
  /** ISO timestamp the attention was raised. Null when the job is not parked. */
  attentionSince: string | null;
}

export function useJobAttentionState(jobId: string | null): JobAttentionState {
  // useJobDetail no-ops cleanly on null jobId, so this is safe to call
  // unconditionally from a marker-card render that may not have a jobId.
  const { job } = useJobDetail(jobId);
  return useMemo<JobAttentionState>(() => {
    if (!job) return { key: null, attentionSince: null };
    const key = deriveJobState(job).key;
    const orch = job.orchestrator;
    const attentionSince =
      orch?.pendingReview?.requestedAt ??
      orch?.bailedOutAt ??
      orch?.needsOperatorAt ??
      null;
    return { key, attentionSince };
  }, [job]);
}

/**
 * Returns true if a task-event card belonging to `jobId` should be hidden
 * because the job is currently in an operator-attention state AND the
 * message arrived at-or-after the attention was raised.
 *
 * Fail-open: if we don't have an attention timestamp, or the message has
 * no createdAt, we render the card. Better to show a stale card briefly
 * than to hide a real signal.
 */
export function shouldSuppressTaskEvent(
  state: JobAttentionState,
  messageCreatedAt: string | number | Date | null | undefined,
): boolean {
  if (state.key !== "needs_input" && state.key !== "attention") return false;
  if (!state.attentionSince || !messageCreatedAt) return false;
  const since = new Date(state.attentionSince).getTime();
  const created = new Date(messageCreatedAt).getTime();
  if (!Number.isFinite(since) || !Number.isFinite(created)) return false;
  return created >= since;
}
