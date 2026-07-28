import { getChatCatalogDb as getDb } from "openclaw/plugin-sdk/chat-catalog";

import { DEFAULT_PROJECT_ID, sqlParams } from "./db.js";
import {
  CHAT_TRASH_TYPE,
  reconcileChatMissingFromRuntime,
  trashChatRestore,
} from "./trash-index.js";
import {
  getProject,
  getSessionProjectId,
  getSessionProjectIds,
  setSessionProjectIds as setStoredSessionProjectIds,
} from "./projects.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type SessionIndexRow = {
  sessionKey: string;
  sessionId: string;
  agentId: string;
  projectId: string;
  title: string | null;
  isPinned: boolean;
  isArchived: boolean;
  unread: boolean;
  unreadAgentCount: number;
  pinLabel: string | null;
  kind: string | null;
  model: string | null;
  modelProvider: string | null;
  messageCount: number;
  durationMs: number | null;
  firstText: string | null;
  lastText: string | null;
  firstTextAt: string | null;
  lastTextAt: string | null;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** Size of the most recent outgoing prompt (input + cacheRead + cacheWrite for the last llm_output). NOT cumulative. See db.ts schema comment. */
  lastTurnPromptTokens: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  handoffFromSessionKey: string | null;
  handoffFromAgentId: string | null;
  /** JSON `{url, mode, workspaceId}` of the wide preview this session last had
   *  open, or null. Used to offer a re-open on a fresh load. See
   *  sessionIndexSetCurrentPreview. */
  currentPreview: string | null;
  /** Positive title provenance: 'user' | 'auto' | 'derived' | 'system', or
   *  null = unknown/legacy. A row with a title but null source is treated as
   *  potentially user-named and is never auto-retitled. See
   *  sessionIndexSetTitle. */
  titleSource: string | null;
  /** True once the user has manually set the title (titleSource = 'user').
   *  Kept for compatibility; derived from titleSource. */
  titleSetByUser: boolean;
  /** True once the LLM auto-titler has titled this session (titleSource =
   *  'auto'). Kept for compatibility; derived from titleSource. */
  titleSetByAuto: boolean;
};

export const SESSION_USAGE_SCHEMA_VERSION = 1 as const;

const ACTIVE_SESSION_INDEX_WHERE = `session_index.deletedAt IS NULL AND NOT EXISTS (
  SELECT 1 FROM trash_index
   WHERE trash_index.entityType = '${CHAT_TRASH_TYPE}'
     AND trash_index.entityKey = session_index.sessionKey
     AND trash_index.snapshotVersion = 1
     AND json_extract(trash_index.snapshotJson, '$.currentSessionId') = session_index.sessionId
)`;

/** Narrow point-read used by context/tool usage surfaces. These fields stay
 * out of SessionIndexRow so session list payloads do not grow. */
export type SessionIndexUsageRow = {
  sessionId: string;
  inputTokens: number;
  lastTurnPromptTokens: number;
  usageSchemaVersion: number;
  lastTurnInputTokens: number;
  lastTurnOutputTokens: number;
  lastTurnCacheReadTokens: number;
  lastTurnCacheWriteTokens: number;
  sinceCompactionInputTokens: number;
  sinceCompactionOutputTokens: number;
  sinceCompactionCacheReadTokens: number;
  sinceCompactionCacheWriteTokens: number;
  sinceCompactionTurnCount: number;
};

export type SessionIndexListOptions = {
  agentId?: string;
  projectId?: string;
  /** Match only these exact session keys. An explicit empty array matches none. */
  sessionKeys?: string[];
  excludeAgentIds?: string[];
  excludeSessionKeyContains?: string[];
  /** Keep matching keys even when they also match an excluded fragment. */
  allowSessionKeyContains?: string[];
  isPinned?: boolean;
  isArchived?: boolean;
  unread?: boolean;
  includeDeleted?: boolean;
  /** Return only rows currently in the trash. Takes precedence over includeDeleted. */
  onlyDeleted?: boolean;
  limit?: number;
  offset?: number;
  orderBy?: "updatedAt" | "createdAt" | "lastTextAt";
  order?: "asc" | "desc";
  /** Only return sessions with at least this many messages. */
  minMessages?: number;
  /** When true, return only the columns the sidebar needs (omits firstText, token counts, etc.). */
  slim?: boolean;
  /** Tighter than `slim`: only the fields the recent-chats sidebar actually
   *  renders (title + pin + ordering). Drops the message preview (`lastText`,
   *  up to 200 chars/row -- the heaviest field), `model`, `createdAt`, and
   *  `sessionId`. The sidebar shows only the title, so it never reads these.
   *  `slim` is retained for surfaces that DO render a preview (e.g. AgentDetail).
   *  Takes precedence over `slim` when both are set. */
  micro?: boolean;
};

const SLIM_COLUMNS = [
  "sessionKey", "sessionId", "agentId", "projectId", "title", "isPinned", "unread", "unreadAgentCount", "pinLabel",
  "kind", "model", "lastText", "lastTextAt", "updatedAt", "createdAt",
] as const;

// The recent-chats sidebar renders only the title (sessionTitle uses
// title/pinLabel/key -- never the preview) plus the pin marker, and groups by
// lastTextAt/updatedAt. So it needs none of lastText/model/createdAt/sessionId.
export const MICRO_COLUMNS = [
  "sessionKey", "agentId", "projectId", "title", "isPinned", "unread", "unreadAgentCount", "pinLabel",
  "kind", "lastTextAt", "updatedAt",
] as const;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function now(): string {
  return new Date().toISOString();
}

function normalizeTokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

/** Placeholder title for voice-call sessions until the caller actually says something. */
const VOICE_PLACEHOLDER_TITLE = "Voice call";

/**
 * Runtime-injected synthetic messages lead with a namespaced bracket marker:
 * `[[oc:<kind>]]` (platform-injected -- voice warm-up, task events, tools-loaded
 * continuations) or `[[e:<kind>]]` (external event envelopes). Team messages
 * can carry the same marker behind a `[Team Chat Message]:` transport wrapper.
 * They are stored as user-role messages but are not operator content, so they
 * must never become a session's title or its first/last text preview.
 */
