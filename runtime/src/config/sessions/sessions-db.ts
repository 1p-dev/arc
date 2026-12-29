import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { recordLoopHolder } from "../../infra/loop-holders.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { copyStoreBeforeMigration, readSettingsSchema } from "../../player-one-db/store-pre-migration-copy.js";
import { runSqliteWrite } from "../../player-one-db/write-slot.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { resolveStateDir } from "../paths.js";
import { migrateSessionEntryInPlace } from "./store-migrations.js";
import type { SessionEntry, SessionTitleSource } from "./types.js";

/**
 * The runtime session-metadata store, row-addressable in SQLite.
 *
 * Replaces the per-agent `sessions.json` whole-file rewrite (measured at ~1s of
 * event-loop-blocking CPU per write on a 17MB / ~1800-session store, growing
 * forever). Here a single-session read or write is one indexed row op, O(1) and
 * sub-millisecond regardless of how many thousand sessions exist.
 *
 * Design mirrors the Model Router store (`agents/routing/store.ts`): node:sqlite
 * (sync, fast point queries), WAL, one shared file `<state>/sessions.db`, the
 * runtime process is the single writer, and the store is fail-open -- if SQLite
 * is unavailable the runtime must keep booting (callers fall back to the legacy
 * file path). See private-repo/1p/plans/session-store/sections/02-the-sqlite-store.md.
 *
 * Schema is hybrid: the indexed recency column (`updated_at`), dedicated title
 * authority columns, and the remaining `SessionEntry` in a `data_json` blob. A
 * write serialises ONE small entry, never the whole store.
 *
 * Rows are namespaced by `agent_id` so one DB holds every agent's sessions; the
 * namespace is derived from the per-agent `storePath` the existing API passes.
 */

const log = createSubsystemLogger("sessions/db");

const SCHEMA_VERSION = 10;
const readSessionsSchema = readSettingsSchema("sessions_meta", "value_json");

/**
 * A single whole-store read above this many milliseconds is logged with its
 * caller. 100 ms is well under the 140 ms floor of the #735 burst, so the log
 * names every hold that burst produced while staying silent on small tenants.
 */
const READ_ALL_WARN_MS = 100;

/**
 * The connection's `busy_timeout`, and so the default budget an asynchronous
 * writer waits before giving up.
 *
 * It is a BLOCKING wait: SQLite spins it inside the C call on the thread that
 * runs the event loop, so a contended statement stops the whole process for as
 * long as it lasts. That is the floor for every synchronous writer that cannot
 * reach `runSessionsDbWrite`, and the reason an `async` caller should not pay
 * it. See `player-one-db/write-slot.ts` for the measurement.
 */
export const SESSIONS_DB_BUSY_TIMEOUT_MS = 5_000;

export type SessionDbRow = { sessionKey: string; entry: SessionEntry };
export type SessionDbNamespacedRow = SessionDbRow & { namespace: string };
export type SessionDbEntryReadResult =
  | { state: "found"; entry: SessionEntry }
  | { state: "missing" }
  | {
      state: "corrupt";
      updatedAt: number;
      identity: string;
      /**
       * The row's titleSource column, which sits outside its data_json and so
       * still reads. The passthrough reaper keeps a one-off session whose title
       * a person gave it longer (#10).
       */
      titleSource?: SessionTitleSource | null;
    }
  | { state: "unavailable" };

export type DamagedKeysReadResult = { state: "ok"; keys: string[] } | { state: "unavailable" };

export type RawStoredSessionRow = {
  sessionKey: string;
  updatedAt: number;
  title: string | null;
  titleSource: string | null;
  titleUpdatedAt: string | null;
  dataJson: string;
};
export type SessionDbCorruptRow = {
  sessionKey: string;
  updatedAt: number;
  identity: string;
  /** The row's titleSource column, as the strict read's corrupt state gives it. */
  titleSource?: SessionTitleSource | null;
};
export type SessionDbListPage = {
  rows: SessionDbRow[];
  corruptRows: SessionDbCorruptRow[];
  scanned: number;
};

export type SessionTitleSnapshot = {
  title: string | null;
  titleSource: SessionTitleSource | null;
  titleUpdatedAt: string | null;
};

export type SessionTitleWriteResult = {
  state: "changed" | "unchanged" | "missing";
  previous: SessionTitleSnapshot | null;
  current: SessionTitleSnapshot | null;
};

type StoreState = {
  db: DatabaseSync;
  statements: Map<string, ReturnType<DatabaseSync["prepare"]>>;
};

let state: StoreState | null = null;
let openFailed = false;
let openFailureCode: string | undefined;
let dbPathOverride: string | null = null;

const SESSIONS_DB_WRITE_REVISION_KEY = Symbol.for("player-one.config.sessions-db-write-revision");
const MAX_GROUP_FINGERPRINT_ENTRIES = 8_192;

type SessionsDbRevisionState = {
  revision: number;
  groupRevision: number;
  groupFingerprints: Map<string, string>;
};

const writeRevisionState = resolveGlobalSingleton<SessionsDbRevisionState>(SESSIONS_DB_WRITE_REVISION_KEY, () => ({
  revision: 0,
  groupRevision: 0,
  groupFingerprints: new Map<string, string>(),
}));

function ensureGroupRevisionState(): SessionsDbRevisionState {
  if (typeof writeRevisionState.groupRevision !== "number") {
    writeRevisionState.groupRevision = writeRevisionState.revision;
  }
  if (!(writeRevisionState.groupFingerprints instanceof Map)) {
    writeRevisionState.groupFingerprints = new Map<string, string>();
  }
  return writeRevisionState;
}

/**
 * Deterministic fingerprint of every `SessionEntry` field that `session_group.get`
 * (`traverseSessionGroup` + `buildSessionGroupMember`) reads. Non-structural per-turn
 * updates (`updatedAt`, token counts, model/compaction/delivery metadata, title column)
 * keep the same fingerprint and leave `getSessionsDbGroupRevision()` unchanged.
 */
function sessionGroupStructuralFingerprint(entry: SessionEntry): string {
  const acp = entry.acp;
  const hs = entry.harnessSubagent;
  return JSON.stringify([
    entry.sessionId ?? null,
    entry.reportsTo ?? null,
    entry.spawnedBy ?? null,
    entry.parentSessionKey ?? null,
    Array.isArray(entry.childSessionKeys) ? entry.childSessionKeys : null,
    entry.label ?? null,
    entry.displayName ?? null,
    entry.description ?? null,
    entry.statusLine ?? null,
    typeof entry.haltedAt === "number" ? entry.haltedAt : null,
    entry.haltedBy ?? null,
    entry.arcTeam ?? null,
    entry.role ?? null,
    Array.isArray(entry.arcTeamsLed) && entry.arcTeamsLed.length > 0 ? entry.arcTeamsLed : null,
    typeof entry.arcApprovedAt === "number" ? entry.arcApprovedAt : null,
    entry.status ?? null,
    entry.startedAt ?? null,
    entry.endedAt ?? null,
    entry.runtimeMs ?? null,
    hs ? [hs.harness, hs.parentSessionKey] : null,
    acp
      ? [
          acp.agent,
          acp.mode,
          acp.state,
          acp.runtimeOptions?.cwd?.trim() || acp.cwd?.trim() || null,
          acp.currentModel ?? null,
        ]
      : null,
  ]);
}

function setBoundedGroupFingerprint(map: Map<string, string>, key: string, fingerprint: string): void {
  if (map.has(key)) {
    map.set(key, fingerprint);
    return;
  }
  while (map.size >= MAX_GROUP_FINGERPRINT_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    map.delete(oldest);
  }
  map.set(key, fingerprint);
}

function observeSessionGroupFingerprint(ns: string, sessionKey: string, entry: SessionEntry): void {
  const rev = ensureGroupRevisionState();
  const fpKey = `${ns}\0${sessionKey}`;
  const fp = sessionGroupStructuralFingerprint(entry);
  const prev = rev.groupFingerprints.get(fpKey);
  if (prev === undefined) {
    setBoundedGroupFingerprint(rev.groupFingerprints, fpKey, fp);
  } else if (prev !== fp) {
    rev.groupFingerprints.set(fpKey, fp);
    rev.groupRevision += 1;
  }
}

function noteSessionGroupUpsert(ns: string, sessionKey: string, entry: SessionEntry): void {
  const rev = ensureGroupRevisionState();
  const fpKey = `${ns}\0${sessionKey}`;
  const fp = sessionGroupStructuralFingerprint(entry);
  const prev = rev.groupFingerprints.get(fpKey);
  if (prev === fp) {
    return;
  }
  setBoundedGroupFingerprint(rev.groupFingerprints, fpKey, fp);
  rev.groupRevision += 1;
}

function bumpSessionsDbGroupRevision(clearFingerprints = false): void {
  const rev = ensureGroupRevisionState();
  if (clearFingerprints) {
    rev.groupFingerprints.clear();
  }
  rev.groupRevision += 1;
}

/**
 * Process-wide monotonic revision bumped on every `sessions.db` mutation,
 * close, or path switch. Held on a `Symbol.for` slot so core and plugin-sdk
 * module graphs share the same counter.
 */
export function getSessionsDbWriteRevision(): number {
  return writeRevisionState.revision;
}

/**
 * Monotonic revision bumped only when a `sessions.db` write can affect
 * `session_group.get` (row insert/delete, structural/member field change,
 * whole-store replace, close, or path switch). Per-turn non-structural updates
 * (`updatedAt`, token counts, title updates) do not bump this counter.
 */
export function getSessionsDbGroupRevision(): number {
  return ensureGroupRevisionState().groupRevision;
}

function bumpSessionsDbWriteRevision(): void {
  writeRevisionState.revision += 1;
}

/** Test hook: point the store at a temp file or :memory: (null = default). */
export function setSessionsDbPathForTests(p: string | null): void {
  closeSessionsDb();
  dbPathOverride = p;
  openFailed = false;
  openFailureCode = undefined;
  bumpSessionsDbWriteRevision();
  bumpSessionsDbGroupRevision(true);
}

export function closeSessionsDb(): void {
  try {
    state?.db.close();
  } catch {
    // already closed
  }
  state = null;
  bumpSessionsDbWriteRevision();
  bumpSessionsDbGroupRevision(true);
}

function sessionsDbPath(): string {
  if (dbPathOverride) {
    return dbPathOverride;
  }
  // Hermetic tests never touch a developer's real sessions.db.
  if (process.env.VITEST || process.env.PLAYER_ONE_TEST_FAST === "1") {
    return ":memory:";
  }
  return path.join(resolveStateDir(), "sessions.db");
}

/** The SQLite file path for `sessions.db`, or `":memory:"` under hermetic tests. */
export function resolveSessionsDbFilePath(): string {
  return sessionsDbPath();
}

function comparableDbPath(file: string): string {
  if (file === ":memory:") {
    return file;
  }
  const resolved = path.resolve(file);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Run a synchronous cold-path operation against one explicit sessions DB while
 * preserving the runtime's active connection and test override. JavaScript
 * cannot interleave another store call while the callback is running.
 */
export function withSessionsDbPathSync<T>(file: string, callback: () => T): T {
  const requestedPath = file === ":memory:" ? file : path.resolve(file);
  if (comparableDbPath(requestedPath) === comparableDbPath(sessionsDbPath())) {
    return callback();
  }

  const previous = { state, openFailed, openFailureCode, dbPathOverride };
  state = null;
  openFailed = false;
  openFailureCode = undefined;
  dbPathOverride = requestedPath;
  bumpSessionsDbWriteRevision();
  bumpSessionsDbGroupRevision(true);
  try {
    return callback();
  } finally {
    closeSessionsDb();
    state = previous.state;
    openFailed = previous.openFailed;
    openFailureCode = previous.openFailureCode;
    dbPathOverride = previous.dbPathOverride;
    bumpSessionsDbWriteRevision();
    bumpSessionsDbGroupRevision(true);
  }
}

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? code : undefined;
}

/** Damaged rows kept for recovery: moved here by a migration, or copied before a write replaces one. */
function createSessionsQuarantineTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions_quarantine (
      agent_id       TEXT NOT NULL,
      session_key    TEXT NOT NULL,
      updated_at     INTEGER NOT NULL DEFAULT 0,
      data_json      TEXT NOT NULL,
      quarantined_at TEXT NOT NULL,
      reason         TEXT NOT NULL,
      PRIMARY KEY (agent_id, session_key)
    );
  `);
}

/**
 * Move rows whose data_json is not valid JSON into sessions_quarantine,
 * preserving the raw bytes for recovery instead of deleting them. json_valid()
 * classifies malformed text without throwing, unlike json_extract. Only the
 * base columns are referenced -- pre-v3 tables lack the title columns.
 */
function quarantineMalformedSessionRows(db: DatabaseSync): number {
  createSessionsQuarantineTable(db);
  db.exec(`
    INSERT OR REPLACE INTO sessions_quarantine
      (agent_id, session_key, updated_at, data_json, quarantined_at, reason)
    SELECT agent_id, session_key, updated_at, data_json, datetime('now'), 'malformed_json'
      FROM sessions WHERE json_valid(data_json) = 0;
  `);
  const moved = db.prepare(`SELECT count(*) AS n FROM sessions WHERE json_valid(data_json) = 0`).get() as
    | { n?: number | bigint }
    | undefined;
  db.exec(`DELETE FROM sessions WHERE json_valid(data_json) = 0;`);
  return Number(moved?.n ?? 0);
}

/**
 * Who a row reports to, in SQL: the mirror of `leadKeyOf`
 * (sessions/session-lineage.ts), `reportsTo`, else `spawnedBy`, else
 * `parentSessionKey`, a blank value read as none. `idx_sessions_lead` is built
 * on exactly this text, and SQLite reads an expression index only for a query
 * that spells the expression the same way, so every query names this constant.
 * It reads all three, not `reportsTo` alone, so a row a writer left without the
 * stamp is still found under its lead.
 */
const LEAD_SQL =
  "COALESCE(NULLIF(TRIM(json_extract(data_json, '$.reportsTo')), ''), " +
  "NULLIF(TRIM(json_extract(data_json, '$.spawnedBy')), ''), " +
  "NULLIF(TRIM(json_extract(data_json, '$.parentSessionKey')), ''))";

/** Which field gave LEAD_SQL its value, which says how the caller canonicalises it. */
const LEAD_RELATION_SQL =
  "CASE WHEN NULLIF(TRIM(json_extract(data_json, '$.reportsTo')), '') IS NOT NULL THEN 'reportsTo' " +
  "WHEN NULLIF(TRIM(json_extract(data_json, '$.spawnedBy')), '') IS NOT NULL THEN 'spawnedBy' " +
  "ELSE 'parentSessionKey' END";

/** Set once every row with a lead carries it as `reportsTo`. */
const REPORTS_TO_FILLED_MARKER = "reports_to_filled";

/**
 * The one-time fill of `reportsTo` (2026-11-16, moving a session in an arc): a
 * row's place becomes its own stored field, which a move rewrites, and
 * `spawnedBy` stays as who started it. Every row with a lead and no
 * `reportsTo` takes `spawnedBy ?? parentSessionKey`, which is what `leadKeyOf`
 * already read for it, so no answer changes.
 *
 * The renameArcRoleToRoleOnce pattern: its own marker in `sessions_meta`, one
 * UPDATE in one transaction with the marker, only where `reportsTo` is absent
 * or blank, the `instr` prefilter and the `json_valid` guard, and a failure
 * that degrades to "the next open tries again". `SCHEMA_VERSION` moves to 9 so
 * the store is copied before this rewrite.
 */
function fillReportsToOnce(db: DatabaseSync): void {
  const done = db.prepare(`SELECT 1 FROM sessions_meta WHERE key = ?`).get(REPORTS_TO_FILLED_MARKER);
  if (done) {
    return;
  }
  try {
    db.exec("BEGIN IMMEDIATE");
    const lead =
      "COALESCE(NULLIF(TRIM(json_extract(data_json, '$.spawnedBy')), ''), " +
      "NULLIF(TRIM(json_extract(data_json, '$.parentSessionKey')), ''))";
    const result = db
      .prepare(
        `UPDATE sessions
            SET data_json = json_set(data_json, '$.reportsTo', ${lead})
          WHERE (instr(data_json, '"spawnedBy"') > 0 OR instr(data_json, '"parentSessionKey"') > 0)
            AND CASE WHEN json_valid(data_json)
                  THEN NULLIF(TRIM(json_extract(data_json, '$.reportsTo')), '') IS NULL AND ${lead} IS NOT NULL
                  ELSE 0 END`,
      )
      .run();
    db.prepare(
      `INSERT INTO sessions_meta (key, value_json) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
    ).run(REPORTS_TO_FILLED_MARKER, JSON.stringify(Date.now()));
    db.exec("COMMIT");
    const filled = Number(result.changes ?? 0);
    if (filled > 0) {
      log.info(`filled reportsTo on ${filled} session row(s)`);
    }
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // No transaction was open: BEGIN itself failed (the write lock was busy).
    }
    // Degrade, do not crash-loop: leadKeyOf reads the old fields meanwhile.
    log.warn(`reportsTo fill not applied: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Set once each division a founder held is led by the manager it started for it. */
const DIVISION_LEADS_MOVED_MARKER = "division_leads_moved_to_started_managers";

/**
 * The one-time move of a division's lead from the session that founded it to
 * the manager it started for it (2026-11-17, Arc protocol test 5: the manager
 * of a division is the session started to lead it, so a session above may
 * found any number of divisions). An older build recorded the founder as the
 * lead, so a management chat that had started one division's manager could
 * start no second. For each division a row leads, the sessions reporting to it
 * that are managers in that division and lead none are found by the lead index;
 * when there is exactly one and nobody else reports to the founder in it, it
 * takes the lead and the founder gives it up. Anything else leaves the row as
 * it is: a founder with its own members in the division leads it.
 *
 * The fillReportsToOnce pattern: its own marker, one transaction with it, and
 * a failure that degrades to "the next open tries again". Runs after the lead
 * index exists, which it reads. `SCHEMA_VERSION` moves to 10 so the store is
 * copied before this rewrite.
 */
function moveDivisionLeadsToStartedManagersOnce(db: DatabaseSync): void {
  if (db.prepare(`SELECT 1 FROM sessions_meta WHERE key = ?`).get(DIVISION_LEADS_MOVED_MARKER)) {
    return;
  }
  type Row = { agent_id: string; session_key: string; data_json: string };
  const parse = (row: Row): Record<string, unknown> | undefined => {
    try {
      const value = JSON.parse(row.data_json) as unknown;
      return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  };
  const ledOf = (data: Record<string, unknown> | undefined): string[] =>
    Array.isArray(data?.arcTeamsLed) ? data.arcTeamsLed.filter((team): team is string => typeof team === "string") : [];
  try {
    db.exec("BEGIN IMMEDIATE");
    const founders = db
      .prepare(
        `SELECT agent_id, session_key, data_json FROM sessions
          WHERE instr(data_json, '"arcTeamsLed"') > 0 AND json_valid(data_json)`,
      )
      .all() as Row[];
    const reporting = db.prepare(
      `SELECT agent_id, session_key, data_json FROM sessions INDEXED BY idx_sessions_lead WHERE ${LEAD_SQL} = ?`,
    );
    const write = db.prepare(`UPDATE sessions SET data_json = ? WHERE agent_id = ? AND session_key = ?`);
    let moved = 0;
    for (const founder of founders) {
      const data = parse(founder);
      const led = ledOf(data);
      if (!data || led.length === 0) {
        continue;
      }
      const below = (reporting.all(founder.session_key) as Row[]).map((row) => ({ row, data: parse(row) }));
      const kept: string[] = [];
      for (const team of led) {
        // The founder's direct members of the division: one manager that leads
        // nothing yet is the one it started to lead it; anyone else there (a
        // worker or a specialist the founder started into it) means the
        // division is the founder's own.
        const members = below.filter(({ data: child }) => child?.arcTeam === team);
        const managers = members.filter(
          ({ data: child }) =>
            typeof child?.role === "string" &&
            child.role.trim().toLowerCase() === "manager" &&
            ledOf(child).length === 0,
        );
        const [only] = managers;
        if (members.length !== 1 || managers.length !== 1 || !only?.data) {
          kept.push(team);
          continue;
        }
        only.data.arcTeamsLed = [team];
        write.run(JSON.stringify(only.data), only.row.agent_id, only.row.session_key);
        moved += 1;
      }
      if (kept.length !== led.length) {
        if (kept.length > 0) {
          data.arcTeamsLed = kept;
        } else {
          delete data.arcTeamsLed;
        }
        write.run(JSON.stringify(data), founder.agent_id, founder.session_key);
      }
    }
    db.prepare(
      `INSERT INTO sessions_meta (key, value_json) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
    ).run(DIVISION_LEADS_MOVED_MARKER, JSON.stringify(Date.now()));
    db.exec("COMMIT");
    if (moved > 0) {
      log.info(`moved the lead of ${moved} division(s) to the manager started for it`);
    }
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // No transaction was open: BEGIN itself failed (the write lock was busy).
    }
    log.warn(`division leads not moved: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * The index the children queries read: who each row reports to (LEAD_SQL),
 * then its namespace. Gated on the index being absent, as v6 is, so its order
 * against another lane's step does not matter. It evaluates `json_extract` over
 * every row, so it takes the v3 quarantine-and-retry, and like v3's it must
 * exist: the queries name it.
 *
 * The v3 indexes on `spawnedBy` and `parentSessionKey` stay, unread by this
 * build, because an older build that a tenant rolls back to names them in
 * `INDEXED BY` and fails without them.
 */
function ensureLeadIndex(db: DatabaseSync): void {
  const present = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_sessions_lead'`).get();
  if (present) {
    return;
  }
  const create = () => db.exec(`CREATE INDEX IF NOT EXISTS idx_sessions_lead ON sessions(${LEAD_SQL}, agent_id);`);
  try {
    create();
  } catch (err) {
    const quarantined = quarantineMalformedSessionRows(db);
    if (quarantined === 0) {
      throw err;
    }
    log.warn(
      `quarantined ${quarantined} session row(s) with malformed data_json during schema migration; ` +
        `preserved in sessions_quarantine`,
    );
    create();
  }
}

