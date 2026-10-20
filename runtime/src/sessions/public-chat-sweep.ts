/**
 * Mark every chat of every agent jailed now, and the agents themselves
 * (`public-chat-marks.ts`). One sweep for two callers: the boot migration
 * `2026-10-21-public-chat-marks`, which marks the chats that existed before
 * marks did, and the mark hooks, which run it again once the registry can be
 * read after an outage, since no chat is marked while it cannot (review of
 * audit item A3, round 2, N2).
 *
 * Synchronous: the session stores are read page by page and each mark is an
 * idempotent insert. Only a definite registry answer lists an agent as
 * jailed, so a sweep during an outage marks nothing.
 */
import type { DatabaseSync } from "node:sqlite";
import { listAgentIdsWithPrincipal } from "../agents/policy/local-resource-principal.js";
import { loadConfig } from "../config/config.js";
import { resolveStorePath, SessionStore } from "../config/sessions.js";
import { toAgentStoreSessionKey } from "../routing/session-key.js";
import { markPublicAgent, markPublicChat } from "./public-chat-marks.js";

const PAGE = 500;

export type JailedAgentChat = { sessionKey: string; agentId: string; sessionId?: string };

/** Every chat in the session store of every agent jailed now. */
export function listJailedAgentChats(): JailedAgentChat[] {
  const cfg = loadConfig();
  const chats: JailedAgentChat[] = [];
  for (const agentId of listAgentIdsWithPrincipal("sandboxed")) {
    const storePath = resolveStorePath(cfg.session?.store, { agentId });
    for (let offset = 0; ; offset += PAGE) {
      const rows = SessionStore.list(storePath, { limit: PAGE, offset });
      for (const row of rows) {
        const sessionId = row.entry.sessionId?.trim();
        chats.push({
          sessionKey: toAgentStoreSessionKey({ agentId, requestKey: row.sessionKey, mainKey: cfg.session?.mainKey }),
          agentId,
          ...(sessionId ? { sessionId } : {}),
        });
      }
      if (rows.length < PAGE) {
        break;
      }
    }
  }
  return chats;
}

/** Mark every jailed agent and each of its chats. `db` is a migration's connection. Returns the chats marked. */
export function markJailedAgentChats(db?: DatabaseSync): number {
  for (const agentId of listAgentIdsWithPrincipal("sandboxed")) {
    markPublicAgent({ agentId }, db);
  }
  const chats = listJailedAgentChats();
  for (const chat of chats) {
    markPublicChat(chat, db);
  }
  return chats.length;
}
