// Starting a backup: the one path `backup.export.start` and the Move panel take.
//
// `startBackup` checks the scope, the selection and its exclusions, sizes the
// backup (estimate.ts), refuses one that cannot be prepared here, and starts
// the export with the estimate's summary. `startFullBackup` is the full backup
// the Backup tab's two buttons prepare: the `instance` scope, every type, with
// workspace files and agent skills. Lane 6 binds it as `prepareFullBackup`, so
// "Move to another Easy" prepares exactly what "Download backup" does.
//
// The password re-check comes before either is called (the RPC handler's, or
// lane 6's); nothing here asks for it.

import { serveFilePath } from "../agents/tools/serve-file.js";
import { getEasyBuildInfo } from "../platform/build-info.js";
import { ESTIMATE_PART_BYTES, estimateExport, freeSpacePlanner } from "./estimate.js";
import { backupsDir, startExport } from "./export.js";
import type { ExportStartResponse } from "./full-contracts.js";
import type { ExportFlags, ExportScope, Selection } from "./manifest.js";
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

/** A backup that could not start, with the code the RPC answers. */
export class BackupStartError extends Error {
  constructor(
    readonly code: "invalid_scope" | "wont_fit",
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
  /** Encrypts the parts; lane 4 wires it (mandatory when secrets are included). */
  passphrase?: string;
  /** The build that writes the archive; this process's own by default. */
  platformVersion?: string;
}

function formatBytes(bytes: number): string {
  const gib = bytes / 1024 ** 3;
  return gib >= 1 ? `${gib.toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}

/** Registers a finished part for download (the prepared set replaces this when lane 3 lands). */
async function servePart({ path, filename }: { path: string; filename: string }): Promise<{ serveToken: string }> {
  const served = serveFilePath(path, {
    filename,
    contentType: "application/zip",
    ttlMinutes: BACKUP_TTL_MS / 60_000,
    maxTtlMinutes: BACKUP_TTL_MS / 60_000,
    // The export part was written for this download and goes with it.
    ownsFile: true,
    servedFor: "backup export",
  });
  return { serveToken: served.token }; // secret-scan-ok: a field name, not a credential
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

  // INTEGRATION (lanes 3 and 4): `planPreparedSet({ archiveBytes })` replaces
  // this planner and its reservation goes to `startExport`; the passphrase is
  // checked (`checkBackupPassphrase`), wrapped (`BackupPassphrase.from`) and
  // becomes `encryption: passphrasePartEncryption(passphrase)`, disposed in
  // `onComplete`; and `summary` (with `encrypted`) goes to `startExport`.
  const { response: estimate, summary } = await estimateExport(
    { scope, selection, flags },
    { plan: freeSpacePlanner(backupsDir(), ESTIMATE_PART_BYTES), partBytes: ESTIMATE_PART_BYTES },
  );
  if (!estimate.fits) {
    throw new BackupStartError(
      "wont_fit",
      `This backup needs about ${formatBytes(estimate.archiveBytes)} and this instance has ${formatBytes(estimate.freeBytes)} free.`,
    );
  }
  void summary;

  const exportId = startExport({
    selection,
    ...(params.exclude ? { exclude: params.exclude } : {}),
    scope,
    flags,
    actor: params.actor,
    platformVersion: params.platformVersion ?? getEasyBuildInfo().commit,
    ttlMs: BACKUP_TTL_MS,
    onPartFinalized: servePart,
  });
  return { exportId, mode: estimate.mode };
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
