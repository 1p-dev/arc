// Periodic cleaner for expired backup exports.
//
// Runs every 5 minutes. For each export whose TTL has passed, deletes its
// part files from disk, marks the export as expired, and leaves the audit
// log + registry rows in place for historical reference.

import { rmSync } from "node:fs";
import { join } from "node:path";
import { orchestrationDataDir as dataDir } from "../easy-db/orchestration-store.js";
import { writeAudit } from "./audit.js";
import {
  deleteExport,
  listExpiredExports,
  listExportParts,
  markExportExpired,
} from "./registry.js";

const CLEANER_INTERVAL_MS = 5 * 60 * 1000;

let timer: NodeJS.Timeout | null = null;

/** Start the background TTL cleaner. Idempotent. */
export function startBackupTtlCleaner(): void {
  if (timer) return;
  runOnce().catch(() => {
    // best-effort
  });
  timer = setInterval(() => {
    runOnce().catch(() => {
      // best-effort
    });
  }, CLEANER_INTERVAL_MS);
  timer.unref?.();
}

/** Stop the cleaner (used in tests). */
export function stopBackupTtlCleaner(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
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
