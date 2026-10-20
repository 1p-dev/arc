import { randomUUID } from "node:crypto";
/**
 * What sandboxed agents record for their owner: one row per suggestion in
 * `1p.db`, never a file in the agent's workspace (operator ruling, 2026-10-20,
 * item A6 of the public sandbox audit).
 *
 * WHY ROWS. Suggestions used to be appended to `SUGGESTIONS.md` as Markdown, so
 * a visitor could talk the agent into writing text shaped like the file's own
 * entry headers (`## <date> -- main -- request -- ...`) and the owner, reading
 * the file, met it as one more entry. The file had no bound either, and every
 * append re-uploaded the whole jail. Here each column is its own value: the
 * agent and the chat come from the run, never from the text; the kind is one
 * of three words and the topic a slug; the text is plain text, capped, and
 * nothing in it can become structure.
 *
 * CAPS. One chat may record `SUGGESTIONS_PER_SESSION_MAX` in its life, and an
 * agent may hold `SUGGESTIONS_PENDING_PER_AGENT_MAX` the owner has not looked
 * at yet, so a stranger, or many, cannot grow the table: the owner marking
 * entries reviewed or dismissed is what makes room. Both are checked in the
 * insert itself, one statement, so two chats racing for the last place cannot
 * both have it. Rows imported from the old file (`source = 'imported'`) are a
 * one-time, bounded import and count towards neither.
 *
 * TRUST. Every row is a public visitor's words as an agent summarised them.
 * The owner reads them only through `owner-view.ts`, which fences each one.
 *
 * The DDL has one owner, this module: migration `2026-10-20-sandbox-suggestions`
 * and the first use on a connection run it.
 */
import type { DatabaseSync } from "node:sqlite";
import { getPlayerOneDb, runPlayerOneDbWrite } from "../../../player-one-db/database.js";

export const SANDBOX_SUGGESTIONS_TABLE = "sandbox_suggestions";

export const SUGGESTION_KINDS = ["observation", "request", "question"] as const;
export type SuggestionKind = (typeof SUGGESTION_KINDS)[number];

export const SUGGESTION_STATUSES = ["new", "reviewed", "dismissed"] as const;
export type SuggestionStatus = (typeof SUGGESTION_STATUSES)[number];

export type SuggestionSource = "tool" | "imported";

/** A topic is a slug: lowercase, starts with a letter, 2 to 64 characters. */
export const SUGGESTION_TOPIC_RE = /^[a-z][a-z0-9_-]{1,63}$/;
export const SUGGESTION_TEXT_MIN_CHARS = 10;
export const SUGGESTION_TEXT_MAX_CHARS = 2000;
export const SUGGESTIONS_PER_SESSION_MAX = 10;
export const SUGGESTIONS_PENDING_PER_AGENT_MAX = 200;

/** Every column, in table order; the migration's `verify` reads this list. */
export const SANDBOX_SUGGESTIONS_COLUMNS = [
  "id",
  "agent_id",
  "session_key",
  "kind",
  "topic",
  "text",
  "source",
  "status",
  "created_at",
  "status_changed_at",
] as const;

export const SANDBOX_SUGGESTIONS_DDL = `
  CREATE TABLE IF NOT EXISTS ${SANDBOX_SUGGESTIONS_TABLE} (
    id                TEXT PRIMARY KEY,
    agent_id          TEXT NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 128),
    session_key       TEXT CHECK (session_key IS NULL OR length(session_key) BETWEEN 1 AND 512),
    kind              TEXT NOT NULL CHECK (kind IN ('observation', 'request', 'question')),
    topic             TEXT NOT NULL CHECK (length(topic) BETWEEN 2 AND 64),
    text              TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND ${SUGGESTION_TEXT_MAX_CHARS}),
    source            TEXT NOT NULL CHECK (source IN ('tool', 'imported')),
    status            TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'reviewed', 'dismissed')),
    created_at        INTEGER NOT NULL,
    status_changed_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_sandbox_suggestions_agent
    ON ${SANDBOX_SUGGESTIONS_TABLE}(agent_id, status, created_at);
  CREATE INDEX IF NOT EXISTS idx_sandbox_suggestions_session
    ON ${SANDBOX_SUGGESTIONS_TABLE}(agent_id, session_key);
`;

