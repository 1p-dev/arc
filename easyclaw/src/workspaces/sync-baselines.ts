import { getOrchestrationDb as getDb, sqlParams } from "../easy-db/orchestration-store.js";

/**
 * Durable "this sync pair has been baselined" state (#467).
 *
 * ## What this table is
 *
 * THE record of whether a sync pair has a baseline. Two callers decide whether
 * the next bisync runs with `--resync`, and both answer from here:
 *
 *   - `firstBisync` (tools/workspace-sync.ts), keyed (jobId, remoteId, direction)
 *   - `workspaceMountHasSuccessfulSync` (tools/workspace-sync.ts), keyed mountId
 *
 * They used to answer by probing whether an old row still EXISTED in the
 * `sync_operations` log, which made a disposable, high-churn log row
 * load-bearing state and forced a never-delete floor onto that table's
 * retention (#463). Phase 1 of #467 wrote this table alongside the log and
 * compared the two on every read, live, for ten days with no disagreement.
 * Phase 2 made it the authority: the log is now honestly age-prunable and the
 * floor is gone (../infra/db-maintenance/sync-operations-retention.ts).
 *
 * ## Why our own record is still needed when rclone can be asked
 *
 * #556/#559 ask rclone whether it holds a prior listing for the pair before
 * re-baselining. That probe is the RESCUE, not the record, and the two are
 * deliberately asymmetric:
 *
 *   - this table says baselined  -> no resync, rclone is not asked;
 *   - this table says not        -> ask rclone; rclone says yes -> no resync.
 *
 * So a re-baseline needs BOTH to be absent. Resync is the dangerous operation
 * (it imposes rclone's path1-wins conflict resolution on live files), and the
 * probe is fail-safe TOWARDS "not baselined" -- any rc error answers no. Making
 * rclone the sole authority would therefore let a transient rc failure
 * re-baseline a live pair. Two independent absences is the property.
 *
 * That is also why the readers below THROW on a database error rather than
 * answering false: "not baselined" is the direction that leads to a resync, and
 * a database that cannot be read is not a state in which to decide one. A
 * failed read fails the sync, loudly, and moves nothing.
 *
 * The write is best-effort (it must never fail the sync that produced it). A
 * dropped write costs one probe on the next pass, which rclone's own listing
 * answers; it cannot cost a needless resync.
 */

/**
 * Unit separator. MUST stay identical to the `char(31)` the backfill SQL below
 * uses, and to the group key in infra/db-maintenance/sync-operations-retention.ts: a key written at
 * runtime has to match the one the backfill produced for the same pair, or the
 * two would never line up. Written as an escape rather than a literal control
 * byte so it survives editing and stays visible in review.
 */
const KEY_SEP = "\u001F";

/**
 * Identity of a baseline.
 *
 * The same grouping the retention uses: the mountId when there is one, else the
 * job-path triple. A workspace can mount the same remote more than once, so
 * (jobId, remoteId, direction) is NOT unique across mounts and must not be the
 * key -- that would merge two mounts into a single baseline and let one mount's
 * success suppress a resync the other still needs.
 */
export function syncBaselineKey(params: {
  jobId: string;
  remoteId: string;
  direction: string;
  mountId?: string | null;
}): string {
  if (params.mountId) return params.mountId;
  return `${params.jobId}${KEY_SEP}${params.remoteId}${KEY_SEP}${params.direction}`;
}

/**
 * Record that this pair has completed a sync successfully. Idempotent: a later
 * success just moves `baselinedAt` forward. Best-effort -- a baseline write must
 * never fail the sync that produced it, and a dropped write is rescued by the
 * rclone probe on the next pass (see the header), so it cannot cause a resync.
 */
export function recordSyncBaseline(params: {
  jobId: string;
  remoteId: string;
  direction: string;
  mountId?: string | null;
  baselinedAt: string;
}): void {
  try {
    getDb()
      .prepare(
        `INSERT INTO sync_baselines (key, jobId, remoteId, direction, mountId, baselinedAt)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET baselinedAt = excluded.baselinedAt`,
      )
      .run(
        ...sqlParams(
          syncBaselineKey(params),
          params.jobId,
          params.remoteId,
          params.direction,
          params.mountId ?? null,
          params.baselinedAt,
        ),
      );
  } catch (err) {
    console.warn(`[sync-baselines] failed to record baseline: ${(err as Error).message}`);
  }
}

/**
 * Does a baseline exist for this job+remote in this direction? Answers
 * `firstBisync` on the job path.
 *
 * Throws on a database error. See the header: false is the direction that
 * leads to a resync, and it must come from a row that is genuinely absent.
 */
export function hasSyncBaselineForPair(jobId: string, remoteId: string, direction: string): boolean {
  return Boolean(
    getDb()
      .prepare(
        "SELECT 1 AS hit FROM sync_baselines WHERE jobId = ? AND remoteId = ? AND direction = ? LIMIT 1",
      )
      .get(jobId, remoteId, direction),
  );
}

/**
 * Does a baseline exist for this mount? Answers `workspaceMountHasSuccessfulSync`.
 * Throws on a database error, for the reason above.
 */
export function hasSyncBaselineForMount(mountId: string): boolean {
  return Boolean(
    getDb().prepare("SELECT 1 AS hit FROM sync_baselines WHERE mountId = ? LIMIT 1").get(mountId),
  );
}

/**
 * Forget the sync state for a mount, remote or workspace that has gone away.
 *
 * Called from every detach path (removing a mount, deleting a workspace,
 * disconnecting a remote, deleting an agent). Two reasons, and the second is the
 * one that is easy to miss:
 *
 * 1. Without this the tables accumulate orphans forever. Re-attaching generates a
 *    fresh mountId/remoteId, so nothing ever reads the old rows again, and mai
 *    had 13 mounts' worth of history against a single live mount.
 * 2. `sync_baselines` is the authority for "do not resync this pair". A baseline
 *    that outlives its mount is a stale claim waiting for an id to be reused,
 *    and the only safe lifetime for that claim is the mount's own.
 *
 * Deleting is also the safe direction on its own merits: a disconnection gap
 * invalidates rclone's stored listing state for the pair, so if an id ever were
 * reused, a fresh baseline is what we would want rather than a stale one.
 */
export function forgetSyncStateForMount(mountId: string): void {
  runForget("mountId", [
    ["DELETE FROM sync_baselines WHERE mountId = ?", mountId],
    ["DELETE FROM sync_operations WHERE mountId = ?", mountId],
  ]);
}

export function forgetSyncStateForRemote(remoteId: string): void {
  runForget("remoteId", [
    ["DELETE FROM sync_baselines WHERE remoteId = ?", remoteId],
    ["DELETE FROM sync_operations WHERE remoteId = ?", remoteId],
  ]);
}

/**
 * Workspace-scoped forget. The mount path records the workspace id in `jobId`,
 * so that column is the workspace handle for mount-attached rows.
 */
export function forgetSyncStateForWorkspace(workspaceId: string): void {
  runForget("workspaceId", [
    ["DELETE FROM sync_baselines WHERE jobId = ?", workspaceId],
    ["DELETE FROM sync_operations WHERE jobId = ?", workspaceId],
  ]);
}

function runForget(scope: string, statements: Array<[string, string]>): void {
  try {
    const db = getDb();
    for (const [sql, param] of statements) {
      db.prepare(sql).run(param);
    }
  } catch (err) {
    // Best-effort: losing a cleanup must never fail the detach the user asked
    // for. The rows left behind are inert, just untidy.
    console.warn(`[sync-baselines] failed to forget sync state by ${scope}: ${(err as Error).message}`);
  }
}
