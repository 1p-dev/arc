import { readResponseText } from "../../tools/web-shared.js";
import type { AccountTestFailure, AccountTestOutcome } from "./contract.js";

/**
 * Reading the answer to an account test's one HTTP request, shared by every
 * provider's own test so a refused key reads the same on every row. The
 * failure kind comes from the status, never from the English of a message.
 */

/** What an HTTP status means for an account test. */
export function accountTestFailureForStatus(status: number): AccountTestFailure {
  if (status === 401 || status === 403) {
    return "auth";
  }
  if (status === 402) {
    return "billing";
  }
  if (status === 429) {
    return "rate_limit";
  }
  if (status === 408 || status === 504) {
    return "timeout";
  }
  return "failed";
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * The provider's own words from an error body: the message its JSON carries
 * in one of the usual places (`error.message`, `error.detail`, `message`,
 * `detail`, `detail.message`, `detail.error`, `error`), else the text itself.
 */
export function providerErrorWords(text: string): string {
  const trimmed = text.trim();
  let body: unknown;
  try {
    body = JSON.parse(trimmed);
  } catch {
    return trimmed;
  }
  if (!body || typeof body !== "object") {
    return trimmed;
  }
  const record = body as Record<string, unknown>;
  const nested = (value: unknown): string | undefined => {
    if (!value || typeof value !== "object") {
      return undefined;
    }
    const inner = value as Record<string, unknown>;
    return stringField(inner.message) ?? stringField(inner.detail) ?? stringField(inner.error);
  };
  return (
    nested(record.error) ??
    stringField(record.message) ??
    stringField(record.detail) ??
    nested(record.detail) ??
    stringField(record.error) ??
    trimmed
  );
}

/** The part of a body a test reads: the first 64 KB, enough for any error and any small listing. */
const MAX_BODY_BYTES = 64_000;

/**
 * Turns the answer to a test request into its outcome. A 2xx passes, with
 * `detail` reading what the body found; anything else fails with the status's
 * kind and the provider's words, prefixed with the status so a reader can tell
 * a refused key from a missing path. `accept` lets a test pass a non-2xx
 * answer that still proves the key (a key the provider knows but that may not
 * read the endpoint), and `reasonFor` names the kind from the provider's own
 * error code where its status does not say it (Brave refuses a key with 422).
 */
export async function readAccountTestResponse(
  response: Response,
  params: {
    method: string;
    detail?: (body: unknown) => string | undefined;
    accept?: (status: number, body: unknown) => string | undefined;
    reasonFor?: (status: number, body: unknown) => AccountTestFailure | undefined;
  },
): Promise<AccountTestOutcome> {
  const { text } = await readResponseText(response, { maxBytes: MAX_BODY_BYTES });
  let body: unknown;
  try {
    body = text.trim() ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  if (response.ok) {
    const detail = params.detail?.(body);
    return { ok: true, method: params.method, ...(detail ? { detail } : {}) };
  }
  const accepted = params.accept?.(response.status, body);
  if (accepted) {
    return { ok: true, method: params.method, detail: accepted };
  }
  const words = providerErrorWords(text) || response.statusText;
  return {
    ok: false,
    method: params.method,
    reason: params.reasonFor?.(response.status, body) ?? accountTestFailureForStatus(response.status),
    message: words ? `HTTP ${response.status}: ${words}` : `HTTP ${response.status}`,
  };
}

/** "1 result", "3 results": a count in words for a detail line. */
export function countWords(count: number, one: string, many: string): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
}

/** The length of a list field of a JSON body, when it is a list. */
export function listLength(body: unknown, field: string): number | undefined {
  if (!body || typeof body !== "object") {
    return undefined;
  }
  const list = (body as Record<string, unknown>)[field];
  return Array.isArray(list) ? list.length : undefined;
}
