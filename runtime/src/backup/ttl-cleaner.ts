// Periodic cleaner for expired backup exports.
//
// Runs every 5 minutes, as a job on the gateway's maintenance scheduler (#13),
// so it never shares a tick with another maintenance job. For each export whose
// TTL has passed, withdraws its links, deletes its part files from disk and its
// notes, marks the export as expired, and leaves the audit log + registry rows
// in place for historical reference.
//
// It also ends exports that can no longer finish: one still `building` with no
// run in this process was cut off by a restart (its writer is gone, so its set
// can never complete), and the cleaner's first pass runs at the scheduler's
// start.

import { registerMaintenanceJob } from "../gateway/maintenance-scheduler.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { writeAudit } from "./audit.js";
import { notifyBackupJobEnded } from "./job-notice.js";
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
 * The cleaner's registration is ONE box per process.
 *
 * `startBackupTtlCleaner` is idempotent, but held in module scope it is only
 * idempotent WITHIN a graph, and the plugin starts it through
 * `player-one/plugin-sdk/player-one-backup`. Split, the second graph would try
 * to register the same job again; the box makes the guard the module's, where
 * it belongs. (The plugin's boot used to guard a second five-minute timer with
 * a `globalThis.__backupTtlStarted` flag of its own: two `export.expired`
 * audit entries per expiry, and two passes racing the same `rmSync`.)
 */
interface TtlCleanerSlot {
  /** Takes the cleaner's job off the maintenance scheduler; null while it is not on it. */
  unregister: (() => void) | null;
}

const CLEANER_SLOT = Symbol.for("player-one.backup.ttl-cleaner");

function cleanerState(): TtlCleanerSlot {
  return resolveGlobalSingleton<TtlCleanerSlot>(CLEANER_SLOT, () => ({ unregister: null }));
}

/**
 * Start the background TTL cleaner: first pass at the scheduler's start, then
 * every five minutes. Idempotent, process-wide, and kept across an in-process
 * restart, which hands the job on to the next scheduler.
 */
export function startBackupTtlCleaner(): void {
  const state = cleanerState();
  if (state.unregister) {
    return;
  }
  state.unregister = registerMaintenanceJob({
    name: "backup-ttl-cleaner",
    label: "Backup export cleanup",
    description:
      "Withdraws the links to backup exports past their expiry and deletes their files, and ends exports a restart cut off.",
    intervalMs: CLEANER_INTERVAL_MS,
    initialDelayMs: 0,
    run: runOnce,
  });
}

/** Stop the cleaner: its job leaves the maintenance scheduler. */
export function stopBackupTtlCleaner(): void {
  const state = cleanerState();
  state.unregister?.();
  state.unregister = null;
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
    await notifyBackupJobEnded({ kind: "export", id: exp.id, outcome: "failed", error });
  }
  // Notes of exports that ended before they were deleted with them (and any
  // left behind): cleared on the first pass, nothing after.
  deleteNotesOfEndedExports();
}

/** Tests: one sweep, awaited. */
export async function runBackupTtlCleanerOnceForTests(): Promise<void> {
  await runOnce();
}
