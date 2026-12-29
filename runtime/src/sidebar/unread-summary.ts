import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { commonQueryParts } from "./store.js";

/** How many chats hold something unread, not how many unread messages there are. */
export type SidebarUnreadSummary = {
  all: number;
  /** Only projects with at least one such chat; an absent project has none. */
  byProject: Record<string, number>;
};

export const EMPTY_UNREAD_SUMMARY: Readonly<SidebarUnreadSummary> = Object.freeze({
  all: 0,
  byProject: Object.freeze({}) as Record<string, number>,
});

/**
 * Unread chats among those `operatorId` has written in, per project.
 *
 * Which chats count is `commonQueryParts`, the chat list's own filter, so a
 * number never includes a chat that My chats would not show. Pinned chats and
 * chats in folders count too: the list shows them, in their own sections.
 *
 * The query names the partial index that holds unread chats only. Left to
 * choose, SQLite walked every chat of a project, or every chat the person ever
 * wrote in; this way the cost follows the number of unread chats. The CROSS
 * JOIN keeps that order, with one primary-key lookup per unread chat.
 */
export function readSidebarUnreadSummary(
  params: {
    operatorId: string;
    /** Count this project only; every project when absent. */
    projectId?: string;
    /** Count this agent's chats only, as the list shows them for it; every agent's when absent. */
    agentId?: string;
  },
  db: DatabaseSync = getPlayerOneDb(),
): SidebarUnreadSummary {
  const operatorId = params.operatorId.trim();
  if (!operatorId) {
    throw new Error("sidebar_operator_id_required");
  }
  const query = commonQueryParts(
    {
      projectId: params.projectId ?? DEFAULT_PROJECT_ID,
      allProjects: params.projectId === undefined,
      agentId: params.agentId,
      folder: null,
      unreadOnly: true,
      participatedByOperatorId: operatorId,
    },
    true,
    true,
  );
  const values: SQLInputValue[] = [operatorId, ...query.values];
  const rows = db
    .prepare(
      `SELECT chat.projectId AS projectId, COUNT(*) AS chatCount
         FROM session_index AS chat INDEXED BY idx_session_index_unread_recency
   CROSS JOIN session_operator_last participation
        WHERE participation.operator_id = ?
          AND participation.session_key = chat.sessionKey
          AND ${query.conditions.join(" AND ")}
     GROUP BY chat.projectId`,
    )
    .all(...values) as Array<{ projectId: string; chatCount: number }>;

  return {
    all: rows.reduce((sum, row) => sum + row.chatCount, 0),
    byProject: Object.fromEntries(rows.map((row) => [row.projectId, row.chatCount])),
  };
}
