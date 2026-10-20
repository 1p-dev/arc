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
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getPlayerOneDb, runPlayerOneDbWrite } from "../player-one-db/database.js";

const log = createSubsystemLogger("public-chat-marks");

export const PUBLIC_CHAT_MARKS_TABLE = "public_chat_marks";

/**
 * Agents ever seen jailed, one row each (review of A3, round 2, S2). A
 * transcript read by its file cannot be tied to one chat with certainty: a
 * chat goes through several sessions (a reset, a rotation), and topic and
 * fork files are named after more than the session id. So a file in the
 * folder of an agent that was ever jailed counts as public, whatever the
 * agent is now; chats read by their key keep the finer per-chat mark.
 */
export const PUBLIC_AGENT_MARKS_TABLE = "public_agent_marks";

/** Every column, in table order; the migration's `verify` reads this list. */
export const PUBLIC_CHAT_MARKS_COLUMNS = ["session_key", "agent_id", "session_id", "marked_at"] as const;
export const PUBLIC_AGENT_MARKS_COLUMNS = ["agent_id", "marked_at"] as const;

export const PUBLIC_CHAT_MARKS_DDL = `
  CREATE TABLE IF NOT EXISTS ${PUBLIC_CHAT_MARKS_TABLE} (
    session_key TEXT PRIMARY KEY CHECK (length(session_key) BETWEEN 1 AND 512),
    agent_id    TEXT NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 128),
    session_id  TEXT CHECK (session_id IS NULL OR length(session_id) BETWEEN 1 AND 256),
    marked_at   INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_public_chat_marks_session
    ON ${PUBLIC_CHAT_MARKS_TABLE}(agent_id, session_id);
  CREATE TABLE IF NOT EXISTS ${PUBLIC_AGENT_MARKS_TABLE} (
    agent_id  TEXT PRIMARY KEY CHECK (length(agent_id) BETWEEN 1 AND 128),
    marked_at INTEGER NOT NULL
  );
`;

export function ensurePublicChatMarksTable(db: DatabaseSync): void {
  db.exec(PUBLIC_CHAT_MARKS_DDL);
}

function tableHas(db: DatabaseSync, table: string, wanted: readonly string[]): boolean {
  const columns = new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name),
  );
  return wanted.every((column) => columns.has(column));
}

/** Do both tables exist with every column? Answered from the schema. */
export function publicChatMarksTableMatches(db: DatabaseSync): boolean {
  return (
    tableHas(db, PUBLIC_CHAT_MARKS_TABLE, PUBLIC_CHAT_MARKS_COLUMNS) &&
    tableHas(db, PUBLIC_AGENT_MARKS_TABLE, PUBLIC_AGENT_MARKS_COLUMNS)
  );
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
  const target = db ?? marksDatabase();
  const agentId = params.agentId.trim().toLowerCase();
  const nowMs = params.nowMs ?? Date.now();
  target
    .prepare(
      `INSERT INTO ${PUBLIC_CHAT_MARKS_TABLE} (session_key, agent_id, session_id, marked_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(session_key) DO NOTHING`,
    )
    .run(sessionKey, agentId, params.sessionId?.trim() || null, nowMs);
  markPublicAgent({ agentId, nowMs }, target);
  if (!db) {
    rememberMarked(sessionKey);
  }
}

function rememberMarked(sessionKey: string): void {
  if (MARKED_HERE.size >= MARKED_HERE_MAX) {
    MARKED_HERE.clear();
  }
  MARKED_HERE.add(sessionKey);
}

/**
 * Mark these agents and chats in one transaction, through the write slot: the
 * hooks' sweep, a page at a time (`public-chat-sweep.ts`, review of A3, round
 * 3, N1). One commit for the page, and a competing writer is waited out on
 * the event loop's terms rather than inside SQLite. Idempotent.
 */
