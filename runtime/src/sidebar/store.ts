import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { inboxHoldableRowSql } from "../agents/session-input/inbox-held.js";
import type { HarnessId } from "../canon/harnesses/index.js";
import { agentScopeCondition } from "../chat-catalog/agent-scope.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { ARC_APP_SOURCE_CHANNEL, PLATFORM_CALLER_SOURCE_CHANNEL } from "../sessions/remote-author.js";
import { CHAT_KINDS, type ChatKind } from "../sessions/session-kind.js";
import { type SessionRoom, sessionRoomOf } from "../sessions/session-room.js";
import { CHAT_TRASH_TYPE } from "../trash/types.js";
import { chatPictureFields, type SidebarChatPicture } from "./chat-picture-fields.js";
import { lastReplyFields, type SidebarLastReply } from "./last-reply-fields.js";

export const SIDEBAR_CHAT_PAGE_SIZE = 40;
export const SIDEBAR_CHAT_PAGE_SIZE_MAX = 100;
export const SIDEBAR_FOLDER_PREFETCH_MAX = 10;

export type SidebarChatCursor = {
  sortAt: string;
  sessionKey: string;
};

export type SidebarFolderRef = {
  projectId: string;
  folderId: string;
};

export type SidebarChatRow = {
  sessionKey: string;
  sessionId: string;
  agentId: string;
  projectId: string;
  title: string | null;
  isPinned: boolean;
  pinLabel: string | null;
  unread: boolean;
  unreadAgentCount: number;
  kind: string | null;
  /**
   * What kind of chat this is -- `chat`, `helper`, `scheduled`, `flow` or
   * `api` -- from the same `chatKind` column the `kinds` filter below reads,
   * so a client can badge a row by the classification it filtered on. `kind`
   * above is a different fact: a surface marker such as `flow-editor`, null on
   * almost every row (see sessions/session-kind.ts).
   */
  chatKind: ChatKind;
  /**
   * `shared` for a chat one other instance is in, `team` for a room of two or
   * more, null for every other chat: derived from the row's `participantCount`
   * (`sessionRoomOf`), which is written when the chat's participants change and
   * never counted here. Who they are is `session.participants.get`, not this.
   */
  room: SessionRoom | null;
  participantCount: number;
  lastTextAt: string | null;
  updatedAt: string;
  /** When the requesting operator last wrote in this chat (sent in `participated` mode and with `pinnedOnly`). */
  lastOperatorAt?: string | null;
  /** The coding harness the chat runs on, added by the gateway from the chat's record (`gateway/chat-harness.ts`). */
  harness?: HarnessId;
  /** How many agents are in the chat, from 2 up, else null; added by the gateway (`sidebar/agent-count.ts`). */
  agentCount?: number | null;
} & SidebarLastReply &
  SidebarChatPicture;

export type SidebarFolderStat = SidebarFolderRef & {
  chatCount: number;
  unreadCount: number;
};

export type SidebarFolderPage = SidebarFolderRef & {
  sessions: SidebarChatRow[];
  nextCursor: SidebarChatCursor | null;
};

