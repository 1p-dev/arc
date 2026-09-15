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
  deleteSessionStoreEntries,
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
    for (const row of expired) {
      const sessionId = row.sessionId as string;
      if (!prunedSessions.has(sessionId) || row.sessionFile) {
        prunedSessions.set(sessionId, row.sessionFile);
      }
    }
    if (params.dryRun) {
      params.log.debug(
        {
          wouldPrune: expired.length,
          keys: expired.map((row) => row.sessionKey),
          retentionMs,
        },
        `cron-reaper: dry run, would prune ${expired.length} expired cron run session(s)`,
      );
      lastSweepAtMsByStore.set(storePath, now);
      return { swept: true, pruned: 0 };
    }
    if (expired.length > 0) {
      pruned = await deleteSessionStoreEntries({
        storePath,
        sessionKeys: expired.map((row) => row.sessionKey),
      });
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
