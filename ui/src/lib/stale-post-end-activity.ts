/**
 * The runtime can still report a run as active for a moment after its end
 * frame: its abort controller is cleaned up after the frame is sent. A chat
 * that adopted that reading revived the run it had just ended, and its
 * end-of-run re-fetch then skipped the overlay clear, so the finished reply
 * drew a second time below the next message (T-614c41700827). Every path that
 * applies a session activity snapshot asks this first.
 *
 * A reading that names another run than the one just ended is a new run and
 * is applied at once, as are a queued turn and a tool continuation: they are
 * the next turn really on its way. Only a reading that names the ended run, or
 * where either id is unknown, is held, and only for a short window.
 */
export const STALE_POST_END_ACTIVITY_MS = 5_000;

export interface PostEndActivityReading {
  active: boolean;
  state: string;
  activeRunId?: string | null;
}

/** The last run this chat cleared: which one, when known, and in which chat. */
export interface ClearedRun {
  sessionKey: string | null;
  runId: string | null;
  at: number;
}

/**
 * apply: a reading to act on. ended-run: the run just ended, still reported
 * active. ambiguous: inside the window with no run identity to tell; worth
 * reading again once the window closes.
 */
export type PostEndActivityVerdict = "apply" | "ended-run" | "ambiguous";

export function classifyPostEndActivity(
  activity: PostEndActivityReading,
  local: {
    isRunning: boolean;
    runClearedAt: number;
    clearedRun: ClearedRun | null;
    sessionKey: string | null;
    now: number;
  },
): PostEndActivityVerdict {
  if (!activity.active || local.isRunning) return "apply";
  if (activity.state === "queued" || activity.state === "tool_continuation") return "apply";
  const sinceEnd = local.now - local.runClearedAt;
  if (!Number.isFinite(sinceEnd) || sinceEnd < 0 || sinceEnd >= STALE_POST_END_ACTIVITY_MS) return "apply";
  const cleared = local.clearedRun;
  const endedRunId =
    cleared && cleared.at === local.runClearedAt && cleared.sessionKey === local.sessionKey
      ? cleared.runId
      : null;
  if (endedRunId && activity.activeRunId) {
    return activity.activeRunId === endedRunId ? "ended-run" : "apply";
  }
  return "ambiguous";
}
