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
 * moves), and downloads each into the import's own folder (`pullPartialsDir`). Lane 4 owns the password re-check (`verifyReauthProof`), the signed-in
 * user behind a client, reading an encrypted part's `age` header and whether an
 * import is unlocked; lane 2 owns the fresh check.
 *
 * The shapes below are those functions' own and `productionDeps` binds them;
 * a test replaces any of them with `configureBackupMoveDeps` or passes its own.
 * A code issued with no export prepares lane 1's full backup (`startFullBackup`).
 */

import type { FileHandle } from "node:fs/promises";
import type { StorageAdmissionResult } from "../../infra/storage-admission.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { writeAudit } from "../audit.js";
import type {
  AuditActionV7,
  ExportStatusResponse,
  FreshCheckResult,
  ManifestSummaryV7,
  ReauthProof,
  ReauthRefusalCode,
  ReplacedBuiltIns,
} from "../full-contracts.js";
import { pullPartialsDir } from "../import-staging-dir.js";
import {
  confirmPartDelivered,
  openPreparedPart,
  openPreparedSetManifest,
  preparedSetStatus,
  preparedSetSummary,
  subscribePreparedSet,
  type OpenedPreparedFile,
  type PreparedSetEvent,
} from "../prepared-set.js";
import type { ReauthClient } from "../reauth.js";
import { MoveSourceError } from "./errors.js";

/** Lane 3's prepared file and events, as its own module names them. */
export type { OpenedPreparedFile, PreparedSetEvent } from "../prepared-set.js";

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
  /** A new import whose parts arrive by pull; the listing's export id and encryption are fixed on it before any part. */
  createPullImport(
    actor: string,
    source: { exportId: string; encrypted: boolean },
    options?: { startedBySessionKey?: string | null },
  ): Promise<{ importId: string }>;
  /** Hold staging space for a part before any byte of it moves. */
  admitStagingBytes(importId: string, bytes: number): Promise<StorageAdmissionResult>;
  /** Identify a verified part, check its export id, rename it into staging and count it in. */
  stageReceivedPart(importId: string, receivedPath: string, nameHint: string): Promise<StageReceivedResult>;
  /** Whether a restore of this many bytes would fit, before anything is created. */
  checkImportFits(bytes: number): Promise<{ ok: true } | { ok: false; detail: string }>;
  /** Free bytes where imports are staged, null when it cannot be measured. */
  stagingFreeBytes(): Promise<number | null>;
  /** Where a part being pulled into this import is written until it is verified: inside the import's staging, never a shared temp folder. */
  pullPartialsDir(importId: string): string;
  /** Called once an agent-initiated pull finishes and its import is `staged`, to kick off its background preview. */
  onPullStaged?: (importId: string) => void;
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
  actorOf(client: unknown): Promise<string>;
  /** Lane 4's reading of the `age` header at the start of an encrypted part, base64, or null when there is none. */
  readAgeHeaderBase64(handle: FileHandle): Promise<string | null>;
  /** Lane 4: whether the import's passphrase has been checked (`backup.import.unlock`). */
  isImportUnlocked(importId: string): Promise<boolean>;
  /** Lane 2's fresh check of this instance, or null when it cannot say yet. */
  freshCheck(): Promise<FreshCheckResult | null>;
  /** This instance's built-in items a full restore replaces with the backup's (`restore-builtins.ts`), for the confirm screen. */
  replacedBuiltIns(): Promise<ReplacedBuiltIns>;
  audit(actor: string, action: AuditActionV7, targetId: string, details?: Record<string, unknown>): void;
};

/** Thrown by a seam that is not bound yet; the RPCs answer it as `unavailable`. */
export class BackupMoveUnavailableError extends Error {
  constructor(what: string) {
    super(`backup_move_unavailable:${what}`);
    this.name = "BackupMoveUnavailableError";
  }
}

/** Longest `age` header lane 4 parses; an encrypted part's header is a few hundred bytes. */
const AGE_HEADER_READ_BYTES = 64 * 1024 + 1;

/**
 * The real seams. Lane 3's prepared set is light by design and loaded with the
 * move; the import staging, lane 4's encryption and unlock and the password
 * re-check load on first use, which keeps the zip reader out of the gateway's
 * eager graph (`gateway/gateway-eager-graph.test.ts`).
 */
