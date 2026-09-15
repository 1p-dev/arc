/**
 * Cron session reaper — prunes completed isolated cron run sessions
 * from the session store after a configurable retention period.
 *
 * Pattern: sessions keyed as `...:cron:<jobId>:run:<uuid>` are ephemeral
 * run records. The base session (`...:cron:<jobId>`) is kept as-is.
 */

import { parseDurationMs } from "../cli/parse-duration.js";
import {
  archiveRemovedSessionTranscripts,
  countSessionEntries,
  deleteSessionStoreEntries,
  getManySessionEntries,
  listExpiredCronRunEntries,
  SessionStore,
} from "../config/sessions.js";
import type { CronConfig } from "../config/types.cron.js";
import { cleanupArchivedSessionTranscripts } from "../gateway/session-utils.fs.js";
import { isCronRunSessionKey } from "../sessions/session-key-utils.js";
import type { Logger } from "./service/state.js";

const DEFAULT_RETENTION_MS = 24 * 3_600_000; // 24 hours

/** Minimum interval between reaper sweeps (avoid running every timer tick). */
const MIN_SWEEP_INTERVAL_MS = 5 * 60_000; // 5 minutes

/**
 * Fences on a deletion path (#735, operator ruling 2026-09-15).
 *
 * The sweep runs unattended against a tenant's own session store, so the cost of
 * a predicate bug is not a slow boot, it is their conversations. Each of these
 * turns "the selection is wrong" from data loss into a log line.
 *
 * MAX_PRUNE_PER_SWEEP bounds a normal pass: a backlog drains over several sweeps
 * instead of one enormous transaction.
 *
 * The other two are trip wires, not throttles. A cron-run selection that reaches
 * a quarter of a namespace, or five thousand rows, does not mean a busy tenant;
 * it means the predicate has stopped meaning what it says. The sweep then
 * refuses the whole pass, logs at error and deletes nothing -- a stuck reaper is
 * recoverable, a wrong one is not.
 *
 * The fraction wire only arms above MIN_ROWS_FOR_FRACTION_CEILING, and that
 * floor is not a softening of it. A proportion is meaningless on a small
 * namespace: a brand-new tenant with four sessions, two of them yesterday's cron
 * runs, is at 50% while behaving exactly as designed, and an unconditional
 * fraction wire would refuse that store's sweep forever. Below the floor the
 * absolute ceiling and the per-sweep cap still bound the damage, and they are
 * the fences that matter at that size -- 500 rows is already more than such a
 * store holds.
 */
const MAX_PRUNE_PER_SWEEP = 500;
const MAX_PRUNE_FRACTION_OF_NAMESPACE = 0.25;
const MIN_ROWS_FOR_FRACTION_CEILING = 200;
const MAX_PRUNE_ABSOLUTE = 5_000;

const lastSweepAtMsByStore = new Map<string, number>();

export function resolveRetentionMs(cronConfig?: CronConfig): number | null {
  if (cronConfig?.sessionRetention === false) {
    return null; // pruning disabled
  }
  const raw = cronConfig?.sessionRetention;
  if (typeof raw === "string" && raw.trim()) {
    try {
      return parseDurationMs(raw.trim(), { defaultUnit: "h" });
    } catch {
      return DEFAULT_RETENTION_MS;
    }
  }
  return DEFAULT_RETENTION_MS;
}

export type ReaperResult = {
  swept: boolean;
  pruned: number;
};

/**
 * Sweep the session store and prune expired cron run sessions.
 * Designed to be called from the cron timer tick — self-throttles via
 * MIN_SWEEP_INTERVAL_MS to avoid excessive I/O.
 *
 * Lock ordering: this function acquires the session-store file lock via
 * `deleteSessionStoreEntries`. It must be called OUTSIDE of the cron service's
 * own `locked()` section to avoid lock-order inversions. The cron timer
 * calls this after all `locked()` sections have been released.
 */
