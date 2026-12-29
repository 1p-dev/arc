import type { DatabaseSync } from "node:sqlite";
import { MEMORY_SPACE_SLUG_RE } from "../memory-spaces/provider.js";
import {
  closePlayerOneDb,
  getPlayerOneDb,
  runPlayerOneDbWrite,
  setPlayerOneDbPathForTests,
} from "../player-one-db/database.js";
import { DEFAULT_PROJECT_ID, ENGRAM_AGENT_ID } from "../projects/types.js";
import { chatKindSqlCase } from "../sessions/session-kind.js";
import { scheduleChatPictureSweep } from "../sidebar/chat-picture-files.js";
import { CHAT_TRASH_TYPE } from "../trash/types.js";
import {
  CHAT_CONTEXT_PROJECTION_SOURCES,
  CHAT_TITLE_SOURCES,
  createChatUsageResetPatch,
  type ChatContextProjectionSource,
  type ChatImportEntry,
  type ChatImportResult,
  type ChatListOptions,
  type ChatRecord,
  type ChatTitleSource,
  type ChatUpdate,
} from "./types.js";

type ChatRow = {
  sessionKey: string;
  sessionId: string;
  agentId: string;
  projectId: string;
  title: string | null;
  isPinned: number;
  isArchived: number;
  unread: number;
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
  lastTurnPromptTokens: number;
  contextProjectionSource: string | null;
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
  handoffFromSessionKey: string | null;
  handoffFromAgentId: string | null;
  currentPreview: string | null;
  panels: string | null;
  titleSource: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
};

type NormalizedChatEntry = Omit<ChatRecord, "projectId" | "isArchived" | "titleSetByUser" | "titleSetByAuto">;

type SqlValue = string | number | null;

const CHAT_COLUMNS = [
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
  "modelProvider",
  "messageCount",
  "durationMs",
  "firstText",
  "lastText",
  "firstTextAt",
  "lastTextAt",
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "lastTurnPromptTokens",
  "contextProjectionSource",
  "usageSchemaVersion",
  "lastTurnInputTokens",
  "lastTurnOutputTokens",
  "lastTurnCacheReadTokens",
  "lastTurnCacheWriteTokens",
  "sinceCompactionInputTokens",
  "sinceCompactionOutputTokens",
  "sinceCompactionCacheReadTokens",
  "sinceCompactionCacheWriteTokens",
  "sinceCompactionTurnCount",
  "handoffFromSessionKey",
  "handoffFromAgentId",
  "currentPreview",
  "panels",
  "titleSource",
  "createdAt",
  "updatedAt",
  "deletedAt",
] as const;

const CHAT_UPSERT_SQL = `
  INSERT INTO session_index (${CHAT_COLUMNS.join(", ")})
  VALUES (${CHAT_COLUMNS.map(() => "?").join(", ")})
  ON CONFLICT(sessionKey) DO UPDATE SET
    ${CHAT_COLUMNS.filter((column) => column !== "sessionKey")
      .map((column) => `${column} = excluded.${column}`)
      .join(",\n    ")}
`;

function requiredText(value: unknown, error: string): string {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized) {
    throw new Error(error);
  }
  return normalized;
}

function nullableText(value: unknown, error: string): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new Error(error);
  }
  return value;
}

function nullableIdentifier(value: unknown, error: string): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new Error(error);
  }
  const normalized = value.trim();
  return normalized || null;
}

function nonNegativeInteger(value: unknown, fallback: number, error: string): number {
  const candidate = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(candidate) || Number(candidate) < 0) {
    throw new Error(error);
  }
  return Number(candidate);
}

function nullableNonNegativeInteger(value: unknown, error: string): number | null {
  if (value === undefined || value === null) {
    return null;
  }
  return nonNegativeInteger(value, 0, error);
}

function booleanValue(value: unknown, fallback: boolean, error: string): boolean {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "boolean") {
    throw new Error(error);
  }
  return value;
}

function normalizeTitleSource(value: unknown): ChatTitleSource | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string" || !(CHAT_TITLE_SOURCES as readonly string[]).includes(value)) {
    throw new Error("chat_title_source_invalid");
  }
  return value as ChatTitleSource;
}

function normalizeContextProjectionSource(value: unknown): ChatContextProjectionSource | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string" || !(CHAT_CONTEXT_PROJECTION_SOURCES as readonly string[]).includes(value)) {
    throw new Error("chat_context_projection_source_invalid");
  }
  return value as ChatContextProjectionSource;
}

/** The chat's tabs (private-repo/1p/plans/panels/): JSON text the panels store owns, carried as it is. */
function normalizePanels(value: unknown): string | null {
  const panels = nullableText(value, "chat_panels_invalid");
  if (panels === null) {
    return null;
  }
  try {
    JSON.parse(panels);
  } catch {
    throw new Error("chat_panels_invalid");
  }
  return panels;
}

function normalizeCurrentPreview(value: unknown): string | null {
  const preview = nullableText(value, "chat_current_preview_invalid");
  if (preview === null) {
    return null;
  }
  try {
    JSON.parse(preview);
  } catch {
    throw new Error("chat_current_preview_invalid");
  }
  return preview;
}

