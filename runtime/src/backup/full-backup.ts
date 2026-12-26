// Starting a backup: the one path `backup.export.start` and the Move panel take.
//
// `startBackup` checks the scope, the selection and its exclusions, sizes the
// backup (estimate.ts), refuses one that cannot be prepared here (too large
// for the free space, or more files than a restore reads, named by folder),
// and starts the export with the estimate's summary. `startFullBackup` is the
// full backup the Backup tab's two buttons prepare: the `instance` scope, every
// type, with workspace files and agent skills. Lane 6 binds it as
// `prepareFullBackup`, so "Move to another Arc" prepares exactly what
// "Download backup" does.
//
// The password re-check comes before either is called (the RPC handler's, or
// lane 6's); nothing here asks for it.
//
// Sizing can take a minute on a large instance, and the operator should see
// the backup being prepared from the moment they press the button, on any page
// that looks. So the export is claimed first (its row, and its prepared set in
// phase `preparing`, which `backup.export.status` and `backup.export.list`
// read) and the reply goes at once with the export id and `mode: null`. The
// sizing is shared with any estimate already running (`measureBackup`), its
// progress is the status's `measuring` (`startSizingProgress`), and a refusal
// found while it is sized (too many files, no room) withdraws the export,
// leaving no row, and `backup.export.status` answers with the refusal for a
// while (`startRefusal`). Refusals that need no sizing (scope, passphrase,
// another full backup building) still come back as the reply. One full backup
// builds at a time: a second start with the same flags and passphrase (a retry)
// answers with the one building; any other is refused, `in_progress`.

import { createHmac, randomBytes } from "node:crypto";
import { getPlayerOneBuildInfo } from "../platform/build-info.js";
import { archiveEntryLimit, tooManyFilesMessage } from "./entry-limit.js";
import { estimateExport, preparedSetPlanner, sizingProgressOf } from "./estimate.js";
import { exportProjectGraphFor } from "./export-project-graph.js";
import { abandonClaim, claimExport, failClaim, launchExport } from "./export.js";
import type { ExportEstimateProgress, ExportStartResponse, PassphraseRefusalCode } from "./full-contracts.js";
import { notifyBackupJobEnded } from "./job-notice.js";
import type { ExportFlags, ExportScope, Selection } from "./manifest.js";
import {
  BackupPassphrase,
  PASSPHRASE_REFUSAL_MESSAGES,
  checkBackupPassphrase,
  passphrasePartEncryption,
} from "./part-encryption.js";
import { DEFAULT_PART_BYTES, preparedSetMode, type PreparedSetPlan } from "./prepared-set.js";
import { listBuildingExports, type ExportRecord } from "./registry.js";
import {
  exportSelectionFor,
  scopeEligibleIds,
  validateExportScope,
  validateSelectionExclusions,
  type SelectionExclusions,
} from "./scope.js";

/** How long prepared parts stay downloadable. */
const BACKUP_TTL_MS = 24 * 60 * 60 * 1000;

/** Why a backup could not start: the code `backup.export.start` and `backup.move.issue` answer. */
export type BackupStartRefusalCode =
  | "invalid_scope"
  | "wont_fit"
  | "too_many_files"
  | "in_progress"
  | "start_failed"
  | PassphraseRefusalCode;

/** What a building full backup was started with, to tell a retry from a different backup. Held in memory only. */
interface FullBackupStart {
  includeSecrets: boolean;
  /** A keyed hash of the passphrase (never the passphrase), or null without one. */
  passphraseTag: string | null;
}

const PASSPHRASE_TAG_KEY = randomBytes(32);
const fullStarts = new Map<string, FullBackupStart>();
/** Starts still being sized, by export id: deleting the export stops its sizing, and its status reads its progress. */
const sizingStarts = new Map<
  string,
  { controller: AbortController; request: { scope: ExportScope; selection: Selection; flags: ExportFlags } }
>();

