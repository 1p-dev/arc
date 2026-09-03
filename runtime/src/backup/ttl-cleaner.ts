// Periodic cleaner for expired backup exports.
//
// Runs every 5 minutes. For each export whose TTL has passed, deletes its
// part files from disk, marks the export as expired, and leaves the audit
// log + registry rows in place for historical reference.

import { rmSync } from "node:fs";
import { join } from "node:path";
import { orchestrationDataDir as dataDir } from "../easy-db/orchestration-store.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { writeAudit } from "./audit.js";
import { deleteExport, listExpiredExports, listExportParts, markExportExpired } from "./registry.js";

const CLEANER_INTERVAL_MS = 5 * 60 * 1000;

/**
 * The reaper's timer is ONE box per process.
 *
 * `startBackupTtlCleaner` is idempotent, but held in module scope it is only
 * idempotent WITHIN a graph, and the plugin starts it through
 * `easy/plugin-sdk/easy-backup`. Split, a second reaper would sweep the same
 * expired exports on its own five-minute clock: two `export.expired` audit
 * entries per expiry, and two processes racing the same `rmSync`. The plugin's
 * boot used to guard that with a `globalThis.__backupTtlStarted` flag of its
 * own; the box makes the guard the module's, where it belongs.
 */
interface TtlCleanerSlot {
  timer: NodeJS.Timeout | null;
}

const CLEANER_SLOT = Symbol.for("easy.backup.ttl-cleaner");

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
    const outDir = join(dataDir(), "backups", "exports", exp.id);
    try {
      rmSync(outDir, { recursive: true, force: true });
    } catch {
      // best-effort
    }
    markExportExpired(exp.id);
    writeAudit("system", "export.expired", exp.id, {
      partCount: parts.length,
    });
  }
  // Also drop rows for exports that were explicitly deleted via the UI but
  // whose files may still linger — not needed here because deleteExport()
  // removes rows synchronously. Kept as a future extension point.
  void deleteExport;
}