function normalizeChat(entry: ChatImportEntry): NormalizedChatEntry {
  const unreadAgentCount = nonNegativeInteger(
    entry.unreadAgentCount,
    entry.unread === true ? 1 : 0,
    "chat_unread_count_invalid",
  );
  return {
    sessionKey: requiredText(entry.sessionKey, "chat_session_key_required"),
    sessionId: requiredText(entry.sessionId, "chat_session_id_required"),
    agentId: requiredText(entry.agentId, "chat_agent_id_required"),
    title: nullableText(entry.title, "chat_title_invalid"),
    isPinned: booleanValue(entry.isPinned, false, "chat_pinned_invalid"),
    unread: unreadAgentCount > 0,
    unreadAgentCount,
    pinLabel: nullableText(entry.pinLabel, "chat_pin_label_invalid"),
    kind: nullableText(entry.kind, "chat_kind_invalid"),
    model: nullableText(entry.model, "chat_model_invalid"),
    modelProvider: nullableText(entry.modelProvider, "chat_model_provider_invalid"),
    messageCount: nonNegativeInteger(entry.messageCount, 0, "chat_message_count_invalid"),
    durationMs: nullableNonNegativeInteger(entry.durationMs, "chat_duration_invalid"),
    firstText: nullableText(entry.firstText, "chat_first_text_invalid"),
    lastText: nullableText(entry.lastText, "chat_last_text_invalid"),
    firstTextAt: nullableIdentifier(entry.firstTextAt, "chat_first_text_at_invalid"),
    lastTextAt: nullableIdentifier(entry.lastTextAt, "chat_last_text_at_invalid"),
    inputTokens: nonNegativeInteger(entry.inputTokens, 0, "chat_input_tokens_invalid"), // secret-scan-ok: usage metric
    outputTokens: nonNegativeInteger(entry.outputTokens, 0, "chat_output_tokens_invalid"), // secret-scan-ok: usage metric
    totalTokens: nonNegativeInteger(entry.totalTokens, 0, "chat_total_tokens_invalid"), // secret-scan-ok: usage metric
    lastTurnPromptTokens: /* secret-scan-ok: usage metric */ nonNegativeInteger(
      entry.lastTurnPromptTokens,
      0,
      "chat_last_turn_prompt_tokens_invalid",
    ),
    contextProjectionSource: normalizeContextProjectionSource(entry.contextProjectionSource),
    usageSchemaVersion: nonNegativeInteger(entry.usageSchemaVersion, 0, "chat_usage_schema_version_invalid"),
    lastTurnInputTokens: /* secret-scan-ok: usage metric */ nonNegativeInteger(
      entry.lastTurnInputTokens,
      0,
      "chat_last_turn_input_tokens_invalid",
    ),
    lastTurnOutputTokens: /* secret-scan-ok: usage metric */ nonNegativeInteger(
      entry.lastTurnOutputTokens,
      0,
      "chat_last_turn_output_tokens_invalid",
    ),
    lastTurnCacheReadTokens: /* secret-scan-ok: usage metric */ nonNegativeInteger(
      entry.lastTurnCacheReadTokens,
      0,
      "chat_last_turn_cache_read_tokens_invalid",
    ),
    lastTurnCacheWriteTokens: /* secret-scan-ok: usage metric */ nonNegativeInteger(
      entry.lastTurnCacheWriteTokens,
      0,
      "chat_last_turn_cache_write_tokens_invalid",
    ),
    sinceCompactionInputTokens: /* secret-scan-ok: usage metric */ nonNegativeInteger(
      entry.sinceCompactionInputTokens,
      0,
      "chat_since_compaction_input_tokens_invalid",
    ),
    sinceCompactionOutputTokens: /* secret-scan-ok: usage metric */ nonNegativeInteger(
      entry.sinceCompactionOutputTokens,
      0,
      "chat_since_compaction_output_tokens_invalid",
    ),
    sinceCompactionCacheReadTokens: /* secret-scan-ok: usage metric */ nonNegativeInteger(
      entry.sinceCompactionCacheReadTokens,
      0,
      "chat_since_compaction_cache_read_tokens_invalid",
    ),
    sinceCompactionCacheWriteTokens: /* secret-scan-ok: usage metric */ nonNegativeInteger(
      entry.sinceCompactionCacheWriteTokens,
      0,
      "chat_since_compaction_cache_write_tokens_invalid",
    ),
    sinceCompactionTurnCount: nonNegativeInteger(
      entry.sinceCompactionTurnCount,
      0,
      "chat_since_compaction_turn_count_invalid",
    ),
    handoffFromSessionKey: nullableIdentifier(entry.handoffFromSessionKey, "chat_handoff_session_key_invalid"),
    handoffFromAgentId: nullableIdentifier(entry.handoffFromAgentId, "chat_handoff_agent_id_invalid"),
    currentPreview: normalizeCurrentPreview(entry.currentPreview),
    panels: normalizePanels(entry.panels),
    titleSource: normalizeTitleSource(entry.titleSource),
    createdAt: requiredText(entry.createdAt, "chat_created_at_required"),
    updatedAt: requiredText(entry.updatedAt, "chat_updated_at_required"),
    deletedAt: nullableIdentifier(entry.deletedAt, "chat_deleted_at_invalid"),
  };
}

