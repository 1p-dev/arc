/**
 * What the move needs from the rest of the backup round, as one seam.
 *
 * The OLD instance serves lane 3's prepared set (`backup/prepared-set.ts`): a
 * part or the prepared-set manifest opened read-only, its current state and
 * summary, the events that say a part is ready, and `confirmPartDelivered`,
 * which lets the rolling window delete a part once its move receipt confirms
 * it. The NEW instance lands parts in lane 3's import staging
 * (`import-staging.ts`: `admitStagingBytes`, `stageReceivedPart`, and
 * `checkImportFits` and `stagingFreeBytes` for the space check before any part
 * moves). Lane 4 owns the password re-check (`verifyReauthProof`), the signed-in
 * user behind a client, reading an encrypted part's `age` header and whether an
 * import is unlocked; lane 2 owns the fresh check.
 *
 * The shapes below are those functions' own, so binding is a pass-through
 * (`configureBackupMoveDeps`, called with the real functions once they are on
 * main). Until then every seam refuses as unavailable or answers "unknown",
 * except the two that exist today: the audit log and creating an import record.
 */

import type { FileHandle } from "node:fs/promises";
import type { StorageAdmissionResult } from "../../infra/storage-admission.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { writeAudit, type AuditAction } from "../audit.js";
import type {
  AuditActionV7,
  ExportStatusResponse,
  FreshCheckResult,
  ManifestSummaryV7,
  PreparedPartStatus,
  PreparedSetMode,
  ReauthProof,
  ReauthRefusalCode,
} from "../full-contracts.js";

/** A prepared file opened read-only. The handle passes to the transfer component, which always closes it. */
export type OpenedPreparedFile = { handle: FileHandle; filename: string; bytes: number; sha256: string };

/** Lane 3's prepared-set events (`subscribePreparedSet`). They do not survive a restart. */
export type PreparedSetEvent =
  | { kind: "partReady"; exportId: string; part: PreparedPartStatus }
  | { kind: "complete"; exportId: string; partCount: number; mode: PreparedSetMode }
  | { kind: "partDelivered"; exportId: string; partNumber: number; via: "download" | "move" }
  | { kind: "failed"; exportId: string; error: string };

export type BackupMovePreparedSet = {
  /** The export's persisted state in the `backup.export.status` shape, or null when there is no such export. */
  preparedSetStatus(exportId: string): Promise<ExportStatusResponse | null>;
  /** The export's summary: the estimate's until the manifest exists, then the manifest's. */
  preparedSetSummary(exportId: string): ManifestSummaryV7 | null;
  openPreparedPart(exportId: string, partNumber: number): Promise<OpenedPreparedFile | null>;
  openPreparedSetManifest(exportId: string): Promise<OpenedPreparedFile | null>;
  subscribePreparedSet(listener: (event: PreparedSetEvent) => void): () => void;
  /** A part's move receipt confirmed it: the rolling window may delete it and free the writer. */
  confirmPartDelivered(exportId: string, partNumber: number, via: "move"): void | Promise<void>;
  /** Start preparing a full backup to move, when `backup.move.issue` names no export. */
  prepareFullBackup(p: {
    actor: string;
    includeSecrets: boolean;
    passphrase?: string;
    reauth: ReauthProof;
  }): Promise<{ exportId: string }>;
};

/** Lane 3's answer for a received file (`stageReceivedPart`). */
export type StageReceivedResult = { ok: true; filename: string } | { ok: false; code: string; message: string };

export type BackupMovePullStaging = {
  /** A new import whose parts arrive by pull. */
  createPullImport(actor: string): Promise<{ importId: string }>;
  /** Hold staging space for a part before any byte of it moves. */
  admitStagingBytes(importId: string, bytes: number): Promise<StorageAdmissionResult>;
  /** Identify a verified part, check its export id, rename it into staging and count it in. */
  stageReceivedPart(importId: string, receivedPath: string, nameHint: string): Promise<StageReceivedResult>;
  /** Whether a restore of this many bytes would fit, before anything is created. */
  checkImportFits(bytes: number): Promise<{ ok: true } | { ok: false; detail: string }>;
  /** Free bytes where imports are staged, null when it cannot be measured. */
  stagingFreeBytes(): Promise<number | null>;
};

