// Discarding a staged import: the one path behind the page's Cancel
// (`backup.import.cancel`) and the agent's `import_cancel`.
//
// It deletes the staged parts and the extracted copy, ends a pull feeding the
// import and forgets its passphrase. The import's record stays, as `cancelled`,
// with an `import.cancel` audit row naming who discarded it.

import { writeAudit } from "./audit.js";
import { hasBackgroundWork } from "./import-background.js";
import { discardImportStaging } from "./import-staging.js";
import { forgetImportUnlock } from "./import-unlock.js";
import { emitImportEvent } from "./job-events.js";
import { notifyBackupJobEnded } from "./job-notice.js";
import { endPullOfCancelledImport, isPullFeedingImport } from "./move/readers.js";
import { getImport, updateImportStatus } from "./registry.js";
import { unreleasedHold } from "./restore-state.js";

export type DiscardRefusal = "not_found" | "import_busy" | "pull_running" | "hold_unreleased" | "already_applied";

export type DiscardOutcome = { ok: true } | { ok: false; refusal: DiscardRefusal; message: string };

/**
 * Discards an import unless it is being applied, holds anything down, or is
 * already applied. The page's Cancel also ends a pull still feeding the import,
 * and may stop a preview. A caller that passes `onlyWhenIdle` (the agent's
 * `import_cancel`) is refused instead while a pull feeds the import or this
 * process previews or applies it, so an agent never cuts off work under way.
 */
export async function discardImport(params: {
  importId: string;
  actor: string;
  /** The chat that asked, kept on the audit row (an agent's session key). */
  sessionKey?: string;
  onlyWhenIdle?: boolean;
}): Promise<DiscardOutcome> {
  const { importId, actor } = params;
  const rec = getImport(importId);
  if (!rec) {
    return { ok: false, refusal: "not_found", message: "import not found" };
  }
  if (rec.status === "applying") {
    return { ok: false, refusal: "import_busy", message: "the restore is being applied; wait for it to finish" };
  }
  if (params.onlyWhenIdle && (rec.status === "previewing" || hasBackgroundWork(importId))) {
    return {
      ok: false,
      refusal: "import_busy",
      message: "the import is being checked or applied; wait for it to finish",
    };
  }
  if (params.onlyWhenIdle && isPullFeedingImport(importId)) {
    return { ok: false, refusal: "pull_running", message: "a pull is still bringing this import's parts" };
  }
  // A restore that still holds things down is released only by Go live:
  // cancelled, nothing could ever release its hold.
  if (rec.status === "awaiting_restart" || unreleasedHold(rec)) {
    return {
      ok: false,
      refusal: "hold_unreleased",
      message:
        rec.status === "awaiting_restart"
          ? "The restore finishes when Player One restarts; wait for it, then press Go live."
          : "This restore keeps channels, schedules and other items switched off until Go live. Press Go live first.",
    };
  }
  // An applied restore is in place: cancelling it undoes nothing, so it is
  // refused, and the record keeps saying what happened.
  if (rec.status === "applied") {
    return {
      ok: false,
      refusal: "already_applied",
      message: "This restore is already applied, so there is nothing to cancel.",
    };
  }
  updateImportStatus(importId, "cancelled");
  // A pull feeding it ends too, awaiting confirmation or moving, and forgets the code's key.
  await endPullOfCancelledImport(importId);
  // A cancelled restore's parts are gigabytes nobody will read.
  discardImportStaging(importId);
  // A cancelled import no longer needs its passphrase.
  forgetImportUnlock(importId);
  writeAudit(actor, "import.cancel", importId, params.sessionKey ? { sessionKey: params.sessionKey } : undefined);
  emitImportEvent({ kind: "discarded", importId });
  void notifyBackupJobEnded({ kind: "import", id: importId, outcome: "discarded" });
  return { ok: true };
}
