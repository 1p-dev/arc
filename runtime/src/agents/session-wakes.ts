/**
 * The pending wakes a session set for itself, which a manager's stop removes
 * so the stop holds (`session-branch-halt.ts`).
 *
 * A halted manager's own `timer` fired ten minutes after the halt, read its
 * stopped worker as stalled, replaced it and finished the cancelled work (arc
 * run 1 on mai, 2026-11-10). A wake of the session's own is a job bound to it
 * that no person asked for, and that is either:
 *
 * - a `timer` (`sessionInput`), whatever its schedule: `tools/timer-tool.ts`
 *   binds it to the caller's own key and stamps no creator, and a repeating
 *   one wakes a halted session as surely as a one-shot (re-check of the lane
 *   F review, finding 1(a));
 * - a one-shot task (`schedule.kind: "at"`) the session's agent created with
 *   `oc_cron`, which binds it to the session and stamps `createdBy` only when
 *   the turn had a person behind it.
 *
 * Left, always (arc lane F review, finding 1): a job with a `createdBy`, which
 * a person asked for, in a channel or from the dashboard (the gateway stamps
 * the dashboard's identity on `cron.add`); a recurring task, a standing
 * schedule; and anything bound to another session, matched exactly: a thread
 * of the session is another key.
 */
export type ScheduledJobLike = {
  id?: unknown;
  sessionKey?: unknown;
  createdBy?: unknown;
  schedule?: { kind?: unknown } | null;
  payload?: { kind?: unknown } | null;
};

export function isSessionWake(job: ScheduledJobLike, sessionKey: string): boolean {
  if (!sessionKey || typeof job.sessionKey !== "string" || job.sessionKey !== sessionKey) {
    return false;
  }
  const askedForByAPerson = job.createdBy !== undefined && job.createdBy !== null;
  return !askedForByAPerson && (job.payload?.kind === "sessionInput" || job.schedule?.kind === "at");
}

/** The ids of the session's wakes among `jobs`, in order. */
export function sessionWakeIds(jobs: readonly ScheduledJobLike[], sessionKey: string): string[] {
  const ids: string[] = [];
  for (const job of jobs) {
    if (typeof job.id === "string" && job.id && isSessionWake(job, sessionKey)) {
      ids.push(job.id);
    }
  }
  return ids;
}
