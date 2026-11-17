import type { CronJob, CronJobCreate } from "../cron/types.js";

/**
 * The pending wakes a session set for itself, which a manager's stop removes
 * so the stop holds (`session-branch-halt.ts`), and which a session that takes
 * its position over has again (`team-chat/position-takeover.ts`).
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

/**
 * A wake a halt removed, kept on the halted session's row
 * (`SessionEntry.haltedWakes`) so that a session taking its position over can
 * have it again (Frank, 2026-11-17: in test 3 of the Arc protocol a halt
 * removed the wake a manager had set for its deadline, and nothing told its
 * replacement a deadline existed). The job as it can be added again, bound to
 * no session, with only the callbacks it had left, and when it was next due.
 */
export type HaltedWake = {
  dueAtMs?: number;
  job: Omit<CronJobCreate, "sessionKey" | "createdBy" | "state">;
};

/** A removed wake as the halted session's row keeps it. */
export function haltedWakeOf(job: CronJob): HaltedWake {
  const { id: _id, createdAtMs: _c, updatedAtMs: _u, state, sessionKey: _k, createdBy: _b, ...kept } = job;
  // A repeating timer keeps only the callbacks it had left.
  const payload =
    kept.payload.kind === "sessionInput"
      ? { ...kept.payload, maxRuns: Math.max(1, kept.payload.maxRuns - (state.completedRuns ?? 0)) }
      : kept.payload;
  return {
    ...(typeof state.nextRunAtMs === "number" ? { dueAtMs: state.nextRunAtMs } : {}),
    job: { ...kept, payload },
  };
}

/** What a wake says when it fires: a timer's message to the agent, or a task's. */
export function wakeText(wake: Pick<HaltedWake, "job">): string {
  const payload = wake.job.payload;
  return payload.kind === "sessionInput"
    ? payload.systemMessage
    : payload.kind === "agentTurn"
      ? payload.message
      : payload.text;
}

/**
 * When a wake is due: a one-shot at its own time, which a scheduler's retry
 * backoff does not move, and anything else when the scheduler had it next.
 */
export function wakeDueAtMs(wake: HaltedWake): number | undefined {
  if (wake.job.schedule.kind === "at") {
    const at = Date.parse(wake.job.schedule.at);
    return Number.isFinite(at) ? at : wake.dueAtMs;
  }
  return wake.dueAtMs;
}

/** A session, as a take-over names the old holder and the one that took its position over. */
export type WakeOwner = { sessionKey: string; agentId: string };

/**
 * Bound to `to` in place of `from`: the job's owner always, and its target and
 * agent only where they named the old holder. A wake a manager set to reach
 * another session keeps reaching that session, as the agent it named.
 */
function boundTo<T extends { sessionTarget: CronJob["sessionTarget"]; agentId?: string }>(
  job: T,
  from: WakeOwner,
  to: WakeOwner,
): T & { sessionKey: string } {
  const namedOld = job.sessionTarget.toLowerCase() === `session:${from.sessionKey}`.toLowerCase();
  return {
    ...job,
    ...(job.agentId !== undefined && job.agentId === from.agentId ? { agentId: to.agentId } : {}),
    sessionKey: to.sessionKey,
    sessionTarget: namedOld ? `session:${to.sessionKey}` : job.sessionTarget,
  };
}

/**
 * A removed wake, for the session that took its position over: the job to add
 * again, or `passed` for a one-shot whose time went by while the position was
 * empty, which is told rather than fired late.
 */
export function wakeAgainFor(
  wake: HaltedWake,
  owners: { from: WakeOwner; to: WakeOwner },
  nowMs: number,
): { kind: "set"; job: CronJobCreate } | { kind: "passed" } {
  const due = wakeDueAtMs(wake);
  if (wake.job.schedule.kind === "at" && (due === undefined || due <= nowMs)) {
    return { kind: "passed" };
  }
  return { kind: "set", job: boundTo(wake.job, owners.from, owners.to) };
}

/** The patch that moves a live wake of an ended session to the session that took its position over. */
export function rebindPatch(
  job: Pick<CronJob, "sessionTarget" | "agentId">,
  owners: { from: WakeOwner; to: WakeOwner },
): Pick<CronJob, "sessionKey" | "sessionTarget"> & { agentId?: string } {
  const bound = boundTo({ sessionTarget: job.sessionTarget, agentId: job.agentId }, owners.from, owners.to);
  return {
    sessionKey: bound.sessionKey,
    sessionTarget: bound.sessionTarget,
    ...(bound.agentId !== undefined ? { agentId: bound.agentId } : {}),
  };
}