export type SandboxSuggestion = {
  id: string;
  agentId: string;
  sessionKey: string | null;
  kind: SuggestionKind;
  topic: string;
  text: string;
  source: SuggestionSource;
  status: SuggestionStatus;
  createdAtMs: number;
  statusChangedAtMs: number | null;
};

type Row = {
  id: string;
  agent_id: string;
  session_key: string | null;
  kind: SuggestionKind;
  topic: string;
  text: string;
  source: SuggestionSource;
  status: SuggestionStatus;
  created_at: number;
  status_changed_at: number | null;
};

export function ensureSandboxSuggestionsTable(db: DatabaseSync): void {
  db.exec(SANDBOX_SUGGESTIONS_DDL);
}

/** Does the table exist with every column? Answered from the schema. */
export function sandboxSuggestionsTableMatches(db: DatabaseSync): boolean {
  const columns = new Set(
    (db.prepare(`PRAGMA table_info(${SANDBOX_SUGGESTIONS_TABLE})`).all() as Array<{ name: string }>).map(
      (row) => row.name,
    ),
  );
  return SANDBOX_SUGGESTIONS_COLUMNS.every((column) => columns.has(column));
}

let connection: DatabaseSync | null = null;

/** The main db, its table in place on first use of each connection. */
function database(): DatabaseSync {
  const db = getPlayerOneDb();
  if (db !== connection) {
    ensureSandboxSuggestionsTable(db);
    connection = db;
  }
  return db;
}

function toSuggestion(row: Row): SandboxSuggestion {
  return {
    id: row.id,
    agentId: row.agent_id,
    sessionKey: row.session_key,
    kind: row.kind,
    topic: row.topic,
    text: row.text,
    source: row.source,
    status: row.status,
    createdAtMs: Number(row.created_at),
    statusChangedAtMs: row.status_changed_at === null ? null : Number(row.status_changed_at),
  };
}

/**
 * Plain text, as stored: line endings made `\n`, every other control character
 * and every bidirectional override dropped (a terminal escape, a NUL or a
 * right-to-left override means nothing to the owner and can hide or reorder
 * text in front of them), surrounding whitespace trimmed.
 */
export function plainSuggestionText(raw: string): string {
  let out = "";
  for (const character of raw.replace(/\r\n?/g, "\n")) {
    if (!isDroppedCharacter(character.codePointAt(0) ?? 0)) {
      out += character;
    }
  }
  return out.trim();
}

