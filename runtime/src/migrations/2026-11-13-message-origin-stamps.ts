/**
 * Give the work an older build left waiting the origin of the session that
 * created it, once (4.0.25: every message carries one origin,
 * `sessions/message-origin.ts`).
 *
 * WHY. An older build queued messages from other sessions, set timers and
 * set jobs that wake the main session without an origin. Read with none, each
 * would be outside, the operator's own pending work included. So each takes
 * the origin its creating session shows (`readSourceSessionOrigin`: the one
 * its row was started with, else its last turn's, else the operator's for a
 * chat the operator's own turns have driven), the more outside of that and
 * its job's. Where no session shows one, the work keeps none: outside on each
 * turn it starts, and nothing is recorded on what it starts.
 *
 * TWO HALVES.
 *
 * - Timers and main-session jobs live in the cron store, a file outside the
 *   runner's transaction, written through an asynchronous writer. So
 *   `prepare` stamps them and saves the store, before the cron service loads
 *   it. A job that already has an origin is left as it is, so a repeated
 *   prepare stamps nothing twice.
 * - Queued messages live in `session_input_queue`, in 1p.db: `run` stamps
 *   them inside the runner's transaction.
 *
 * The marker the runner writes keeps both from running again, so work
 * created after this release without an origin keeps none. `verify` answers
 * from the data: nothing left that a session could stamp.
 */

import { queuedSessionInputsToStamp, stampQueuedSessionInputOrigins } from "../agents/session-input/store.js";
import { readSourceSessionOrigin } from "../agents/turn-origin.js";
import { loadConfig } from "../config/config.js";
import { isCronCreatorChannelOwner } from "../cron/creator-owner.js";
import { cronJobsToStamp, stampCronJobOrigins } from "../cron/origin-migration.js";
import { loadCronStore, resolveCronStorePath, saveCronStore } from "../cron/store.js";
import type { CronJobCreatedBy } from "../cron/types.js";
import type { MessageOrigin } from "../sessions/message-origin.js";
import type { PlayerOneMigration, PlayerOneMigrationContext } from "./types.js";

export const MESSAGE_ORIGIN_STAMPS_MIGRATION_ID = "2026-11-13-message-origin-stamps";

/** What `prepare` leaves for `run` and `verify`: how many jobs a session could still stamp. */
type Prepared = { cronJobsLeft: number };

type Deps = {
  sourceOrigin: (sessionKey: string) => MessageOrigin | undefined;
  /** Is a job's channel creator on that channel's owner list (`cron/creator-owner.ts`)? */
  isChannelOwner?: (createdBy: CronJobCreatedBy) => boolean;
  cronStorePath: () => string;
};

const defaultDeps: Deps = {
  sourceOrigin: readSourceSessionOrigin,
  isChannelOwner: (createdBy) => isCronCreatorChannelOwner(loadConfig(), createdBy),
  cronStorePath: () => resolveCronStorePath(loadConfig().cron?.store),
};

function readPrepared(context: PlayerOneMigrationContext): Prepared | undefined {
  const prepared = context.prepared as Prepared | undefined;
  return prepared && typeof prepared.cronJobsLeft === "number" ? prepared : undefined;
}

export function createMessageOriginStampsMigration(deps: Deps = defaultDeps): PlayerOneMigration {
  return {
    id: MESSAGE_ORIGIN_STAMPS_MIGRATION_ID,
    introducedIn: "4.0.25",
    kind: "boot-once",
    prepare: async ({ log }) => {
      const storePath = deps.cronStorePath();
      const store = await loadCronStore(storePath);
      const jobs = store.jobs;
      const stamped = stampCronJobOrigins(jobs, deps.sourceOrigin, deps.isChannelOwner);
      if (stamped > 0) {
        await saveCronStore(storePath, store);
        log.info(`message origins: stamped ${stamped} scheduled job(s) with their creator's origin`);
      }
      return { cronJobsLeft: cronJobsToStamp(jobs, deps.sourceOrigin, deps.isChannelOwner).length } satisfies Prepared;
    },
    run: (context) => {
      if (!readPrepared(context)) {
        throw new Error("message origins: the scheduled jobs were not prepared on this boot");
      }
      const stamped = stampQueuedSessionInputOrigins(context.db, deps.sourceOrigin);
      if (stamped > 0) {
        context.log.info(`message origins: stamped ${stamped} queued message(s) with their source's origin`);
      }
    },
    verify: (context) => {
      const prepared = readPrepared(context);
      return (
        prepared !== undefined &&
        prepared.cronJobsLeft === 0 &&
        queuedSessionInputsToStamp(context.db, deps.sourceOrigin).length === 0
      );
    },
  };
}

export const migration: PlayerOneMigration = createMessageOriginStampsMigration();