export type SidebarChatListOptions = {
  projectId: string;
  /** Null selects chats with no valid folder assignment. */
  folder: SidebarFolderRef | null;
  agentId?: string;
  /** Cross-Project listing: skip the Project filter entirely ("All projects"). */
  allProjects?: boolean;
  /** Read folder preferences for every active Project instead of only projectId. */
  allProjectFolders?: boolean;
  unreadOnly?: boolean;
  /**
   * Which chat kinds to return, over the session_index `chatKind` column.
   *
   * What the sidebar's cog actually sends: Lead is `["chat"]`, Helpers
   * `["helper"]`, and so on. Empty or absent means every kind, so All sends no
   * filter at all and the planner keeps a recency index.
   */
  kinds?: readonly string[];
  /** Read state, when the caller wants Read as well as Unread. */
  unreadState?: "unread" | "read";
  /**
   * When set, list only chats this operator has written in (`session_operator_last`),
   * ordered by `session_operator_last.last_at DESC, session_key ASC`.
   */
  participatedByOperatorId?: string;
  /**
   * Opt-in: include pinned chats in the unfiled Recent page (`folder: null`),
   * including pinned chats that still carry a stale folder assignment (Pinned
   * wins over folder placement). Folder pages, `folderStats`, and
   * `prefetchFolders` continue to exclude pinned chats. Off by default.
   */
  includePinned?: boolean;
  /**
   * Only the pinned chats of the scope, in the order of `updatedAt`: the chats
   * and the order `session_index.list` gives for `isPinned: true, isArchived:
   * false`. Every pinned chat counts, one without a message and a filed one
   * included. For `folder: null`, and with no filter but the Project and agent
   * scope: the handler refuses the others.
   */
  pinnedOnly?: boolean;
  /**
   * With `pinnedOnly`: whose `lastOperatorAt` the rows carry, null for a chat
   * this person never wrote in and for a caller who is no person. It says
   * something about each row and never decides which rows there are.
   */
  lastWrittenByOperatorId?: string | null;
  limit?: number;
  cursor?: SidebarChatCursor;
  includeFolderStats?: boolean;
  /** First folder pages bundled into the same bounded response. */
  prefetchFolders?: readonly SidebarFolderRef[];
  excludeAgentIds?: readonly string[];
  excludeSessionKeyContains?: readonly string[];
  allowSessionKeyContains?: readonly string[];
};

export type SidebarChatPage = {
  sessions: SidebarChatRow[];
  nextCursor: SidebarChatCursor | null;
  folderStats?: SidebarFolderStat[];
  folderPages?: SidebarFolderPage[];
};

type SidebarChatDbRow = Omit<SidebarChatRow, "isPinned" | "unread" | "chatKind" | "room"> & {
  isPinned: number;
  unread: number;
  chatKind: string;
  sortAt: string;
  lastOperatorAt?: string | null;
};

type QueryParts = {
  conditions: string[];
  values: SQLInputValue[];
};

const FOLDER_PREFS_PREFIX = "chatFolders:";

/**
 * Hidden key fragments that hide a row only while it sits below a lead.
 *
 * The other fragments the sidebar sends (`:flowdown:`, `:cron:`, the
 * passthrough scope) name infrastructure that is never a chat, so they hide by
 * key shape alone. `:subagent:` names a helper, and whether a row is a helper
 * is the tree's to say, not the key's: a detached helper (operator ruling, 24
 * Nov 2026) keeps its `agent:<id>:subagent:<uuid>` key but is re-rooted as a
 * top-level chat (leadKey NULL, rootKey itself, depth 0), and must show in the
 * All view like any other top-level chat. `depth` is the column decided on
 * rather than `leadKey`: it is NOT NULL, the projection writes it with the
 * lead, and it is the same column `chatKind = 'helper'` and the helper indexes
 * are derived from, so this hide and the Helpers view cannot disagree. The
 * wire is unchanged: the client still sends `:subagent:` among its fragments,
 * and its own row filter mirrors this rule from the row's `chatKind`
 * (ui/src/lib/sidebarSessions.ts).
 */
const HIDDEN_ONLY_BELOW_A_LEAD_KEY_FRAGMENTS: ReadonlySet<string> = new Set([":subagent:"]);

function requiredText(value: string, code: string): string {
  const clean = value.trim();
  if (!clean) {
    throw new Error(code);
  }
  return clean;
}

function cleanTextList(values: readonly string[] | undefined): string[] {
  if (!values) {
    return [];
  }
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].slice(0, 32);
}

function normalizeLimit(value: number | undefined): number {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
    throw new Error("sidebar_chat_limit_invalid");
  }
  return Math.min(value ?? SIDEBAR_CHAT_PAGE_SIZE, SIDEBAR_CHAT_PAGE_SIZE_MAX);
}

function cleanFolderRefs(values: readonly SidebarFolderRef[] | undefined): SidebarFolderRef[] {
  if (!values) {
    return [];
  }
  const refs: SidebarFolderRef[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const ref = normalizeFolderRef(value);
    const key = JSON.stringify([ref.projectId, ref.folderId]);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    refs.push(ref);
    if (refs.length === SIDEBAR_FOLDER_PREFETCH_MAX) {
      break;
    }
  }
  return refs;
}

