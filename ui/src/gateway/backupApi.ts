import { useMemo } from "react";
import {
  MOVE_REFUSAL_WORDS,
  PASSPHRASE_REFUSAL_WORDS,
  PREVIEW_BLOCKER_WORDS,
  REAUTH_REFUSAL_WORDS,
  UNLOCK_REFUSAL_WORDS,
  describeMoveRefusal,
  wordsFor,
} from "./backupWords";
import type { GatewayClient } from "./client";
import { useGateway } from "./hooks";
import type {
  AuditListRequest,
  AuditListResponse,
  ExportCandidatesRequest,
  ExportCandidatesResponse,
  ExportCountsRequest,
  ExportCountsResponse,
  ExportEstimateReleaseResponse,
  ExportEstimateRequest,
  ExportEstimateResponse,
  ExportListRequest,
  ExportListResponse,
  ExportNotesRequest,
  ExportNotesResponse,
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
  MoveRefusal,
  MoveRefusalDetail,
  MoveRevokeRequest,
  MoveRevokeResponse,
  MoveStatusRequest,
  MoveStatusResponse,
  PreviewBlocker,
  PullConfirmRequest,
  PullConfirmResponse,
  PullStartRequest,
  PullStartResponse,
  PullStatusRequest,
  PullStatusResponse,
  Selection,
  SelectionMode,
} from "./backupContracts";

// Typed wrappers for the backup RPCs. The shapes are the runtime's, mirrored in
// backupContracts.ts (parity-tested against runtime/src/backup/full-contracts.ts).
export * from "./backupContracts";
export * from "./backupWords";

/** A backup RPC the runtime answered with an error. `code` is the runtime's own
 *  error code (`wrong_passphrase`, `invalid_cursor`, ...), for the caller to
 *  word; `message` is the runtime's text. */
export class BackupRpcError extends Error {
  readonly code: string;
  readonly method: string;
  /** The error's structured details as the runtime sent them: a move's `refusalDetail`, a confirmation's `blockers`. */
  readonly details: Record<string, unknown> | null;

  constructor(method: string, code: string, message: string, details: Record<string, unknown> | null = null) {
    super(message);
    this.name = "BackupRpcError";
    this.code = code;
    this.method = method;
    this.details = details;
  }

  /** The part a move refusal is about (`part_too_large`), when the runtime named one. */
  get refusalDetail(): MoveRefusalDetail | null {
    const detail = this.details?.refusalDetail as Partial<MoveRefusalDetail> | undefined;
    return detail && typeof detail.partNumber === "number" && typeof detail.bytes === "number"
      ? { partNumber: detail.partNumber, bytes: detail.bytes }
      : null;
  }

  /** What stops a pull's confirmation, when the runtime listed it. */
  get blockers(): PreviewBlocker[] {
    const blockers = this.details?.blockers;
    return Array.isArray(blockers)
      ? blockers.filter((b): b is PreviewBlocker => Boolean(b) && typeof (b as PreviewBlocker).code === "string")
      : [];
  }
}

type RequestClient = Pick<GatewayClient, "request">;

async function call<T>(gw: RequestClient, method: string, params: object = {}): Promise<T> {
  const res = await gw.request(method, params as Record<string, unknown>);
  if (!res.ok) {
    const details = (res.error as { details?: unknown } | undefined)?.details;
    throw new BackupRpcError(
      method,
      res.error?.code ?? "unknown",
      res.error?.message || `${method} failed`,
      details && typeof details === "object" ? (details as Record<string, unknown>) : null,
    );
  }
  return res.payload as T;
}

/** The backup RPCs, bound to one gateway client. `useBackupApi` is the hook. */
export function createBackupApi(gw: RequestClient) {
  return {
    // Export ---------------------------------------------------------------
    startExport: (req: ExportStartRequest) => call<ExportStartResponse>(gw, "backup.export.start", req),
    estimateExport: (req: ExportEstimateRequest) => call<ExportEstimateResponse>(gw, "backup.export.estimate", req),
    /** The page no longer wants this estimate: the measuring stops unless another page follows it. */
    releaseEstimate: (req: ExportEstimateRequest) =>
      call<ExportEstimateReleaseResponse>(gw, "backup.export.estimate.release", req),
    exportStatus: (exportId: string) => call<ExportStatusResponse>(gw, "backup.export.status", { exportId }),
    listExports: (req: ExportListRequest) => call<ExportListResponse>(gw, "backup.export.list", req),
    exportNotes: (req: ExportNotesRequest) => call<ExportNotesResponse>(gw, "backup.export.notes", req),
    listCandidates: (req: ExportCandidatesRequest) =>
      call<ExportCandidatesResponse>(gw, "backup.export.candidates", req),
    countCandidates: (req: ExportCountsRequest) => call<ExportCountsResponse>(gw, "backup.export.counts", req),
    deleteExport: (exportId: string) => call<unknown>(gw, "backup.export.delete", { exportId }),
    rerunExport: (exportId: string) => call<{ exportId: string }>(gw, "backup.export.rerun", { exportId }),
    revealBackupCode: (itemId: string) => call<{ value: string }>(gw, "backup.export.revealCode", { itemId }),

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
    if (key === "instance") {
      // The singleton is all or nothing, and nothing is excluded from it.
      selection.instance = "all";
      continue;
    }
    const wire = selectionKeyToWire(mode);
    selection[key] = wire.value;
    if (wire.exclude) exclude[key] = wire.exclude;
  }
  return { selection, exclude: Object.keys(exclude).length > 0 ? exclude : undefined };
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
      return "Backup isn't available on this runtime. Update Player One, then try again.";
    }
    const blockers = err.blockers;
    if (blockers.length > 0) {
      return blockers.map((blocker) => PREVIEW_BLOCKER_WORDS[blocker.code] ?? blocker.code).join(" ");
    }
    if (Object.prototype.hasOwnProperty.call(MOVE_REFUSAL_WORDS, err.code)) {
      return describeMoveRefusal(err.code as MoveRefusal, err.refusalDetail);
    }
    const table = err.method === "backup.import.unlock" ? UNLOCK_REFUSAL_WORDS : PASSPHRASE_REFUSAL_WORDS;
    return wordsFor(REAUTH_REFUSAL_WORDS, err.code) ?? wordsFor(table, err.code) ?? err.message;
  }
  return err instanceof Error ? err.message : "Something went wrong.";
}
