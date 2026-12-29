// End-of-job system notices for agent-started backups and imports.
//
// When an agent starts a backup or import from a chat, that chat's session key
// is persisted on the job row (`startedBySessionKey`). When the job completes,
// fails, needs attention or is discarded, this module sends ONE typed
// `backup-job` turn back to that starting chat through `deliverSystemSessionInput`
// (installed at boot by the gateway, matching `memory-providers/copy-report.ts`
// so `backup/` never imports the session stack).
//
// Jobs started on the Backups page have `startedBySessionKey = null` and send
// nothing. If the gateway restarts before the notice is sent (or while the job
// was running and boot recovery settles it), `deliverPendingBackupEndNotices`
// delivers the one owed notice at the next boot.

import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { SystemEntryType } from "../sessions/system-entry.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { listAudit } from "./audit.js";
import type { MoveRefusal } from "./full-contracts.js";
import { getPull } from "./move/store.js";
import { preparedSetProgressSnapshot } from "./prepared-set.js";
import {
  countFullRestoreLeftOut,
  formatExportProgressLine,
  formatImportProgressLine,
  scrubBackupStatusText,
} from "./progress.js";
import {
  claimBackupEndNotice,
  getExport,
  getImport,
  listExportsPendingEndNotice,
  listImportsPendingEndNotice,
  unclaimBackupEndNotice,
  type ExportRecord,
  type ImportRecord,
} from "./registry.js";
import { readRestoreState, type ImportRestoreState } from "./restore-state.js";

export const BACKUP_JOB_SYSTEM_ENTRY_TYPE = "backup-job" satisfies SystemEntryType;

export type BackupJobKind = "export" | "import";
export type BackupJobOutcome = "completed" | "failed" | "needs_attention" | "discarded";
export type BackupJobNoticeDeliver = (params: DeliverSessionInputParams) => Promise<unknown>;
export type BackupJobNoticeAppend = (params: {
  sessionKey: string;
  type: SystemEntryType;
  severity: "info" | "warn" | "error";
  text: string;
  data?: Record<string, unknown>;
  idempotencyKey: string;
}) => Promise<{ ok: boolean; error?: string }>;

const log = createSubsystemLogger("backup");

/** Global singleton so both runtime and plugin module graphs share one delivery seam. */
const seam = resolveGlobalSingleton<{
  deliver?: BackupJobNoticeDeliver;
  append?: BackupJobNoticeAppend;
  deletedSent: Set<string>;
}>(Symbol.for("player-one.backup.job-notice"), () => ({ deletedSent: new Set() }));

const MAX_DELETED_SENT_CACHE = 200;

/** Install the gateway's `deliverSystemSessionInput` door at boot (or a test double). */
export function installBackupJobNoticeDeliver(deliver: BackupJobNoticeDeliver | undefined): void {
  seam.deliver = deliver;
}

/**
 * Install the gateway's direct durable transcript appender (`appendSystemEntryInSessionLane`)
 * used when an end notice must land durably in the asking chat even though no AI provider is
 * connected to run a turn (e.g. post-restart after a secrets-free full restore).
 */
export function installBackupJobNoticeAppend(append: BackupJobNoticeAppend | undefined): void {
  seam.append = append;
}

/** Tests: clear the in-memory deleted-export dedupe cache. */
export function resetBackupJobNoticeCacheForTests(): void {
  seam.deletedSent.clear();
}

export interface BackupJobNoticeParams {
  kind: BackupJobKind;
  id: string;
  sessionKey: string;
  outcome: BackupJobOutcome;
  progressLine: string;
  error?: string | null;
  /** Optional plain-word follow-up detail (e.g. automatic Go live outcome after a full restore). */
  detail?: string | null;
  appliedCount?: number | null;
  skippedCount?: number | null;
}

/** Final applied/skipped counts for an applied import, from restore state or its `import.apply` audit row. */
export function readImportApplyCounts(
  importId: string,
  state?: ImportRestoreState,
): { applied: number; skipped: number } | null {
  if (
    state?.applyResult &&
    typeof state.applyResult.applied === "number" &&
    typeof state.applyResult.skipped === "number"
  ) {
    const skipped =
      state.notRestored !== undefined
        ? Math.max(state.applyResult.skipped, countFullRestoreLeftOut(state.notRestored))
        : state.applyResult.skipped;
    return { applied: state.applyResult.applied, skipped };
  }
  const rows = listAudit(5, 0, { action: "import.apply", targetId: importId });
  for (const row of rows) {
    const applied = row.details?.applied;
    const skipped = row.details?.skipped;
    if (typeof applied === "number" && typeof skipped === "number") {
      const totalSkipped =
        state?.notRestored !== undefined ? Math.max(skipped, countFullRestoreLeftOut(state.notRestored)) : skipped;
      return { applied, skipped: totalSkipped };
    }
  }
  return null;
}

