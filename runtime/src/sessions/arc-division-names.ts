import type { DatabaseSync } from "node:sqlite";
import { emitArcChanged } from "../arc-live/events.js";
import { ensureArcDivisionsSchema } from "../player-one-db/arc-divisions-schema.js";
import { getPlayerOneDb } from "../player-one-db/database.js";

/**
 * Stored display names for arc divisions (`arc_divisions` in 1p.db, T-1210).
 *
 * A division's id never changes: arc repo folders, the journal and RULES all
 * key on it. This store holds only the optional display name shown on the Live
 * arc map and org pop-up in place of `humaniseDivisionId`. Scoped by the arc's
 * `root_key` (its top session key) so two arcs on one instance never collide
 * on the same division id.
 */

/** Longest stored division display name, in characters. */
export const MAX_DIVISION_DISPLAY_NAME_CHARS = 64;

export type NormalizedDivisionDisplayName = { ok: true; name: string | null } | { ok: false; error: string };

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if ((code >= 0 && code <= 8) || code === 11 || code === 12 || (code >= 14 && code <= 31) || code === 127) {
      return true;
    }
  }
  return false;
}

/**
 * Validate and normalize a division display name. Collapses whitespace and
 * rejects control characters; an empty string means clear back to the
 * id-derived name.
 */
export function normalizeDivisionDisplayName(raw: unknown): NormalizedDivisionDisplayName {
  if (typeof raw !== "string") {
    return { ok: false, error: "name must be a string (pass an empty string to clear it)." };
  }
  if (hasControlChars(raw)) {
    return { ok: false, error: "name must not contain control characters." };
  }
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) {
    return { ok: true, name: null };
  }
  if (Array.from(cleaned).length > MAX_DIVISION_DISPLAY_NAME_CHARS) {
    return {
      ok: false,
      error: `name must be at most ${MAX_DIVISION_DISPLAY_NAME_CHARS} characters.`,
    };
  }
  return { ok: true, name: cleaned };
}

function dbOf(db?: DatabaseSync): DatabaseSync {
  if (db) {
    ensureArcDivisionsSchema(db);
    return db;
  }
  return getPlayerOneDb();
}

/** Every stored division display name for one arc (`rootKey`), keyed by division id. */
export function readArcDivisionNames(rootKey: string, db?: DatabaseSync): Map<string, string> {
  const key = rootKey.trim();
  const names = new Map<string, string>();
  if (!key) {
    return names;
  }
  const rows = dbOf(db)
    .prepare("SELECT division_id, display_name FROM arc_divisions WHERE root_key = ?")
    .all(key) as Array<{ division_id: string; display_name: string }>;
  for (const row of rows) {
    const trimmed = row.display_name?.trim();
    if (row.division_id && trimmed) {
      names.set(row.division_id, trimmed);
    }
  }
  return names;
}

/** One division's stored display name in `rootKey`, or null when none is stored. */
export function readArcDivisionName(rootKey: string, divisionId: string, db?: DatabaseSync): string | null {
  const key = rootKey.trim();
  const id = divisionId.trim();
  if (!key || !id) {
    return null;
  }
  const row = dbOf(db)
    .prepare("SELECT display_name FROM arc_divisions WHERE root_key = ? AND division_id = ?")
    .get(key, id) as { display_name?: string } | undefined;
  return row?.display_name?.trim() || null;
}

export type ArcDivisionNameWriteResult = {
  previous: string | null;
  current: string | null;
  changed: boolean;
};

/**
 * Set or clear a division's stored display name for one arc (`rootKey`).
 * Passing `name: null` deletes the stored row so the map falls back to
 * `humaniseDivisionId`. Emits `arc.changed` (`what: "division"`, `reason: "renamed"`)
 * when the stored value actually changes.
 */
export function setArcDivisionName(params: {
  rootKey: string;
  divisionId: string;
  name: string | null;
  updatedBy: string;
  now?: number;
  db?: DatabaseSync;
}): ArcDivisionNameWriteResult {
  const rootKey = params.rootKey.trim();
  const divisionId = params.divisionId.trim();
  const next = params.name ? params.name.trim() || null : null;
  const conn = dbOf(params.db);
  const previous = readArcDivisionName(rootKey, divisionId, conn);
  if (previous === next) {
    return { previous, current: next, changed: false };
  }
  if (next === null) {
    conn.prepare("DELETE FROM arc_divisions WHERE root_key = ? AND division_id = ?").run(rootKey, divisionId);
  } else {
    conn
      .prepare(
        `INSERT INTO arc_divisions (root_key, division_id, display_name, updated_at, updated_by)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(root_key, division_id)
         DO UPDATE SET display_name = excluded.display_name,
                       updated_at   = excluded.updated_at,
                       updated_by   = excluded.updated_by`,
      )
      .run(rootKey, divisionId, next, params.now ?? Date.now(), params.updatedBy);
  }
  emitArcChanged({
    what: "division",
    sessionKey: params.updatedBy,
    divisionIds: [divisionId],
    reason: "renamed",
  });
  return { previous, current: next, changed: true };
}
