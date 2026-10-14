// Periodic cleaner for expired backup exports.
//
// Runs every 5 minutes. For each export whose TTL has passed, withdraws its
// links, deletes its part files from disk and its notes, marks the export as
// expired, and leaves the audit log + registry rows in place for historical
// reference.
//
// It also ends exports that can no longer finish: one still `building` with no
// run in this process was cut off by a restart (its writer is gone, so its set
// can never complete), and the cleaner's first pass runs at boot.

import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { writeAudit } from "./audit.js";
import { discardPreparedSet, hasLivePreparedSetRun } from "./prepared-set.js";
import {
  deleteNotesOfEndedExports,
  listBuildingExports,
  listExpiredExports,
  listExportParts,
  markExportExpired,
  markExportFailed,
} from "./registry.js";

const CLEANER_INTERVAL_MS = 5 * 60 * 1000;

/**
 * The reaper's timer is ONE box per process.
 *
 * `startBackupTtlCleaner` is idempotent, but held in module scope it is only
 * idempotent WITHIN a graph, and the plugin starts it through
 * `player-one/plugin-sdk/player-one-backup`. Split, a second reaper would sweep the same
 * expired exports on its own five-minute clock: two `export.expired` audit
 * entries per expiry, and two processes racing the same `rmSync`. The plugin's
 * boot used to guard that with a `globalThis.__backupTtlStarted` flag of its
 * own; the box makes the guard the module's, where it belongs.
 */
interface TtlCleanerSlot {
  timer: NodeJS.Timeout | null;
}

const CLEANER_SLOT = Symbol.for("player-one.backup.ttl-cleaner");

function cleanerState(): TtlCleanerSlot {
  return resolveGlobalSingleton<TtlCleanerSlot>(CLEANER_SLOT, () => ({ timer: null }));
}

/** Start the background TTL cleaner. Idempotent, process-wide. */
export function startBackupTtlCleaner(): void {
  const state = cleanerState();
  if (state.timer) {
    return;
  }
  runOnce().catch(() => {
    // best-effort
  });
  state.timer = setInterval(() => {
    runOnce().catch(() => {
      // best-effort
    });
  }, CLEANER_INTERVAL_MS);
  state.timer.unref?.();
}

/** Stop the cleaner (used in tests). */
export function stopBackupTtlCleaner(): void {
  const state = cleanerState();
  if (state.timer) {
    clearInterval(state.timer);
    state.timer = null;
  }
}

async function runOnce(): Promise<void> {
  const expired = listExpiredExports();
  for (const exp of expired) {
    const parts = listExportParts(exp.id);
    discardPreparedSet(exp.id);
    markExportExpired(exp.id);
    writeAudit("system", "export.expired", exp.id, {
      partCount: parts.length,
    });
  }
  for (const exp of listBuildingExports()) {
    if (hasLivePreparedSetRun(exp.id)) {
      continue;
    }
    const error = "the backup was interrupted by a restart before it finished";
    markExportFailed(exp.id, error, "interrupted");
    discardPreparedSet(exp.id);
    writeAudit("system", "export.failed", exp.id, { error });
  }
  // Notes of exports that ended before they were deleted with them (and any
  // left behind): cleared on the first pass, nothing after.
  deleteNotesOfEndedExports();
}

/** Tests: one sweep, awaited. */
export async function runBackupTtlCleanerOnceForTests(): Promise<void> {
  await runOnce();
}
