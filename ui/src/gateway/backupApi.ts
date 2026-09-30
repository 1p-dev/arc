import { useMemo } from "react";
import { MAX_BACKUP_PASSPHRASE_LENGTH, MIN_BACKUP_PASSPHRASE_LENGTH } from "./backupContracts";
import type { GatewayClient } from "./client";
import { useGateway } from "./hooks";
import type {
  AuditListRequest,
  AuditListResponse,
  ExportCandidatesRequest,
  ExportCandidatesResponse,
  ExportCountsRequest,
  ExportCountsResponse,
  ExportEstimateRequest,
  ExportEstimateResponse,
  ExportListRequest,
  ExportListResponse,
  ExportStartRequest,
  ExportStartResponse,
  ExportStatusResponse,
  ImportApplyRequest,
  ImportApplyResponse,
  ImportCreateRequest,
  ImportCreateResponse,
  ImportGoLiveResponse,
  ImportItemsRequest,
  ImportItemsResponse,
  ImportPlanRequest,
  ImportPlanResponse,
  ImportPreviewResponse,
  ImportStatusResponse,
  ImportUnlockRequest,
  ImportUnlockResponse,
  MoveAvailabilityResponse,
  MoveIssueRequest,
  MoveIssueResponse,
  MoveRevokeRequest,
  MoveRevokeResponse,
  MoveStatusRequest,
  MoveStatusResponse,
  PassphraseRefusalCode,
  PullConfirmRequest,
  PullConfirmResponse,
  PullStartRequest,
  PullStartResponse,
  PullStatusRequest,
  PullStatusResponse,
  ReauthRefusalCode,
  Selection,
  SelectionMode,
  UnlockRefusalCode,
} from "./backupContracts";

// Typed wrappers for the backup RPCs. The shapes are the runtime's, mirrored in
// backupContracts.ts (parity-tested against runtime/src/backup/full-contracts.ts).
export * from "./backupContracts";

/** A backup RPC the runtime answered with an error. `code` is the runtime's own
 *  error code (`wrong_passphrase`, `invalid_cursor`, ...), for the caller to
 *  word; `message` is the runtime's text. */
export class BackupRpcError extends Error {
  readonly code: string;
  readonly method: string;

  constructor(method: string, code: string, message: string) {
    super(message);
    this.name = "BackupRpcError";
    this.code = code;
    this.method = method;
  }
}

type RequestClient = Pick<GatewayClient, "request">;

async function call<T>(gw: RequestClient, method: string, params: object = {}): Promise<T> {
  const res = await gw.request(method, params as Record<string, unknown>);
  if (!res.ok) {
    throw new BackupRpcError(method, res.error?.code ?? "unknown", res.error?.message || `${method} failed`);
  }
  return res.payload as T;
}

/** The backup RPCs, bound to one gateway client. `useBackupApi` is the hook. */
export function createBackupApi(gw: RequestClient) {
  return {
    // Export ---------------------------------------------------------------
    startExport: (req: ExportStartRequest) => call<ExportStartResponse>(gw, "backup.export.start", req),
    estimateExport: (req: ExportEstimateRequest) => call<ExportEstimateResponse>(gw, "backup.export.estimate", req),
    exportStatus: (exportId: string) => call<ExportStatusResponse>(gw, "backup.export.status", { exportId }),
    listExports: (req: ExportListRequest) => call<ExportListResponse>(gw, "backup.export.list", req),
    listCandidates: (req: ExportCandidatesRequest) =>
      call<ExportCandidatesResponse>(gw, "backup.export.candidates", req),
    countCandidates: (req: ExportCountsRequest) => call<ExportCountsResponse>(gw, "backup.export.counts", req),
    deleteExport: (exportId: string) => call<unknown>(gw, "backup.export.delete", { exportId }),
    rerunExport: (exportId: string) => call<{ exportId: string }>(gw, "backup.export.rerun", { exportId }),

    // Import ---------------------------------------------------------------
    createImport: (req: ImportCreateRequest = {}) => call<ImportCreateResponse>(gw, "backup.import.create", req),
    importStatus: (importId: string) => call<ImportStatusResponse>(gw, "backup.import.status", { importId }),
    previewImport: (importId: string) => call<ImportPreviewResponse>(gw, "backup.import.preview", { importId }),
    importItems: (req: ImportItemsRequest) => call<ImportItemsResponse>(gw, "backup.import.items", req),
    planImport: (req: ImportPlanRequest) => call<ImportPlanResponse>(gw, "backup.import.plan", req),
    applyImport: (req: ImportApplyRequest) => call<ImportApplyResponse>(gw, "backup.import.apply", req),
    unlockImport: (req: ImportUnlockRequest) => call<ImportUnlockResponse>(gw, "backup.import.unlock", req),
    goLive: (importId: string) => call<ImportGoLiveResponse>(gw, "backup.import.golive", { importId }),
    cancelImport: (importId: string) => call<unknown>(gw, "backup.import.cancel", { importId }),

    // Audit ----------------------------------------------------------------
    listAudit: (req: AuditListRequest) => call<AuditListResponse>(gw, "backup.audit.list", req),

    // Move and pull (lane 6's panels use these) -----------------------------
    moveAvailability: () => call<MoveAvailabilityResponse>(gw, "backup.move.availability"),
    issueMove: (req: MoveIssueRequest) => call<MoveIssueResponse>(gw, "backup.move.issue", req),
    revokeMove: (req: MoveRevokeRequest) => call<MoveRevokeResponse>(gw, "backup.move.revoke", req),
    moveStatus: (req: MoveStatusRequest) => call<MoveStatusResponse>(gw, "backup.move.status", req),
    startPull: (req: PullStartRequest) => call<PullStartResponse>(gw, "backup.pull.start", req),
    confirmPull: (req: PullConfirmRequest) => call<PullConfirmResponse>(gw, "backup.pull.confirm", req),
    pullStatus: (req: PullStatusRequest) => call<PullStatusResponse>(gw, "backup.pull.status", req),
  };
}