export async function sweepCronRunSessions(params: {
  cronConfig?: CronConfig;
  /** Resolved path to sessions.json — required. */
  sessionStorePath: string;
  nowMs?: number;
  log: Logger;
  /** Override for testing — skips the min-interval throttle. */
  force?: boolean;
  /**
   * Select and log, delete nothing. The sweep is the only periodic job on this
   * platform that removes session rows on its own, so it carries a way to ask
   * what it WOULD take on a live instance without taking it.
   */
  dryRun?: boolean;
}): Promise<ReaperResult> {
  const now = params.nowMs ?? Date.now();
  const storePath = params.sessionStorePath;
  const lastSweepAtMs = lastSweepAtMsByStore.get(storePath) ?? 0;

  // Throttle: don't sweep more often than every 5 minutes.
  if (!params.force && now - lastSweepAtMs < MIN_SWEEP_INTERVAL_MS) {
    return { swept: false, pruned: 0 };
  }

  const retentionMs = resolveRetentionMs(params.cronConfig);
  if (retentionMs === null) {
    lastSweepAtMsByStore.set(storePath, now);
    return { swept: false, pruned: 0 };
  }

  let pruned = 0;
  const prunedSessions = new Map<string, string | undefined>();
  try {
    const cutoff = now - retentionMs;
    // Indexed, not scanned (#735). This sweep used to read and JSON.parse every
    // row of the store to find the handful that had expired -- a boot-delayed
    // five-minute job doing 140 to 370 ms of synchronous work per namespace on
    // a 7,962-session tenant, which is what the issue was opened about. The SQL
    // reads three scalars per CANDIDATE row and no blob at all.
    //
    // `isCronRunSessionKey` is still the authority: the SQL `LIKE` can only
    // over-select, and every candidate is re-tested here exactly as before.
    const expired = listExpiredCronRunEntries(storePath, cutoff).filter((row) =>
      isCronRunSessionKey(row.sessionKey),
    );
    // Trip wire, checked before anything is capped or deleted. A selection this
    // large is a broken predicate, not a busy tenant.
    const namespaceRows = countSessionEntries(storePath);
    const fractionCeiling = Math.floor(
      namespaceRows * MAX_PRUNE_FRACTION_OF_NAMESPACE,
    );
    const fractionWireArmed = namespaceRows >= MIN_ROWS_FOR_FRACTION_CEILING;
    if (
      expired.length > MAX_PRUNE_ABSOLUTE ||
      (fractionWireArmed && expired.length > fractionCeiling)
    ) {
      params.log.error(
        {
          candidates: expired.length,
          namespaceRows,
          fractionCeiling: fractionWireArmed ? fractionCeiling : null,
          absoluteCeiling: MAX_PRUNE_ABSOLUTE,
          retentionMs,
          sampleKeys: expired.slice(0, 20).map((row) => row.sessionKey),
        },
        `cron-reaper: REFUSING to sweep -- ${expired.length} candidate(s) of ${namespaceRows} row(s) ` +
          `exceeds the safety ceiling; nothing deleted`,
      );
      lastSweepAtMsByStore.set(storePath, now);
      return { swept: false, pruned: 0 };
    }

    // Bound one pass. A backlog drains across sweeps rather than in one
    // transaction, and the slice is taken from a sorted list so a capped pass is
    // deterministic rather than an arbitrary 500.
    const batch = expired.slice(0, MAX_PRUNE_PER_SWEEP);

    // Dry run is the DEFAULT until the coordinator has read these lines off mai
    // and ai.host.example.com. `force` does not override it; only the config knob does.
    const apply = params.cronConfig?.sessionRetentionApply === true;
    if (params.dryRun || !apply) {
      params.log.info(
        {
          wouldPrune: batch.length,
          candidates: expired.length,
          namespaceRows,
          keys: batch.map((row) => row.sessionKey),
          retentionMs,
          reason: params.dryRun
            ? "dryRun"
            : "cron.sessionRetentionApply not set",
        },
        `cron-reaper: dry run, would prune ${batch.length} expired cron run session(s)`,
      );
      lastSweepAtMsByStore.set(storePath, now);
      return { swept: true, pruned: 0 };
    }

    if (batch.length > 0) {
      // Two-phase: the keys were selected and logged above, and the delete takes
      // that exact list (one `session_key = ?` per key, one transaction). No
      // predicate is re-evaluated at delete time, so what goes is what was named.
      pruned = await deleteSessionStoreEntries({
        storePath,
        sessionKeys: batch.map((row) => row.sessionKey),
      });
      // Archive only for rows that are ACTUALLY gone. Re-reading the batch is
      // bounded by MAX_PRUNE_PER_SWEEP, and it means a delete that partially
      // failed cannot hand the archive step a transcript whose session still
      // exists.
      const survivors = getManySessionEntries(
        storePath,
        batch.map((row) => row.sessionKey),
      );
      for (const row of batch) {
        if (survivors.has(row.sessionKey)) {
          continue;
        }
        const sessionId = row.sessionId as string;
        if (!prunedSessions.has(sessionId) || row.sessionFile) {
          prunedSessions.set(sessionId, row.sessionFile);
        }
      }
    }
  } catch (err) {
    params.log.warn(
      { err: String(err) },
      "cron-reaper: failed to sweep session store",
    );
    return { swept: false, pruned: 0 };
  }

  lastSweepAtMsByStore.set(storePath, now);

  if (prunedSessions.size > 0) {
    try {
      // Stream the live key set one bounded page at a time so collecting the
      // still-referenced sessionIds never materialises the whole store.
      const referencedSessionIds = new Set<string>();
      SessionStore.forEach(storePath, ({ entry }) => {
        if (entry?.sessionId) {
          referencedSessionIds.add(entry.sessionId);
        }
      });
      const archivedDirs = archiveRemovedSessionTranscripts({
        removedSessionFiles: prunedSessions,
        referencedSessionIds,
        storePath,
        reason: "deleted",
        restrictToStoreDir: true,
      });
      if (archivedDirs.size > 0) {
        await cleanupArchivedSessionTranscripts({
          directories: [...archivedDirs],
          olderThanMs: retentionMs,
          reason: "deleted",
          nowMs: now,
        });
      }
    } catch (err) {
      params.log.warn(
        { err: String(err) },
        "cron-reaper: transcript cleanup failed",
      );
    }
  }

  if (pruned > 0) {
    params.log.info(
      { pruned, retentionMs },
      `cron-reaper: pruned ${pruned} expired cron run session(s)`,
    );
  }

  return { swept: true, pruned };
}

/** Reset the throttle timer (for tests). */
export function resetReaperThrottle(): void {
  lastSweepAtMsByStore.clear();
}
