/**
 * A removed schedule leaves no Project membership behind.
 *
 * A cron job is filed as a `scheduled_task` entity when it is created (the
 * `oc_cron` tool calls `project.entity.created` right after `cron.add`, and
 * rolls the job back if that fails), so the Project it was created in lists it.
 * Removal had one unlink and it was in the wrong place: the tool's own `remove`
 * action. Every other way a job goes -- the `cron.remove` RPC, the `delete-self`
 * action, and a one-shot deleting itself after a successful run -- left the row
 * pointing at a job that no longer exists.
 *
 * The 0.3.208 shakedown of ai.host.example.com watched Testing's
 * `counts.scheduled_task` go 0 -> 3 in a single run and stay there
 * (abnormality 3): three jobs gone from `cron.list`, three membership rows
 * still linked, cleared by hand with `project.unlink`. It is the same leak
 * class as the long-known flow-membership orphan, which repeated in the same
 * run, and it is newer -- that Project had none before.
 *
 * So the unlink moves to where the removal is. All three store-level removals
 * call this, which makes the membership follow the job rather than the caller.
 * The boot reconciler (`projects/entity-links.ts`) still sweeps whatever slips
 * through, and it warns when it finds anything, because a non-zero count there
 * means something is still writing memberships for entities that do not exist.
 *
 * Never fatal: a Project store that cannot answer must not turn a successful
 * removal into a failed one, and the job is already gone from the cron store by
 * the time this runs. A failure is logged and left to the reconciler.
 */

import { deleteLinksForEntity } from "../../projects/store.js";
import type { CronServiceState } from "./state.js";

export function unlinkScheduledTaskFromProjects(state: CronServiceState, jobId: string): void {
  try {
    const removed = deleteLinksForEntity("scheduled_task", jobId);
    if (removed > 0) {
      state.deps.log.debug({ jobId, removed }, "cron: unlinked removed schedule from its project(s)");
    }
  } catch (err) {
    state.deps.log.warn(
      { jobId, error: String(err) },
      "cron: could not unlink removed schedule from its project(s); the boot reconciler will sweep it",
    );
  }
}
