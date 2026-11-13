/**
 * Stamp, once more, the scheduled jobs the earlier passes could not source,
 * now reading the creator each job records (4.0.25).
 *
 * WHY. `2026-11-13-scheduled-job-origins` read only the creating session. A
 * job whose session row shows no origin, and whose transcript is gone so no
 * last turn can be read, kept none, though its recorded creator (`createdBy`,
 * which only the runtime writes) names the operator's own surface. This pass
 * runs the same stamping (`cron/origin-migration.ts`, `cronJobsToStamp`, which
 * asks `cronJobOrigin`, the function a run asks too), which now also reads the
 * creator: the operator's dashboard is the operator's, a job from a group or
 * from email a contact's, the more outside of the two when both the session
 * and the creator show one. A job from any other channel sender is left
 * unstamped: whether that sender is the channel's owner needs the channel
 * plugins, which load after migrations, so its run answers it
 * (`cron/creator-owner.ts`, `scheduledRunOrigin`). A job with neither stays
 * outside; a job already stamped is left as it is. It has its own id, so it
 * runs on a host that marked both earlier passes.
 */

import { createScheduledJobOriginsMigration } from "./2026-11-13-scheduled-job-origins.js";
import type { PlayerOneMigration } from "./types.js";

export const SCHEDULED_JOB_CREATOR_ORIGINS_MIGRATION_ID = "2026-11-13-scheduled-job-creator-origins";

export const migration: PlayerOneMigration = createScheduledJobOriginsMigration(
  undefined,
  SCHEDULED_JOB_CREATOR_ORIGINS_MIGRATION_ID,
);