function outcomeWords(kind: BackupJobKind, outcome: BackupJobOutcome): { verb: string; uiLabel: string } {
  const noun = kind === "export" ? "Backup" : "Import";
  switch (outcome) {
    case "completed":
      return kind === "import"
        ? { verb: "was applied", uiLabel: "Import applied" }
        : { verb: "completed", uiLabel: `${noun} completed` };
    case "failed":
      return { verb: "failed", uiLabel: `${noun} failed` };
    case "needs_attention":
      return { verb: "finished with items needing attention", uiLabel: `${noun} needs attention` };
    case "discarded":
      return { verb: "was discarded", uiLabel: `${noun} discarded` };
  }
}

/** Pure. Builds the durable system-session delivery for one finished backup or import job. */
export function backupJobNoticeDelivery(params: BackupJobNoticeParams): DeliverSessionInputParams {
  const { verb, uiLabel } = outcomeWords(params.kind, params.outcome);
  const label = params.kind === "export" ? "backup" : "import";
  const cleanProgress = scrubBackupStatusText(params.progressLine);
  const cleanDetail = params.detail ? scrubBackupStatusText(params.detail).trim() : null;
  const cleanError =
    params.outcome === "completed" ? null : params.error ? scrubBackupStatusText(params.error).trim() : null;
  const severity = params.outcome === "failed" ? "error" : params.outcome === "needs_attention" ? "warn" : "info";
  const hasCounts =
    params.kind === "import" &&
    params.outcome === "completed" &&
    typeof params.appliedCount === "number" &&
    typeof params.skippedCount === "number";
  const countsClause = hasCounts ? ` (${params.appliedCount} applied, ${params.skippedCount} skipped)` : "";
  const text =
    `The ${label} job ${params.id} you started ${verb}${countsClause}. ` +
    `Progress: ${cleanProgress}.` +
    (cleanDetail ? ` ${cleanDetail}` : "") +
    (cleanError && !cleanProgress.includes(cleanError) && !cleanDetail?.includes(cleanError)
      ? ` Reason: ${cleanError}.`
      : "") +
    ` Use backup_status if you need full details, then tell the operator in their language or carry on with the next step.`;
  return {
    sessionKey: params.sessionKey,
    // One notice per job: retries or boot recovery can never duplicate it.
    idempotencyKey: `${BACKUP_JOB_SYSTEM_ENTRY_TYPE}:${params.kind}:${params.id}`,
    input: {
      kind: "system",
      type: BACKUP_JOB_SYSTEM_ENTRY_TYPE,
      severity,
      text,
      data: {
        source: BACKUP_JOB_SYSTEM_ENTRY_TYPE,
        jobKind: params.kind,
        jobId: params.id,
        outcome: params.outcome,
        progress: cleanProgress,
        ...(cleanDetail ? { detail: cleanDetail } : {}),
        ...(hasCounts ? { applied: params.appliedCount, skipped: params.skippedCount } : {}),
        ...(cleanError ? { error: cleanError } : {}),
        uiMessage: `${uiLabel}: ${params.id}`,
      },
    },
  };
}

function exportOutcomeFromRecord(rec: ExportRecord): BackupJobOutcome | null {
  switch (rec.status) {
    case "ready":
      return "completed";
    case "failed":
      return "failed";
    case "expired":
      return "discarded";
    default:
      return null;
  }
}

function importOutcomeFromRecord(rec: ImportRecord): BackupJobOutcome | null {
  switch (rec.status) {
    case "applied": {
      const state = readRestoreState(rec);
      if (state.hold && !state.hold.releasedAt) {
        return rec.error ? "failed" : "needs_attention";
      }
      return rec.error ? "needs_attention" : "completed";
    }
    case "failed":
      return "failed";
    case "needs_attention":
      return "needs_attention";
    case "cancelled":
      return "discarded";
    default:
      return null;
  }
}

