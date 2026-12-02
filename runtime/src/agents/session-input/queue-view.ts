import type { DatabaseSync } from "node:sqlite";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import type { MessageOrigin } from "../../sessions/message-origin.js";
import type { StoredSessionInputPayload } from "./types.js";

/**
 * Read-only view of a session's waiting `session_input_queue` rows (count,
 * oldest age, origin breakdown, and metadata-only items — never message text),
 * for the session's lead and senders (T-7e2c9a14b5f3 item 5).
 *
 * Every query is bounded by `session_key` on `idx_session_input_queue_session_order`
 * (`session_key, created_at, delivery_id`) — zero full table scans.
 */

export const SESSION_INPUT_QUEUE_VIEW_MAX_ITEMS = 50;

export type SessionInputQueueOrigin = MessageOrigin | "none";

export type SessionInputQueueItemView = {
  deliveryId: string;
  kind: "user" | "system";
  sentAt: string;
  ageMs: number;
  age: string;
  origin: SessionInputQueueOrigin;
  state: "processing" | "waiting";
  fromSessionKey?: string;
  systemType?: string;
};

export type SessionInputQueueSummary = {
  count: number;
  waitingCount: number;
  oldestAgeMs: number;
  oldestAge: string;
  oldestSentAt: string;
  origins: Record<string, number>;
};

export type SessionInputQueueDetail = {
  sessionKey: string;
  count: number;
  waitingCount: number;
  oldestAgeMs?: number;
  oldestAge?: string;
  oldestSentAt?: string;
  origins: Record<string, number>;
  items: SessionInputQueueItemView[];
  truncated: boolean;
};

type QueueViewRow = {
  delivery_id: string;
  session_key?: string;
  input_kind: "user" | "system";
  payload_json: string;
  created_at: number;
  lease_owner: string | null;
  lease_expires_at: number | null;
};

/** Compact human-readable age: `"<1 s"`, `"30 s"`, `"2 min"`, `"2 h 30 min"`, `"2 h"`. */
export function formatQueueAge(ageMs: number): string {
  const safeMs = Math.max(0, ageMs);
  if (safeMs < 1_000) {
    return "<1 s";
  }
  if (safeMs < 60_000) {
    return `${Math.round(safeMs / 1_000)} s`;
  }
  const totalMinutes = Math.round(safeMs / 60_000);
  if (totalMinutes < 60) {
    return `${totalMinutes} min`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0 ? `${hours} h ${minutes} min` : `${hours} h`;
}

/** One-line summary phrase for tree listings: `"2 queued (oldest 2 h 30 min, origins: none=2)"`. */
export function formatQueueSummaryPhrase(summary: SessionInputQueueSummary): string {
  const originEntries = Object.entries(summary.origins)
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([origin, count]) => `${origin}=${count}`)
    .join(", ");
  const parts = [`oldest ${summary.oldestAge}`, ...(originEntries ? [`origins: ${originEntries}`] : [])];
  return `${summary.count} queued (${parts.join(", ")})`;
}

function parseRowMetadata(row: QueueViewRow): {
  origin: SessionInputQueueOrigin;
  fromSessionKey?: string;
  systemType?: string;
} {
  let payload: StoredSessionInputPayload | undefined;
  try {
    payload = JSON.parse(row.payload_json) as StoredSessionInputPayload;
  } catch {
    return { origin: "none" };
  }
  const input = payload?.input;
  if (!input) {
    return { origin: "none" };
  }
  if (input.kind === "user") {
    const origin: SessionInputQueueOrigin = input.inputProvenance?.origin ?? "none";
    const fromSessionKey =
      input.inputProvenance?.sourceSessionKey?.trim() || input.teamChat?.record.fromSessionKey?.trim() || undefined;
    return { origin, ...(fromSessionKey ? { fromSessionKey } : {}) };
  }
  const origin: SessionInputQueueOrigin = input.origin ?? "none";
  const systemType = typeof input.type === "string" && input.type.trim() ? input.type.trim() : undefined;
  return { origin, ...(systemType ? { systemType } : {}) };
}

function isRowProcessing(row: QueueViewRow, nowMs: number): boolean {
  return row.lease_owner !== null && row.lease_expires_at !== null && row.lease_expires_at > nowMs;
}

function buildSummaryFromRows(rows: readonly QueueViewRow[], nowMs: number): SessionInputQueueSummary | undefined {
  if (rows.length === 0) {
    return undefined;
  }
  let oldestCreatedAt = Number.POSITIVE_INFINITY;
  let waitingCount = 0;
  const origins: Record<string, number> = {};
  for (const row of rows) {
    if (row.created_at < oldestCreatedAt) {
      oldestCreatedAt = row.created_at;
    }
    if (!isRowProcessing(row, nowMs)) {
      waitingCount += 1;
    }
    const { origin } = parseRowMetadata(row);
    origins[origin] = (origins[origin] ?? 0) + 1;
  }
  const oldestAgeMs = Math.max(0, nowMs - oldestCreatedAt);
  return {
    count: rows.length,
    waitingCount,
    oldestAgeMs,
    oldestAge: formatQueueAge(oldestAgeMs),
    oldestSentAt: new Date(oldestCreatedAt).toISOString(),
    origins,
  };
}

