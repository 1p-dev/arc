/**
 * What other parts of the backup round read about a move, without loading the
 * move itself.
 *
 * The import's status (`backup.import.status`) says an import is fed by a pull,
 * from which host, and, while the pull awaits confirmation, shows its checks as
 * the preview's blockers; a cancelled import ends its pull; the unlock checks a passphrase against the listing's `age` header
 * before any part is staged; the `backup_status` tool shows a move's and a
 * pull's state. The row readers here touch only `orchestration.db`; the status
 * and preview readers load the move on their first call.
 */

import type { ImportPreviewSummary, MoveStatusResponse, PullStatusResponse } from "../full-contracts.js";
import { MOVING_PULL_STATES, getPull } from "./store.js";

/** True when the import's parts arrive by pull (`ImportSource` "pull"). */
export function isPullImport(importId: string): boolean {
  return getPull(importId) !== null;
}

/**
 * True while a pull is actively bringing this import's parts (claiming,
 * waiting for parts, or pulling). Excludes `awaitingConfirmation`, where no
 * part has moved yet so `import_cancel` may discard it.
 */
export function isPullFeedingImport(importId: string): boolean {
  const state = getPull(importId)?.state;
  return state !== undefined && MOVING_PULL_STATES.includes(state);
}

/** True when the import is a claimed pull waiting on unlock/confirmation before parts move. */
export function isPullAwaitingConfirmation(importId: string): boolean {
  return getPull(importId)?.state === "awaitingConfirmation";
}

/** The old instance's host (`new URL(origin).host`) from the code's origin kept on the pull's row, or null when the import is not a pull. */
export function pullSourceHost(importId: string): string | null {
  const origin = getPull(importId)?.origin;
  if (!origin) {
    return null;
  }
  try {
    return new URL(origin).host;
  } catch {
    return null;
  }
}

/** The import was cancelled: the pull feeding it, if any, ends with it and forgets its key. */
export async function endPullOfCancelledImport(importId: string): Promise<void> {
  if (!isPullImport(importId)) {
    return;
  }
  const { backupMove } = await import("./consumer.js");
  backupMove().puller.importCancelled(importId);
}

/** The first part's `age` header from the pull's listing, for unlocking before any part is staged. Null otherwise. */
export function pullAgeHeaderBase64(importId: string): string | null {
  return getPull(importId)?.listing?.ageHeaderBase64 ?? null;
}

/** The import's preview while its pull awaits confirmation: the listing's summary and the checks. Null otherwise. */
export async function pullPreview(importId: string): Promise<ImportPreviewSummary | null> {
  if (getPull(importId)?.state !== "awaitingConfirmation") {
    return null;
  }
  const { backupMove } = await import("./consumer.js");
  return await backupMove().puller.preview(importId);
}

/** A move's state on the old instance, or null when no code was issued for the export. */
export async function readMoveStatus(exportId: string): Promise<MoveStatusResponse | null> {
  const { backupMove } = await import("./consumer.js");
  return await backupMove().source.status(exportId);
}

/** A pull's state on the new instance, or null when the import is not a pull. */
export async function readPullStatus(importId: string): Promise<PullStatusResponse | null> {
  if (!isPullImport(importId)) {
    return null;
  }
  const { backupMove } = await import("./consumer.js");
  return backupMove().puller.status(importId);
}