/** Set once the rows' `arcRole` has been renamed to `role`. */
const ARC_ROLE_RENAMED_MARKER = "arc_role_renamed_to_role";

/**
 * The one-time rename of a row's `arcRole` to `role` (2026-11-11, the unified
 * role: a session's role is a core field, free text, and the stored Arc role
 * is renamed to it with no alias, so nothing reads the old name after this).
 *
 * Gated on its own marker in `sessions_meta`, not on the schema version, for
 * the reason the v6 block gives: another lane's step in the same round would
 * number itself past or below this one. `SCHEMA_VERSION` still moves to 8,
 * for the record and so that the store is copied before this rewrite
 * (`copyStoreBeforeMigration`, taken only when the stored version is behind). One UPDATE in one transaction with the
 * marker, so a crash leaves either both or neither, and a rerun finds nothing
 * to move. A row that already has a `role` keeps it (`json_insert` never
 * overwrites); its `arcRole` is dropped all the same. A malformed blob is left
 * alone: the CASE keeps `json_type` from running on it, and the `instr`
 * prefilter keeps the JSON parse off every row that never had the key.
 */
function renameArcRoleToRoleOnce(db: DatabaseSync): void {
  const done = db.prepare(`SELECT 1 FROM sessions_meta WHERE key = ?`).get(ARC_ROLE_RENAMED_MARKER);
  if (done) {
    return;
  }
  try {
    db.exec("BEGIN IMMEDIATE");
    const result = db
      .prepare(
        `UPDATE sessions
            SET data_json = json_remove(
                  json_insert(data_json, '$.role', json_extract(data_json, '$.arcRole')),
                  '$.arcRole')
          WHERE instr(data_json, '"arcRole"') > 0
            AND CASE WHEN json_valid(data_json) THEN json_type(data_json, '$.arcRole') IS NOT NULL ELSE 0 END`,
      )
      .run();
    db.prepare(
      `INSERT INTO sessions_meta (key, value_json) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
    ).run(ARC_ROLE_RENAMED_MARKER, JSON.stringify(Date.now()));
    db.exec("COMMIT");
    const moved = Number(result.changes ?? 0);
    if (moved > 0) {
      log.info(`renamed arcRole to role on ${moved} session row(s)`);
    }
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // No transaction was open: BEGIN itself failed (the write lock was busy).
    }
    // Degrade, do not crash-loop: the store opens, the rows keep `arcRole`,
    // and the next open tries again.
    log.warn(`arcRole rename not applied: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function migrate(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      agent_id     TEXT NOT NULL,
      session_key  TEXT NOT NULL,
      updated_at   INTEGER NOT NULL DEFAULT 0,
      title        TEXT,
      titleSource  TEXT CHECK (
        titleSource IS NULL OR titleSource IN ('user', 'auto', 'derived', 'system')
      ),
      titleUpdatedAt TEXT,
      data_json    TEXT NOT NULL,
      PRIMARY KEY (agent_id, session_key)
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_updated_at ON sessions(agent_id, updated_at);
    CREATE TABLE IF NOT EXISTS sessions_meta (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    );
  `);
  const row = db.prepare(`SELECT value_json FROM sessions_meta WHERE key = 'schema_version'`).get() as
    | { value_json: string }
    | undefined;
  const current = row ? Number(JSON.parse(row.value_json)) : 0;
  if (current < 2) {
    // v2: the `session_id` column and its index were write-only -- nothing ever
    // queried by them (transcript resolution + reconcile both read `sessionId`
    // from the `data_json` blob). Drop them so the schema only carries columns
    // that are actually read. Guarded: a drop failure must degrade to "column
    // stays, unused", never crash-loop the runtime into the file fallback.
    try {
      const cols = db.prepare(`PRAGMA table_info(sessions)`).all() as Array<{
        name: string;
      }>;
      if (cols.some((c) => c.name === "session_id")) {
        db.exec(`DROP INDEX IF EXISTS idx_sessions_session_id;`);
        db.exec(`ALTER TABLE sessions DROP COLUMN session_id;`);
      }
    } catch (err) {
      log.warn(`session_id column cleanup skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (current < 3) {
    // These expression indexes evaluate json_extract over EVERY existing row,
    // so one malformed data_json blob (pre-v3 stores only; the indexes reject
    // malformed writes from then on) throws here and, unguarded, would fail
    // open() -- one historic corrupt row taking out the whole session store on
    // every boot. Quarantine such rows and retry; genuine other failures still
    // throw. Same degrade-don't-crash rule as the v2 block above.
    const createRelationshipIndexes = () =>
      db.exec(`
      CREATE INDEX IF NOT EXISTS idx_sessions_spawned_by
        ON sessions(NULLIF(TRIM(json_extract(data_json, '$.spawnedBy')), ''), agent_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_parent_session_key
        ON sessions(NULLIF(TRIM(json_extract(data_json, '$.parentSessionKey')), ''), agent_id);
    `);
    try {
      createRelationshipIndexes();
    } catch (err) {
      const quarantined = quarantineMalformedSessionRows(db);
      if (quarantined === 0) {
        throw err;
      }
      log.warn(
        `quarantined ${quarantined} session row(s) with malformed data_json during schema migration; ` +
          `preserved in sessions_quarantine`,
      );
      createRelationshipIndexes();
    }
  }
  if (current < 4) {
    const columns = db.prepare(`PRAGMA table_info(sessions)`).all() as Array<{
      name: string;
    }>;
    const names = new Set(columns.map((column) => column.name));
    if (!names.has("title")) {
      db.exec(`ALTER TABLE sessions ADD COLUMN title TEXT;`);
    }
    if (!names.has("titleSource")) {
      db.exec(`ALTER TABLE sessions ADD COLUMN titleSource TEXT;`);
    }
    if (!names.has("titleUpdatedAt")) {
      db.exec(`ALTER TABLE sessions ADD COLUMN titleUpdatedAt TEXT;`);
    }
  }
  if (current < 5) {
    // v5: the lookup indexes the gateway session RPCs need to stop scanning.
    //
    // `sessions.resolve` answers by sessionId and by label, `sessions.usage`
    // joins discovered transcripts back to their store rows by sessionId, and
    // `sessions.list` filters and searches on label and subject. Every one of
    // those read the whole store and JSON-parsed every row to find one or a
    // page. The v2 migration dropped the old `session_id` COLUMN and its index
    // because nothing queried it then -- these three do, so the lookup comes
    // back as an expression index over the blob instead of a second copy of the
    // value in a column that a write could let drift. It is spelt
    // `idx_sessions_session_id_json`, NOT the v2 name: that one indexed a real
    // `session_id` column and v2 drops it by name, so reusing the name would
    // make the two indistinguishable in a schema dump and in the migration test.
    //
    // Same degrade-don't-crash rule as v3: an expression index evaluates
    // json_extract over every existing row, so one malformed blob would throw
    // here and, unguarded, fail open() for the whole store on every boot.
    const createLookupIndexes = () =>
      db.exec(`
      CREATE INDEX IF NOT EXISTS idx_sessions_session_id_json
        ON sessions(NULLIF(TRIM(json_extract(data_json, '$.sessionId')), ''), agent_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_label
        ON sessions(NULLIF(TRIM(json_extract(data_json, '$.label')), ''), agent_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_recency
        ON sessions(updated_at DESC, agent_id DESC, session_key DESC);
    `);
    try {
      createLookupIndexes();
    } catch (err) {
      const quarantined = quarantineMalformedSessionRows(db);
      if (quarantined === 0) {
        throw err;
      }
      log.warn(
        `quarantined ${quarantined} session row(s) with malformed data_json during schema migration; ` +
          `preserved in sessions_quarantine`,
      );
      createLookupIndexes();
    }
  }
  // v6: one index, no column, no row rewrite, no backfill (#735).
  //
  // The primary key is `(agent_id, session_key)`, so a lookup that knows the KEY
  // but not the namespace -- `loadSessionMeta`'s fallback for a legacy key that
  // does not encode its agent -- could not be answered by an index at all. It
  // read every agent's whole store and merged the maps instead: the second,
  // unmarked whole scan in #735, firing on any session event whose key missed
  // the point query.
  //
  // Gated on the INDEX being absent, not on `current < 6`, deliberately. Another
  // lane is adding its own index-only step to this file in the same round, and
  // two lanes bumping one counter means whichever merges second numbers its step
  // below a store that has already migrated past it -- so its index would never
  // be created on a tenant that had booted the first. An existence check is
  // correct in either merge order and costs one catalogue lookup per boot.
  // SCHEMA_VERSION still moves to 6 for the record.
  //
  // No quarantine-and-retry here, unlike v3 and v5, because there is nothing for
  // it to catch: this indexes a plain NOT NULL column, so no `json_extract` runs
  // over existing rows and a malformed blob cannot fail it. What it does keep is
  // their degrade-don't-crash posture -- an index that cannot be built must not
  // take the session store out on every boot, and the lookup that wants it
  // simply stays a scan.
  // Also index `$.sessionFile` (#735). `resolveSessionKeyForTranscriptFile` maps
  // a transcript path back to the session that owns it, and it did that by
  // reading every namespace and comparing resolved paths row by row. Most rows
  // can be found from the sessionId embedded in the filename (the v5 index), but
  // a row whose `sessionFile` was stored as an arbitrary path cannot, so the
  // stored value is indexed too and the two candidate sets are unioned.
  //
  // This one DOES evaluate `json_extract` over every existing row, so it takes
  // the v3/v5 quarantine-and-retry: one malformed blob must not fail `open()`
  // and take the session store out on every boot.
  const hasSessionFileIndex = db
    .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_sessions_session_file_json'`)
    .get();
  if (!hasSessionFileIndex) {
    const createSessionFileIndex = () =>
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_sessions_session_file_json
          ON sessions(NULLIF(TRIM(json_extract(data_json, '$.sessionFile')), ''), agent_id);
      `);
    try {
      createSessionFileIndex();
    } catch (err) {
      const quarantined = quarantineMalformedSessionRows(db);
      if (quarantined === 0) {
        log.warn(
          `idx_sessions_session_file_json not created: ${err instanceof Error ? err.message : String(err)}; ` +
            `transcript-path lookups fall back to the sessionId index alone`,
        );
      } else {
        log.warn(
          `quarantined ${quarantined} session row(s) with malformed data_json during schema migration; ` +
            `preserved in sessions_quarantine`,
        );
        try {
          createSessionFileIndex();
        } catch {
          // Degrade, do not crash-loop: the lookup keeps its other candidate arm.
        }
      }
    }
  }
  const hasSessionKeyIndex = db
    .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_sessions_session_key'`)
    .get();
  if (!hasSessionKeyIndex) {
    try {
      db.exec(`CREATE INDEX IF NOT EXISTS idx_sessions_session_key ON sessions(session_key);`);
    } catch (err) {
      log.warn(
        `idx_sessions_session_key not created: ${err instanceof Error ? err.message : String(err)}; ` +
          `cross-namespace key lookups stay a scan`,
      );
    }
  }
  // Lineage index for the helper-chat surfaces. A chat spawned by another chat
  // is a helper chat; the chat it was spawned from is its lead.
  //
  // Schema v3 already indexes `spawnedBy` and `parentSessionKey`, so ONE hop in
  // either direction is indexed -- but a whole team (a root lead, its helpers,
  // their helpers) still needed a walk up the chain and a breadth-first walk
  // back down, one indexed query per node. `rootSessionKey` makes the whole
  // team a single `WHERE root = ?`.
  //
  // Composite, in this order deliberately: `rootSessionKey` leads because it is
  // the only selective predicate -- the team query -- and `spawnDepth` follows
  // so reading a team level by level is index-only rather than a sort.
  // `spawnDepth` gets no index of its own: on its own it selects most of the
  // store, and the sidebar's helper/lead filter runs against the 1p.db
  // session_index projection, not this table.
  //
  // Absence-gated for the same reason the #735 block above is, and the two
  // landing in either order without either being skipped is the proof that the
  // gate was the right call: a shared version counter would have let whichever
  // merged second number its step below a store already past it.
  //
  // Index only: no column added, no row rewritten, nothing backfilled here.
  // Rows written before this carry no `rootSessionKey` and are filled by the
  // bounded lineage backfill, off the boot path.
  //
  // Quarantine-and-retry, like v3 and v5 and unlike the block above: this is an
  // expression index, so `json_extract` runs over every existing row and one
  // malformed blob would throw here and, unguarded, fail open() for the whole
  // session store on every boot.
  const lineageIndexPresent = db
    .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_sessions_root_key'`)
    .get() as { 1: number } | undefined;
  if (!lineageIndexPresent) {
    const createLineageIndexes = () =>
      db.exec(`
      CREATE INDEX IF NOT EXISTS idx_sessions_root_key
        ON sessions(
          NULLIF(TRIM(json_extract(data_json, '$.rootSessionKey')), ''),
          json_extract(data_json, '$.spawnDepth'),
          agent_id
        );
    `);
    try {
      createLineageIndexes();
    } catch (err) {
      const quarantined = quarantineMalformedSessionRows(db);
      if (quarantined === 0) {
        throw err;
      }
      log.warn(
        `quarantined ${quarantined} session row(s) with malformed data_json during schema migration; ` +
          `preserved in sessions_quarantine`,
      );
      createLineageIndexes();
    }
  }
  // v7: a partial index over the rows that carry ACP metadata (`$.acp`), so
  // the ACP startup identity scan reads those rows and nothing else. Until now
  // that scan paged every row of every agent namespace at boot, JSON and all,
  // to find the handful with `acp`: on tenant-1a2b3c4e at 0.3.249 that was 8,127
  // rows and 30 MB of blobs for 22 hits, one synchronous 19 s block while the
  // volume was cold, and it grew with every chat. Gated on the index being
  // absent, like v6, and quarantine-and-retry like the other expression
  // indexes: `json_extract` runs over every existing row once when it is
  // built, and one malformed blob must not fail `open()` on every boot. Without
  // the index the query still answers; it just scans the namespace as before.
  const acpIndexPresent = db
    .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_sessions_acp'`)
    .get();
  if (!acpIndexPresent) {
    const createAcpIndex = () =>
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_sessions_acp
          ON sessions(agent_id, session_key)
          WHERE json_extract(data_json, '$.acp') IS NOT NULL;
      `);
    try {
      createAcpIndex();
    } catch (err) {
      const quarantined = quarantineMalformedSessionRows(db);
      if (quarantined === 0) {
        log.warn(
          `idx_sessions_acp not created: ${err instanceof Error ? err.message : String(err)}; ` +
            `the ACP startup scan stays a namespace scan`,
        );
      } else {
        log.warn(
          `quarantined ${quarantined} session row(s) with malformed data_json during schema migration; ` +
            `preserved in sessions_quarantine`,
        );
        try {
          createAcpIndex();
        } catch {
          // Degrade, do not crash-loop: the scan keeps working without the index.
        }
      }
    }
  }
  renameArcRoleToRoleOnce(db);
  fillReportsToOnce(db);
  ensureLeadIndex(db);
  moveDivisionLeadsToStartedManagersOnce(db);
  if (current < SCHEMA_VERSION) {
    db.prepare(
      `INSERT INTO sessions_meta (key, value_json) VALUES ('schema_version', ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
    ).run(JSON.stringify(SCHEMA_VERSION));
  }
}

/**
 * Teach the connection the `REGEXP` operator, so `sessions.list`'s regex search
 * runs inside SQLite over text columns instead of JSON.parsing every row into
 * JavaScript to test it. SQLite has no built-in implementation: `x REGEXP y`
 * calls a user function `regexp(y, x)` -- pattern first, subject second -- and
 * errors without one.
 *
 * Case-insensitive to match the JavaScript matcher it replaces, and it swallows
 * an invalid pattern as "no match" for THIS row rather than throwing, because a
 * throw inside the user function aborts the whole statement: one bad pattern
 * from an agent tool would otherwise fail the listing instead of returning
 * nothing. The caller rejects invalid patterns up front; this is the backstop.
 *
 * Patterns are compiled once per statement run and memoised, since SQLite calls
 * the function once per candidate row with the same pattern every time.
 */
function registerRegexpFunction(db: DatabaseSync): void {
  let cachedSource: string | undefined;
  let cachedRegex: RegExp | null = null;
  try {
    db.function("regexp", { deterministic: true }, (pattern: unknown, text: unknown) => {
      if (typeof text !== "string" || text.length === 0) {
        return 0;
      }
      // SQLite hands the pattern through as whatever the caller bound. Only a
      // string is a pattern; anything else matches nothing rather than being
      // coerced into one.
      if (typeof pattern !== "string") {
        return 0;
      }
      const source = pattern;
      if (source !== cachedSource) {
        cachedSource = source;
        try {
          cachedRegex = new RegExp(source, "i");
        } catch {
          cachedRegex = null;
        }
      }
      return cachedRegex?.test(text) ? 1 : 0;
    });
  } catch (err) {
    // Fail-open, exactly like every other capability this store probes: without
    // REGEXP the search path falls back to its substring matcher, which is what
    // an invalid pattern already does today.
    log.warn(`REGEXP function unavailable on sessions.db: ${err instanceof Error ? err.message : String(err)}`);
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
      // A file this build would migrate is copied first, before the WAL pragma
      // writes to it. The copy is synchronous and this open is lazy, so it can
      // land on the first session call of a serving gateway, once per schema
      // change (its log line carries the time it took). A copy that cannot be
      // made leaves the file unmigrated and the store unavailable, below.
      copyStoreBeforeMigration({ db, file, codeVersion: SCHEMA_VERSION, readStoredVersion: readSessionsSchema });
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec(`PRAGMA busy_timeout = ${SESSIONS_DB_BUSY_TIMEOUT_MS};`);
      // NORMAL preserves database consistency in WAL mode while avoiding an
      // extra fsync on every small metadata write. A host power loss may lose
      // the most recent committed metadata transaction, which is preferable to
      // making routine lifecycle writes stall the shared runtime event loop.
      db.exec("PRAGMA synchronous = NORMAL;");
      registerRegexpFunction(db);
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
      // created during k8s volume/permission setup before the runtime's own
      // user could -- makes node:sqlite throw "attempt to write a readonly
      // database" / EACCES on the first write, which would otherwise fail-open
      // permanently (no migration). A 0-byte file is never a real store (a real
      // one carries the schema), so remove it and recreate fresh; the runtime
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
      // Fail-open: the runtime must keep booting even if SQLite is unavailable.
      // Callers fall back to the legacy sessions.json path.
      openFailed = true;
      openFailureCode = errorCode(err);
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
  const known = namespaceByStorePath.get(storePath);
  if (known !== undefined) {
    return known;
  }
  const norm = storePath.replace(/\\/g, "/");
  const m = norm.match(/\/agents\/([^/]+)\/sessions\//);
  // A relative path resolves against the working directory, so only an
  // absolute one is remembered.
  const namespace = m?.[1] ?? path.dirname(path.resolve(storePath));
  if (m?.[1] || path.isAbsolute(storePath)) {
    if (namespaceByStorePath.size >= NAMESPACE_MEMO_LIMIT) {
      namespaceByStorePath.clear();
    }
    namespaceByStorePath.set(storePath, namespace);
  }
  return namespace;
}

// A group walk asks for every agent's namespace once per member (the parent
// lookup spans all stores), so the parse is remembered per store path. The set
// of store paths is the set of agent stores, so the limit is only a backstop.
const NAMESPACE_MEMO_LIMIT = 4_096;
const namespaceByStorePath = new Map<string, string>();

type SessionNamespaceWriteListener = (namespace: string) => void;
const namespaceWriteListeners = new Set<SessionNamespaceWriteListener>();

/**
 * Hear every namespace a session row is written under. The store-target cache
 * (`targets.ts`) uses it to notice a write for an agent it does not list yet,
 * without walking the agents folder on every read. A listener must be O(1):
 * it runs on the hot write path.
 */
export function onSessionNamespaceWrite(listener: SessionNamespaceWriteListener): () => void {
  namespaceWriteListeners.add(listener);
  return () => {
    namespaceWriteListeners.delete(listener);
  };
}

function noteNamespaceWrite(namespace: string): void {
  for (const listener of namespaceWriteListeners) {
    listener(namespace);
  }
}

function serializeEntry(entry: SessionEntry): string {
  const { title: _title, titleSource: _titleSource, titleUpdatedAt: _titleUpdatedAt, ...persisted } = entry;
  return JSON.stringify(persisted);
}

function deserializeEntry(raw: string): SessionEntry | undefined {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const entry = parsed as SessionEntry;
      // B1: migrate legacy field names on read so a point query returns the same
      // shape the whole-map read (`loadSessionStore`) always did. This is the one
      // deserialize choke point for every read primitive (dbReadEntry,
      // dbReadAllEntries, dbListEntries/dbForEachEntry, dbReadEntriesByKeys).
      migrateSessionEntryInPlace(entry);
      return entry;
    }
  } catch {
    // corrupt row -- skip it; the session is recreated on demand
  }
  return undefined;
}

type RawSessionDataRow = {
  data_json: string;
  title: string | null;
  titleSource: string | null;
  titleUpdatedAt: string | null;
};

function corruptEntryIdentity(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function deserializeSessionRow(row: RawSessionDataRow): SessionEntry | undefined {
  const entry = deserializeEntry(row.data_json);
  if (!entry) {
    return undefined;
  }
  entry.title = row.title;
  entry.titleSource = isSessionTitleSource(row.titleSource) ? row.titleSource : null;
  entry.titleUpdatedAt = row.titleUpdatedAt;
  return entry;
}

function isSessionTitleSource(value: unknown): value is SessionTitleSource {
  return value === "user" || value === "auto" || value === "derived" || value === "system";
}

export type SessionDbInspectionIssue = {
  code:
    | "db_unavailable"
    | "db_query_failed"
    | "db_schema_invalid"
    | "sessions_table_missing"
    | "invalid_data_json"
    | "invalid_migration_marker";
  errno?: string;
  sessionKey?: string;
};

export type SessionDbSchemaPreflight = {
  accepted: boolean;
  issue?: SessionDbInspectionIssue;
};

type SqliteTableColumn = {
  name: string;
  type: string;
  notnull: number;
  pk: number;
};

function hasCompatibleSessionSchema(
  sessionColumns: readonly SqliteTableColumn[],
  metaColumns: readonly SqliteTableColumn[],
): boolean {
  const sessions = new Map(sessionColumns.map((column) => [column.name, column]));
  const meta = new Map(metaColumns.map((column) => [column.name, column]));
  const matches = (
    column: SqliteTableColumn | undefined,
    type: string,
    options: { notnull?: boolean; pk?: number } = {},
  ): boolean =>
    !!column &&
    column.type.toUpperCase() === type &&
    (options.notnull === undefined || Boolean(column.notnull) === options.notnull) &&
    (options.pk === undefined || column.pk === options.pk);
  return (
    matches(sessions.get("agent_id"), "TEXT", { notnull: true, pk: 1 }) &&
    matches(sessions.get("session_key"), "TEXT", { notnull: true, pk: 2 }) &&
    matches(sessions.get("updated_at"), "INTEGER", { notnull: true }) &&
    matches(sessions.get("data_json"), "TEXT", { notnull: true }) &&
    matches(meta.get("key"), "TEXT", { pk: 1 }) &&
    matches(meta.get("value_json"), "TEXT", { notnull: true })
  );
}

/**
 * Read-only proof that an existing non-empty database is a compatible session
 * store. Missing databases and the known zero-byte placeholder may initialise;
 * arbitrary or partial SQLite files must remain untouched.
 */
export function preflightSessionsDbSchema(file: string): SessionDbSchemaPreflight {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return { accepted: true };
    }
    return {
      accepted: false,
      issue: {
        code: "db_schema_invalid",
        ...(errorCode(error) ? { errno: errorCode(error) } : {}),
      },
    };
  }
  if (!stat.isFile()) {
    return { accepted: false, issue: { code: "db_schema_invalid" } };
  }
  if (stat.size === 0) {
    return { accepted: true };
  }

  const { DatabaseSync } = requireNodeSqlite();
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const sessionColumns = db.prepare(`PRAGMA table_info(sessions)`).all() as SqliteTableColumn[];
    if (sessionColumns.length === 0) {
      return { accepted: false, issue: { code: "sessions_table_missing" } };
    }
    const metaColumns = db.prepare(`PRAGMA table_info(sessions_meta)`).all() as SqliteTableColumn[];
    if (!hasCompatibleSessionSchema(sessionColumns, metaColumns)) {
      return { accepted: false, issue: { code: "db_schema_invalid" } };
    }
    return { accepted: true };
  } catch (error) {
    return {
      accepted: false,
      issue: {
        code: "db_schema_invalid",
        ...(errorCode(error) ? { errno: errorCode(error) } : {}),
      },
    };
  } finally {
    try {
      db?.close();
    } catch {
      // Best effort for an invalid database handle.
    }
  }
}

export type SessionDbMigrationMarkerInspection = {
  state: "absent" | "valid" | "invalid";
  issues: SessionDbInspectionIssue[];
};

export type SessionDbNamespaceInspection = {
  namespace: string;
  rowCount: number;
  markerPresent: boolean;
  issues: SessionDbInspectionIssue[];
};

export type SessionDbNamespaceInventoryEntry = {
  namespace: string;
  rowCount: number;
  issues: SessionDbInspectionIssue[];
};

export type SessionDbNamespaceInventory = {
  namespaces: SessionDbNamespaceInventoryEntry[];
  issues: SessionDbInspectionIssue[];
};

type RawSessionInspectionRow = {
  session_key: string;
  data_json: string;
};

function inspectRawSessionRows(rows: readonly RawSessionInspectionRow[]): SessionDbInspectionIssue[] {
  const issues: SessionDbInspectionIssue[] = [];
  for (const row of rows) {
    try {
      const parsed: unknown = JSON.parse(row.data_json);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new TypeError("invalid session entry");
      }
    } catch {
      issues.push({ code: "invalid_data_json", sessionKey: row.session_key });
    }
  }
  return issues;
}

