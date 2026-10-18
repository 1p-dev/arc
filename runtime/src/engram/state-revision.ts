/**
 * A version counter for the rows the Engram status snapshot reads, so the
 * coordinator can tell whether anything it reports has changed without
 * rebuilding the snapshot to compare (#13).
 *
 * TEMP triggers on the coordinator's connection keep the counter, one bump per
 * row written to the coordinator settings, the Memory Space settings or the
 * queue. The database does the bookkeeping, so no write path can forget it,
 * including one added later; `PRAGMA data_version` adds the commits made by any
 * other connection to the file. Nothing is persisted: the temp schema is
 * private to the connection and goes with it, so it takes no lock on the
 * shared file and is no stored format.
 */

import type { DatabaseSync } from "node:sqlite";

const SNAPSHOT_TABLES = ["engram_coordinator_settings", "engram_memory_settings", "engram_queue"] as const;
const WRITE_EVENTS = ["INSERT", "UPDATE", "DELETE"] as const;

function installSql(): string {
  const triggers = SNAPSHOT_TABLES.flatMap((table) =>
    WRITE_EVENTS.map(
      (event) =>
        `CREATE TEMP TRIGGER IF NOT EXISTS engram_state_revision_${table}_${event.toLowerCase()}
           AFTER ${event} ON main.${table}
         BEGIN
           UPDATE engram_state_revision SET revision = revision + 1 WHERE id = 1;
         END;`,
    ),
  );
  return [
    "CREATE TEMP TABLE IF NOT EXISTS engram_state_revision (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL);",
    "INSERT OR IGNORE INTO temp.engram_state_revision (id, revision) VALUES (1, 0);",
    ...triggers,
  ].join("\n");
}

/** Idempotent: safe on every start, and again on a connection that lost its temp schema. */
export function installEngramStateRevision(db: DatabaseSync): void {
  db.exec(installSql());
}

function readOnce(db: DatabaseSync): string {
  const row = db.prepare("SELECT revision FROM temp.engram_state_revision WHERE id = 1").get() as
    | { revision: number }
    | undefined;
  const version = db.prepare("PRAGMA data_version").get() as { data_version: number } | undefined;
  if (!row || !version) {
    throw new Error("engram_state_revision_unavailable");
  }
  return `${row.revision}:${version.data_version}`;
}

/**
 * The current revision, or null when it cannot be read, in which case the
 * caller must treat the state as changed. A connection whose temp schema has
 * gone (a reopened database) gets it back here, and reads as changed once.
 */
export function readEngramStateRevision(db: DatabaseSync): string | null {
  try {
    return readOnce(db);
  } catch {
    try {
      installEngramStateRevision(db);
    } catch {
      // Unreadable either way: the caller rebuilds, as it did before the counter.
    }
    return null;
  }
}