function productionDeps(): BackupMoveDeps {
  return {
    preparedSet: {
      preparedSetStatus,
      preparedSetSummary,
      openPreparedPart,
      openPreparedSetManifest,
      subscribePreparedSet,
      confirmPartDelivered: (exportId, partNumber, via) => confirmPartDelivered(exportId, partNumber, via),
      // The same full backup the Backup tab's Download prepares (`startFullBackup`); the
      // password was checked by `backup.move.issue` before this is called. A refusal keeps
      // its code (a passphrase missing or too short, a backup that will not fit).
      async prepareFullBackup({ actor, includeSecrets, passphrase }) {
        const { startFullBackup, BackupStartError } = await import("../full-backup.js");
        try {
          const { exportId } = await startFullBackup({
            actor,
            includeSecrets, // secret-scan-ok: a boolean flag name
            ...(passphrase !== undefined ? { passphrase } : {}),
          });
          return { exportId };
        } catch (error) {
          throw error instanceof BackupStartError ? new MoveSourceError(error.code, error.message) : error;
        }
      },
    },
    staging: {
      async createPullImport(actor, source, options) {
        const { createImportRecord } = await import("../import-staging.js");
        return { importId: createImportRecord(actor, source, options).id };
      },
      async admitStagingBytes(importId, bytes) {
        const { admitStagingBytes } = await import("../import-staging.js");
        return await admitStagingBytes(importId, bytes);
      },
      async stageReceivedPart(importId, receivedPath, nameHint) {
        const { stageReceivedPart } = await import("../import-staging.js");
        const staged = await stageReceivedPart(importId, receivedPath, nameHint);
        return staged.ok
          ? { ok: true, filename: staged.filename }
          : { ok: false, code: staged.code, message: staged.message };
      },
      async checkImportFits(bytes) {
        const { checkImportFits } = await import("../import-staging.js");
        return await checkImportFits(bytes);
      },
      async stagingFreeBytes() {
        const { stagingFreeBytes } = await import("../import-staging.js");
        return await stagingFreeBytes();
      },
      // Light, and asked synchronously by the transfer component before any part byte moves.
      pullPartialsDir,
      onPullStaged(importId) {
        void Promise.all([
          import("../import-background.js"),
          import("../import-staging.js"),
          import("../import-unlock.js"),
        ])
          .then(([{ startPreview }, { isImportEncrypted }, { isImportUnlocked }]) => {
            if (isImportEncrypted(importId) && !isImportUnlocked(importId)) {
              return;
            }
            startPreview(importId);
          })
          .catch(() => undefined);
      },
    },
    async verifyReauth(proof, client) {
      const { verifyReauthProof, REAUTH_REFUSAL_MESSAGES } = await import("../reauth.js");
      const checked = await verifyReauthProof({ proof, client: client as ReauthClient | null });
      return checked.ok
        ? { ok: true, userId: checked.userId }
        : { ok: false, code: checked.refusal, message: REAUTH_REFUSAL_MESSAGES[checked.refusal] };
    },
    async actorOf(client) {
      const { signedInUserId } = await import("../reauth.js");
      return signedInUserId(client as ReauthClient | null) ?? "unknown";
    },
    async readAgeHeaderBase64(handle) {
      const { parseAgeHeader } = await import("../part-encryption.js");
      const buffer = Buffer.alloc(AGE_HEADER_READ_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      try {
        return parseAgeHeader(buffer.subarray(0, bytesRead)).bytes.toString("base64");
      } catch {
        // Not an `age` file, or a header lane 4 cannot read: the listing carries none.
        return null;
      }
    },
    async isImportUnlocked(importId) {
      const { isImportUnlocked } = await import("../import-unlock.js");
      return isImportUnlocked(importId);
    },
    async freshCheck() {
      const { checkFresh } = await import("../fresh-check.js");
      return await checkFresh();
    },
    async replacedBuiltIns() {
      const { replacedBuiltIns } = await import("../restore-builtins.js");
      return replacedBuiltIns();
    },
    audit(actor, action, targetId, details) {
      writeAudit(actor, action, targetId, details);
    },
  };
}

// One slot per process, across the plugin loader's second graph of the backup domain
// (`backup-state.plugin-graph.test.ts` says why): whichever graph binds, both read it.
const slot = () =>
  resolveGlobalSingleton<{ deps: BackupMoveDeps | null }>(Symbol.for("player-one.backup-move.deps"), () => ({
    deps: null,
  }));

/** The move's seams as bound now. */
export function backupMoveDeps(): BackupMoveDeps {
  const state = slot();
  state.deps ??= productionDeps();
  return state.deps;
}

/** Bind the real seams (production, once lanes 2 to 4 are on main) or a test's. Omitted parts keep what is bound. */
export function configureBackupMoveDeps(deps: Partial<BackupMoveDeps> | null): void {
  slot().deps = deps ? { ...backupMoveDeps(), ...deps } : null;
}
