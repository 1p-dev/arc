/** Wire and resource limits have one owner in this component. */
export const LIMITS = {
  files: 2_000,
  receiptBytes: 256 * 1024,
  receiptReadMs: 10_000,
  preAuthReads: 4,
  fileBytes: 1_000_000_000,
  chunkBytes: 1024 * 1024,
  concurrency: 4,
  peerConcurrency: 8,
  globalConcurrency: 32,
  ttlMs: 12 * 60 * 60_000,
  attempts: 5,
  backoffMs: 1_000,
  maxBackoffMs: 60_000,
  requestMs: 60 * 60_000,
  idleMs: 30_000,
  jsonBytes: 16 * 1024 * 1024,
  pathBytes: 1024,
  refBytes: 256,
  refusalWindowMs: 60_000,
  refusals: 30,
  retentionMs: 30 * 24 * 60 * 60_000,
  batchSets: 100,
  listSets: 200,
  checkpointBytes: 4 * 1024 * 1024,
  checkpointMs: 2_000,
  progressMs: 3_000,
  progressFraction: 0.05,
  reapIntervalMs: 60 * 60_000,
  stalePartialMs: 7 * 24 * 60 * 60_000,
} as const;

export const INSTANCE_TRANSFER_PEER_CONCURRENCY_ENV = "PLAYER_ONE_INSTANCE_TRANSFER_PEER_CONCURRENCY";
export const INSTANCE_TRANSFER_GLOBAL_CONCURRENCY_ENV = "PLAYER_ONE_INSTANCE_TRANSFER_GLOBAL_CONCURRENCY";

export const REFUSALS = [
  "invalid_offer",
  "invalid_manifest",
  "unsafe_path",
  "no_public_address",
  "self_transfer",
  "unauthorized",
  "unknown_set",
  "expired",
  "revoked",
  "cancelled",
  "content_missing",
  "content_changed",
  "file_too_large",
  "storage_refused",
  "destination_unavailable",
  "range_not_satisfiable",
  "range_not_honoured",
  "hash_mismatch",
  "length_mismatch",
  "interrupted",
  "busy",
  "invalid_receipt",
  "method_not_allowed",
  "unavailable",
] as const;
export type TransferRefusalToken = (typeof REFUSALS)[number];
export type TransferRefusal = { ok: false; reason: TransferRefusalToken };
export const refuse = (reason: TransferRefusalToken): TransferRefusal => ({ ok: false, reason });
export function safeReason(value: unknown): TransferRefusalToken {
  return REFUSALS.includes(value as TransferRefusalToken) ? (value as TransferRefusalToken) : "unavailable";
}
export const retryable = (reason: TransferRefusalToken): boolean =>
  reason === "interrupted" || reason === "busy" || reason === "unavailable";
export const backoff = (attempt: number): number =>
  Math.min(LIMITS.maxBackoffMs, LIMITS.backoffMs * 2 ** Math.max(0, attempt - 1));
export const ROUTE_PREFIX = "/__files__/xfer_";
export const SET_ID = /^[a-f0-9]{64}$/;
export const SHA256 = /^[a-f0-9]{64}$/;

export type TransferOffer = {
  v: 1;
  setId: string;
  manifestUrl: string;
  manifestSha256: string;
  fileCount: number;
  totalBytes: number;
};
export type TransferPurpose = { kind: string; ref: string };
export type ManifestEntry = {
  relativePath: string;
  length: number;
  sha256: string;
  mediaType: string;
};
export type Manifest = { v: 1; setId: string; files: ManifestEntry[] };
export type FileOutcome =
  | { index: number; ok: true; outcome: "received" | "skipped_identical" }
  | { index: number; ok: false; reason: TransferRefusalToken };
export type Receipt = { v: 1; setId: string; manifestSha256: string; files: FileOutcome[] };
export type TransferState = "offered" | "fetching" | "arrived" | "failed" | "cancelled" | "revoked";
export type TransferListQuery = {
  purpose?: TransferPurpose;
  peerId?: string;
  direction?: "inbound" | "outbound";
  active?: boolean;
  /** A consumer's own reference on an outbound set (`offer({ ref })`). */
  ref?: string;
};
export type TransferStatus = {
  setId: string;
  direction: "inbound" | "outbound";
  purpose: TransferPurpose;
  state: TransferState;
  retryAt: number | null;
  filesDone: number;
  filesFailed: number;
  filesTotal: number;
  bytesDone: number;
  bytesTotal: number;
  files: Array<{
    index: number;
    state: "pending" | "arrived" | "failed";
    bytesDone: number;
    reason?: TransferRefusalToken;
    publishedRef?: string;
    outcome?: "received" | "skipped_identical";
  }>;
  receipt: "none" | "pending" | "confirmed" | "stopped";
  reason?: TransferRefusalToken;
  /** An OUTBOUND set's own offer, so a consumer can send it again after a restart. Never on an inbound set. */
  offer?: TransferOffer;
  /** The consumer's own reference an OUTBOUND set was offered under, when it was given one. */
  ref?: string;
};
/** A set-level status without its per-file picture: what `list({ summary: true })` returns. */
export type TransferSummary = Omit<TransferStatus, "files">;
export type TransferEvent = Omit<TransferStatus, "files" | "offer" | "ref"> & {
  files: Array<Omit<TransferStatus["files"][number], "publishedRef">>;
  type: "offered" | "fetching" | "arrived" | "failed" | "recovered" | "retrying";
};
export class TransferError extends Error {
  constructor(readonly reason: TransferRefusalToken) {
    super(reason);
    this.name = "TransferError";
  }
}

/** A local signedFetch policy refusal. Terminal regardless of the token's usual retry policy. */
export class TransferFetchRefusal extends TransferError {
  constructor(reason: TransferRefusalToken) {
    super(safeReason(reason));
    this.name = "TransferFetchRefusal";
  }
}