function exportProgressFromDb(rec: ExportRecord): string {
  const set = preparedSetProgressSnapshot(rec.id);
  const phase = rec.status === "failed" ? "failed" : (set?.phase ?? (rec.status === "building" ? "packing" : "done"));
  return formatExportProgressLine({
    status: rec.status,
    phase,
    partsReady: set?.partsWritten ?? rec.partCount ?? 0,
    partsTotal: rec.partCount,
    bytes: rec.totalBytes ?? set?.bytesWritten ?? null,
    entitiesDone: set?.entitiesDone,
    entitiesTotal: set?.entitiesTotal,
    error: rec.error,
  });
}

function importProgressFromDb(rec: ImportRecord, applyCounts: { applied: number; skipped: number } | null): string {
  const state = readRestoreState(rec);
  const rawBlockers = state.preview?.blockers ?? [];
  const blockers =
    rec.status === "applied" || rec.status === "cancelled"
      ? []
      : rec.status === "failed" || rec.status === "needs_attention"
        ? rawBlockers.filter((blocker) => blocker.detail?.instanceOnly !== true)
        : rawBlockers;
  let pullRefusal: MoveRefusal | null = null;
  if (rec.status !== "applied" && rec.status !== "cancelled") {
    try {
      pullRefusal = getPull(rec.id)?.refusal ?? null;
    } catch {
      pullRefusal = null;
    }
  }
  const mergeStillPossible =
    rec.status === "previewed" &&
    blockers.length > 0 &&
    blockers.every((blocker) => blocker.detail !== null && blocker.detail.instanceOnly === true);
  return formatImportProgressLine({
    status: rec.status,
    phase: state.phase,
    partsReceived: rec.partsReceived,
    partsTotal: rec.partCount,
    bytes: state.bytesReceived ?? state.preview?.summary?.restoredBytes ?? null,
    entitiesDone: state.progress.entitiesDone,
    entitiesTotal: state.progress.entitiesTotal,
    blockers,
    errorCode: null,
    pullState: null,
    pullRefusal,
    mergeStillPossible,
    error: rec.status === "applied" ? null : rec.error,
    appliedCount: applyCounts?.applied ?? null,
    skippedCount: applyCounts?.skipped ?? null,
  });
}

function isPermanentMissingSession(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const candidate = error as { name?: unknown; reason?: unknown };
  return candidate.name === "SessionInputTargetNotFoundError" && candidate.reason === "session_missing";
}

function rememberDeletedSent(key: string): void {
  if (seam.deletedSent.size >= MAX_DELETED_SENT_CACHE) {
    const oldest = seam.deletedSent.values().next().value;
    if (oldest !== undefined) {
      seam.deletedSent.delete(oldest);
    }
  }
  seam.deletedSent.add(key);
}

/**
 * Sends the one end-of-job notice to the starting chat of an agent-started
 * backup or import. Never throws: transient failures release the claim so boot
 * recovery can retry; a permanently missing chat keeps the claim so recovery
 * never loops.
 */
