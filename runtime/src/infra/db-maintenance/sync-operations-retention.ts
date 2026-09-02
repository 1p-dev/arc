import { getOrchestrationDb, sqlParams } from "../../easy-db/orchestration-store.js";

/**
 * Retention for `sync_operations`: a disposable operational log.
 *
 * The table had no retention and grew at a fixed rate forever: the periodic
 * poll in events/workspace-sync.ts inserts one row per mounted workspace per
 * minute (1,440/day) whether or not anything transfers. On mai it reached
 * 48,492 rows before #463 landed, 99.8% of them `bisync|done`.
 *
 * ## What this table is NOT (any more)
 *
 * Until #467 phase 2, specific old rows here were load-bearing: two call sites
 * treated the mere EXISTENCE of a `done` row as the permanent "this pair has
 * been baselined" sentinel, and losing one silently re-baselined a live mount
 * with rclone's path1-wins conflict resolution. So #463 had to keep the newest
 * `done` row per pair and per mount alive at ANY age -- a never-delete floor
 * inside a prune function, defended by trap tests, where nothing in the schema
 * said which rows were state.
 *
 * That fact now lives in `sync_baselines` (sync-baselines.ts), which both
 * readers answer from. This table is a log: the UI's recent history and
 * nothing else. It can be pruned to a per-group cap with no exceptions beyond
 * "never a row still running, never a row newer than `minAgeMs`". The floor
 * that guarded the one-time seed of the durable table from this log went with
 * that seed (retired 2026-08-29, every tenant past v0.3.163 had run it).
 *
 * ## Why this is NOT the domain_events predicate
 *
 * pruneDomainEvents() bounds its table with a flat global cap by `seq`, which is
 * right for an outbox. This one is per GROUP (a mount, or a job+remote+direction
 * triple for the job-path rows that carry no mountId), because the history
 * surfaces read per mount and a busy mount must not evict an idle one's recent
 * rows.
 *
 * What this keeps:
 *   - the newest `cap` rows per retention group;
 *   - every `running` row, which is still in flight;
 *   - anything newer than `minAgeMs`, so a row that has just completed cannot
 *     be pruned from under a caller still holding its operation id.
 */

/**
 * Rows retained per group. 50 is not a taste call: it is the largest bounded
 * request any reader can make. Both history surfaces (the workspace.mount.history
 * RPC and the workspace_cloud history tool) clamp with
 * `Math.min(Math.max(Number(limit) || 10, 1), 50)`, and the remaining readers ask
 * for 12 or 1. So 50 is the smallest cap that still answers every reader in full;
 * below it the UI would start showing a truncated history, above it we would be
 * keeping rows nothing can read.
 */
const DEFAULT_SYNC_OPERATION_CAP = 50;
/** Never prune a row this new, even beyond the cap. */
const DEFAULT_SYNC_OPERATION_MIN_AGE_MS = 60 * 60 * 1000; // 1h
/** Rows deleted per statement, with an event-loop yield between batches. */
const PRUNE_BATCH = 2_000;

/**
 * Retention group. Mount-attached rows group by mount; the job-path rows (which
 * are inserted without a mountId) group by the triple that identifies their sync
 * pair, so they cannot all collapse into one bucket keyed on NULL.
 */
const GROUP_KEY_SQL = "COALESCE(mountId, jobId || char(31) || remoteId || char(31) || direction)";

function resolveCap(override?: number): number {
  if (typeof override === "number" && Number.isFinite(override) && override > 0) {
    return Math.floor(override);
  }
  const raw = process.env.OPENCLAW_SYNC_OPERATION_CAP;
  const parsed = raw ? Number(raw) : NaN;
  if (Number.isFinite(parsed) && parsed > 0) {
    return Math.floor(parsed);
  }
  return DEFAULT_SYNC_OPERATION_CAP;
}

/**
 * Prune `sync_operations` down to the newest `cap` rows per retention group.
 *
 * Deletes in chunks with a `setImmediate` yield between batches so the one-time
 * backlog drain (mai has ~48k rows to shed on the first run) does not block the
 * single event loop in one statement. Does NOT VACUUM: that takes an exclusive
 * lock and is a manual ops step. The WAL these deletes generate is reclaimed by
 * the maintenance pass's checkpoint
 * (maintenance-pass.ts), which is also the only caller in production.
 *
 * @returns total rows deleted.
 */
export async function pruneSyncOperations(opts?: {
  cap?: number;
  minAgeMs?: number;
}): Promise<number> {
  const db = getOrchestrationDb();
  const cap = resolveCap(opts?.cap);
  const minAgeMs =
    typeof opts?.minAgeMs === "number" && Number.isFinite(opts.minAgeMs) && opts.minAgeMs >= 0
      ? opts.minAgeMs
      : DEFAULT_SYNC_OPERATION_MIN_AGE_MS;
  const ageCutoffIso = new Date(Date.now() - minAgeMs).toISOString();

  const groups = db
    .prepare(
      `SELECT ${GROUP_KEY_SQL} AS groupKey, COUNT(*) AS rowCount
         FROM sync_operations
        GROUP BY groupKey
       HAVING rowCount > ?`,
    )
    .all(...sqlParams(cap)) as Array<{ groupKey?: string; rowCount?: number }>;
  if (groups.length === 0) {
    return 0;
  }

  const cutoffStmt = db.prepare(
    `SELECT startedAt FROM sync_operations
      WHERE ${GROUP_KEY_SQL} = ?
      ORDER BY startedAt DESC
      LIMIT 1 OFFSET ?`,
  );
  const deleteStmt = db.prepare(
    `DELETE FROM sync_operations
      WHERE id IN (
        SELECT id FROM sync_operations
         WHERE ${GROUP_KEY_SQL} = ?
           AND startedAt < ?
           AND startedAt < ?
           AND status <> 'running'
         ORDER BY startedAt ASC
         LIMIT ?
      )`,
  );

  let total = 0;
  for (const group of groups) {
    const groupKey = group?.groupKey;
    if (typeof groupKey !== "string") {
      continue;
    }
    // startedAt of the cap-th newest row in this group. Rows strictly older than
    // it are beyond the cap; a tie on the boundary is kept rather than cut.
    const cutoffRow = cutoffStmt.get(...sqlParams(groupKey, cap - 1)) as
      | { startedAt?: string }
      | undefined;
    const groupCutoff = cutoffRow?.startedAt;
    if (!groupCutoff) {
      continue;
    }

    for (;;) {
      const result = deleteStmt.run(
        ...sqlParams(groupKey, groupCutoff, ageCutoffIso, PRUNE_BATCH),
      ) as { changes?: number | bigint };
      const changesRaw = result.changes;
      const changes = typeof changesRaw === "bigint" ? Number(changesRaw) : Number(changesRaw ?? 0);
      total += changes;
      if (changes < PRUNE_BATCH) {
        break;
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  return total;
}