function isValidMigrationMarkerValue(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value;
}

function inspectMigrationMarker(s: StoreState, storePath: string): SessionDbMigrationMarkerInspection {
  try {
    const marker = stmt(s, `SELECT value_json FROM sessions_meta WHERE key = ?`).get(migrationMarkerKey(storePath)) as
      | { value_json: string }
      | undefined;
    if (!marker) {
      return { state: "absent", issues: [] };
    }
    try {
      const value: unknown = JSON.parse(marker.value_json);
      return isValidMigrationMarkerValue(value)
        ? { state: "valid", issues: [] }
        : { state: "invalid", issues: [{ code: "invalid_migration_marker" }] };
    } catch {
      return {
        state: "invalid",
        issues: [{ code: "invalid_migration_marker" }],
      };
    }
  } catch (error) {
    return {
      state: "invalid",
      issues: [
        {
          code: "db_query_failed",
          ...(errorCode(error) ? { errno: errorCode(error) } : {}),
        },
      ],
    };
  }
}

/** Strict per-store marker inspection used by the migration gate. */
export function inspectSessionsDbMigrationMarker(storePath: string): SessionDbMigrationMarkerInspection {
  const s = open();
  if (!s) {
    return {
      state: "invalid",
      issues: [
        {
          code: "db_unavailable",
          ...(openFailureCode ? { errno: openFailureCode } : {}),
        },
      ],
    };
  }
  return inspectMigrationMarker(s, storePath);
}

/**
 * Strict raw namespace inventory for cold destructive workflows. This scans
 * every persisted namespace, including rows for agents no longer present in
 * configuration or on disk, and validates every data blob without dropping it.
 */
export function inspectSessionsDbNamespaceInventory(): SessionDbNamespaceInventory {
  const s = open();
  if (!s) {
    return {
      namespaces: [],
      issues: [
        {
          code: "db_unavailable",
          ...(openFailureCode ? { errno: openFailureCode } : {}),
        },
      ],
    };
  }

  try {
    const rows = stmt(
      s,
      `SELECT agent_id, session_key, data_json FROM sessions ORDER BY agent_id ASC, session_key ASC`,
    ).all() as Array<RawSessionInspectionRow & { agent_id: string }>;
    const grouped = new Map<string, RawSessionInspectionRow[]>();
    for (const row of rows) {
      const namespace = row.agent_id;
      const namespaceRows = grouped.get(namespace);
      const rawRow = { session_key: row.session_key, data_json: row.data_json };
      if (namespaceRows) {
        namespaceRows.push(rawRow);
      } else {
        grouped.set(namespace, [rawRow]);
      }
    }
    return {
      namespaces: [...grouped.entries()].map(([namespace, namespaceRows]) => ({
        namespace,
        rowCount: namespaceRows.length,
        issues: inspectRawSessionRows(namespaceRows),
      })),
      issues: [],
    };
  } catch (error) {
    return {
      namespaces: [],
      issues: [
        {
          code: "db_query_failed",
          ...(errorCode(error) ? { errno: errorCode(error) } : {}),
        },
      ],
    };
  }
}

/**
 * Strict, cold-path inspection for destructive migrations and recovery tools.
 * Unlike the runtime reads below, this never turns an unavailable database or
 * an invalid row into an empty namespace.
 */
export function inspectSessionsDbNamespace(storePath: string): SessionDbNamespaceInspection {
  const namespace = sessionStoreNamespace(storePath);
  const s = open();
  if (!s) {
    return {
      namespace,
      rowCount: 0,
      markerPresent: false,
      issues: [
        {
          code: "db_unavailable",
          ...(openFailureCode ? { errno: openFailureCode } : {}),
        },
      ],
    };
  }

  try {
    const rows = stmt(s, `SELECT session_key, data_json FROM sessions WHERE agent_id = ? ORDER BY session_key ASC`).all(
      namespace,
    ) as Array<{ session_key: string; data_json: string }>;
    const issues = inspectRawSessionRows(rows);
    const marker = inspectMigrationMarker(s, storePath);
    issues.push(...marker.issues);
    return {
      namespace,
      rowCount: rows.length,
      markerPresent: marker.state === "valid",
      issues,
    };
  } catch (error) {
    return {
      namespace,
      rowCount: 0,
      markerPresent: false,
      issues: [
        {
          code: "db_query_failed",
          ...(errorCode(error) ? { errno: errorCode(error) } : {}),
        },
      ],
    };
  }
}

// ── Reads ───────────────────────────────────────────────────────────────────

/** Read every entry for an agent as the legacy `Record<key, entry>` map. */
export type SessionNamespacedEntry = {
  namespace: string;
  sessionKey: string;
  entry: SessionEntry;
};

/**
 * Resolve one session key across EVERY namespace, by index (#735).
 *
 * The caller here knows a key but not the agent that owns it -- the legacy
 * session keys that do not encode their agent. Before `idx_sessions_session_key`
 * there was no way to ask the database that question, because the primary key
 * leads with `agent_id`, so the only answer was to read every agent's whole
 * store and merge the maps.
 *
 * Deterministic on a collision: two namespaces CAN hold the same session key,
 * and `ORDER BY agent_id` picks the same one every time rather than whichever
 * directory listing happened to come back first.
 */