function chatValues(entry: NormalizedChatEntry, projectId: string): SqlValue[] {
  return [
    entry.sessionKey,
    entry.sessionId,
    entry.agentId,
    projectId,
    entry.title,
    entry.isPinned ? 1 : 0,
    entry.unread ? 1 : 0,
    entry.unreadAgentCount,
    entry.pinLabel,
    entry.kind,
    entry.model,
    entry.modelProvider,
    entry.messageCount,
    entry.durationMs,
    entry.firstText,
    entry.lastText,
    entry.firstTextAt,
    entry.lastTextAt,
    entry.inputTokens,
    entry.outputTokens,
    entry.totalTokens,
    entry.lastTurnPromptTokens,
    entry.contextProjectionSource,
    entry.usageSchemaVersion,
    entry.lastTurnInputTokens,
    entry.lastTurnOutputTokens,
    entry.lastTurnCacheReadTokens,
    entry.lastTurnCacheWriteTokens,
    entry.sinceCompactionInputTokens,
    entry.sinceCompactionOutputTokens,
    entry.sinceCompactionCacheReadTokens,
    entry.sinceCompactionCacheWriteTokens,
    entry.sinceCompactionTurnCount,
    entry.handoffFromSessionKey,
    entry.handoffFromAgentId,
    entry.currentPreview,
    entry.panels,
    entry.titleSource,
    entry.createdAt,
    entry.updatedAt,
    entry.deletedAt,
  ];
}

function rowToChat(row: ChatRow): ChatRecord {
  const titleSource = normalizeTitleSource(row.titleSource);
  const contextProjectionSource = normalizeContextProjectionSource(row.contextProjectionSource);
  return {
    ...row,
    isPinned: row.isPinned === 1,
    isArchived: row.isArchived === 1,
    unread: row.unreadAgentCount > 0,
    titleSource,
    contextProjectionSource,
    titleSetByUser: titleSource === "user",
    titleSetByAuto: titleSource === "auto",
  };
}

function selectChatsSql(): string {
  return `SELECT chat.sessionKey, chat.sessionId, chat.agentId,
                 COALESCE(project.project_id, '${DEFAULT_PROJECT_ID}') AS projectId,
                 chat.title, chat.isPinned, chat.isArchived, chat.unread, chat.unreadAgentCount,
                 chat.pinLabel, chat.kind, chat.model, chat.modelProvider,
                 chat.messageCount, chat.durationMs, chat.firstText, chat.lastText,
                 chat.firstTextAt, chat.lastTextAt, chat.inputTokens, chat.outputTokens,
                 chat.totalTokens, chat.lastTurnPromptTokens, chat.contextProjectionSource,
                 chat.usageSchemaVersion,
                 chat.lastTurnInputTokens, chat.lastTurnOutputTokens,
                 chat.lastTurnCacheReadTokens, chat.lastTurnCacheWriteTokens,
                 chat.sinceCompactionInputTokens, chat.sinceCompactionOutputTokens,
                 chat.sinceCompactionCacheReadTokens, chat.sinceCompactionCacheWriteTokens,
                 chat.sinceCompactionTurnCount, chat.handoffFromSessionKey,
                 chat.handoffFromAgentId, chat.currentPreview, chat.panels, chat.titleSource,
                 chat.createdAt, chat.updatedAt, chat.deletedAt
            FROM session_index chat
       LEFT JOIN session_projects project ON project.session_key = chat.sessionKey`;
}

function normalizePagination(options: ChatListOptions): { limit: number; skip: number } {
  if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1)) {
    throw new Error("chat_list_limit_invalid");
  }
  if (options.skip !== undefined && (!Number.isSafeInteger(options.skip) || options.skip < 0)) {
    throw new Error("chat_list_skip_invalid");
  }
  return {
    limit: Math.min(options.limit ?? 100, 500),
    skip: options.skip ?? 0,
  };
}

function buildWhere(options: ChatListOptions): { sql: string; values: SqlValue[] } {
  const conditions: string[] = [];
  const values: SqlValue[] = [];
  if (!options.includeTrashed) {
    conditions.push("chat.deletedAt IS NULL");
    conditions.push(`NOT EXISTS (
      SELECT 1 FROM trash_index trash
       WHERE trash.entityType = ?
         AND trash.entityKey = chat.sessionKey
         AND trash.snapshotVersion = 1
         AND json_extract(trash.snapshotJson, '$.currentSessionId') = chat.sessionId
    )`);
    values.push(CHAT_TRASH_TYPE);
  }
  if (options.agentId !== undefined) {
    conditions.push("chat.agentId = ?");
    values.push(requiredText(options.agentId, "chat_agent_id_required"));
  }
  if (options.projectId !== undefined) {
    conditions.push(`COALESCE(project.project_id, '${DEFAULT_PROJECT_ID}') = ?`);
    values.push(requiredText(options.projectId, "project_id_required"));
  }
  if (options.sessionKeys !== undefined) {
    const keys = [...new Set(options.sessionKeys.map((key) => key.trim()).filter(Boolean))];
    if (keys.length === 0) {
      conditions.push("0 = 1");
    } else {
      conditions.push(`chat.sessionKey IN (${keys.map(() => "?").join(", ")})`);
      values.push(...keys);
    }
  }
  if (options.isPinned !== undefined) {
    conditions.push("chat.isPinned = ?");
    values.push(options.isPinned ? 1 : 0);
  }
  if (options.isArchived !== undefined) {
    conditions.push("chat.isArchived = ?");
    values.push(options.isArchived ? 1 : 0);
  }
  if (options.unread !== undefined) {
    conditions.push(options.unread ? "chat.unreadAgentCount > 0" : "chat.unreadAgentCount = 0");
  }
  if (options.minimumMessageCount !== undefined) {
    conditions.push("chat.messageCount >= ?");
    values.push(nonNegativeInteger(options.minimumMessageCount, 0, "chat_minimum_message_count_invalid"));
  }
  return {
    sql: conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "",
    values,
  };
}