function normalizeFolderRef(value: SidebarFolderRef): SidebarFolderRef {
  return {
    projectId: requiredText(value.projectId, "sidebar_folder_project_id_required"),
    folderId: requiredText(value.folderId, "sidebar_folder_id_required"),
  };
}

/**
 * Folder state still lives in each Project's `chatFolders:<projectId>` UI
 * preference. The folder list per Project is small and is read from the JSON
 * here; the chat-to-folder assignments are read from `chat_folder_assignments`,
 * which triggers on ui_preferences keep in step with that JSON (schema.ts).
 * Joining a `json_each` of the assignments per chat row made "All projects"
 * with folder stats quadratic: 5.4 s at 10k chats and 2,000 assignments.
 */
function folderCtes(): string {
  return `WITH folder_pref(project_id, value_json) AS (
            SELECT project.id, preference.value_json
              FROM projects project
              JOIN ui_preferences preference
                ON preference.key = ? || project.id
             WHERE ? = 1 OR project.id = ?
           ),
           valid_folders(project_id, folder_id) AS (
            SELECT DISTINCT folder_pref.project_id,
                            CASE
                              WHEN folder.type = 'object'
                              THEN json_extract(folder.value, '$.id')
                            END
              FROM folder_pref,
                   json_each(
                     CASE
                       WHEN json_type(folder_pref.value_json, '$.folders') = 'array'
                       THEN json_extract(folder_pref.value_json, '$.folders')
                       ELSE '[]'
                     END
                   ) folder
             WHERE CASE
                     WHEN folder.type = 'object'
                     THEN json_type(folder.value, '$.id')
                   END = 'text'
           )`;
}

function folderCteValues(options: SidebarChatListOptions): SQLInputValue[] {
  return [
    FOLDER_PREFS_PREFIX,
    options.allProjectFolders ? 1 : 0,
    requiredText(options.projectId, "sidebar_project_id_required"),
  ];
}

/**
 * `session_index.projectId` is the chat's Project as `session_projects` says,
 * the Default Project when it says nothing: triggers on both tables keep it so
 * (schema.ts). Reading it here, rather than joining `session_projects` per
 * row, lets the recency indexes on `COALESCE(lastTextAt, updatedAt)` serve the
 * page, so a page reads about a page of rows instead of every chat.
 */
const CHAT_SORT_AT = "COALESCE(chat.lastTextAt, chat.updatedAt)";

/** SQL predicate over `session_input_queue` matching a person's waiting message (composer, hosted owner, or Inbox). */
export function personWaitingQueueRowSql(alias: string): string {
  return `((${alias}.composer_item = 1 AND ${alias}.item_kind = 'message'
    AND COALESCE(json_extract(${alias}.payload_json, '$.input.inputProvenance.sourceChannel'), '') <> '${PLATFORM_CALLER_SOURCE_CHANNEL}'
    AND NOT (COALESCE(json_extract(${alias}.payload_json, '$.input.inputProvenance.sourceChannel'), '') = '${ARC_APP_SOURCE_CHANNEL}'
      AND COALESCE(json_extract(${alias}.payload_json, '$.input.inputProvenance.origin'), '') <> 'operator'))
    OR (${alias}.composer_item = 0 AND ${alias}.input_kind = 'user'
      AND COALESCE(json_extract(${alias}.payload_json, '$.input.inputProvenance.kind'), '') = 'external_user'
      AND COALESCE(json_extract(${alias}.payload_json, '$.input.inputProvenance.localAuthor.kind'), '') = 'owner'
      AND json_extract(${alias}.payload_json, '$.delivery') IS NULL)
    OR ${inboxHoldableRowSql(alias)})`;
}

