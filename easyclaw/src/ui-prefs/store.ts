import type { DatabaseSync } from "node:sqlite";

import { getEasyDb } from "../easy-db/database.js";

export type UiPrefs = Record<string, unknown>;

export const MAX_UI_PREFS_BYTES = 512 * 1024;

type UiPreferenceRow = {
  key: string;
  value_json: string;
};

export function readUiPrefs(db: DatabaseSync = getEasyDb()): UiPrefs {
  const rows = db
    .prepare("SELECT key, value_json FROM ui_preferences ORDER BY key")
    .all() as UiPreferenceRow[];
  const prefs: UiPrefs = {};
  for (const row of rows) {
    prefs[row.key] = JSON.parse(row.value_json) as unknown;
  }
  return prefs;
}

export function patchUiPrefs(patch: UiPrefs, db: DatabaseSync = getEasyDb()): UiPrefs {
  db.exec("BEGIN IMMEDIATE");
  try {
    const next = { ...readUiPrefs(db) };
    for (const [key, value] of Object.entries(patch)) {
      if (!key.trim()) throw new Error("ui prefs key must not be empty");
      if (value === null) delete next[key];
      else next[key] = value;
    }

    const serialized = JSON.stringify(next);
    if (Buffer.byteLength(serialized, "utf8") > MAX_UI_PREFS_BYTES) {
      throw new Error(`ui prefs exceed ${MAX_UI_PREFS_BYTES} bytes`);
    }

    const updatedAt = new Date().toISOString();
    const remove = db.prepare("DELETE FROM ui_preferences WHERE key = ?");
    const upsert = db.prepare(
      `INSERT INTO ui_preferences (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = excluded.updated_at`,
    );
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) {
        remove.run(key);
        continue;
      }
      const valueJson = JSON.stringify(value);
      if (valueJson === undefined) throw new Error(`ui prefs value for ${key} is not JSON serializable`);
      upsert.run(key, valueJson, updatedAt);
    }

    db.exec("COMMIT");
    return next;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