function recordToImportEntry(record: ChatRecord): ChatImportEntry {
  const {
    projectId: _projectId,
    isArchived: _isArchived,
    titleSetByUser: _titleSetByUser,
    titleSetByAuto: _titleSetByAuto,
    ...entry
  } = record;
  return entry;
}

/** Shared 1p.db handle for the in-tree plugin's proven session-index SQL. */
export function getChatCatalogDb(): DatabaseSync {
  return getPlayerOneDb();
}

/** Test-only override shared with the runtime 1p.db lifecycle. */
export function setChatCatalogDbPathForTests(file: string | null): void {
  setPlayerOneDbPathForTests(file);
}

/** Test-only close used before removing a temporary SQLite database. */
export function closeChatCatalogDbForTests(): void {
  closePlayerOneDb();
}

export function getChat(sessionKeyValue: string): ChatRecord | null {
  const sessionKey = requiredText(sessionKeyValue, "chat_session_key_required");
  const row = getChatCatalogDb().prepare(`${selectChatsSql()} WHERE chat.sessionKey = ?`).get(sessionKey) as
    | ChatRow
    | undefined;
  return row ? rowToChat(row) : null;
}

export type BindChatSessionIdentityResult = "bound_blank" | "same" | "missing" | "conflict";

export type BindChatSessionIdentityInput = {
  sessionKey: string;
  sessionId: string;
  agentId: string;
};

export type VerifyChatSessionIdentityResult = "same" | "missing" | "conflict";

/** Read-only exact identity check used at the final dispatch boundary. */
export function verifyChatSessionIdentity(input: BindChatSessionIdentityInput): VerifyChatSessionIdentityResult {
  const sessionKey = requiredText(input.sessionKey, "chat_session_key_required");
  const sessionId = requiredText(input.sessionId, "chat_session_id_required");
  const agentId = requiredText(input.agentId, "chat_agent_id_required");
  const current = getChatCatalogDb()
    .prepare(
      `SELECT session_index.sessionId,
              session_index.agentId,
              session_index.deletedAt,
              EXISTS (
                SELECT 1
                  FROM trash_index
                 WHERE entityType = ?
                   AND entityKey = session_index.sessionKey
                   AND snapshotVersion = 1
                   AND json_extract(snapshotJson, '$.currentSessionId') = ?
              ) AS isTrashed
         FROM session_index
        WHERE session_index.sessionKey = ?`,
    )
    .get(CHAT_TRASH_TYPE, sessionId, sessionKey) as
    | { sessionId: string; agentId: string; deletedAt: string | null; isTrashed: number }
    | undefined;
  if (!current) {
    return "missing";
  }
  return current.deletedAt === null &&
    current.isTrashed === 0 &&
    current.sessionId === sessionId &&
    current.agentId === agentId
    ? "same"
    : "conflict";
}

/**
 * Bind one proven runtime generation to an existing live provisional row.
 * The compare-and-set is the authority: no other catalogue field is read,
 * merged, or rewritten.
 */
export function bindChatSessionIdentity(input: BindChatSessionIdentityInput): BindChatSessionIdentityResult {
  const sessionKey = requiredText(input.sessionKey, "chat_session_key_required");
  const sessionId = requiredText(input.sessionId, "chat_session_id_required");
  const agentId = requiredText(input.agentId, "chat_agent_id_required");
  const db = getChatCatalogDb();
  const updated = db
    .prepare(
      `UPDATE session_index
          SET sessionId = ?
        WHERE sessionKey = ?
          AND sessionId = ''
          AND agentId = ?
          AND deletedAt IS NULL
          AND NOT EXISTS (
            SELECT 1
              FROM trash_index
             WHERE entityType = ?
               AND entityKey = ?
               AND snapshotVersion = 1
               AND json_extract(snapshotJson, '$.currentSessionId') = ?
          )`,
    )
    .run(sessionId, sessionKey, agentId, CHAT_TRASH_TYPE, sessionKey, sessionId);
  if (Number(updated.changes ?? 0) > 0) {
    return "bound_blank";
  }

  const current = db
    .prepare(
      `SELECT session_index.sessionId,
              session_index.agentId,
              session_index.deletedAt,
              EXISTS (
                SELECT 1
                  FROM trash_index
                 WHERE entityType = ?
                   AND entityKey = session_index.sessionKey
                   AND snapshotVersion = 1
                   AND json_extract(snapshotJson, '$.currentSessionId') = ?
              ) AS isTrashed
         FROM session_index
        WHERE session_index.sessionKey = ?`,
    )
    .get(CHAT_TRASH_TYPE, sessionId, sessionKey) as
    | { sessionId: string; agentId: string; deletedAt: string | null; isTrashed: number }
    | undefined;
  if (!current) {
    return "missing";
  }
  if (current.deletedAt !== null || current.isTrashed === 1) {
    return "conflict";
  }
  return current.sessionId === sessionId && current.agentId === agentId ? "same" : "conflict";
}

