/**
 * The runtime can still report a run as active for a moment after its end
 * frame: its abort controller is cleaned up after the frame is sent. A chat
 * that adopted that reading revived the run it had just ended, and its
 * end-of-run re-fetch then skipped the overlay clear, so the finished reply
 * drew a second time below the next message (T-614c41700827). Every path that
 * applies a session activity snapshot asks this first.
 *
 * A queued turn and a tool continuation are kept: both are the next turn
 * really on its way, not the ended one.
 */
export const STALE_POST_END_ACTIVITY_MS = 5_000;

export interface PostEndActivityReading {
  active: boolean;
  state: string;
}

export function isStalePostEndActivity(
  activity: PostEndActivityReading,
  local: { isRunning: boolean; runClearedAt: number; now: number },
): boolean {
  if (!activity.active || local.isRunning) return false;
  if (activity.state === "queued" || activity.state === "tool_continuation") return false;
  const sinceEnd = local.now - local.runClearedAt;
  return Number.isFinite(sinceEnd) && sinceEnd >= 0 && sinceEnd < STALE_POST_END_ACTIVITY_MS;
}
