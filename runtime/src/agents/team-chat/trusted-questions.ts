/**
 * What the operator's chats asked a trusted contact, so the person's answer finds the chat that asked
 * (`trusted-contact.ts`). One row per question, keyed by the id of the message that asked it, which the runtime minted.
 * An answer uses its question up: a second one to the same message is refused.
 *
 * Kept with the team chat threads, whose messages these are. The words are in the two chats and never here.
 */

import { normalizeSessionKey } from "../../sessions/session-key-utils.js";
import { teamChatStoreDb } from "./thread-store.js";

export type TrustedQuestion = {
  /** The `replyId` of the message that asked. */
  replyId: string;
  askerSessionKey: string;
  contactSessionKey: string;
  askedAt: number;
};

type QuestionRow = {
  reply_id: string;
  asker_session_key: string;
  contact_session_key: string;
  asked_at: number;
};

const SELECT_OPEN = `SELECT reply_id, asker_session_key, contact_session_key, asked_at
  FROM trusted_questions WHERE contact_session_key = ? AND answered_at IS NULL`;

function rowToQuestion(row: QuestionRow): TrustedQuestion {
  return {
    replyId: row.reply_id,
    askerSessionKey: row.asker_session_key,
    contactSessionKey: row.contact_session_key,
    askedAt: row.asked_at,
  };
}

export function recordTrustedQuestion(question: TrustedQuestion): void {
  const db = teamChatStoreDb();
  if (!db) {
    throw new Error("team chat thread store unavailable");
  }
  db.prepare(
    `INSERT INTO trusted_questions (reply_id, asker_session_key, contact_session_key, asked_at)
     VALUES (?, ?, ?, ?) ON CONFLICT(reply_id) DO NOTHING`,
  ).run(
    question.replyId,
    normalizeSessionKey(question.askerSessionKey),
    normalizeSessionKey(question.contactSessionKey),
    question.askedAt,
  );
}

/** The questions a contact's chat has not answered yet, newest first. A store that will not open has none. */
export function listOpenTrustedQuestions(contactSessionKey: string, limit: number): TrustedQuestion[] {
  const rows = teamChatStoreDb()
    ?.prepare(`${SELECT_OPEN} ORDER BY asked_at DESC LIMIT ?`)
    .all(normalizeSessionKey(contactSessionKey), limit) as QuestionRow[] | undefined;
  return (rows ?? []).map(rowToQuestion);
}

/** The open question one of `replyTo` names, asked of this contact's chat by exactly this asker. */
export function findOpenTrustedQuestion(params: {
  replyTo: readonly string[];
  askerSessionKey: string;
  contactSessionKey: string;
}): TrustedQuestion | undefined {
  const statement = teamChatStoreDb()?.prepare(`${SELECT_OPEN} AND asker_session_key = ? AND reply_id = ?`);
  for (const replyId of params.replyTo) {
    const row = statement?.get(
      normalizeSessionKey(params.contactSessionKey),
      normalizeSessionKey(params.askerSessionKey),
      replyId,
    ) as QuestionRow | undefined;
    if (row) {
      return rowToQuestion(row);
    }
  }
  return undefined;
}

/** Drop a question whose message never reached the person. */
export function forgetTrustedQuestion(replyId: string): void {
  teamChatStoreDb()?.prepare("DELETE FROM trusted_questions WHERE reply_id = ?").run(replyId);
}

/** Use the question up. False when another answer already has. */
export function claimTrustedQuestion(replyId: string, now = Date.now()): boolean {
  const result = teamChatStoreDb()
    ?.prepare("UPDATE trusted_questions SET answered_at = ? WHERE reply_id = ? AND answered_at IS NULL")
    .run(now, replyId);
  return Number(result?.changes ?? 0) > 0;
}

/** Give a claimed question back: its answer could not be delivered. */
export function reopenTrustedQuestion(replyId: string): void {
  teamChatStoreDb()?.prepare("UPDATE trusted_questions SET answered_at = NULL WHERE reply_id = ?").run(replyId);
}