export type EnsureBoundChatSessionIdentityResult = "inserted_bound" | "bound_blank" | "same" | "conflict";

export type EnsureBoundChatSessionIdentityInput = BindChatSessionIdentityInput & {
  createdAtMs?: number;
};

export type TransitionChatSessionIdentityResult = "transitioned" | "same" | "missing" | "conflict";

export type TransitionChatSessionIdentityInput = {
  sessionKey: string;
  expectedSessionId: string | null;
  nextSessionId: string;
  agentId: string;
};

export type PreflightChatSessionIdentityTransitionResult = "same" | "blank" | "missing" | "conflict";

/** Read-only admission check for an authoritative session reset. */
export function preflightChatSessionIdentityTransition(input: {
  sessionKey: string;
  expectedSessionId: string | null;
  agentId: string;
}): PreflightChatSessionIdentityTransitionResult {
  const sessionKey = requiredText(input.sessionKey, "chat_session_key_required");
  const expectedSessionId = input.expectedSessionId?.trim() || null;
  const agentId = requiredText(input.agentId, "chat_agent_id_required");
  const db = getChatCatalogDb();
  const current = db
    .prepare(
      `SELECT session_index.sessionId,
              session_index.agentId,
              session_index.deletedAt,
              EXISTS (
                SELECT 1
                  FROM trash_index
                 WHERE entityType = ?
                   AND entityKey = ?
                   AND snapshotVersion = 1
                   AND json_extract(snapshotJson, '$.currentSessionId') = ?
              ) AS expectedIsTrashed
         FROM (SELECT 1) AS singleton
         LEFT JOIN session_index ON session_index.sessionKey = ?`,
    )
    .get(CHAT_TRASH_TYPE, sessionKey, expectedSessionId, sessionKey) as {
    sessionId: string | null;
    agentId: string | null;
    deletedAt: string | null;
    expectedIsTrashed: number;
  };
  if (current.expectedIsTrashed === 1) {
    return "conflict";
  }
  if (current.sessionId === null) {
    return "missing";
  }
  if (current.deletedAt !== null || current.agentId !== agentId) {
    return "conflict";
  }
  if (current.sessionId === "") {
    return "blank";
  }
  return current.sessionId === expectedSessionId ? "same" : "conflict";
}

/**
 * Move one live catalogue projection to an authoritative reset generation.
 * Only the identity column changes; every user-facing field and timestamp is
 * preserved. A blank provisional row may move to the proven reset generation.
 */
