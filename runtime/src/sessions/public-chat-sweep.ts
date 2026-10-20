/**
 * Mark every chat of every agent jailed now, and the agents themselves
 * (`public-chat-marks.ts`). One sweep for two callers: the boot migration
 * `2026-10-21-public-chat-marks`, which marks the chats that existed before
 * marks did, and the mark hooks, which run it again once the registry can be
 * read after an outage, since no chat is marked while it cannot (review of
 * audit item A3, round 2, N2).
 *
 * Each agent's chats are its session store's keys, read once in one statement
 * (no entry is decoded), then marked a page at a time. The migration marks
 * synchronously, inside the runner's own transaction, before any handler
 * runs. The hooks' sweep runs on a live gateway, so it marks each page in one
 * transaction through the write slot and hands the event loop back between
 * pages (review round 3, N1): a public agent with thousands of chats costs a
 * few short writes, not one long stall. A chat that starts while the sweep
 * runs is marked by the hooks themselves. Only a definite registry answer
 * lists an agent as jailed, so a sweep during an outage marks nothing.
 */
import type { DatabaseSync } from "node:sqlite";
import { listAgentIdsWithPrincipal } from "../agents/policy/local-resource-principal.js";
import { loadConfig } from "../config/config.js";
import { resolveStorePath, SessionStore } from "../config/sessions.js";
import { toAgentStoreSessionKey } from "../routing/session-key.js";
import { markPublicAgent, markPublicChat, markPublicChatsTogether } from "./public-chat-marks.js";

/** Chats marked in one transaction, and between two turns of the event loop. */
export const PUBLIC_CHAT_SWEEP_PAGE = 500;

export type JailedAgentChat = { sessionKey: string; agentId: string };

/** Each jailed agent's chats, a page at a time; each store's keys are read when its agent's turn comes. */
function* jailedAgentChatPages(agentIds: readonly string[], pageSize: number): Generator<JailedAgentChat[]> {
  const cfg = loadConfig();
  for (const agentId of agentIds) {
    const keys = SessionStore.keys(resolveStorePath(cfg.session?.store, { agentId }));
    for (let start = 0; start < keys.length; start += pageSize) {
      yield keys.slice(start, start + pageSize).map((requestKey) => ({
        sessionKey: toAgentStoreSessionKey({ agentId, requestKey, mainKey: cfg.session?.mainKey }),
        agentId,
      }));
    }
  }
}

/** Every chat in the session store of every agent jailed now. */
export function listJailedAgentChats(): JailedAgentChat[] {
  return [...jailedAgentChatPages(listAgentIdsWithPrincipal("sandboxed"), PUBLIC_CHAT_SWEEP_PAGE)].flat();
}

/** Mark every jailed agent and each of its chats, on a migration's connection inside its transaction. Returns the chats marked. */
export function markJailedAgentChats(db: DatabaseSync): number {
  const agentIds = listAgentIdsWithPrincipal("sandboxed");
  for (const agentId of agentIds) {
    markPublicAgent({ agentId }, db);
  }
  let marked = 0;
  for (const page of jailedAgentChatPages(agentIds, PUBLIC_CHAT_SWEEP_PAGE)) {
    for (const chat of page) {
      markPublicChat(chat, db);
    }
    marked += page.length;
  }
  return marked;
}

const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * The same sweep on a live gateway: the agents, then each page of chats, each
 * in a transaction of its own, with the event loop handed back before every
 * one. A failure stops the sweep; the pages already written stay marked.
 * Returns the chats marked.
 */
export async function markJailedAgentChatsPaged(opts: { pageSize?: number } = {}): Promise<number> {
  await nextTurn();
  const agentIds = listAgentIdsWithPrincipal("sandboxed");
  await markPublicChatsTogether({ agentIds, chats: [] });
  let marked = 0;
  for (const page of jailedAgentChatPages(agentIds, Math.max(1, opts.pageSize ?? PUBLIC_CHAT_SWEEP_PAGE))) {
    await nextTurn();
    await markPublicChatsTogether({ chats: page });
    marked += page.length;
  }
  return marked;
}
