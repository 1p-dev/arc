/**
 * What a session still has going: the one reading of it, shared by a
 * manager's halt (`session-branch-halt.ts`), which halts a session only when
 * it had something going, and by the notice that tells a manager a session
 * below it ended (`session-end-notice.ts`), which says nothing while the
 * session's work is not over: a turn end is not a work end.
 *
 * Pure: each caller counts in its own way. The halt counts what it removed
 * (the wakes, the queued inputs, the lock waits it left), the notice counts
 * what is there without touching it.
 */

/** One thing a session still has going, as a halt's result names it. */
export type PendingReason = "running" | "run below" | "timer" | "command" | "queued input" | "lock wait" | "run notice";

export type PendingWorkCounts = {
  /** Its own run is live. */
  running?: boolean;
  /** A session below it has a live run. */
  runBelow?: boolean;
  /** Its own timers and the one-shot tasks it scheduled (`session-wakes.ts`). */
  wakes: number;
  /** The background commands it started that are still running. */
  commands: number;
  /** The inputs queued for it that no run has taken yet. */
  queuedInputs: number;
  /** The lock queues it waits in. */
  lockWaits: number;
  /** Pending run-notice URLs the session minted (counted by halt; omitted by session-end-notice). */
  runNotices?: number;
};

export function pendingReasons(counts: PendingWorkCounts): PendingReason[] {
  return [
    counts.running ? "running" : counts.runBelow ? "run below" : undefined,
    counts.wakes > 0 ? "timer" : undefined,
    // A command still running is pending work too: its exit would wake the session.
    counts.commands > 0 ? "command" : undefined,
    counts.queuedInputs > 0 ? "queued input" : undefined,
    counts.lockWaits > 0 ? "lock wait" : undefined,
    (counts.runNotices ?? 0) > 0 ? "run notice" : undefined,
  ].filter((reason): reason is PendingReason => reason !== undefined);
}
