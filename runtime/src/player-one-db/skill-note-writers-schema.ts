import type { DatabaseSync } from "node:sqlite";

/**
 * Who wrote a shared skill's NOTES.md, in 1p.db (T-1207, fresh check). Called
 * once from `migratePlayerOneDb`, the one migration owner, after
 * `ensureMemoryCopiesSchema`. A new table only, so a fresh database and a
 * migrated one take the same path.
 *
 * One row per (skill, writer session): `save_memory` stamps the session that
 * made each shared-scope note write (`agents/memory/skill-note-writers.ts` is
 * the only module that reads or writes it), with the sha-256 of the file as the
 * write left it. The note's text and the skill folder stay untouched, because a
 * skill folder travels whole in a backup. `session_key` is the writer's
 * canonical session key, or an empty string when the write had no session.
 * `skill` is the folder name under the shared skills home.
 */
export function ensureSkillNoteWritersSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS skill_note_writers (
      skill        TEXT NOT NULL,
      session_key  TEXT NOT NULL,
      sha256       TEXT NOT NULL,
      written_at   INTEGER NOT NULL,
      PRIMARY KEY (skill, session_key)
    )
  `);
}
