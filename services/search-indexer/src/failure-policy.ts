import { GatewayReaderHttpError } from "./gateway-client.js";

/**
 * Who a failure belongs to. The operator's rule (2026-10-15) is that one item
 * failing never aborts a run: the item is marked and the run moves on. A run
 * still ends early when nothing after this point could succeed either, and then
 * it marks nothing, so the next run starts clean.
 *
 *  - `run`: the gateway refuses the indexer, or the indexer's own database
 *    failed. Every later item would fail the same way.
 *  - `probe`: the request never got an answer about the item (a timeout or a
 *    dropped connection). The caller asks the gateway something cheap; if that
 *    fails too the gateway is down and it is `run`, otherwise it is `item`.
 *  - `item`: the gateway answered about this item, or the item's own data or
 *    files could not be used.
 */
export type FailureScope = "run" | "probe" | "item";

const RUN_WIDE_HTTP_STATUSES = new Set([401, 403, 407, 429]);
const PROBE_HTTP_STATUSES = new Set([502, 503, 504]);
const TRANSPORT_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
]);
/** Indexer database errors that one item's data can cause; any other is the database itself. */
const ITEM_SQLITE_CODES = /^SQLITE_(CONSTRAINT|TOOBIG)/;

export function classifyFailure(error: unknown): FailureScope {
  if (error instanceof GatewayReaderHttpError) {
    if (RUN_WIDE_HTTP_STATUSES.has(error.status)) return "run";
    if (PROBE_HTTP_STATUSES.has(error.status)) return "probe";
    return "item";
  }
  const code = errorCode(error);
  if (code === "gateway_reader_credential_unavailable") return "run";
  if (code === "gateway_reader_timeout" || (code && TRANSPORT_ERROR_CODES.has(code))) return "probe";
  if (code?.startsWith("SQLITE_")) return ITEM_SQLITE_CODES.test(code) ? "item" : "run";
  return "item";
}

/**
 * A short name for a failure that is safe to store and show: the errno or
 * SQLite code, or the indexer's own `snake_case` code before the first `:`.
 * Free-text messages can quote file paths or payload text, so they fall back
 * to the error's class name rather than being copied.
 */
export function failureCode(error: unknown): string {
  return errorCode(error) ?? (error instanceof Error && /^[A-Za-z]{1,64}$/.test(error.name)
    ? error.name
    : "unknown_error");
}

function errorCode(error: unknown): string | undefined {
  if (error instanceof GatewayReaderHttpError) return `gateway_reader_http_${error.status}`;
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(code)) return code;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /^([a-z][a-z0-9]*(?:_[a-z0-9]+)+)(?=:|$)/.exec(message)?.[1]?.slice(0, 64);
}

const HOUR_MS = 60 * 60 * 1000;
const MAX_BACKOFF_MS = 24 * HOUR_MS;

/** How long a failed item waits before it is retried unchanged: 1h, doubling, at most a day. */
export function failureBackoffMs(attempts: number): number {
  const doublings = Math.min(Math.max(0, Math.floor(attempts) - 1), 5);
  return Math.min(MAX_BACKOFF_MS, HOUR_MS * 2 ** doublings);
}