export function transitionChatSessionIdentity(
  input: TransitionChatSessionIdentityInput,
): TransitionChatSessionIdentityResult {
  const sessionKey = requiredText(input.sessionKey, "chat_session_key_required");
  const expectedSessionId = input.expectedSessionId?.trim() || null;
  const nextSessionId = requiredText(input.nextSessionId, "chat_session_id_required");
  const agentId = requiredText(input.agentId, "chat_agent_id_required");
  const db = getChatCatalogDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const current = db
      .prepare(
        `SELECT sessionId, agentId, deletedAt
           FROM session_index
          WHERE sessionKey = ?`,
      )
      .get(sessionKey) as { sessionId: string; agentId: string; deletedAt: string | null } | undefined;
    const protectedGeneration = db
      .prepare(
        `SELECT 1
           FROM trash_index
          WHERE entityType = ?
            AND entityKey = ?
            AND snapshotVersion = 1
            AND json_extract(snapshotJson, '$.currentSessionId') IN (?, ?)`,
      )
      .get(CHAT_TRASH_TYPE, sessionKey, expectedSessionId, nextSessionId);
    if (protectedGeneration) {
      db.exec("COMMIT");
      return "conflict";
    }
    if (!current) {
      db.exec("COMMIT");
      return "missing";
    }
    if (current.deletedAt !== null || current.agentId !== agentId) {
      db.exec("COMMIT");
      return "conflict";
    }
    if (current.sessionId === nextSessionId) {
      db.exec("COMMIT");
      return "same";
    }
    if (current.sessionId !== "" && current.sessionId !== expectedSessionId) {
      db.exec("COMMIT");
      return "conflict";
    }

    const updated = db
      .prepare(
        `UPDATE session_index
            SET sessionId = ?
          WHERE sessionKey = ?
            AND agentId = ?
            AND deletedAt IS NULL
            AND sessionId = ?
            AND NOT EXISTS (
              SELECT 1
                FROM trash_index
               WHERE entityType = ?
                 AND entityKey = ?
                 AND snapshotVersion = 1
                 AND json_extract(snapshotJson, '$.currentSessionId') IN (?, ?)
            )`,
      )
      .run(
        nextSessionId,
        sessionKey,
        agentId,
        current.sessionId,
        CHAT_TRASH_TYPE,
        sessionKey,
        expectedSessionId,
        nextSessionId,
      );
    const result = Number(updated.changes ?? 0) === 1 ? "transitioned" : "conflict";
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export type FollowChatSessionResetInput = {
  sessionKey: string;
  /** The generation the reset replaced. */
  previousSessionId?: string | null;
  nextSessionId: string;
  agentId: string;
};

/**
 * Move a chat's catalogue row to the generation a reset gave it, while the
 * session store names that generation: the gateway reset calls it in its
 * store write's commit, and the passthrough reset keeps the exact transition
 * above. The row is a projection of the session store, so it moves from
 * whichever generation it names: a row an earlier reset left behind is
 * mended too. Its conversation's usage starts again at
 * zero, as the store's does. A harness chat needs this most, because no turn
 * of its runs the hooks that would otherwise catch the row up, and Trash and
 * the turn-failure record both refuse a row that names another generation.
 *
 * Nothing moves for a row whose generation, the replaced one or the new one
 * the Trash holds, for a deleted row, or for another agent's row; a missing
 * row is left for the chat's next turn to create.
 */
export function followChatSessionReset(input: FollowChatSessionResetInput): TransitionChatSessionIdentityResult {
  const sessionKey = requiredText(input.sessionKey, "chat_session_key_required");
  const previousSessionId = input.previousSessionId?.trim() || null;
  const nextSessionId = requiredText(input.nextSessionId, "chat_session_id_required");
  const agentId = requiredText(input.agentId, "chat_agent_id_required");
  const db = getChatCatalogDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const current = db
      .prepare(`SELECT sessionId, agentId, deletedAt FROM session_index WHERE sessionKey = ?`)
      .get(sessionKey) as { sessionId: string; agentId: string; deletedAt: string | null } | undefined;
    if (!current) {
      db.exec("COMMIT");
      return "missing";
    }
    if (current.sessionId === nextSessionId) {
      db.exec("COMMIT");
      return "same";
    }
    const held = db
      .prepare(
        `SELECT 1
           FROM trash_index
          WHERE entityType = ?
            AND entityKey = ?
            AND snapshotVersion = 1
            AND json_extract(snapshotJson, '$.currentSessionId') IN (?, ?, ?)`,
      )
      .get(CHAT_TRASH_TYPE, sessionKey, current.sessionId, previousSessionId, nextSessionId);
    if (held || current.deletedAt !== null || current.agentId !== agentId) {
      db.exec("COMMIT");
      return "conflict";
    }
    // The patch's keys are catalogue columns (CHAT_COLUMNS), never input.
    const usage = Object.entries({ ...createChatUsageResetPatch(), lastTurnPromptTokens: 0 }) as Array<
      [string, SqlValue]
    >;
    const updated = db
      .prepare(
        `UPDATE session_index
            SET sessionId = ?, ${usage.map(([column]) => `${column} = ?`).join(", ")}
          WHERE sessionKey = ?
            AND sessionId = ?`,
      )
      .run(nextSessionId, ...usage.map(([, value]) => value), sessionKey, current.sessionId);
    const result = Number(updated.changes ?? 0) === 1 ? "transitioned" : "conflict";
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * Materialise one neutral catalogue row already bound to a proven runtime
 * generation, or bind an existing neutral row. The write is one transaction
 * and never leaves a new blank identity behind.
 */
export function ensureBoundChatSessionIdentity(
  input: EnsureBoundChatSessionIdentityInput,
): EnsureBoundChatSessionIdentityResult {
  const sessionKey = requiredText(input.sessionKey, "chat_session_key_required");
  const sessionId = requiredText(input.sessionId, "chat_session_id_required");
  const agentId = requiredText(input.agentId, "chat_agent_id_required");
  const createdAtMs = input.createdAtMs ?? Date.now();
  if (!Number.isFinite(createdAtMs)) {
    throw new Error("chat_bound_identity_time_invalid");
  }
  const createdAt = new Date(createdAtMs).toISOString();
  const db = getChatCatalogDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const trashed = db
      .prepare(
        `SELECT 1
           FROM trash_index
          WHERE entityType = ?
            AND entityKey = ?
            AND snapshotVersion = 1
            AND json_extract(snapshotJson, '$.currentSessionId') = ?`,
      )
      .get(CHAT_TRASH_TYPE, sessionKey, sessionId);
    if (trashed) {
      db.exec("COMMIT");
      return "conflict";
    }

    const updated = db
      .prepare(
        `UPDATE session_index
            SET sessionId = ?
          WHERE sessionKey = ?
            AND sessionId = ''
            AND agentId = ?
            AND deletedAt IS NULL`,
      )
      .run(sessionId, sessionKey, agentId);
    if (Number(updated.changes ?? 0) === 1) {
      db.exec("COMMIT");
      return "bound_blank";
    }

    const inserted = db
      .prepare(
        `INSERT OR IGNORE INTO session_index
         (sessionKey, sessionId, agentId, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(sessionKey, sessionId, agentId, createdAt, createdAt);
    if (Number(inserted.changes ?? 0) === 1) {
      db.exec("COMMIT");
      return "inserted_bound";
    }

    const current = db
      .prepare(
        `SELECT sessionId, agentId, deletedAt
           FROM session_index
          WHERE sessionKey = ?`,
      )
      .get(sessionKey) as { sessionId: string; agentId: string; deletedAt: string | null } | undefined;
    const result =
      current?.deletedAt === null && current.sessionId === sessionId && current.agentId === agentId
        ? "same"
        : "conflict";
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export type ExternalUserActivityInput = {
  sessionKey: string;
  agentId: string;
  activityAtMs?: number;
};

/**
 * Record a genuine external-user ingress on one exact canonical session.
 *
 * The unconditional per-turn write on `1p.db`: every inbound message from an
 * external user -- webchat `chat.send`, the `agent` RPC, a telephony call's
 * first turn -- lands one upsert here before anything else happens. The 0.3.194
 * lane named it as one of the two per-turn writes still on the connection's
 * blocking `busy_timeout` and converted only the other (`sessions.db`), because
 * that window's evidence named `sessions.db`.
 *
 * It waits out a competing writer on the event loop's terms rather than inside
 * SQLite's pragma, which is a sleep-retry loop on the thread that runs the
 * loop. Retry-safe: one statement, so it takes the write lock as its first act
 * and has written nothing when it fails busy. Tolerance is unchanged -- the
 * same 5000 ms budget the pragma allowed, the same `SQLITE_BUSY` past it.
 *
 * ── WHY THIS IS ONE FUNCTION AND NOT A SYNC/ASYNC PAIR ───────────────────
 * The 0.3.193-195 lanes each kept the synchronous export and added an
 * `...Async` twin beside it, because each had callers that could not `await`.
 * This one has none: all three production call sites are `async` handlers.
 *
 * A twin here would be actively harmful, and briefly was. Every existing
 * double of this module names `recordExternalUserActivity` -- `agent.test.ts`
 * with a bare factory, `chat.directive-tags.test.ts` spreading the original --
 * and a twin moves the seam: the handlers import the other name, the doubles
 * intercept nothing, and four gateway tests recorded "Number of calls: 0"
 * while the real write went past them to the real store. A double of a module
 * the code no longer calls is inert, and the test then passes or fails for the
 * wrong reason. One export, one seam, one way to write this row.
 *
 * Validation still throws SYNCHRONOUSLY, before the promise exists, so a
 * caller asserting on a bad argument sees a throw rather than a rejection --
 * the argument contract is unchanged.
 */
export function recordExternalUserActivity(input: ExternalUserActivityInput): Promise<string> {
  const sessionKey = requiredText(input.sessionKey, "chat_session_key_required");
  const agentId = requiredText(input.agentId, "chat_agent_id_required");
  const activityAtMs = input.activityAtMs ?? Date.now();
  if (!Number.isFinite(activityAtMs)) {
    throw new Error("chat_external_user_activity_time_invalid");
  }
  const activityAt = new Date(activityAtMs).toISOString();
  return runPlayerOneDbWrite(() => {
    getChatCatalogDb()
      .prepare(
        `INSERT INTO session_index
       (sessionKey, sessionId, agentId, lastExternalUserAt, createdAt, updatedAt)
     VALUES (?, '', ?, ?, ?, ?)
     ON CONFLICT(sessionKey) DO UPDATE SET
       lastExternalUserAt = excluded.lastExternalUserAt,
       updatedAt = excluded.updatedAt`,
      )
      .run(sessionKey, agentId, activityAt, activityAt, activityAt);
    return activityAt;
  });
}

export type EngramSessionContextChatInput = {
  sessionKey: string;
  sessionId: string;
  memorySlug: string;
  activityAtMs: number;
};

function persistEngramSessionTitleAuthority(sessionKey: string, title: string): void {
  queueMicrotask(() => {
    void Promise.all([import("../config/config.js"), import("../config/sessions.js")])
      .then(async ([configModule, sessionsModule]) => {
        const storePath = sessionsModule.resolveStorePath(configModule.loadConfig().session?.store, {
          agentId: ENGRAM_AGENT_ID,
        });
        await sessionsModule.SessionStore.setTitle(storePath, sessionKey, title, "system");
      })
      .catch(() => undefined);
  });
}

/**
 * Make one admitted Engram system-entry turn discoverable without copying its
 * injected Memory Space content into catalogue previews. This is intentionally
 * narrower than the plugin's general transcript observers.
 */
export function recordEngramSessionContextChat(input: EngramSessionContextChatInput): ChatRecord {
  const sessionKey = requiredText(input.sessionKey, "engram_chat_session_key_required");
  if (!sessionKey.startsWith(`agent:${ENGRAM_AGENT_ID}:sleep:`)) {
    throw new Error("engram_chat_session_key_invalid");
  }
  const sessionId = requiredText(input.sessionId, "engram_chat_session_id_required");
  const memorySlug = requiredText(input.memorySlug, "engram_chat_memory_slug_required");
  if (!MEMORY_SPACE_SLUG_RE.test(memorySlug)) {
    throw new Error("engram_chat_memory_slug_invalid");
  }
  const identityPrefix = `agent:${ENGRAM_AGENT_ID}:sleep:${memorySlug}:`;
  if (!sessionKey.startsWith(identityPrefix) || sessionKey.length === identityPrefix.length) {
    throw new Error("engram_chat_memory_identity_mismatch");
  }
  if (!Number.isFinite(input.activityAtMs) || input.activityAtMs < 0) {
    throw new Error("engram_chat_activity_time_invalid");
  }
  const activityAt = new Date(input.activityAtMs).toISOString();
  const title = `Engram sleep: ${memorySlug}`;

  getChatCatalogDb()
    .prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, projectId, title, titleSource,
          messageCount, lastTextAt, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, 'system', 1, ?, ?, ?)
       ON CONFLICT(sessionKey) DO UPDATE SET
         sessionId = excluded.sessionId,
         agentId = excluded.agentId,
         title = COALESCE(session_index.title, excluded.title),
         titleSource = CASE
           WHEN session_index.title IS NULL THEN excluded.titleSource
           ELSE session_index.titleSource END,
         messageCount = CASE
           WHEN session_index.messageCount < 1 THEN 1
           ELSE session_index.messageCount END,
         lastTextAt = CASE
           WHEN session_index.lastTextAt IS NULL OR session_index.lastTextAt < excluded.lastTextAt
             THEN excluded.lastTextAt
           ELSE session_index.lastTextAt END,
         updatedAt = CASE
           WHEN session_index.updatedAt < excluded.updatedAt THEN excluded.updatedAt
           ELSE session_index.updatedAt END,
         deletedAt = NULL`,
    )
    .run(sessionKey, sessionId, ENGRAM_AGENT_ID, DEFAULT_PROJECT_ID, title, activityAt, activityAt, activityAt);

  persistEngramSessionTitleAuthority(sessionKey, title);

  const recorded = getChat(sessionKey);
  if (!recorded) {
    throw new Error("engram_chat_record_missing_after_write");
  }
  return recorded;
}

/** Stable newest-first page, with sessionKey as the deterministic tie-breaker. */
export function listChats(options: ChatListOptions = {}): ChatRecord[] {
  const { limit, skip } = normalizePagination(options);
  const where = buildWhere(options);
  const rows = getChatCatalogDb()
    .prepare(`${selectChatsSql()}${where.sql} ORDER BY chat.lastTextAt DESC, chat.sessionKey LIMIT ? OFFSET ?`)
    .all(...where.values, limit, skip) as ChatRow[];
  return rows.map(rowToChat);
}

export function countChats(options: Omit<ChatListOptions, "limit" | "skip"> = {}): number {
  const where = buildWhere(options);
  const row = getChatCatalogDb()
    .prepare(
      `SELECT COUNT(*) AS count
         FROM session_index chat
    LEFT JOIN session_projects project ON project.session_key = chat.sessionKey${where.sql}`,
    )
    .get(...where.values) as { count: number };
  return row.count;
}

/** Transactional full-row import. Project mirrors are resolved from session_projects. */
export function importChats(entries: readonly ChatImportEntry[]): ChatImportResult {
  const normalizedByKey = new Map<string, NormalizedChatEntry>();
  for (const entry of entries) {
    const normalized = normalizeChat(entry);
    normalizedByKey.set(normalized.sessionKey, normalized);
  }
  if (normalizedByKey.size === 0) {
    return { processed: 0, created: 0, updated: 0 };
  }

  const db = getChatCatalogDb();
  const exists = db.prepare("SELECT 1 FROM session_index WHERE sessionKey = ?");
  const project = db.prepare("SELECT project_id FROM session_projects WHERE session_key = ?");
  const upsert = db.prepare(CHAT_UPSERT_SQL);
  // The catalogue import carries no lineage, so it must not overwrite the
  // row's depth; the kind is re-derived from the key and whatever depth the
  // row already holds, through the same SQL mirror the backfill uses, so a
  // scheduled run or an API chat written this way is filed as one.
  const reclassify = db.prepare(
    `UPDATE session_index SET chatKind = ${chatKindSqlCase("sessionKey", "depth")} WHERE sessionKey = ?`,
  );
  let created = 0;
  let updated = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const entry of normalizedByKey.values()) {
      const isExisting = Boolean(exists.get(entry.sessionKey));
      const projectRow = project.get(entry.sessionKey) as { project_id: string } | undefined;
      upsert.run(...chatValues(entry, projectRow?.project_id ?? DEFAULT_PROJECT_ID));
      reclassify.run(entry.sessionKey);
      if (isExisting) {
        updated += 1;
      } else {
        created += 1;
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return { processed: normalizedByKey.size, created, updated };
}

export function updateChat(sessionKeyValue: string, patch: ChatUpdate): ChatRecord | null {
  const sessionKey = requiredText(sessionKeyValue, "chat_session_key_required");
  const existing = getChat(sessionKey);
  if (!existing) {
    return null;
  }
  importChats([{ ...recordToImportEntry(existing), ...patch, sessionKey, createdAt: existing.createdAt }]);
  return getChat(sessionKey);
}

/** Remove catalogue rows only. Lifecycle callers own transcripts, Trash and search cleanup. */
export function deleteChats(sessionKeyValues: readonly string[]): number {
  const sessionKeys = [...new Set(sessionKeyValues.map((key) => key.trim()).filter(Boolean))];
  if (sessionKeys.length === 0) {
    return 0;
  }
  const db = getChatCatalogDb();
  const remove = db.prepare("DELETE FROM session_index WHERE sessionKey = ?");
  let removed = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const sessionKey of sessionKeys) {
      removed += Number(remove.run(sessionKey).changes ?? 0);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  scheduleChatPictureSweep();
  return removed;
}

/** Repair the compatibility mirror without changing chat recency. */
export function reconcileChatProjectMirror(): number {
  const db = getChatCatalogDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = db
      .prepare(
        `UPDATE session_index
            SET projectId = COALESCE(
              (SELECT project_id FROM session_projects WHERE session_key = session_index.sessionKey),
              ?
            )
          WHERE projectId <> COALESCE(
              (SELECT project_id FROM session_projects WHERE session_key = session_index.sessionKey),
              ?
            )`,
      )
      .run(DEFAULT_PROJECT_ID, DEFAULT_PROJECT_ID);
    db.exec("COMMIT");
    return Number(result.changes ?? 0);
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
