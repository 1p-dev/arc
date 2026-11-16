/**
 * The page bounds and the opaque cursor of `sessions.list`.
 *
 * Before this module a `sessions.list` call with no `limit` materialised every
 * matching session (the Admin "Reindex sessions" button sent `{}` and shipped
 * the whole store through the browser), and any caller could ask for any
 * number of rows. Now every call returns at most one page, and a caller that
 * needs more follows `nextCursor`.
 *
 * Kept free of runtime imports so agent tools, the TUI and ACP can read the
 * bounds without pulling the gateway's session code into their import graph.
 */
import type { SessionCombinedCursor } from "../config/sessions/sessions-db.js";

/**
 * The most rows one `sessions.list` call returns; a larger `limit` is clamped.
 *
 * 500 covers every session list the product shows: the UI's largest session
 * page is the 400-key batch of the active-agents view (`session_index.list`),
 * and the largest `sessions.list` request any caller made before paging was the
 * 500-row spawned-session check in `sessions-resolution.ts`. Row building costs
 * about 0.13 ms a row (the #727 scale fixture), so a full page is tens of
 * milliseconds of yielded work.
 */
export const SESSIONS_LIST_MAX_LIMIT = 500;

/** The page a call with no `limit` gets: never the whole store. */
export const SESSIONS_LIST_DEFAULT_LIMIT = 100;

/**
 * The most keys one `sessions.list` `keys` filter may name. The agent tool's
 * own-tree scope names the caller's tree this way, and a tree read carries at
 * most the catalogue's tree bound (`MAX_TEAM_TREE_LIMIT`, 1000).
 */
export const SESSIONS_LIST_MAX_KEYS = 1000;

/**
 * Full transcript parses one listing may start for its usage fallback.
 *
 * A row whose stored token or cost fields are stale reads its whole transcript
 * to sum usage (`readLatestSessionUsageFromTranscript`). Cached results (same
 * mtime and size) are free and do not count; past this many uncached parses a
 * row goes out with its stored fields only, and a later call fills it from the
 * warmed cache. Issue #372 measured 237 MB of transcript reads in one listing.
 */
export const SESSIONS_LIST_USAGE_READS_PER_PAGE = 32;

/** The `limit` a listing applies: the default when absent, clamped to [1, max]. */
export function resolveSessionsListLimit(limit: unknown): number {
  if (typeof limit !== "number" || !Number.isFinite(limit)) {
    return SESSIONS_LIST_DEFAULT_LIMIT;
  }
  return Math.min(SESSIONS_LIST_MAX_LIMIT, Math.max(1, Math.floor(limit)));
}

/**
 * A listing position: the last row a page returned, in the listing's own order
 * (`updatedAt DESC, namespace DESC, sessionKey DESC`). The SQL path fills
 * `namespace` with the store namespace and `sessionKey` with the stored key; the
 * whole-map fallback has no namespace and uses the canonical key.
 */
export type SessionsListPosition = SessionCombinedCursor;

const CURSOR_VERSION = 1;

/** Encode a position as the opaque `nextCursor` string a caller hands back. */
export function encodeSessionsListCursor(position: SessionsListPosition): string {
  const payload = JSON.stringify({
    v: CURSOR_VERSION,
    u: position.updatedAt,
    n: position.namespace,
    k: position.sessionKey,
  });
  return Buffer.from(payload, "utf8").toString("base64url");
}

/** Decode a caller's cursor; `null` when it is not one this module minted. */
export function decodeSessionsListCursor(raw: string): SessionsListPosition | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") {
    return null;
  }
  const { v, u, n, k } = parsed as Record<string, unknown>;
  if (v !== CURSOR_VERSION || typeof u !== "number" || !Number.isFinite(u)) {
    return null;
  }
  if (typeof n !== "string" || typeof k !== "string" || !k) {
    return null;
  }
  return { updatedAt: u, namespace: n, sessionKey: k };
}
