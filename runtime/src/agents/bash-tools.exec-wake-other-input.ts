import type { DatabaseSync } from "node:sqlite";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { heldInboxRowSql } from "./session-input/inbox-held.js";

/** Every delivery of a background command's exit, single or in a summary, has a key that starts like this. */
const EXEC_EXIT_KEY_GLOB = "exec-completion*";

/**
 * Whether anything but its own background commands' exits reached the chat
 * after `sinceMs`: an input that was handled, one still waiting, a message a
 * person wrote in the web chat, or one the owner wrote on a channel. A channel
 * message from somebody else leaves no time in the database
 * (`noteTurnMessage`).
 *
 * The unary plus keeps SQLite on the `completed_at` index. `sinceMs` is never
 * more than an hour back, while a busy chat has months of receipts.
 */
export function readOtherInputSince(db: DatabaseSync, sessionKey: string, sinceMs: number): boolean {
  const sinceIso = new Date(sinceMs).toISOString();
  const row = db
    .prepare(
      `SELECT
         EXISTS (SELECT 1 FROM session_input_receipts
                  WHERE completed_at > ? AND +session_key = ? AND idempotency_key NOT GLOB ?)
         OR EXISTS (SELECT 1 FROM session_input_queue
                  WHERE session_key = ? AND created_at > ? AND idempotency_key NOT GLOB ?
                    AND NOT ${heldInboxRowSql("session_input_queue")})
         OR EXISTS (SELECT 1 FROM session_index
                  WHERE sessionKey = ? AND lastExternalUserAt > ?)
         OR EXISTS (SELECT 1 FROM session_operator_last
                  WHERE session_key = ? AND last_at > ?) AS found`,
    )
    .get(
      sinceMs,
      sessionKey,
      EXEC_EXIT_KEY_GLOB,
      sessionKey,
      sinceMs,
      EXEC_EXIT_KEY_GLOB,
      sessionKey,
      sinceIso,
      sessionKey,
      sinceIso,
    ) as { found?: unknown } | undefined;
  return Number(row?.found ?? 0) === 1;
}

const NOTE_KEPT_MS = 60 * 60_000;

const turnMessageAt = resolveGlobalSingleton(
  Symbol.for("player-one.exec-wake-turn-messages.v1"),
  () => new Map<string, number>(),
);

/**
 * Notes that a message is starting a turn in the chat, whoever wrote it and on
 * whatever channel. Kept in memory for an hour, as the gap it shortens is.
 */
export function noteTurnMessage(sessionKey: string, now = Date.now()): void {
  for (const [key, at] of turnMessageAt) {
    if (now - at > NOTE_KEPT_MS) {
      turnMessageAt.delete(key);
    }
  }
  turnMessageAt.set(sessionKey, now);
}

/**
 * Whether a message started a turn after `sinceMs`, or the live database shows
 * other input. A database that cannot be read never makes a chat wait longer.
 */
export function hasOtherInputSince(sessionKey: string, sinceMs: number): boolean {
  if ((turnMessageAt.get(sessionKey) ?? 0) > sinceMs) {
    return true;
  }
  try {
    return readOtherInputSince(getPlayerOneDb(), sessionKey, sinceMs);
  } catch {
    return true;
  }
}