export function dbReadEntryAnyNamespace(sessionKey: string): SessionNamespacedEntry | undefined {
  const s = open();
  if (!s) {
    return undefined;
  }
  const row = stmt(
    s,
    `SELECT agent_id, session_key, data_json, title, titleSource, titleUpdatedAt
       FROM sessions WHERE session_key = ? ORDER BY agent_id ASC LIMIT 1`,
  ).get(sessionKey) as (RawSessionDataRow & { agent_id: string; session_key: string }) | undefined;
  if (!row) {
    return undefined;
  }
  const entry = deserializeSessionRow(row);
  return entry ? { namespace: row.agent_id, sessionKey: row.session_key, entry } : undefined;
}

/** A session that hasn't ended: see `dbListNonEndedSessionsWithPool`. */
const NON_ENDED_SESSION_SQL = `(
          json_extract(data_json, '$.status') IN ('running', 'waiting')
          OR (
            json_extract(data_json, '$.endedAt') IS NULL
            AND COALESCE(json_extract(data_json, '$.status'), '') NOT IN ('done', 'failed', 'killed', 'timeout')
          )
        )`;

/** One session of an agent; `idle` when its last turn has ended. */
export type AgentSessionRef = { sessionKey: string; sessionId?: string; idle: boolean };

/**
 * The sessions of one agent (`agentId` normalized), by its namespace or by its key: every non-ended one, and every idle
 * one that isn't a helper. A finished turn writes a terminal status and `endedAt`, and the chat goes on with its next
 * message. A helper is a session with a lead (a key, so it has a colon; the detached mark has none), except a
 * coding-harness conversation (`HarnessChatMode`). Returns `null` when `sessions.db` cannot be opened, so a caller
 * never reads that as "no sessions".
 */
export function dbListSessionsOfAgent(agentId: string): AgentSessionRef[] | null {
  const s = open();
  if (!s) {
    return null;
  }
  const rows = stmt(
    s,
    `SELECT session_key, json_extract(data_json, '$.sessionId') AS session_id, COALESCE(${NON_ENDED_SESSION_SQL}, 0) AS working
       FROM sessions
      WHERE (agent_id = ? OR (session_key >= ? AND session_key < ?))
        AND json_valid(data_json)
        AND (
          ${NON_ENDED_SESSION_SQL}
          OR INSTR(COALESCE(${LEAD_SQL}, ''), ':') = 0
          OR json_extract(data_json, '$.acp.mode') = 'persistent'
        )
      ORDER BY session_key ASC`,
    // `;` follows `:`, so the range holds exactly the keys that start with `agent:<id>:`.
  ).all(agentId, `agent:${agentId}:`, `agent:${agentId};`) as Array<{
    session_key: string;
    session_id: unknown;
    working: number;
  }>;
  return rows.map((row) => ({
    sessionKey: row.session_key,
    ...(typeof row.session_id === "string" ? { sessionId: row.session_id } : {}),
    idle: row.working !== 1,
  }));
}

/**
 * Every stored chat of one agent (`agentId` normalized), by its namespace or by its key, whatever its state: finished
 * helpers and runs too, and a row whose data is damaged, which has no `sessionId`. Returns `null` when `sessions.db`
 * cannot be opened, so a caller never reads that as "no chats".
 */
export function dbListStoredChatsOfAgent(agentId: string): Array<{ sessionKey: string; sessionId?: string }> | null {
  const s = open();
  if (!s) {
    return null;
  }
  const rows = stmt(
    s,
    `SELECT session_key, CASE WHEN json_valid(data_json) THEN json_extract(data_json, '$.sessionId') END AS session_id
       FROM sessions
      WHERE agent_id = ? OR (session_key >= ? AND session_key < ?)
      ORDER BY session_key ASC`,
    // `;` follows `:`, so the range holds exactly the keys that start with `agent:<id>:`.
  ).all(agentId, `agent:${agentId}:`, `agent:${agentId};`) as Array<{ session_key: string; session_id: unknown }>;
  return rows.map((row) => ({
    sessionKey: row.session_key,
    ...(typeof row.session_id === "string" ? { sessionId: row.session_id } : {}),
  }));
}

/**
 * List every non-ended session row across all namespaces in `sessions.db` whose
 * own `poolId` matches `poolId` (case- and whitespace-insensitively).
 * Returns `null` when `sessions.db` cannot be opened so callers that guard
 * destructive actions can fail closed. A session is ended when its status is
 * terminal (`done`, `failed`, `killed`, `timeout`) or `endedAt` is set (except
 * while `status` is `running` or `waiting`, e.g. waiting for a cooldown reset).
 */
export function dbListNonEndedSessionsWithPool(poolId: string): SessionNamespacedEntry[] | null {
  const s = open();
  if (!s) {
    return null;
  }
  const normalized = poolId.trim().toLowerCase();
  if (!normalized) {
    return [];
  }
  const rows = stmt(
    s,
    `SELECT agent_id, session_key, data_json, title, titleSource, titleUpdatedAt
       FROM sessions
      WHERE json_valid(data_json)
        AND json_type(data_json, '$.poolId') = 'text'
        AND LOWER(TRIM(json_extract(data_json, '$.poolId'))) = ?
        AND ${NON_ENDED_SESSION_SQL}
      ORDER BY agent_id ASC, session_key ASC`,
  ).all(normalized) as Array<RawSessionDataRow & { agent_id: string; session_key: string }>;
  const out: SessionNamespacedEntry[] = [];
  for (const row of rows) {
    const entry = deserializeSessionRow(row);
    if (entry) {
      out.push({ namespace: row.agent_id, sessionKey: row.session_key, entry });
    }
  }
  return out;
}

/**
 * Every session row whose own `poolId` matches `poolId` and was picked for that chat by the operator, however its last
 * turn ended: each finished turn writes a terminal status and `endedAt`, and the chat still pays from its picked pool
 * on its next message. Returns `null` when `sessions.db` cannot be opened.
 */
export function dbListSessionsWithOperatorPickedPool(poolId: string): SessionNamespacedEntry[] | null {
  const s = open();
  if (!s) {
    return null;
  }
  const normalized = poolId.trim().toLowerCase();
  if (!normalized) {
    return [];
  }
  const rows = stmt(
    s,
    `SELECT agent_id, session_key, data_json, title, titleSource, titleUpdatedAt
       FROM sessions
      WHERE json_valid(data_json)
        AND json_extract(data_json, '$.poolAssignedBy') = 'operator'
        AND json_type(data_json, '$.poolId') = 'text'
        AND LOWER(TRIM(json_extract(data_json, '$.poolId'))) = ?
      ORDER BY agent_id ASC, session_key ASC`,
  ).all(normalized) as Array<RawSessionDataRow & { agent_id: string; session_key: string }>;
  return rows.flatMap((row) => {
    const entry = deserializeSessionRow(row);
    return entry ? [{ namespace: row.agent_id, sessionKey: row.session_key, entry }] : [];
  });
}

export function dbReadAllEntries(storePath: string, caller: string): Record<string, SessionEntry> {
  const s = open();
  if (!s) {
    return {};
  }
  const ns = sessionStoreNamespace(storePath);
  const out: Record<string, SessionEntry> = {};
  // This is the read+parse-ALL-rows path. It is synchronous, it scales with
  // conversation count, and until now it was invisible: on tenant-1a2b3c4e on
  // 2026-09-08 one pass over the `main` namespace cost 604 ms of the tenant's
  // own CPU (300 ms in SQLite, 304 ms in `JSON.parse`) for 7,343 rows carrying
  // 27.7 MB of `data_json`, and not one of the 222 `[event-loop] blocked` lines
  // that run recorded named it -- because nothing charged it to a name.
  //
  // So it is charged to one, always, the way `infra/loop-holders.ts` says a
  // standing instrument has to be: "always is the only setting that helps,
  // because nobody can arm an instrument for a block they have not had yet."
  // The cost is a `Date.now()` pair around a read that already costs hundreds of
  // milliseconds, and `recordLoopHolder` drops anything that rounds to zero, so
  // a small tenant pays nothing and adds no name to the map.
  //
  // The namespace is in the name because the cost is per agent, and which agent
  // is what says whether a caller should have been a point query
  // (`dbReadEntry`) or a page (`dbListEntries`).
  const startedAt = Date.now();
  // [PLAYER_ONE_SESSION_READALL_DEBUG] the call site on top of the timing, for a
  // session that is hunting one specific caller. Off unless the env var is set;
  // never throws.
  const wantStack = Boolean(process.env.PLAYER_ONE_SESSION_READALL_DEBUG);
  let count = 0;
  for (const row of stmt(
    s,
    `SELECT session_key, data_json, title, titleSource, titleUpdatedAt
       FROM sessions WHERE agent_id = ?`,
  ).all(ns) as Array<RawSessionDataRow & { session_key: string }>) {
    const entry = deserializeSessionRow(row);
    if (entry) {
      out[row.session_key] = entry;
      count++;
    }
  }
  const elapsedMs = Date.now() - startedAt;
  // The caller is part of the name because the namespace alone could not close
  // #735: eight `read-all:main` holds of 140-370 ms arrived together five
  // minutes after every boot on tenant-1a2b3c4e and NOTHING in the log said which
  // periodic job they belonged to, so the attribution had to be inferred from
  // code rather than read off the instrument. A tag is required at every call
  // site (no default) for exactly that reason -- an optional one would have
  // been left off by the caller that needed it most.
  recordLoopHolder(`session-store:read-all:${ns}:${caller}`, elapsedMs);
  if (elapsedMs >= READ_ALL_WARN_MS) {
    log.warn(
      `session-store read-all ns=${ns} caller=${caller} rows=${count} ms=${elapsedMs} ` +
        `-- a whole-store read on a live instance; this should be a point query or a page`,
    );
  }
  if (wantStack) {
    const stack = (new Error().stack ?? "")
      .split("\n")
      .slice(2, 13)
      .map((l) => l.trim())
      .join(" <- ");
    console.error(`[session-readall] ns=${ns} rows=${count} ms=${elapsedMs} stack=${stack}`);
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
    `SELECT data_json, title, titleSource, titleUpdatedAt
       FROM sessions WHERE agent_id = ? AND session_key = ?`,
  ).get(ns, sessionKey) as RawSessionDataRow | undefined;
  const entry = row ? deserializeSessionRow(row) : undefined;
  if (entry) {
    observeSessionGroupFingerprint(ns, sessionKey, entry);
  }
  return entry;
}

/**
 * Destructive maintenance needs to distinguish an authoritative miss from a
 * database/query failure or an unreadable row. The ordinary point-read remains
 * deliberately fail-open for hot runtime paths; this strict variant does not.
 */
export function dbReadEntryStrict(storePath: string, sessionKey: string): SessionDbEntryReadResult {
  const s = open();
  if (!s) {
    return { state: "unavailable" };
  }
  try {
    const ns = sessionStoreNamespace(storePath);
    const row = stmt(
      s,
      `SELECT updated_at, data_json, title, titleSource, titleUpdatedAt
         FROM sessions WHERE agent_id = ? AND session_key = ?`,
    ).get(ns, sessionKey) as (RawSessionDataRow & { updated_at: number }) | undefined;
    if (!row) {
      return { state: "missing" };
    }
    const entry = deserializeSessionRow(row);
    if (entry) {
      observeSessionGroupFingerprint(ns, sessionKey, entry);
    }
    return entry
      ? { state: "found", entry }
      : {
          state: "corrupt",
          updatedAt: row.updated_at,
          identity: corruptEntryIdentity(row.data_json),
          titleSource: isSessionTitleSource(row.titleSource) ? row.titleSource : null,
        };
  } catch {
    return { state: "unavailable" };
  }
}

/**
 * Resolve one entry by a case-insensitive key match, in SQLite. The scale-safe
 * replacement for `loadSessionStore` + a JS case-insensitive scan: SQLite scans the
 * key column (no per-row JSON.parse) and we deserialise only the single matched row.
 * Returns the actual stored key so callers can clean up legacy mixed-case aliases.
 * Used only after an exact point query misses, so the cost is paid on rare lookups
 * (genuinely-absent or legacy-cased sessions), never on the normal hot path.
 */
/**
 * Read every row of one namespace whose key matches ANY of `sessionKeys`
 * case-insensitively, in one statement (#735).
 *
 * The scale-safe replacement for `loadSessionStore` + `findStoreKeysIgnoreCase`,
 * which is how the gateway's legacy-key cleanup found mixed-case variants
 * ("agent:ops:MAIN" beside "agent:ops:main"). That needed ALL matches, not the
 * first, so `dbReadEntryCaseInsensitive`'s `LIMIT 1` could not serve it and the
 * whole-map read survived here after every other caller had moved off it.
 *
 * `COLLATE NOCASE` on the column makes SQLite compare the key column itself, so
 * no row's `data_json` is parsed unless it matched. Ordered by `session_key` so
 * a caller that has to pick among several variants picks the same one on every
 * instance -- the map this replaces was iterated in whatever order the query
 * planner returned, which was never a defined answer.
 */
export function dbFindDamagedKeysIgnoringCase(
  storePath: string,
  sessionKeys: readonly string[],
): DamagedKeysReadResult {
  const s = open();
  if (!s) {
    return { state: "unavailable" };
  }
  const wanted = [...new Set(sessionKeys.map((key) => key.trim()).filter(Boolean))];
  if (wanted.length === 0) {
    return { state: "ok", keys: [] };
  }
  try {
    const ns = sessionStoreNamespace(storePath);
    const placeholders = wanted.map(() => "?").join(", ");
    const rows = stmt(
      s,
      `SELECT session_key, data_json, title, titleSource, titleUpdatedAt
         FROM sessions
        WHERE agent_id = ? AND session_key COLLATE NOCASE IN (${placeholders})
        ORDER BY session_key ASC`,
    ).all(ns, ...(wanted as SQLInputValue[])) as Array<RawSessionDataRow & { session_key: string }>;
    const damaged: string[] = [];
    for (const row of rows) {
      if (!deserializeSessionRow(row)) {
        damaged.push(row.session_key);
      }
    }
    return { state: "ok", keys: damaged };
  } catch {
    return { state: "unavailable" };
  }
}

export function dbReadRawRows(storePath: string, sessionKeys: readonly string[]): RawStoredSessionRow[] {
  const s = open();
  const wanted = [...new Set(sessionKeys.map((key) => key.trim()).filter(Boolean))];
  if (!s || wanted.length === 0) {
    return [];
  }
  const ns = sessionStoreNamespace(storePath);
  const placeholders = wanted.map(() => "?").join(", ");
  const rows = stmt(
    s,
    `SELECT session_key, updated_at, title, titleSource, titleUpdatedAt, data_json
       FROM sessions
      WHERE agent_id = ? AND session_key IN (${placeholders})
      ORDER BY session_key ASC`,
  ).all(ns, ...(wanted as SQLInputValue[])) as Array<{
    session_key: string;
    updated_at: number;
    title: string | null;
    titleSource: string | null;
    titleUpdatedAt: string | null;
    data_json: string;
  }>;
  return rows.map((row) => ({
    sessionKey: row.session_key,
    updatedAt: row.updated_at,
    title: row.title,
    titleSource: row.titleSource,
    titleUpdatedAt: row.titleUpdatedAt,
    dataJson: row.data_json,
  }));
}