export type BackupApi = ReturnType<typeof createBackupApi>;

export function useBackupApi(): BackupApi {
  const gw = useGateway();
  return useMemo(() => createBackupApi(gw), [gw]);
}

/**
 * One selection key on the wire. "Select all" never sends every id: it sends
 * the existing `"all"` plus the ids unticked since (`exclude`), resolved within
 * the scope on the server. An explicit pick sends its ids.
 */
export function selectionKeyToWire(mode: SelectionMode): { value: "all" | string[]; exclude: string[] | null } {
  if (mode.mode === "all") {
    return { value: "all", exclude: mode.except.length > 0 ? [...mode.except] : null };
  }
  return { value: [...mode.ids], exclude: null };
}

/** Builds `selection` and `exclude` for `backup.export.start` from per-key modes. Empty picks are left out. */
export function selectionToWire(
  modes: Partial<Record<keyof Selection, SelectionMode>>,
): { selection: Selection; exclude: Partial<Record<keyof Selection, string[]>> | undefined } {
  const selection: Selection = {};
  const exclude: Partial<Record<keyof Selection, string[]>> = {};
  for (const [key, mode] of Object.entries(modes) as Array<[keyof Selection, SelectionMode | undefined]>) {
    if (!mode) continue;
    if (mode.mode === "some" && mode.ids.length === 0) continue;
    const wire = selectionKeyToWire(mode);
    selection[key] = wire.value;
    if (wire.exclude) exclude[key] = wire.exclude;
  }
  return { selection, exclude: Object.keys(exclude).length > 0 ? exclude : undefined };
}

/** The password re-check's refusals, in plain words. Exhaustive over the contract's codes. */
export const REAUTH_REFUSAL_WORDS: Record<ReauthRefusalCode, string> = {
  reauth_required: "Enter your password to do this.",
  reauth_failed: "That password is wrong. Try again.",
  reauth_locked: "Too many wrong passwords. Wait 15 minutes, then try again.",
  reauth_unavailable:
    "This needs your password, but this connection isn't signed in with one. Sign in to the web UI with your password, then try again.",
};

/** Why a backup passphrase was refused, in plain words. */
export const PASSPHRASE_REFUSAL_WORDS: Record<PassphraseRefusalCode, string> = {
  passphrase_required: "Choose a passphrase to encrypt this backup.",
  weak_passphrase: `That passphrase is too short. Use at least ${MIN_BACKUP_PASSPHRASE_LENGTH} characters.`,
  passphrase_too_long: `That passphrase is too long. Use at most ${MAX_BACKUP_PASSPHRASE_LENGTH} characters.`,
};

/** Why `backup.import.unlock` refused, in plain words. */
export const UNLOCK_REFUSAL_WORDS: Record<UnlockRefusalCode, string> = {
  invalid_request: "Easy couldn't check the passphrase. Start the restore again.",
  passphrase_required: "Enter the backup's passphrase.",
  wrong_passphrase: "That passphrase is wrong. Try again.",
  too_many_attempts: "Too many wrong passphrases for this backup. Wait 15 minutes, then try again.",
  not_encrypted: "This backup isn't encrypted, so it needs no passphrase.",
  no_part: "There's no part of this backup here yet to check the passphrase against. Add the parts first.",
  integrity: "A part of this backup is damaged, so the passphrase can't be checked. Download that part again.",
  unsupported: "This backup is encrypted in a way this version of Easy can't open. Update Easy, then try again.",
};

function wordsFor(table: Record<string, string>, code: string): string | null {
  return Object.prototype.hasOwnProperty.call(table, code) ? table[code] : null;
}

/**
 * A backup RPC's failure in words for the operator: the contract's refusal
 * codes in plain language, the runtime's own message otherwise. The same code
 * can mean two things (`passphrase_required` when making a backup and when
 * opening one), so the method decides which table speaks.
 */
export function describeBackupError(err: unknown): string {
  if (err instanceof BackupRpcError) {
    if (/unknown method/i.test(err.message)) {
      return "Backup isn't available on this runtime. Update Easy, then try again.";
    }
    const table = err.method === "backup.import.unlock" ? UNLOCK_REFUSAL_WORDS : PASSPHRASE_REFUSAL_WORDS;
    return wordsFor(REAUTH_REFUSAL_WORDS, err.code) ?? wordsFor(table, err.code) ?? err.message;
  }
  return err instanceof Error ? err.message : "Something went wrong.";
}