/**
 * Stops the sizing of a backup whose export is being deleted before it ran;
 * true when there was one. Its start then never launches it, and the slot for
 * one full backup at a time is free once the row has gone.
 */
export function cancelBackupStart(exportId: string): boolean {
  const start = sizingStarts.get(exportId);
  if (!start) {
    return false;
  }
  start.controller.abort(new Error("backup: this backup was deleted before it started"));
  sizingStarts.delete(exportId);
  return true;
}

/** How long a refused start's reason is kept for the page that is waiting on it. */
const REFUSAL_KEPT_MS = 60 * 60 * 1000;
/** Refused starts remembered at most; the oldest goes first. */
const REFUSALS_KEPT = 50;
/** Starts refused while they were sized, by export id: the backup is gone, its reason is not. Memory only. */
const refusedStarts = new Map<string, { code: BackupStartRefusalCode; message: string; at: number }>();

function rememberRefusal(exportId: string, refusal: BackupStartError): void {
  const now = Date.now();
  for (const [id, entry] of refusedStarts) {
    if (now - entry.at > REFUSAL_KEPT_MS || refusedStarts.size >= REFUSALS_KEPT) {
      refusedStarts.delete(id);
    }
  }
  refusedStarts.set(exportId, { code: refusal.code, message: refusal.message, at: now });
}

/**
 * Why a backup started and then refused while it was sized (too many files,
 * no room): its row is gone, so `backup.export.status` answers with this.
 * Null when it was not refused, or long enough ago to be forgotten.
 */
export function startRefusal(exportId: string): { code: BackupStartRefusalCode; message: string } | null {
  const entry = refusedStarts.get(exportId);
  if (!entry || Date.now() - entry.at > REFUSAL_KEPT_MS) {
    return null;
  }
  return { code: entry.code, message: entry.message };
}

/** How far the sizing of a backup still `preparing` has got, or null when it is not being sized here. */
export function startSizingProgress(exportId: string): ExportEstimateProgress | null {
  const start = sizingStarts.get(exportId);
  return start ? sizingProgressOf(start.request, DEFAULT_PART_BYTES) : null;
}

function passphraseTag(passphrase: string | undefined): string | null {
  return passphrase === undefined ? null : createHmac("sha256", PASSPHRASE_TAG_KEY).update(passphrase).digest("hex");
}

/** A backup that could not start, with the code the RPC answers. */
export class BackupStartError extends Error {
  constructor(
    readonly code: BackupStartRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = "BackupStartError";
  }
}

export interface StartBackupParams {
  /** Who asked; the audit actor. */
  actor: string;
  scope: ExportScope;
  /** The selection; an `instance` export that names none selects everything. */
  selection?: Selection;
  /** Ids left out of an `"all"` key; the stored selection keeps `"all"`. */
  exclude?: SelectionExclusions;
  flags: ExportFlags;
  /** Encrypts every part with `age`; mandatory when secrets are included, optional otherwise. */
  passphrase?: string;
  /** The build that writes the archive; this process's own by default. */
  platformVersion?: string;
  /** When false (agent exports), refuse `wont_fit` if the whole set does not fit instead of falling back to rollingWindow. */
  allowRollingWindow?: boolean;
  /** Chat session that started an agent-driven backup; omitted for page/CLI starts. */
  startedBySessionKey?: string;
  /** Called once the export finishes (ready or failed). */
  onComplete?: (record: ExportRecord) => void;
  /** Called if sizing refuses the export before packing starts (e.g. `wont_fit`, `too_many_files`). */
  onStartRefused?: (exportId: string, error: BackupStartError) => void;
}