export function commonQueryParts(
  options: SidebarChatListOptions,
  includeUnreadFilter: boolean,
  includePinned = false,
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
    "chat.isArchived = 0",
    ...(options.pinnedOnly
      ? ["chat.isPinned = 1"]
      : [
          ...(includePinned ? [] : ["chat.isPinned = 0"]),
          `(chat.messageCount >= 1 OR EXISTS (
            SELECT 1 FROM session_input_queue queued
             WHERE queued.session_key = chat.sessionKey AND ${personWaitingQueueRowSql("queued")}
          ))`,
        ]),
  ];
  const values: SQLInputValue[] = [CHAT_TRASH_TYPE];

  // Project and agent are INDEPENDENT axes, and each filters only when it is
  // narrowed. "All projects" plus one agent gives that agent everywhere; one
  // project plus "all agents" gives everything filed there whatever the agent
  // (its membership in that Project is irrelevant -- the chat's own link is
  // what counts); both narrowed intersects; both wide is everything.
  //
  if (!options.allProjects) {
    conditions.push("chat.projectId = ?");
    values.push(requiredText(options.projectId, "sidebar_project_id_required"));
  }

  if (options.agentId !== undefined) {
    const scope = agentScopeCondition({
      agentId: requiredText(options.agentId, "sidebar_agent_id_required"),
      kinds: cleanTextList(options.kinds),
      column: "chat.",
    });
    conditions.push(scope.sql);
    values.push(...scope.bindings);
  }

  const excludedAgents = cleanTextList(options.excludeAgentIds);
  if (excludedAgents.length > 0) {
    conditions.push(`chat.agentId NOT IN (${excludedAgents.map(() => "?").join(", ")})`);
    values.push(...excludedAgents);
  }

  // An explicit kind ask or operator-participation mode is the authority on
  // what the caller wants to see: the sidebar still sends its standing
  // key-fragment hiding (cron, flowdown, subagent keys) with every request,
  // and applying it under "Scheduled runs", "Flow runs" or "My chats" (e.g. a
  // helper chat the operator stepped into) would hide rows asked for.
  const askedKinds = cleanTextList(options.kinds);
  const participatedMode = Boolean(options.participatedByOperatorId?.trim());
  const hiddenFragments =
    askedKinds.length > 0 || participatedMode ? [] : cleanTextList(options.excludeSessionKeyContains);
  if (hiddenFragments.length > 0) {
    const hidden = hiddenFragments
      .map((fragment) =>
        HIDDEN_ONLY_BELOW_A_LEAD_KEY_FRAGMENTS.has(fragment)
          ? "(instr(chat.sessionKey, ?) > 0 AND chat.depth > 0)"
          : "instr(chat.sessionKey, ?) > 0",
      )
      .join(" OR ");
    const allowedFragments = cleanTextList(options.allowSessionKeyContains);
    const allowed =
      allowedFragments.length > 0
        ? ` OR (${allowedFragments.map(() => "instr(chat.sessionKey, ?) > 0").join(" OR ")})`
        : "";
    conditions.push(`(NOT (${hidden})${allowed})`);
    values.push(...hiddenFragments, ...allowedFragments);
  }

  if (includeUnreadFilter && options.unreadOnly) {
    conditions.push("chat.unreadAgentCount > 0");
  }
  if (includeUnreadFilter && options.unreadState === "unread") {
    conditions.push("chat.unreadAgentCount > 0");
  } else if (includeUnreadFilter && options.unreadState === "read") {
    conditions.push("chat.unreadAgentCount = 0");
  }

  const kinds = cleanTextList(options.kinds);
  if (kinds.length > 0) {
    conditions.push(`chat.chatKind IN (${kinds.map(() => "?").join(", ")})`);
    values.push(...kinds);
  }

  return { conditions, values };
}

export function rowToSidebarChat(row: SidebarChatDbRow): SidebarChatRow {
  return {
    sessionKey: row.sessionKey,
    sessionId: row.sessionId,
    agentId: row.agentId,
    projectId: row.projectId,
    title: row.title,
    isPinned: row.isPinned === 1,
    pinLabel: row.pinLabel,
    unread: row.unreadAgentCount > 0,
    unreadAgentCount: row.unreadAgentCount,
    kind: row.kind,
    chatKind: (CHAT_KINDS as readonly string[]).includes(row.chatKind) ? (row.chatKind as ChatKind) : "chat",
    room: sessionRoomOf(Number(row.participantCount ?? 0)),
    participantCount: Number(row.participantCount ?? 0),
    lastTextAt: row.lastTextAt,
    updatedAt: row.updatedAt,
    ...lastReplyFields(row),
    ...chatPictureFields(row),
    ...(row.lastOperatorAt !== undefined ? { lastOperatorAt: row.lastOperatorAt } : {}),
  };
}

