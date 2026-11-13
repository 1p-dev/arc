import type { DatabaseSync } from "node:sqlite";

/** The journal database's schema version, kept in `PRAGMA user_version`. */
export const JOURNAL_DB_SCHEMA_VERSION = 3;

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
 */
export function ensureJournalSchema(db: DatabaseSync): void {
  const stored = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
  if (stored >= JOURNAL_DB_SCHEMA_VERSION) {
    return;
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS journal_entries (
      id          INTEGER PRIMARY KEY,
      at          INTEGER NOT NULL,
      who         TEXT NOT NULL,
      session_key TEXT NOT NULL,
      manager_key TEXT,
      root_key    TEXT NOT NULL,
      status      TEXT NOT NULL CHECK (status IN ('active', 'waiting', 'blocked', 'completed', 'failed')),
      task_id     TEXT,
      note        TEXT NOT NULL,
      idem_key    TEXT
    );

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
  addColumnIfMissing(db, "role", "TEXT CHECK (role IN ('manager', 'worker'))");
  addColumnIfMissing(db, "teams", "TEXT");
  addColumnIfMissing(db, "kind", "TEXT NOT NULL DEFAULT 'status' CHECK (kind IN ('status', 'event'))");
  addColumnIfMissing(
    db,
    "scale",
    "TEXT NOT NULL DEFAULT 'task' CHECK (scale IN ('step', 'task', 'milestone', 'goal'))",
  );
  addColumnIfMissing(
    db,
    "urgency",
    "TEXT NOT NULL DEFAULT 'routine' CHECK (urgency IN ('routine', 'notable', 'major', 'emergency'))",
  );
  addColumnIfMissing(db, "arc", "TEXT");
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_journal_entries_arc
      ON journal_entries(arc, at, id) WHERE arc IS NOT NULL;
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
  db.exec(`PRAGMA user_version = ${JOURNAL_DB_SCHEMA_VERSION};`);
}

/** One step of the upgrade, safe to repeat: an open that died after it runs it again. */
function addColumnIfMissing(db: DatabaseSync, column: string, definition: string): void {
  const columns = db.prepare("PRAGMA table_info(journal_entries)").all() as Array<{ name: string }>;
  if (!columns.some((row) => row.name === column)) {
    db.exec(`ALTER TABLE journal_entries ADD COLUMN ${column} ${definition}`);
  }
}
