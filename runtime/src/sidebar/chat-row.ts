import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { commonQueryParts, rowToSidebarChat, type SidebarChatRow } from "./store.js";

type DbRow = Parameters<typeof rowToSidebarChat>[0];

/**
 * One chat as the chat list gives it, or null for a chat the list would not
 * give. The conditions are `commonQueryParts`, the list's own, and the row goes
 * through the list's own mapper; only the key is added. Pinned chats and chats
 * in folders are answered, since the list shows them in their own sections.
 */
export function readSidebarChat(
  params: {
    sessionKey: string;
    /** The person whose My chats this is for: null for a chat they have not written in. */
    participatedByOperatorId?: string;
  },
  db: DatabaseSync = getPlayerOneDb(),
): SidebarChatRow | null {
  const operatorId = params.participatedByOperatorId;
  const query = commonQueryParts(
    { projectId: DEFAULT_PROJECT_ID, allProjects: true, folder: null, participatedByOperatorId: operatorId },
    false,
    true,
  );
  const mine = operatorId !== undefined;
  const values: SQLInputValue[] = [params.sessionKey, ...(mine ? [operatorId] : []), ...query.values];
  const row = db
    .prepare(
      `SELECT chat.sessionKey, chat.sessionId, chat.agentId, chat.title, chat.projectId,
              chat.isPinned, chat.pinLabel, chat.unread, chat.unreadAgentCount,
              chat.kind, chat.chatKind, chat.participantCount, chat.lastTextAt, chat.updatedAt,
              chat.lastReply, chat.lastReplyAt, chat.avatarKind, chat.avatarValue
              ${mine ? ", participation.last_at AS lastOperatorAt" : ""}
         FROM session_index chat
         ${mine ? "CROSS JOIN session_operator_last participation" : ""}
        WHERE chat.sessionKey = ?
          ${mine ? "AND participation.operator_id = ? AND participation.session_key = chat.sessionKey" : ""}
          AND ${query.conditions.join(" AND ")}`,
    )
    .get(...values) as DbRow | undefined;
  return row ? rowToSidebarChat(row) : null;
}
