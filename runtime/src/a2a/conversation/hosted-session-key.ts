/**
 * The one digest a hosted chat and its conversations are named by here.
 *
 * A chat another instance started is keyed `agent:<id>:a2a:<digest>`, where the
 * digest is of the conversation that OPENED it (`admission.ts`). A chat that
 * holds several conversations (a team room) still has the key of its first,
 * and every later one joins it under the same key.
 *
 * `a2aConversationRef` is that digest on its own: an opaque name for one
 * conversation that says nothing about the connection or the peer's own id, so
 * it can ride a transcript row (`TeamChatRecord.toConversation`) where the
 * conversation key, which carries the grant and the peer's context id, must
 * not. A leaf, so the row's reader (`peer-send.ts`) can ask it without the
 * admission graph.
 */

import crypto from "node:crypto";

/** An opaque name for one conversation: the first 16 hex of the digest of its key. */
export function a2aConversationRef(contextKey: string): string {
  return crypto.createHash("sha256").update(contextKey).digest("hex").slice(0, 16);
}

/** The chat one hosted conversation opened. Derived, so a retry finds it. */
export function a2aHostedSessionKey(params: { localAgentId: string; contextKey: string }): string {
  return `agent:${params.localAgentId}:a2a:${a2aConversationRef(params.contextKey)}`;
}

/**
 * Is this the conversation that opened this chat? No store read: the chat's
 * key was minted from it. Before a chat could hold several, every hosted
 * chat's one conversation was its opener, which is what lets a row written then
 * (with no `toConversation`) be read as addressed to it.
 */
export function isA2aOpeningConversation(localSessionKey: string, contextKey: string): boolean {
  return localSessionKey.endsWith(`:a2a:${a2aConversationRef(contextKey)}`);
}
