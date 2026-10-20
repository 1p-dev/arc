import type { DatabaseSync } from "node:sqlite";
import { agentRegistryReadable, listAgentIdsWithPrincipal } from "../agents/policy/local-resource-principal.js";
import {
  ensurePublicChatMarksTable,
  PUBLIC_AGENT_MARKS_TABLE,
  PUBLIC_CHAT_MARKS_TABLE,
  publicChatMarksTableMatches,
} from "../sessions/public-chat-marks.js";
import { listJailedAgentChats, markJailedAgentChats } from "../sessions/public-chat-sweep.js";
import type { PlayerOneMigration } from "./types.js";

/**
 * The `public_chat_marks` table, and a mark on every chat of every agent
 * jailed now (review of audit item A3, S5; `sessions/public-chat-marks.ts`).
 *
 * From this release a chat is marked the first time the runtime sees its
 * agent jailed, and stays public whatever happens to the agent later. The
 * chats that already exist are marked here, once, so that switching a public
 * agent's sandbox off or deleting it does not turn its visitors' words into
 * ordinary chat. Chats of a public agent deleted before this release are not
 * known to anybody and cannot be marked.
 *
 * Deferred while the registry cannot be read: an empty list of jailed agents
 * would mark nothing and still pass `verify`. The search index records the
 * same flag on its rows from the catalogue, and rebuilds itself at its own
 * version bump (index v5, `services/search-indexer/src/db.ts`), so its rows
 * also carry who wrote them.
 */

function unmarkedCount(db: DatabaseSync): number {
  if (!publicChatMarksTableMatches(db)) {
    return Number.POSITIVE_INFINITY;
  }
  const chatMarked = db.prepare(`SELECT 1 FROM ${PUBLIC_CHAT_MARKS_TABLE} WHERE session_key = ?`);
  const agentMarked = db.prepare(`SELECT 1 FROM ${PUBLIC_AGENT_MARKS_TABLE} WHERE agent_id = ?`);
  const chats = listJailedAgentChats().filter((chat) => chatMarked.get(chat.sessionKey.toLowerCase()) === undefined);
  const agents = listAgentIdsWithPrincipal("sandboxed").filter((agentId) => agentMarked.get(agentId) === undefined);
  return chats.length + agents.length;
}

export const migration: PlayerOneMigration = {
  id: "2026-10-21-public-chat-marks",
  introducedIn: "4.0.10",
  kind: "boot-once",
  deferral: () =>
    agentRegistryReadable() ? undefined : "the agent registry cannot be read, so the jailed agents are not known",
  run: ({ db, log }) => {
    ensurePublicChatMarksTable(db);
    // Every jailed agent, a chat or none: its folder's transcripts are public
    // to a reader by file (round 2, S2). The mark hooks run the same sweep
    // again after a registry outage (round 2, N2).
    const marked = markJailedAgentChats(db);
    log.info(`public_chat_marks: ${marked} chat(s) of jailed agents marked`);
  },
  // An unreadable registry lists no jailed agent, which would read as "all
  // marked": never done while it cannot be read.
  verify: ({ db }) => agentRegistryReadable() && unmarkedCount(db) === 0,
};
