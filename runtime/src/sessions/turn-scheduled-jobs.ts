/**
 * The scheduled jobs a turn descends from, by id: the job whose run it is, the
 * timer whose callback started it, the jobs whose events woke its heartbeat,
 * or the jobs a message it took was sent on behalf of. Read once with the
 * turn's origin (`agents/turn-origin.ts`), held with it for the run, and
 * copied onto every message the turn sends another session, as the origin is
 * (`sessions/message-origin.ts`, `turnProvenanceStamp`).
 *
 * It exists for one rule: a scheduled job's turn gives a coding harness work
 * only when the job's maker could start it
 * (`agents/harness-permissions/scheduled.ts`). Carried here, the rule sees
 * the job whatever the shape of the sending session's key: a job bound to a
 * chat runs under that chat's own key (the review of lane G, N1). A stamp can
 * only add jobs to judge, never take one away, so a caller naming more than
 * it ran for can only be refused more.
 */

/** The most job ids one turn carries; a longer list keeps its first ones. */
export const MAX_TURN_SCHEDULED_JOBS = 16;

/** The job ids in a stored or stated value: non-empty strings, once each, at most the limit. */
export function normalizeScheduledJobs(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return mergeScheduledJobs(value.filter((id): id is string => typeof id === "string"));
}

/** Pure. The union of job id lists, in order, trimmed and once each; undefined when it is empty. */
export function mergeScheduledJobs(...lists: ReadonlyArray<readonly string[] | undefined>): string[] | undefined {
  const merged: string[] = [];
  for (const list of lists) {
    for (const raw of list ?? []) {
      const id = raw.trim();
      if (id && !merged.includes(id) && merged.length < MAX_TURN_SCHEDULED_JOBS) {
        merged.push(id);
      }
    }
  }
  return merged.length > 0 ? merged : undefined;
}

/** The `scheduledJobs` field a message's provenance or a turn carries, or nothing when there are none. */
export function scheduledJobsStamp(jobs: readonly string[] | undefined): { scheduledJobs?: string[] } {
  const merged = mergeScheduledJobs(jobs);
  return merged ? { scheduledJobs: merged } : {};
}

/**
 * Pure. The job a scheduled event belongs to, from the context key the
 * scheduler enqueues it under (`cron:<jobId>`, `cron/service/timer.ts`; a
 * notice about the job adds a suffix, `cron:<jobId>:auto-disabled`), or none.
 */
export function scheduledJobOfEventContext(contextKey: string | null | undefined): string | undefined {
  const match = /^cron:([^:]+)/.exec(contextKey ?? "");
  return match?.[1]?.trim() || undefined;
}