export async function markPublicChatsTogether(params: {
  chats: ReadonlyArray<{ sessionKey: string; agentId: string }>;
  agentIds?: readonly string[];
}): Promise<void> {
  const chats = params.chats.filter((chat) => !MARKED_HERE.has(chat.sessionKey.trim().toLowerCase()));
  const agentIds = params.agentIds ?? [];
  if (chats.length === 0 && agentIds.length === 0) {
    return;
  }
  // The tables in place before the slot: their first-use DDL is a write of its
  // own and must not sit inside a run the slot may retry.
  const db = marksDatabase();
  const nowMs = Date.now();
  await runPlayerOneDbWrite(() => {
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const agentId of agentIds) {
        markPublicAgent({ agentId, nowMs }, db);
      }
      for (const chat of chats) {
        markPublicChat({ ...chat, nowMs }, db);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
  for (const chat of chats) {
    rememberMarked(chat.sessionKey.trim().toLowerCase());
  }
}

let readFailureLogged = false;

/**
 * What the store says of one chat or one agent. `unreadable` when `1p.db`
 * cannot be read (review of A3, round 2, N1), and the caller decides what that
 * means: a reader fails closed and takes the chat as public, a writer of a
 * lasting record records no guess, and a reader's wording names the cause
 * (round 3, N2). Logged once per process, with the error and nothing of any
 * chat.
 */
export type PublicMarkRead = "marked" | "unmarked" | "unreadable";

function unreadable(error: unknown): "unreadable" {
  if (!readFailureLogged) {
    readFailureLogged = true;
    log.warn(`evt=public-chat-marks-unreadable: ${error instanceof Error ? error.message : String(error)}`);
  }
  return "unreadable";
}

function readMark(table: string, column: string, value: string): PublicMarkRead {
  try {
    const row = marksDatabase().prepare(`SELECT 1 FROM ${table} WHERE ${column} = ?`).get(value.trim().toLowerCase());
    return row === undefined ? "unmarked" : "marked";
  } catch (error) {
    return unreadable(error);
  }
}

/** Was this chat ever a public agent's, as far as the store can say? */
export function readPublicChatMark(sessionKey: string): PublicMarkRead {
  return readMark(PUBLIC_CHAT_MARKS_TABLE, "session_key", sessionKey);
}

/**
 * Every agent ever seen jailed, a deleted one included: for a transcript file
 * in a session store folder agents share (`transcript-read-gate.ts`).
 */
export function listPublicAgentMarks(): string[] | "unreadable" {
  try {
    const rows = marksDatabase().prepare(`SELECT agent_id FROM ${PUBLIC_AGENT_MARKS_TABLE}`).all() as Array<{
      agent_id: string;
    }>;
    return rows.map((row) => row.agent_id);
  } catch (error) {
    return unreadable(error);
  }
}

/** Was this agent ever seen jailed, as far as the store can say? */
export function readPublicAgentMark(agentId: string): PublicMarkRead {
  return readMark(PUBLIC_AGENT_MARKS_TABLE, "agent_id", agentId);
}

/**
 * Was this chat ever a public agent's? `whenUnreadable` is the answer when the
 * store cannot be read: public by default, so a reader fails closed; the
 * search index's lasting flag passes `false`, since a guess is no record.
 */
export function isMarkedPublicChat(sessionKey: string, whenUnreadable = true): boolean {
  const mark = readPublicChatMark(sessionKey);
  return mark === "unreadable" ? whenUnreadable : mark === "marked";
}

/** Record that this agent was seen jailed. Idempotent; `db` as for `markPublicChat`. */
export function markPublicAgent(params: { agentId: string; nowMs?: number }, db?: DatabaseSync): void {
  const agentId = params.agentId.trim().toLowerCase();
  if (!agentId) {
    return;
  }
  (db ?? marksDatabase())
    .prepare(
      `INSERT INTO ${PUBLIC_AGENT_MARKS_TABLE} (agent_id, marked_at) VALUES (?, ?) ON CONFLICT(agent_id) DO NOTHING`,
    )
    .run(agentId, params.nowMs ?? Date.now());
}

/**
 * Was this agent ever seen jailed? For a transcript read by its file, in the
 * agent's folder. Yes when the store cannot be read: a reader fails closed.
 */
export function wasAgentEverPublic(agentId: string): boolean {
  return readPublicAgentMark(agentId) !== "unmarked";
}

/** For tests that swap the database: forget what this process wrote. */
export function resetPublicChatMarksForTests(): void {
  MARKED_HERE.clear();
  connection = null;
  readFailureLogged = false;
}