/** Read one session's waiting queue metadata (indexed on `session_key, created_at, delivery_id`). Never reads text. */
export function readSessionInputQueue(
  db: DatabaseSync,
  sessionKey: string,
  options: { now?: number; limit?: number } = {},
): SessionInputQueueDetail {
  const key = sessionKey.trim();
  const nowMs = options.now ?? Date.now();
  const limit = Math.max(
    1,
    Math.min(SESSION_INPUT_QUEUE_VIEW_MAX_ITEMS, Math.floor(options.limit ?? SESSION_INPUT_QUEUE_VIEW_MAX_ITEMS)),
  );
  if (!key) {
    return { sessionKey: key, count: 0, waitingCount: 0, origins: {}, items: [], truncated: false };
  }
  const rows = db
    .prepare(
      `SELECT delivery_id, input_kind, payload_json, created_at, lease_owner, lease_expires_at
         FROM session_input_queue
        WHERE session_key = ?
        ORDER BY created_at ASC, delivery_id ASC`,
    )
    .all(key) as QueueViewRow[];
  const summary = buildSummaryFromRows(rows, nowMs);
  if (!summary) {
    return { sessionKey: key, count: 0, waitingCount: 0, origins: {}, items: [], truncated: false };
  }
  const items: SessionInputQueueItemView[] = rows.slice(0, limit).map((row) => {
    const meta = parseRowMetadata(row);
    const ageMs = Math.max(0, nowMs - row.created_at);
    return {
      deliveryId: row.delivery_id,
      kind: row.input_kind,
      sentAt: new Date(row.created_at).toISOString(),
      ageMs,
      age: formatQueueAge(ageMs),
      origin: meta.origin,
      state: isRowProcessing(row, nowMs) ? "processing" : "waiting",
      ...(meta.fromSessionKey ? { fromSessionKey: meta.fromSessionKey } : {}),
      ...(meta.systemType ? { systemType: meta.systemType } : {}),
    };
  });
  return {
    sessionKey: key,
    count: summary.count,
    waitingCount: summary.waitingCount,
    oldestAgeMs: summary.oldestAgeMs,
    oldestAge: summary.oldestAge,
    oldestSentAt: summary.oldestSentAt,
    origins: summary.origins,
    items,
    truncated: rows.length > limit,
  };
}

/** Whether `fromSessionKey` currently has at least one row queued for `targetSessionKey`. */
export function hasQueuedInputFromSender(db: DatabaseSync, targetSessionKey: string, fromSessionKey: string): boolean {
  const target = targetSessionKey.trim();
  const sender = fromSessionKey.trim();
  if (!target || !sender) {
    return false;
  }
  const rows = db
    .prepare(
      `SELECT delivery_id, input_kind, payload_json, created_at, lease_owner, lease_expires_at
         FROM session_input_queue
        WHERE session_key = ?
        ORDER BY created_at ASC, delivery_id ASC`,
    )
    .all(target) as QueueViewRow[];
  return rows.some((row) => parseRowMetadata(row).fromSessionKey === sender);
}

/** Summary for one session, or `undefined` when its queue is empty. */
export function readSessionInputQueueSummary(
  db: DatabaseSync,
  sessionKey: string,
  options: { now?: number } = {},
): SessionInputQueueSummary | undefined {
  const key = sessionKey.trim();
  if (!key) {
    return undefined;
  }
  const rows = db
    .prepare(
      `SELECT delivery_id, input_kind, payload_json, created_at, lease_owner, lease_expires_at
         FROM session_input_queue
        WHERE session_key = ?
        ORDER BY created_at ASC, delivery_id ASC`,
    )
    .all(key) as QueueViewRow[];
  return buildSummaryFromRows(rows, options.now ?? Date.now());
}

/** Batch summary for a bounded set of sessions (e.g. a tree view's `below` list). O(N) on the `session_key` index. */
export function readSessionInputQueueSummaries(
  db: DatabaseSync,
  sessionKeys: readonly string[],
  options: { now?: number } = {},
): Map<string, SessionInputQueueSummary> {
  const unique = [...new Set(sessionKeys.map((key) => key.trim()).filter(Boolean))];
  const result = new Map<string, SessionInputQueueSummary>();
  if (unique.length === 0) {
    return result;
  }
  const nowMs = options.now ?? Date.now();
  const placeholders = unique.map(() => "?").join(", ");
  const rows = db
    .prepare(
      `SELECT delivery_id, session_key, input_kind, payload_json, created_at, lease_owner, lease_expires_at
         FROM session_input_queue
        WHERE session_key IN (${placeholders})
        ORDER BY session_key ASC, created_at ASC, delivery_id ASC`,
    )
    .all(...unique) as QueueViewRow[];
  const grouped = new Map<string, QueueViewRow[]>();
  for (const row of rows) {
    const key = row.session_key;
    if (!key) {
      continue;
    }
    const list = grouped.get(key);
    if (list) {
      list.push(row);
    } else {
      grouped.set(key, [row]);
    }
  }
  for (const [key, group] of grouped) {
    const summary = buildSummaryFromRows(group, nowMs);
    if (summary) {
      result.set(key, summary);
    }
  }
  return result;
}

/** Best-effort summary read using the shared `1p.db`; returns `undefined` if the DB is unavailable or queue is empty. */
export function tryReadSessionInputQueueSummary(
  sessionKey: string,
  options: { now?: number; db?: DatabaseSync } = {},
): SessionInputQueueSummary | undefined {
  try {
    return readSessionInputQueueSummary(options.db ?? getPlayerOneDb(), sessionKey, { now: options.now });
  } catch {
    return undefined;
  }
}

/** Best-effort batch summary read using the shared `1p.db`; returns empty map if unavailable. */
export function tryReadSessionInputQueueSummaries(
  sessionKeys: readonly string[],
  options: { now?: number; db?: DatabaseSync } = {},
): Map<string, SessionInputQueueSummary> {
  if (sessionKeys.length === 0) {
    return new Map();
  }
  try {
    return readSessionInputQueueSummaries(options.db ?? getPlayerOneDb(), sessionKeys, { now: options.now });
  } catch {
    return new Map();
  }
}
