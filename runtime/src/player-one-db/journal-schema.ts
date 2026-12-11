import type { DatabaseSync } from "node:sqlite";
import { JOURNAL_RUNTIME_ROWS } from "../journal/runtime-notes.js";

/** The journal database's schema version, kept in `PRAGMA user_version`. */
export const JOURNAL_DB_SCHEMA_VERSION = 9;

/**
 * The schema of the arc journal's own database, journal.db
 * (private-repo/1p/plans/arc/PLAN.md, "The journal"; why a file of its own:
 * `journal/database.ts`). Run each time the file opens, it writes only when the
 * stored version is lower than this build's: an open of a current file takes
 * no write lock (stamping on every open waited out a writer for up to the 5 s
 * busy timeout, on the event loop), and a file a newer build stamped is never
 * lowered (review of lane C, finding 8). Every statement is `IF NOT EXISTS`,
 * so an open that dies part way repeats only what is missing, and the version
 * is stamped last.
 *
 * `journal_entries` is one short status note a session wrote about its own
 * work. `who`, `manager_key` and `root_key` are what the writer's session row
 * said at the moment of writing (its label, its lead, the top of its chain),
 * never what the caller claimed. `at` is milliseconds since the epoch.
 * `idem_key` makes a repeated write (a reconnect, a model repeating a tool
 * call) land once per session.
 *
 * `journal_files` holds the paths an entry names, one row each, with the
 * entry's `at` copied so a search by file walks a time-ordered index. A path
 * is data here: it is stored and matched, never opened or resolved. `name` is
 * its last segment, so a search for `store.ts` finds every entry that named a
 * file of that name wherever it lives.
 *
 * Every read walks one of these indexes newest first, and every index ends in
 * `(at, id)` so the walk is already in the order the reader wants and a cursor
 * resumes it with a range rather than an offset (`journal/query-plan.ts`
 * names the index each read uses).
 *
 * Version 2 (arc teams): `role` is the writer's role and `teams` the set of
 * team ids the entry belongs to, a JSON array, both stamped from the writer's
 * row (`sessions/arc-team.ts`); null on an entry written before. A read by
 * team walks `journal_teams`, one row per (team, entry), kept by two triggers
 * from `teams`: the smallest storage that reads by team through an index,
 * one b-tree keyed in reading order (a WITHOUT ROWID table needs no second
 * index), with the entry's own `teams` naming the rows its delete removes, so
 * the prune's one DELETE takes them with it. An older build writing to this
 * file leaves `teams` null, which the triggers skip.
 *
 * Version 3 (resolutions): `kind` (status or event), `scale` (step, task,
 * milestone or goal) and `urgency` (routine, notable, major or emergency), each
 * with the value an entry written before it has, and `arc`, the identifier of
 * the arc the writer belongs to (null outside one), with an index so a read
 * by arc walks it. A read by scale or urgency checks the rows another index
 * yields, as a read by role does.
 *
 * Version 4 (a status for stopped work): `status` takes `stopped`. A CHECK in
 * SQLite changes only by rebuilding its table, so a file written before is
 * rebuilt once (`rebuildEntriesForStatuses`), in one transaction, keeping
 * every row and its id; a new file is made with the six. Dropping the old
 * table drops its indexes and triggers, so the rebuild makes them again in
 * the same transaction.
 *
 * Version 5 (projects): `project` is the id of the project the writer's
 * session was filed under at the moment of writing, stamped from its row in
 * 1p.db (`journal/identity.ts`), with an index so a read keeps to one project
 * through it. An entry written before has none, and is tagged once from its
 * writer's filing when the journal opens (`journal/project-backfill.ts`); the
 * index covers the untagged rows too, so finding them is one probe. `runtime`
 * marks the runtime's own task rows (`journal/lifecycle-events.ts`), which
 * reads leave out unless asked, with a small index of them for each session's
 * last; the rows it wrote before are found once, as the column is added, by
 * the fixed notes only it writes (`journal/runtime-notes.ts`).
 *
 * Version 6 (headlines): `headline` is the entry's short human line
 * (`shared/headline.ts`), nullable, and null on every entry written before,
 * which reads with none.
 *
 * Version 7 (named waits): `wait_kind` and `wait_ref` are what a waiting or
 * blocked status waits on (`journal/fields.ts`, `waitsOn`), both null on an
 * entry that names nothing and on every entry written before, with a partial
 * index so the runtime finds the waits naming one thing (a session, a task, a
 * report) without walking the rest. Additive: a build before it opens the
 * file, reads it and writes to it as it did, leaving both null.
 *
 * Version 8 (open-wait checks): `journal_wait_checks` holds, per waiting or
 * blocked entry, when the runtime turned it back to its writer as naming
 * nothing that will wake it (`told_at`) and when it then told the writer's
 * manager (`escalated_at`) (`gateway/open-wait-check.ts`). On disk, so a
 * restart neither repeats a turn nor forgets one was given; its rows go with
 * their entry when the prune deletes it. Additive: a build before it never
 * reads the table.
 *
 * Version 9 (stale session/task wait flags): `journal_stale_wait_flags` holds,
 * per aged waiting or blocked `session`/`task` entry, when the periodic sweep
 * flagged it to its lead and the operator's chat (`gateway/stale-wait-sweep.ts`).
 * Additive: a build before it never reads the table, and its rows cascade when
 * the prune deletes their entry.
 */
