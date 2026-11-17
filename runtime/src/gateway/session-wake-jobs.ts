/**
 * The scheduler's side of a session's own wakes (`agents/session-wakes.ts`):
 * the jobs a manager's halt removes, each kept as it can be set again, and
 * what a session that takes the halted session's position over gets of them
 * (Frank, 2026-11-17; `agents/team-chat/position-takeover.ts`). Only the
 * gateway holds the scheduler, so it calls these through the stopper it
 * registers (`session-run-stop.ts`).
 *
 * A job a person asked for, one with a `createdBy`, is never a wake, so it is
 * never removed, set again or moved here: it stays where its owner put it. A
 * disabled one (a one-shot that failed for good, say) is removed by a halt and
 * never passed on: it would not fire anyway.
 */
import {
  haltedWakeOf,
  type HaltedWake,
  isSessionWake,
  rebindPatch,
  sessionWakeIds,
  wakeAgainFor,
} from "../agents/session-wakes.js";
import type { CronJob, CronJobCreate, CronJobPatch } from "../cron/types.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";

const log = createSubsystemLogger("gateway/session-wakes");

/** The scheduler, as far as these need it. */
export type WakeJobs = {
  list: (opts: { includeDisabled: boolean }) => Promise<CronJob[]>;
  add: (input: CronJobCreate) => Promise<unknown>;
  update: (id: string, patch: CronJobPatch) => Promise<unknown>;
  remove: (id: string) => Promise<{ removed: boolean }>;
};

/**
 * Remove the session's own wakes among `jobs`, each kept as it can be set
 * again. Only one the scheduler says it removed is kept: `jobs` is read once
 * for a whole halt, and a one-shot that fired in the meantime is gone.
 */
export async function removeSessionWakes(
  cron: Pick<WakeJobs, "remove">,
  jobs: readonly CronJob[],
  sessionKey: string,
): Promise<{ wakes: string[]; removed: HaltedWake[] }> {
  const wakes = sessionWakeIds(jobs, sessionKey);
  const removed: HaltedWake[] = [];
  const byId = new Map(jobs.map((job) => [job.id, job]));
  for (const id of wakes) {
    const job = byId.get(id);
    const result = await cron.remove(id);
    if (job && result.removed && job.enabled !== false) {
      removed.push(haltedWakeOf(job));
    }
  }
  return { wakes, removed };
}

/** What a take-over did with the old holder's wakes. */
export type WakesTakenOver = {
  /** Removed by its halt and set again, now the new session's. */
  set: HaltedWake[];
  /** Still set when it ended, without a halt, and moved to the new session. */
  rebound: HaltedWake[];
  /** One-shots whose time went by while the position was empty: told, never fired late. */
  passed: HaltedWake[];
  /** Those its halt removed that could not be set again: the only copy left, for the new session to set itself. */
  failed: HaltedWake[];
  /** Live ones that could not be moved: still set for the old holder. */
  stuck: HaltedWake[];
  /** The old holder's live wakes could not be read, so none were moved. */
  liveUnread?: true;
};

/** Nothing passed on: a holder with no wakes, or none read. */
export const NO_WAKES_TAKEN_OVER: Readonly<WakesTakenOver> = {
  set: [],
  rebound: [],
  passed: [],
  failed: [],
  stuck: [],
};

/**
 * Give the session `toKey`, which took `fromKey`'s position over, the old
 * holder's wakes: the ones its halt removed (`halted`, taken off its row by the
 * claim) are set again, those still to come, and the live ones of a holder
 * that ended without a halt are moved. Each is its own add or update, so one
 * the scheduler refuses is named and the rest still come.
 */
export async function takeOverSessionWakes(
  cron: WakeJobs,
  params: { fromKey: string; toKey: string; halted: readonly HaltedWake[]; nowMs: number },
): Promise<WakesTakenOver> {
  const owners = {
    from: { sessionKey: params.fromKey, agentId: resolveAgentIdFromSessionKey(params.fromKey) },
    to: { sessionKey: params.toKey, agentId: resolveAgentIdFromSessionKey(params.toKey) },
  };
  const done: WakesTakenOver = { set: [], rebound: [], passed: [], failed: [], stuck: [] };
  const failed = (list: HaltedWake[], wake: HaltedWake, error: unknown) => {
    list.push(wake);
    log.warn("a wake was not passed to the session that took the position over", {
      evt: "position-wake-not-passed",
      from: params.fromKey,
      to: params.toKey,
      error: formatErrorMessage(error),
    });
  };
  for (const wake of params.halted) {
    const again = wakeAgainFor(wake, owners, params.nowMs);
    if (again.kind === "passed") {
      done.passed.push(wake);
      continue;
    }
    try {
      await cron.add(again.job);
      done.set.push(wake);
    } catch (error) {
      failed(done.failed, wake, error);
    }
  }
  let live: CronJob[] = [];
  try {
    live = (await cron.list({ includeDisabled: false })).filter(
      (job) => job.enabled !== false && isSessionWake(job, params.fromKey),
    );
  } catch (error) {
    done.liveUnread = true;
    log.warn("the old holder's live wakes could not be read", {
      evt: "position-wakes-not-read",
      from: params.fromKey,
      error: formatErrorMessage(error),
    });
  }
  for (const job of live) {
    try {
      await cron.update(job.id, rebindPatch(job, owners));
      done.rebound.push(haltedWakeOf(job));
    } catch (error) {
      failed(done.stuck, haltedWakeOf(job), error);
    }
  }
  return done;
}