export function dbRestoreRawRows(storePath: string, rows: readonly RawStoredSessionRow[]): void {
  const s = open();
  if (!s || rows.length === 0) {
    return;
  }
  const ns = sessionStoreNamespace(storePath);
  const restore = stmt(
    s,
    `INSERT OR REPLACE INTO sessions
       (agent_id, session_key, updated_at, title, titleSource, titleUpdatedAt, data_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  s.db.exec("BEGIN");
  try {
    for (const row of rows) {
      restore.run(ns, row.sessionKey, row.updatedAt, row.title, row.titleSource, row.titleUpdatedAt, row.dataJson);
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
  bumpSessionsDbWriteRevision();
  const rev = ensureGroupRevisionState();
  for (const row of rows) {
    rev.groupFingerprints.delete(`${ns}\0${row.sessionKey}`);
  }
  bumpSessionsDbGroupRevision();
  noteNamespaceWrite(ns);
}

export function dbReadEntriesByKeysCaseInsensitive(
  storePath: string,
  sessionKeys: readonly string[],
): Map<string, SessionEntry> {
  const out = new Map<string, SessionEntry>();
  const s = open();
  const wanted = [...new Set(sessionKeys.map((key) => key.trim()).filter(Boolean))];
  if (!s || wanted.length === 0) {
    return out;
  }
  const ns = sessionStoreNamespace(storePath);
  const placeholders = wanted.map(() => "?").join(", ");
  const rows = stmt(
    s,
    `SELECT session_key, data_json, title, titleSource, titleUpdatedAt
       FROM sessions
      WHERE agent_id = ? AND session_key COLLATE NOCASE IN (${placeholders})
      ORDER BY session_key ASC`,
  ).all(ns, ...(wanted as SQLInputValue[])) as Array<RawSessionDataRow & { session_key: string }>;
  for (const row of rows) {
    const entry = deserializeSessionRow(row);
    if (entry) {
      out.set(row.session_key, entry);
    }
  }
  return out;
}

export function dbReadEntryCaseInsensitive(
  storePath: string,
  sessionKey: string,
): { key: string; entry: SessionEntry } | undefined {
  const s = open();
  if (!s) {
    return undefined;
  }
  const ns = sessionStoreNamespace(storePath);
  const row = stmt(
    s,
    `SELECT session_key, data_json, title, titleSource, titleUpdatedAt
       FROM sessions WHERE agent_id = ? AND session_key = ? COLLATE NOCASE LIMIT 1`,
  ).get(ns, sessionKey) as (RawSessionDataRow & { session_key: string }) | undefined;
  if (!row) {
    return undefined;
  }
  const entry = deserializeSessionRow(row);
  return entry ? { key: row.session_key, entry } : undefined;
}

/** Read just `updatedAt` for one key without deserialising the whole entry. */
export function dbReadUpdatedAt(storePath: string, sessionKey: string): number | undefined {
  const s = open();
  if (!s) {
    return undefined;
  }
  const ns = sessionStoreNamespace(storePath);
  const row = stmt(s, `SELECT updated_at FROM sessions WHERE agent_id = ? AND session_key = ?`).get(ns, sessionKey) as
    | { updated_at: number }
    | undefined;
  return row ? row.updated_at : undefined;
}

/**
 * Every namespace the store holds rows for. A sweep that must address every
 * agent's rows (the lineage backfill) asks this rather than the config: the
 * store carries namespaces no config names (passthrough, engram, retired
 * agents), and on tenant-1a2b3c4e at 0.3.238 the main namespace was 2,268 rows of
 * 7,951 across 23.
 */
export function dbListNamespaces(): string[] {
  const s = open();
  if (!s) {
    return [];
  }
  const rows = stmt(s, `SELECT DISTINCT agent_id FROM sessions ORDER BY agent_id ASC`).all() as Array<{
    agent_id: string;
  }>;
  return rows.map((row) => row.agent_id);
}

export function dbCountEntries(storePath: string): number {
  const s = open();
  if (!s) {
    return 0;
  }
  const ns = sessionStoreNamespace(storePath);
  const row = stmt(s, `SELECT COUNT(*) AS n FROM sessions WHERE agent_id = ?`).get(ns) as { n: number } | undefined;
  return row ? row.n : 0;
}

/**
 * Count entries strictly newer than `updatedAt` (indexed on `updated_at`). The
 * bounded replacement for the maintenance-warning's whole-map recency-rank scan:
 * an active entry's cap-eviction rank is the number of more-recently-updated
 * entries, so it is over the cap iff that count >= maxEntries.
 */
export function dbCountEntriesNewerThan(storePath: string, updatedAt: number): number {
  const s = open();
  if (!s) {
    return 0;
  }
  const ns = sessionStoreNamespace(storePath);
  const row = stmt(s, `SELECT COUNT(*) AS n FROM sessions WHERE agent_id = ? AND updated_at > ?`).get(ns, updatedAt) as
    | { n: number }
    | undefined;
  return row ? row.n : 0;
}

export type SessionBatchField = "sessionId" | "haltedAt" | "status" | "todos" | "todoLists";
export type SessionBatchFields = Partial<{
  sessionId: string;
  haltedAt: number;
  status: string;
  todos: unknown;
  todoLists: unknown;
}>;

const BATCH_SQL: Record<SessionBatchField, string> = {
  sessionId: "json_extract(s.data_json, '$.sessionId') AS sessionId",
  haltedAt: "json_extract(s.data_json, '$.haltedAt') AS haltedAt",
  status: "json_extract(s.data_json, '$.status') AS status",
  todos: "json_extract(s.data_json, '$.todos') AS todos",
  todoLists: "json_extract(s.data_json, '$.todoLists') AS todoLists",
};

/** Read selected JSON fields for `(storePath, sessionKey)` pairs in ONE PK join; throws if DB is unavailable. */
export function dbReadSessionFieldsByKeys(
  targets: ReadonlyArray<{ storePath: string; sessionKey: string }>,
  fields: readonly SessionBatchField[],
): Map<string, SessionBatchFields> {
  const out = new Map<string, SessionBatchFields>();
  if (targets.length === 0 || fields.length === 0) {
    return out;
  }
  const s = open();
  if (!s) {
    throw new Error("sessions database is unavailable");
  }
  const uniqueFields = [...new Set(fields)];
  const pairMap = new Map<string, [string, string]>();
  for (const t of targets) {
    const ns = sessionStoreNamespace(t.storePath);
    pairMap.set(`${ns}\0${t.sessionKey}`, [ns, t.sessionKey]);
  }
  const selectCols = uniqueFields.map((f) => BATCH_SQL[f]).join(", ");
  const rows = stmt(
    s,
    `WITH wanted(agent_id, session_key) AS (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))
     SELECT s.agent_id, s.session_key, ${selectCols}
       FROM sessions s JOIN wanted w ON s.agent_id = w.agent_id AND s.session_key = w.session_key`,
  ).all(JSON.stringify([...pairMap.values()])) as Array<Record<string, unknown>>;
  for (const row of rows) {
    const picked: SessionBatchFields = {};
    for (const f of uniqueFields) {
      const v = row[f];
      if (f === "todos" || f === "todoLists") {
        if (typeof v === "string" && v) {
          try {
            picked[f] = JSON.parse(v);
          } catch {
            // Corrupt field value omitted; other fields still returned.
          }
        }
      } else if (f === "haltedAt") {
        if (typeof v === "number" && Number.isFinite(v)) {
          picked.haltedAt = v;
        }
      } else if (typeof v === "string" && v) {
        picked[f] = v;
      }
    }
    out.set(`${String(row.agent_id)}\0${String(row.session_key)}`, picked);
  }
  return out;
}

/**
 * Read multiple entries by key in one query (bounded multi-point). Returns only
 * the keys that exist, keyed by the `session_key` as stored. O(k), never O(N) --
 * the scale-safe primitive for callers that resolve a SMALL fixed candidate set
 * of keys (e.g. runtime alias/legacy-key candidates) instead of materialising the
 * whole map. Keys are deduped to keep the `IN` list (and the prepared-statement
 * cache) bounded.
 */
export function dbReadEntriesByKeys(storePath: string, sessionKeys: readonly string[]): Map<string, SessionEntry> {
  const out = new Map<string, SessionEntry>();
  const s = open();
  if (!s || sessionKeys.length === 0) {
    return out;
  }
  const ns = sessionStoreNamespace(storePath);
  const keys = [...new Set(sessionKeys)];
  const placeholders = keys.map(() => "?").join(", ");
  for (const row of stmt(
    s,
    `SELECT session_key, data_json, title, titleSource, titleUpdatedAt
       FROM sessions WHERE agent_id = ? AND session_key IN (${placeholders})`,
  ).all(ns, ...keys) as Array<RawSessionDataRow & { session_key: string }>) {
    const entry = deserializeSessionRow(row);
    if (entry) {
      out.set(row.session_key, entry);
    }
  }
  return out;
}

/**
 * Read every persisted child that reports to `parentSessionKey` (LEAD_SQL, the
 * one rule), restricted to the supplied store namespaces. The lead is indexed,
 * so this reverse lookup deserialises only matching child rows rather than
 * every session in the database.
 */
export function dbReadEntriesByParent(
  storePaths: readonly string[],
  parentSessionKey: string,
): SessionDbNamespacedRow[] {
  const s = open();
  const parentKey = parentSessionKey.trim();
  if (!s || !parentKey || storePaths.length === 0) {
    return [];
  }
  const namespaces = [...new Set(storePaths.map((storePath) => sessionStoreNamespace(storePath)))];
  const out: SessionDbNamespacedRow[] = [];
  const namespaceChunkSize = 500;
  for (let offset = 0; offset < namespaces.length; offset += namespaceChunkSize) {
    const chunk = namespaces.slice(offset, offset + namespaceChunkSize);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = stmt(
      s,
      `SELECT agent_id, session_key, data_json, title, titleSource, titleUpdatedAt
         FROM sessions INDEXED BY idx_sessions_lead
        WHERE ${LEAD_SQL} = ?
          AND agent_id IN (${placeholders})`,
    ).all(parentKey, ...chunk) as Array<RawSessionDataRow & { agent_id: string; session_key: string }>;
    for (const row of rows) {
      const entry = deserializeSessionRow(row);
      if (entry) {
        out.push({ namespace: row.agent_id, sessionKey: row.session_key, entry });
      }
    }
  }
  out.sort(
    (left, right) => left.namespace.localeCompare(right.namespace) || left.sessionKey.localeCompare(right.sessionKey),
  );
  return out;
}

export type SessionDbParentChildRow = SessionDbNamespacedRow & {
  /** The stored lead (LEAD_SQL's value), NOT canonicalised. */
  parentKey: string;
};

/**
 * Read every persisted child reporting to any of `parentSessionKeys` (LEAD_SQL),
 * restricted to the supplied store namespaces, in chunked `IN (...)` queries
 * backed by `idx_sessions_lead`. A depth-batched BFS issues one query per tree
 * level instead of one per node.
 */
export function dbReadEntriesByParents(
  storePaths: readonly string[],
  parentSessionKeys: readonly string[],
): SessionDbParentChildRow[] {
  const s = open();
  const parents = [...new Set(parentSessionKeys.map((key) => key.trim()).filter(Boolean))];
  if (!s || parents.length === 0 || storePaths.length === 0) {
    return [];
  }
  const namespaces = [...new Set(storePaths.map((storePath) => sessionStoreNamespace(storePath)))];
  const out: SessionDbParentChildRow[] = [];
  const seen = new Set<string>();
  const parentChunkSize = 400;
  const namespaceChunkSize = 500;
  for (let pOffset = 0; pOffset < parents.length; pOffset += parentChunkSize) {
    const parentChunk = parents.slice(pOffset, pOffset + parentChunkSize);
    const parentPlaceholders = parentChunk.map(() => "?").join(", ");
    for (let nsOffset = 0; nsOffset < namespaces.length; nsOffset += namespaceChunkSize) {
      const nsChunk = namespaces.slice(nsOffset, nsOffset + namespaceChunkSize);
      const nsPlaceholders = nsChunk.map(() => "?").join(", ");
      // Prepare directly rather than caching in `s.statements` so variable-arity
      // `IN (...)` placeholder counts never grow the statement map unboundedly.
      const rows = s.db
        .prepare(
          `SELECT agent_id, session_key, ${LEAD_SQL} AS parent_key, data_json, title, titleSource, titleUpdatedAt
             FROM sessions INDEXED BY idx_sessions_lead
            WHERE ${LEAD_SQL} IN (${parentPlaceholders})
              AND agent_id IN (${nsPlaceholders})`,
        )
        .all(...parentChunk, ...nsChunk) as Array<
        RawSessionDataRow & { agent_id: string; session_key: string; parent_key: string }
      >;
      for (const row of rows) {
        const identity = `${row.parent_key}\u0000${row.agent_id}\u0000${row.session_key}`;
        if (seen.has(identity)) {
          continue;
        }
        seen.add(identity);
        const entry = deserializeSessionRow(row);
        if (entry) {
          observeSessionGroupFingerprint(row.agent_id, row.session_key, entry);
          out.push({
            namespace: row.agent_id,
            sessionKey: row.session_key,
            parentKey: row.parent_key,
            entry,
          });
        }
      }
    }
  }
  out.sort(
    (left, right) =>
      left.parentKey.localeCompare(right.parentKey) ||
      left.namespace.localeCompare(right.namespace) ||
      left.sessionKey.localeCompare(right.sessionKey),
  );
  return out;
}

/**
 * Whether any OTHER entry for this agent already carries `label` (an indexed-ish
 * existence check, never a whole-map materialise). `exceptKey` excludes the row
 * being patched so a no-op rename of an entry to its own label is not flagged.
 * Backed by `json_extract` on the rare label-patch path; promote to a generated
 * `label` column + index only if that path proves hot.
 */
export function dbIsLabelTaken(storePath: string, label: string, exceptKey?: string): boolean {
  const s = open();
  if (!s) {
    return false;
  }
  const ns = sessionStoreNamespace(storePath);
  const row =
    exceptKey !== undefined
      ? stmt(
          s,
          `SELECT 1 AS hit FROM sessions WHERE agent_id = ? AND json_extract(data_json, '$.label') = ? AND session_key <> ? LIMIT 1`,
        ).get(ns, label, exceptKey)
      : stmt(
          s,
          `SELECT 1 AS hit FROM sessions WHERE agent_id = ? AND json_extract(data_json, '$.label') = ? LIMIT 1`,
        ).get(ns, label);
  return !!row;
}

// ── Writes ──────────────────────────────────────────────────────────────────

type RawSessionTitleRow = {
  title: string | null;
  titleSource: string | null;
  titleUpdatedAt: string | null;
};

function titleSnapshot(row: RawSessionTitleRow): SessionTitleSnapshot {
  return {
    title: row.title,
    titleSource: isSessionTitleSource(row.titleSource) ? row.titleSource : null,
    titleUpdatedAt: row.titleUpdatedAt,
  };
}

function readTitleRow(s: StoreState, namespace: string, sessionKey: string): RawSessionTitleRow | undefined {
  return stmt(
    s,
    `SELECT title, titleSource, titleUpdatedAt
       FROM sessions WHERE agent_id = ? AND session_key = ?`,
  ).get(namespace, sessionKey) as RawSessionTitleRow | undefined;
}

/**
 * Apply one provenance-guarded title write. The caller holds the session-store
 * lock, so the returned previous snapshot can be restored without racing a
 * second title writer. This statement never touches `updated_at` or `data_json`.
 */
export function dbSetTitle(params: {
  storePath: string;
  sessionKey: string;
  title: string | null;
  source: SessionTitleSource;
  timestamp?: string;
}): SessionTitleWriteResult {
  const s = open();
  if (!s) {
    return { state: "missing", previous: null, current: null };
  }
  const namespace = sessionStoreNamespace(params.storePath);
  const previousRow = readTitleRow(s, namespace, params.sessionKey);
  if (!previousRow) {
    return { state: "missing", previous: null, current: null };
  }
  const previous = titleSnapshot(previousRow);
  const blank = typeof params.title !== "string" || params.title.trim().length === 0;
  if (params.source !== "user" && blank) {
    return { state: "unchanged", previous, current: previous };
  }
  const title = blank ? null : params.title;
  const source = blank ? null : params.source;
  const timestamp = params.timestamp ?? new Date().toISOString();
  const eligibility =
    params.source === "user" ? "1 = 1" : "(title IS NULL OR TRIM(title) = '' OR titleSource IN ('derived', 'system'))";
  const changed = stmt(
    s,
    `UPDATE sessions
        SET title = ?, titleSource = ?, titleUpdatedAt = ?
      WHERE agent_id = ? AND session_key = ?
        AND ${eligibility}
        AND (title IS NOT ? OR titleSource IS NOT ? OR (? = 'user' AND titleUpdatedAt IS NULL))`,
  ).run(title, source, timestamp, namespace, params.sessionKey, title, source, params.source);
  if (Number(changed.changes ?? 0) === 0) {
    return { state: "unchanged", previous, current: previous };
  }
  bumpSessionsDbWriteRevision();
  return {
    state: "changed",
    previous,
    current: { title, titleSource: source, titleUpdatedAt: timestamp },
  };
}

/** Restore an exact title snapshot after a cross-database mirror failure. */
export function dbRestoreTitle(storePath: string, sessionKey: string, snapshot: SessionTitleSnapshot): boolean {
  const s = open();
  if (!s) {
    return false;
  }
  const result = stmt(
    s,
    `UPDATE sessions
        SET title = ?, titleSource = ?, titleUpdatedAt = ?
      WHERE agent_id = ? AND session_key = ?`,
  ).run(snapshot.title, snapshot.titleSource, snapshot.titleUpdatedAt, sessionStoreNamespace(storePath), sessionKey);
  const changed = Number(result.changes ?? 0) > 0;
  if (changed) {
    bumpSessionsDbWriteRevision();
  }
  return changed;
}

/**
 * Import a mirror-only seed exactly once when its runtime session row appears.
 * Null provenance is retained as null and protected from machine replacement.
 */
export function dbImportTitleIfUntouched(params: {
  storePath: string;
  sessionKey: string;
  title: string;
  titleSource: SessionTitleSource | null;
  timestamp?: string;
}): SessionTitleWriteResult {
  const s = open();
  if (!s) {
    return { state: "missing", previous: null, current: null };
  }
  const namespace = sessionStoreNamespace(params.storePath);
  const previousRow = readTitleRow(s, namespace, params.sessionKey);
  if (!previousRow) {
    return { state: "missing", previous: null, current: null };
  }
  const previous = titleSnapshot(previousRow);
  if (!params.title.trim()) {
    return { state: "unchanged", previous, current: previous };
  }
  const timestamp = params.timestamp ?? new Date().toISOString();
  const changed = stmt(
    s,
    `UPDATE sessions
        SET title = ?, titleSource = ?, titleUpdatedAt = ?
      WHERE agent_id = ? AND session_key = ?
        AND titleUpdatedAt IS NULL
        AND (title IS NULL OR TRIM(title) = '')
        AND titleSource IS NULL`,
  ).run(params.title, params.titleSource, timestamp, namespace, params.sessionKey);
  if (Number(changed.changes ?? 0) === 0) {
    return { state: "unchanged", previous, current: previous };
  }
  bumpSessionsDbWriteRevision();
  return {
    state: "changed",
    previous,
    current: {
      title: params.title,
      titleSource: params.titleSource,
      titleUpdatedAt: timestamp,
    },
  };
}

export type SessionTitleCursorRow = SessionTitleSnapshot & {
  cursor: number;
  sessionKey: string;
};

/** One bounded authority page for the restart-safe cache reconciler. */
export function dbListTitlesAfterCursor(storePath: string, cursor: number, limit: number): SessionTitleCursorRow[] {
  const s = open();
  if (!s) {
    return [];
  }
  const rows = stmt(
    s,
    `SELECT rowid AS cursor, session_key, title, titleSource, titleUpdatedAt
       FROM sessions
      WHERE agent_id = ? AND rowid > ?
      ORDER BY rowid ASC
      LIMIT ?`,
  ).all(sessionStoreNamespace(storePath), Math.max(0, Math.floor(cursor)), Math.max(1, Math.floor(limit))) as Array<
    RawSessionTitleRow & { cursor: number; session_key: string }
  >;
  return rows.map((row) => ({
    cursor: row.cursor,
    sessionKey: row.session_key,
    ...titleSnapshot(row),
  }));
}

const UPSERT_SQL = `
  INSERT INTO sessions (agent_id, session_key, updated_at, data_json)
  VALUES (?, ?, ?, ?)
  ON CONFLICT(agent_id, session_key) DO UPDATE SET
    updated_at = excluded.updated_at,
    data_json  = excluded.data_json`;

/**
 * Run a write against `sessions.db` without parking the event loop on a
 * competing writer's lock.
 *
 * Every ordinary webchat turn makes several writes through this store, and on
 * this platform another PROCESS can hold the WAL single-writer lock -- a CLI
 * invocation, a `player-one-vault` wrapper. With the
 * pragma alone each contended write stops the loop for up to five seconds; the
 * 0.3.194 shakedown's window carried blocks of 2027, 1828, 1706 and 1201 ms
 * around four concurrent turns. This waits in JavaScript instead, handing the
 * loop back between attempts, with the same five-second tolerance.
 *
 * `run` is retried after a busy failure, so it must take the write lock as its
 * first act (a single statement, or `BEGIN IMMEDIATE`) and must not have
 * written anything by the time it can fail busy.
 *
 * Fail-open like every other entry point here: when SQLite is unavailable the
 * store is not open, there is no connection to set a pragma on, and `run` is
 * called once so its own null-store branch answers.
 */
export function runSessionsDbWrite<T>(run: () => T, opts?: { budgetMs?: number }): Promise<T> {
  const s = open();
  if (!s) {
    return Promise.resolve(run());
  }
  return runSqliteWrite({
    db: s.db,
    busyTimeoutMs: SESSIONS_DB_BUSY_TIMEOUT_MS,
    budgetMs: opts?.budgetMs,
    run,
  });
}

/** Upsert a single entry. O(1) -- the hot-path write. */
export function dbUpsertEntry(storePath: string, sessionKey: string, entry: SessionEntry): boolean {
  const s = open();
  if (!s) {
    return false;
  }
  const ns = sessionStoreNamespace(storePath);
  stmt(s, UPSERT_SQL).run(ns, sessionKey, entry.updatedAt ?? 0, serializeEntry(entry));
  bumpSessionsDbWriteRevision();
  noteSessionGroupUpsert(ns, sessionKey, entry);
  noteNamespaceWrite(ns);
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
  if (changed > 0) {
    bumpSessionsDbWriteRevision();
    const rev = ensureGroupRevisionState();
    for (const key of keys) {
      rev.groupFingerprints.delete(`${ns}\0${key}`);
    }
    bumpSessionsDbGroupRevision();
  }
  return changed;
}

export type DeleteCorruptSessionDbEntryResult = "deleted" | "missing" | "conflict" | "unavailable";

/** Exact-CAS deletion for a row whose serialized entry cannot be decoded. Keeps a quarantine copy first in the same transaction. */
export function dbDeleteCorruptEntryExact(params: {
  storePath: string;
  sessionKey: string;
  updatedAt: number;
  identity: string;
  /** A row whose titleSource is `user` is a conflict, as a changed one is. */
  keepUserTitle?: boolean;
}): DeleteCorruptSessionDbEntryResult {
  const s = open();
  if (!s) {
    return "unavailable";
  }
  try {
    createSessionsQuarantineTable(s.db);
    const ns = sessionStoreNamespace(params.storePath);
    const keepUserTitle = params.keepUserTitle === true;
    s.db.exec("BEGIN");
    try {
      const row = stmt(
        s,
        `SELECT updated_at, data_json, titleSource FROM sessions WHERE agent_id = ? AND session_key = ?`,
      ).get(ns, params.sessionKey) as { updated_at: number; data_json: string; titleSource: string | null } | undefined;
      if (!row) {
        s.db.exec("ROLLBACK");
        return "missing";
      }
      if (
        row.updated_at !== params.updatedAt ||
        corruptEntryIdentity(row.data_json) !== params.identity ||
        deserializeEntry(row.data_json) ||
        (keepUserTitle && row.titleSource === "user")
      ) {
        s.db.exec("ROLLBACK");
        return "conflict";
      }
      keepDamagedRowInTx(s.db, ns, params.sessionKey, "damaged_row_deleted");
      const removed = stmt(
        s,
        `DELETE FROM sessions
          WHERE agent_id = ? AND session_key = ? AND updated_at = ? AND data_json = ?
            AND (? = 0 OR titleSource IS NOT 'user')`,
      ).run(ns, params.sessionKey, params.updatedAt, row.data_json, keepUserTitle ? 1 : 0);
      if (Number(removed.changes ?? 0) !== 1) {
        s.db.exec("ROLLBACK");
        return "conflict";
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
    bumpSessionsDbWriteRevision();
    ensureGroupRevisionState().groupFingerprints.delete(`${ns}\0${params.sessionKey}`);
    bumpSessionsDbGroupRevision();
    return "deleted";
  } catch {
    return "unavailable";
  }
}

/**
 * Reconcile a full in-memory store map to the DB in one transaction: upsert
 * every present entry and delete any healthy namespaced row not in `store`.
 * Existing unparseable rows are preserved in place so whole-store writes never
 * drop damaged records.
 */
export function dbReplaceAllEntries(storePath: string, store: Record<string, SessionEntry>): void {
  const s = open();
  if (!s) {
    return;
  }
  const ns = sessionStoreNamespace(storePath);
  const upsert = stmt(s, UPSERT_SQL);
  const keepKeys = new Set(Object.keys(store));
  const keepKeysLower = new Set(Object.keys(store).map((key) => key.toLowerCase()));
  s.db.exec("BEGIN");
  try {
    const existing = stmt(
      s,
      `SELECT session_key, data_json, title, titleSource, titleUpdatedAt FROM sessions WHERE agent_id = ?`,
    ).all(ns) as Array<RawSessionDataRow & { session_key: string }>;
    const healthyKeys = new Set<string>();
    const corruptKeys = new Set<string>();
    for (const row of existing) {
      if (deserializeSessionRow(row)) {
        healthyKeys.add(row.session_key);
      } else {
        corruptKeys.add(row.session_key);
      }
    }
    const healthyKeysLower = new Set([...healthyKeys].map((key) => key.toLowerCase()));
    for (const corruptKey of corruptKeys) {
      if (
        keepKeys.has(corruptKey) ||
        (keepKeysLower.has(corruptKey.toLowerCase()) && !healthyKeysLower.has(corruptKey.toLowerCase()))
      ) {
        throw new Error(`damaged_session_row:${corruptKey}`);
      }
    }
    for (const [sessionKey, entry] of Object.entries(store)) {
      if (!entry) {
        continue;
      }
      upsert.run(ns, sessionKey, entry.updatedAt ?? 0, serializeEntry(entry));
    }
    // Delete healthy rows that are no longer present in the map (handles
    // maintenance deletions + key renames performed by whole-map mutators)
    // while leaving damaged rows intact.
    const del = stmt(s, `DELETE FROM sessions WHERE agent_id = ? AND session_key = ?`);
    for (const row of existing) {
      if (!keepKeys.has(row.session_key) && !corruptKeys.has(row.session_key)) {
        del.run(ns, row.session_key);
      }
    }
    s.db.exec("COMMIT");
    bumpSessionsDbWriteRevision();
    bumpSessionsDbGroupRevision(true);
    const rev = ensureGroupRevisionState();
    for (const [sessionKey, entry] of Object.entries(store)) {
      if (!entry) {
        continue;
      }
      if (rev.groupFingerprints.size >= MAX_GROUP_FINGERPRINT_ENTRIES) {
        break;
      }
      rev.groupFingerprints.set(`${ns}\0${sessionKey}`, sessionGroupStructuralFingerprint(entry));
    }
    noteNamespaceWrite(ns);
  } catch (err) {
    try {
      s.db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }
}

// ── Paginated / streaming reads (the scale-safe "needs-all" path) ────────────

export type SessionListOrder = "recent" | "oldest";

export type SessionListOptions = {
  /**
   * Who is asking, for an UNBOUNDED listing (#735).
   *
   * A listing with no `limit` reads and deserialises every row of the namespace
   * -- the same cost as `loadSessionStore`, by a different door, and until now
   * with none of its instrument. The read-all marker made the cron reaper's
   * whole-store scan visible; this one is what keeps a caller from getting the
   * same cost for free by asking for "a page" of unlimited size.
   *
   * Optional rather than required, deliberately: `dbListEntriesPage` has many
   * bounded callers for whom this is meaningless, and a required field would be
   * noise on every one of them. An unbounded listing that does not name itself
   * is charged to `unattributed`, which is the signal to come and name it.
   */
  caller?: string;
  limit?: number;
  offset?: number;
  /** Sort by `updated_at`: newest-first (default) or oldest-first (sweeps). */
  order?: SessionListOrder;
};

/**
 * Read one page of entries ordered by `updated_at` (indexed). The scale-safe
 * replacement for `loadSessionStore` on listing paths: a caller pages through
 * 100k+ sessions without ever materialising the whole map in memory.
 */
export function dbListEntriesPage(storePath: string, opts: SessionListOptions = {}): SessionDbListPage {
  const s = open();
  if (!s) {
    return { rows: [], corruptRows: [], scanned: 0 };
  }
  const ns = sessionStoreNamespace(storePath);
  const dir = opts.order === "oldest" ? "ASC" : "DESC";
  const limit = opts.limit != null && opts.limit >= 0 ? opts.limit : -1; // -1 = no limit
  const offset = opts.offset != null && opts.offset > 0 ? opts.offset : 0;
  const out: SessionDbRow[] = [];
  const corruptRows: SessionDbCorruptRow[] = [];
  // An unbounded listing is a whole-namespace read wearing a page's clothes, so
  // it is timed and charged like one. Bounded callers pay nothing: no clock, no
  // marker, and `recordLoopHolder` drops anything that rounds to zero anyway.
  const unbounded = limit < 0;
  const startedAt = unbounded ? Date.now() : 0;
  const rawRows = stmt(
    s,
    `SELECT session_key, updated_at, data_json, title, titleSource, titleUpdatedAt
       FROM sessions WHERE agent_id = ?
     ORDER BY updated_at ${dir}, session_key ${dir} LIMIT ? OFFSET ?`,
  ).all(ns, limit, offset) as Array<RawSessionDataRow & { session_key: string; updated_at: number }>;
  for (const row of rawRows) {
    const entry = deserializeSessionRow(row);
    if (entry) {
      out.push({ sessionKey: row.session_key, entry });
    } else {
      corruptRows.push({
        sessionKey: row.session_key,
        updatedAt: row.updated_at,
        identity: corruptEntryIdentity(row.data_json),
        titleSource: isSessionTitleSource(row.titleSource) ? row.titleSource : null,
      });
    }
  }
  if (unbounded) {
    const caller = opts.caller ?? "unattributed";
    const elapsedMs = Date.now() - startedAt;
    recordLoopHolder(`session-store:list-all:${ns}:${caller}`, elapsedMs);
    if (elapsedMs >= READ_ALL_WARN_MS) {
      log.warn(
        `session-store list-all ns=${ns} caller=${caller} rows=${out.length} ms=${elapsedMs} ` +
          `-- an unbounded listing is a whole-namespace read; pass a limit or a filter`,
      );
    }
  }
  return { rows: out, corruptRows, scanned: rawRows.length };
}

// ── Combined cross-namespace listing (the gateway `sessions.list` page) ──────

/**
 * One agent store in a combined listing: the `agent_id` its rows carry, and the
 * agent id its bare keys canonicalise under. For production store paths the two
 * are the same string; for a custom layout the namespace is a directory, which
 * is exactly why the mapping has to be passed rather than assumed.
 */
export type SessionCombinedNamespace = {
  namespace: string;
  agentPrefix: string;
};

export type SessionCombinedListFilter = {
  namespaces: readonly SessionCombinedNamespace[];
  includeGlobal?: boolean;
  includeUnknown?: boolean;
  /** Restrict to one agent's canonical keys (NOT the same as `agent_id`). */
  agentId?: string;
  /**
   * Canonical lead values to match, by the wire's old name: the session each
   * row reports to (LEAD_SQL), not only who spawned it. A LIST, not one string: the merged
   * map held `spawnedBy` already canonicalised, and more than one stored
   * spelling canonicalises to the same key (a bare value, and the `main` alias
   * config resolves). The caller computes the set -- see
   * `listSessionsPageCooperatively`.
   */
  spawnedBy?: readonly string[];
  /**
   * Only these canonical keys, when set; an empty list matches nothing.
   * Compared with the canonical key, lower-cased and trimmed as that is.
   */
  keys?: readonly string[];
  label?: string;
  updatedAfter?: number;
  updatedBefore?: number;
  search?: string;
  regex?: boolean;
  /**
   * Keys another authority already matched `search` against, OR-ed into the
   * search: the chat catalogue's stored first message (#734), which lives in
   * 1p.db and so cannot join this query. Compared with the canonical key,
   * lower-cased and trimmed as that is. Ignored without `search`.
   */
  searchKeys?: readonly string[];
};

type SqlFragment = { sql: string; params: SQLInputValue[] };

/**
 * `canonicalizeSessionKeyForAgent(agentId, session_key)` written in SQL.
 *
 * The canonical key is NOT the stored key and NOT derivable from `agent_id`
 * alone: a row stored in agent A's namespace whose key already begins `agent:b:`
 * canonicalises into B. Filtering a combined listing on `agent_id` would
 * therefore put that row under the wrong agent and hide it from the right one.
 * The per-namespace prefix arrives as an inline CASE so the whole thing stays a
 * scalar expression -- a CTE here would block the recency index.
 */
function canonicalKeySql(namespaces: readonly SessionCombinedNamespace[]): SqlFragment {
  const params: SQLInputValue[] = [];
  const branches = namespaces
    .map(({ namespace, agentPrefix }) => {
      params.push(namespace, agentPrefix);
      return "WHEN ? THEN ?";
    })
    .join(" ");
  const prefix = branches ? `CASE agent_id ${branches} ELSE '' END` : "''";
  return {
    sql:
      "CASE WHEN lower(trim(session_key)) IN ('global','unknown') " +
      "OR lower(trim(session_key)) LIKE 'agent:%' THEN lower(trim(session_key)) " +
      `ELSE 'agent:' || (${prefix}) || ':' || lower(trim(session_key)) END`,
    params,
  };
}

/**
 * `canonicalizeSpawnedByForAgent` in SQL, minus the main-alias step.
 *
 * That step reads config, so it cannot be expressed here. Instead the caller
 * passes every canonical value that should match -- the resolved main key AND
 * the `agent:<id>:main` spelling that resolves to it -- and this expression only
 * has to reproduce the prefixing of a bare value.
 */
function canonicalSpawnedBySql(namespaces: readonly SessionCombinedNamespace[]): SqlFragment {
  const params: SQLInputValue[] = [];
  const branches = namespaces
    .map(({ namespace, agentPrefix }) => {
      params.push(namespace, agentPrefix);
      return "WHEN ? THEN ?";
    })
    .join(" ");
  const prefix = branches ? `CASE agent_id ${branches} ELSE '' END` : "''";
  // Who the row reports to (LEAD_SQL), not who started it: a session moved
  // under another manager is that manager's child for a `spawnedBy` filter too,
  // the tree visibility a sandboxed agent's tools are held to included.
  const stored = `lower(trim(${LEAD_SQL}))`;
  return {
    sql:
      `CASE WHEN ${stored} IN ('global','unknown') OR ${stored} LIKE 'agent:%' THEN ${stored} ` +
      `ELSE 'agent:' || (${prefix}) || ':' || ${stored} END`,
    params,
  };
}

/** The text columns `sessions.list`'s search matches, in SQL. */
const SEARCHABLE_JSON_PATHS = [
  "$.label",
  "$.subject",
  "$.sessionId",
  "$.displayName",
  "$.groupChannel",
  "$.space",
  "$.origin.label",
] as const;

/**
 * Every predicate `sessions.list` applies, as one WHERE clause.
 *
 * The cron-run exclusion needs REGEXP because the rule is "the part after
 * `agent:<id>:` is exactly `cron:<x>:run:<y>`", and neither LIKE nor GLOB can
 * say "no colons in this segment" -- GLOB's `*` matches colons, so
 * `agent:a:b:cron:x:run:y` would be wrongly excluded. Callers must check
 * `dbSupportsRegexp()` first and fall back to the whole-map path when it is
 * false, rather than silently listing cron runs that today are hidden.
 */
function combinedListWhere(filter: SessionCombinedListFilter): SqlFragment {
  const ck = canonicalKeySql(filter.namespaces);
  const clauses: string[] = [];
  const params: SQLInputValue[] = [];

  const namespaceList = filter.namespaces.map((n) => n.namespace);
  clauses.push(`agent_id IN (${namespaceList.map(() => "?").join(", ")})`);
  params.push(...namespaceList);

  // Cron run sessions are never listed, at any filter.
  //
  // The cheap column test runs first and settles almost every row: canonicalising
  // only ever ADDS an `agent:<id>:` prefix, so a key that has no `cron:` in it
  // stored cannot acquire one. Only the few that do pay the canonical-key CASE
  // and the REGEXP callback. Without that ordering the callback would fire once
  // per row of the store on the COUNT, which is the scan this change removes.
  clauses.push(`NOT (session_key LIKE '%cron:%' AND (${ck.sql}) REGEXP '^agent:[^:]+:cron:[^:]+:run:[^:]+$')`);
  params.push(...ck.params);

  // `global` and `unknown` pass through canonicalisation untouched, and no other
  // stored key can canonicalise TO them, so the raw column is the exact test.
  if (filter.includeGlobal !== true) {
    clauses.push(`lower(trim(session_key)) <> 'global'`);
  }
  if (filter.includeUnknown !== true) {
    clauses.push(`lower(trim(session_key)) <> 'unknown'`);
  }

  if (filter.agentId) {
    // The agent filter drops global/unknown outright, then matches the
    // canonical prefix -- which is the stored prefix when there is one and the
    // namespace's otherwise.
    clauses.push(`(${ck.sql}) NOT IN ('global','unknown') AND (${ck.sql}) LIKE ?`);
    params.push(...ck.params, ...ck.params, `agent:${filter.agentId}:%`);
  }

  if (filter.spawnedBy && filter.spawnedBy.length > 0) {
    // `spawnedBy` is canonicalised exactly as a session key is -- an agent prefix
    // added to a bare value -- and the merged map held the canonicalised form.
    // Comparing the RAW column would silently miss every child whose parent was
    // recorded bare, which the map's merge used to fix up on the way in.
    const spawnedByCanonical = canonicalSpawnedBySql(filter.namespaces);
    const placeholders = filter.spawnedBy.map(() => "?").join(", ");
    clauses.push(`(${ck.sql}) NOT IN ('global','unknown') AND (${spawnedByCanonical.sql}) IN (${placeholders})`);
    params.push(...ck.params, ...spawnedByCanonical.params, ...filter.spawnedBy);
  }

  if (filter.keys) {
    // A set the caller settled elsewhere (the agent tool's own tree), tested
    // as `searchKeys` is: one membership test against a set SQLite builds once
    // per statement, so the page keeps its recency-index scan.
    const keys = [...new Set(filter.keys.map((key) => key.trim().toLowerCase()).filter(Boolean))];
    clauses.push(`(${ck.sql}) IN (SELECT value FROM json_each(?))`);
    params.push(...ck.params, JSON.stringify(keys));
  }

  if (filter.label) {
    clauses.push(`json_extract(data_json, '$.label') = ?`);
    params.push(filter.label);
  }

  if (filter.updatedAfter !== undefined) {
    clauses.push(`updated_at >= ?`);
    params.push(filter.updatedAfter);
  }
  if (filter.updatedBefore !== undefined) {
    clauses.push(`updated_at <= ?`);
    params.push(filter.updatedBefore);
  }

  const search = filter.search?.trim();
  if (search) {
    const fields: SqlFragment[] = [
      { sql: `(${ck.sql})`, params: ck.params },
      { sql: "title", params: [] },
      ...SEARCHABLE_JSON_PATHS.map((jsonPath) => ({
        sql: `json_extract(data_json, '${jsonPath}')`,
        params: [] as SQLInputValue[],
      })),
    ];
    // ESCAPE so a literal % or _ in the needle stays literal, matching the
    // JavaScript `includes` this replaces.
    const needle = filter.regex === true ? search : `%${search.replace(/[\\%_]/g, "\\$&")}%`.toLowerCase();
    const test = (field: string) =>
      filter.regex === true ? `${field} REGEXP ?` : `lower(${field}) LIKE ? ESCAPE '\\'`;
    const tests = fields.map((field) => test(field.sql));
    for (const field of fields) {
      params.push(...field.params, needle);
    }
    // One membership test per row against a set SQLite builds once per
    // statement from the bound JSON array, so the page keeps its recency-index
    // scan and the count stays a single pass.
    const searchKeys = [...new Set((filter.searchKeys ?? []).map((key) => key.trim().toLowerCase()).filter(Boolean))];
    if (searchKeys.length > 0) {
      tests.push(`(${ck.sql}) IN (SELECT value FROM json_each(?))`);
      params.push(...ck.params, JSON.stringify(searchKeys));
    }
    clauses.push(`(${tests.join(" OR ")})`);
  }

  return { sql: clauses.join(" AND "), params };
}

/** Test-only: the query plans behind one combined page, for the scale tests. */
export function dbExplainForTests(
  filter: SessionCombinedListFilter,
  page: { limit?: number; offset?: number } = {},
): string[] {
  const s = open();
  if (!s) {
    return [];
  }
  const where = combinedListWhere(filter);
  const limit = page.limit ?? -1;
  const offset = page.offset ?? 0;
  const explain = (sql: string, params: SQLInputValue[]) =>
    (
      s.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{
        detail: string;
      }>
    ).map((r) => r.detail);
  return [
    ...explain(`SELECT count(*) AS n FROM sessions WHERE ${where.sql}`, where.params).map((d) => `count: ${d}`),
    ...explain(
      `SELECT agent_id, session_key, updated_at, data_json, title, titleSource, titleUpdatedAt
         FROM sessions INDEXED BY idx_sessions_recency WHERE ${where.sql}
       ORDER BY updated_at DESC, agent_id DESC, session_key DESC LIMIT ? OFFSET ?`,
      [...where.params, limit, offset],
    ).map((d) => `rows: ${d}`),
  ];
}

/**
 * Whether this connection can serve the combined listing at all.
 *
 * Two capabilities, both of which a degraded store can lack and neither of which
 * may fail silently: the `REGEXP` function (see `registerRegexpFunction`), and
 * `idx_sessions_recency`, which the page query names with `INDEXED BY` so a
 * planner choice can never quietly turn the listing back into a sort of the
 * whole store. A store that lacks either falls back to the whole-map read --
 * slow and correct, rather than fast and wrong.
 */
export function dbSupportsCombinedListing(): boolean {
  const s = open();
  if (!s) {
    return false;
  }
  try {
    stmt(s, `SELECT 'x' REGEXP 'x' AS hit`).get();
    const index = stmt(s, `SELECT 1 AS hit FROM sqlite_schema WHERE type = 'index' AND name = ?`).get(
      "idx_sessions_recency",
    );
    return !!index;
  } catch {
    return false;
  }
}

/** Where a chunked read left off, in the listing's own sort order. */
export type SessionCombinedCursor = {
  updatedAt: number;
  namespace: string;
  sessionKey: string;
};

export type SessionCombinedChunk = {
  rows: SessionDbNamespacedRow[];
  corruptRows: SessionDbCorruptRow[];
  /** Resume point for the next chunk; absent when the scan is exhausted. */
  nextCursor?: SessionCombinedCursor;
};

/**
 * How many rows match, without touching a single blob.
 *
 * Split out from the row read so a caller that pages cooperatively counts once
 * and then materialises in chunks, instead of doing both in one synchronous
 * call.
 */
export function dbCountCombinedEntries(filter: SessionCombinedListFilter): number {
  const s = open();
  if (!s || filter.namespaces.length === 0) {
    return 0;
  }
  const where = combinedListWhere(filter);
  const row = stmt(s, `SELECT count(*) AS n FROM sessions WHERE ${where.sql}`).get(...where.params) as
    | { n?: number | bigint }
    | undefined;
  return Number(row?.n ?? 0);
}

/**
 * One CHUNK of the combined listing, resumable by cursor.
 *
 * Why a cursor and not `OFFSET`: the caller yields to the event loop between
 * chunks, so each chunk has to be a complete statement. Holding one `iterate()`
 * cursor open across an `await` would keep a read running over a table the
 * runtime writes to on every turn, and `OFFSET n` re-walks n index entries per
 * chunk, which is quadratic in the page. The row-value comparison
 * `(updated_at, agent_id, session_key) < (...)` is exactly `idx_sessions_recency`'s
 * order, so SQLite seeks straight to the resume point: the plan stays
 * `SEARCH ... USING INDEX idx_sessions_recency`, and a test pins that.
 *
 * `offset` is honoured only on the first chunk, since it is the caller's `skip`.
 */
export function dbListCombinedEntriesChunk(
  filter: SessionCombinedListFilter,
  page: { limit?: number; offset?: number; after?: SessionCombinedCursor } = {},
): SessionCombinedChunk {
  const s = open();
  if (!s || filter.namespaces.length === 0) {
    return { rows: [], corruptRows: [] };
  }
  const where = combinedListWhere(filter);
  const params: SQLInputValue[] = [...where.params];
  let cursorClause = "";
  if (page.after) {
    cursorClause = " AND (updated_at, agent_id, session_key) < (?, ?, ?)";
    params.push(page.after.updatedAt, page.after.namespace, page.after.sessionKey);
  }
  const limit = page.limit != null && page.limit >= 0 ? page.limit : -1;
  const offset = page.offset != null && page.offset > 0 ? page.offset : 0;
  const rawRows = stmt(
    s,
    `SELECT agent_id, session_key, updated_at, data_json, title, titleSource, titleUpdatedAt
       FROM sessions INDEXED BY idx_sessions_recency WHERE ${where.sql}${cursorClause}
     ORDER BY updated_at DESC, agent_id DESC, session_key DESC LIMIT ? OFFSET ?`,
  ).all(...params, limit, offset) as Array<
    RawSessionDataRow & {
      agent_id: string;
      session_key: string;
      updated_at: number;
    }
  >;

  const rows: SessionDbNamespacedRow[] = [];
  const corruptRows: SessionDbCorruptRow[] = [];
  for (const row of rawRows) {
    const entry = deserializeSessionRow(row);
    if (entry) {
      rows.push({
        namespace: row.agent_id,
        sessionKey: row.session_key,
        entry,
      });
    } else {
      corruptRows.push({
        sessionKey: row.session_key,
        updatedAt: row.updated_at,
        identity: corruptEntryIdentity(row.data_json),
        titleSource: isSessionTitleSource(row.titleSource) ? row.titleSource : null,
      });
    }
  }
  // A corrupt row still advances the cursor: it was scanned, and resuming from
  // the last row DESERIALISED would read it again for ever.
  const last = rawRows.at(-1);
  const exhausted = limit >= 0 && rawRows.length < limit;
  return {
    rows,
    corruptRows,
    nextCursor:
      last && !exhausted
        ? {
            updatedAt: last.updated_at,
            namespace: last.agent_id,
            sessionKey: last.session_key,
          }
        : undefined,
  };
}

/**
 * Child rows of a JSON-path-indexed scalar, across a bounded set of namespaces.
 * The shared body behind the sessionId and label reverse lookups: same shape as
 * `dbReadEntriesByParent`, one indexed equality instead of two.
 */
function dbReadEntriesByIndexedPath(
  storePaths: readonly string[],
  jsonPath: "$.sessionId" | "$.label" | "$.sessionFile",
  indexName: "idx_sessions_session_id_json" | "idx_sessions_label" | "idx_sessions_session_file_json",
  value: string,
): SessionDbNamespacedRow[] {
  const s = open();
  const needle = value.trim();
  if (!s || !needle || storePaths.length === 0) {
    return [];
  }
  const namespaces = [...new Set(storePaths.map((storePath) => sessionStoreNamespace(storePath)))];
  const out: SessionDbNamespacedRow[] = [];
  const namespaceChunkSize = 500;
  for (let offset = 0; offset < namespaces.length; offset += namespaceChunkSize) {
    const chunk = namespaces.slice(offset, offset + namespaceChunkSize);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = stmt(
      s,
      `SELECT agent_id, session_key, data_json, title, titleSource, titleUpdatedAt
         FROM sessions INDEXED BY ${indexName}
        WHERE NULLIF(TRIM(json_extract(data_json, '${jsonPath}')), '') = ?
          AND agent_id IN (${placeholders})`,
    ).all(needle, ...chunk) as Array<RawSessionDataRow & { agent_id: string; session_key: string }>;
    for (const row of rows) {
      const entry = deserializeSessionRow(row);
      if (entry) {
        out.push({
          namespace: row.agent_id,
          sessionKey: row.session_key,
          entry,
        });
      }
    }
  }
  out.sort(
    (left, right) => left.namespace.localeCompare(right.namespace) || left.sessionKey.localeCompare(right.sessionKey),
  );
  return out;
}

/** A child row's identity and the parent it names. No blob, by design. */
export type SessionDbChildKeyRow = {
  namespace: string;
  sessionKey: string;
  /** The stored lead (LEAD_SQL's value), NOT canonicalised. */
  parentKey: string;
  relation: SessionParentRelation;
};

/**
 * The KEYS of the children of many parents, without deserialising a single blob.
 *
 * A listing needs each returned row's `childSessions`, which is a list of keys
 * and nothing else. Reading `data_json` for every child and JSON-parsing it to
 * then throw the entry away is pure waste, and on an unbounded listing the
 * children of the page ARE most of the store, so it means parsing a large part
 * of it a second time (every child row is also a page row). The lead index
 * covers `(<the lead>, agent_id)`, and `session_key` comes off the table row,
 * so this stays an index-driven read.
 *
 * Chunked at 500 parents, which is one statement per 500 parents rather than one
 * per parent: a 6,000-row page is 12 statements, not 6,000.
 */
export function dbReadChildKeysByParents(
  storePaths: readonly string[],
  parentSessionKeys: readonly string[],
): SessionDbChildKeyRow[] {
  const s = open();
  const parents = [...new Set(parentSessionKeys.map((key) => key.trim()).filter(Boolean))];
  if (!s || parents.length === 0 || storePaths.length === 0) {
    return [];
  }
  const namespaces = [...new Set(storePaths.map((storePath) => sessionStoreNamespace(storePath)))];
  const nsPlaceholders = namespaces.map(() => "?").join(", ");
  const out: SessionDbChildKeyRow[] = [];
  const seen = new Set<string>();
  const parentChunkSize = 500;
  for (let offset = 0; offset < parents.length; offset += parentChunkSize) {
    const chunk = parents.slice(offset, offset + parentChunkSize);
    const placeholders = chunk.map(() => "?").join(", ");
    const sql = `SELECT agent_id, session_key, ${LEAD_SQL} AS parent_key, ${LEAD_RELATION_SQL} AS relation
                   FROM sessions INDEXED BY idx_sessions_lead
                  WHERE ${LEAD_SQL} IN (${placeholders})
                    AND agent_id IN (${nsPlaceholders})`;
    const rows = stmt(s, sql).all(...chunk, ...namespaces) as Array<{
      agent_id: string;
      session_key: string;
      parent_key: string;
      relation: SessionParentRelation;
    }>;
    for (const row of rows) {
      const identity = `${row.parent_key}\u0000${row.agent_id}\u0000${row.session_key}`;
      if (seen.has(identity)) {
        continue;
      }
      seen.add(identity);
      out.push({
        namespace: row.agent_id,
        sessionKey: row.session_key,
        parentKey: row.parent_key,
        relation: row.relation,
      });
    }
  }
  out.sort(
    (left, right) =>
      left.parentKey.localeCompare(right.parentKey) ||
      left.namespace.localeCompare(right.namespace) ||
      left.sessionKey.localeCompare(right.sessionKey),
  );
  return out;
}

/**
 * Which field made a row a child, which says how its value is canonicalised:
 * `reportsTo` and `spawnedBy` as a spawn path writes them, `parentSessionKey`
 * as it was stored.
 */
export type SessionParentRelation = "reportsTo" | "spawnedBy" | "parentSessionKey";

/** Entries whose `sessionId` is exactly this, over the v5 expression index. */
export function dbReadEntriesBySessionId(storePaths: readonly string[], sessionId: string): SessionDbNamespacedRow[] {
  return dbReadEntriesByIndexedPath(storePaths, "$.sessionId", "idx_sessions_session_id_json", sessionId);
}

/** Entries whose `label` is exactly this, over the v5 expression index. */
/**
 * Rows across namespaces whose stored `$.sessionFile` equals `sessionFile`.
 *
 * The reverse arm of the transcript-path lookup (#735): a row whose transcript
 * path was stored explicitly rather than derived from its sessionId cannot be
 * found from the filename, so it is found from the value. Backed by
 * `idx_sessions_session_file_json`; returns nothing rather than throwing when
 * that index could not be built.
 */
export function dbReadEntriesBySessionFile(
  storePaths: readonly string[],
  sessionFile: string,
): SessionDbNamespacedRow[] {
  try {
    // `INDEXED BY` is a hard requirement, not a hint: SQLite errors if the index
    // is absent. That is deliberate everywhere else in this file -- it refuses
    // the SQL path rather than silently degrading to a scan -- but this index is
    // the one that may legitimately be missing, because its creation degrades
    // instead of crash-looping the store. So the caller loses this candidate arm
    // and keeps the other one, rather than the lookup throwing.
    return dbReadEntriesByIndexedPath(storePaths, "$.sessionFile", "idx_sessions_session_file_json", sessionFile);
  } catch {
    return [];
  }
}

export function dbReadEntriesByLabel(storePaths: readonly string[], label: string): SessionDbNamespacedRow[] {
  return dbReadEntriesByIndexedPath(storePaths, "$.label", "idx_sessions_label", label);
}

/**
 * Entries for a bounded set of sessionIds, one indexed statement per chunk.
 * `sessions.usage` joins its discovered transcripts back to their store rows
 * with this: rows read are bounded by the ids asked for, never the store.
 */
export function dbReadEntriesBySessionIds(
  storePaths: readonly string[],
  sessionIds: readonly string[],
): SessionDbNamespacedRow[] {
  const s = open();
  const ids = [...new Set(sessionIds.map((id) => id.trim()).filter(Boolean))];
  if (!s || ids.length === 0 || storePaths.length === 0) {
    return [];
  }
  const namespaces = [...new Set(storePaths.map((storePath) => sessionStoreNamespace(storePath)))];
  const out: SessionDbNamespacedRow[] = [];
  const seen = new Set<string>();
  const idChunkSize = 200;
  for (let offset = 0; offset < ids.length; offset += idChunkSize) {
    const chunk = ids.slice(offset, offset + idChunkSize);
    const rows = stmt(
      s,
      `SELECT agent_id, session_key, data_json, title, titleSource, titleUpdatedAt
         FROM sessions INDEXED BY idx_sessions_session_id_json
        WHERE NULLIF(TRIM(json_extract(data_json, '$.sessionId')), '') IN (${chunk.map(() => "?").join(", ")})
          AND agent_id IN (${namespaces.map(() => "?").join(", ")})`,
    ).all(...chunk, ...namespaces) as Array<RawSessionDataRow & { agent_id: string; session_key: string }>;
    for (const row of rows) {
      const identity = `${row.agent_id}\u0000${row.session_key}`;
      if (seen.has(identity)) {
        continue;
      }
      seen.add(identity);
      const entry = deserializeSessionRow(row);
      if (entry) {
        out.push({
          namespace: row.agent_id,
          sessionKey: row.session_key,
          entry,
        });
      }
    }
  }
  out.sort(
    (left, right) => left.namespace.localeCompare(right.namespace) || left.sessionKey.localeCompare(right.sessionKey),
  );
  return out;
}

/**
 * Which of `sessionIds` some row's `sessionId` equals, and which of
 * `sessionFiles` some row's stored `sessionFile` equals, in every namespace,
 * over the two expression indexes. The passthrough reaper asks this before it
 * deletes a transcript it found by listing a directory (#10), where a miss is
 * taken as absence, so this throws rather than answering "none": when the
 * store cannot be opened, and when the sessionFile index is missing.
 */
export function dbFindSessionReferences(
  sessionIds: readonly string[],
  sessionFiles: readonly string[],
): { sessionIds: Set<string>; sessionFiles: Set<string> } {
  const s = open();
  if (!s) {
    throw new Error("session_store_unavailable");
  }
  const lookup = (jsonPath: "$.sessionId" | "$.sessionFile", indexName: string, values: readonly string[]) => {
    const found = new Set<string>();
    const needles = [...new Set(values.map((value) => value.trim()).filter(Boolean))];
    const chunkSize = 200;
    for (let offset = 0; offset < needles.length; offset += chunkSize) {
      const chunk = needles.slice(offset, offset + chunkSize);
      const rows = stmt(
        s,
        `SELECT NULLIF(TRIM(json_extract(data_json, '${jsonPath}')), '') AS value
           FROM sessions INDEXED BY ${indexName}
          WHERE NULLIF(TRIM(json_extract(data_json, '${jsonPath}')), '') IN (${chunk.map(() => "?").join(", ")})`,
      ).all(...chunk) as Array<{ value: unknown }>;
      for (const row of rows) {
        if (typeof row.value === "string") {
          found.add(row.value);
        }
      }
    }
    return found;
  };
  return {
    sessionIds: lookup("$.sessionId", "idx_sessions_session_id_json", sessionIds),
    sessionFiles: lookup("$.sessionFile", "idx_sessions_session_file_json", sessionFiles),
  };
}

/**
 * One page of the stored `sessionFile` values that sort after `after`, in
 * every namespace, in order, over `idx_sessions_session_file_json`. A value
 * held by several rows can come back more than once. Throws when the store
 * cannot be opened or the index is missing, like dbFindSessionReferences.
 */
export function dbListStoredSessionFilesPage(after: string, limit: number): string[] {
  const s = open();
  if (!s) {
    throw new Error("session_store_unavailable");
  }
  const rows = stmt(
    s,
    `SELECT NULLIF(TRIM(json_extract(data_json, '$.sessionFile')), '') AS value
       FROM sessions INDEXED BY idx_sessions_session_file_json
      WHERE NULLIF(TRIM(json_extract(data_json, '$.sessionFile')), '') > ?
      ORDER BY NULLIF(TRIM(json_extract(data_json, '$.sessionFile')), '')
      LIMIT ?`,
  ).all(after, limit) as Array<{ value: unknown }>;
  return rows.flatMap((row) => (typeof row.value === "string" ? [row.value] : []));
}

function keepDamagedRowInTx(db: DatabaseSync, ns: string, sessionKey: string, reason = "damaged_row_replaced"): void {
  const kept = db
    .prepare(
      `INSERT INTO sessions_quarantine (agent_id, session_key, updated_at, data_json, quarantined_at, reason)
       SELECT agent_id, session_key || '#' || lower(hex(randomblob(8))), updated_at, data_json, datetime('now'),
              ?
         FROM sessions WHERE agent_id = ? AND session_key = ?`,
    )
    .run(reason, ns, sessionKey);
  if (Number(kept.changes ?? 0) !== 1) {
    throw new Error("damaged session row could not be copied");
  }
}

/**
 * Keep a copy of a damaged row in sessions_quarantine, before a write that replaces or deletes the row. The copy's key is
 * the chat's with a random ending, so no later copy and no migration replaces it. Throws when no copy could be made, so
 * the caller's write doesn't happen.
 */
export function dbKeepDamagedRow(storePath: string, sessionKey: string): void {
  const s = open();
  if (!s) {
    throw new Error("session_store_unavailable");
  }
  createSessionsQuarantineTable(s.db);
  keepDamagedRowInTx(s.db, sessionStoreNamespace(storePath), sessionKey);
}

/**
 * Atomically copy every damaged spelling for a chat to sessions_quarantine, write its
 * replacement entry under `targetKey`, and remove any other damaged spellings in the
 * same SQLite transaction.
 */
export function dbReplaceDamagedRowAtomic(params: {
  storePath: string;
  targetKey: string;
  entry: SessionEntry;
  damagedKeys: readonly string[];
}): void {
  const s = open();
  if (!s) {
    throw new Error("session_store_unavailable");
  }
  createSessionsQuarantineTable(s.db);
  const ns = sessionStoreNamespace(params.storePath);
  const uniqueDamaged = [...new Set(params.damagedKeys.map((key) => key.trim()).filter(Boolean))];
  const upsert = stmt(s, UPSERT_SQL);
  const del = stmt(s, `DELETE FROM sessions WHERE agent_id = ? AND session_key = ?`);
  s.db.exec("BEGIN");
  try {
    for (const damagedKey of uniqueDamaged) {
      keepDamagedRowInTx(s.db, ns, damagedKey);
    }
    upsert.run(ns, params.targetKey, params.entry.updatedAt ?? 0, serializeEntry(params.entry));
    for (const damagedKey of uniqueDamaged) {
      if (damagedKey !== params.targetKey) {
        del.run(ns, damagedKey);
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
  bumpSessionsDbWriteRevision();
  const rev = ensureGroupRevisionState();
  for (const damagedKey of uniqueDamaged) {
    if (damagedKey !== params.targetKey) {
      rev.groupFingerprints.delete(`${ns}\0${damagedKey}`);
    }
  }
  observeSessionGroupFingerprint(ns, params.targetKey, params.entry);
  bumpSessionsDbGroupRevision();
  noteNamespaceWrite(ns);
}

/** The keys of a store's damaged rows, for a write that replaces the whole store. */
export function dbListDamagedRowKeys(storePath: string): string[] {
  const s = open();
  if (!s) {
    return [];
  }
  const rows = stmt(
    s,
    `SELECT session_key FROM sessions
      WHERE agent_id = ? AND CASE WHEN json_valid(data_json) THEN json_type(data_json) <> 'object' ELSE 1 END`,
  ).all(sessionStoreNamespace(storePath)) as Array<{ session_key: string }>;
  return rows.map((row) => row.session_key);
}

/** One row of sessions_quarantine, its data_json as the raw text it was moved aside with. */
export type SessionQuarantineRow = {
  /** Where the next page starts. */
  rowid: number;
  agentId: string;
  sessionKey: string;
  dataText: string;
};

/** A column's value as text: a blob byte for byte, so no ASCII it holds is lost. */
function quarantineColumnText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value).toString("latin1");
  }
  return typeof value === "number" || typeof value === "bigint" ? String(value) : "";
}

/**
 * One page of sessions_quarantine, the Store rows a migration moved aside
 * because their data_json was not JSON (quarantineMalformedSessionRows), after
 * rowid `afterRowid`, in rowid order. The rowid and not the key is the cursor:
 * a value of any type sorts after itself by it, and a blob key, which sorts
 * after every text, would otherwise hand back its own page again. No rows when
 * no migration ever quarantined one, since the table is made only then. The
 * passthrough reaper takes each row as a reference that keeps a transcript
 * (#10), so this throws rather than answering "none": when the store cannot be
 * opened, and when the table is there and cannot be read.
 */
export function dbListQuarantinedSessionRowsPage(afterRowid: number, limit: number): SessionQuarantineRow[] {
  const s = open();
  if (!s) {
    throw new Error("session_store_unavailable");
  }
  const table = stmt(s, `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions_quarantine'`).get();
  if (!table) {
    return [];
  }
  const rows = stmt(
    s,
    `SELECT rowid AS rowid, agent_id, session_key, data_json FROM sessions_quarantine
      WHERE rowid > ? ORDER BY rowid LIMIT ?`,
  ).all(afterRowid, limit) as Array<{ rowid: unknown; agent_id: unknown; session_key: unknown; data_json: unknown }>;
  return rows.map((row) => ({
    rowid: Number(row.rowid),
    agentId: quarantineColumnText(row.agent_id),
    sessionKey: quarantineColumnText(row.session_key),
    dataText: quarantineColumnText(row.data_json),
  }));
}

