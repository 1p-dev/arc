import { PASSTHROUGH_AGENT_ID } from "../agents/policy/system-agents.js";
import { isCanonicalSubagentKey } from "../canon/outside-relay-targets.js";
import { runPlayerOneDbWrite } from "../player-one-db/database.js";
import { sqlParams } from "../player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "../projects/store.js";
import {
  getProject,
  getSessionProjectId,
  getSessionProjectIds,
  setSessionProjectIds as setStoredSessionProjectIds,
} from "../projects/store.js";
import { ENGRAM_AGENT_ID } from "../projects/types.js";
import { isAcpSessionKey, normalizeSessionKey, parseAgentSessionKey } from "../sessions/session-key-utils.js";
import {
  CHAT_KINDS,
  type ChatKind,
  chatKindSqlCase,
  deriveChatKind,
  type HarnessChatMode,
  harnessModeOf,
} from "../sessions/session-kind.js";
import { type SessionRoom, sessionRoomOf } from "../sessions/session-room.js";
import { isUnreadEligibleSession, unreadEligibleSessionSql } from "../sessions/unread-eligibility.js";
import { extractVisibleTextForRole, isSyntheticRuntimePreviewText } from "../sessions/unread-visible-text.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { CHAT_TRASH_TYPE, reconcileChatMissingFromRuntime, trashChatRestore } from "../trash/chat-trash.js";
import { agentScopeCondition } from "./agent-scope.js";
import { containsIgnoringCase } from "./contains-ignoring-case.js";
import { ACTIVE_SESSION_INDEX_WHERE } from "./live-row.js";
import { getChatCatalogDb as getDb } from "./store.js";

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
  /** The chat that spawned this one; null for a lead chat. */
  leadKey: string | null;
  /** Top of this chat's spawn chain; its own key for a root lead. */
  rootKey: string | null;
  /** 0 for a lead chat, 1 for its helpers, and so on. */
  depth: number;
  /** What kind of thing this row is. NOT `kind`, which means something else. */
  chatKind: ChatKind;
  /**
   * How many other sides a chat another instance started holds: one per
   * conversation on its session entry's `participants`. 0 for every other chat.
   * A disposable mirror, written only when those participants change
   * (`a2a/conversation/participants.ts`), never counted on a list call.
   */
  participantCount: number;
  /** Derived from `participantCount` (`sessionRoomOf`), never stored beside it. */
  room: SessionRoom | null;
  /** JSON of the single preview the old pane last had open, or null. No longer
   *  written; read once to convert into the chat's first tab (private-repo/1p/plans/panels/). */
  currentPreview: string | null;
  /** Disposable mirror of the sessions.db title provenance. Null means
   *  unknown or legacy and remains protected from machine replacement. */
  titleSource: string | null;
  /** True once the user has manually set the title (titleSource = 'user').
   *  Kept for compatibility; derived from titleSource. */
  titleSetByUser: boolean;
  /** True once the LLM auto-titler has titled this session (titleSource =
   *  'auto'). Kept for compatibility; derived from titleSource. */
  titleSetByAuto: boolean;
};

export const SESSION_USAGE_SCHEMA_VERSION = 1 as const;

export type ContextProjectionSource = "transcript-path" | "compaction";

/** Narrow point-read used by context/tool usage surfaces. These fields stay
 * out of SessionIndexRow so session list payloads do not grow. */
export type SessionIndexUsageRow = {
  sessionId: string;
  inputTokens: number;
  lastTurnPromptTokens: number;
  contextProjectionSource: ContextProjectionSource | null;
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
  /**
   * Only chats keyed as the dashboard keys them (`main`, `aa:*`, `dashboard:*`, `webchat:*`), so a page of them is not
   * filled by API chats, channels or background sessions. It says nothing about whose a chat is: a caller that needs
   * that checks each row.
   */
  dashboardKeysOnly?: boolean;
  isPinned?: boolean;
  isArchived?: boolean;
  unread?: boolean;
  /**
   * Which side of the helper/lead split to return.
   *
   * A helper chat is one that was spawned by another chat, which the projected
   * `depth` column makes structural: `depth = 0` is a lead chat, `depth > 0` a
   * helper. "exclude" is the sidebar's default view and the reason the column
   * exists; "include" is the unfiltered store.
   *
   * This is NOT the same axis as the key-fragment hides beside it. A
   * passthrough or flowdown row is infrastructure with no spawner, so it is not
   * a helper, and folding the two together would drag infrastructure chats into
   * the Helpers view.
   */
  helpers?: "exclude" | "only" | "include";
  /**
   * Which kinds to return. Defaults to every kind, so a caller that does not
   * ask is unfiltered.
   *
   * This is the axis the sidebar's cog actually sends: Lead is
   * `kinds: ["chat"]`, Helpers is `kinds: ["helper"]`, Scheduled runs is
   * `["scheduled"]`, and so on. `helpers` remains for callers that think in
   * lead-versus-helper rather than in kinds; the two compose with AND, so
   * sending both narrows to their intersection rather than one silently
   * winning.
   */
  kinds?: ChatKind[];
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
  /** Return only live canonical `agent:<id>:subagent:<id>` helper chats accepted
   *  by `isCanonicalSubagentKey` (excludes operator chats, coding-harness `:acp:`
   *  sessions, scheduled/flow/API/voice chats, non-dispatchable system agents,
   *  and deleted/trashed rows). */
  relayTargetsOnly?: boolean;
  /** Optional case-insensitive substring match against `title` (never message
   *  previews) or `agentId`, composed with `matchAgentIds` when provided. */
  titleQuery?: string;
  /** Agent ids whose resolved display name matched `titleQuery`. */
  matchAgentIds?: string[];
};

const SLIM_COLUMNS = [
  "sessionKey",
  "sessionId",
  "agentId",
  "projectId",
  "title",
  "isPinned",
  "unread",
  "unreadAgentCount",
  "pinLabel",
  "kind",
  "model",
  "lastText",
  "lastTextAt",
  "updatedAt",
  "createdAt",
  "leadKey",
  "rootKey",
  "depth",
  "chatKind",
  "participantCount",
] as const;

// The recent-chats sidebar renders only the title (sessionTitle uses
// title/pinLabel/key -- never the preview) plus the pin marker, and groups by
// lastTextAt/updatedAt. So it needs none of lastText/model/createdAt/sessionId.
export const MICRO_COLUMNS = [
  "sessionKey",
  "agentId",
  "projectId",
  "title",
  "isPinned",
  "unread",
  "unreadAgentCount",
  "pinLabel",
  "kind",
  "lastTextAt",
  "updatedAt",
  // The sidebar filters leads from helpers and renders the team slide-open off
  // these, so they travel even in the tightest payload. Three small columns.
  "leadKey",
  "rootKey",
  "depth",
  "chatKind",
  // The room marker's one input (`sessionRoomOf`); a small integer, dropped
  // from the wire when it is 0 like every other empty field here.
  "participantCount",
] as const;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function now(): string {
  return new Date().toISOString();
}

function normalizeTokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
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
function isSyntheticRuntimeText(text: string): boolean {
  return isSyntheticRuntimePreviewText(text);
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
  if (!title) {
    return true;
  }
  const t = title.trim();
  if (!t || t === "..." || t === "\u2026") {
    return true;
  }
  // Voice placeholder: replaceable once the caller actually says something
  if (t === VOICE_PLACEHOLDER_TITLE) {
    return true;
  }
  // Machine run-class labels (heartbeat, cron) that leaked in via origin.label
  if (SYSTEM_ORIGIN_LABELS.has(t.toLowerCase())) {
    return true;
  }
  // Raw session keys like "telegram:123", "agent:foo:bar", "direct:abc". The
  // prefix is restricted to known channel/structural key prefixes so legitimate
  // technical titles a user might set ("nginx:latest", "redis:pool", "bug:fix")
  // are NOT mistaken for raw keys and wiped on reindex.
  if (RAW_SESSION_KEY_RE.test(t)) {
    return true;
  }
  // Bare numeric IDs (e.g. Telegram chat IDs used as keys)
  if (/^\d+$/.test(t)) {
    return true;
  }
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
  if (sessionKey.includes(":voice:")) {
    return VOICE_PLACEHOLDER_TITLE;
  }

  // Bare numeric ID
  if (/^\d+$/.test(sessionKey)) {
    return `Chat: ${sessionKey}`;
  }

  const colonIdx = sessionKey.indexOf(":");
  if (colonIdx < 0) {
    return sessionKey;
  }

  const prefix = sessionKey.slice(0, colonIdx).toLowerCase();
  const rest = sessionKey.slice(colonIdx + 1);

  // Agent keys are handled by deriveAgentId; don't humanise
  if (prefix === "agent" || prefix === "aa") {
    return sessionKey;
  }

  const label = CHANNEL_LABELS[prefix];
  if (!label) {
    return sessionKey;
  }

  // Humanise the remainder: replace hyphens/underscores with spaces, title-case
  const humanised = rest
    .replace(/[-_]+/g, " ")
    .replace(/\b[a-z]/g, (c) => c.toUpperCase())
    .trim();

  return `${label}: ${humanised}`;
}

/**
 * Try to extract a human-readable title from the inbound metadata JSON block
 * that Player One prepends to channel messages (e.g. group_subject, conversation_label).
 */
function extractTitleFromMetadata(text: string): string | null {
  // The metadata block looks like:
  //   Conversation info (untrusted metadata):
  //   ```json
  //   { "conversation_label": "Example Group id:-1000000001", "group_subject": "Example Group", ... }
  //   ```
  const jsonMatch = text.match(/```json\s*\n([\s\S]*?)```/);
  if (!jsonMatch) {
    return null;
  }
  try {
    const meta = JSON.parse(jsonMatch[1]);
    const candidate = meta.group_subject?.trim() || meta.conversation_label?.trim() || null;
    if (candidate && !isBadTitle(candidate)) {
      return candidate.slice(0, 200);
    }
  } catch {
    // Not valid JSON; ignore.
  }
  return null;
}

/** Strip the `[Tue 2026-03-31 17:22 UTC]` timestamp prefix that Player One
 *  prepends to inbound messages (channels, UI with clock injection, etc.). */
const LEADING_TIMESTAMP_RE = /^\[[A-Za-z]{3} \d{4}-\d{2}-\d{2} \d{2}:\d{2}[^\]]*\]\s*/;

