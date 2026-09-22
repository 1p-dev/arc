/**
 * Until when another instance may tell a chat that a late reply is ready.
 *
 * A BASIC GUARD AND NOTHING MORE (operator ruling, 2026-09-21). One timestamp on
 * the local session, `a2aRepliesAllowedUntil`. It is PASSIVE: nothing fires when
 * it passes, no timer holds it and no sweep reads it. It is compared with now in
 * exactly one place, when a poke arrives (`reply-poke.ts`), and a poke outside
 * it does nothing. On the session so that it survives a restart.
 *
 * WHO MOVES IT. Every send into a conversation with another instance extends it
 * to a day from now. The teammate tool's `wait` for a remote agent sets it to
 * what the agent asked for, up to a week, and zero closes it. Stop closes it.
 * Revocation needs no write: `isA2aReplyWindowOpen` is asked about a
 * conversation, and one that is no longer active is closed whatever the
 * timestamp says.
 *
 * WHAT IT BOUNDS. The poke's address is its only credential, so without this a
 * leaked address could make this instance ask the other one for replies for
 * ever. With it, a peer's words wake a local agent only while that agent, or the
 * person in the chat, is still expecting an answer.
 */

import { updateSessionStoreEntry } from "../../config/sessions/store.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import type { A2aContext } from "../store/types.js";

/** What every send allows: a day. */
export const A2A_REPLY_WINDOW_SEND_MS = 24 * 60 * 60 * 1000;
/** The most `wait` may ask for: a week. */
export const A2A_REPLY_WINDOW_MAX_MS = 7 * 24 * 60 * 60 * 1000;

async function write(sessionKey: string, next: (current: number) => number): Promise<number | null> {
  const loaded = loadSessionEntry(sessionKey);
  if (!loaded.entry) {
    return null;
  }
  let until: number | null = null;
  await updateSessionStoreEntry({
    storePath: loaded.storePath,
    sessionKey: loaded.canonicalKey,
    update: async (entry) => {
      until = next(entry.a2aRepliesAllowedUntil ?? 0);
      return until === (entry.a2aRepliesAllowedUntil ?? 0) ? null : { a2aRepliesAllowedUntil: until };
    },
  });
  return until;
}

/** A send went out: replies are welcome for at least a day. Never shortens a longer wait. */
export async function extendA2aReplyWindowForSend(
  sessionKey: string,
  now: () => number = Date.now,
): Promise<number | null> {
  return await write(sessionKey, (current) => Math.max(current, now() + A2A_REPLY_WINDOW_SEND_MS));
}

/**
 * Set the window to `forMs` from now, clamped to a week. Zero closes it.
 *
 * Answers when it now ends, or null for a chat with no session record.
 */
export async function setA2aReplyWindow(params: {
  sessionKey: string;
  forMs: number;
  now?: () => number;
}): Promise<number | null> {
  const now = params.now ?? Date.now;
  const forMs = Number.isFinite(params.forMs) ? Math.min(Math.max(0, params.forMs), A2A_REPLY_WINDOW_MAX_MS) : 0;
  return await write(params.sessionKey, () => (forMs === 0 ? 0 : now() + forMs));
}

/** Stop was pressed in this chat: no late reply is wanted any more. */
export async function closeA2aReplyWindow(sessionKey: string): Promise<void> {
  await write(sessionKey, () => 0);
}

/**
 * May a poke about this conversation be honoured now? The one comparison.
 *
 * A conversation that is not ours as client, or that revocation or a deleted
 * chat has ended, is closed before the timestamp is read.
 */
export function isA2aReplyWindowOpen(context: A2aContext, now: () => number = Date.now): boolean {
  if (context.state !== "active" || context.role !== "client") {
    return false;
  }
  const until = loadSessionEntry(context.localSessionKey).entry?.a2aRepliesAllowedUntil;
  return typeof until === "number" && until > now();
}