export function dbListEntries(storePath: string, opts: SessionListOptions = {}): SessionDbRow[] {
  return dbListEntriesPage(storePath, opts).rows;
}

/**
 * Every entry of one namespace that carries ACP metadata (`entry.acp`), read
 * through the partial index `idx_sessions_acp` (v7), so the cost is the ACP
 * rows and not the namespace. The ACP startup identity scan is the caller; it
 * paged whole namespaces for these until 0.3.250. The `IS NOT NULL` term is
 * spelled exactly as the index's WHERE clause, which is what lets SQLite use
 * a partial index at all.
 */
export function dbListEntriesWithAcp(storePath: string): SessionDbRow[] {
  const s = open();
  if (!s) {
    return [];
  }
  const rawRows = stmt(
    s,
    `SELECT session_key, data_json, title, titleSource, titleUpdatedAt
       FROM sessions
      WHERE agent_id = ? AND json_extract(data_json, '$.acp') IS NOT NULL
      ORDER BY session_key ASC`,
  ).all(sessionStoreNamespace(storePath)) as Array<RawSessionDataRow & { session_key: string }>;
  const out: SessionDbRow[] = [];
  for (const row of rawRows) {
    const entry = deserializeSessionRow(row);
    if (entry?.acp) {
      out.push({ sessionKey: row.session_key, entry });
    }
  }
  return out;
}

