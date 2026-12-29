import type { DatabaseSync } from "node:sqlite";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { isMessageOrigin, type MessageOrigin } from "../../sessions/message-origin.js";
import {
  isAcpHarnessSessionPeerId,
  isMcpHarnessPeerId,
  MCP_HARNESS_CHANNEL,
  mcpHarnessKeyId,
} from "../../sessions/remote-author.js";
import { heldInboxRowSql } from "./inbox-held.js";

/**
 * Read-only view of a session's waiting `session_input_queue` rows (count,
 * oldest age, origin breakdown, and metadata-only items — never message text),
 * for the session's lead and senders (T-7e2c9a14b5f3 item 5).
 *
 * Every query is bounded by `session_key` on `idx_session_input_queue_session_order`
 * (`session_key, created_at, delivery_id`) — zero full table scans — and reads
 * only the few metadata fields via SQL `json_extract` so message bodies never
 * enter JS memory.
 */

export const SESSION_INPUT_QUEUE_VIEW_MAX_ITEMS = 50;

export type SessionInputQueueOrigin = MessageOrigin | "agent" | "system" | "none";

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
  otherCount?: number;
  oldestAgeMs?: number;
  oldestAge?: string;
  oldestSentAt?: string;
  origins: Record<string, number>;
  items: SessionInputQueueItemView[];
  truncated: boolean;
};

type QueueMetaRow = {
  delivery_id: string;
  session_key?: string;
  input_kind: "user" | "system";
  created_at: number;
  lease_owner: string | null;
  lease_expires_at: number | null;
  prov_kind: unknown;
  prov_channel: unknown;
  user_origin: unknown;
  local_author_kind: unknown;
  remote_author_kind: unknown;
  remote_peer_id: unknown;
  system_origin: unknown;
  prov_sender: unknown;
  chat_sender: unknown;
  system_type: unknown;
};

const SELECT_META_COLUMNS = `
  delivery_id,
  input_kind,
  created_at,
  lease_owner,
  lease_expires_at,
  CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.input.inputProvenance.kind') END AS prov_kind,
  CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.input.inputProvenance.sourceChannel') END AS prov_channel,
  CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.input.inputProvenance.origin') END AS user_origin,
  CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.input.inputProvenance.localAuthor.kind') END AS local_author_kind,
  CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.input.inputProvenance.remoteAuthor.kind') END AS remote_author_kind,
  CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.input.inputProvenance.remoteAuthor.peerId') END AS remote_peer_id,
  CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.input.origin') END AS system_origin,
  CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.input.inputProvenance.sourceSessionKey') END AS prov_sender,
  CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.input.teamChat.record.fromSessionKey') END AS chat_sender,
  CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.input.type') END AS system_type
`;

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

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function rowMetadata(row: QueueMetaRow): {
  origin: SessionInputQueueOrigin;
  fromSessionKey?: string;
  systemType?: string;
} {
  if (row.input_kind === "user") {
    const provSender = nonEmptyString(row.prov_sender);
    const chatSender = nonEmptyString(row.chat_sender);
    const remotePeerId = nonEmptyString(row.remote_peer_id);
    const isMcpHarness =
      row.prov_kind === "remote_peer" && row.prov_channel === MCP_HARNESS_CHANNEL && isMcpHarnessPeerId(remotePeerId);
    const harnessSessionKey =
      isMcpHarness && isAcpHarnessSessionPeerId(remotePeerId) ? mcpHarnessKeyId(remotePeerId) : undefined;
    const fromSessionKey = provSender ?? chatSender ?? harnessSessionKey;
    let origin: SessionInputQueueOrigin;
    if (row.prov_kind === "inter_session" || chatSender !== undefined) {
      // Agent-to-agent / team-chat sends inherit `inputProvenance.origin: "operator"`
      // from inside turns for trust/authority (`sessions/message-origin.ts`), so count
      // them as "agent" in queue views rather than letting them read as the human operator.
      origin = "agent";
    } else if (row.prov_kind === "remote_peer") {
      if (harnessSessionKey !== undefined || (isMcpHarness && row.remote_author_kind === "agent")) {
        // Harness session reports carry the sending turn's origin (often "operator") for
        // trust/authority, and MCP harnesses speak as agents: show them as "agent" in queue
        // views so `origin: "operator"` always means the human operator.
        origin = "agent";
      } else {
        origin = isMessageOrigin(row.user_origin) && row.user_origin !== "operator" ? row.user_origin : "remote";
      }
    } else if (row.prov_kind === "internal_system") {
      origin = isMessageOrigin(row.user_origin) && row.user_origin !== "operator" ? row.user_origin : "system";
    } else if (isMessageOrigin(row.user_origin)) {
      origin = row.user_origin;
    } else if (row.local_author_kind === "owner") {
      origin = "operator";
    } else {
      origin = "none";
    }
    return { origin, ...(fromSessionKey ? { fromSessionKey } : {}) };
  }
  // System rows (timer callbacks, run notices, etc.) also inherit `origin: "operator"`
  // from the inside turn that armed them; show them as "system" (preserving cron/hook/etc.).
  const origin: SessionInputQueueOrigin =
    isMessageOrigin(row.system_origin) && row.system_origin !== "operator" ? row.system_origin : "system";
  const systemType = nonEmptyString(row.system_type);
  return { origin, ...(systemType ? { systemType } : {}) };
}

