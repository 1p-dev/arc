import * as fs from "node:fs";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { resolveStateDir } from "../paths.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { requireNodeSqlite } from "../../memory/sqlite.js";
import type { SessionEntry } from "./types.js";

/**
 * The gateway session-metadata store, row-addressable in SQLite.
 *
 * Replaces the per-agent `sessions.json` whole-file rewrite (measured at ~1s of
 * event-loop-blocking CPU per write on a 17MB / ~1800-session store, growing
 * forever). Here a single-session read or write is one indexed row op, O(1) and
 * sub-millisecond regardless of how many thousand sessions exist.
 *
 * Design mirrors the Model Router store (`agents/routing/store.ts`): node:sqlite
 * (sync, fast point queries), WAL, one shared file `<state>/sessions.db`, the
 * gateway process is the single writer, and the store is fail-open -- if SQLite
 * is unavailable the gateway must keep booting (callers fall back to the legacy
 * file path). See planning/session-store-db-migration.md.
 *
 * Schema is hybrid: a few indexed columns for what maintenance/queries filter or
 * sort on (`updated_at`, `session_id`), plus the full `SessionEntry` as a
 * `data_json` blob. A write serialises ONE small entry, never the whole store.
 *
 * Rows are namespaced by `agent_id` so one DB holds every agent's sessions; the
 * namespace is derived from the per-agent `storePath` the existing API passes.
 */

const log = createSubsystemLogger("sessions/db");

const SCHEMA_VERSION = 1;

export type SessionDbRow = { sessionKey: string; entry: SessionEntry };

type StoreState = {
  db: DatabaseSync;
  statements: Map<string, ReturnType<DatabaseSync["prepare"]>>;
};

let state: StoreState | null = null;
let openFailed = false;
let dbPathOverride: string | null = null;

/** Test hook: point the store at a temp file or :memory: (null = default). */
export function setSessionsDbPathForTests(p: string | null): void {
  closeSessionsDb();
  dbPathOverride = p;
  openFailed = false;
}

export function closeSessionsDb(): void {
  try {
    state?.db.close();
  } catch {
    // already closed
  }
  state = null;
}

/** Allow a retry after a failed open (called from the cache-flush path). */
export function resetSessionsDbFailure(): void {
  openFailed = false;
}

function sessionsDbPath(): string {
  if (dbPathOverride) {
    return dbPathOverride;
  }
  // Hermetic tests never touch a developer's real sessions.db.
  if (process.env.VITEST || process.env.OPENCLAW_TEST_FAST === "1") {
    return ":memory:";
  }
  return path.join(resolveStateDir(), "sessions.db");
}

function migrate(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      agent_id     TEXT NOT NULL,
      session_key  TEXT NOT NULL,
      session_id   TEXT,
      updated_at   INTEGER NOT NULL DEFAULT 0,
      data_json    TEXT NOT NULL,
      PRIMARY KEY (agent_id, session_key)
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_updated_at ON sessions(agent_id, updated_at);
    CREATE INDEX IF NOT EXISTS idx_sessions_session_id ON sessions(agent_id, session_id);
    CREATE TABLE IF NOT EXISTS sessions_meta (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    );
  `);
  const row = db
    .prepare(`SELECT value_json FROM sessions_meta WHERE key = 'schema_version'`)
    .get() as { value_json: string } | undefined;
  const current = row ? Number(JSON.parse(row.value_json)) : 0;
  if (current < SCHEMA_VERSION) {
    db.prepare(
      `INSERT INTO sessions_meta (key, value_json) VALUES ('schema_version', ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
    ).run(JSON.stringify(SCHEMA_VERSION));
  }
}

function isZeroByteFile(file: string): boolean {
  try {
    return fs.statSync(file).size === 0;
  } catch {
    return false;
  }
}

function open(): StoreState | null {
  if (state) {
    return state;
  }
  if (openFailed) {
    return null;
  }
  const file = sessionsDbPath();
  for (let attempt = 0; attempt < 2; attempt++) {
    let db: DatabaseSync | undefined;
    try {
      const sqlite = requireNodeSqlite();
      if (file !== ":memory:") {
        fs.mkdirSync(path.dirname(file), { recursive: true });
      }
      db = new sqlite.DatabaseSync(file);
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("PRAGMA busy_timeout = 5000;");
      migrate(db);
      state = { db, statements: new Map() };
      return state;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Close the half-open handle first so the file can be removed below
      // (Windows locks open files; harmless on Linux).
      try {
        db?.close();
      } catch {
        // already closed / never opened
      }
      // Self-heal once: a 0-byte sessions.db -- e.g. a root-owned placeholder
      // created during k8s volume/permission setup before the gateway's own
      // user could -- makes node:sqlite throw "attempt to write a readonly
      // database" / EACCES on the first write, which would otherwise fail-open
      // permanently (no migration). A 0-byte file is never a real store (a real
      // one carries the schema), so remove it and recreate fresh; the gateway
      // owns the state dir. NEVER delete a non-empty DB -- that would lose data;
      // for that case we fail-open to the legacy sessions.json instead.
      if (attempt === 0 && file !== ":memory:" && isZeroByteFile(file)) {
        try {
          for (const ext of ["", "-wal", "-shm"]) {
            fs.rmSync(file + ext, { force: true });
          }
          log.warn(`removed stale 0-byte sessions.db (${msg}); recreating`);
          continue;
        } catch {
          // fall through to fail-open
        }
      }
      // Fail-open: the gateway must keep booting even if SQLite is unavailable.
      // Callers fall back to the legacy sessions.json path.
      openFailed = true;
      log.warn(`sessions store unavailable: ${msg}`);
      return null;
    }
  }
  return null;
}