/**
 * All session keys for an agent, no blob deserialise -- the cheap key-only scan
 * for callers that just need the live key set (e.g. routing maintenance).
 */
export type SessionExpiredCronRunRow = {
  sessionKey: string;
  sessionId: string | undefined;
  sessionFile: string | undefined;
};

/**
 * Select the cron RUN sessions of one agent whose `updatedAt` is older than
 * `cutoffMs`, reading three scalars per matched row and no `data_json` blob.
 *
 * This replaces the reaper's `for (const key of Object.keys(store))` over a
 * whole-store read. That sweep is the prime suspect for #735's burst: it is a
 * boot-delayed periodic job with a five-minute minimum interval, it reads every
 * row of every store it sweeps, and it deletes -- so its selection has to be
 * provably the same set, not merely a similar one.
 *
 * Two deliberate properties make that provable:
 *
 *  - `updated_at` is the column the upsert writes from `entry.updatedAt ?? 0`,
 *    so `updated_at < ?` here is the identical comparison the JavaScript sweep
 *    made against the deserialised entry. It is not a second copy that can
 *    drift; there is one writer for it.
 *  - the `LIKE` is anchored on the full shape of a cron RUN key
 *    (`agent:<id>:cron:<jobId>:run:<runId>`) and is still only a PRE-filter,
 *    never the authority. SQLite's `LIKE` has no way to say "no colon here", so
 *    the pattern cannot reject `agent:a:cron:x:y:run:z`; `isCronRunSessionKey`
 *    still decides, in the caller, exactly as before, and the pattern is written so
 *    it can only ever OVER-select (every `agent:<id>:cron:<job>:run:<uuid>` key
 *    matches it), which means a rejected candidate is a candidate the old code
 *    also rejected, and a selected one passed the same predicate.
 *
 * Ordered by `session_key ASC`, which is DETERMINISTIC -- and deliberately not
 * a reproduction of the old order, because the old order was the query
 * planner's. `dbReadAllEntries` has no `ORDER BY`, so the map it built came back
 * in whatever order SQLite chose for `WHERE agent_id = ?`: the primary key on a
 * small namespace, `idx_sessions_updated_at` on a larger one. The equivalence
 * test caught exactly that flip at 2,000 rows.
 *
 * It only ever mattered in one place, and there it was already arbitrary: when
 * two expired runs share a `sessionId` and BOTH carry a `sessionFile`, the
 * archive step keeps the last one seen. Every other case is order-independent
 * (a run carrying a file always beats one that does not, whichever arrives
 * first), and the set of keys deleted never depended on order at all. So this
 * makes the answer stable instead of inheriting an answer that could change
 * with the planner, and the test pins the tie explicitly.
 */