export function ensureJournalSchema(db: DatabaseSync): void {
  const stored = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
  if (stored >= JOURNAL_DB_SCHEMA_VERSION) {
    return;
  }
  db.exec(`CREATE TABLE IF NOT EXISTS journal_entries (${ENTRIES_COLUMNS})`);
  addColumnIfMissing(db, "role", COLUMN_DEFINITIONS.role);
  addColumnIfMissing(db, "teams", COLUMN_DEFINITIONS.teams);
  addColumnIfMissing(db, "kind", COLUMN_DEFINITIONS.kind);
  addColumnIfMissing(db, "scale", COLUMN_DEFINITIONS.scale);
  addColumnIfMissing(db, "urgency", COLUMN_DEFINITIONS.urgency);
  addColumnIfMissing(db, "arc", COLUMN_DEFINITIONS.arc);
  addColumnIfMissing(db, "project", COLUMN_DEFINITIONS.project);
  addRuntimeColumn(db);
  addColumnIfMissing(db, "headline", COLUMN_DEFINITIONS.headline);
  addColumnIfMissing(db, "wait_kind", COLUMN_DEFINITIONS.wait_kind);
  addColumnIfMissing(db, "wait_ref", COLUMN_DEFINITIONS.wait_ref);
  rebuildEntriesForStatuses(db);
  ensureEntriesIndexesAndTriggers(db);
  db.exec(`PRAGMA user_version = ${JOURNAL_DB_SCHEMA_VERSION};`);
}

/**
 * The indexes, the files and team tables, and the two triggers that keep
 * `journal_teams` from `teams`. Every statement is `IF NOT EXISTS`, so it runs
 * on every upgrade and inside the status rebuild's transaction alike.
 */
