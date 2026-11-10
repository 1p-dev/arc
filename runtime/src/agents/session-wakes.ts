/**
 * The pending wakes a session set for itself, which a manager's stop removes
 * so the stop holds (`session-branch-halt.ts`).
 *
 * A halted manager's own `timer` fired ten minutes after the halt, read its
 * stopped worker as stalled, replaced it and finished the cancelled work (arc
 * run 1 on mai, 2026-11-10). Two kinds of scheduled job wake a session:
 *
 * - a `timer`: a `sessionInput` job bound to the session that set it
 *   (`tools/timer-tool.ts` binds it to the caller's own key, and lists and
 *   cancels by that key);
 * - a one-shot task (`schedule.kind: "at"`) bound to the session. `oc_cron`
 *   binds a task to the session that created it unless the call names
 *   another, so the binding is the creator in practice but not by proof. A
 *   one-shot bound to a stopped session is a follow-up of the stopped work
 *   either way.
 *
 * A recurring task bound to the session (`every`, `cron`) is a standing
 * schedule, usually the operator's, and is left. So is anything bound to
 * another session, matched exactly: a thread of the session is another key.
 */
export type ScheduledJobLike = {
  id?: unknown;
  sessionKey?: unknown;
  schedule?: { kind?: unknown } | null;
  payload?: { kind?: unknown } | null;
};

export function isSessionWake(job: ScheduledJobLike, sessionKey: string): boolean {
  if (!sessionKey || typeof job.sessionKey !== "string" || job.sessionKey !== sessionKey) {
    return false;
  }
  return job.payload?.kind === "sessionInput" || job.schedule?.kind === "at";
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