function readFolderStats(options: SidebarChatListOptions, db: DatabaseSync): SidebarFolderStat[] {
  const query = commonQueryParts(options, false);
  const operatorId = options.participatedByOperatorId?.trim();
  const participationJoin = operatorId ? "CROSS JOIN session_operator_last participation" : "";
  const participationConditions = operatorId
    ? ["participation.operator_id = ?", "participation.session_key = assignment.session_key"]
    : [];
  const participationValues: SQLInputValue[] = operatorId ? [operatorId] : [];
  const rows = db
    .prepare(
      `${folderCtes()}
       SELECT assignment.project_id AS projectId,
              assignment.folder_id AS folderId,
              COUNT(*) AS chatCount,
              COALESCE(SUM(chat.unreadAgentCount), 0) AS unreadCount
         FROM valid_folders folder
   CROSS JOIN chat_folder_assignments assignment
   ${participationJoin}
   CROSS JOIN session_index chat
        WHERE assignment.project_id = folder.project_id
          AND assignment.folder_id = folder.folder_id
          AND chat.sessionKey = assignment.session_key
          AND chat.projectId = assignment.project_id
          ${participationConditions.length > 0 ? `AND ${participationConditions.join(" AND ")}` : ""}
          AND ${query.conditions.join(" AND ")}
     GROUP BY assignment.project_id, assignment.folder_id
     ORDER BY assignment.project_id ASC, assignment.folder_id ASC`,
    )
    .all(...folderCteValues(options), ...participationValues, ...query.values) as Array<{
    projectId: string;
    folderId: string;
    chatCount: number;
    unreadCount: number;
  }>;

  return rows.map((row) => ({
    projectId: row.projectId,
    folderId: row.folderId,
    chatCount: row.chatCount,
    unreadCount: row.unreadCount,
  }));
}

function readPrefetchedFolderPages(
  options: SidebarChatListOptions,
  folderRefs: readonly SidebarFolderRef[],
  limit: number,
  db: DatabaseSync,
): NonNullable<SidebarChatPage["folderPages"]> {
  const requestedFolders = cleanFolderRefs(folderRefs);
  if (requestedFolders.length === 0) {
    return [];
  }

  const query = commonQueryParts(options, true);
  const operatorId = options.participatedByOperatorId?.trim();
  const sortExpr = operatorId ? "participation.last_at" : CHAT_SORT_AT;
  const participationJoin = operatorId ? "CROSS JOIN session_operator_last participation" : "";
  const participationSelect = operatorId ? ", participation.last_at AS lastOperatorAt" : "";
  const participationConditions = operatorId
    ? ["participation.operator_id = ?", "participation.session_key = assignment.session_key"]
    : [];
  const participationValues: SQLInputValue[] = operatorId ? [operatorId] : [];
  const rows = db
    .prepare(
      `${folderCtes()},
       requested_folders(project_id, folder_id, ordinal) AS (
        SELECT json_extract(value, '$.projectId'),
               json_extract(value, '$.folderId'),
               CAST(key AS INTEGER)
          FROM json_each(?)
       ),
       ranked_chats AS (
        SELECT assignment.project_id AS projectId,
               assignment.folder_id AS folderId,
               requested.ordinal AS folderOrdinal,
               chat.sessionKey, chat.sessionId, chat.agentId, chat.title,
               chat.isPinned, chat.pinLabel, chat.unread, chat.unreadAgentCount,
               chat.kind, chat.chatKind, chat.participantCount, chat.lastTextAt, chat.updatedAt,
               chat.lastReply, chat.lastReplyAt, chat.avatarKind, chat.avatarValue${participationSelect},
               ${sortExpr} AS sortAt,
               ROW_NUMBER() OVER (
                 PARTITION BY assignment.project_id, assignment.folder_id
                 ORDER BY ${sortExpr} DESC, chat.sessionKey ASC
               ) AS pageRank
          FROM requested_folders requested
    CROSS JOIN valid_folders folder
    CROSS JOIN chat_folder_assignments assignment
    ${participationJoin}
    CROSS JOIN session_index chat
         WHERE folder.project_id = requested.project_id
           AND folder.folder_id = requested.folder_id
           AND assignment.project_id = folder.project_id
           AND assignment.folder_id = folder.folder_id
           AND chat.sessionKey = assignment.session_key
           AND chat.projectId = assignment.project_id
           ${participationConditions.length > 0 ? `AND ${participationConditions.join(" AND ")}` : ""}
           AND ${query.conditions.join(" AND ")}
       )
       SELECT *
         FROM ranked_chats
        WHERE pageRank <= ?
     ORDER BY folderOrdinal ASC, pageRank ASC`,
    )
    .all(
      ...folderCteValues(options),
      JSON.stringify(requestedFolders),
      ...participationValues,
      ...query.values,
      limit + 1,
    ) as Array<
    SidebarChatDbRow & {
      folderId: string;
      folderOrdinal: number;
      pageRank: number;
    }
  >;

  return requestedFolders.map((requested) => {
    const folderRows = rows.filter(
      (row) => row.projectId === requested.projectId && row.folderId === requested.folderId,
    );
    const hasMore = folderRows.length > limit;
    const pageRows = hasMore ? folderRows.slice(0, limit) : folderRows;
    const last = pageRows.at(-1);
    return {
      ...requested,
      sessions: pageRows.map(rowToSidebarChat),
      nextCursor: hasMore && last ? { sortAt: last.sortAt, sessionKey: last.sessionKey } : null,
    };
  });
}