/** A size in decimal units (1 GB is 1,000,000,000 bytes), as the Backups page writes every size. */
function formatBytes(bytes: number): string {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`;
}

/** The full backup building now, if any: the one a second start answers with or refuses for. */
function buildingFullBackup(): ExportRecord | null {
  return listBuildingExports().find((record) => record.scope.kind === "instance") ?? null;
}

/**
 * Starts one backup and replies at once. Throws `BackupStartError` for a
 * request it refuses before claiming an export; a refusal found while the
 * backup is sized fails the export instead. The reply's `mode` is null until
 * the backup has been sized.
 */
export async function startBackup(params: StartBackupParams): Promise<ExportStartResponse> {
  const { scope, flags } = params;
  const selection = exportSelectionFor(scope, params.selection);
  try {
    validateExportScope(scope, selection);
    validateSelectionExclusions(selection, params.exclude);
    scopeEligibleIds(scope, selection, await exportProjectGraphFor(scope, selection));
  } catch (error) {
    throw new BackupStartError("invalid_scope", error instanceof Error ? error.message : String(error));
  }

  // A backup with secrets is always encrypted; without, a passphrase is the
  // operator's choice. Either way it meets the contract's bounds.
  if (flags.includeSecrets && params.passphrase === undefined) {
    throw new BackupStartError("passphrase_required", PASSPHRASE_REFUSAL_MESSAGES.passphrase_required);
  }
  if (params.passphrase !== undefined) {
    const checked = checkBackupPassphrase(params.passphrase);
    if (!checked.ok) {
      throw new BackupStartError(checked.problem, PASSPHRASE_REFUSAL_MESSAGES[checked.problem]);
    }
  }

  // One full backup at a time. The check and the claim below run with no
  // await between them, so two starts cannot both pass it.
  const full = scope.kind === "instance";
  const tag = passphraseTag(params.passphrase);
  if (full) {
    const building = buildingFullBackup();
    if (building) {
      const earlier = fullStarts.get(building.id);
      if (earlier && earlier.includeSecrets === flags.includeSecrets && earlier.passphraseTag === tag) {
        return { exportId: building.id, mode: preparedSetMode(building.id) };
      }
      throw new BackupStartError(
        "in_progress",
        "A full backup is already being prepared. Wait for it to finish, or delete it, then start another.",
      );
    }
  }

  const passphrase = params.passphrase !== undefined ? BackupPassphrase.from(params.passphrase) : undefined;
  const encryption = passphrase ? passphrasePartEncryption(passphrase) : undefined;
  let claimed: ExportRecord;
  try {
    claimed = claimExport({
      selection,
      ...(params.exclude ? { exclude: params.exclude } : {}),
      scope,
      flags,
      actor: params.actor,
      ttlMs: BACKUP_TTL_MS,
      ...(encryption ? { encryption } : {}),
      ...(params.startedBySessionKey ? { startedBySessionKey: params.startedBySessionKey } : {}),
    });
  } catch (error) {
    passphrase?.dispose();
    throw error;
  }
  if (full) {
    fullStarts.set(claimed.id, { includeSecrets: flags.includeSecrets, passphraseTag: tag }); // secret-scan-ok: a flag and a keyed hash, not a credential
  }
  const sizing = new AbortController();
  sizingStarts.set(claimed.id, { controller: sizing, request: { scope, selection, flags } });
  const done = (record?: ExportRecord): void => {
    passphrase?.dispose();
    fullStarts.delete(claimed.id);
    if (record) {
      try {
        params.onComplete?.(record);
      } catch {
        // Never allow an observer callback to become an unhandled rejection.
      }
    }
  };

  // Sized and run in the background: the reply has gone. A refusal (too many
  // files, no room) leaves no backup behind, only its reason, which the
  // export's status answers with for a while; anything else fails the export.
  void (async (): Promise<void> => {
    const held: { plan?: Extract<PreparedSetPlan, { ok: true }> } = {};
    try {
      const {
        response: estimate,
        summary,
        entries,
      } = await estimateExport(
        { scope, selection, flags },
        {
          plan: preparedSetPlanner(
            (plan) => {
              held.plan = plan;
            },
            params.allowRollingWindow === false ? { allowRollingWindow: false } : undefined,
          ),
          partBytes: DEFAULT_PART_BYTES,
          // Sized now, or by a run already under way: a minute-old answer is
          // the tab's to show, never the start's to decide on.
          fresh: true,
          // A start goes ahead of runs that only answer estimates.
          priority: true,
          signal: sizing.signal,
        },
      );
      sizingStarts.delete(claimed.id);
      // Everything stays in, dependency folders too: a backup a restore could not read is refused, by folder.
      if (entries.total > archiveEntryLimit()) {
        throw new BackupStartError(
          "too_many_files",
          tooManyFilesMessage(entries.total, archiveEntryLimit(), entries.files),
        );
      }
      const plan = held.plan;
      if (!estimate.fits || !plan) {
        const message =
          params.allowRollingWindow === false
            ? `This backup needs about ${formatBytes(estimate.archiveBytes)} to keep every part on disk, and this instance has ${formatBytes(estimate.freeBytes)} free.`
            : `This backup needs about ${formatBytes(estimate.archiveBytes)} and this instance has ${formatBytes(estimate.freeBytes)} free.`;
        throw new BackupStartError("wont_fit", message);
      }
      launchExport(claimed, {
        selection,
        ...(params.exclude ? { exclude: params.exclude } : {}),
        scope,
        flags,
        actor: params.actor,
        platformVersion: params.platformVersion ?? getPlayerOneBuildInfo().commit,
        ttlMs: BACKUP_TTL_MS,
        preparedSetMode: plan.mode,
        storageReservation: plan.reservation,
        ...(encryption ? { encryption } : {}),
        summary: { ...summary, encrypted: passphrase !== undefined },
        onComplete: done,
      });
    } catch (error) {
      sizingStarts.delete(claimed.id);
      held.plan?.reservation.release();
      done();
      if (error instanceof BackupStartError) {
        rememberRefusal(claimed.id, error);
        abandonClaim(claimed.id);
        try {
          params.onStartRefused?.(claimed.id, error);
        } catch {
          // best-effort observer
        }
        if (claimed.startedBySessionKey) {
          void notifyBackupJobEnded({
            kind: "export",
            id: claimed.id,
            outcome: "failed",
            sessionKey: claimed.startedBySessionKey,
            error: error.message,
          });
        }
        return;
      }
      // A deleted export has no row left to fail; failClaim leaves it gone.
      failClaim(
        claimed.id,
        { actor: params.actor, ...(params.onComplete ? { onComplete: params.onComplete } : {}) },
        error instanceof Error ? error.message : String(error),
      );
    }
  })();

  return { exportId: claimed.id, mode: null };
}

/** What a full backup carries besides every entity: workspace files and each agent's own skills. */
export const FULL_BACKUP_FLAGS = {
  includeDependencies: true,
  includeWorkspaceFiles: true,
  includeAgentSkills: true,
  // As the Backup tab's `fullBackupFlags` sends it (ui/src/pages/backups/full-backup.ts).
  skipOnError: true,
} as const;

/**
 * Prepares a full backup: the `instance` scope and every type, as the Backup
 * tab's buttons do. The caller has already re-checked the operator's password.
 */
export async function startFullBackup(params: {
  actor: string;
  includeSecrets: boolean;
  passphrase?: string;
  allowRollingWindow?: boolean;
  startedBySessionKey?: string;
  onComplete?: (record: ExportRecord) => void;
  onStartRefused?: (exportId: string, error: BackupStartError) => void;
}): Promise<ExportStartResponse> {
  return await startBackup({
    actor: params.actor,
    scope: { kind: "instance" },
    flags: { ...FULL_BACKUP_FLAGS, includeSecrets: params.includeSecrets }, // secret-scan-ok: a field name, not a credential
    ...(params.passphrase !== undefined ? { passphrase: params.passphrase } : {}),
    ...(params.allowRollingWindow === false ? { allowRollingWindow: false } : {}),
    ...(params.startedBySessionKey ? { startedBySessionKey: params.startedBySessionKey } : {}),
    ...(params.onComplete ? { onComplete: params.onComplete } : {}),
    ...(params.onStartRefused ? { onStartRefused: params.onStartRefused } : {}),
  });
}
