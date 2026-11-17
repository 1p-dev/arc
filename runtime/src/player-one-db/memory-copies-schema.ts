import type { DatabaseSync } from "node:sqlite";

/**
 * Copies of a Memory Space to a memory provider in 1p.db (private-repo/1p/
 * plans/memory-space-providers/sections/07-shared-spaces.md, "Migrating a
 * space to Fold"). Called once from `migratePlayerOneDb`, the one migration
 * owner, after `ensureMemoryAccountsSchema`. A new table only, so a fresh
 * database and a migrated one take the same path.
 * `memory-providers/copy-store.ts` is the only module that reads or writes it.
 *
 * A row is the latest copy of one space (`space`, its slug): a new copy of the
 * space replaces it. It outlives a restart so that a copy the restart cut off
 * reads as interrupted, and starting it again finds `target`, the space at the
 * provider it was filling, and picks up there. `state` is the copy's last
 * known state; `running` on a row no live copy holds means a restart cut it
 * off. `refused_json` and `left_json` are the files the provider refused and
 * the files that stay behind, each `[{ path, why }]`.
 *
 * `skipped` counts the files a copy found already there with the same bytes
 * and did not send again, so a copy that picks up reports them beside what it
 * sent. `report_to` is the chat whose card started the copy: its end, or a
 * restart that cut it off, is reported there. Both came after the table
 * first shipped, so a running instance gains them by `ALTER TABLE`.
 */
export function ensureMemoryCopiesSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_copies (
      space         TEXT PRIMARY KEY CHECK (length(space) > 0),
      id            TEXT NOT NULL,
      account       TEXT NOT NULL,
      target        TEXT,
      state         TEXT NOT NULL,
      sent          INTEGER NOT NULL DEFAULT 0,
      received      INTEGER NOT NULL DEFAULT 0,
      total         INTEGER NOT NULL DEFAULT 0,
      skipped       INTEGER NOT NULL DEFAULT 0,
      refused_json  TEXT NOT NULL DEFAULT '[]',
      left_json     TEXT NOT NULL DEFAULT '[]',
      source_id     TEXT,
      error         TEXT,
      started_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL,
      report_to     TEXT
    )
  `);
  const columns = db.prepare("PRAGMA table_info(memory_copies)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "skipped")) {
    db.exec("ALTER TABLE memory_copies ADD COLUMN skipped INTEGER NOT NULL DEFAULT 0");
  }
  if (!columns.some((column) => column.name === "report_to")) {
    db.exec("ALTER TABLE memory_copies ADD COLUMN report_to TEXT");
  }
}
