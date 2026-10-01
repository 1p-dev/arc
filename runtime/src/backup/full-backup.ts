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
//
// Sizing can take a while on a large instance, and the Backup tab gives up on
// a request after 30 seconds. So the export is claimed first (its row and its
// prepared set, which `backup.export.status` reads), the sizing is shared with
// any estimate already running or just finished (`measureBackup`), and the
// reply waits for it only `START_REPLY_BOUND_MS`: within that, a refusal comes
// back as before and leaves nothing behind; past it, the reply carries the
// export id with `mode: null`, and the export goes on, or fails with the
// refusal as its reason, where its status shows it. One full backup builds at
// a time: a second start with the same flags and passphrase (a retry after a
// timeout) answers with the one building; any other is refused, `in_progress`.

import { createHmac, randomBytes } from "node:crypto";
import { getEasyBuildInfo } from "../platform/build-info.js";
import { archiveEntryLimit, tooManyFilesMessage } from "./entry-limit.js";
import { estimateExport, preparedSetPlanner } from "./estimate.js";
import { abandonClaim, claimExport, failClaim, launchExport } from "./export.js";
import type { ExportStartResponse, PassphraseRefusalCode } from "./full-contracts.js";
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
export type BackupStartRefusalCode =
  | "invalid_scope"
  | "wont_fit"
  | "too_many_files"
  | "in_progress"
  | "start_failed"
  | PassphraseRefusalCode;

/** How long a start waits for the backup to be sized before it replies with the export id alone. */
export const START_REPLY_BOUND_MS = 8_000;
let startReplyBoundMs = START_REPLY_BOUND_MS;

/** Tests: how long a start waits for the sizing (null restores the default). */
export function setStartReplyBoundForTests(ms: number | null): void {
  startReplyBoundMs = ms ?? START_REPLY_BOUND_MS;
}

/** What a building full backup was started with, to tell a retry from a different backup. Held in memory only. */
interface FullBackupStart {
  includeSecrets: boolean;
  /** A keyed hash of the passphrase (never the passphrase), or null without one. */
  passphraseTag: string | null;
}

const PASSPHRASE_TAG_KEY = randomBytes(32);
const fullStarts = new Map<string, FullBackupStart>();
/** Starts still being sized, by export id: deleting the export stops its sizing. */
const sizingStarts = new Map<string, AbortController>();

/**
 * Stops the sizing of a backup whose export is being deleted before it ran;
 * true when there was one. Its start then never launches it, and the slot for
 * one full backup at a time is free once the row has gone.
 */
export function cancelBackupStart(exportId: string): boolean {
  const controller = sizingStarts.get(exportId);
  if (!controller) {
    return false;
  }
  controller.abort(new Error("backup: this backup was deleted before it started"));
  sizingStarts.delete(exportId);
  return true;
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
 * Starts one backup. Throws `BackupStartError` for a request it refuses. The
 * reply's `mode` is null when it came before the backup was sized.
 */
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
  const claimed = claimExport({
    selection,
    ...(params.exclude ? { exclude: params.exclude } : {}),
    scope,
    flags,
    actor: params.actor,
    ttlMs: BACKUP_TTL_MS,
    ...(encryption ? { encryption } : {}),
  });
  if (full) {
    fullStarts.set(claimed.id, { includeSecrets: flags.includeSecrets, passphraseTag: tag }); // secret-scan-ok: a flag and a keyed hash, not a credential
  }
  const sizing = new AbortController();
  sizingStarts.set(claimed.id, sizing);
  const done = (): void => {
    passphrase?.dispose();
    fullStarts.delete(claimed.id);
  };

  // Once the reply has gone, a refusal can no longer be answered: the export
  // fails with it as its reason instead, where its status shows it. Each side
  // reads and sets `turn.phase` with no await between, so they cannot cross.
  const turn: { phase: "waiting" | "replied" | "refused" } = { phase: "waiting" };
  const sized = (async (): Promise<ExportStartResponse> => {
    const held: { plan?: Extract<PreparedSetPlan, { ok: true }> } = {};
    try {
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
        throw new BackupStartError(
          "wont_fit",
          `This backup needs about ${formatBytes(estimate.archiveBytes)} and this instance has ${formatBytes(estimate.freeBytes)} free.`,
        );
      }
      launchExport(claimed, {
        selection,
        ...(params.exclude ? { exclude: params.exclude } : {}),
        scope,
        flags,
        actor: params.actor,
        platformVersion: params.platformVersion ?? getEasyBuildInfo().commit,
        ttlMs: BACKUP_TTL_MS,
        preparedSetMode: plan.mode,
        storageReservation: plan.reservation,
        ...(encryption ? { encryption } : {}),
        summary: { ...summary, encrypted: passphrase !== undefined },
        onComplete: done,
      });
      return { exportId: claimed.id, mode: plan.mode };
    } catch (error) {
      sizingStarts.delete(claimed.id);
      held.plan?.reservation.release();
      done();
      const refusal =
        error instanceof BackupStartError
          ? error
          : new BackupStartError("start_failed", error instanceof Error ? error.message : String(error));
      if (turn.phase === "replied") {
        failClaim(claimed.id, { actor: params.actor }, refusal.message);
      } else {
        turn.phase = "refused";
        abandonClaim(claimed.id);
      }
      throw refusal;
    }
  })();

  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), startReplyBoundMs);
    timer.unref?.();
  });
  try {
    const answer = await Promise.race([sized, bound]);
    if (answer) {
      return answer;
    }
    if (turn.phase === "refused") {
      // Refused in the same moment the wait ran out: still a refusal, and nothing was left behind.
      return await sized;
    }
    turn.phase = "replied";
    // The export goes on, or fails with its reason, in the background.
    sized.catch(() => undefined);
    return { exportId: claimed.id, mode: null };
  } finally {
    clearTimeout(timer);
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