export function dbSelectExpiredCronRunRows(storePath: string, cutoffMs: number): SessionExpiredCronRunRow[] {
  const s = open();
  if (!s) {
    return [];
  }
  const ns = sessionStoreNamespace(storePath);
  const rows = stmt(
    s,
    `SELECT session_key,
            json_extract(data_json, '$.sessionId')   AS session_id,
            json_extract(data_json, '$.sessionFile') AS session_file
       FROM sessions
      WHERE agent_id = ?
        AND updated_at < ?
        AND session_key LIKE 'agent:%:cron:%:run:%'
      ORDER BY session_key ASC`,
  ).all(ns, cutoffMs) as Array<{
    session_key: string;
    session_id: string | null;
    session_file: string | null;
  }>;
  return rows.map((row) => ({
    sessionKey: row.session_key,
    sessionId: typeof row.session_id === "string" ? row.session_id : undefined,
    sessionFile: typeof row.session_file === "string" ? row.session_file : undefined,
  }));
}

/**
 * The KEYS of one namespace matching any of the given SQL `LIKE` patterns (#735).
 *
 * Keys only, no `data_json` touched. For the callers that have to find sessions
 * by a fragment of the key -- the Discord thread close sweeps every session whose
 * key carries a thread id -- and whose only previous option was to materialise
 * the namespace and filter it in JavaScript.
 *
 * Like the reaper's selection, the patterns are a PRE-filter and never the
 * authority: `LIKE` cannot express the segment boundaries these callers care
 * about, so they keep their own predicate and this only narrows what it runs on.
 * Ordered by `session_key` so a caller iterating them is deterministic.
 */
export function dbListKeysMatching(storePath: string, patterns: readonly string[]): string[] {
  const s = open();
  const wanted = [...new Set(patterns.filter((pattern) => pattern.trim()))];
  if (!s || wanted.length === 0) {
    return [];
  }
  const ns = sessionStoreNamespace(storePath);
  const clause = wanted.map(() => "session_key LIKE ?").join(" OR ");
  const rows = stmt(
    s,
    `SELECT session_key FROM sessions
      WHERE agent_id = ? AND (${clause})
      ORDER BY session_key ASC`,
  ).all(ns, ...(wanted as SQLInputValue[])) as Array<{ session_key: string }>;
  return rows.map((row) => row.session_key);
}

export function dbListKeys(storePath: string): string[] {
  const s = open();
  if (!s) {
    return [];
  }
  const ns = sessionStoreNamespace(storePath);
  return (
    stmt(s, `SELECT session_key FROM sessions WHERE agent_id = ?`).all(ns) as Array<{
      session_key: string;
    }>
  ).map((r) => r.session_key);
}

/**
 * Stream every entry for an agent through `fn`, one bounded page at a time, so a
 * genuine whole-store sweep (reaper, maintenance count, native-command listing)
 * stays memory-bounded at any session count. Return `false` from `fn` to stop
 * early.
 */
export function dbForEachEntry(
  storePath: string,
  fn: (row: SessionDbRow) => void | boolean,
  opts: { batchSize?: number; order?: SessionListOrder } = {},
): void {
  const batchSize = Math.max(1, opts.batchSize ?? 500);
  let offset = 0;
  for (;;) {
    const page = dbListEntriesPage(storePath, {
      limit: batchSize,
      offset,
      order: opts.order,
    });
    for (const row of page.rows) {
      if (fn(row) === false) {
        return;
      }
    }
    if (page.scanned < batchSize) {
      return;
    }
    offset += page.scanned;
  }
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

/**
 * Only truncate a WAL that is actually worth the pause: the TRUNCATE
 * checkpoint is a synchronous exec on the shared connection (busy_timeout
 * 5000), so it can block the runtime event loop for seconds — acceptable to
 * reclaim tens of MB under disk pressure, not for an already-small WAL.
 */
const WAL_CHECKPOINT_MIN_BYTES = 4 * 1024 * 1024;

/**
 * Best-effort WAL truncation for the sessions store, used by the disk-pressure
 * self-help pass (#138 Phase 5). Fail-open: returns false when the store file
 * does not exist (never creates one as a side effect), when the WAL is too
 * small to bother, when the store is unavailable, or when the checkpoint
 * cannot run; never throws. A busy checkpoint is harmless — the next pass
 * retries.
 */
export function checkpointSessionsDbWal(): boolean {
  const file = sessionsDbPath();
  if (file !== ":memory:") {
    if (!fs.existsSync(file)) {
      return false;
    }
    try {
      if (fs.statSync(`${file}-wal`).size < WAL_CHECKPOINT_MIN_BYTES) {
        return false;
      }
    } catch {
      // No WAL file: nothing to truncate.
      return false;
    }
  }
  const s = open();
  if (!s) {
    return false;
  }
  try {
    s.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    return true;
  } catch {
    return false;
  }
}