function isRowProcessing(row: QueueMetaRow, nowMs: number): boolean {
  return row.lease_owner !== null && row.lease_expires_at !== null && row.lease_expires_at > nowMs;
}

function buildSummaryFromRows(rows: readonly QueueMetaRow[], nowMs: number): SessionInputQueueSummary | undefined {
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
    const { origin } = rowMetadata(row);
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

function toItemView(row: QueueMetaRow, nowMs: number): SessionInputQueueItemView {
  const meta = rowMetadata(row);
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
}

/**
 * Read one session's waiting queue metadata (indexed on `session_key, created_at, delivery_id`).
 * Never loads message text. When `fromSessionKey` is provided, aggregate counts/age/origins cover
 * the full queue while `items` is filtered to that sender BEFORE applying `limit` and `otherCount`
 * counts every row from other senders across the full queue.
 */
export function readSessionInputQueue(
  db: DatabaseSync,
  sessionKey: string,
  options: { now?: number; limit?: number; fromSessionKey?: string } = {},
): SessionInputQueueDetail {
  const key = sessionKey.trim();
  const nowMs = options.now ?? Date.now();
  const limit = Math.max(
    1,
    Math.min(SESSION_INPUT_QUEUE_VIEW_MAX_ITEMS, Math.floor(options.limit ?? SESSION_INPUT_QUEUE_VIEW_MAX_ITEMS)),
  );
  const senderFilter = options.fromSessionKey?.trim();
  if (!key) {
    return {
      sessionKey: key,
      count: 0,
      waitingCount: 0,
      ...(senderFilter ? { otherCount: 0 } : {}),
      origins: {},
      items: [],
      truncated: false,
    };
  }
  const rows = db
    .prepare(
      `SELECT ${SELECT_META_COLUMNS}
         FROM session_input_queue
        WHERE session_key = ?
          AND NOT ${heldInboxRowSql("session_input_queue")}
        ORDER BY created_at ASC, delivery_id ASC`,
    )
    .all(key) as QueueMetaRow[];
  const summary = buildSummaryFromRows(rows, nowMs);
  if (!summary) {
    return {
      sessionKey: key,
      count: 0,
      waitingCount: 0,
      ...(senderFilter ? { otherCount: 0 } : {}),
      origins: {},
      items: [],
      truncated: false,
    };
  }
  const scopedRows = senderFilter ? rows.filter((row) => rowMetadata(row).fromSessionKey === senderFilter) : rows;
  const items = scopedRows.slice(0, limit).map((row) => toItemView(row, nowMs));
  return {
    sessionKey: key,
    count: summary.count,
    waitingCount: summary.waitingCount,
    ...(senderFilter ? { otherCount: Math.max(0, rows.length - scopedRows.length) } : {}),
    oldestAgeMs: summary.oldestAgeMs,
    oldestAge: summary.oldestAge,
    oldestSentAt: summary.oldestSentAt,
    origins: summary.origins,
    items,
    truncated: scopedRows.length > limit,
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
      `SELECT ${SELECT_META_COLUMNS}
         FROM session_input_queue
        WHERE session_key = ?
          AND NOT ${heldInboxRowSql("session_input_queue")}
        ORDER BY created_at ASC, delivery_id ASC`,
    )
    .all(target) as QueueMetaRow[];
  return rows.some((row) => rowMetadata(row).fromSessionKey === sender);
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
      `SELECT ${SELECT_META_COLUMNS}
         FROM session_input_queue
        WHERE session_key = ?
          AND NOT ${heldInboxRowSql("session_input_queue")}
        ORDER BY created_at ASC, delivery_id ASC`,
    )
    .all(key) as QueueMetaRow[];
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
      `SELECT session_key, ${SELECT_META_COLUMNS}
         FROM session_input_queue
        WHERE session_key IN (${placeholders})
          AND NOT ${heldInboxRowSql("session_input_queue")}
        ORDER BY session_key ASC, created_at ASC, delivery_id ASC`,
    )
    .all(...unique) as QueueMetaRow[];
  const grouped = new Map<string, QueueMetaRow[]>();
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
