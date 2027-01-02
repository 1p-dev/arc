import { createHash } from "node:crypto";
import { listAgentIds } from "../../agents/agent-scope.js";
import {
  historyMessageLabel,
  historyMessageText,
  isChatHistoryMessage,
  NON_TEXT_HISTORY_MESSAGE,
  readHistoryMarker,
  sanitizeHistoryMessage,
} from "../../agents/tools/sessions-history-format.js";
import { getChatCatalogDb } from "../../chat-catalog/store.js";
import { loadConfig } from "../../config/config.js";
import { truncateForModel } from "../../infra/truncate-for-model.js";
import { readRemotePeerAuthor } from "../../sessions/input-provenance.js";
import { filterTranscriptMessageForNonOwner } from "../../sessions/owner-failure-redaction.js";
import { mcpHarnessPeerId } from "../../sessions/remote-author.js";
import { parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import { resolveCallerIdentity } from "../api-key-caller.js";
import { harnessChannelChatKey, harnessStartedChat } from "../harness-chat-ownership.js";
import { isOwnerVisibilityClient } from "../owner-failure-visibility.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { loadSessionEntry } from "../session-utils.js";
import { readChatHistoryPage, readChatHistoryPageAsync, type ChatHistoryPagePayload } from "./chat-history-page.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * `inbox.read`: what Player One's agents have said to a coding harness, since the
 * harness last looked (private-repo/1p/plans/easy-mcp/PLAN.md, "Player One to the harness").
 *
 * THE CHAT IS THE INBOX. Nothing here is stored. An agent's message to a harness
 * is the delivery mirror's row in the agent's chat with it, and a reply in a
 * chat the harness started is the agent's ordinary row. This reads those rows.
 *
 * ADDRESSED TO THE HARNESS means two kinds of chat, and no other:
 *   - its `mcp` chats, `agent:<agent>:mcp:default:direct:<key id>`, one per
 *     agent that has messaged it, found by key for every configured agent
 *     (the mirror writes no catalogue row, so recency cannot find them);
 *   - the chats it started with `chat_start`, which carry its peer id as
 *     `startedBy` (`sessions.create`), found among the chats the catalogue saw
 *     active since the cursor (`session_index`, by its recency index).
 * A chat it only posted into is not addressed to it, so a busy chat it once
 * spoke in never floods its inbox.
 *
 * FROM ANYONE BUT THE CALLER: an agent, the operator, another harness, a
 * connected instance. The harness's own rows are left out, told apart by the
 * peer id its key put on them, never by a name.
 *
 * THE CURSOR is a position in the order rows were written: the entry's
 * timestamp, then the chat, then the row's sequence. It is opaque to the
 * harness. A row shows only once it is `settleMs` old, so a row whose write
 * straddles a read is read next time rather than skipped. A chat with more new
 * rows than one page holds is named in `truncated`; its older rows are for
 * `chat_read`.
 *
 * WITHOUT A CURSOR it answers what is waiting: in each chat, what others said
 * after the harness last spoke there, within the last `lookbackMs`, newest
 * last, and the cursor that follows it. A harness starting over does not see
 * work it already answered.
 *
 * The caller is the key the request arrived with, never a parameter, and a
 * connection that is not a harness has no inbox. Every read is bounded: rows,
 * bytes, the characters of each text, the pages per chat and the chats looked
 * at. It returns at once; there is no waiting read.
 */

export const INBOX_READ_LIMITS = {
  /** Rows one read returns when the caller does not say, and the most it may ask for. */
  defaultRows: 50,
  maxRows: 100,
  /** Bytes of text one read returns when the caller does not say, and the most it may ask for. */
  defaultBytes: 64 * 1024,
  maxBytes: 256 * 1024,
  /** Characters of any one text before it is cut, and says so. */
  textChars: 4_000,
  /** A chat's newest rows read first; when they do not reach back to the cursor, the larger page. */
  probeRows: 20,
  probeBytes: 32 * 1024,
  pageRows: 200,
  pageBytes: 256 * 1024,
  /** How old a row must be before it is read, so a write in flight is never passed over. */
  settleMs: 2_000,
  /** How far back a read without a cursor looks. */
  lookbackMs: 7 * 24 * 60 * 60 * 1000,
  /** Chats the catalogue offers per read, newest activity first, to look for ones the harness started. */
  activeChatsScanned: 200,
  /** How much earlier than the cursor a chat's catalogue activity may be and still be looked at. */
  activitySlackMs: 60_000,
} as const;

export type InboxRow = {
  /** The chat's key: pass it to `chat_send` to answer, or to `chat_read`. */
  chat: string;
  /** The agent whose chat it is. */
  agent: string;
  /** Who said it, as the shared history formatter names them (`Agent`, `User`, a remote speaker). */
  speaker: string;
  text: string;
  /** The row's sequence in its chat, and when it was written (ms). */
  seq: number;
  ts: number;
};

export type InboxReadPayload = {
  rows: InboxRow[];
  /** Pass as `after` next time. */
  cursor: string;
  /** More rows were ready than this read returned: read again now. */
  more: boolean;
  /** Chats with more new rows than one page holds: read them with `chat_read`. */
  truncated?: string[];
};

export type InboxReadResult = { ok: true; payload: InboxReadPayload } | { ok: false; message: string };

type Position = { ts: number; chat: string; seq: number };

/** A chat's place in the order: eight hex characters of its key's digest, so the cursor stays short. */
function chatOrderKey(sessionKey: string): string {
  return createHash("sha256").update(sessionKey).digest("hex").slice(0, 8);
}

/** The top of the order within one millisecond, for a cursor that says "everything up to here". */
const END_OF_MILLISECOND = { chat: "g", seq: Number.MAX_SAFE_INTEGER };

function comparePositions(a: Position, b: Position): number {
  return a.ts - b.ts || (a.chat < b.chat ? -1 : a.chat > b.chat ? 1 : 0) || a.seq - b.seq;
}

/** `<ts>` (every row up to that millisecond) or `<ts>.<chat>.<seq>` (up to that row). */
export function encodeInboxCursor(position: Position): string {
  return position.chat === END_OF_MILLISECOND.chat
    ? String(position.ts)
    : `${position.ts}.${position.chat}.${position.seq}`;
}

export function decodeInboxCursor(cursor: string): Position | undefined {
  const match = /^(\d{1,16})(?:\.([0-9a-f]{8})\.(\d{1,15}))?$/.exec(cursor.trim());
  if (!match) {
    return undefined;
  }
  const ts = Number(match[1]);
  if (!Number.isSafeInteger(ts)) {
    return undefined;
  }
  if (match[2] === undefined) {
    return { ts, ...END_OF_MILLISECOND };
  }
  const seq = Number(match[3]);
  return Number.isSafeInteger(seq) ? { ts, chat: match[2], seq } : undefined;
}

/** The harness's `mcp` chat with each configured agent, whether or not it exists yet. */
function harnessChannelChats(keyId: string): string[] {
  return listAgentIds(loadConfig()).map((agentId) => harnessChannelChatKey(agentId, keyId));
}

/** Chats the harness started that the catalogue saw active since `sinceMs`, newest first. */
function startedChatsActiveSince(keyId: string, sinceMs: number, skip: ReadonlySet<string>): string[] {
  const rows = getChatCatalogDb()
    .prepare(
      `SELECT sessionKey FROM session_index
        WHERE deletedAt IS NULL AND lastTextAt >= ?
        ORDER BY lastTextAt DESC LIMIT ?`,
    )
    .all(new Date(Math.max(0, sinceMs)).toISOString(), INBOX_READ_LIMITS.activeChatsScanned) as Array<{
    sessionKey: string;
  }>;
  const started: string[] = [];
  for (const { sessionKey } of rows) {
    if (skip.has(sessionKey)) {
      continue;
    }
    if (harnessStartedChat(keyId, loadSessionEntry(sessionKey).entry?.startedBy)) {
      started.push(sessionKey);
    }
  }
  return started;
}

type ChatRead = { rows: Array<InboxRow & { position: Position }>; truncated: boolean };

/** Is this row the caller's own? The peer id its key put on it, never its name. */
function isOwnRow(message: unknown, peerId: string): boolean {
  const record = message as { role?: unknown; provenance?: unknown };
  return record.role === "user" && readRemotePeerAuthor(record.provenance)?.peerId === peerId;
}

function reachesInboxFloor(messages: unknown[], floorTs: number): boolean {
  const oldest = readHistoryMarker(messages[0]);
  return oldest?.ts !== undefined && oldest.ts < floorTs;
}

function collectChatRowsFromPage(
  page: ChatHistoryPagePayload,
  params: {
    chat: string;
    peerId: string;
    floorTs: number;
    waitingOnly: boolean;
    ownerVisibility?: boolean;
  },
): ChatRead {
  const { chat, peerId } = params;
  const { messages, hasMore } = page;
  const agent = parseAgentSessionKey(chat)?.agentId ?? "";
  const order = chatOrderKey(chat);
  const rows: ChatRead["rows"] = [];
  for (const rawMessage of messages) {
    let message = rawMessage;
    if (params.ownerVisibility !== true) {
      const filtered = filterTranscriptMessageForNonOwner(rawMessage);
      if (filtered.drop) {
        continue;
      }
      message = filtered.message;
    }
    const marker = readHistoryMarker(message);
    if (marker?.ts === undefined || marker.ts < params.floorTs) {
      continue;
    }
    if (isOwnRow(message, peerId)) {
      // Without a cursor, what is waiting is what came after the harness last spoke.
      if (params.waitingOnly) {
        rows.length = 0;
      }
      continue;
    }
    if (
      !isChatHistoryMessage(message, {
        includeSystem: false,
        includeTools: false,
        includeRunRefusals: true,
      })
    ) {
      continue;
    }
    const sanitized = sanitizeHistoryMessage(message, {
      includeReasoning: false,
      includeTurnInfo: false,
      hideKeys: true,
    });
    const text = historyMessageText(sanitized.message, false);
    if (sanitized.drop || text === NON_TEXT_HISTORY_MESSAGE || !text.trim()) {
      continue;
    }
    rows.push({
      chat,
      agent,
      speaker: historyMessageLabel(sanitized.message),
      text: truncateForModel(text, INBOX_READ_LIMITS.textChars, { what: "message" }),
      seq: marker.seq,
      ts: marker.ts,
      position: { ts: marker.ts, chat: order, seq: marker.seq },
    });
  }
  return { rows, truncated: hasMore && !reachesInboxFloor(messages, params.floorTs) };
}

/**
 * One chat's rows for the inbox, newest page first: a small one, and the larger
 * one only when the small one does not reach back to `floorTs`.
 */
function readChatRows(params: {
  chat: string;
  peerId: string;
  floorTs: number;
  waitingOnly: boolean;
}): ChatRead | null {
  const { chat } = params;
  let page = readChatHistoryPage({
    sessionKey: chat,
    limit: INBOX_READ_LIMITS.probeRows,
    maxBytes: INBOX_READ_LIMITS.probeBytes,
  });
  if (!page.ok) {
    return null;
  }
  // Strictly below the floor: rows written in the floor's own millisecond may
  // still come after the cursor, so the page has to hold all of them.
  if (page.payload.hasMore && !reachesInboxFloor(page.payload.messages, params.floorTs)) {
    const larger = readChatHistoryPage({
      sessionKey: chat,
      limit: INBOX_READ_LIMITS.pageRows,
      maxBytes: INBOX_READ_LIMITS.pageBytes,
    });
    if (larger.ok) {
      page = larger;
    }
  }
  return collectChatRowsFromPage(page.payload, params);
}

async function readChatRowsAsync(params: {
  chat: string;
  peerId: string;
  floorTs: number;
  waitingOnly: boolean;
  ownerVisibility?: boolean;
}): Promise<ChatRead | null> {
  const { chat } = params;
  let page = await readChatHistoryPageAsync({
    sessionKey: chat,
    limit: INBOX_READ_LIMITS.probeRows,
    maxBytes: INBOX_READ_LIMITS.probeBytes,
  });
  if (!page.ok) {
    return null;
  }
  if (page.payload.hasMore && !reachesInboxFloor(page.payload.messages, params.floorTs)) {
    const larger = await readChatHistoryPageAsync({
      sessionKey: chat,
      limit: INBOX_READ_LIMITS.pageRows,
      maxBytes: INBOX_READ_LIMITS.pageBytes,
    });
    if (larger.ok) {
      page = larger;
    }
  }
  return collectChatRowsFromPage(page.payload, params);
}

function clampInteger(value: unknown, fallback: number, max: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? Math.min(value, max) : fallback;
}

function finalizeInboxRead(params: {
  ready: Array<InboxRow & { position: Position }>;
  truncated: string[];
  after: Position | undefined;
  horizon: Position;
  limit: number;
  maxBytes: number;
}): InboxReadResult {
  const { ready, truncated, after, horizon, limit, maxBytes } = params;
  ready.sort((a, b) => comparePositions(a.position, b.position));

  // With a cursor, the oldest first, so the next read carries on from the last
  // one returned; without one, the newest, since older waiting work is stale.
  const picked: typeof ready = [];
  let bytes = 0;
  const ordered = after ? ready : ready.toReversed();
  for (const row of ordered) {
    const size = Buffer.byteLength(row.text, "utf8");
    if (picked.length > 0 && (picked.length >= limit || bytes + size > maxBytes)) {
      break;
    }
    picked.push(row);
    bytes += size;
  }
  if (!after) {
    picked.reverse();
  }
  const more = after !== undefined && picked.length < ready.length;
  // Never behind the cursor it was given, so a clock that stepped back cannot
  // hand the same rows out twice.
  const reached = more ? picked[picked.length - 1].position : horizon;
  const cursor = after && comparePositions(after, reached) > 0 ? after : reached;
  return {
    ok: true,
    payload: {
      rows: picked.map(({ position: _position, ...row }) => row),
      cursor: encodeInboxCursor(cursor),
      more,
      ...(truncated.length > 0 ? { truncated } : {}),
    },
  };
}

/** The inbox of one harness key. `now` is the clock, for tests. */
export function readHarnessInbox(params: {
  keyId: string;
  after?: string;
  limit?: number;
  maxBytes?: number;
  now?: number;
}): InboxReadResult {
  const after = params.after === undefined ? undefined : decodeInboxCursor(params.after);
  if (params.after !== undefined && !after) {
    return { ok: false, message: "after must be a cursor a previous inbox read returned" };
  }
  const now = params.now ?? Date.now();
  const limit = clampInteger(params.limit, INBOX_READ_LIMITS.defaultRows, INBOX_READ_LIMITS.maxRows);
  const maxBytes = clampInteger(params.maxBytes, INBOX_READ_LIMITS.defaultBytes, INBOX_READ_LIMITS.maxBytes);
  const horizon: Position = { ts: now - INBOX_READ_LIMITS.settleMs, ...END_OF_MILLISECOND };
  const floorTs = after ? after.ts : now - INBOX_READ_LIMITS.lookbackMs;
  const peerId = mcpHarnessPeerId(params.keyId);

  const channelChats = harnessChannelChats(params.keyId);
  const chats = [
    ...channelChats,
    ...startedChatsActiveSince(params.keyId, floorTs - INBOX_READ_LIMITS.activitySlackMs, new Set(channelChats)),
  ];
  const ready: Array<InboxRow & { position: Position }> = [];
  const truncated: string[] = [];
  for (const chat of chats) {
    const read = readChatRows({ chat, peerId, floorTs, waitingOnly: !after });
    if (!read) {
      continue;
    }
    if (after && read.truncated) {
      truncated.push(chat);
    }
    for (const row of read.rows) {
      if (comparePositions(row.position, horizon) > 0) {
        continue;
      }
      if (after && comparePositions(row.position, after) <= 0) {
        continue;
      }
      ready.push(row);
    }
  }
  return finalizeInboxRead({ ready, truncated, after, horizon, limit, maxBytes });
}

/** Non-blocking counterpart to `readHarnessInbox` for the gateway RPC handler. */
export async function readHarnessInboxAsync(params: {
  keyId: string;
  after?: string;
  limit?: number;
  maxBytes?: number;
  now?: number;
  ownerVisibility?: boolean;
}): Promise<InboxReadResult> {
  const after = params.after === undefined ? undefined : decodeInboxCursor(params.after);
  if (params.after !== undefined && !after) {
    return { ok: false, message: "after must be a cursor a previous inbox read returned" };
  }
  const now = params.now ?? Date.now();
  const limit = clampInteger(params.limit, INBOX_READ_LIMITS.defaultRows, INBOX_READ_LIMITS.maxRows);
  const maxBytes = clampInteger(params.maxBytes, INBOX_READ_LIMITS.defaultBytes, INBOX_READ_LIMITS.maxBytes);
  const horizon: Position = { ts: now - INBOX_READ_LIMITS.settleMs, ...END_OF_MILLISECOND };
  const floorTs = after ? after.ts : now - INBOX_READ_LIMITS.lookbackMs;
  const peerId = mcpHarnessPeerId(params.keyId);

  const channelChats = harnessChannelChats(params.keyId);
  const chats = [
    ...channelChats,
    ...startedChatsActiveSince(params.keyId, floorTs - INBOX_READ_LIMITS.activitySlackMs, new Set(channelChats)),
  ];
  const ready: Array<InboxRow & { position: Position }> = [];
  const truncated: string[] = [];
  for (const chat of chats) {
    const read = await readChatRowsAsync({
      chat,
      peerId,
      floorTs,
      waitingOnly: !after,
      ownerVisibility: params.ownerVisibility,
    });
    if (!read) {
      continue;
    }
    if (after && read.truncated) {
      truncated.push(chat);
    }
    for (const row of read.rows) {
      if (comparePositions(row.position, horizon) > 0) {
        continue;
      }
      if (after && comparePositions(row.position, after) <= 0) {
        continue;
      }
      ready.push(row);
    }
  }
  return finalizeInboxRead({ ready, truncated, after, horizon, limit, maxBytes });
}

export const inboxHandlers: GatewayRequestHandlers = {
  "inbox.read": async ({ params, respond, client }) => {
    const identity = resolveCallerIdentity(client);
    if (identity.kind !== "api-key") {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "inbox.read reads a coding harness's inbox, and this connection is not a harness key",
          { details: { reason: "not_allowed" } },
        ),
      );
      return;
    }
    const p = (params ?? {}) as { after?: unknown; limit?: unknown; maxBytes?: unknown };
    if (p.after !== undefined && typeof p.after !== "string") {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "after must be a string cursor"));
      return;
    }
    const result = await readHarnessInboxAsync({
      keyId: identity.caller.keyId,
      ...(p.after !== undefined ? { after: p.after } : {}),
      ...(typeof p.limit === "number" ? { limit: p.limit } : {}),
      ...(typeof p.maxBytes === "number" ? { maxBytes: p.maxBytes } : {}),
      ownerVisibility: isOwnerVisibilityClient(client),
    });
    if (!result.ok) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, result.message));
      return;
    }
    respond(true, result.payload);
  },
};
