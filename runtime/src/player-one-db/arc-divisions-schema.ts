import type { DatabaseSync } from "node:sqlite";

/**
 * Stored display names for arc divisions, in 1p.db (T-1210). Called once from
 * `migratePlayerOneDb`, the one migration owner, after
 * `ensureSkillNoteWritersSchema`. Additive table only, so a fresh database and
 * a migrated one take the same path.
 *
 * One row per (root_key, division_id): `root_key` is the arc's top session key
 * (keeping two arcs on one instance apart), `division_id` is the division's
 * immutable slug, and `display_name` is the human name shown on the Live arc
 * map and org pop-up in place of `humaniseDivisionId`. Keeping display names
 * outside session rows lets them survive lead hand-offs, label take-overs and
 * leadless divisions without mutating the division id.
 */
export function ensureArcDivisionsSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS arc_divisions (
      root_key     TEXT NOT NULL,
      division_id  TEXT NOT NULL,
      display_name TEXT NOT NULL,
      updated_at   INTEGER NOT NULL,
      updated_by   TEXT,
      PRIMARY KEY (root_key, division_id)
    )
  `);
}
