/**
 * Which attempt a task event belongs to, and which attempts already have a
 * terminal result nothing may overwrite.
 *
 * The 0.3.206 integration probe, finding 4. At 21:24:49Z the operator stopped a
 * worker and the terminal release wrote `Worker stopped by the operator.`,
 * correctly. At 21:24:56Z the same worker's turn -- which survived the exec
 * SIGTERM and carried on for seven seconds -- called `task_fail`, and the
 * durable row became "`sleep 90` was aborted by SIGTERM before completion".
 * The coordinator's notice was unaffected (the wake dedupe below caught the
 * repeat), but the task board now read as a worker fault for an ending nobody's
 * code caused, which is exactly the misreading A3 was written to stop.
 *
 * So a released attempt is remembered, and the task tools refuse a report that
 * belongs to it. The key is the attempt rather than the session: a worker
 * session is reused, and a genuine later claim of the same task is a different
 * attempt whose report must land normally.
 */

import type { Task } from "../../orchestration/types.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

/**
 * Which attempt a task event belongs to. `recoveryAttempts` alone is not
 * enough: `task_retry` puts a task back on the board without bumping it, so a
 * coordinator-driven second run would share the first run's number. The claim
 * timestamp moves on every `task_claim`, which is exactly what a new attempt
 * is, and the pair covers the orchestrator's own resets too.
 */
export function taskAttemptKey(task: Pick<Task, "recoveryAttempts" | "claimedAt">): string {
  return `${task.recoveryAttempts ?? 0}@${task.claimedAt ?? "unclaimed"}`;
}

/**
 * How long a released attempt stays refused. Longer than the seconds a stopped
 * turn takes to notice, and harmless past that: a task the coordinator hands
 * out again is claimed afresh, which is a new attempt key and not this one.
 */
const RELEASED_TTL_MS = 60 * 60_000;

type ReleasedAttempt = { result: string; at: number };

// Process-wide, and behind the global singleton for the same reason the
// coordinator-wake tracker is: the plugin loader evaluates runtime modules a
// second time behind the seam, and a module-local map would let one evaluation
// mark what the other never reads.
const RELEASED: Map<string, ReleasedAttempt> = resolveGlobalSingleton(
  Symbol.for("player-one.jobs.task-attempt.released"),
  () => new Map<string, ReleasedAttempt>(),
);

function keyFor(taskId: string, attempt: string): string {
  return `${taskId}:${attempt}`;
}

function prune(now: number): void {
  for (const [key, entry] of RELEASED) {
    if (now - entry.at > RELEASED_TTL_MS) {
      RELEASED.delete(key);
    }
  }
}

/**
 * Record that this attempt already has its terminal result, written by
 * something other than the worker itself.
 */
export function markAttemptTerminallyReleased(
  task: Pick<Task, "id" | "recoveryAttempts" | "claimedAt">,
  result: string,
): void {
  const now = Date.now();
  prune(now);
  RELEASED.set(keyFor(task.id, taskAttemptKey(task)), { result, at: now });
}

/**
 * The result already recorded for this attempt, or null when the attempt is
 * the worker's to report. The task is read as it stands NOW: a re-claim moves
 * the attempt key, so a fresh attempt at the same task answers null.
 */
export function readReleasedAttemptResult(task: Pick<Task, "id" | "recoveryAttempts" | "claimedAt">): string | null {
  const now = Date.now();
  prune(now);
  return RELEASED.get(keyFor(task.id, taskAttemptKey(task)))?.result ?? null;
}

/** Test seam: the ledger is process-wide, so a suite must be able to empty it. */
export function clearReleasedAttempts(): void {
  RELEASED.clear();
}