/** Derive a short display title from raw text (first meaningful line, capped). */
export function deriveTitleFromText(text: string): string | null {
  // Runtime directives are never title material, however they are phrased.
  if (isSyntheticRuntimeText(text)) {
    return null;
  }
  // The manifest is transport. It is also the FIRST line of an attachment-only
  // message, so without this it becomes the title, and the 200-char cap below
  // then severs its closing tag -- which is why every reader's own strip
  // stopped matching it and the raw JSON reached the sidebar. An
  // attachment-only message yields nothing here on purpose: the caller falls
  // back to the preview, which names the attachment.
  const line = stripAttachmentManifest(text)
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!line) {
    return null;
  }
  // Strip leading bracketed tags (e.g. "[handoff]", "[[e:page-event]]",
  // "[Tue 2026-...]"), markdown noise. `\[+...\]+` consumes double-bracket
  // markers whole -- the old single-bracket pattern left a stray "] " behind.
  const cleaned = line
    .replace(LEADING_TIMESTAMP_RE, "")
    .replace(/^(?:\[+[^[\]]*\]+\s*:?\s*)+/, "")
    .replace(/^(?:[#>*-]+\s*)+/, "")
    .trim();
  // A synthetic marker can sit behind a transport wrapper, for example:
  // `[Team Chat Message]: [[oc:worker-task-init]] { ... }`. Re-check after
  // removing the wrapper so its JSON payload never becomes the title.
  if (!cleaned || isSyntheticRuntimeText(cleaned) || isBadTitle(cleaned)) {
    return null;
  }
  return cleaned.slice(0, 200);
}

/** Derive agentId from a session key. Keys follow "agent:<agentId>:<name>" format. */
function deriveAgentId(sessionKey: string): string {
  const parts = sessionKey.split(":");
  if (parts.length >= 2 && parts[0] === "agent") {
    return parts[1];
  }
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

/** Title shown for a message that is nothing but its attachments. */
const ATTACHMENT_ONLY_TITLE = "Attached file";
const ATTACHMENT_MANIFEST_RE = /<chat-attachments>[\s\S]*?<\/chat-attachments>/g;
/** An opener with no closing tag, which is what truncation leaves behind. */
const ATTACHMENT_MANIFEST_OPENER_RE = /<chat-attachments>[\s\S]*$/;

/**
 * Remove every attachment manifest from message text, whole or truncated.
 *
 * Shared by the title and the preview so the two cannot drift apart again:
 * they did, and the result was a sidebar row reading "Attached file" under a
 * title of raw JSON.
 */
function stripAttachmentManifest(text: string): string {
  return text.replace(ATTACHMENT_MANIFEST_RE, " ").replace(ATTACHMENT_MANIFEST_OPENER_RE, " ");
}

/**
 * Strip the `<chat-attachments>` manifest before a title is derived from
 * message text.
 *
 * The manifest is transport, not something anybody wants to read in a sidebar.
 * Left in, it became the title itself, and because the title is truncated the
 * closing tag was cut off too, so the reader's own strip could no longer match
 * it: a chat listed as `<chat-attachments>[{"workspaceId":"8b3...`.
 *
 * Sending an image with no words is now the ordinary case, since attachments
 * travel as references, so an attachment-only message needs a name of its own
 * rather than an empty one.
 */
export function titleTextFromMessage(text: string): string {
  const stripped = stripAttachmentManifest(text).trim();
  if (stripped) {
    return stripped;
  }
  return text.includes("<chat-attachments>") ? ATTACHMENT_ONLY_TITLE : "";
}

function rowToSessionIndex(row: Record<string, unknown>): SessionIndexRow {
  const unreadAgentCount = Math.max(0, Number(row.unreadAgentCount ?? 0));
  const participantCount = Math.max(0, Math.trunc(Number(row.participantCount ?? 0)) || 0);
  return {
    sessionKey: textFromUnknown(row.sessionKey ?? ""),
    sessionId: row.sessionId != null ? textFromUnknown(row.sessionId) : "",
    agentId: row.agentId != null ? textFromUnknown(row.agentId) : "main",
    projectId: row.projectId != null ? textFromUnknown(row.projectId) : DEFAULT_PROJECT_ID,
    title: row.title != null ? textFromUnknown(row.title) : null,
    isPinned: row.isPinned === 1 || row.isPinned === true,
    isArchived: row.isArchived === 1 || row.isArchived === true,
    unread: unreadAgentCount > 0 || row.unread === 1 || row.unread === true,
    unreadAgentCount,
    pinLabel: row.pinLabel != null ? textFromUnknown(row.pinLabel) : null,
    kind: row.kind != null ? textFromUnknown(row.kind) : null,
    model: row.model != null ? textFromUnknown(row.model) : null,
    modelProvider: row.modelProvider != null ? textFromUnknown(row.modelProvider) : null,
    messageCount: Number(row.messageCount ?? 0),
    durationMs: row.durationMs != null ? Number(row.durationMs) : null,
    firstText: row.firstText != null ? textFromUnknown(row.firstText) : null,
    lastText: row.lastText != null ? textFromUnknown(row.lastText) : null,
    firstTextAt: row.firstTextAt != null ? textFromUnknown(row.firstTextAt) : null,
    lastTextAt: row.lastTextAt != null ? textFromUnknown(row.lastTextAt) : null,
    inputTokens: Number(row.inputTokens ?? 0),
    outputTokens: Number(row.outputTokens ?? 0),
    totalTokens: Number(row.totalTokens ?? 0),
    lastTurnPromptTokens: Number(row.lastTurnPromptTokens ?? 0),
    createdAt: textFromUnknown(row.createdAt ?? ""),
    updatedAt: textFromUnknown(row.updatedAt ?? ""),
    deletedAt: row.deletedAt != null ? textFromUnknown(row.deletedAt) : null,
    leadKey: row.leadKey != null ? textFromUnknown(row.leadKey) : null,
    rootKey: row.rootKey != null ? textFromUnknown(row.rootKey) : null,
    depth: Math.max(0, Number(row.depth ?? 0)),
    chatKind: (CHAT_KINDS as readonly string[]).includes(String(row.chatKind)) ? (row.chatKind as ChatKind) : "chat",
    participantCount,
    room: sessionRoomOf(participantCount),
    handoffFromSessionKey: row.handoffFromSessionKey != null ? textFromUnknown(row.handoffFromSessionKey) : null,
    handoffFromAgentId: row.handoffFromAgentId != null ? textFromUnknown(row.handoffFromAgentId) : null,
    currentPreview: row.currentPreview != null ? textFromUnknown(row.currentPreview) : null,
    titleSource: row.titleSource != null ? textFromUnknown(row.titleSource) : null,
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
  playerOneSessionVersion?: number;
  /**
   * Helper-chat lineage, projected from the authoritative session row.
   *
   * Supplied by the `session_start` hook, which has already point-read that row
   * for its own reasons, so the projection costs no extra read on a turn path.
   * Omitted by callers that do not hold the row (chat.appendMessage creating a
   * provisional row): the insert then leaves the columns alone rather than
   * guessing, and the first call that does carry lineage fills them.
   */
  lineage?: { leadKey: string | null; rootKey: string; depth: number };
  /**
   * How a coding-harness chat was started, from the same session row the
   * lineage comes from (`acp.mode`). Absent leaves the column alone; the
   * chat's kind reads it (sessions/session-kind.ts).
   */
  harnessMode?: HarnessChatMode | null;
}): string | null {
  const db = getDb();
  const ts = now();
  const agentId = params.agentId || deriveAgentId(params.sessionKey);
  const usageSchemaVersion =
    params.playerOneSessionVersion === SESSION_USAGE_SCHEMA_VERSION ? SESSION_USAGE_SCHEMA_VERSION : 0;
  const resetUsageSegmentSql =
    `session_index.sessionId <> excluded.sessionId OR ` +
    `(session_index.usageSchemaVersion <> ${SESSION_USAGE_SCHEMA_VERSION} ` +
    `AND excluded.usageSchemaVersion = ${SESSION_USAGE_SCHEMA_VERSION})`;

  // Offer a humanised title for channel sessions (e.g. "Telegram: 555000123")
  // so the authority hook can save it before the first user message arrives.
  const humanised = humaniseSessionKey(params.sessionKey);
  const initialTitle = humanised !== params.sessionKey ? humanised : null;

  // Title ownership now lives in sessions.db. Return the humanised candidate
  // to the hook, while this helper maintains only the disposable index row.
  // chat.appendMessage also calls this helper for an existing generation.
  // Preserve its usage segment unless the session id changes; an explicit v1
  // may only promote a same-generation provisional row that missed session_start.
  // `rootKey IS NOT NULL` is the signal that the caller supplied lineage: a
  // real root is never null (a root lead chat roots at its own key), so the
  // three columns move together and a caller without the row cannot half-write
  // them. Lineage never changes for a session, so this fills and never clears.
  db.prepare(
    `INSERT INTO session_index
       (sessionKey, sessionId, agentId, usageSchemaVersion, leadKey, rootKey, depth, chatKind, harnessMode, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(sessionKey) DO UPDATE SET
       sessionId = excluded.sessionId,
       agentId   = excluded.agentId,
       leadKey   = CASE WHEN excluded.rootKey IS NOT NULL THEN excluded.leadKey ELSE session_index.leadKey END,
       rootKey   = CASE WHEN excluded.rootKey IS NOT NULL THEN excluded.rootKey ELSE session_index.rootKey END,
       depth     = CASE WHEN excluded.rootKey IS NOT NULL THEN excluded.depth ELSE session_index.depth END,
       -- Always recomputed, but from the depth the row ends up with: a caller
       -- without lineage knows no depth, and classifying from its 0 turned
       -- every helper back into a chat on its next session_start.
       harnessMode = COALESCE(excluded.harnessMode, session_index.harnessMode),
       chatKind  = ${chatKindSqlCase("excluded.sessionKey", "CASE WHEN excluded.rootKey IS NOT NULL THEN excluded.depth ELSE session_index.depth END", "COALESCE(excluded.harnessMode, session_index.harnessMode)")},
       lastTurnPromptTokens = CASE WHEN ${resetUsageSegmentSql} THEN 0 ELSE session_index.lastTurnPromptTokens END,
       contextProjectionSource = CASE WHEN ${resetUsageSegmentSql} THEN NULL ELSE session_index.contextProjectionSource END,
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
  ).run(
    ...sqlParams(
      params.sessionKey,
      params.sessionId,
      agentId,
      usageSchemaVersion,
      params.lineage?.leadKey ?? null,
      params.lineage?.rootKey ?? null,
      params.lineage?.depth ?? 0,
      deriveChatKind(params.sessionKey, params.lineage?.depth, params.harnessMode),
      harnessModeOf(params.harnessMode),
      ts,
      ts,
    ),
  );
  return initialTitle;
}

/** What `sessionIndexOnMessage` hands back to the hook that called it. */
export type SessionIndexMessageResult = {
  /** A title derived from user text while the current title is still bad. */
  titleCandidate: string | null;
  /**
   * The row's lineage, from the point read the title decision already makes.
   * The hook puts it on the change event it publishes, which is how the UI
   * tells a helper that has just been spawned for the open chat from every
   * other chat's traffic. Null when this path took no read (an internal
   * entry) or the row carries no lineage.
   */
  leadKey: string | null;
  rootKey: string | null;
};

const NO_MESSAGE_RESULT: SessionIndexMessageResult = { titleCandidate: null, leadKey: null, rootKey: null };

/** Called on before_message_write -- updates first/last text and timestamps. */
export function sessionIndexOnMessage(params: {
  sessionKey: string;
  text: string;
  role?: string;
  agentId?: string;
  /** True for internal bookkeeping messages (`internal_system` provenance,
   *  e.g. runtime system entries) that are not conversation content. */
  internal?: boolean;
  /** Read-state decision for one visible assistant item. Undefined preserves
   *  the current state; true increments the unattended-item count; false
   *  keeps a thread with an active webchat viewer read and resets the count. */
  unread?: boolean;
  /** True when an assistant turn has a visible surface without prose (for
   *  example a `ui_show` card with empty or notes-only text): updates unread
   *  and messageCount without overwriting `firstText` / `lastText`. */
  unreadWithoutPreview?: boolean;
}): SessionIndexMessageResult {
  const { sessionKey, text } = params;
  const allowUnreadWithoutPreview =
    !params.internal && params.unreadWithoutPreview === true && params.unread !== undefined;
  if (!sessionKey || (!text.trim() && !allowUnreadWithoutPreview)) {
    return NO_MESSAGE_RESULT;
  }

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

  // Runtime directives ([[oc:voice-warmup]], [[oc:task-event]], ...),
  // internal system entries, silent tokens (NO_REPLY, SENTRY_OK, ...), and
  // text that collapses to empty after stripping hidden markers are not
  // visible conversation: bump the counters but leave firstText/lastText/title
  // and unread state untouched, however many messages later real text arrives.
  // An explicit `unreadWithoutPreview` assistant item (such as a `ui_show`
  // card with no prose) still updates unread state without touching previews.
  const visibleText = params.internal ? "" : extractVisibleTextForRole(text, params.role);
  if (params.internal || !visibleText) {
    if (allowUnreadWithoutPreview) {
      const existing = db
        .prepare("SELECT leadKey, rootKey, depth, chatKind FROM session_index WHERE sessionKey = ?")
        .get(...sqlParams(sessionKey)) as
        | { leadKey: unknown; rootKey: unknown; depth: number | null; chatKind: string | null }
        | undefined;
      const existingLeadKey = existing?.leadKey != null ? textFromUnknown(existing.leadKey) : null;
      const unreadEligible = isUnreadEligibleSession({
        sessionKey,
        depth: existing?.depth ?? 0,
        leadKey: existingLeadKey,
        chatKind: existing?.chatKind ?? null,
      });
      const effectiveUnread = params.unread === true && !unreadEligible ? undefined : params.unread;
      const unread = effectiveUnread === undefined ? null : effectiveUnread ? 1 : 0;
      db.prepare(
        `UPDATE session_index SET
           messageCount = messageCount + 1,
           unread       = COALESCE(?, unread),
           unreadAgentCount = CASE ?
             WHEN 1 THEN unreadAgentCount + 1
             WHEN 0 THEN 0
             ELSE unreadAgentCount END,
           updatedAt    = ?
         WHERE sessionKey = ?`,
      ).run(...sqlParams(unread, unread, ts, sessionKey));
      return {
        titleCandidate: null,
        leadKey: existingLeadKey,
        rootKey: existing?.rootKey != null ? textFromUnknown(existing.rootKey) : null,
      };
    }
    db.prepare(`UPDATE session_index SET messageCount = messageCount + 1, updatedAt = ? WHERE sessionKey = ?`).run(
      ...sqlParams(ts, sessionKey),
    );
    return NO_MESSAGE_RESULT;
  }

  // Derive from the visible readable part only. The attachment manifest is
  // transport and must never surface as a chat's name.
  const snippet = takeLines(titleTextFromMessage(visibleText), 4);

  // Lineage and unread eligibility ride the read the title decision already
  // makes, so neither the change event nor the worker-session guard adds a
  // second statement on this path.
  const existing = db
    .prepare(
      "SELECT firstText, title, titleSource, leadKey, rootKey, depth, chatKind FROM session_index WHERE sessionKey = ?",
    )
    .get(...sqlParams(sessionKey)) as
    | {
        firstText: string | null;
        title: string | null;
        titleSource: string | null;
        leadKey: unknown;
        rootKey: unknown;
        depth: number | null;
        chatKind: string | null;
      }
    | undefined;

  const isFirst = !existing?.firstText;
  const existingLeadKey = existing?.leadKey != null ? textFromUnknown(existing.leadKey) : null;
  const unreadEligible = isUnreadEligibleSession({
    sessionKey,
    depth: existing?.depth ?? 0,
    leadKey: existingLeadKey,
    chatKind: existing?.chatKind ?? null,
  });
  // Worker and non-chat sessions (helpers, ACP harnesses, subagents, A2A,
  // scheduled, flow, API) never become unread so neither the phone badge nor
  // the app's unread count inflates from background work.
  const effectiveUnread = params.unread === true && !unreadEligible ? undefined : params.unread;
  const unread = effectiveUnread === undefined ? null : effectiveUnread ? 1 : 0;

  // Derive a title from user text while the current title is still bad (null,
  // a raw key, or a placeholder like "Voice call"). Not just on the first
  // message: a voice session's first real utterance arrives several skipped
  // synthetic messages in. Good titles (auto-title, manual rename, channel
  // metadata) are never bad, so they are never overwritten here. A user-owned
  // title is never replaced even if it trips isBadTitle (e.g. a numeric name).
  // Prefer metadata (group_subject / conversation_label) over first-line text.
  const titleCandidate =
    params.role === "user" && existing?.titleSource !== "user" && isBadTitle(existing?.title)
      ? extractTitleFromMetadata(text) || deriveTitleFromText(text)
      : null;

  // The candidate is returned to the hook for a provenance-guarded sessions.db
  // write. This helper updates only message metadata in the disposable cache.
  if (isFirst) {
    // First real message for this index row: set firstText and firstTextAt.
    db.prepare(
      `UPDATE session_index SET
         firstText   = ?,
         firstTextAt = ?,
         lastText    = ?,
         lastTextAt  = ?,
         agentId     = ?,
         messageCount = messageCount + 1,
         unread      = COALESCE(?, unread),
         unreadAgentCount = CASE ?
           WHEN 1 THEN unreadAgentCount + 1
           WHEN 0 THEN 0
           ELSE unreadAgentCount END,
         updatedAt   = ?
       WHERE sessionKey = ?`,
    ).run(...sqlParams(snippet, ts, snippet, ts, agentId, unread, unread, ts, sessionKey));
  } else {
    // Subsequent messages update the preview; titleCandidate is returned below.
    db.prepare(
      `UPDATE session_index SET
         lastText     = ?,
         lastTextAt   = ?,
         messageCount = messageCount + 1,
         unread       = COALESCE(?, unread),
         unreadAgentCount = CASE ?
           WHEN 1 THEN unreadAgentCount + 1
           WHEN 0 THEN 0
           ELSE unreadAgentCount END,
         updatedAt    = ?
       WHERE sessionKey = ?`,
    ).run(...sqlParams(snippet, ts, unread, unread, ts, sessionKey));
  }
  return {
    titleCandidate,
    leadKey: existingLeadKey,
    rootKey: existing?.rootKey != null ? textFromUnknown(existing.rootKey) : null,
  };
}

/** Mark one session read without changing its activity timestamp or ordering. */
export function sessionIndexMarkRead(sessionKey: string): boolean {
  if (!sessionKey) {
    return false;
  }
  const result = getDb()
    .prepare(
      `UPDATE session_index
     SET unread = 0, unreadAgentCount = 0
     WHERE sessionKey = ? AND (unread = 1 OR unreadAgentCount > 0)`,
    )
    .run(...sqlParams(sessionKey));
  return result.changes > 0;
}

/** Mark every unread session in one scope read. The scope mirrors the sidebar's
 * own: a project (omitted = every project), optionally narrowed to one agent,
 * and to the chat kinds the sidebar's filter is showing (omitted = every kind,
 * which is what the All option sends). Trashed and archived chats are left
 * alone so the number the operator confirms is the number they can actually
 * see. `dryRun` answers "how many would this clear" for that confirmation
 * without writing. */
export function sessionIndexMarkAllRead(opts?: {
  projectId?: string;
  agentId?: string;
  kinds?: readonly ChatKind[];
  participatedByOperatorId?: string;
  dryRun?: boolean;
}): {
  count: number;
  sessionKeys: string[];
} {
  const conditions: string[] = ["(unread = 1 OR unreadAgentCount > 0)", "isArchived = 0", ACTIVE_SESSION_INDEX_WHERE];
  const bindings: unknown[] = [];
  if (opts?.projectId) {
    conditions.push("projectId = ?");
    bindings.push(opts.projectId);
  }
  const kinds = (opts?.kinds ?? []).filter((kind) => (CHAT_KINDS as readonly string[]).includes(kind));
  appendAgentScopeCondition(conditions, bindings, opts?.agentId, kinds);
  if (kinds.length > 0) {
    conditions.push(`chatKind IN (${kinds.map(() => "?").join(", ")})`);
    bindings.push(...kinds);
  }
  if (opts?.participatedByOperatorId?.trim()) {
    conditions.push(
      "EXISTS (SELECT 1 FROM session_operator_last p WHERE p.operator_id = ? AND p.session_key = session_index.sessionKey)",
    );
    bindings.push(opts.participatedByOperatorId.trim());
  }
  const where = conditions.join(" AND ");
  const rows = getDb()
    .prepare(`SELECT sessionKey FROM session_index WHERE ${where}`)
    .all(...sqlParams(...bindings)) as Array<{ sessionKey: string }>;
  const sessionKeys = rows.map((row) => row.sessionKey);
  if (opts?.dryRun) {
    return { count: sessionKeys.length, sessionKeys: [] };
  }
  if (sessionKeys.length === 0) {
    return { count: 0, sessionKeys: [] };
  }
  getDb()
    .prepare(`UPDATE session_index SET unread = 0, unreadAgentCount = 0 WHERE ${where}`)
    .run(...sqlParams(...bindings));
  return { count: sessionKeys.length, sessionKeys };
}

/** Called on session_end -- updates duration and final message count. */
export function sessionIndexOnEnd(params: { sessionKey: string; messageCount?: number; durationMs?: number }): void {
  if (!params.sessionKey) {
    return;
  }
  const db = getDb();
  const ts = now();
  db.prepare(
    `UPDATE session_index SET
       messageCount = COALESCE(?, session_index.messageCount),
       durationMs   = COALESCE(?, session_index.durationMs),
       updatedAt    = ?
     WHERE sessionKey = ?`,
  ).run(...sqlParams(params.messageCount ?? null, params.durationMs ?? null, ts, params.sessionKey));
}

/** Register the copied conversation content of a newly-created fork. */
export function sessionIndexOnFork(params: { sessionKey: string; messageCount: number }): void {
  if (!params.sessionKey) {
    return;
  }
  const db = getDb();
  const ts = now();
  const messageCount = Number.isFinite(params.messageCount) ? Math.max(0, Math.floor(params.messageCount)) : 0;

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
export function sessionIndexSetPinned(sessionKey: string, isPinned: boolean, label?: string): void {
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

  db.prepare(`UPDATE session_index SET isPinned = ?, pinLabel = ? WHERE sessionKey = ?`).run(
    ...sqlParams(isPinned ? 1 : 0, label ?? null, sessionKey),
  );
}

/** Hide or restore chats in sidebar queries without changing their transcripts. */
export function sessionIndexSetArchivedMany(sessionKeyValues: string[], isArchived: boolean): string[] {
  const sessionKeys = [...new Set(sessionKeyValues.map((value) => value.trim()).filter(Boolean))];
  if (sessionKeys.length === 0) {
    throw new Error("session_keys_required");
  }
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
      upsert.run(...sqlParams(sessionKey, deriveAgentId(sessionKey), ts, ts, isArchived ? 1 : 0));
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

/**
 * These chats and every chat in their teams: the lead and every helper chat
 * under the same root, at any depth. The requested chats come first.
 *
 * A team moves together (operator, 2026-09-23: "when moving a chat to a project
 * all the helper chats and the lead chat should move together"), so the move
 * path assigns this set rather than the keys it was given. Before that a
 * helper could sit in another project than its lead -- a helper spawned before
 * its lead moved kept the old project, and a helper could be moved on its own
 * -- and nothing depended on it; it was a way for a team to come apart.
 *
 * No scan: one point read per requested chat for its root, then one range read
 * per distinct root on idx_session_index_root_depth_recency. A root stamped
 * before lineage existed carries `rootKey` NULL while its helpers point at it,
 * so the root joins by its own key, as in `readSessionTeamTree`. A chat with no
 * lineage roots at itself and answers only itself. Trashed rows stay where they
 * are: a restore stamps the project the trash row recorded.
 *
 * Engram chats are pinned to the default project, so one found in a team stays
 * behind rather than refusing the whole move; asking for one by key still
 * refuses, as it always has.
 */
export function sessionIndexTeamKeys(sessionKeyValues: string[]): string[] {
  const requested = [...new Set(sessionKeyValues.map((value) => value.trim()).filter(Boolean))];
  if (requested.length === 0) {
    return [];
  }
  const db = getDb();
  const rootOf = db.prepare("SELECT rootKey FROM session_index WHERE sessionKey = ?");
  // Live rows only, as the comment above says: a chat in the Trash keeps its
  // lineage columns, and a team move used to re-file it with the team.
  const liveRow = db.prepare(
    `SELECT 1 AS present FROM session_index WHERE sessionKey = ? AND ${ACTIVE_SESSION_INDEX_WHERE}`,
  );
  const members = db.prepare(
    `SELECT sessionKey FROM session_index
      WHERE rootKey = ? AND ${ACTIVE_SESSION_INDEX_WHERE}
      ORDER BY depth, sessionKey`,
  );
  const roots = new Set<string>();
  for (const sessionKey of requested) {
    const row = rootOf.get(...sqlParams(sessionKey)) as { rootKey?: unknown } | undefined;
    const rootKey = typeof row?.rootKey === "string" ? row.rootKey.trim() : "";
    roots.add(rootKey || sessionKey);
  }
  const keys = new Set(requested);
  const addMember = (sessionKey: string) => {
    if (deriveAgentId(sessionKey) !== ENGRAM_AGENT_ID) {
      keys.add(sessionKey);
    }
  };
  for (const rootKey of roots) {
    if (liveRow.get(...sqlParams(rootKey))) {
      addMember(rootKey);
    }
    for (const row of members.all(...sqlParams(rootKey)) as Array<{ sessionKey: string }>) {
      addMember(row.sessionKey);
    }
  }
  return [...keys];
}

export function sessionIndexSetProjectIds(
  sessionKeyValues: string[],
  projectIdValue: string,
  options?: {
    /** Move each chat's whole team with it (`sessionIndexTeamKeys`). The move
     *  path sets this; stamping a new or restored chat does not. */
    withTeams?: boolean;
  },
): SessionProjectAssignment[] {
  const requestedKeys = [...new Set(sessionKeyValues.map((value) => value.trim()).filter(Boolean))];
  const projectId = projectIdValue.trim();
  if (requestedKeys.length === 0) {
    throw new Error("session_keys_required");
  }
  if (!projectId) {
    throw new Error("project_id_required");
  }
  if (!getProject(projectId)) {
    throw new Error("project_not_found");
  }
  // Read inside the same write-slot turn as the writes below, so a retry after
  // a lost lock race recomputes the team rather than reusing a stale one.
  const sessionKeys = options?.withTeams ? sessionIndexTeamKeys(requestedKeys) : requestedKeys;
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
  const updateTrashProject = db.prepare("UPDATE trash_index SET projectId = ? WHERE entityType = ? AND entityKey = ?");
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

/**
 * The same assignment, waiting out a competing writer on the event loop's
 * terms rather than inside SQLite's blocking `busy_timeout`.
 *
 * `session_index.setProject` is the RPC the 0.3.193 shakedown log attributes
 * two of its longest event-loop blocks to directly -- 4607 ms and 7454 ms of
 * response time, each exactly spanning a `[event-loop] blocked` warning, on a
 * handler that does no work of its own worth milliseconds. The time was spent
 * in the pragma's sleep-retry loop with the process stopped around it. Every
 * caller that can `await` should use this; the synchronous export stays for
 * the ones that cannot.
 *
 * Retry-safe: the body takes the write lock with `BEGIN IMMEDIATE` and rolls
 * both stores back on failure, so an attempt that loses the race has changed
 * nothing, and the assignment it recomputes is idempotent.
 */
export function sessionIndexSetProjectIdsAsync(
  sessionKeyValues: string[],
  projectIdValue: string,
  options?: { withTeams?: boolean },
): Promise<SessionProjectAssignment[]> {
  return runPlayerOneDbWrite(() => sessionIndexSetProjectIds(sessionKeyValues, projectIdValue, options));
}

export function sessionIndexSetProjectId(sessionKeyValue: string, projectIdValue: string): void {
  const sessionKey = sessionKeyValue.trim();
  if (!sessionKey) {
    throw new Error("session_key_required");
  }
  sessionIndexSetProjectIds([sessionKey], projectIdValue);
}

export function sessionIndexGetProjectId(sessionKeyValue: string): string {
  const sessionKey = sessionKeyValue.trim();
  if (!sessionKey) {
    return DEFAULT_PROJECT_ID;
  }
  return getSessionProjectId(sessionKey);
}

export type SessionProjectMirrorReconcileResult = {
  scanned: number;
  updated: number;
};

/**
 * Repair the orchestration session index from the runtime-owned Project store.
 * Existing index rows only are considered, and `updatedAt` is deliberately
 * untouched so recovery cannot change recent-chat ordering.
 */
export function sessionIndexReconcileProjectMirror(): SessionProjectMirrorReconcileResult {
  const db = getDb();
  const scanned = Number(
    (db.prepare("SELECT count(*) AS n FROM session_index").get() as { n?: number | bigint } | undefined)?.n ?? 0,
  );
  if (scanned === 0) {
    return { scanned: 0, updated: 0 };
  }
  // Triggers on session_projects and session_index keep the mirror in step
  // (schema.ts), so mismatches are rare. Let SQLite find the candidates rather
  // than carrying every row into JS: the rows whose mirror differs from
  // session_projects, and Engram rows not on the Default Project (the
  // authority below ignores an Engram chat's session_projects row). The
  // authoritative read then decides, exactly as before, for those alone.
  const candidates = db
    .prepare(
      `SELECT si.sessionKey, si.projectId
         FROM session_index si
         LEFT JOIN session_projects sp ON sp.session_key = si.sessionKey
        WHERE si.projectId IS NOT COALESCE(sp.project_id, ?)
           OR (lower(trim(si.sessionKey)) LIKE ? AND si.projectId IS NOT ?)`,
    )
    .all(...sqlParams(DEFAULT_PROJECT_ID, `agent:${ENGRAM_AGENT_ID}:%`, DEFAULT_PROJECT_ID)) as Array<{
    sessionKey: string;
    projectId: string;
  }>;
  if (candidates.length === 0) {
    return { scanned, updated: 0 };
  }
  const authoritative = getSessionProjectIds(candidates.map((row) => row.sessionKey));
  const mismatches = candidates.filter(
    (row) => (authoritative.get(row.sessionKey) ?? DEFAULT_PROJECT_ID) !== row.projectId,
  );
  if (mismatches.length === 0) {
    return { scanned, updated: 0 };
  }

  const update = db.prepare(
    `UPDATE session_index
        SET projectId = ?
      WHERE sessionKey = ? AND projectId = ?`,
  );
  const updateTrash = db.prepare("UPDATE trash_index SET projectId = ? WHERE entityType = ? AND entityKey = ?");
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
  return { scanned, updated };
}

export function sessionIndexReassignProject(projectIdValue: string): number {
  const projectId = projectIdValue.trim();
  if (!projectId || projectId === DEFAULT_PROJECT_ID) {
    return 0;
  }
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const updated = Number(
      db.prepare("UPDATE session_index SET projectId = ? WHERE projectId = ?").run(DEFAULT_PROJECT_ID, projectId)
        .changes ?? 0,
    );
    db.prepare("UPDATE trash_index SET projectId = ? WHERE projectId = ?").run(DEFAULT_PROJECT_ID, projectId);
    db.exec("COMMIT");
    return updated;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function sessionIndexProjectMembershipSet(projectIdValue: string): Set<string> {
  const projectId = projectIdValue.trim();
  if (!projectId) {
    throw new Error("project_id_required");
  }
  const rows = getDb()
    .prepare(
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
    )
    .all(projectId) as Array<{ sessionKey: string }>;
  return new Set(rows.map((row) => row.sessionKey));
}

/** Restore a trashed session to the active index. */
export function sessionIndexRestore(sessionKey: string): boolean {
  return trashChatRestore(sessionKey);
}

/** Update model on a session. */
export function sessionIndexSetModel(sessionKey: string, model: string): void {
  const db = getDb();
  db.prepare("UPDATE session_index SET model = ?, updatedAt = ? WHERE sessionKey = ?").run(
    ...sqlParams(model, now(), sessionKey),
  );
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
  if (!sessionKey) {
    return;
  }
  const cleanModel = typeof model === "string" && model.trim() ? model.trim() : null;
  const cleanProvider = typeof provider === "string" && provider.trim() ? provider.trim() : null;
  if (!cleanModel && !cleanProvider) {
    return;
  }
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
  if (!sessionKey) {
    return;
  }
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0) {
    return;
  }
  const db = getDb();
  db.prepare(
    "UPDATE session_index SET lastTurnPromptTokens = ?, contextProjectionSource = 'compaction', updatedAt = ? WHERE sessionKey = ?",
  ).run(...sqlParams(Math.floor(tokens), now(), sessionKey));
}

/** Reset the detailed usage segment after compaction. Legacy rows keep their
 * unsupported counters but still receive a valid post-compaction prompt size. */
export function sessionIndexOnCompaction(sessionKey: string, lastTurnPromptTokens?: number): boolean {
  if (!sessionKey) {
    return false;
  }
  const hasPromptTokens =
    typeof lastTurnPromptTokens === "number" && Number.isFinite(lastTurnPromptTokens) && lastTurnPromptTokens >= 0;
  const promptTokens = hasPromptTokens ? Math.floor(lastTurnPromptTokens) : 0; // secret-scan-ok -- numeric usage count
  const db = getDb();
  const result = hasPromptTokens
    ? db
        .prepare(
          `UPDATE session_index SET
         lastTurnPromptTokens = ?,
         contextProjectionSource = 'compaction',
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
        )
        .run(...sqlParams(promptTokens, now(), sessionKey))
    : db
        .prepare(
          `UPDATE session_index SET
         contextProjectionSource = NULL,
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
        )
        .run(...sqlParams(now(), sessionKey));
  return Number(result.changes) > 0;
}

/**
 * The chat's tabs as stored, for `panels/store.ts`, which owns the JSON shape:
 * the `panels` column, and the `currentPreview` column the single-slot preview
 * pane used to write, read only so a chat's last preview converts into its
 * first tab (private-repo/1p/plans/panels/ B19). `exists` is false when the chat has no row.
 */
export function sessionIndexGetPanelsColumns(sessionKey: string): {
  exists: boolean;
  panels: string | null;
  currentPreview: string | null;
} {
  if (!sessionKey) {
    return { exists: false, panels: null, currentPreview: null };
  }
  const row = getDb()
    .prepare("SELECT panels, currentPreview FROM session_index WHERE sessionKey = ?")
    .get(...sqlParams(sessionKey)) as { panels: unknown; currentPreview: unknown } | undefined;
  if (!row) {
    return { exists: false, panels: null, currentPreview: null };
  }
  return {
    exists: true,
    panels: row.panels != null ? textFromUnknown(row.panels) : null,
    currentPreview: row.currentPreview != null ? textFromUnknown(row.currentPreview) : null,
  };
}

/**
 * Store the chat's tabs (`panels/store.ts` is the only caller). A plain UPDATE:
 * the session start creates the row, and a write before that must not invent a
 * chat. Clears `currentPreview` in the same statement, since the tabs now hold
 * whatever it said. No `session_index.updated` event: the tabs reach the pages
 * as `panels.changed`, and the sidebar has nothing to redraw. Returns whether a
 * row was written.
 */
export function sessionIndexSetPanels(sessionKey: string, panelsJson: string): boolean {
  if (!sessionKey) {
    return false;
  }
  const result = getDb()
    .prepare("UPDATE session_index SET panels = ?, currentPreview = NULL, updatedAt = ? WHERE sessionKey = ?")
    .run(...sqlParams(panelsJson, now(), sessionKey));
  return Number(result.changes) > 0;
}

/**
 * Make sure a chat has its catalogue row, changing nothing in one that exists.
 * For a chat started from a page before its first message (the Forge gallery,
 * the flow editor), whose tabs need the row to live in (private-repo/1p/plans/panels/).
 */
export function sessionIndexEnsureRow(sessionKey: string): void {
  if (!sessionKey) {
    return;
  }
  const ts = now();
  getDb()
    .prepare(
      `INSERT INTO session_index (sessionKey, agentId, createdAt, updatedAt)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(sessionKey) DO NOTHING`,
    )
    .run(...sqlParams(sessionKey, deriveAgentId(sessionKey), ts, ts));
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
 * Mirror how many other sides a hosted chat holds onto its catalogue row.
 *
 * The ONE writer, called by the one writer of the participants themselves
 * (`a2a/conversation/participants.ts`), and only when a participant was added
 * or dropped, so a list never counts anything and a message that changed no
 * participant costs nothing here. An UPDATE and never an insert: the chat's row
 * is made with the chat, and a participant is no reason to make one. Neither
 * `updatedAt` nor `deletedAt` moves, so the chat keeps its place in the list
 * and a chat in the trash stays there. Answers whether the row changed.
 */
function setParticipantCountNow(sessionKey: string, participantCount: number): boolean {
  const count = Math.max(0, Math.trunc(Number(participantCount) || 0));
  const result = getDb()
    .prepare("UPDATE session_index SET participantCount = ? WHERE sessionKey = ? AND participantCount <> ?")
    .run(...sqlParams(count, sessionKey, count));
  return Number(result.changes) > 0;
}

/** The same write through the write slot, for a caller already on an await (the A2A ingress). */
export function sessionIndexSetParticipantCountAsync(sessionKey: string, participantCount: number): Promise<boolean> {
  return runPlayerOneDbWrite(() => setParticipantCountNow(sessionKey, participantCount));
}

/**
 * Project a chat's helper lineage onto its catalogue row.
 *
 * The ONE projector. `sessionIndexOnStart` can only carry lineage for a row it
 * is creating at `session_start`, and the spawn paths do not all have their
 * lineage by then: the team-chat thread path writes its parentage to
 * sessions.db by `sessions.patch` AFTER the row exists, so nothing projected it
 * and the chat listed as a lead with no helpers (mai, 2026-09-15). Every write
 * that leaves a lead on a session row calls this in the same operation.
 *
 * Overwrites rather than fills: the caller has just derived this from the
 * authority, so it is fresher than whatever the row holds. The rule that an
 * upsert WITHOUT lineage leaves the columns alone is unchanged -- that rule is
 * about callers who do not know, and this caller does.
 *
 * `deletedAt` is deliberately untouched: patching a trashed chat must not
 * resurrect it in the sidebar.
 */
export function sessionIndexSetLineage(
  sessionKey: string,
  lineage: { leadKey: string | null; rootKey: string; depth: number },
): void {
  const db = getDb();
  const ts = now();
  const agentId = deriveAgentId(sessionKey);
  const depth = Math.max(0, Math.trunc(Number(lineage.depth) || 0));
  db.prepare(
    `INSERT INTO session_index (sessionKey, agentId, leadKey, rootKey, depth, chatKind, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(sessionKey) DO UPDATE SET
       agentId   = COALESCE(session_index.agentId, excluded.agentId),
       leadKey   = excluded.leadKey,
       rootKey   = excluded.rootKey,
       depth     = excluded.depth,
       -- From the row's own harness mode, which this call does not carry.
       chatKind  = ${chatKindSqlCase("excluded.sessionKey", "excluded.depth", "session_index.harnessMode")},
       updatedAt = excluded.updatedAt`,
  ).run(
    ...sqlParams(
      sessionKey,
      agentId,
      lineage.leadKey ?? null,
      lineage.rootKey,
      depth,
      deriveChatKind(sessionKey, depth),
      ts,
      ts,
    ),
  );
}

/**
 * Record how a coding-harness chat was started, on its catalogue row.
 *
 * Called when the session row's ACP meta is written, so a harness chat's kind
 * is right from its spawn: a persistent one is a chat the operator can type
 * into and lists as one, a one-shot stays a helper (`deriveChatKind`). Creates
 * the row when the spawn's own projection has not yet, the way
 * `sessionIndexSetLineage` does, and leaves the recency alone: this is not
 * activity. Never cleared: a closed harness chat stays in the list, read-only.
 */
export function sessionIndexSetHarnessMode(sessionKey: string, mode: HarnessChatMode): void {
  const db = getDb();
  const ts = now();
  db.prepare(
    `INSERT INTO session_index (sessionKey, agentId, depth, chatKind, harnessMode, createdAt, updatedAt)
     VALUES (?, ?, 0, ?, ?, ?, ?)
     ON CONFLICT(sessionKey) DO UPDATE SET
       harnessMode = excluded.harnessMode,
       chatKind    = ${chatKindSqlCase("excluded.sessionKey", "session_index.depth", "excluded.harnessMode")}`,
  ).run(...sqlParams(sessionKey, deriveAgentId(sessionKey), deriveChatKind(sessionKey, 0, mode), mode, ts, ts));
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
  lastTurnOutput?: number;
  lastTurnCacheRead?: number;
  lastTurnCacheWrite?: number;
}): boolean {
  const sessionKey = params.sessionKey.trim();
  const sessionId = params.sessionId.trim();
  if (!sessionKey || !sessionId) {
    return false;
  }
  const db = getDb();
  const ts = now();
  const agentId = deriveAgentId(sessionKey);
  const input = normalizeTokenCount(params.input);
  const output = normalizeTokenCount(params.output);
  const cacheRead = normalizeTokenCount(params.cacheRead);
  const cacheWrite = normalizeTokenCount(params.cacheWrite);
  const lastTurnPromptTokens = normalizeTokenCount(params.lastTurnPromptTokens); // secret-scan-ok -- numeric usage count
  const lastTurnInput = params.lastTurnInput !== undefined ? normalizeTokenCount(params.lastTurnInput) : input;
  // Falls back to the summed output only for runtimes that predate the
  // last-call figure; newer ones supply the final sub-call's completion.
  const lastTurnOutput = params.lastTurnOutput !== undefined ? normalizeTokenCount(params.lastTurnOutput) : output;
  const lastTurnCacheRead =
    params.lastTurnCacheRead !== undefined ? normalizeTokenCount(params.lastTurnCacheRead) : cacheRead;
  const lastTurnCacheWrite =
    params.lastTurnCacheWrite !== undefined ? normalizeTokenCount(params.lastTurnCacheWrite) : cacheWrite;
  if (input + output + cacheRead + cacheWrite + lastTurnPromptTokens === 0) {
    return false;
  }
  // Ensure the row exists without letting a stale event resurrect another generation.
  db.prepare(
    `INSERT INTO session_index (sessionKey, sessionId, agentId, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(sessionKey) DO UPDATE SET
       agentId   = COALESCE(session_index.agentId, excluded.agentId),
       deletedAt = NULL
     WHERE session_index.sessionId = excluded.sessionId`,
  ).run(...sqlParams(sessionKey, sessionId, agentId, ts, ts));

  const result = db
    .prepare(
      `UPDATE session_index SET
       inputTokens = inputTokens + ?,
       outputTokens = outputTokens + ?, -- secret-scan-ok: numeric usage count
       totalTokens = totalTokens + ? + ?,
       lastTurnPromptTokens = CASE WHEN ? > 0 THEN ? ELSE lastTurnPromptTokens END,
       contextProjectionSource = NULL,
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
    )
    .run(
      ...sqlParams(
        input,
        output,
        input,
        output,
        lastTurnPromptTokens,
        lastTurnPromptTokens,
        lastTurnInput,
        lastTurnOutput,
        lastTurnCacheRead,
        lastTurnCacheWrite,
        input,
        output,
        cacheRead,
        cacheWrite,
        ts,
        sessionKey,
        sessionId,
      ),
    );
  return Number(result.changes) > 0;
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

function escapeSessionKeyLikeFragment(fragment: string): string {
  return `%${fragment.replace(/%/g, "\\%").replace(/_/g, "\\_")}%`;
}

function knownChatKinds(kinds: readonly string[] | undefined): string[] {
  return (kinds ?? []).filter((kind) => (CHAT_KINDS as readonly string[]).includes(kind));
}

function appendAgentScopeCondition(
  conditions: string[],
  bindings: unknown[],
  agentId: string | undefined,
  kinds: readonly string[] | undefined,
): void {
  if (!agentId) {
    return;
  }
  const scope = agentScopeCondition({ agentId, kinds });
  conditions.push(scope.sql);
  bindings.push(...scope.bindings);
}

function appendSessionKeyVisibilityCondition(
  conditions: string[],
  bindings: unknown[],
  opts?: Pick<SessionIndexListOptions, "excludeSessionKeyContains" | "allowSessionKeyContains" | "kinds">,
): void {
  // An explicit kind ask overrides the standing key-fragment hiding: the
  // sidebar sends both, and the hiding would empty a "Scheduled runs" page.
  if ((opts?.kinds ?? []).length > 0) {
    return;
  }
  const excluded = (opts?.excludeSessionKeyContains ?? []).map((value) => value.trim()).filter(Boolean);
  if (excluded.length === 0) {
    return;
  }

  const allowed = (opts?.allowSessionKeyContains ?? []).map((value) => value.trim()).filter(Boolean);
  const excludedSql = excluded.map(() => "sessionKey LIKE ? ESCAPE '\\'").join(" OR ");
  const allowedSql = allowed.map(() => "sessionKey LIKE ? ESCAPE '\\'").join(" OR ");
  conditions.push(allowedSql ? `(NOT (${excludedSql}) OR (${allowedSql}))` : `NOT (${excludedSql})`);
  bindings.push(...excluded.map(escapeSessionKeyLikeFragment), ...allowed.map(escapeSessionKeyLikeFragment));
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
  if (sessionKeys === undefined) {
    return;
  }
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

const RELAY_TARGET_SESSION_KEY_SQL = `(
  lower(trim(sessionKey)) LIKE 'agent:%'
  AND instr(substr(lower(trim(sessionKey)), 7), ':') > 1
  AND substr(lower(trim(sessionKey)), 7 + instr(substr(lower(trim(sessionKey)), 7), ':'), 9) = 'subagent:'
  AND length(substr(lower(trim(sessionKey)), 16 + instr(substr(lower(trim(sessionKey)), 7), ':'))) > 0
  AND sessionKey NOT LIKE '%*%'
  AND sessionKey NOT LIKE '%::%'
  AND sessionKey NOT GLOB '*[ \t\r\n]*'
  AND substr(trim(sessionKey), -1) <> ':'
)`;

function isEligibleRelayTargetSessionKey(sessionKey: string): boolean {
  if (!isCanonicalSubagentKey(sessionKey)) {
    return false;
  }
  const parsed = parseAgentSessionKey(normalizeSessionKey(sessionKey));
  if (!parsed) {
    return false;
  }
  return parsed.agentId !== ENGRAM_AGENT_ID && parsed.agentId !== PASSTHROUGH_AGENT_ID;
}

function appendRelayAndTitleConditions(
  conditions: string[],
  bindings: unknown[],
  opts?: Pick<SessionIndexListOptions, "relayTargetsOnly" | "titleQuery" | "matchAgentIds">,
): void {
  if (opts?.relayTargetsOnly) {
    conditions.push(RELAY_TARGET_SESSION_KEY_SQL);
    conditions.push("agentId NOT IN (?, ?)");
    bindings.push(ENGRAM_AGENT_ID, PASSTHROUGH_AGENT_ID);
  }
  const needle = opts?.titleQuery?.trim() ?? "";
  if (needle.length > 0) {
    const escaped = needle.replace(/[\\%_]/g, "\\$&");
    const pattern = `%${escaped}%`;
    const inTitle = containsIgnoringCase(getDb(), "title", needle);
    const matchIds = [...new Set((opts?.matchAgentIds ?? []).map((id) => id.trim()).filter(Boolean))];
    if (matchIds.length > 0) {
      const placeholders = matchIds.map(() => "?").join(",");
      conditions.push(`(${inTitle.sql} OR agentId LIKE ? ESCAPE '\\' OR agentId IN (${placeholders}))`);
      bindings.push(...inTitle.values, pattern, ...matchIds);
    } else {
      conditions.push(`(${inTitle.sql} OR agentId LIKE ? ESCAPE '\\')`);
      bindings.push(...inTitle.values, pattern);
    }
  }
}

const DASHBOARD_KEYS_SQL = `(sessionKey LIKE 'agent:%:main' OR sessionKey LIKE 'agent:%:aa:%'
  OR sessionKey LIKE 'agent:%:dashboard:%' OR sessionKey LIKE 'agent:%:webchat:%')`;

/** List sessions from the index with optional filtering. */
export function sessionIndexList(opts?: SessionIndexListOptions): SessionIndexRow[] {
  const db = getDb();
  const conditions: string[] = [];
  const bindings: unknown[] = [];

  appendDeletedStateCondition(
    conditions,
    opts?.relayTargetsOnly ? { includeDeleted: false, onlyDeleted: false } : opts,
  );
  appendAgentScopeCondition(conditions, bindings, opts?.agentId, knownChatKinds(opts?.kinds));
  if (opts?.projectId) {
    conditions.push("projectId = ?");
    bindings.push(opts.projectId);
  }
  appendExactSessionKeysCondition(conditions, bindings, opts?.sessionKeys);
  const excludeAgentIds = (opts?.excludeAgentIds ?? []).map((v) => v.trim()).filter(Boolean);
  if (excludeAgentIds.length > 0) {
    const placeholders = excludeAgentIds.map(() => "?").join(",");
    conditions.push(`agentId NOT IN (${placeholders})`);
    bindings.push(...excludeAgentIds);
  }
  appendSessionKeyVisibilityCondition(conditions, bindings, opts);
  appendRelayAndTitleConditions(conditions, bindings, opts);
  if (opts?.dashboardKeysOnly) {
    conditions.push(DASHBOARD_KEYS_SQL);
  }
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
  if (opts?.helpers === "exclude") {
    conditions.push("depth = 0");
  } else if (opts?.helpers === "only") {
    conditions.push("depth > 0");
  }
  if (opts?.kinds && opts.kinds.length > 0) {
    const kinds = opts.kinds.filter((kind) => (CHAT_KINDS as readonly string[]).includes(kind));
    if (kinds.length > 0) {
      conditions.push(`chatKind IN (${kinds.map(() => "?").join(", ")})`);
      bindings.push(...kinds);
    }
  }
  if (typeof opts?.minMessages === "number" && opts.minMessages > 0) {
    conditions.push("messageCount >= ?");
    bindings.push(opts.minMessages);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const orderCol =
    opts?.orderBy === "createdAt" ? "createdAt" : opts?.orderBy === "lastTextAt" ? "lastTextAt" : "updatedAt";
  const orderDir = opts?.order === "asc" ? "ASC" : "DESC";
  const limit = Math.min(Math.max(1, opts?.limit ?? 100), 500);
  const offset = Math.max(0, opts?.offset ?? 0);

  const cols = opts?.micro ? MICRO_COLUMNS.join(", ") : opts?.slim ? SLIM_COLUMNS.join(", ") : "*";
  const rows = db
    .prepare(`SELECT ${cols} FROM session_index ${where} ORDER BY ${orderCol} ${orderDir} LIMIT ? OFFSET ?`)
    .all(...sqlParams(...bindings, limit, offset)) as Record<string, unknown>[];

  const mapped = rows.map(rowToSessionIndex);
  return opts?.relayTargetsOnly ? mapped.filter((row) => isEligibleRelayTargetSessionKey(row.sessionKey)) : mapped;
}

/** One chat of an agent by when it was last active. */
export type SessionIndexActivityRow = { sessionKey: string; updatedAt: string };

/**
 * One page of an agent's chats by last activity, newest first: the key and
 * `updatedAt` only, Trash and deleted rows included. Keyset-paged from
 * `before` (the last row of the previous page), so each page is one walk of
 * `idx_session_index_agent_updated_recency` however deep it is, where an
 * OFFSET would re-read every row before it. For a caller that must look
 * through every chat an agent has without holding the event loop for all of
 * them at once (`agents/sandbox/chat-upload-eviction.ts`).
 */
export function sessionIndexActivityPage(params: {
  agentId: string;
  before?: SessionIndexActivityRow;
  limit: number;
}): SessionIndexActivityRow[] {
  const limit = Math.min(Math.max(1, Math.floor(params.limit)), 1000);
  const db = getDb();
  const rows = (
    params.before
      ? db
          .prepare(
            `SELECT sessionKey, updatedAt FROM session_index
              WHERE agentId = ? AND (updatedAt, sessionKey) < (?, ?)
              ORDER BY updatedAt DESC, sessionKey DESC LIMIT ?`,
          )
          .all(...sqlParams(params.agentId, params.before.updatedAt, params.before.sessionKey, limit))
      : db
          .prepare(
            `SELECT sessionKey, updatedAt FROM session_index
              WHERE agentId = ?
              ORDER BY updatedAt DESC, sessionKey DESC LIMIT ?`,
          )
          .all(...sqlParams(params.agentId, limit))
  ) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    sessionKey: textFromUnknown(row.sessionKey ?? ""),
    updatedAt: textFromUnknown(row.updatedAt ?? ""),
  }));
}

/**
 * An agent's chats whose `updatedAt` is `since` (ISO) or later, newest first, at
 * most `limit`: the ones that moved while a caller paged through the rest
 * (`agents/sandbox/chat-upload-eviction.ts`). Trash and deleted rows included.
 */
export function sessionIndexActiveSince(params: {
  agentId: string;
  since: string;
  limit: number;
}): SessionIndexActivityRow[] {
  const limit = Math.min(Math.max(1, Math.floor(params.limit)), 5000);
  const rows = getDb()
    .prepare(
      `SELECT sessionKey, updatedAt FROM session_index
        WHERE agentId = ? AND updatedAt >= ?
        ORDER BY updatedAt DESC, sessionKey DESC LIMIT ?`,
    )
    .all(...sqlParams(params.agentId, params.since, limit)) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    sessionKey: textFromUnknown(row.sessionKey ?? ""),
    updatedAt: textFromUnknown(row.updatedAt ?? ""),
  }));
}

/** Get a single session by key. */
export function sessionIndexGet(sessionKey: string): SessionIndexRow | null {
  const db = getDb();
  const row = db.prepare("SELECT * FROM session_index WHERE sessionKey = ?").get(...sqlParams(sessionKey)) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToSessionIndex(row) : null;
}

/**
 * Which of these chats run on a coding harness: those with an ACP key, and those whose row records a harness mode, as an
 * ordinary agent's chat on a harness does. One primary-key query for the whole page.
 */
export function sessionIndexHarnessChatKeys(sessionKeys: readonly string[]): string[] {
  if (sessionKeys.length === 0) {
    return [];
  }
  const rows = getDb()
    .prepare(
      `SELECT sessionKey FROM session_index
        WHERE sessionKey IN (SELECT value FROM json_each(?)) AND harnessMode IS NOT NULL`,
    )
    .all(JSON.stringify(sessionKeys)) as { sessionKey: string }[];
  const recorded = new Set(rows.map((row) => row.sessionKey));
  return sessionKeys.filter((key) => recorded.has(key) || isAcpSessionKey(key));
}

/**
 * The generation a chat's row names: its session id, `""` while the row is
 * unbound, or `null` when there is no row. One primary-key read, for a caller
 * deciding whether the row still has to be told its generation.
 */
export function sessionIndexGetSessionId(sessionKey: string): string | null {
  if (!sessionKey) {
    return null;
  }
  const row = getDb()
    .prepare("SELECT sessionId FROM session_index WHERE sessionKey = ?")
    .get(...sqlParams(sessionKey)) as { sessionId: string | null } | undefined;
  return row ? (row.sessionId ?? "") : null;
}

/**
 * Resolve the chat key (and agent id) whose catalogue row names `sessionId`. Used when a turn
 * passes only a session id and no healthy session-store row matches it.
 */
export function sessionIndexGetSessionKeyBySessionId(
  sessionId: string,
  agentId?: string,
): { sessionKey: string; agentId: string } | null {
  const id = sessionId.trim();
  if (!id) {
    return null;
  }
  try {
    const db = getDb();
    if (agentId?.trim()) {
      const hit = db
        .prepare(
          "SELECT sessionKey, agentId FROM session_index WHERE agentId = ? AND sessionId = ? ORDER BY updatedAt DESC LIMIT 1",
        )
        .get(...sqlParams(agentId.trim(), id)) as { sessionKey?: unknown; agentId?: unknown } | undefined;
      const hitKey = hit?.sessionKey ? textFromUnknown(hit.sessionKey).trim() : "";
      if (hitKey) {
        return { sessionKey: hitKey, agentId: textFromUnknown(hit?.agentId ?? agentId).trim() };
      }
    }
    const row = db
      .prepare("SELECT sessionKey, agentId FROM session_index WHERE sessionId = ? ORDER BY updatedAt DESC LIMIT 1")
      .get(...sqlParams(id)) as { sessionKey?: unknown; agentId?: unknown } | undefined;
    const rowKey = row?.sessionKey ? textFromUnknown(row.sessionKey).trim() : "";
    if (!rowKey) {
      return null;
    }
    return { sessionKey: rowKey, agentId: textFromUnknown(row?.agentId ?? "").trim() };
  } catch {
    return null;
  }
}

/** O(1) engagement lookup; never scans the session transcript. */
export function sessionIndexGetLastExternalUserAt(sessionKey: string): string | null {
  if (!sessionKey) {
    return null;
  }
  const row = getDb()
    .prepare("SELECT lastExternalUserAt FROM session_index WHERE sessionKey = ?")
    .get(...sqlParams(sessionKey)) as { lastExternalUserAt?: unknown } | undefined;
  const value = row?.lastExternalUserAt;
  if (typeof value !== "string" || !value.trim() || !Number.isFinite(Date.parse(value))) {
    return null;
  }
  return value;
}

/** Read only the fields needed by the context/usage RPC and agent tool. */
export function sessionIndexGetUsage(sessionKey: string): SessionIndexUsageRow | null {
  if (!sessionKey) {
    return null;
  }
  const row = getDb()
    .prepare(
      `SELECT
       sessionId,
       inputTokens,
       lastTurnPromptTokens,
       contextProjectionSource,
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
    )
    .get(...sqlParams(sessionKey)) as Record<string, unknown> | undefined;
  if (!row) {
    return null;
  }
  return {
    sessionId: row.sessionId != null ? textFromUnknown(row.sessionId) : "",
    inputTokens: normalizeTokenCount(row.inputTokens), // secret-scan-ok -- numeric usage count
    lastTurnPromptTokens: normalizeTokenCount(row.lastTurnPromptTokens), // secret-scan-ok -- numeric usage count
    contextProjectionSource:
      row.contextProjectionSource === "transcript-path" || row.contextProjectionSource === "compaction"
        ? row.contextProjectionSource
        : null,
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
  if (clean.length === 0) {
    return {};
  }
  const placeholders = clean.map(() => "?").join(",");
  const rows = db
    .prepare(`SELECT sessionKey, messageCount FROM session_index WHERE sessionKey IN (${placeholders})`)
    .all(...sqlParams(...clean)) as { sessionKey: string; messageCount: number }[];
  const out: Record<string, number> = {};
  for (const row of rows) {
    out[row.sessionKey] = row.messageCount ?? 0;
  }
  return out;
}

/** Count sessions matching filter. */
export function sessionIndexCount(
  opts?: Pick<
    SessionIndexListOptions,
    | "agentId"
    | "projectId"
    | "sessionKeys"
    | "excludeAgentIds"
    | "excludeSessionKeyContains"
    | "allowSessionKeyContains"
    | "isPinned"
    | "isArchived"
    | "unread"
    | "helpers"
    | "kinds"
    | "includeDeleted"
    | "onlyDeleted"
    | "relayTargetsOnly"
    | "titleQuery"
    | "matchAgentIds"
  > & {
    /** Count only chats this operator has written in (`session_operator_last`). */
    participatedByOperatorId?: string;
    /** Exclude worker and non-chat sessions using the shared unread-eligibility rule. */
    excludeWorkerSessions?: boolean;
  },
): number {
  const db = getDb();
  const conditions: string[] = [];
  const bindings: unknown[] = [];

  appendDeletedStateCondition(
    conditions,
    opts?.relayTargetsOnly ? { includeDeleted: false, onlyDeleted: false } : opts,
  );
  appendAgentScopeCondition(conditions, bindings, opts?.agentId, knownChatKinds(opts?.kinds));
  if (opts?.projectId) {
    conditions.push("projectId = ?");
    bindings.push(opts.projectId);
  }
  appendExactSessionKeysCondition(conditions, bindings, opts?.sessionKeys);
  const excludeAgentIds = (opts?.excludeAgentIds ?? []).map((v) => v.trim()).filter(Boolean);
  if (excludeAgentIds.length > 0) {
    const placeholders = excludeAgentIds.map(() => "?").join(",");
    conditions.push(`agentId NOT IN (${placeholders})`);
    bindings.push(...excludeAgentIds);
  }
  appendSessionKeyVisibilityCondition(conditions, bindings, opts);
  appendRelayAndTitleConditions(conditions, bindings, opts);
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
  if (opts?.helpers === "exclude") {
    conditions.push("depth = 0");
  } else if (opts?.helpers === "only") {
    conditions.push("depth > 0");
  }
  if (opts?.kinds && opts.kinds.length > 0) {
    const kinds = opts.kinds.filter((kind) => (CHAT_KINDS as readonly string[]).includes(kind));
    if (kinds.length > 0) {
      conditions.push(`chatKind IN (${kinds.map(() => "?").join(", ")})`);
      bindings.push(...kinds);
    }
  }
  if (opts?.participatedByOperatorId?.trim()) {
    conditions.push(
      "EXISTS (SELECT 1 FROM session_operator_last p WHERE p.operator_id = ? AND p.session_key = session_index.sessionKey)",
    );
    bindings.push(opts.participatedByOperatorId.trim());
  }
  if (opts?.excludeWorkerSessions) {
    conditions.push(unreadEligibleSessionSql("session_index"));
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const row = db.prepare(`SELECT COUNT(*) as cnt FROM session_index ${where}`).get(...sqlParams(...bindings)) as
    | { cnt: number }
    | undefined;
  return row?.cnt ?? 0;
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
  const total = Number((db.prepare("SELECT COUNT(*) as cnt FROM session_index").get() as any)?.cnt ?? 0);
  const active = Number(
    (db.prepare(`SELECT COUNT(*) as cnt FROM session_index WHERE ${ACTIVE_SESSION_INDEX_WHERE}`).get() as any)?.cnt ??
      0,
  );
  const deleted = total - active;
  const pinned = Number(
    (
      db
        .prepare(`SELECT COUNT(*) as cnt FROM session_index WHERE isPinned = 1 AND ${ACTIVE_SESSION_INDEX_WHERE}`)
        .get() as any
    )?.cnt ?? 0,
  );
  const tokenSums = db
    .prepare(
      `SELECT COALESCE(SUM(inputTokens), 0) as inp, COALESCE(SUM(outputTokens), 0) as outp, COALESCE(SUM(totalTokens), 0) as tot FROM session_index WHERE ${ACTIVE_SESSION_INDEX_WHERE}`,
    )
    .get() as { inp: number; outp: number; tot: number } | undefined;

  const oldest = db
    .prepare(`SELECT MIN(createdAt) as v FROM session_index WHERE ${ACTIVE_SESSION_INDEX_WHERE}`)
    .get() as { v: string | null } | undefined;
  const newest = db
    .prepare(`SELECT MAX(updatedAt) as v FROM session_index WHERE ${ACTIVE_SESSION_INDEX_WHERE}`)
    .get() as { v: string | null } | undefined;

  const agentRows = db
    .prepare(
      `SELECT agentId, COUNT(*) as cnt FROM session_index WHERE ${ACTIVE_SESSION_INDEX_WHERE} AND agentId IS NOT NULL GROUP BY agentId ORDER BY cnt DESC`,
    )
    .all() as Array<{ agentId: string; cnt: number }>;
  const byAgent: Record<string, number> = {};
  for (const row of agentRows) {
    byAgent[row.agentId] = row.cnt;
  }

  return {
    total,
    active,
    deleted,
    pinned,
    totalInputTokens: tokenSums?.inp ?? 0,
    totalOutputTokens: tokenSums?.outp ?? 0,
    totalTokens: tokenSums?.tot ?? 0,
    byAgent,
    oldestAt: oldest?.v ?? null,
    newestAt: newest?.v ?? null,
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

  const totals = db
    .prepare(
      `SELECT COALESCE(SUM(inputTokens), 0) as inp,
            COALESCE(SUM(outputTokens), 0) as outp,
            COALESCE(SUM(totalTokens), 0) as tot
     FROM session_index
     WHERE ${ACTIVE_SESSION_INDEX_WHERE} AND updatedAt >= ?`,
    )
    .get(since) as { inp: number; outp: number; tot: number } | undefined;

  const rows = db
    .prepare(
      `SELECT COALESCE(model, 'unknown') as model,
            COALESCE(SUM(inputTokens), 0) as inp,
            COALESCE(SUM(outputTokens), 0) as outp,
            COALESCE(SUM(totalTokens), 0) as tot,
            COUNT(*) as cnt
     FROM session_index
     WHERE ${ACTIVE_SESSION_INDEX_WHERE} AND updatedAt >= ? AND totalTokens > 0
     GROUP BY model
     ORDER BY tot DESC`,
    )
    .all(since) as Array<{ model: string; inp: number; outp: number; tot: number; cnt: number }>;

  return {
    windowHours,
    since,
    total: {
      inputTokens: totals?.inp ?? 0,
      outputTokens: totals?.outp ?? 0,
      totalTokens: totals?.tot ?? 0,
    },
    byModel: rows.map((r) => ({
      model: r.model,
      inputTokens: r.inp,
      outputTokens: r.outp,
      totalTokens: r.tot,
      sessionCount: r.cnt,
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
export function sessionIndexUsageWindows(windowsHours: number[], providerContains?: string): ProviderUsageWindow[] {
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
      totalTokens: row?.tot ?? 0,
      sessionCount: row?.cnt ?? 0,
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
  /**
   * Helper-chat lineage, when the caller knows it.
   *
   * A rebuild that recreates a row must carry lineage or the chat silently
   * becomes a lead again: depth defaults to 0, and every helper a tenant has
   * would reappear in the sidebar's default view. Existing rows keep what they
   * have; this only ever fills a newly inserted row.
   */
  leadKey?: string | null;
  rootKey?: string | null;
  depth?: number;
  title?: string | null;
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
    const rows = db
      .prepare(`SELECT sessionKey FROM session_index WHERE sessionKey IN (${placeholders})`)
      .all(...sqlParams(...batch)) as Array<{ sessionKey: string }>;
    for (const row of rows) {
      existingKeys.add(row.sessionKey);
    }
  }

  const stmt = db.prepare(
    `INSERT INTO session_index (sessionKey, sessionId, agentId, title, titleSource, kind, model, firstText, firstTextAt, lastText, lastTextAt, messageCount, leadKey, rootKey, depth, chatKind, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(sessionKey) DO UPDATE SET
       sessionId    = COALESCE(excluded.sessionId, session_index.sessionId),
       agentId      = COALESCE(excluded.agentId, session_index.agentId),
       -- Lineage fills a gap, never overwrites: an existing row's projection is
       -- either already right or is the backfill's job, and a rebuild that
       -- knows less than the row does must not win.
       leadKey      = COALESCE(session_index.leadKey, excluded.leadKey),
       rootKey      = COALESCE(session_index.rootKey, excluded.rootKey),
       depth        = CASE WHEN session_index.depth > 0 THEN session_index.depth ELSE excluded.depth END,
       -- From the depth the row keeps, never from the rebuild's guess: a bulk
       -- entry without lineage wrote 'chat' over every helper it touched.
       chatKind     = ${chatKindSqlCase("excluded.sessionKey", "CASE WHEN session_index.depth > 0 THEN session_index.depth ELSE excluded.depth END", "session_index.harnessMode")},
       -- Authority is copied only when a cache row is newly inserted. Existing
       -- rows keep their live mirror until the bounded reconciler reaches them.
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
    // Only used for INSERT. The sessions.list value is authoritative, so even a
    // numeric or key-shaped user title must be copied exactly.
    const title = entry.title ?? null;
    const createdAt = entry.updatedAt ?? ts;
    stmt.run(
      ...sqlParams(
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
        entry.leadKey ?? null,
        entry.rootKey ?? null,
        Math.max(0, Number(entry.depth ?? 0)),
        // Always derived, never taken from the caller: a rebuild that does not
        // know lineage still classifies the row correctly from its key.
        deriveChatKind(entry.sessionKey, entry.depth),
        createdAt,
        entry.updatedAt ?? ts,
      ),
    );
    if (existingKeys.has(entry.sessionKey)) {
      updated++;
    } else {
      created++;
    }
  }

  // The index does not author titles. A bulk rebuild copies sessions.db
  // authority into new cache rows and never derives from display metadata.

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
    if (!entry.sessionKey || !entry.sessionId) {
      continue;
    }
    const result = stmt.run(...sqlParams(entry.sessionId, entry.agentId ?? null, entry.sessionKey)) as {
      changes?: number;
    };
    if ((result.changes ?? 0) > 0) {
      updated++;
    } else {
      missing++;
    }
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
  const rows = db
    .prepare(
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
    )
    .all(...sqlParams(agentId)) as Array<{ sessionKey: string }>;

  let deleted = 0;
  for (const row of rows) {
    if (!liveKeys.has(row.sessionKey) && reconcileChatMissingFromRuntime(row.sessionKey) === "removed_absent") {
      deleted++;
    }
  }
  return deleted;
}

/** Simple text search across title, firstText, lastText. */
export function sessionIndexSearch(
  query: string,
  opts?: SessionIndexListOptions & { acceptRow?: (row: SessionIndexRow) => boolean },
): SessionIndexRow[] {
  const db = getDb();
  const conditions: string[] = [];
  const bindings: unknown[] = [];

  const inTitle = containsIgnoringCase(db, "title", query);
  const inFirstText = containsIgnoringCase(db, "firstText", query);
  const inLastText = containsIgnoringCase(db, "lastText", query);
  conditions.push(`(${inTitle.sql} OR ${inFirstText.sql} OR ${inLastText.sql})`);
  bindings.push(...inTitle.values, ...inFirstText.values, ...inLastText.values);

  appendDeletedStateCondition(conditions, opts);
  appendAgentScopeCondition(conditions, bindings, opts?.agentId, knownChatKinds(opts?.kinds));
  if (opts?.projectId) {
    conditions.push("projectId = ?");
    bindings.push(opts.projectId);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const orderCol =
    opts?.orderBy === "createdAt" ? "createdAt" : opts?.orderBy === "lastTextAt" ? "lastTextAt" : "updatedAt";
  const orderDir = opts?.order === "asc" ? "ASC" : "DESC";
  const limit = Math.min(Math.max(1, opts?.limit ?? 50), 200);
  const offset = Math.max(0, opts?.offset ?? 0);

  if (opts?.acceptRow) {
    const rawRows = db
      .prepare(`SELECT * FROM session_index ${where} ORDER BY ${orderCol} ${orderDir}`)
      .all(...sqlParams(...bindings)) as Record<string, unknown>[];
    const accepted: SessionIndexRow[] = [];
    for (const raw of rawRows) {
      const row = rowToSessionIndex(raw);
      if (opts.acceptRow(row)) {
        accepted.push(row);
      }
    }
    return accepted.slice(offset, offset + limit);
  }

  const rows = db
    .prepare(`SELECT * FROM session_index ${where} ORDER BY ${orderCol} ${orderDir} LIMIT ? OFFSET ?`)
    .all(...sqlParams(...bindings, limit, offset)) as Record<string, unknown>[];

  return rows.map(rowToSessionIndex);
}