/** The password re-check's answer: who proved it, or why not in a sentence for a log. */
export type BackupMoveReauthResult =
  | { ok: true; userId: string }
  | { ok: false; code: ReauthRefusalCode; message: string };

export type BackupMoveDeps = {
  preparedSet: BackupMovePreparedSet;
  staging: BackupMovePullStaging;
  /** Lane 4's `verifyReauthProof({ proof, client })`, handed the RPC handler's `client`; fails closed. */
  verifyReauth(proof: unknown, client: unknown): Promise<BackupMoveReauthResult>;
  /** The signed-in user behind an RPC's `client`, for the audit log. */
  actorOf(client: unknown): string;
  /** Lane 4's reading of the `age` header at the start of an encrypted part, base64, or null when there is none. */
  readAgeHeaderBase64(handle: FileHandle): Promise<string | null>;
  /** Lane 4: whether the import's passphrase has been checked (`backup.import.unlock`). */
  isImportUnlocked(importId: string): boolean;
  /** Lane 2's fresh check of this instance, or null when it cannot say yet. */
  freshCheck(): Promise<FreshCheckResult | null>;
  audit(actor: string, action: AuditActionV7, targetId: string, details?: Record<string, unknown>): void;
};

/** Thrown by a seam that is not bound yet; the RPCs answer it as `unavailable`. */
export class BackupMoveUnavailableError extends Error {
  constructor(what: string) {
    super(`backup_move_unavailable:${what}`);
    this.name = "BackupMoveUnavailableError";
  }
}

const unavailable = (what: string) => async (): Promise<never> => {
  throw new BackupMoveUnavailableError(what);
};

function defaultDeps(): BackupMoveDeps {
  return {
    preparedSet: {
      preparedSetStatus: async () => null,
      preparedSetSummary: () => null,
      openPreparedPart: async () => null,
      openPreparedSetManifest: async () => null,
      subscribePreparedSet: () => () => {},
      confirmPartDelivered: () => {},
      prepareFullBackup: unavailable("prepareFullBackup"),
    },
    staging: {
      async createPullImport(actor) {
        // Loaded on use: the import machinery stays out of the gateway's eager graph.
        const { createImportRecord } = await import("../import-staging.js");
        return { importId: createImportRecord(actor).id };
      },
      admitStagingBytes: async () => ({ ok: false, reason: "capacity_unreadable", detail: "not bound" }),
      stageReceivedPart: async () => ({ ok: false, code: "import_closed", message: "not bound" }),
      checkImportFits: async () => ({ ok: true }),
      stagingFreeBytes: async () => null,
    },
    verifyReauth: async () => ({
      ok: false,
      code: "reauth_unavailable",
      message: "The password check is not available on this instance yet.",
    }),
    actorOf: () => "unknown",
    readAgeHeaderBase64: async () => null,
    isImportUnlocked: () => false,
    freshCheck: async () => null,
    audit(actor, action, targetId, details) {
      // The audit table stores any action text; lane 1 widens `writeAudit` to AuditActionV7.
      writeAudit(actor, action as AuditAction, targetId, details);
    },
  };
}

// One slot per process, across the plugin loader's second graph of the backup domain
// (`backup-state.plugin-graph.test.ts` says why): whichever graph binds, both read it.
const slot = () =>
  resolveGlobalSingleton<{ deps: BackupMoveDeps | null }>(Symbol.for("easy.backup-move.deps"), () => ({ deps: null }));

/** The move's seams as bound now. */
export function backupMoveDeps(): BackupMoveDeps {
  const state = slot();
  state.deps ??= defaultDeps();
  return state.deps;
}

/** Bind the real seams (production, once lanes 2 to 4 are on main) or a test's. Omitted parts keep what is bound. */
export function configureBackupMoveDeps(deps: Partial<BackupMoveDeps> | null): void {
  slot().deps = deps ? { ...backupMoveDeps(), ...deps } : null;
}
