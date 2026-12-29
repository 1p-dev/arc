import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_TEAM_ACTIVE_WINDOW_MS } from "../chat-catalog/session-team.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { listChatsAtWork } from "./live-chats.js";
import { commonQueryParts } from "./store.js";

/** Below this a chat has only its own agent, and its row says nothing. */
const SHOWN_FROM = 2;

/**
 * How many agents are in each of these chats, for those with two or more: the
 * chat's own agent, and the different agents of the helper chats directly under
 * it that are at work now or were active in the last day.
 *
 * Which helpers count is `commonQueryParts`, the chat list's own filter, so a
 * trashed, hidden or deleted one never does. Only helpers in the chat's own
 * project count: whoever is given the row, an app held to that project
 * included, may see those. One query for the whole page; the named index finds
 * each chat's helpers, and no other chat is read.
 */
export function readAgentCounts(
  sessionKeys: readonly string[],
  options: { atWork?: readonly string[]; nowMs?: number } = {},
  db: DatabaseSync = getPlayerOneDb(),
): Map<string, number> {
  if (sessionKeys.length === 0) {
    return new Map();
  }
  const nowMs = options.nowMs ?? Date.now();
  const atWork = options.atWork ?? listChatsAtWork(db, nowMs);
  // A coding harness's own chat under a lead is of kind `chat`; scheduled, flow and API runs are no helpers.
  const helper = commonQueryParts(
    { projectId: DEFAULT_PROJECT_ID, allProjects: true, folder: null, kinds: ["helper", "chat"] },
    false,
    true,
  );
  const rows = db
    .prepare(
      `SELECT lead.sessionKey AS sessionKey,
              COUNT(DISTINCT chat.agentId) + (SUM(chat.agentId = lead.agentId) = 0) AS agents
         FROM json_each(?) page
   CROSS JOIN session_index lead
   CROSS JOIN session_index AS chat INDEXED BY idx_session_index_root_lead
        WHERE lead.sessionKey = page.value
          AND chat.rootKey = COALESCE(lead.rootKey, lead.sessionKey)
          AND chat.leadKey = lead.sessionKey
          AND chat.projectId = lead.projectId
          AND (COALESCE(chat.lastTextAt, chat.createdAt) >= ?
               OR chat.sessionKey IN (SELECT value FROM json_each(?)))
          AND ${helper.conditions.join(" AND ")}
     GROUP BY lead.sessionKey
       HAVING agents >= ${SHOWN_FROM}`,
    )
    .all(
      JSON.stringify([...new Set(sessionKeys)]),
      new Date(nowMs - DEFAULT_TEAM_ACTIVE_WINDOW_MS).toISOString(),
      JSON.stringify(atWork),
      ...helper.values,
    ) as Array<{ sessionKey: string; agents: number }>;
  return new Map(rows.map((row) => [row.sessionKey, row.agents]));
}

/**
 * The rows with their `agentCount`: null below two, and always there, so a held
 * row that is given a fresh one drops a number that no longer holds.
 */
export function withAgentCounts<Row extends { sessionKey: string }>(
  rows: readonly Row[],
  counts: ReadonlyMap<string, number> = readAgentCounts(rows.map((row) => row.sessionKey)),
): Array<Row & { agentCount: number | null }> {
  return rows.map((row) => ({ ...row, agentCount: counts.get(row.sessionKey) ?? null }));
}
