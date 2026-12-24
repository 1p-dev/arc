/** Visits chats made before a time in small pages with pauses between them. Read-only. */

import { isRegisteredAgentId } from "../../agents/agent-scope.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveStorePath, SessionStore } from "../../config/sessions.js";
import { sessionsDbReady } from "../../config/sessions/sessions-db.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { isEngramSleepSessionKey } from "../../engram/runtime-policy.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { DEFAULT_PROJECT_ID } from "../../projects/pool-read.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";

const PAGE_SIZE = 100;

export type ChatRef = { sessionKey: string; projectId: string; depth: number };

export type ChatWalk = {
  cfg: PlayerOneConfig;
  before: string;
  wanted: (ref: ChatRef) => boolean;
  isStopped?: () => boolean;
  onUnreadable?: (agentId: string) => void;
};

function readPage(before: string, after: string): ChatRef[] {
  return getPlayerOneDb()
    .prepare(
      `SELECT i.sessionKey, COALESCE(p.project_id, '${DEFAULT_PROJECT_ID}') AS projectId, i.depth
         FROM session_index i LEFT JOIN session_projects p ON p.session_key = i.sessionKey
        WHERE i.sessionKey > ? AND i.deletedAt IS NULL AND i.createdAt < ? AND i.chatKind <> 'api'
          AND COALESCE(p.updated_at, '') <= ?
        ORDER BY i.sessionKey LIMIT ${PAGE_SIZE}`,
    )
    .all(after, before, before) as ChatRef[];
}

export async function walkChats(
  { cfg, before, wanted, isStopped, onUnreadable }: ChatWalk,
  visit: (ref: ChatRef, agentId: string, entry: SessionEntry) => void,
): Promise<void> {
  let page = readPage(before, "");
  while (page.length > 0 && !isStopped?.()) {
    for (const ref of page.filter(wanted)) {
      const agentId = resolveAgentIdFromSessionKey(ref.sessionKey);
      if (!isRegisteredAgentId(cfg, agentId) || isEngramSleepSessionKey(ref.sessionKey)) {
        continue;
      }
      // The database every agent shares: without it the whole look waits for the next start.
      if (!sessionsDbReady()) {
        throw new Error("chats can't be read");
      }
      const read = SessionStore.getStrict(resolveStorePath(cfg.session?.store, { agentId }), ref.sessionKey);
      if (read.state === "unavailable") {
        onUnreadable?.(agentId);
      } else if (read.state === "found") {
        visit(ref, agentId, read.entry);
      }
    }
    await new Promise((resolve) => setImmediate(resolve));
    page = page.length < PAGE_SIZE ? [] : readPage(before, page.at(-1)?.sessionKey ?? "");
  }
}