export async function notifyBackupJobEnded(params: {
  kind: BackupJobKind;
  id: string;
  outcome?: BackupJobOutcome;
  /** Captured before a deleted export's row is removed; ignored when the row still exists. */
  sessionKey?: string | null;
  progressLine?: string;
  error?: string | null;
  detail?: string | null;
  /**
   * When true, write the `backup-job` system entry directly into the chat's
   * durable transcript (`seam.append`) without queuing a model turn — used
   * after a restore with no usable AI provider so the outcome is never lost to
   * dead-letter retries and shows immediately (and once a provider connects).
   */
  transcriptOnly?: boolean;
}): Promise<boolean> {
  const deliver = seam.deliver;
  const append = seam.append;
  const useTranscriptOnly = params.transcriptOnly === true && Boolean(append);
  if (!useTranscriptOnly && !deliver) {
    return false;
  }

  let sessionKey: string | null = null;
  let outcome: BackupJobOutcome | null = params.outcome ?? null;
  let progressLine = params.progressLine ?? "";
  let error = params.error ?? null;
  let applyCounts: { applied: number; skipped: number } | null = null;
  let hasRow = false;

  if (params.kind === "export") {
    const rec = getExport(params.id);
    if (rec) {
      hasRow = true;
      sessionKey = rec.startedBySessionKey ?? null;
      if (!sessionKey || rec.endNoticeSentAt != null) {
        return false;
      }
      outcome = outcome ?? exportOutcomeFromRecord(rec);
      if (!outcome) {
        return false;
      }
      progressLine = progressLine || exportProgressFromDb(rec);
      error = error ?? rec.error;
      if (!claimBackupEndNotice("export", params.id)) {
        return false;
      }
    }
  } else {
    const rec = getImport(params.id);
    if (rec) {
      hasRow = true;
      sessionKey = rec.startedBySessionKey ?? null;
      if (!sessionKey || rec.endNoticeSentAt != null) {
        return false;
      }
      outcome = outcome ?? importOutcomeFromRecord(rec);
      if (!outcome) {
        return false;
      }
      if (rec.status === "applied") {
        applyCounts = readImportApplyCounts(rec.id, readRestoreState(rec));
      }
      progressLine = progressLine || importProgressFromDb(rec, applyCounts);
      error = outcome === "completed" ? null : (error ?? rec.error);
      if (!claimBackupEndNotice("import", params.id)) {
        return false;
      }
    }
  }

  const deletedKey = `${params.kind}:${params.id}`;
  if (!hasRow) {
    sessionKey = params.sessionKey?.trim() ? params.sessionKey.trim() : null;
    if (!sessionKey || !outcome || seam.deletedSent.has(deletedKey)) {
      return false;
    }
    rememberDeletedSent(deletedKey);
    progressLine =
      progressLine ||
      (outcome === "failed"
        ? `failed — parts 0 of ?, 0 B${error ? `; ${scrubBackupStatusText(error)}` : ""}`
        : "discarded — parts 0 of ?, 0 B");
  }

  if (!sessionKey || !outcome) {
    return false;
  }

  try {
    const delivery = backupJobNoticeDelivery({
      kind: params.kind,
      id: params.id,
      sessionKey,
      outcome,
      progressLine,
      error,
      detail: params.detail ?? null,
      appliedCount: applyCounts?.applied ?? null,
      skippedCount: applyCounts?.skipped ?? null,
    });
    if (useTranscriptOnly && append) {
      const sysInput = delivery.input;
      if (sysInput.kind !== "system") {
        throw new Error("backup job notice must be a system entry");
      }
      const appended = await append({
        sessionKey: delivery.sessionKey,
        type: sysInput.type,
        severity: sysInput.severity ?? "info",
        text: sysInput.text,
        data: sysInput.data,
        idempotencyKey: delivery.idempotencyKey,
      });
      if (!appended.ok) {
        throw new Error(appended.error || "backup job transcript append failed");
      }
      log.info(`evt=backup_job_notice_appended kind=${params.kind} id=${params.id} outcome=${outcome}`);
      return true;
    }
    await deliver!(delivery);
    log.info(`evt=backup_job_notice_sent kind=${params.kind} id=${params.id} outcome=${outcome}`);
    return true;
  } catch (cause) {
    if (isPermanentMissingSession(cause)) {
      log.warn(`evt=backup_job_notice_target_missing kind=${params.kind} id=${params.id}`);
      return false;
    }
    if (hasRow) {
      unclaimBackupEndNotice(params.kind, params.id);
    } else {
      seam.deletedSent.delete(deletedKey);
    }
    log.warn(
      `evt=backup_job_notice_failed kind=${params.kind} id=${params.id} error=${cause instanceof Error ? cause.message : String(cause)}`,
    );
    return false;
  }
}

/**
 * Boot recovery pass: delivers the one owed end-of-job notice for every
 * terminal agent-started backup or import whose notice has not been sent yet.
 */
export async function deliverPendingBackupEndNotices(): Promise<{ sent: number; failed: number }> {
  let sent = 0;
  let failed = 0;
  for (const exp of listExportsPendingEndNotice()) {
    const ok = await notifyBackupJobEnded({ kind: "export", id: exp.id });
    if (ok) {
      sent += 1;
    } else if (getExport(exp.id)?.endNoticeSentAt == null) {
      failed += 1;
    }
  }
  for (const imp of listImportsPendingEndNotice()) {
    const state = readRestoreState(imp);
    // Defer the one end notice while post-restart automatic Go live is still armed
    // so `backup:end-notices` never reports "completed" before Go live settles.
    if (imp.status === "applied" && state.autoGoLive && state.hold && !state.hold.releasedAt) {
      continue;
    }
    const stillHeld = imp.status === "applied" && Boolean(state.hold && !state.hold.releasedAt);
    const ok = await notifyBackupJobEnded({
      kind: "import",
      id: imp.id,
      ...(stillHeld
        ? {
            detail:
              "Restored channels and automations are still held off. Check backup_status and tell the operator so they can finish Go live.",
          }
        : {}),
    });
    if (ok) {
      sent += 1;
    } else if (getImport(imp.id)?.endNoticeSentAt == null) {
      failed += 1;
    }
  }
  return { sent, failed };
}