function ensureEntriesIndexesAndTriggers(db: DatabaseSync): void {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_journal_entries_at
      ON journal_entries(at, id);

    CREATE INDEX IF NOT EXISTS idx_journal_entries_session
      ON journal_entries(session_key, at, id);

    CREATE INDEX IF NOT EXISTS idx_journal_entries_root
      ON journal_entries(root_key, at, id);

    CREATE INDEX IF NOT EXISTS idx_journal_entries_root_status
      ON journal_entries(root_key, status, at, id);

    CREATE INDEX IF NOT EXISTS idx_journal_entries_status
      ON journal_entries(status, at, id);

    CREATE INDEX IF NOT EXISTS idx_journal_entries_task
      ON journal_entries(task_id, at, id) WHERE task_id IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_journal_entries_who
      ON journal_entries(who, at, id);

    CREATE UNIQUE INDEX IF NOT EXISTS idx_journal_entries_idem
      ON journal_entries(session_key, idem_key) WHERE idem_key IS NOT NULL;

    CREATE TABLE IF NOT EXISTS journal_files (
      entry_id INTEGER NOT NULL REFERENCES journal_entries(id) ON DELETE CASCADE,
      at       INTEGER NOT NULL,
      path     TEXT NOT NULL,
      name     TEXT NOT NULL,
      PRIMARY KEY (entry_id, path)
    );

    CREATE INDEX IF NOT EXISTS idx_journal_files_name
      ON journal_files(name, at, entry_id);
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_journal_entries_arc
      ON journal_entries(arc, at, id) WHERE arc IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_journal_entries_project
      ON journal_entries(project, at, id);

    CREATE INDEX IF NOT EXISTS idx_journal_entries_runtime
      ON journal_entries(session_key, id) WHERE runtime = 1;

    CREATE TABLE IF NOT EXISTS journal_wait_checks (
      entry_id     INTEGER PRIMARY KEY REFERENCES journal_entries(id) ON DELETE CASCADE,
      session_key  TEXT NOT NULL,
      told_at      INTEGER NOT NULL,
      escalated_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS journal_stale_wait_flags (
      entry_id    INTEGER PRIMARY KEY REFERENCES journal_entries(id) ON DELETE CASCADE,
      session_key TEXT NOT NULL,
      flagged_at  INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_journal_entries_wait
      ON journal_entries(wait_kind, wait_ref, id) WHERE wait_kind IS NOT NULL;
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS journal_teams (
      team     TEXT NOT NULL,
      at       INTEGER NOT NULL,
      entry_id INTEGER NOT NULL,
      PRIMARY KEY (team, at, entry_id)
    ) WITHOUT ROWID;

    CREATE TRIGGER IF NOT EXISTS journal_entries_teams_insert
      AFTER INSERT ON journal_entries WHEN NEW.teams IS NOT NULL
    BEGIN
      INSERT OR IGNORE INTO journal_teams (team, at, entry_id)
        SELECT value, NEW.at, NEW.id FROM json_each(NEW.teams) WHERE type = 'text';
    END;

    CREATE TRIGGER IF NOT EXISTS journal_entries_teams_delete
      AFTER DELETE ON journal_entries WHEN json_valid(OLD.teams)
    BEGIN
      DELETE FROM journal_teams
       WHERE team IN (SELECT value FROM json_each(OLD.teams)) AND at = OLD.at AND entry_id = OLD.id;
    END;
  `);
}

/**
 * The columns added after the first version, as `ALTER TABLE ADD COLUMN`
 * takes them and as the table is made with them.
 */
const COLUMN_DEFINITIONS = {
  role: "TEXT CHECK (role IN ('manager', 'worker'))",
  teams: "TEXT",
  kind: "TEXT NOT NULL DEFAULT 'status' CHECK (kind IN ('status', 'event'))",
  scale: "TEXT NOT NULL DEFAULT 'task' CHECK (scale IN ('step', 'task', 'milestone', 'goal'))",
  urgency: "TEXT NOT NULL DEFAULT 'routine' CHECK (urgency IN ('routine', 'notable', 'major', 'emergency'))",
  arc: "TEXT",
  project: "TEXT",
  runtime: "INTEGER NOT NULL DEFAULT 0 CHECK (runtime IN (0, 1))",
  headline: "TEXT",
  wait_kind: "TEXT",
  wait_ref: "TEXT",
} as const;

/** The status CHECK, with every status `journal/fields.ts` takes. */
const STATUS_CHECK = "CHECK (status IN ('active', 'waiting', 'blocked', 'stopped', 'completed', 'failed'))";

const ENTRIES_COLUMN_NAMES = [
  "id",
  "at",
  "who",
  "session_key",
  "manager_key",
  "root_key",
  "status",
  "task_id",
  "note",
  "idem_key",
  ...Object.keys(COLUMN_DEFINITIONS),
] as const;

const ENTRIES_COLUMNS = `
      id          INTEGER PRIMARY KEY,
      at          INTEGER NOT NULL,
      who         TEXT NOT NULL,
      session_key TEXT NOT NULL,
      manager_key TEXT,
      root_key    TEXT NOT NULL,
      status      TEXT NOT NULL ${STATUS_CHECK},
      task_id     TEXT,
      note        TEXT NOT NULL,
      idem_key    TEXT,
      role        ${COLUMN_DEFINITIONS.role},
      teams       ${COLUMN_DEFINITIONS.teams},
      kind        ${COLUMN_DEFINITIONS.kind},
      scale       ${COLUMN_DEFINITIONS.scale},
      urgency     ${COLUMN_DEFINITIONS.urgency},
      arc         ${COLUMN_DEFINITIONS.arc},
      project     ${COLUMN_DEFINITIONS.project},
      runtime     ${COLUMN_DEFINITIONS.runtime},
      headline    ${COLUMN_DEFINITIONS.headline},
      wait_kind   ${COLUMN_DEFINITIONS.wait_kind},
      wait_ref    ${COLUMN_DEFINITIONS.wait_ref}
    `;

/**
 * Rebuild `journal_entries` with the current status CHECK when the stored
 * table has an older one (SQLite's own procedure for a changed constraint:
 * make the new table, copy, drop the old, rename). One transaction, so a
 * failed rebuild leaves the old table whole and the next open tries again.
 * Foreign keys are off for it, or dropping the old table would delete every
 * `journal_files` row through the cascade; ids are copied, so those rows and
 * `journal_teams` still name their entries. The old table's indexes and
 * triggers go with it and are made again inside the same transaction. Nothing
 * to do on a table that has the check, read again once the lock is held.
 */
function rebuildEntriesForStatuses(db: DatabaseSync): void {
  const stored = entriesTableSql(db);
  if (stored === undefined || stored.includes(STATUS_CHECK)) {
    return;
  }
  const foreignKeys = Number((db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys);
  const columns = ENTRIES_COLUMN_NAMES.join(", ");
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      // Another process may have rebuilt it while this one waited for the lock.
      if (!entriesTableSql(db)?.includes(STATUS_CHECK)) {
        db.exec(`DROP TABLE IF EXISTS journal_entries_rebuild`);
        db.exec(`CREATE TABLE journal_entries_rebuild (${ENTRIES_COLUMNS})`);
        db.exec(`INSERT INTO journal_entries_rebuild (${columns}) SELECT ${columns} FROM journal_entries`);
        db.exec("DROP TABLE journal_entries");
        db.exec("ALTER TABLE journal_entries_rebuild RENAME TO journal_entries");
        // In the same transaction, so no writer ever sees the table without
        // the triggers that keep journal_teams in step.
        ensureEntriesIndexesAndTriggers(db);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.exec(`PRAGMA foreign_keys = ${foreignKeys ? "ON" : "OFF"}`);
  }
}

/** The stored CREATE statement of `journal_entries`, or undefined when there is no such table. */
function entriesTableSql(db: DatabaseSync): string | undefined {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'journal_entries'").get() as
    | { sql: string }
    | undefined;
  return row?.sql;
}

/** One step of the upgrade, safe to repeat: an open that died after it runs it again. True when it added the column. */
function addColumnIfMissing(db: DatabaseSync, column: string, definition: string): boolean {
  const columns = db.prepare("PRAGMA table_info(journal_entries)").all() as Array<{ name: string }>;
  if (columns.some((row) => row.name === column)) {
    return false;
  }
  db.exec(`ALTER TABLE journal_entries ADD COLUMN ${column} ${definition}`);
  return true;
}

/**
 * The `runtime` column, and the runtime's task rows written before it marked:
 * an event at scale task with no task id, and one of the runtime's own notes
 * with the status it writes that note with. In one transaction with the
 * column, so an open that dies part way leaves neither, and run only when the
 * column is added, so an agent's row written later with those words is never
 * taken for one.
 */
function addRuntimeColumn(db: DatabaseSync): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    if (addColumnIfMissing(db, "runtime", COLUMN_DEFINITIONS.runtime)) {
      db.prepare(
        `UPDATE journal_entries SET runtime = 1
          WHERE kind = 'event' AND scale = 'task' AND task_id IS NULL
            AND EXISTS (SELECT 1 FROM json_each(?) AS pair
                         WHERE json_extract(pair.value, '$[0]') = note
                           AND json_extract(pair.value, '$[1]') = status)`,
      ).run(JSON.stringify(JOURNAL_RUNTIME_ROWS));
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
