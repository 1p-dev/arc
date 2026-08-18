import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import { getEasyDb } from "../easy-db/database.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { CHAT_TRASH_TYPE } from "../trash/types.js";

export const SIDEBAR_CHAT_PAGE_SIZE = 40;
export const SIDEBAR_CHAT_PAGE_SIZE_MAX = 100;
export const SIDEBAR_FOLDER_PREFETCH_MAX = 10;

export type SidebarChatCursor = {
  sortAt: string;
  sessionKey: string;
};

export type SidebarChatRow = {
  sessionKey: string;
  sessionId: string;
  agentId: string;
  title: string | null;
  isPinned: boolean;
  pinLabel: string | null;
  unread: boolean;
  unreadAgentCount: number;
  kind: string | null;
  lastTextAt: string | null;
  updatedAt: string;
};

export type SidebarFolderStat = {
  chatCount: number;
  unreadCount: number;
};

export type SidebarChatListOptions = {
  projectId: string;
  /** Null selects chats with no valid folder assignment. */
  folderId: string | null;
  agentId?: string;
  unreadOnly?: boolean;
  limit?: number;
  cursor?: SidebarChatCursor;
  includeFolderStats?: boolean;
  /** First folder pages bundled into the same bounded response. */
  prefetchFolderIds?: readonly string[];
  excludeAgentIds?: readonly string[];
  excludeSessionKeyContains?: readonly string[];
  allowSessionKeyContains?: readonly string[];
};

export type SidebarChatPage = {
  sessions: SidebarChatRow[];
  nextCursor: SidebarChatCursor | null;
  folderStats?: Record<string, SidebarFolderStat>;
  folderPages?: Record<string, {
    sessions: SidebarChatRow[];
    nextCursor: SidebarChatCursor | null;
  }>;
};

type SidebarChatDbRow = Omit<SidebarChatRow, "isPinned" | "unread"> & {
  isPinned: number;
  unread: number;
  sortAt: string;
};

type QueryParts = {
  conditions: string[];
  values: SQLInputValue[];
};

const FOLDER_PREFS_PREFIX = "chatFolders:";

function requiredText(value: string, code: string): string {
  const clean = value.trim();
  if (!clean) throw new Error(code);
  return clean;
}

function cleanTextList(values: readonly string[] | undefined): string[] {
  if (!values) return [];
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].slice(0, 32);
}

function normalizeLimit(value: number | undefined): number {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
    throw new Error("sidebar_chat_limit_invalid");
  }
  return Math.min(value ?? SIDEBAR_CHAT_PAGE_SIZE, SIDEBAR_CHAT_PAGE_SIZE_MAX);
}

function folderPreferenceKey(projectId: string): string {
  return `${FOLDER_PREFS_PREFIX}${projectId}`;
}

function folderCtes(): string {
  return `WITH folder_pref(value_json) AS (
            SELECT value_json
              FROM ui_preferences
             WHERE key = ?
           ),
           valid_folders(folder_id) AS (
            SELECT DISTINCT json_extract(folder.value, '$.id')
              FROM folder_pref,
                   json_each(json_extract(folder_pref.value_json, '$.folders')) folder
             WHERE json_type(folder.value, '$.id') = 'text'
           ),
           folder_assignments(session_key, folder_id) AS (
            SELECT assignment.key, assignment.value
              FROM folder_pref,
                   json_each(json_extract(folder_pref.value_json, '$.assign')) assignment
             WHERE assignment.type = 'text'
           )`;
}