/** A C0 control other than tab and newline, DEL, or a bidirectional embedding, override or isolate. */
function isDroppedCharacter(code: number): boolean {
  return (
    (code < 0x20 && code !== 0x09 && code !== 0x0a) ||
    code === 0x7f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

export type RecordSuggestionResult =
  | { ok: true; id: string }
  | { ok: false; reason: "session_limit_reached" | "agent_limit_reached" };

/**
 * Store one suggestion from a tool call, unless a cap is full. The caller has
 * validated the kind, the topic and the text's length; the table refuses any
 * of them otherwise.
 */
export async function recordSandboxSuggestion(params: {
  agentId: string;
  sessionKey: string | null;
  kind: SuggestionKind;
  topic: string;
  text: string;
  nowMs: number;
}): Promise<RecordSuggestionResult> {
  const id = randomUUID();
  const inserted = await runPlayerOneDbWrite(
    () =>
      database()
        .prepare(
          `INSERT INTO ${SANDBOX_SUGGESTIONS_TABLE}
             (id, agent_id, session_key, kind, topic, text, source, status, created_at)
           SELECT ?, ?, ?, ?, ?, ?, 'tool', 'new', ?
            WHERE (SELECT COUNT(*) FROM ${SANDBOX_SUGGESTIONS_TABLE}
                    WHERE agent_id = ? AND session_key IS ? AND source = 'tool') < ?
              AND (SELECT COUNT(*) FROM ${SANDBOX_SUGGESTIONS_TABLE}
                    WHERE agent_id = ? AND source = 'tool' AND status = 'new') < ?`,
        )
        .run(
          id,
          params.agentId,
          params.sessionKey,
          params.kind,
          params.topic,
          params.text,
          params.nowMs,
          params.agentId,
          params.sessionKey,
          SUGGESTIONS_PER_SESSION_MAX,
          params.agentId,
          SUGGESTIONS_PENDING_PER_AGENT_MAX,
        ).changes,
  );
  if (Number(inserted) === 1) {
    return { ok: true, id };
  }
  return {
    ok: false,
    reason: sessionFull(params.agentId, params.sessionKey) ? "session_limit_reached" : "agent_limit_reached",
  };
}

function sessionFull(agentId: string, sessionKey: string | null): boolean {
  const row = database()
    .prepare(
      `SELECT COUNT(*) AS n FROM ${SANDBOX_SUGGESTIONS_TABLE} WHERE agent_id = ? AND session_key IS ? AND source = 'tool'`,
    )
    .get(agentId, sessionKey) as { n: number };
  return Number(row.n) >= SUGGESTIONS_PER_SESSION_MAX;
}

/** One agent's suggestions, newest first, optionally of one status, at most `limit`. */
export function listSandboxSuggestions(params: { agentId: string; status?: SuggestionStatus; limit: number }): {
  suggestions: SandboxSuggestion[];
  total: number;
} {
  const where = params.status ? "agent_id = ? AND status = ?" : "agent_id = ?";
  const args = params.status ? [params.agentId, params.status] : [params.agentId];
  const db = database();
  const rows = db
    .prepare(`SELECT * FROM ${SANDBOX_SUGGESTIONS_TABLE} WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT ?`)
    .all(...args, params.limit) as Row[];
  const total = db.prepare(`SELECT COUNT(*) AS n FROM ${SANDBOX_SUGGESTIONS_TABLE} WHERE ${where}`).get(...args) as {
    n: number;
  };
  return { suggestions: rows.map(toSuggestion), total: Number(total.n) };
}

/** Mark some of ONE agent's suggestions; ids of another agent's rows change nothing. Returns how many changed. */
export async function setSandboxSuggestionStatus(params: {
  agentId: string;
  ids: readonly string[];
  status: SuggestionStatus;
  nowMs: number;
}): Promise<number> {
  if (params.ids.length === 0) {
    return 0;
  }
  const placeholders = params.ids.map(() => "?").join(", ");
  const changed = await runPlayerOneDbWrite(
    () =>
      database()
        .prepare(
          `UPDATE ${SANDBOX_SUGGESTIONS_TABLE} SET status = ?, status_changed_at = ?
            WHERE agent_id = ? AND id IN (${placeholders}) AND status <> ?`,
        )
        .run(params.status, params.nowMs, params.agentId, ...params.ids, params.status).changes,
  );
  return Number(changed);
}

/** A deleted agent's suggestions go with it, so a new agent of the same id starts empty. */
export function forgetSandboxSuggestions(agentId: string): void {
  database().prepare(`DELETE FROM ${SANDBOX_SUGGESTIONS_TABLE} WHERE agent_id = ?`).run(agentId);
}

/**
 * Insert rows imported from an old `SUGGESTIONS.md`, on the migration runner's
 * connection and inside its transaction. Ids are derived from the content, so
 * a row already present is skipped and a second import adds nothing.
 */
export function insertImportedSandboxSuggestions(
  db: DatabaseSync,
  rows: ReadonlyArray<Pick<SandboxSuggestion, "id" | "agentId" | "kind" | "topic" | "text" | "createdAtMs">>,
): number {
  ensureSandboxSuggestionsTable(db);
  const insert = db.prepare(
    `INSERT OR IGNORE INTO ${SANDBOX_SUGGESTIONS_TABLE}
       (id, agent_id, session_key, kind, topic, text, source, status, created_at)
     VALUES (?, ?, NULL, ?, ?, ?, 'imported', 'new', ?)`,
  );
  let inserted = 0;
  for (const row of rows) {
    inserted += Number(insert.run(row.id, row.agentId, row.kind, row.topic, row.text, row.createdAtMs).changes);
  }
  return inserted;
}

/** Which of these ids are stored. For the migration's `verify`, which may run before the table exists. */
export function storedSandboxSuggestionIds(db: DatabaseSync, ids: readonly string[]): Set<string> {
  const found = new Set<string>();
  if (!sandboxSuggestionsTableMatches(db)) {
    return found;
  }
  const select = db.prepare(`SELECT id FROM ${SANDBOX_SUGGESTIONS_TABLE} WHERE id = ?`);
  for (const id of ids) {
    if (select.get(id)) {
      found.add(id);
    }
  }
  return found;
}