/** Whether the SQLite store opened successfully (false = use legacy file). */
export function sessionsDbReady(): boolean {
  return open() !== null;
}

/** Prepared-statement cache: point queries run per message for weeks. */
function stmt(s: StoreState, sql: string): ReturnType<DatabaseSync["prepare"]> {
  let prepared = s.statements.get(sql);
  if (!prepared) {
    prepared = s.db.prepare(sql);
    s.statements.set(sql, prepared);
  }
  return prepared;
}

/**
 * Namespace a per-agent store path into an `agent_id` column value. Production
 * store paths are `<state>/agents/<agentId>/sessions/sessions.json`; we pull the
 * `<agentId>` segment. Anything else (tests, custom layouts) falls back to the
 * store directory so isolation is preserved.
 */
export function sessionStoreNamespace(storePath: string): string {
  const norm = storePath.replace(/\\/g, "/");
  const m = norm.match(/\/agents\/([^/]+)\/sessions\//);
  if (m?.[1]) {
    return m[1];
  }
  return path.dirname(path.resolve(storePath));
}

function serializeEntry(entry: SessionEntry): string {
  return JSON.stringify(entry);
}

function deserializeEntry(raw: string): SessionEntry | undefined {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as SessionEntry;
    }
  } catch {
    // corrupt row -- skip it; the session is recreated on demand
  }
  return undefined;
}

// ── Reads ───────────────────────────────────────────────────────────────────

/** Read every entry for an agent as the legacy `Record<key, entry>` map. */
export function dbReadAllEntries(storePath: string): Record<string, SessionEntry> {
  const s = open();
  if (!s) {
    return {};
  }
  const ns = sessionStoreNamespace(storePath);
  const out: Record<string, SessionEntry> = {};
  for (const row of stmt(
    s,
    `SELECT session_key, data_json FROM sessions WHERE agent_id = ?`,
  ).all(ns) as Array<{ session_key: string; data_json: string }>) {
    const entry = deserializeEntry(row.data_json);
    if (entry) {
      out[row.session_key] = entry;
    }
  }
  return out;
}

/** Read a single entry by its (already normalised) session key. O(1). */
export function dbReadEntry(storePath: string, sessionKey: string): SessionEntry | undefined {
  const s = open();
  if (!s) {
    return undefined;
  }
  const ns = sessionStoreNamespace(storePath);
  const row = stmt(
    s,
    `SELECT data_json FROM sessions WHERE agent_id = ? AND session_key = ?`,
  ).get(ns, sessionKey) as { data_json: string } | undefined;
  return row ? deserializeEntry(row.data_json) : undefined;
}

/** Read just `updatedAt` for one key without deserialising the whole entry. */
export function dbReadUpdatedAt(storePath: string, sessionKey: string): number | undefined {
  const s = open();
  if (!s) {
    return undefined;
  }
  const ns = sessionStoreNamespace(storePath);
  const row = stmt(
    s,
    `SELECT updated_at FROM sessions WHERE agent_id = ? AND session_key = ?`,
  ).get(ns, sessionKey) as { updated_at: number } | undefined;
  return row ? Number(row.updated_at) : undefined;
}

export function dbCountEntries(storePath: string): number {
  const s = open();
  if (!s) {
    return 0;
  }
  const ns = sessionStoreNamespace(storePath);
  const row = stmt(s, `SELECT COUNT(*) AS n FROM sessions WHERE agent_id = ?`).get(ns) as
    | { n: number }
    | undefined;
  return row ? Number(row.n) : 0;
}

// ── Writes ──────────────────────────────────────────────────────────────────

const UPSERT_SQL = `
  INSERT INTO sessions (agent_id, session_key, session_id, updated_at, data_json)
  VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(agent_id, session_key) DO UPDATE SET
    session_id = excluded.session_id,
    updated_at = excluded.updated_at,
    data_json  = excluded.data_json`;

/** Upsert a single entry. O(1) -- the hot-path write. */
export function dbUpsertEntry(storePath: string, sessionKey: string, entry: SessionEntry): boolean {
  const s = open();
  if (!s) {
    return false;
  }
  const ns = sessionStoreNamespace(storePath);
  stmt(s, UPSERT_SQL).run(
    ns,
    sessionKey,
    entry.sessionId ?? null,
    Number(entry.updatedAt ?? 0),
    serializeEntry(entry),
  );
  return true;
}

