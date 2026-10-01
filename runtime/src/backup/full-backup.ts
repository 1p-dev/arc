// Starting a backup: the one path `backup.export.start` and the Move panel take.
//
// `startBackup` checks the scope, the selection and its exclusions, sizes the
// backup (estimate.ts), refuses one that cannot be prepared here (too large
// for the free space, or more files than a restore reads, named by folder),
// and starts the export with the estimate's summary. `startFullBackup` is the
// full backup the Backup tab's two buttons prepare: the `instance` scope, every
// type, with workspace files and agent skills. Lane 6 binds it as
// `prepareFullBackup`, so "Move to another Easy" prepares exactly what
// "Download backup" does.
//
// The password re-check comes before either is called (the RPC handler's, or
// lane 6's); nothing here asks for it.

import { getEasyBuildInfo } from "../platform/build-info.js";
import { archiveEntryLimit, tooManyFilesMessage } from "./entry-limit.js";
import { estimateExport, preparedSetPlanner } from "./estimate.js";
import { startExport } from "./export.js";
import type { ExportStartResponse, PassphraseRefusalCode } from "./full-contracts.js";
import type { ExportFlags, ExportScope, Selection } from "./manifest.js";
import {
  BackupPassphrase,
  PASSPHRASE_REFUSAL_MESSAGES,
  checkBackupPassphrase,
  passphrasePartEncryption,
} from "./part-encryption.js";
import { DEFAULT_PART_BYTES, type PreparedSetPlan } from "./prepared-set.js";
import {
  captureExportProjectGraph,
  exportSelectionFor,
  scopeEligibleIds,
  validateExportScope,
  validateSelectionExclusions,
  type SelectionExclusions,
} from "./scope.js";

/** How long prepared parts stay downloadable. */
const BACKUP_TTL_MS = 24 * 60 * 60 * 1000;

/** Why a backup could not start: the code `backup.export.start` and `backup.move.issue` answer. */
export type BackupStartRefusalCode = "invalid_scope" | "wont_fit" | "too_many_files" | PassphraseRefusalCode;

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
}

/** A size in decimal units (1 GB is 1,000,000,000 bytes), as the Backups page writes every size. */
function formatBytes(bytes: number): string {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`;
}

/** Starts one backup. Throws `BackupStartError` for a request it refuses. */
export async function startBackup(params: StartBackupParams): Promise<ExportStartResponse> {
  const { scope, flags } = params;
  const selection = exportSelectionFor(scope, params.selection);
  try {
    validateExportScope(scope, selection);
    validateSelectionExclusions(selection, params.exclude);
    scopeEligibleIds(scope, selection, captureExportProjectGraph(scope));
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

  // The prepared set's own plan sizes it and holds its space until the export ends.
  const held: { plan?: Extract<PreparedSetPlan, { ok: true }> } = {};
  const {
    response: estimate,
    summary,
    entries,
  } = await estimateExport(
    { scope, selection, flags },
    {
      plan: preparedSetPlanner((plan) => {
        held.plan = plan;
      }),
      partBytes: DEFAULT_PART_BYTES,
    },
  );
  const plan = held.plan;
  // Everything stays in, dependency folders too: a backup a restore could not read is refused, by folder.
  if (entries.total > archiveEntryLimit()) {
    plan?.reservation.release();
    throw new BackupStartError(
      "too_many_files",
      tooManyFilesMessage(entries.total, archiveEntryLimit(), entries.files),
    );
  }
  if (!estimate.fits || !plan) {
    throw new BackupStartError(
      "wont_fit",
      `This backup needs about ${formatBytes(estimate.archiveBytes)} and this instance has ${formatBytes(estimate.freeBytes)} free.`,
    );
  }
  const reservation = plan.reservation;

  // The passphrase lives as bytes for this export only, zeroed when it ends.
  const passphrase = params.passphrase !== undefined ? BackupPassphrase.from(params.passphrase) : undefined;
  try {
    const exportId = startExport({
      selection,
      ...(params.exclude ? { exclude: params.exclude } : {}),
      scope,
      flags,
      actor: params.actor,
      platformVersion: params.platformVersion ?? getEasyBuildInfo().commit,
      ttlMs: BACKUP_TTL_MS,
      preparedSetMode: plan.mode,
      storageReservation: reservation,
      ...(passphrase ? { encryption: passphrasePartEncryption(passphrase) } : {}),
      summary: { ...summary, encrypted: passphrase !== undefined },
      onComplete: () => passphrase?.dispose(),
    });
    return { exportId, mode: plan.mode };
  } catch (error) {
    passphrase?.dispose();
    reservation.release();
    throw error;
  }
}

/** What a full backup carries besides every entity: workspace files and each agent's own skills. */
export const FULL_BACKUP_FLAGS = {
  includeDependencies: true,
  includeWorkspaceFiles: true,
  includeAgentSkills: true,
} as const;

/**
 * Prepares a full backup: the `instance` scope and every type, as the Backup
 * tab's buttons do. The caller has already re-checked the operator's password.
 */
export async function startFullBackup(params: {
  actor: string;
  includeSecrets: boolean;
  passphrase?: string;
}): Promise<ExportStartResponse> {
  return await startBackup({
    actor: params.actor,
    scope: { kind: "instance" },
    flags: { ...FULL_BACKUP_FLAGS, includeSecrets: params.includeSecrets }, // secret-scan-ok: a field name, not a credential
    ...(params.passphrase !== undefined ? { passphrase: params.passphrase } : {}),
  });
}