function commonQueryParts(
  options: SidebarChatListOptions,
  includeUnreadFilter: boolean,
): QueryParts {
  const conditions = [
    "chat.deletedAt IS NULL",
    `NOT EXISTS (
      SELECT 1
        FROM trash_index trash
       WHERE trash.entityType = ?
         AND trash.entityKey = chat.sessionKey
         AND trash.snapshotVersion = 1
         AND json_extract(trash.snapshotJson, '$.currentSessionId') = chat.sessionId
    )`,
    "chat.isPinned = 0",
    "chat.isArchived = 0",
    "chat.messageCount >= 1",
  ];
  const values: SQLInputValue[] = [CHAT_TRASH_TYPE];

  // Scoping to ONE agent drops the Project filter: an agent's chats are its
  // own wherever they were filed. A session is stamped with the Project it was
  // created in, and an inbound channel message has no Project to offer, so it
  // lands in Default -- while a forged customer-facing agent typically belongs
  // to one non-Default Project and never to Default. Filtering by both then
  // hides the conversation from every view: not listed under the agent's
  // Project (wrong stamp) and not under Default (the agent is not a member).
  // Agent scope is already the narrower question, so the Project filter adds
  // nothing here and can only subtract. Folders stay Project-scoped: their
  // prefs are keyed by Project, so a chat filed elsewhere simply has no
  // assignment here and appears unfoldered.
  if (options.agentId !== undefined) {
    conditions.push("chat.agentId = ?");
    values.push(requiredText(options.agentId, "sidebar_agent_id_required"));
  } else {
    conditions.push("COALESCE(project.project_id, ?) = ?");
    values.push(
      DEFAULT_PROJECT_ID,
      requiredText(options.projectId, "sidebar_project_id_required"),
    );
  }

  const excludedAgents = cleanTextList(options.excludeAgentIds);
  if (excludedAgents.length > 0) {
    conditions.push(`chat.agentId NOT IN (${excludedAgents.map(() => "?").join(", ")})`);
    values.push(...excludedAgents);
  }

  const hiddenFragments = cleanTextList(options.excludeSessionKeyContains);
  if (hiddenFragments.length > 0) {
    const hidden = hiddenFragments.map(() => "instr(chat.sessionKey, ?) > 0").join(" OR ");
    const allowedFragments = cleanTextList(options.allowSessionKeyContains);
    const allowed = allowedFragments.length > 0
      ? ` OR (${allowedFragments.map(() => "instr(chat.sessionKey, ?) > 0").join(" OR ")})`
      : "";
    conditions.push(`(NOT (${hidden})${allowed})`);
    values.push(...hiddenFragments, ...allowedFragments);
  }

  if (includeUnreadFilter && options.unreadOnly) {
    conditions.push("chat.unreadAgentCount > 0");
  }

  return { conditions, values };
}

function rowToSidebarChat(row: SidebarChatDbRow): SidebarChatRow {
  return {
    sessionKey: row.sessionKey,
    sessionId: row.sessionId,
    agentId: row.agentId,
    title: row.title,
    isPinned: row.isPinned === 1,
    pinLabel: row.pinLabel,
    unread: row.unreadAgentCount > 0,
    unreadAgentCount: row.unreadAgentCount,
    kind: row.kind,
    lastTextAt: row.lastTextAt,
    updatedAt: row.updatedAt,
  };
}

function readFolderStats(
  options: SidebarChatListOptions,
  db: DatabaseSync,
): Record<string, SidebarFolderStat> {
  const query = commonQueryParts(options, false);
  const rows = db
    .prepare(
      `${folderCtes()}
       SELECT assignment.folder_id AS folderId,
              COUNT(*) AS chatCount,
              COALESCE(SUM(chat.unreadAgentCount), 0) AS unreadCount
         FROM session_index chat
    LEFT JOIN session_projects project ON project.session_key = chat.sessionKey
         JOIN folder_assignments assignment ON assignment.session_key = chat.sessionKey
         JOIN valid_folders folder ON folder.folder_id = assignment.folder_id
        WHERE ${query.conditions.join(" AND ")}
     GROUP BY assignment.folder_id`,
    )
    .all(folderPreferenceKey(options.projectId.trim()), ...query.values) as Array<{
      folderId: string;
      chatCount: number;
      unreadCount: number;
    }>;

  return Object.fromEntries(
    rows.map((row) => [
      row.folderId,
      {
        chatCount: Number(row.chatCount),
        unreadCount: Number(row.unreadCount),
      },
    ]),
  );
}

