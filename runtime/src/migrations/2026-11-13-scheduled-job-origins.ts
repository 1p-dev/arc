/**
 * Give every scheduled job an older build created the origin of whoever
 * created it, once (4.0.25: a scheduled job acts as whoever created it).
 *
 * WHY. `2026-11-13-message-origin-stamps` stamped only a timer's callback and
 * a job that wakes the main session. Most scheduled jobs are isolated runs
 * (`agentTurn`), and on a host that ran it they kept no origin, so the
 * operator's own scheduled tasks counted as outside. This pass reads every
 * payload kind (`cron/origin-migration.ts`, `cronJobsToStamp`): the origin
 * the creating session shows (`readSourceSessionOrigin`), and the operator's
 * for a job the dashboard's own scheduler made with no session of its own. A
 * job with neither stays without one, outside on each turn it starts. A job
 * that has an origin is left as it is, so it runs on a host whose first pass
 * is already marked, and a second run stamps nothing twice.
 *
 * ONE HALF. The jobs live in the cron store, a file outside the runner's
 * transaction written through an asynchronous writer, so `prepare` stamps them
 * and saves the store before the cron service loads it. `run` has nothing
 * left to do in 1p.db. `verify` answers from the store: nothing left that a
 * creator could stamp.
 */

import { readSourceSessionOrigin } from "../agents/turn-origin.js";
import { loadConfig } from "../config/config.js";
import { isCronCreatorChannelOwner } from "../cron/creator-owner.js";
import { cronJobsToStamp, stampCronJobOrigins } from "../cron/origin-migration.js";
import { loadCronStore, resolveCronStorePath, saveCronStore } from "../cron/store.js";
import type { CronJobCreatedBy } from "../cron/types.js";
import type { MessageOrigin } from "../sessions/message-origin.js";
import type { PlayerOneMigration, PlayerOneMigrationContext } from "./types.js";

export const SCHEDULED_JOB_ORIGINS_MIGRATION_ID = "2026-11-13-scheduled-job-origins";

/** What `prepare` leaves for `run` and `verify`: how many jobs a creator could still stamp. */
type Prepared = { cronJobsLeft: number };

export type ScheduledJobOriginsDeps = {
  sourceOrigin: (sessionKey: string) => MessageOrigin | undefined;
  /** Is a job's channel creator on that channel's owner list (`cron/creator-owner.ts`)? */
  isChannelOwner?: (createdBy: CronJobCreatedBy) => boolean;
  cronStorePath: () => string;
};

const defaultDeps: ScheduledJobOriginsDeps = {
  sourceOrigin: readSourceSessionOrigin,
  isChannelOwner: (createdBy) => isCronCreatorChannelOwner(loadConfig(), createdBy),
  cronStorePath: () => resolveCronStorePath(loadConfig().cron?.store),
};

function readPrepared(context: PlayerOneMigrationContext): Prepared | undefined {
  const prepared = context.prepared as Prepared | undefined;
  return prepared && typeof prepared.cronJobsLeft === "number" ? prepared : undefined;
}

export function createScheduledJobOriginsMigration(
  deps: ScheduledJobOriginsDeps = defaultDeps,
  id: string = SCHEDULED_JOB_ORIGINS_MIGRATION_ID,
): PlayerOneMigration {
  return {
    id,
    introducedIn: "4.0.25",
    kind: "boot-once",
    prepare: async ({ log }) => {
      const storePath = deps.cronStorePath();
      const store = await loadCronStore(storePath);
      const stamped = stampCronJobOrigins(store.jobs, deps.sourceOrigin, deps.isChannelOwner);
      if (stamped > 0) {
        await saveCronStore(storePath, store);
        log.info(`${id}: stamped ${stamped} scheduled job(s) with their creator's origin`);
      }
      return {
        cronJobsLeft: cronJobsToStamp(store.jobs, deps.sourceOrigin, deps.isChannelOwner).length,
      } satisfies Prepared;
    },
    run: (context) => {
      if (!readPrepared(context)) {
        throw new Error("scheduled job origins: the scheduled jobs were not prepared on this boot");
      }
    },
    verify: (context) => readPrepared(context)?.cronJobsLeft === 0,
  };
}

export const migration: PlayerOneMigration = createScheduledJobOriginsMigration();
