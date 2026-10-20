/**
 * Which chats were ever public: a sticky mark per chat, in `1p.db` (review of
 * audit item A3, S5).
 *
 * A chat counts as public while its agent is jailed. Without a record, deleting
 * a public agent or switching its sandbox off made its visitors' words ordinary
 * chat for main's search and session tools. So a chat is marked the first time
 * the runtime sees its agent jailed (`public-chat-mark-hooks.ts`, at the start
 * of a run and on every message written), the boot migration
 * `2026-10-21-public-chat-marks` marks every chat of every agent jailed then,
 * and a marked chat stays public whatever happens to its agent later.
 *
 * Only a definite `jailed` marks: an unreadable registry already counts every
 * agent as jailed for reading, and marking on that guess would make the
 * operator's own chats public for good. The mark is never removed; a chat
 * that is purged leaves a row nobody reads.
 *
 * The DDL has one owner, this module: the migration and the first use on a
 * connection run it.
 */
import type { DatabaseSync } from "node:sqlite";
import { getPlayerOneDb } from "../player-one-db/database.js";

export const PUBLIC_CHAT_MARKS_TABLE = "public_chat_marks";

/** Every column, in table order; the migration's `verify` reads this list. */
export const PUBLIC_CHAT_MARKS_COLUMNS = ["session_key", "agent_id", "session_id", "marked_at"] as const;

export const PUBLIC_CHAT_MARKS_DDL = `
  CREATE TABLE IF NOT EXISTS ${PUBLIC_CHAT_MARKS_TABLE} (
    session_key TEXT PRIMARY KEY CHECK (length(session_key) BETWEEN 1 AND 512),
    agent_id    TEXT NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 128),
    session_id  TEXT CHECK (session_id IS NULL OR length(session_id) BETWEEN 1 AND 256),
    marked_at   INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_public_chat_marks_session
    ON ${PUBLIC_CHAT_MARKS_TABLE}(agent_id, session_id);
`;

export function ensurePublicChatMarksTable(db: DatabaseSync): void {
  db.exec(PUBLIC_CHAT_MARKS_DDL);
}

/** Does the table exist with every column? Answered from the schema. */
export function publicChatMarksTableMatches(db: DatabaseSync): boolean {
  const columns = new Set(
    (db.prepare(`PRAGMA table_info(${PUBLIC_CHAT_MARKS_TABLE})`).all() as Array<{ name: string }>).map(
      (row) => row.name,
    ),
  );
  return PUBLIC_CHAT_MARKS_COLUMNS.every((column) => columns.has(column));
}

let connection: DatabaseSync | null = null;

function marksDatabase(): DatabaseSync {
  const db = getPlayerOneDb();
  if (db !== connection) {
    ensurePublicChatMarksTable(db);
    connection = db;
  }
  return db;
}

/** Keys this process has already marked, so a busy chat writes its mark once. */
const MARKED_HERE = new Set<string>();
const MARKED_HERE_MAX = 10_000;

/**
 * Record that this chat is a public agent's. Idempotent. `db` is a migration's
 * connection, inside its transaction: then nothing is remembered here, since
 * the transaction may still roll back.
 */
export function markPublicChat(
  params: { sessionKey: string; agentId: string; sessionId?: string; nowMs?: number },
  db?: DatabaseSync,
): void {
  const sessionKey = params.sessionKey.trim().toLowerCase();
  if (!sessionKey || (!db && MARKED_HERE.has(sessionKey))) {
    return;
  }
  (db ?? marksDatabase())
    .prepare(
      `INSERT INTO ${PUBLIC_CHAT_MARKS_TABLE} (session_key, agent_id, session_id, marked_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(session_key) DO UPDATE SET session_id = COALESCE(${PUBLIC_CHAT_MARKS_TABLE}.session_id, excluded.session_id)`,
    )
    .run(sessionKey, params.agentId.trim().toLowerCase(), params.sessionId?.trim() || null, params.nowMs ?? Date.now());
  if (db) {
    return;
  }
  if (MARKED_HERE.size >= MARKED_HERE_MAX) {
    MARKED_HERE.clear();
  }
  MARKED_HERE.add(sessionKey);
}

/** Was this chat ever a public agent's? False when the store cannot be read. */
export function isMarkedPublicChat(sessionKey: string): boolean {
  try {
    return (
      marksDatabase()
        .prepare(`SELECT 1 FROM ${PUBLIC_CHAT_MARKS_TABLE} WHERE session_key = ?`)
        .get(sessionKey.trim().toLowerCase()) !== undefined
    );
  } catch {
    return false;
  }
}

/** The same question for a transcript known by its agent and session id (a file read). */
export function isMarkedPublicSession(agentId: string, sessionId: string): boolean {
  try {
    return (
      marksDatabase()
        .prepare(`SELECT 1 FROM ${PUBLIC_CHAT_MARKS_TABLE} WHERE agent_id = ? AND session_id = ?`)
        .get(agentId.trim().toLowerCase(), sessionId.trim()) !== undefined
    );
  } catch {
    return false;
  }
}

/** For tests that swap the database: forget what this process wrote. */
export function resetPublicChatMarksForTests(): void {
  MARKED_HERE.clear();
  connection = null;
}