function readPrefetchedFolderPages(
  options: SidebarChatListOptions,
  folderIds: readonly string[],
  limit: number,
  db: DatabaseSync,
): NonNullable<SidebarChatPage["folderPages"]> {
  const requestedFolderIds = cleanTextList(folderIds).slice(0, SIDEBAR_FOLDER_PREFETCH_MAX);
  const pages: NonNullable<SidebarChatPage["folderPages"]> = Object.fromEntries(
    requestedFolderIds.map((folderId) => [
      folderId,
      { sessions: [], nextCursor: null },
    ]),
  );
  if (requestedFolderIds.length === 0) return pages;

  const query = commonQueryParts(options, true);
  const rows = db
    .prepare(
      `${folderCtes()},
       requested_folders(folder_id, ordinal) AS (
        SELECT value, CAST(key AS INTEGER)
          FROM json_each(?)
       ),
       ranked_chats AS (
        SELECT assignment.folder_id AS folderId,
               requested.ordinal AS folderOrdinal,
               chat.sessionKey, chat.sessionId, chat.agentId, chat.title,
               chat.isPinned, chat.pinLabel, chat.unread, chat.unreadAgentCount,
               chat.kind, chat.lastTextAt, chat.updatedAt,
               COALESCE(chat.lastTextAt, chat.updatedAt) AS sortAt,
               ROW_NUMBER() OVER (
                 PARTITION BY assignment.folder_id
                 ORDER BY COALESCE(chat.lastTextAt, chat.updatedAt) DESC, chat.sessionKey ASC
               ) AS pageRank
          FROM session_index chat
     LEFT JOIN session_projects project ON project.session_key = chat.sessionKey
          JOIN folder_assignments assignment ON assignment.session_key = chat.sessionKey
          JOIN valid_folders folder ON folder.folder_id = assignment.folder_id
          JOIN requested_folders requested ON requested.folder_id = assignment.folder_id
         WHERE ${query.conditions.join(" AND ")}
       )
       SELECT *
         FROM ranked_chats
        WHERE pageRank <= ?
     ORDER BY folderOrdinal ASC, pageRank ASC`,
    )
    .all(
      folderPreferenceKey(options.projectId.trim()),
      JSON.stringify(requestedFolderIds),
      ...query.values,
      limit + 1,
    ) as Array<SidebarChatDbRow & {
      folderId: string;
      folderOrdinal: number;
      pageRank: number;
    }>;

  for (const folderId of requestedFolderIds) {
    const folderRows = rows.filter((row) => row.folderId === folderId);
    const hasMore = folderRows.length > limit;
    const pageRows = hasMore ? folderRows.slice(0, limit) : folderRows;
    const last = pageRows.at(-1);
    pages[folderId] = {
      sessions: pageRows.map(rowToSidebarChat),
      nextCursor:
        hasMore && last
          ? { sortAt: last.sortAt, sessionKey: last.sessionKey }
          : null,
    };
  }
  return pages;
}

export function listSidebarChats(
  options: SidebarChatListOptions,
  db: DatabaseSync = getEasyDb(),
): SidebarChatPage {
  const limit = normalizeLimit(options.limit);
  const projectId = requiredText(options.projectId, "sidebar_project_id_required");
  const folderId =
    options.folderId === null
      ? null
      : requiredText(options.folderId, "sidebar_folder_id_required");
  const query = commonQueryParts({ ...options, projectId, folderId }, true);

  if (folderId === null) {
    query.conditions.push("assigned_folder.folder_id IS NULL");
  } else {
    query.conditions.push("assigned_folder.folder_id = ?");
    query.values.push(folderId);
  }

  if (options.cursor) {
    const sortAt = requiredText(options.cursor.sortAt, "sidebar_cursor_sort_at_required");
    const sessionKey = requiredText(
      options.cursor.sessionKey,
      "sidebar_cursor_session_key_required",
    );
    query.conditions.push(
      `(COALESCE(chat.lastTextAt, chat.updatedAt) < ?
        OR (COALESCE(chat.lastTextAt, chat.updatedAt) = ? AND chat.sessionKey > ?))`,
    );
    query.values.push(sortAt, sortAt, sessionKey);
  }

  const rows = db
    .prepare(
      `${folderCtes()}
       SELECT chat.sessionKey, chat.sessionId, chat.agentId, chat.title,
              chat.isPinned, chat.pinLabel, chat.unread, chat.unreadAgentCount,
              chat.kind, chat.lastTextAt, chat.updatedAt,
              COALESCE(chat.lastTextAt, chat.updatedAt) AS sortAt
         FROM session_index chat
    LEFT JOIN session_projects project ON project.session_key = chat.sessionKey
    LEFT JOIN folder_assignments assignment ON assignment.session_key = chat.sessionKey
    LEFT JOIN valid_folders assigned_folder ON assigned_folder.folder_id = assignment.folder_id
        WHERE ${query.conditions.join(" AND ")}
     ORDER BY COALESCE(chat.lastTextAt, chat.updatedAt) DESC, chat.sessionKey ASC
        LIMIT ?`,
    )
    .all(
      folderPreferenceKey(projectId),
      ...query.values,
      limit + 1,
    ) as SidebarChatDbRow[];

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const last = pageRows.at(-1);

  return {
    sessions: pageRows.map(rowToSidebarChat),
    nextCursor:
      hasMore && last
        ? { sortAt: last.sortAt, sessionKey: last.sessionKey }
        : null,
    ...(options.includeFolderStats
      ? { folderStats: readFolderStats({ ...options, projectId, folderId }, db) }
      : {}),
    ...(options.prefetchFolderIds
      ? {
          folderPages: readPrefetchedFolderPages(
            { ...options, projectId, folderId },
            options.prefetchFolderIds,
            limit,
            db,
          ),
        }
      : {}),
  };
}