export function dbDeleteKeys(storePath: string, keys: readonly string[]): number {
  const s = open();
  if (!s || keys.length === 0) {
    return 0;
  }
  const ns = sessionStoreNamespace(storePath);
  const del = stmt(s, `DELETE FROM sessions WHERE agent_id = ? AND session_key = ?`);
  let changed = 0;
  s.db.exec("BEGIN");
  try {
    for (const key of keys) {
      changed += Number(del.run(ns, key).changes ?? 0);
    }
    s.db.exec("COMMIT");
  } catch (err) {
    try {
      s.db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }
  return changed;
}

/**
 * Reconcile a full in-memory store map to the DB in one transaction: upsert
 * every present entry and delete any namespaced row not in `store`. Used by the
 * generic whole-map writers (`saveSessionStore`, the `updateSessionStore`
 * mutator path) and by the one-time JSON import. Only the rare/maintenance and
 * migration paths pay the O(n); the hot path uses `dbUpsertEntry`.
 */
export function dbReplaceAllEntries(
  storePath: string,
  store: Record<string, SessionEntry>,
): void {
  const s = open();
  if (!s) {
    return;
  }
  const ns = sessionStoreNamespace(storePath);
  const upsert = stmt(s, UPSERT_SQL);
  const keepKeys = new Set(Object.keys(store));
  s.db.exec("BEGIN");
  try {
    for (const [sessionKey, entry] of Object.entries(store)) {
      if (!entry) {
        continue;
      }
      upsert.run(
        ns,
        sessionKey,
        entry.sessionId ?? null,
        Number(entry.updatedAt ?? 0),
        serializeEntry(entry),
      );
    }
    // Delete rows that are no longer present in the map (handles maintenance
    // deletions + key renames performed by whole-map mutators).
    const existing = stmt(s, `SELECT session_key FROM sessions WHERE agent_id = ?`).all(ns) as Array<{
      session_key: string;
    }>;
    const del = stmt(s, `DELETE FROM sessions WHERE agent_id = ? AND session_key = ?`);
    for (const row of existing) {
      if (!keepKeys.has(row.session_key)) {
        del.run(ns, row.session_key);
      }
    }
    s.db.exec("COMMIT");
  } catch (err) {
    try {
      s.db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }
}

// ── Maintenance (run off the per-write hot path, on a timer) ─────────────────

/** Candidate rows for prune/cap: enough to archive transcripts before delete. */
export function dbListMaintenanceRows(
  storePath: string,
): Array<{ sessionKey: string; sessionId?: string; updatedAt: number; sessionFile?: string }> {
  const s = open();
  if (!s) {
    return [];
  }
  const ns = sessionStoreNamespace(storePath);
  const out: Array<{
    sessionKey: string;
    sessionId?: string;
    updatedAt: number;
    sessionFile?: string;
  }> = [];
  for (const row of stmt(
    s,
    `SELECT session_key, session_id, updated_at, data_json FROM sessions WHERE agent_id = ? ORDER BY updated_at ASC`,
  ).all(ns) as Array<{
    session_key: string;
    session_id: string | null;
    updated_at: number;
    data_json: string;
  }>) {
    const entry = deserializeEntry(row.data_json);
    out.push({
      sessionKey: row.session_key,
      sessionId: row.session_id ?? entry?.sessionId,
      updatedAt: Number(row.updated_at),
      sessionFile: entry?.sessionFile,
    });
  }
  return out;
}

/** Compact the WAL so the db file cannot creep on a long-uptime gateway. */
export function dbCompact(): void {
  const s = open();
  if (!s) {
    return;
  }
  try {
    s.db.exec("PRAGMA optimize;");
    s.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  } catch {
    // checkpoint contention is harmless; the next pass retries
  }
}

/** Distinct namespaces (agents) that currently have rows -- for maintenance sweeps. */
export function dbListNamespaces(): string[] {
  const s = open();
  if (!s) {
    return [];
  }
  return (s.db.prepare(`SELECT DISTINCT agent_id FROM sessions`).all() as Array<{
    agent_id: string;
  }>).map((r) => r.agent_id);
}

// ── Meta / migration markers ─────────────────────────────────────────────────

export function dbGetMeta(key: string): string | undefined {
  const s = open();
  if (!s) {
    return undefined;
  }
  const row = stmt(s, `SELECT value_json FROM sessions_meta WHERE key = ?`).get(key) as
    | { value_json: string }
    | undefined;
  if (!row) {
    return undefined;
  }
  try {
    return JSON.parse(row.value_json) as string;
  } catch {
    return undefined;
  }
}

export function dbSetMeta(key: string, value: string): void {
  const s = open();
  if (!s) {
    return;
  }
  stmt(
    s,
    `INSERT INTO sessions_meta (key, value_json) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
  ).run(key, JSON.stringify(value));
}

/** Marker key for the one-time JSON import, per namespace. */
export function migrationMarkerKey(storePath: string): string {
  return `migrated_from_json:${sessionStoreNamespace(storePath)}`;
}