const SYNTHETIC_MARKER_RE =
  /^\s*(?:\[Team Chat Message\]\s*:\s*)?\[\[(?:oc|e):/i;

function isSyntheticRuntimeText(text: string): boolean {
  return SYNTHETIC_MARKER_RE.test(text);
}

/** Returns true if a title is missing, a raw key, or placeholder junk. */
// A raw, never-titled session key looks like "<knownPrefix>:<id...>" where the
// prefix is a channel or structural segment. Restricting to known prefixes (vs
// any "[a-z]+:") is what lets a user-set title like "nginx:latest" or "bug:fix"
// through — those prefixes aren't channels, so they aren't treated as raw keys.
const RAW_SESSION_KEY_RE =
  /^(?:agent|aa|direct|global|unknown|voice|group|channel|telegram|whatsapp|discord|slack|signal|imessage|matrix|sms|msteams|mattermost):[a-zA-Z0-9_:-]+$/;

// Machine run-class / trigger labels that can leak into a session's origin.label
// (e.g. a heartbeat trigger sets `label: "heartbeat"`, which surfaces as
// displayName -> origin.label). They are never a real chat title; older reindex
// paths could stamp one over a good title. Treating them as bad means any row
// left with such a title self-heals from the next real message. Matched as an
// exact, case-insensitive whole string, so multi-word titles ("Heartbeat
// monitoring design") are unaffected. Extend the set as new labels appear.
const SYSTEM_ORIGIN_LABELS = new Set(["heartbeat", "cron"]);

function isBadTitle(title: string | null | undefined): boolean {
  if (!title) return true;
  const t = title.trim();
  if (!t || t === "..." || t === "\u2026") return true;
  // Voice placeholder: replaceable once the caller actually says something
  if (t === VOICE_PLACEHOLDER_TITLE) return true;
  // Machine run-class labels (heartbeat, cron) that leaked in via origin.label
  if (SYSTEM_ORIGIN_LABELS.has(t.toLowerCase())) return true;
  // Raw session keys like "telegram:123", "agent:foo:bar", "direct:abc". The
  // prefix is restricted to known channel/structural key prefixes so legitimate
  // technical titles a user might set ("nginx:latest", "redis:pool", "bug:fix")
  // are NOT mistaken for raw keys and wiped on reindex.
  if (RAW_SESSION_KEY_RE.test(t)) return true;
  // Bare numeric IDs (e.g. Telegram chat IDs used as keys)
  if (/^\d+$/.test(t)) return true;
  return false;
}

/** Known channel prefixes → display labels. */
const CHANNEL_LABELS: Record<string, string> = {
  telegram: "Telegram",
  whatsapp: "WhatsApp",
  discord: "Discord",
  slack: "Slack",
  signal: "Signal",
  imessage: "iMessage",
  matrix: "Matrix",
  sms: "SMS",
  msteams: "MS Teams",
  mattermost: "Mattermost",
  direct: "Direct",
};

/**
 * Turn a raw session key into a human-readable title.
 * e.g. "telegram:555000123" → "Telegram: 555000123"
 *      "whatsapp:g-book-club-chat" → "WhatsApp: Book Club Chat"
 *      "555000123" → "Chat: 555000123"
 *      "agent:mai:some-key" → left unchanged (agent keys handled elsewhere)
 */
function humaniseSessionKey(sessionKey: string): string {
  // Voice-call sessions ("agent:<id>:voice:<callId>"): neutral placeholder
  // until the caller speaks (isBadTitle treats it as replaceable).
  if (sessionKey.includes(":voice:")) return VOICE_PLACEHOLDER_TITLE;

  // Bare numeric ID
  if (/^\d+$/.test(sessionKey)) return `Chat: ${sessionKey}`;

  const colonIdx = sessionKey.indexOf(":");
  if (colonIdx < 0) return sessionKey;

  const prefix = sessionKey.slice(0, colonIdx).toLowerCase();
  const rest = sessionKey.slice(colonIdx + 1);

  // Agent keys are handled by deriveAgentId; don't humanise
  if (prefix === "agent" || prefix === "aa") return sessionKey;

  const label = CHANNEL_LABELS[prefix];
  if (!label) return sessionKey;

  // Humanise the remainder: replace hyphens/underscores with spaces, title-case
  const humanised = rest
    .replace(/[-_]+/g, " ")
    .replace(/\b[a-z]/g, (c) => c.toUpperCase())
    .trim();

  return `${label}: ${humanised}`;
}

/**
 * Try to extract a human-readable title from the inbound metadata JSON block
 * that openclaw prepends to channel messages (e.g. group_subject, conversation_label).
 */
function extractTitleFromMetadata(text: string): string | null {
  // The metadata block looks like:
  //   Conversation info (untrusted metadata):
  //   ```json
  //   { "conversation_label": "Arrrrrr idREDACTED", "group_subject": "Arrrrrr", ... }
  //   ```
  const jsonMatch = text.match(/```json\s*\n([\s\S]*?)```/);
  if (!jsonMatch) return null;
  try {
    const meta = JSON.parse(jsonMatch[1]);
    const candidate =
      meta.group_subject?.trim() || meta.conversation_label?.trim() || null;
    if (candidate && !isBadTitle(candidate)) return candidate.slice(0, 200);
  } catch {
    // Not valid JSON; ignore.
  }
  return null;
}

/** Strip the `[Tue 2026-03-31 17:22 UTC]` timestamp prefix that EasyClaw
 *  prepends to inbound messages (channels, UI with clock injection, etc.). */
const LEADING_TIMESTAMP_RE = /^\[[A-Za-z]{3} \d{4}-\d{2}-\d{2} \d{2}:\d{2}[^\]]*\]\s*/;

/** Derive a short display title from raw text (first meaningful line, capped). */
function deriveTitleFromText(text: string): string | null {
  // Runtime directives are never title material, however they are phrased.
  if (isSyntheticRuntimeText(text)) return null;
  const line = text
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!line) return null;
  // Strip leading bracketed tags (e.g. "[handoff]", "[[e:page-event]]",
  // "[Tue 2026-...]"), markdown noise. `\[+...\]+` consumes double-bracket
  // markers whole -- the old single-bracket pattern left a stray "] " behind.
  const cleaned = line
    .replace(LEADING_TIMESTAMP_RE, "")
    .replace(/^(?:\[+[^\[\]]*\]+\s*:?\s*)+/, "")
    .replace(/^(?:[#>*\-]+\s*)+/, "")
    .trim();
  // A synthetic marker can sit behind a transport wrapper, for example:
  // `[Team Chat Message]: [[oc:worker-task-init]] { ... }`. Re-check after
  // removing the wrapper so its JSON payload never becomes the title.
  if (!cleaned || isSyntheticRuntimeText(cleaned) || isBadTitle(cleaned)) return null;
  return cleaned.slice(0, 200);
}

/** Derive agentId from a session key. Keys follow "agent:<agentId>:<name>" format. */
function deriveAgentId(sessionKey: string): string {
  const parts = sessionKey.split(":");
  if (parts.length >= 2 && parts[0] === "agent") return parts[1];
  return "main";
}

/** Keep only the first N non-empty lines from text. */
function takeLines(text: string, n: number): string {
  return text
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .slice(0, n)
    .join("\n");
}

function rowToSessionIndex(row: Record<string, unknown>): SessionIndexRow {
  const unreadAgentCount = Math.max(0, Number(row.unreadAgentCount ?? 0));
  return {
    sessionKey: String(row.sessionKey ?? ""),
    sessionId: row.sessionId != null ? String(row.sessionId) : "",
    agentId: row.agentId != null ? String(row.agentId) : "main",
    projectId: row.projectId != null ? String(row.projectId) : DEFAULT_PROJECT_ID,
    title: row.title != null ? String(row.title) : null,
    isPinned: row.isPinned === 1 || row.isPinned === true,
    isArchived: row.isArchived === 1 || row.isArchived === true,
    unread: unreadAgentCount > 0 || row.unread === 1 || row.unread === true,
    unreadAgentCount,
    pinLabel: row.pinLabel != null ? String(row.pinLabel) : null,
    kind: row.kind != null ? String(row.kind) : null,
    model: row.model != null ? String(row.model) : null,
    modelProvider: row.modelProvider != null ? String(row.modelProvider) : null,
    messageCount: Number(row.messageCount ?? 0),
    durationMs: row.durationMs != null ? Number(row.durationMs) : null,
    firstText: row.firstText != null ? String(row.firstText) : null,
    lastText: row.lastText != null ? String(row.lastText) : null,
    firstTextAt: row.firstTextAt != null ? String(row.firstTextAt) : null,
    lastTextAt: row.lastTextAt != null ? String(row.lastTextAt) : null,
    inputTokens: Number(row.inputTokens ?? 0),
    outputTokens: Number(row.outputTokens ?? 0),
    totalTokens: Number(row.totalTokens ?? 0),
    lastTurnPromptTokens: Number(row.lastTurnPromptTokens ?? 0),
    createdAt: String(row.createdAt ?? ""),
    updatedAt: String(row.updatedAt ?? ""),
    deletedAt: row.deletedAt != null ? String(row.deletedAt) : null,
    handoffFromSessionKey: row.handoffFromSessionKey != null ? String(row.handoffFromSessionKey) : null,
    handoffFromAgentId: row.handoffFromAgentId != null ? String(row.handoffFromAgentId) : null,
    currentPreview: row.currentPreview != null ? String(row.currentPreview) : null,
    titleSource: row.titleSource != null ? String(row.titleSource) : null,
    titleSetByUser: row.titleSource === "user",
    titleSetByAuto: row.titleSource === "auto",
  };
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/** Called on session_start -- upserts the session row. */
export function sessionIndexOnStart(params: {
  sessionKey: string;
  sessionId: string;
  agentId?: string;
  easySessionVersion?: number;
}): void {
  const db = getDb();
  const ts = now();
  const agentId = params.agentId || deriveAgentId(params.sessionKey);
  const usageSchemaVersion =
    params.easySessionVersion === SESSION_USAGE_SCHEMA_VERSION
      ? SESSION_USAGE_SCHEMA_VERSION
      : 0;
  const resetUsageSegmentSql =
    `session_index.sessionId <> excluded.sessionId OR ` +
    `(session_index.usageSchemaVersion <> ${SESSION_USAGE_SCHEMA_VERSION} ` +
    `AND excluded.usageSchemaVersion = ${SESSION_USAGE_SCHEMA_VERSION})`;

  // Set a humanised title for channel sessions (e.g. "Telegram: 555000123")
  // so they are readable even before the first user message arrives.
  const humanised = humaniseSessionKey(params.sessionKey);
  const initialTitle = humanised !== params.sessionKey ? humanised : null;

  // The humanised channel seed is a machine title: stamp titleSource 'derived'
  // exactly when the seed is what fills the (previously absent) title, so the
  // LLM auto-titler may later replace it. Existing titles and their provenance
  // are never touched here (COALESCE keeps the old title).
  // chat.appendMessage also calls this helper for an existing generation.
  // Preserve its usage segment unless the session id changes; an explicit v1
  // may only promote a same-generation provisional row that missed session_start.
  db.prepare(
    `INSERT INTO session_index
       (sessionKey, sessionId, agentId, title, titleSource, usageSchemaVersion, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(sessionKey) DO UPDATE SET
       sessionId = excluded.sessionId,
       agentId   = excluded.agentId,
       title     = COALESCE(session_index.title, excluded.title),
       titleSource = CASE
         WHEN session_index.title IS NULL AND excluded.title IS NOT NULL THEN 'derived'
         ELSE session_index.titleSource END,
       lastTurnPromptTokens = CASE WHEN ${resetUsageSegmentSql} THEN 0 ELSE session_index.lastTurnPromptTokens END,
       usageSchemaVersion = CASE WHEN ${resetUsageSegmentSql} THEN excluded.usageSchemaVersion ELSE session_index.usageSchemaVersion END,
       lastTurnInputTokens = CASE WHEN ${resetUsageSegmentSql} THEN 0 ELSE session_index.lastTurnInputTokens END,
       lastTurnOutputTokens = CASE WHEN ${resetUsageSegmentSql} THEN 0 ELSE session_index.lastTurnOutputTokens END,
       lastTurnCacheReadTokens = CASE WHEN ${resetUsageSegmentSql} THEN 0 ELSE session_index.lastTurnCacheReadTokens END,
       lastTurnCacheWriteTokens = CASE WHEN ${resetUsageSegmentSql} THEN 0 ELSE session_index.lastTurnCacheWriteTokens END,
       sinceCompactionInputTokens = CASE WHEN ${resetUsageSegmentSql} THEN 0 ELSE session_index.sinceCompactionInputTokens END,
       sinceCompactionOutputTokens = CASE WHEN ${resetUsageSegmentSql} THEN 0 ELSE session_index.sinceCompactionOutputTokens END,
       sinceCompactionCacheReadTokens = CASE WHEN ${resetUsageSegmentSql} THEN 0 ELSE session_index.sinceCompactionCacheReadTokens END,
       sinceCompactionCacheWriteTokens = CASE WHEN ${resetUsageSegmentSql} THEN 0 ELSE session_index.sinceCompactionCacheWriteTokens END,
       sinceCompactionTurnCount = CASE WHEN ${resetUsageSegmentSql} THEN 0 ELSE session_index.sinceCompactionTurnCount END,
       updatedAt = excluded.updatedAt,
       deletedAt = NULL`,
  ).run(...sqlParams(
    params.sessionKey,
    params.sessionId,
    agentId,
    initialTitle,
    initialTitle != null ? "derived" : null,
    usageSchemaVersion,
    ts,
    ts,
  ));
}

/** Called on before_message_write -- updates first/last text and timestamps. */
export function sessionIndexOnMessage(params: {
  sessionKey: string;
  text: string;
  role?: string;
  agentId?: string;
  /** True for internal bookkeeping messages (`internal_system` provenance,
   *  e.g. gateway system entries) that are not conversation content. */
  internal?: boolean;
  /** Read-state decision for one visible assistant item. Undefined preserves
   *  the current state; true increments the unattended-item count; false
   *  keeps a thread with an active webchat viewer read and resets the count. */
  unread?: boolean;
}): void {
  const { sessionKey, text } = params;
  if (!sessionKey || !text.trim()) return;

  const db = getDb();
  const ts = now();
  const agentId = params.agentId || deriveAgentId(sessionKey);

  // Ensure the row exists (message might arrive before session_start in edge cases)
  db.prepare(
    `INSERT INTO session_index (sessionKey, agentId, createdAt, updatedAt)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(sessionKey) DO UPDATE SET
       agentId   = COALESCE(session_index.agentId, excluded.agentId),
       deletedAt = NULL`,
  ).run(...sqlParams(sessionKey, agentId, ts, ts));

  // Runtime directives ([[oc:voice-warmup]], [[oc:task-event]], ...) and
  // internal system entries are bookkeeping, not conversation: bump the
  // counters but leave firstText/lastText/title to real content, however many
  // messages later it arrives.
  if (params.internal || isSyntheticRuntimeText(text)) {
    db.prepare(
      `UPDATE session_index SET messageCount = messageCount + 1, updatedAt = ? WHERE sessionKey = ?`,
    ).run(...sqlParams(ts, sessionKey));
    return;
  }

  const snippet = takeLines(text, 4);

  const existing = db.prepare(
    "SELECT firstText, title, titleSource FROM session_index WHERE sessionKey = ?",
  ).get(...sqlParams(sessionKey)) as
    | { firstText: string | null; title: string | null; titleSource: string | null }
    | undefined;

  const isFirst = !existing?.firstText;
  const unread = params.unread === undefined ? null : params.unread ? 1 : 0;

  // Derive a title from user text while the current title is still bad (null,
  // a raw key, or a placeholder like "Voice call"). Not just on the first
  // message: a voice session's first real utterance arrives several skipped
  // synthetic messages in. Good titles (auto-title, manual rename, channel
  // metadata) are never bad, so they are never overwritten here. A user-owned
  // title is never replaced even if it trips isBadTitle (e.g. a numeric name).
  // Prefer metadata (group_subject / conversation_label) over first-line text.
  const titleCandidate =
    params.role === "user" &&
    existing?.titleSource !== "user" &&
    isBadTitle(existing?.title)
      ? (extractTitleFromMetadata(text) || deriveTitleFromText(text))
      : null;

  // When the candidate lands it is a machine ('derived') title, replaceable by
  // the LLM auto-titler later. Bound twice: once for the COALESCE, once for the
  // provenance stamp.
  if (isFirst) {
    // First real message for this index row: set firstText, firstTextAt, and title if needed
    db.prepare(
      `UPDATE session_index SET
         firstText   = ?,
         firstTextAt = ?,
         lastText    = ?,
         lastTextAt  = ?,
         title       = COALESCE(?, session_index.title),
         titleSource = CASE WHEN ? IS NOT NULL THEN 'derived' ELSE titleSource END,
         agentId     = ?,
         messageCount = messageCount + 1,
         unread      = COALESCE(?, unread),
         unreadAgentCount = CASE ?
           WHEN 1 THEN unreadAgentCount + 1
           WHEN 0 THEN 0
           ELSE unreadAgentCount END,
         updatedAt   = ?
       WHERE sessionKey = ?`,
    ).run(...sqlParams(snippet, ts, snippet, ts, titleCandidate, titleCandidate, agentId, unread, unread, ts, sessionKey));
  } else {
    // Subsequent messages: update lastText, and fill the title in if the
    // session still doesn't have a real one (titleCandidate is null otherwise).
    db.prepare(
      `UPDATE session_index SET
         lastText     = ?,
         lastTextAt   = ?,
         title        = COALESCE(?, session_index.title),
         titleSource  = CASE WHEN ? IS NOT NULL THEN 'derived' ELSE titleSource END,
         messageCount = messageCount + 1,
         unread       = COALESCE(?, unread),
         unreadAgentCount = CASE ?
           WHEN 1 THEN unreadAgentCount + 1
           WHEN 0 THEN 0
           ELSE unreadAgentCount END,
         updatedAt    = ?
       WHERE sessionKey = ?`,
    ).run(...sqlParams(snippet, ts, titleCandidate, titleCandidate, unread, unread, ts, sessionKey));
  }
}

/** Mark one session read without changing its activity timestamp or ordering. */
export function sessionIndexMarkRead(sessionKey: string): boolean {
  if (!sessionKey) return false;
  const result = getDb().prepare(
    `UPDATE session_index
     SET unread = 0, unreadAgentCount = 0
     WHERE sessionKey = ? AND (unread = 1 OR unreadAgentCount > 0)`,
  ).run(...sqlParams(sessionKey));
  return result.changes > 0;
}

/** Called on session_end -- updates duration and final message count. */
export function sessionIndexOnEnd(params: {
  sessionKey: string;
  messageCount?: number;
  durationMs?: number;
}): void {
  if (!params.sessionKey) return;
  const db = getDb();
  const ts = now();
  db.prepare(
    `UPDATE session_index SET
       messageCount = COALESCE(?, session_index.messageCount),
       durationMs   = COALESCE(?, session_index.durationMs),
       updatedAt    = ?
     WHERE sessionKey = ?`,
  ).run(...sqlParams(
    params.messageCount ?? null,
    params.durationMs ?? null,
    ts,
    params.sessionKey,
  ));
}

/** Register the copied conversation content of a newly-created fork. */
export function sessionIndexOnFork(params: {
  sessionKey: string;
  messageCount: number;
}): void {
  if (!params.sessionKey) return;
  const db = getDb();
  const ts = now();
  const messageCount = Number.isFinite(params.messageCount)
    ? Math.max(0, Math.floor(params.messageCount))
    : 0;

  // The fork already contains conversation history, but no before_message_write
  // event runs while those records are copied. Seed both its eligibility for
  // minMessages queries and its activity ordering so it appears in recents as
  // soon as it is created. Keep any newer values if this is retried after the
  // fork has already received a message.
  db.prepare(
    `UPDATE session_index SET
       messageCount = CASE WHEN messageCount < ? THEN ? ELSE messageCount END,
       lastTextAt  = COALESCE(lastTextAt, ?),
       updatedAt   = CASE WHEN updatedAt > ? THEN updatedAt ELSE ? END
     WHERE sessionKey = ?`,
  ).run(...sqlParams(messageCount, messageCount, ts, ts, ts, params.sessionKey));
}

/** Sync pin state into the index. */
export function sessionIndexSetPinned(
  sessionKey: string,
  isPinned: boolean,
  label?: string,
): void {
  const db = getDb();
  const ts = now();
  const agentId = deriveAgentId(sessionKey);

  // Ensure row exists with agentId so it appears in filtered lists
  db.prepare(
    `INSERT INTO session_index (sessionKey, agentId, createdAt, updatedAt)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(sessionKey) DO UPDATE SET
       agentId   = COALESCE(session_index.agentId, excluded.agentId),
       deletedAt = NULL`,
  ).run(...sqlParams(sessionKey, agentId, ts, ts));

  db.prepare(
    `UPDATE session_index SET isPinned = ?, pinLabel = ? WHERE sessionKey = ?`,
  ).run(...sqlParams(isPinned ? 1 : 0, label ?? null, sessionKey));
}

/** Hide or restore chats in sidebar queries without changing their transcripts. */
export function sessionIndexSetArchivedMany(
  sessionKeyValues: string[],
  isArchived: boolean,
): string[] {
  const sessionKeys = [...new Set(sessionKeyValues.map((value) => value.trim()).filter(Boolean))];
  if (sessionKeys.length === 0) throw new Error("session_keys_required");
  const db = getDb();
  const ts = now();
  const upsert = db.prepare(
    `INSERT INTO session_index (sessionKey, agentId, createdAt, updatedAt, isArchived)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(sessionKey) DO UPDATE SET
       agentId    = COALESCE(session_index.agentId, excluded.agentId),
       isArchived = excluded.isArchived`,
  );
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const sessionKey of sessionKeys) {
      upsert.run(...sqlParams(
        sessionKey,
        deriveAgentId(sessionKey),
        ts,
        ts,
        isArchived ? 1 : 0,
      ));
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return sessionKeys;
}

/** Hide or restore one chat in sidebar queries without changing its transcript. */
export function sessionIndexSetArchived(sessionKey: string, isArchived: boolean): void {
  sessionIndexSetArchivedMany([sessionKey], isArchived);
}

export type SessionProjectAssignment = {
  sessionKey: string;
  previousProjectId: string;
  projectId: string;
  changed: boolean;
};

export function sessionIndexSetProjectIds(
  sessionKeyValues: string[],
  projectIdValue: string,
): SessionProjectAssignment[] {
  const sessionKeys = [...new Set(sessionKeyValues.map((value) => value.trim()).filter(Boolean))];
  const projectId = projectIdValue.trim();
  if (sessionKeys.length === 0) throw new Error("session_keys_required");
  if (!projectId) throw new Error("project_id_required");
  if (!getProject(projectId)) throw new Error("project_not_found");
  const previousProjectIds = getSessionProjectIds(sessionKeys);
  const assignments = sessionKeys.map((sessionKey) => {
    const previousProjectId = previousProjectIds.get(sessionKey) ?? DEFAULT_PROJECT_ID;
    return { sessionKey, previousProjectId, projectId, changed: previousProjectId !== projectId };
  });

  setStoredSessionProjectIds(sessionKeys, projectId);
  const db = getDb();
  const timestamp = now();
  const upsert = db.prepare(
    `INSERT INTO session_index (sessionKey, agentId, projectId, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(sessionKey) DO UPDATE SET
       agentId = COALESCE(session_index.agentId, excluded.agentId),
       projectId = excluded.projectId`,
  );
  const updateTrashProject = db.prepare(
    "UPDATE trash_index SET projectId = ? WHERE entityType = ? AND entityKey = ?",
  );
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const sessionKey of sessionKeys) {
      upsert.run(...sqlParams(sessionKey, deriveAgentId(sessionKey), projectId, timestamp, timestamp));
      updateTrashProject.run(...sqlParams(projectId, CHAT_TRASH_TYPE, sessionKey));
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    const rollbackGroups = new Map<string, string[]>();
    for (const assignment of assignments) {
      const group = rollbackGroups.get(assignment.previousProjectId) ?? [];
      group.push(assignment.sessionKey);
      rollbackGroups.set(assignment.previousProjectId, group);
    }
    for (const [previousProjectId, keys] of rollbackGroups) {
      setStoredSessionProjectIds(keys, previousProjectId);
    }
    throw error;
  }
  return assignments;
}

export function sessionIndexSetProjectId(sessionKeyValue: string, projectIdValue: string): void {
  const sessionKey = sessionKeyValue.trim();
  if (!sessionKey) throw new Error("session_key_required");
  sessionIndexSetProjectIds([sessionKey], projectIdValue);
}

export function sessionIndexGetProjectId(sessionKeyValue: string): string {
  const sessionKey = sessionKeyValue.trim();
  if (!sessionKey) return DEFAULT_PROJECT_ID;
  return getSessionProjectId(sessionKey);
}

export type SessionProjectMirrorReconcileResult = {
  scanned: number;
  updated: number;
};

/**
 * Repair the orchestration session index from the gateway-owned Project store.
 * Existing index rows only are considered, and `updatedAt` is deliberately
 * untouched so recovery cannot change recent-chat ordering.
 */
export function sessionIndexReconcileProjectMirror(): SessionProjectMirrorReconcileResult {
  const db = getDb();
  const rows = db
    .prepare("SELECT sessionKey, projectId FROM session_index")
    .all() as Array<{ sessionKey: string; projectId: string }>;
  if (rows.length === 0) return { scanned: 0, updated: 0 };

  const authoritative = getSessionProjectIds(rows.map((row) => row.sessionKey));
  const mismatches = rows.filter(
    (row) => (authoritative.get(row.sessionKey) ?? DEFAULT_PROJECT_ID) !== row.projectId,
  );
  if (mismatches.length === 0) return { scanned: rows.length, updated: 0 };

  const update = db.prepare(
    `UPDATE session_index
        SET projectId = ?
      WHERE sessionKey = ? AND projectId = ?`,
  );
  const updateTrash = db.prepare(
    "UPDATE trash_index SET projectId = ? WHERE entityType = ? AND entityKey = ?",
  );
  let updated = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const row of mismatches) {
      const projectId = authoritative.get(row.sessionKey) ?? DEFAULT_PROJECT_ID;
      updated += Number(update.run(...sqlParams(projectId, row.sessionKey, row.projectId)).changes ?? 0);
      updateTrash.run(...sqlParams(projectId, CHAT_TRASH_TYPE, row.sessionKey));
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return { scanned: rows.length, updated };
}

export function sessionIndexReassignProject(projectIdValue: string): number {
  const projectId = projectIdValue.trim();
  if (!projectId || projectId === DEFAULT_PROJECT_ID) return 0;
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const updated = Number(db.prepare(
      "UPDATE session_index SET projectId = ? WHERE projectId = ?",
    ).run(DEFAULT_PROJECT_ID, projectId).changes ?? 0);
    db.prepare(
      "UPDATE trash_index SET projectId = ? WHERE projectId = ?",
    ).run(DEFAULT_PROJECT_ID, projectId);
    db.exec("COMMIT");
    return updated;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function sessionIndexProjectMembershipSet(projectIdValue: string): Set<string> {
  const projectId = projectIdValue.trim();
  if (!projectId) throw new Error("project_id_required");
  const rows = getDb().prepare(
    `SELECT sessionKey FROM session_index
      WHERE projectId = ?
        AND deletedAt IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM trash_index
           WHERE trash_index.entityType = '${CHAT_TRASH_TYPE}'
             AND trash_index.entityKey = session_index.sessionKey
             AND trash_index.snapshotVersion = 1
             AND json_extract(trash_index.snapshotJson, '$.currentSessionId') = session_index.sessionId
        )`,
  ).all(projectId) as Array<{ sessionKey: string }>;
  return new Set(rows.map((row) => row.sessionKey));
}

/** Restore a trashed session to the active index. */
export function sessionIndexRestore(sessionKey: string): boolean {
  return trashChatRestore(sessionKey);
}

/** Update model on a session. */
export function sessionIndexSetModel(sessionKey: string, model: string): void {
  const db = getDb();
  db.prepare(
    "UPDATE session_index SET model = ?, updatedAt = ? WHERE sessionKey = ?",
  ).run(...sqlParams(model, now(), sessionKey));
}

/**
 * Record the session's active model + provider, captured on llm_input. The
 * provider id (e.g. "anthropic", "ollama", "xai") is what the topbar usage
 * chips filter on, so storing it here lets `debug.session.tokenUsage` aggregate
 * per provider with one indexed SQL query instead of reading every agent's
 * sessions.json on each poll. Ensures the row exists first (a turn can land
 * before session_start in edge cases). Empty/whitespace values are ignored so
 * a turn that lacks one field never blanks a previously good value.
 */
export function sessionIndexSetModelProvider(
  sessionKey: string,
  model: string | undefined,
  provider: string | undefined,
): void {
  if (!sessionKey) return;
  const cleanModel = typeof model === "string" && model.trim() ? model.trim() : null;
  const cleanProvider = typeof provider === "string" && provider.trim() ? provider.trim() : null;
  if (!cleanModel && !cleanProvider) return;
  const db = getDb();
  const ts = now();
  const agentId = deriveAgentId(sessionKey);
  db.prepare(
    `INSERT INTO session_index (sessionKey, agentId, createdAt, updatedAt)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(sessionKey) DO UPDATE SET
       agentId   = COALESCE(session_index.agentId, excluded.agentId),
       deletedAt = NULL`,
  ).run(...sqlParams(sessionKey, agentId, ts, ts));
  db.prepare(
    `UPDATE session_index SET
       model         = COALESCE(?, model),
       modelProvider = COALESCE(?, modelProvider),
       updatedAt     = ?
     WHERE sessionKey = ?`,
  ).run(...sqlParams(cleanModel, cleanProvider, ts, sessionKey));
}

/**
 * Replace `lastTurnPromptTokens` directly, without bumping inputTokens or any
 * other field. Used by the `after_compaction` hook: compaction trims the
 * transcript on disk but emits no `llm_output`, so the per-turn column would
 * otherwise stay at its stale pre-compaction value until the next message --
 * which is exactly what makes the model picker continue to report "Too small"
 * on a thread the operator has just compacted.
 *
 * `tokens` is the post-compaction token count from the after_compaction event.
 * Accepts 0 (a reset to empty); rejects negatives and non-finite values.
 */
export function sessionIndexSetLastTurnPromptTokens(sessionKey: string, tokens: number): void {
  if (!sessionKey) return;
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0) return;
  const db = getDb();
  db.prepare(
    "UPDATE session_index SET lastTurnPromptTokens = ?, updatedAt = ? WHERE sessionKey = ?",
  ).run(...sqlParams(Math.floor(tokens), now(), sessionKey));
}

/** Reset the detailed usage segment after compaction. Legacy rows keep their
 * unsupported counters but still receive a valid post-compaction prompt size. */
export function sessionIndexOnCompaction(
  sessionKey: string,
  lastTurnPromptTokens?: number,
): boolean {
  if (!sessionKey) return false;
  const hasPromptTokens =
    typeof lastTurnPromptTokens === "number" &&
    Number.isFinite(lastTurnPromptTokens) &&
    lastTurnPromptTokens >= 0;
  const promptTokens = hasPromptTokens ? Math.floor(lastTurnPromptTokens) : 0; // secret-scan-ok -- numeric usage count
  const db = getDb();
  const result = hasPromptTokens
    ? db.prepare(
      `UPDATE session_index SET
         lastTurnPromptTokens = ?,
         lastTurnInputTokens = CASE WHEN usageSchemaVersion = ${SESSION_USAGE_SCHEMA_VERSION} THEN 0 ELSE lastTurnInputTokens END,
         lastTurnOutputTokens = CASE WHEN usageSchemaVersion = ${SESSION_USAGE_SCHEMA_VERSION} THEN 0 ELSE lastTurnOutputTokens END,
         lastTurnCacheReadTokens = CASE WHEN usageSchemaVersion = ${SESSION_USAGE_SCHEMA_VERSION} THEN 0 ELSE lastTurnCacheReadTokens END,
         lastTurnCacheWriteTokens = CASE WHEN usageSchemaVersion = ${SESSION_USAGE_SCHEMA_VERSION} THEN 0 ELSE lastTurnCacheWriteTokens END,
         sinceCompactionInputTokens = CASE WHEN usageSchemaVersion = ${SESSION_USAGE_SCHEMA_VERSION} THEN 0 ELSE sinceCompactionInputTokens END,
         sinceCompactionOutputTokens = CASE WHEN usageSchemaVersion = ${SESSION_USAGE_SCHEMA_VERSION} THEN 0 ELSE sinceCompactionOutputTokens END,
         sinceCompactionCacheReadTokens = CASE WHEN usageSchemaVersion = ${SESSION_USAGE_SCHEMA_VERSION} THEN 0 ELSE sinceCompactionCacheReadTokens END,
         sinceCompactionCacheWriteTokens = CASE WHEN usageSchemaVersion = ${SESSION_USAGE_SCHEMA_VERSION} THEN 0 ELSE sinceCompactionCacheWriteTokens END,
         sinceCompactionTurnCount = CASE WHEN usageSchemaVersion = ${SESSION_USAGE_SCHEMA_VERSION} THEN 0 ELSE sinceCompactionTurnCount END,
         updatedAt = ?
       WHERE sessionKey = ?`,
    ).run(...sqlParams(promptTokens, now(), sessionKey))
    : db.prepare(
      `UPDATE session_index SET
         lastTurnInputTokens = 0,
         lastTurnOutputTokens = 0,
         lastTurnCacheReadTokens = 0,
         lastTurnCacheWriteTokens = 0,
         sinceCompactionInputTokens = 0,
         sinceCompactionOutputTokens = 0,
         sinceCompactionCacheReadTokens = 0,
         sinceCompactionCacheWriteTokens = 0,
         sinceCompactionTurnCount = 0,
         updatedAt = ?
       WHERE sessionKey = ? AND usageSchemaVersion = ${SESSION_USAGE_SCHEMA_VERSION}`,
    ).run(...sqlParams(now(), sessionKey));
  return Number(result.changes) > 0;
}

/** Who is setting a session title via sessionIndexSetTitle:
 *  - `"user"`   -- an explicit human rename (locks the title).
 *  - `"auto"`   -- the LLM auto-titler (at-most-once).
 *  - `"system"` -- an automatic placeholder/seed ("New Agent", "Edit: <flow>",
 *    fork copy).
 *  The hooks additionally stamp `'derived'` (cheap first-message/channel
 *  titles) directly. Rows with a title but NULL provenance are legacy/unknown
 *  and only a `"user"` write may touch them. */
export type TitleSource = "user" | "auto" | "system";

/** Machine-authored title provenances -- safe for other machine writers to
 *  replace. NULL/legacy and 'user' are NOT in this list, and 'auto' is
 *  excluded so LLM titling stays at-most-once. */
const REPLACEABLE_TITLE_SOURCES = "('derived','system')";

/**
 * Update a session's title, honouring positive provenance (`titleSource`).
 *
 * The safety rule: machine writers may only replace titles that are POSITIVELY
 * known to be machine-authored (`titleSource` 'derived' or 'system') or absent.
 * A title with NULL provenance is legacy/unknown -- very possibly a name the
 * user typed before provenance existed -- and only an explicit `"user"` write
 * may touch it. Old threads therefore keep whatever title they have.
 *
 * `source` (default `"system"`) decides the branch:
 *  - `"user"`   -- a human rename. Always wins. Non-empty -> titleSource
 *    'user' (locked). Blank -> title and provenance cleared, so the session
 *    becomes eligible for fresh derived + LLM titling.
 *  - `"auto"`   -- the LLM auto-titler. Writes only when the title is absent or
 *    'derived'/'system'; stamps 'auto'. 'auto' is not itself replaceable, so
 *    LLM titling is at-most-once -- idempotent across reloads, tabs, races.
 *  - `"system"` -- placeholder/seed ("New Agent", "Edit: <flow>", fork copy).
 *    Same eligibility as "auto"; stamps 'system' (still replaceable). DEFAULT,
 *    so a caller that forgets to pass a source can never lock a title.
 *
 * Returns whether a row was actually written.
 */
export function sessionIndexSetTitle(
  sessionKey: string,
  title: string | null,
  source: TitleSource = "system",
): boolean {
  const db = getDb();
  const ts = now();
  const agentId = deriveAgentId(sessionKey);
  // Ensure row exists
  db.prepare(
    `INSERT INTO session_index (sessionKey, agentId, createdAt, updatedAt)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(sessionKey) DO UPDATE SET
       agentId   = COALESCE(session_index.agentId, excluded.agentId),
       deletedAt = NULL`,
  ).run(...sqlParams(sessionKey, agentId, ts, ts));

  let res;
  if (source === "user") {
    // A non-empty rename locks the title; a blank rename clears title AND
    // provenance so the session is fresh for derived/LLM titling again.
    const isBlank = !(typeof title === "string" && title.trim().length > 0);
    res = db.prepare(
      `UPDATE session_index
          SET title = ?,
              pinLabel = CASE WHEN isPinned = 1 THEN ? ELSE pinLabel END,
              titleSource = ?,
              updatedAt = ?
        WHERE sessionKey = ?`,
    ).run(...sqlParams(title, title, isBlank ? null : "user", ts, sessionKey));
  } else {
    // Machine write ("auto" or "system"): only onto absent or known
    // machine-authored titles. NULL-provenance titles (legacy) are untouchable.
    res = db.prepare(
      `UPDATE session_index
          SET title = ?,
              pinLabel = CASE WHEN isPinned = 1 THEN ? ELSE pinLabel END,
              titleSource = ?,
              updatedAt = ?
        WHERE sessionKey = ?
          AND (title IS NULL OR title = '' OR titleSource IN ${REPLACEABLE_TITLE_SOURCES})`,
    ).run(...sqlParams(title, title, source, ts, sessionKey));
  }
  return Number(res?.changes ?? 0) > 0;
}

/**
 * Persist (or clear) the wide preview the operator last had open on this
 * session, so a fresh load can offer to re-open it. `preview` is a small bag
 * stored verbatim as JSON — either a hosted-URL preview
 * ({kind:"url", url, mode, workspaceId}, from preview_url/host_site) or a
 * workspace-file preview ({kind:"file", workspaceId, path, mode}, from
 * workspace_preview). Anything without a `url` or `path` is treated as a clear
 * (operator closed the pane, or the mount died). O(1) UPDATE on the PK.
 *
 * Plain UPDATE (no upsert): the session_start hook always creates the row
 * first, so a write before that is a harmless no-op rather than resurrecting
 * a soft-deleted session.
 */
export function sessionIndexSetCurrentPreview(
  sessionKey: string,
  preview: Record<string, unknown> | null,
): void {
  if (!sessionKey) return;
  const db = getDb();
  const hasTarget =
    !!preview &&
    typeof preview === "object" &&
    ((typeof preview.url === "string" && preview.url.length > 0) ||
      (typeof preview.path === "string" && preview.path.length > 0) ||
      // The forge catalogue is a UI-opened pane with no url/path -- persist it
      // by kind so a fresh load can offer to re-open it.
      preview.kind === "forge");
  const json = hasTarget ? JSON.stringify(preview) : null;
  db.prepare(
    "UPDATE session_index SET currentPreview = ?, updatedAt = ? WHERE sessionKey = ?",
  ).run(...sqlParams(json, now(), sessionKey));
}

/** Update kind on a session. Creates the row first if needed. */
export function sessionIndexSetKind(sessionKey: string, kind: string | null): void {
  const db = getDb();
  const ts = now();
  const agentId = deriveAgentId(sessionKey);
  db.prepare(
    `INSERT INTO session_index (sessionKey, agentId, createdAt, updatedAt, kind)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(sessionKey) DO UPDATE SET
       agentId   = COALESCE(session_index.agentId, excluded.agentId),
       kind      = excluded.kind,
       updatedAt = excluded.updatedAt,
       deletedAt = NULL`,
  ).run(...sqlParams(sessionKey, agentId, ts, ts, kind));
}

/**
 * Accumulate token usage from an LLM call.
 *
 * `input` / `output` accumulate (CUMULATIVE across all turns of the session).
 *
 * `lastTurnPromptTokens` REPLACES (= size of THIS turn's outgoing prompt:
 * `input + cacheRead + cacheWrite`). When undefined / non-positive the field
 * is left untouched -- callers that don't have the cache figures keep the
 * previous turn's number rather than zeroing it out. Used by the model
 * picker's fit check, since cumulative inputTokens can vastly exceed the
 * actual prompt size on long sessions and falsely block valid switches.
 */
export function sessionIndexAddTokens(params: {
  sessionKey: string;
  sessionId: string;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  lastTurnPromptTokens?: number;
  /**
   * Final-sub-call figures for the per-turn columns. The summed input/cacheRead/
   * cacheWrite above are correct for the cumulative (billing) columns but
   * re-count the cached prefix once per sub-call; when these are provided they
   * are stored as the turn's prompt-side truth instead.
   */
  lastTurnInput?: number;
  lastTurnCacheRead?: number;
  lastTurnCacheWrite?: number;
}): boolean {
  const sessionKey = params.sessionKey.trim();
  const sessionId = params.sessionId.trim();
  if (!sessionKey || !sessionId) return false;
  const db = getDb();
  const ts = now();
  const agentId = deriveAgentId(sessionKey);
  const input = normalizeTokenCount(params.input);
  const output = normalizeTokenCount(params.output);
  const cacheRead = normalizeTokenCount(params.cacheRead);
  const cacheWrite = normalizeTokenCount(params.cacheWrite);
  const lastTurnPromptTokens = normalizeTokenCount(params.lastTurnPromptTokens); // secret-scan-ok -- numeric usage count
  const lastTurnInput =
    params.lastTurnInput !== undefined ? normalizeTokenCount(params.lastTurnInput) : input;
  const lastTurnCacheRead =
    params.lastTurnCacheRead !== undefined
      ? normalizeTokenCount(params.lastTurnCacheRead)
      : cacheRead;
  const lastTurnCacheWrite =
    params.lastTurnCacheWrite !== undefined
      ? normalizeTokenCount(params.lastTurnCacheWrite)
      : cacheWrite;
  if (input + output + cacheRead + cacheWrite + lastTurnPromptTokens === 0) return false;
  // Ensure the row exists without letting a stale event resurrect another generation.
  db.prepare(
    `INSERT INTO session_index (sessionKey, sessionId, agentId, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(sessionKey) DO UPDATE SET
       agentId   = COALESCE(session_index.agentId, excluded.agentId),
       deletedAt = NULL
     WHERE session_index.sessionId = excluded.sessionId`,
  ).run(...sqlParams(sessionKey, sessionId, agentId, ts, ts));

  const result = db.prepare(
    `UPDATE session_index SET
       inputTokens = inputTokens + ?,
       outputTokens = outputTokens + ?, -- secret-scan-ok: numeric usage count
       totalTokens = totalTokens + ? + ?,
       lastTurnPromptTokens = CASE WHEN ? > 0 THEN ? ELSE lastTurnPromptTokens END,
       lastTurnInputTokens = CASE WHEN usageSchemaVersion = ${SESSION_USAGE_SCHEMA_VERSION} THEN ? ELSE lastTurnInputTokens END,
       lastTurnOutputTokens = CASE WHEN usageSchemaVersion = ${SESSION_USAGE_SCHEMA_VERSION} THEN ? ELSE lastTurnOutputTokens END,
       lastTurnCacheReadTokens = CASE WHEN usageSchemaVersion = ${SESSION_USAGE_SCHEMA_VERSION} THEN ? ELSE lastTurnCacheReadTokens END,
       lastTurnCacheWriteTokens = CASE WHEN usageSchemaVersion = ${SESSION_USAGE_SCHEMA_VERSION} THEN ? ELSE lastTurnCacheWriteTokens END,
       sinceCompactionInputTokens = CASE WHEN usageSchemaVersion = ${SESSION_USAGE_SCHEMA_VERSION} THEN sinceCompactionInputTokens + ? ELSE sinceCompactionInputTokens END,
       sinceCompactionOutputTokens = CASE WHEN usageSchemaVersion = ${SESSION_USAGE_SCHEMA_VERSION} THEN sinceCompactionOutputTokens + ? ELSE sinceCompactionOutputTokens END,
       sinceCompactionCacheReadTokens = CASE WHEN usageSchemaVersion = ${SESSION_USAGE_SCHEMA_VERSION} THEN sinceCompactionCacheReadTokens + ? ELSE sinceCompactionCacheReadTokens END,
       sinceCompactionCacheWriteTokens = CASE WHEN usageSchemaVersion = ${SESSION_USAGE_SCHEMA_VERSION} THEN sinceCompactionCacheWriteTokens + ? ELSE sinceCompactionCacheWriteTokens END,
       sinceCompactionTurnCount = CASE WHEN usageSchemaVersion = ${SESSION_USAGE_SCHEMA_VERSION} THEN sinceCompactionTurnCount + 1 ELSE sinceCompactionTurnCount END,
       updatedAt = ?
     WHERE sessionKey = ? AND sessionId = ?`,
  ).run(...sqlParams(
    input,
    output,
    input,
    output,
    lastTurnPromptTokens,
    lastTurnPromptTokens,
    lastTurnInput,
    output,
    lastTurnCacheRead,
    lastTurnCacheWrite,
    input,
    output,
    cacheRead,
    cacheWrite,
    ts,
    sessionKey,
    sessionId,
  ));
  return Number(result.changes) > 0;
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

function escapeSessionKeyLikeFragment(fragment: string): string {
  return `%${fragment.replace(/%/g, "\\%").replace(/_/g, "\\_")}%`;
}

function appendSessionKeyVisibilityCondition(
  conditions: string[],
  bindings: unknown[],
  opts?: Pick<
    SessionIndexListOptions,
    "excludeSessionKeyContains" | "allowSessionKeyContains"
  >,
): void {
  const excluded = (opts?.excludeSessionKeyContains ?? [])
    .map((value) => value.trim())
    .filter(Boolean);
  if (excluded.length === 0) return;

  const allowed = (opts?.allowSessionKeyContains ?? [])
    .map((value) => value.trim())
    .filter(Boolean);
  const excludedSql = excluded.map(() => "sessionKey LIKE ? ESCAPE '\\'").join(" OR ");
  const allowedSql = allowed.map(() => "sessionKey LIKE ? ESCAPE '\\'").join(" OR ");
  conditions.push(
    allowedSql ? `(NOT (${excludedSql}) OR (${allowedSql}))` : `NOT (${excludedSql})`,
  );
  bindings.push(
    ...excluded.map(escapeSessionKeyLikeFragment),
    ...allowed.map(escapeSessionKeyLikeFragment),
  );
}

const SESSION_INDEX_KEY_BATCH_SIZE = 400;

function cleanSessionIndexKeys(keys: string[]): string[] {
  return [...new Set(keys.map((key) => key.trim()).filter(Boolean))];
}

function appendExactSessionKeysCondition(
  conditions: string[],
  bindings: unknown[],
  sessionKeys: string[] | undefined,
): void {
  if (sessionKeys === undefined) return;
  const clean = cleanSessionIndexKeys(sessionKeys).slice(0, SESSION_INDEX_KEY_BATCH_SIZE);
  if (clean.length === 0) {
    conditions.push("0 = 1");
    return;
  }
  conditions.push(`sessionKey IN (${clean.map(() => "?").join(",")})`);
  bindings.push(...clean);
}

function appendDeletedStateCondition(
  conditions: string[],
  opts?: Pick<SessionIndexListOptions, "includeDeleted" | "onlyDeleted">,
): void {
  if (opts?.onlyDeleted) {
    conditions.push(
      `(deletedAt IS NOT NULL OR EXISTS (
        SELECT 1 FROM trash_index
         WHERE trash_index.entityType = '${CHAT_TRASH_TYPE}'
           AND trash_index.entityKey = session_index.sessionKey
           AND trash_index.snapshotVersion = 1
           AND json_extract(trash_index.snapshotJson, '$.currentSessionId') = session_index.sessionId
      ))`,
    );
  } else if (!opts?.includeDeleted) {
    conditions.push(
      `deletedAt IS NULL AND NOT EXISTS (
        SELECT 1 FROM trash_index
         WHERE trash_index.entityType = '${CHAT_TRASH_TYPE}'
           AND trash_index.entityKey = session_index.sessionKey
           AND trash_index.snapshotVersion = 1
           AND json_extract(trash_index.snapshotJson, '$.currentSessionId') = session_index.sessionId
      )`,
    );
  }
}

/** List sessions from the index with optional filtering. */
export function sessionIndexList(opts?: SessionIndexListOptions): SessionIndexRow[] {
  const db = getDb();
  const conditions: string[] = [];
  const bindings: unknown[] = [];

  appendDeletedStateCondition(conditions, opts);
  if (opts?.agentId) {
    conditions.push("agentId = ?");
    bindings.push(opts.agentId);
  }
  if (opts?.projectId) {
    conditions.push("projectId = ?");
    bindings.push(opts.projectId);
  }
  appendExactSessionKeysCondition(conditions, bindings, opts?.sessionKeys);
  const excludeAgentIds = (opts?.excludeAgentIds ?? [])
    .map((v) => v.trim())
    .filter(Boolean);
  if (excludeAgentIds.length > 0) {
    const placeholders = excludeAgentIds.map(() => "?").join(",");
    conditions.push(`agentId NOT IN (${placeholders})`);
    bindings.push(...excludeAgentIds);
  }
  appendSessionKeyVisibilityCondition(conditions, bindings, opts);
  if (opts?.isPinned !== undefined) {
    conditions.push("isPinned = ?");
    bindings.push(opts.isPinned ? 1 : 0);
  }
  if (opts?.isArchived !== undefined) {
    conditions.push("isArchived = ?");
    bindings.push(opts.isArchived ? 1 : 0);
  }
  if (opts?.unread !== undefined) {
    conditions.push(opts.unread ? "unreadAgentCount > 0" : "unreadAgentCount = 0");
  }
  if (typeof opts?.minMessages === "number" && opts.minMessages > 0) {
    conditions.push("messageCount >= ?");
    bindings.push(opts.minMessages);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const orderCol = opts?.orderBy === "createdAt" ? "createdAt" : opts?.orderBy === "lastTextAt" ? "lastTextAt" : "updatedAt";
  const orderDir = opts?.order === "asc" ? "ASC" : "DESC";
  const limit = Math.min(Math.max(1, opts?.limit ?? 100), 500);
  const offset = Math.max(0, opts?.offset ?? 0);

  const cols = opts?.micro
    ? MICRO_COLUMNS.join(", ")
    : opts?.slim
      ? SLIM_COLUMNS.join(", ")
      : "*";
  const rows = db.prepare(
    `SELECT ${cols} FROM session_index ${where} ORDER BY ${orderCol} ${orderDir} LIMIT ? OFFSET ?`,
  ).all(...sqlParams(...bindings, limit, offset)) as Record<string, unknown>[];

  return rows.map(rowToSessionIndex);
}

/** Get a single session by key. */
export function sessionIndexGet(sessionKey: string): SessionIndexRow | null {
  const db = getDb();
  const row = db.prepare(
    "SELECT * FROM session_index WHERE sessionKey = ?",
  ).get(...sqlParams(sessionKey)) as Record<string, unknown> | undefined;
  return row ? rowToSessionIndex(row) : null;
}

/** O(1) engagement lookup; never scans the session transcript. */
export function sessionIndexGetLastExternalUserAt(sessionKey: string): string | null {
  if (!sessionKey) return null;
  const row = getDb().prepare(
    "SELECT lastExternalUserAt FROM session_index WHERE sessionKey = ?",
  ).get(...sqlParams(sessionKey)) as { lastExternalUserAt?: unknown } | undefined;
  const value = row?.lastExternalUserAt;
  if (typeof value !== "string" || !value.trim() || !Number.isFinite(Date.parse(value))) {
    return null;
  }
  return value;
}

/** Read only the fields needed by the context/usage RPC and agent tool. */
export function sessionIndexGetUsage(sessionKey: string): SessionIndexUsageRow | null {
  if (!sessionKey) return null;
  const row = getDb().prepare(
    `SELECT
       sessionId,
       inputTokens,
       lastTurnPromptTokens,
       usageSchemaVersion,
       lastTurnInputTokens,
       lastTurnOutputTokens,
       lastTurnCacheReadTokens,
       lastTurnCacheWriteTokens,
       sinceCompactionInputTokens,
       sinceCompactionOutputTokens,
       sinceCompactionCacheReadTokens,
       sinceCompactionCacheWriteTokens,
       sinceCompactionTurnCount
     FROM session_index
     WHERE sessionKey = ?`,
  ).get(...sqlParams(sessionKey)) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    sessionId: row.sessionId != null ? String(row.sessionId) : "",
    inputTokens: normalizeTokenCount(row.inputTokens), // secret-scan-ok -- numeric usage count
    lastTurnPromptTokens: normalizeTokenCount(row.lastTurnPromptTokens), // secret-scan-ok -- numeric usage count
    usageSchemaVersion: normalizeTokenCount(row.usageSchemaVersion),
    lastTurnInputTokens: normalizeTokenCount(row.lastTurnInputTokens), // secret-scan-ok -- numeric usage count
    lastTurnOutputTokens: normalizeTokenCount(row.lastTurnOutputTokens), // secret-scan-ok -- numeric usage count
    lastTurnCacheReadTokens: normalizeTokenCount(row.lastTurnCacheReadTokens), // secret-scan-ok -- numeric usage count
    lastTurnCacheWriteTokens: normalizeTokenCount(row.lastTurnCacheWriteTokens), // secret-scan-ok -- numeric usage count
    sinceCompactionInputTokens: normalizeTokenCount(row.sinceCompactionInputTokens), // secret-scan-ok -- numeric usage count
    sinceCompactionOutputTokens: normalizeTokenCount(row.sinceCompactionOutputTokens), // secret-scan-ok -- numeric usage count
    sinceCompactionCacheReadTokens: normalizeTokenCount(row.sinceCompactionCacheReadTokens), // secret-scan-ok -- numeric usage count
    sinceCompactionCacheWriteTokens: normalizeTokenCount(row.sinceCompactionCacheWriteTokens), // secret-scan-ok -- numeric usage count
    sinceCompactionTurnCount: normalizeTokenCount(row.sinceCompactionTurnCount),
  };
}

/** Return non-empty stored titles keyed by exact session key. */
export function sessionIndexTitlesByKeys(keys: string[]): Record<string, string> {
  const db = getDb();
  const clean = cleanSessionIndexKeys(keys);
  const out: Record<string, string> = {};
  for (let offset = 0; offset < clean.length; offset += SESSION_INDEX_KEY_BATCH_SIZE) {
    const batch = clean.slice(offset, offset + SESSION_INDEX_KEY_BATCH_SIZE);
    const placeholders = batch.map(() => "?").join(",");
    const rows = db.prepare(
      `SELECT sessionKey, title FROM session_index WHERE sessionKey IN (${placeholders})`,
    ).all(...sqlParams(...batch)) as { sessionKey: string; title: string | null }[];
    for (const row of rows) {
      if (typeof row.title === "string" && row.title.trim()) {
        out[row.sessionKey] = row.title;
      }
    }
  }
  return out;
}

/**
 * Fast batch message-count lookup keyed by sessionKey. Returns only the keys
 * that have an index row; callers default missing keys to 0. Selects two
 * columns against the `sessionKey` primary-key index, so it stays O(k) and
 * never touches a transcript -- this backs the session-card count badge, which
 * renders for a small group of keys (a parent + its spawned helpers) and
 * refreshes live. Do NOT route this through `sessionIndexList` slim/micro mode:
 * those projections drop `messageCount`.
 */
export function sessionIndexCountsByKeys(keys: string[]): Record<string, number> {
  const db = getDb();
  const clean = cleanSessionIndexKeys(keys);
  if (clean.length === 0) return {};
  const placeholders = clean.map(() => "?").join(",");
  const rows = db.prepare(
    `SELECT sessionKey, messageCount FROM session_index WHERE sessionKey IN (${placeholders})`,
  ).all(...sqlParams(...clean)) as { sessionKey: string; messageCount: number }[];
  const out: Record<string, number> = {};
  for (const row of rows) out[row.sessionKey] = Number(row.messageCount ?? 0);
  return out;
}

/** Count sessions matching filter. */
export function sessionIndexCount(opts?: Pick<SessionIndexListOptions, "agentId" | "projectId" | "sessionKeys" | "excludeAgentIds" | "excludeSessionKeyContains" | "allowSessionKeyContains" | "isPinned" | "isArchived" | "unread" | "includeDeleted" | "onlyDeleted">): number {
  const db = getDb();
  const conditions: string[] = [];
  const bindings: unknown[] = [];

  appendDeletedStateCondition(conditions, opts);
  if (opts?.agentId) {
    conditions.push("agentId = ?");
    bindings.push(opts.agentId);
  }
  if (opts?.projectId) {
    conditions.push("projectId = ?");
    bindings.push(opts.projectId);
  }
  appendExactSessionKeysCondition(conditions, bindings, opts?.sessionKeys);
  const excludeAgentIds = (opts?.excludeAgentIds ?? [])
    .map((v) => v.trim())
    .filter(Boolean);
  if (excludeAgentIds.length > 0) {
    const placeholders = excludeAgentIds.map(() => "?").join(",");
    conditions.push(`agentId NOT IN (${placeholders})`);
    bindings.push(...excludeAgentIds);
  }
  appendSessionKeyVisibilityCondition(conditions, bindings, opts);
  if (opts?.isPinned !== undefined) {
    conditions.push("isPinned = ?");
    bindings.push(opts.isPinned ? 1 : 0);
  }
  if (opts?.isArchived !== undefined) {
    conditions.push("isArchived = ?");
    bindings.push(opts.isArchived ? 1 : 0);
  }
  if (opts?.unread !== undefined) {
    conditions.push(opts.unread ? "unreadAgentCount > 0" : "unreadAgentCount = 0");
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const row = db.prepare(
    `SELECT COUNT(*) as cnt FROM session_index ${where}`,
  ).get(...sqlParams(...bindings)) as { cnt: number } | undefined;
  return Number(row?.cnt ?? 0);
}

// ---------------------------------------------------------------------------
// Stats
// ---------------------------------------------------------------------------

export type SessionIndexStats = {
  total: number;
  active: number;
  deleted: number;
  pinned: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  byAgent: Record<string, number>;
  oldestAt: string | null;
  newestAt: string | null;
};

export function sessionIndexStats(): SessionIndexStats {
  const db = getDb();
  const total = Number(
    (db.prepare("SELECT COUNT(*) as cnt FROM session_index").get() as any)?.cnt ?? 0,
  );
  const active = Number(
    (db.prepare(`SELECT COUNT(*) as cnt FROM session_index WHERE ${ACTIVE_SESSION_INDEX_WHERE}`).get() as any)?.cnt ?? 0,
  );
  const deleted = total - active;
  const pinned = Number(
    (db.prepare(`SELECT COUNT(*) as cnt FROM session_index WHERE isPinned = 1 AND ${ACTIVE_SESSION_INDEX_WHERE}`).get() as any)?.cnt ?? 0,
  );
  const tokenSums = db.prepare(
    `SELECT COALESCE(SUM(inputTokens), 0) as inp, COALESCE(SUM(outputTokens), 0) as outp, COALESCE(SUM(totalTokens), 0) as tot FROM session_index WHERE ${ACTIVE_SESSION_INDEX_WHERE}`,
  ).get() as { inp: number; outp: number; tot: number } | undefined;

  const oldest = db.prepare(
    `SELECT MIN(createdAt) as v FROM session_index WHERE ${ACTIVE_SESSION_INDEX_WHERE}`,
  ).get() as { v: string | null } | undefined;
  const newest = db.prepare(
    `SELECT MAX(updatedAt) as v FROM session_index WHERE ${ACTIVE_SESSION_INDEX_WHERE}`,
  ).get() as { v: string | null } | undefined;

  const agentRows = db.prepare(
    `SELECT agentId, COUNT(*) as cnt FROM session_index WHERE ${ACTIVE_SESSION_INDEX_WHERE} AND agentId IS NOT NULL GROUP BY agentId ORDER BY cnt DESC`,
  ).all() as Array<{ agentId: string; cnt: number }>;
  const byAgent: Record<string, number> = {};
  for (const row of agentRows) {
    byAgent[row.agentId] = Number(row.cnt);
  }

  return {
    total, active, deleted, pinned,
    totalInputTokens: Number(tokenSums?.inp ?? 0),
    totalOutputTokens: Number(tokenSums?.outp ?? 0),
    totalTokens: Number(tokenSums?.tot ?? 0),
    byAgent, oldestAt: oldest?.v ?? null, newestAt: newest?.v ?? null,
  };
}

// ---------------------------------------------------------------------------
// Windowed usage (token counts grouped by model within a time window)
// ---------------------------------------------------------------------------

export type SessionUsageWindow = {
  model: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  sessionCount: number;
};

export type SessionUsageResult = {
  windowHours: number;
  since: string;
  total: { inputTokens: number; outputTokens: number; totalTokens: number };
  byModel: SessionUsageWindow[];
};

/** Token usage within a sliding time window, grouped by model. */
export function sessionIndexUsage(windowHours = 5): SessionUsageResult {
  const db = getDb();
  const since = new Date(Date.now() - windowHours * 3600_000).toISOString();

  const totals = db.prepare(
    `SELECT COALESCE(SUM(inputTokens), 0) as inp,
            COALESCE(SUM(outputTokens), 0) as outp,
            COALESCE(SUM(totalTokens), 0) as tot
     FROM session_index
     WHERE ${ACTIVE_SESSION_INDEX_WHERE} AND updatedAt >= ?`,
  ).get(since) as { inp: number; outp: number; tot: number } | undefined;

  const rows = db.prepare(
    `SELECT COALESCE(model, 'unknown') as model,
            COALESCE(SUM(inputTokens), 0) as inp,
            COALESCE(SUM(outputTokens), 0) as outp,
            COALESCE(SUM(totalTokens), 0) as tot,
            COUNT(*) as cnt
     FROM session_index
     WHERE ${ACTIVE_SESSION_INDEX_WHERE} AND updatedAt >= ? AND totalTokens > 0
     GROUP BY model
     ORDER BY tot DESC`,
  ).all(since) as Array<{ model: string; inp: number; outp: number; tot: number; cnt: number }>;

  return {
    windowHours,
    since,
    total: {
      inputTokens: Number(totals?.inp ?? 0),
      outputTokens: Number(totals?.outp ?? 0),
      totalTokens: Number(totals?.tot ?? 0),
    },
    byModel: rows.map((r) => ({
      model: r.model,
      inputTokens: Number(r.inp),
      outputTokens: Number(r.outp),
      totalTokens: Number(r.tot),
      sessionCount: Number(r.cnt),
    })),
  };
}

// ---------------------------------------------------------------------------
// Per-provider windowed token sums (topbar usage chips)
// ---------------------------------------------------------------------------

export type ProviderUsageWindow = { hours: number; totalTokens: number; sessionCount: number };

/**
 * Sum session token counts across several rolling time windows, optionally
 * filtered to a provider (case-insensitive substring of `modelProvider`, e.g.
 * "ollama" or "xai"). One indexed SQL query per window over `session_index`,
 * which replaces the old `debug.session.tokenUsage` path that read and
 * JSON-parsed every agent's `sessions.json` on each poll (seconds of
 * event-loop-blocking work; the UI polls it every 30s on every visible tab).
 *
 * Returns the windows in the same order as `windowsHours`, each a flat
 * `{ hours, totalTokens, sessionCount }` so the RPC payload is unchanged.
 */
export function sessionIndexUsageWindows(
  windowsHours: number[],
  providerContains?: string,
): ProviderUsageWindow[] {
  const db = getDb();
  const hoursList = windowsHours.filter((h) => typeof h === "number" && h > 0);
  const needle = providerContains?.trim().toLowerCase();
  const providerClause = needle ? " AND LOWER(modelProvider) LIKE ?" : "";
  const now = Date.now();

  const stmt = db.prepare(
    `SELECT COALESCE(SUM(totalTokens), 0) AS tot, COUNT(*) AS cnt
       FROM session_index
      WHERE ${ACTIVE_SESSION_INDEX_WHERE} AND updatedAt >= ?${providerClause}`,
  );

  return hoursList.map((hours) => {
    const since = new Date(now - hours * 3600_000).toISOString();
    const bindings = needle ? [since, `%${needle}%`] : [since];
    const row = stmt.get(...sqlParams(...bindings)) as { tot: number; cnt: number } | undefined;
    return {
      hours,
      totalTokens: Number(row?.tot ?? 0),
      sessionCount: Number(row?.cnt ?? 0),
    };
  });
}

// ---------------------------------------------------------------------------
// Bulk import (for re-index from sessions.list)
// ---------------------------------------------------------------------------

export type SessionIndexBulkEntry = {
  sessionKey: string;
  sessionId: string;
  agentId?: string;
  title?: string;
  /** Provenance for a seed title on a newly imported row. Existing rows keep
   *  their current title and provenance. */
  titleSource?: "user" | "auto" | "derived" | "system";
  kind?: string;
  model?: string;
  updatedAt?: string;
  firstText?: string;
  lastText?: string;
  messageCount?: number;
};

export type BulkUpsertResult = { processed: number; created: number; updated: number };
export type SessionIndexSessionIdRepairEntry = {
  sessionKey: string;
  sessionId: string;
  agentId?: string;
};
export type SessionIdRepairResult = { processed: number; updated: number; missing: number };

/** Upsert sessions from a bulk import (e.g. from sessions.list). Only inserts missing rows or updates metadata on existing ones. */
export function sessionIndexBulkUpsert(entries: SessionIndexBulkEntry[]): BulkUpsertResult {
  const db = getDb();
  const ts = now();
  let created = 0;
  let updated = 0;

  // Collect existing keys in one query so we can distinguish insert vs update.
  const existingKeys = new Set<string>();
  const allKeys = entries.map((e) => e.sessionKey).filter(Boolean);
  // Query in batches of 500 to avoid SQLite variable limits.
  for (let i = 0; i < allKeys.length; i += 500) {
    const batch = allKeys.slice(i, i + 500);
    const placeholders = batch.map(() => "?").join(",");
    const rows = db.prepare(
      `SELECT sessionKey FROM session_index WHERE sessionKey IN (${placeholders})`,
    ).all(...sqlParams(...batch)) as Array<{ sessionKey: string }>;
    for (const row of rows) existingKeys.add(row.sessionKey);
  }

  const stmt = db.prepare(
    `INSERT INTO session_index (sessionKey, sessionId, agentId, title, titleSource, kind, model, firstText, firstTextAt, lastText, lastTextAt, messageCount, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(sessionKey) DO UPDATE SET
       sessionId    = COALESCE(excluded.sessionId, session_index.sessionId),
       agentId      = COALESCE(excluded.agentId, session_index.agentId),
       -- title is DELIBERATELY NOT updated here. The chat title is owned solely
       -- by the user (manual rename) and the auto-titler, both writing through
       -- session_index.setTitle. A bulk reindex rebuilds index rows from the
       -- session store, which has no notion of the LLM-generated title (it lives
       -- only in session_index), so reindex must never touch the title of an
       -- existing row. New rows still get a seed title via the INSERT above;
       -- rows with no title are titled by the live before_message_write hook.
       kind         = COALESCE(excluded.kind, session_index.kind),
       model        = COALESCE(excluded.model, session_index.model),
       firstText    = COALESCE(session_index.firstText, excluded.firstText),
       firstTextAt  = COALESCE(session_index.firstTextAt, excluded.firstTextAt),
       lastText     = COALESCE(excluded.lastText, session_index.lastText),
       lastTextAt   = COALESCE(excluded.lastTextAt, session_index.lastTextAt),
       messageCount = CASE WHEN excluded.messageCount > session_index.messageCount THEN excluded.messageCount ELSE session_index.messageCount END,
       updatedAt    = CASE WHEN excluded.updatedAt > session_index.updatedAt THEN excluded.updatedAt ELSE session_index.updatedAt END`,
  );

  for (const entry of entries) {
    // Only used for the INSERT (new rows); existing rows never have title
    // touched (see the ON CONFLICT clause above). Bad incoming titles are
    // nulled so a brand-new row starts blank rather than key-shaped.
    const title = isBadTitle(entry.title) ? null : entry.title;
    const createdAt = entry.updatedAt ?? ts;
    stmt.run(...sqlParams(
      entry.sessionKey,
      entry.sessionId,
      entry.agentId || deriveAgentId(entry.sessionKey),
      title,
      title ? (entry.titleSource ?? null) : null,
      entry.kind ?? null,
      entry.model ?? null,
      entry.firstText ?? null,
      entry.firstText ? (entry.updatedAt ?? ts) : null,
      entry.lastText ?? null,
      entry.lastText ? (entry.updatedAt ?? ts) : null,
      entry.messageCount ?? 0,
      createdAt,
      entry.updatedAt ?? ts,
    ));
    if (existingKeys.has(entry.sessionKey)) { updated++; } else { created++; }
  }

  // NOTE: there is deliberately no firstText-derived "fix bad titles" pass here.
  // The index does not author titles. The live before_message_write hook
  // (sessionIndexOnMessage) already derives a metadata/firstText title for any
  // row with a bad/null title on every user message, and titles are otherwise
  // owned by the user (rename) and the auto-titler via session_index.setTitle.
  // A bulk rebuild just rebuilds the cache; it must not invent titles.

  return { processed: created + updated, created, updated };
}

/**
 * Repair only the sessionId field for existing rows. Unlike the normal bulk
 * reindex path, this deliberately preserves updatedAt/lastTextAt so old chats
 * do not jump to the top of recents after a recovery sweep.
 */
export function sessionIndexRepairSessionIds(entries: SessionIndexSessionIdRepairEntry[]): SessionIdRepairResult {
  const db = getDb();
  const stmt = db.prepare(
    `UPDATE session_index
     SET sessionId = ?,
         agentId = COALESCE(?, agentId),
         deletedAt = NULL
     WHERE sessionKey = ?`,
  );

  let updated = 0;
  let missing = 0;
  for (const entry of entries) {
    if (!entry.sessionKey || !entry.sessionId) continue;
    const result = stmt.run(...sqlParams(
      entry.sessionId,
      entry.agentId ?? null,
      entry.sessionKey,
    )) as { changes?: number };
    if (Number(result.changes ?? 0) > 0) updated++;
    else missing++;
  }
  return { processed: updated + missing, updated, missing };
}

// ---------------------------------------------------------------------------
// Reconciliation -- clean proven-absent metadata without hiding recoverable chats
// ---------------------------------------------------------------------------

/**
 * Reconcile session_index rows for one agent against an authoritative runtime
 * key set. Only metadata whose transcript is also proven absent is removed.
 * A transcript without a runtime row is recoverable and remains visible to the
 * repair tooling; probe uncertainty is left untouched. Returns rows removed.
 */
export function sessionIndexReconcile(agentId: string, liveKeys: Set<string>): number {
  const db = getDb();

  // Fetch all active (non-deleted) rows for this agent.
  const rows = db.prepare(
    `SELECT sessionKey FROM session_index
      WHERE agentId = ?
        AND deletedAt IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM trash_index
           WHERE trash_index.entityType = '${CHAT_TRASH_TYPE}'
             AND trash_index.entityKey = session_index.sessionKey
             AND trash_index.snapshotVersion = 1
             AND json_extract(trash_index.snapshotJson, '$.currentSessionId') = session_index.sessionId
        )`,
  ).all(...sqlParams(agentId)) as Array<{ sessionKey: string }>;

  let deleted = 0;
  for (const row of rows) {
    if (
      !liveKeys.has(row.sessionKey)
      && reconcileChatMissingFromRuntime(row.sessionKey) === "removed_absent"
    ) {
      deleted++;
    }
  }
  return deleted;
}

/** Simple text search across title, firstText, lastText. */
export function sessionIndexSearch(query: string, opts?: SessionIndexListOptions): SessionIndexRow[] {
  const db = getDb();
  const conditions: string[] = [];
  const bindings: unknown[] = [];

  const pattern = `%${query.replace(/%/g, "\\%").replace(/_/g, "\\_")}%`;
  conditions.push("(title LIKE ? ESCAPE '\\' OR firstText LIKE ? ESCAPE '\\' OR lastText LIKE ? ESCAPE '\\')");
  bindings.push(pattern, pattern, pattern);

  appendDeletedStateCondition(conditions, opts);
  if (opts?.agentId) {
    conditions.push("agentId = ?");
    bindings.push(opts.agentId);
  }
  if (opts?.projectId) {
    conditions.push("projectId = ?");
    bindings.push(opts.projectId);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const orderCol = opts?.orderBy === "createdAt" ? "createdAt" : opts?.orderBy === "lastTextAt" ? "lastTextAt" : "updatedAt";
  const orderDir = opts?.order === "asc" ? "ASC" : "DESC";
  const limit = Math.min(Math.max(1, opts?.limit ?? 50), 200);
  const offset = Math.max(0, opts?.offset ?? 0);

  const rows = db.prepare(
    `SELECT * FROM session_index ${where} ORDER BY ${orderCol} ${orderDir} LIMIT ? OFFSET ?`,
  ).all(...sqlParams(...bindings, limit, offset)) as Record<string, unknown>[];

  return rows.map(rowToSessionIndex);
}