export function listSidebarChats(
  options: SidebarChatListOptions,
  db: DatabaseSync = getPlayerOneDb(),
): SidebarChatPage {
  const limit = normalizeLimit(options.limit);
  const projectId = requiredText(options.projectId, "sidebar_project_id_required");
  const folder = options.folder === null ? null : normalizeFolderRef(options.folder);
  const participatedByOperatorId =
    options.participatedByOperatorId === undefined
      ? undefined
      : requiredText(options.participatedByOperatorId, "sidebar_operator_id_required");
  const normalizedOptions = { ...options, projectId, folder, participatedByOperatorId };
  const includePinnedInRecent = folder === null && options.includePinned === true;
  const query = commonQueryParts(normalizedOptions, true, includePinnedInRecent);

  const sortExpr = options.pinnedOnly
    ? "chat.updatedAt"
    : participatedByOperatorId
      ? "participation.last_at"
      : CHAT_SORT_AT;
  const sortKeyExpr = participatedByOperatorId ? "participation.session_key" : "chat.sessionKey";
  const readsLastWritten = options.pinnedOnly === true && options.lastWrittenByOperatorId !== undefined;
  const participationSelect = readsLastWritten
    ? `, (SELECT participation.last_at
                 FROM session_operator_last participation
                WHERE participation.operator_id = ? AND participation.session_key = chat.sessionKey) AS lastOperatorAt`
    : participatedByOperatorId
      ? ", participation.last_at AS lastOperatorAt"
      : "";
  const selectValues: SQLInputValue[] = readsLastWritten ? [options.lastWrittenByOperatorId ?? null] : [];

  // Unfiled chats: walk the matching recency index (session_operator_last in
  // "My chats" mode, session_index otherwise) and drop the filed ones. One
  // folder: start from that folder's assignments and sort only its chats.
  // CROSS JOIN fixes that order whatever statistics the database holds.
  let source: string;
  const leadingConditions: string[] = [];
  const leadingValues: SQLInputValue[] = [];
  if (options.pinnedOnly) {
    // Named, so the few pinned chats are read whatever statistics the database holds.
    source = "session_index AS chat INDEXED BY idx_session_index_pinned_recency";
  } else if (folder === null) {
    if (participatedByOperatorId) {
      source = `session_operator_last participation
    CROSS JOIN session_index chat
     LEFT JOIN chat_folder_assignments assignment
            ON assignment.project_id = chat.projectId
           AND assignment.session_key = chat.sessionKey
     LEFT JOIN valid_folders assigned_folder
            ON assigned_folder.project_id = assignment.project_id
           AND assigned_folder.folder_id = assignment.folder_id`;
      leadingConditions.push("participation.operator_id = ?");
      leadingValues.push(participatedByOperatorId);
      if (!normalizedOptions.allProjects) {
        leadingConditions.push("participation.project_id = ?");
        leadingValues.push(projectId);
      }
      if (normalizedOptions.agentId !== undefined && !cleanTextList(normalizedOptions.kinds).includes("helper")) {
        leadingConditions.push("participation.agent_id = ?");
        leadingValues.push(requiredText(normalizedOptions.agentId, "sidebar_agent_id_required"));
      }
      leadingConditions.push("chat.sessionKey = participation.session_key");
    } else {
      source = `session_index chat
    LEFT JOIN chat_folder_assignments assignment
           ON assignment.project_id = chat.projectId
          AND assignment.session_key = chat.sessionKey
    LEFT JOIN valid_folders assigned_folder
           ON assigned_folder.project_id = assignment.project_id
          AND assigned_folder.folder_id = assignment.folder_id`;
    }
    query.conditions.push(
      includePinnedInRecent
        ? "(assigned_folder.folder_id IS NULL OR chat.isPinned = 1)"
        : "assigned_folder.folder_id IS NULL",
    );
  } else {
    if (participatedByOperatorId) {
      source = `chat_folder_assignments assignment
   CROSS JOIN valid_folders assigned_folder
   CROSS JOIN session_operator_last participation
   CROSS JOIN session_index chat`;
      leadingConditions.push("participation.operator_id = ?", "participation.session_key = assignment.session_key");
      leadingValues.push(participatedByOperatorId);
    } else {
      source = `chat_folder_assignments assignment
   CROSS JOIN valid_folders assigned_folder
   CROSS JOIN session_index chat`;
    }
    query.conditions.push(
      "assignment.project_id = ?",
      "assignment.folder_id = ?",
      "assigned_folder.project_id = assignment.project_id",
      "assigned_folder.folder_id = assignment.folder_id",
      "chat.sessionKey = assignment.session_key",
      "chat.projectId = assignment.project_id",
    );
    query.values.push(folder.projectId, folder.folderId);
  }

  if (options.cursor) {
    const sortAt = requiredText(options.cursor.sortAt, "sidebar_cursor_sort_at_required");
    const sessionKey = requiredText(options.cursor.sessionKey, "sidebar_cursor_session_key_required");
    query.conditions.push(
      `(${sortExpr} < ?
        OR (${sortExpr} = ? AND ${sortKeyExpr} > ?))`,
    );
    query.values.push(sortAt, sortAt, sessionKey);
  }

  const allConditions = [...leadingConditions, ...query.conditions];
  const allValues = [...leadingValues, ...query.values];

  const rows = db
    .prepare(
      `${folderCtes()}
       SELECT chat.sessionKey, chat.sessionId, chat.agentId, chat.title,
              chat.projectId,
              chat.isPinned, chat.pinLabel, chat.unread, chat.unreadAgentCount,
              chat.kind, chat.chatKind, chat.participantCount, chat.lastTextAt, chat.updatedAt,
              chat.lastReply, chat.lastReplyAt, chat.avatarKind, chat.avatarValue${participationSelect},
              ${sortExpr} AS sortAt
         FROM ${source}
        WHERE ${allConditions.join(" AND ")}
     ORDER BY ${sortExpr} DESC, ${sortKeyExpr} ASC
        LIMIT ?`,
    )
    .all(...folderCteValues(normalizedOptions), ...selectValues, ...allValues, limit + 1) as SidebarChatDbRow[];

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const last = pageRows.at(-1);

  return {
    sessions: pageRows.map(rowToSidebarChat),
    nextCursor: hasMore && last ? { sortAt: last.sortAt, sessionKey: last.sessionKey } : null,
    ...(options.includeFolderStats ? { folderStats: readFolderStats(normalizedOptions, db) } : {}),
    ...(options.prefetchFolders
      ? {
          folderPages: readPrefetchedFolderPages(normalizedOptions, options.prefetchFolders, limit, db),
        }
      : {}),
  };
}
