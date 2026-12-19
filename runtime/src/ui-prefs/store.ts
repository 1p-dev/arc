import type { DatabaseSync } from "node:sqlite";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { emitUiPrefsUpdated } from "./events.js";

export type UiPrefs = Record<string, unknown>;
export type UiPrefsWriteOptions = {
  sourceId?: string;
};

export const MAX_UI_PREFS_BYTES = 512 * 1024;

type UiPreferenceRow = {
  key: string;
  value_json: string;
};

function assertPrefsSize(prefs: UiPrefs): void {
  const serialized = JSON.stringify(prefs);
  if (Buffer.byteLength(serialized, "utf8") > MAX_UI_PREFS_BYTES) {
    throw new Error(`ui prefs exceed ${MAX_UI_PREFS_BYTES} bytes`);
  }
}

function writeUiPref(key: string, value: unknown, updatedAt: string, db: DatabaseSync): void {
  if (value === null) {
    db.prepare("DELETE FROM ui_preferences WHERE key = ?").run(key);
    return;
  }
  const valueJson = JSON.stringify(value);
  if (valueJson === undefined) {
    throw new Error(`ui prefs value for ${key} is not JSON serializable`);
  }
  db.prepare(
    `INSERT INTO ui_preferences (key, value_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value_json = excluded.value_json,
       updated_at = excluded.updated_at`,
  ).run(key, valueJson, updatedAt);
}

export function readUiPrefs(db: DatabaseSync = getPlayerOneDb()): UiPrefs {
  const rows = db.prepare("SELECT key, value_json FROM ui_preferences ORDER BY key").all() as UiPreferenceRow[];
  const prefs: UiPrefs = {};
  for (const row of rows) {
    prefs[row.key] = JSON.parse(row.value_json) as unknown;
  }
  return prefs;
}

export function patchUiPrefs(
  patch: UiPrefs,
  db: DatabaseSync = getPlayerOneDb(),
  options: UiPrefsWriteOptions = {},
): UiPrefs {
  let next: UiPrefs;
  db.exec("BEGIN IMMEDIATE");
  try {
    next = { ...readUiPrefs(db) };
    for (const [key, value] of Object.entries(patch)) {
      if (!key.trim()) {
        throw new Error("ui prefs key must not be empty");
      }
      if (value === null) {
        delete next[key];
      } else {
        next[key] = value;
      }
    }

    assertPrefsSize(next);

    const updatedAt = new Date().toISOString();
    for (const [key, value] of Object.entries(patch)) {
      writeUiPref(key, value, updatedAt, db);
    }

    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  emitUiPrefsUpdated({
    prefs: patch,
    ...(options.sourceId ? { sourceId: options.sourceId } : {}),
  });
  return next;
}

export function updateUiPref<T>(
  keyValue: string,
  update: (current: unknown) => T,
  db: DatabaseSync = getPlayerOneDb(),
): T {
  const key = keyValue.trim();
  if (!key) {
    throw new Error("ui prefs key must not be empty");
  }

  let value: T;
  db.exec("BEGIN IMMEDIATE");
  try {
    const prefs = readUiPrefs(db);
    value = update(prefs[key]);
    const next = { ...prefs, [key]: value };
    assertPrefsSize(next);
    writeUiPref(key, value, new Date().toISOString(), db);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  emitUiPrefsUpdated({ prefs: { [key]: value } });
  return value;
}

/** Updates one or more ui.prefs keys atomically in one transaction. Returns the written patch. */
export function updateUiPrefs(update: (current: UiPrefs) => UiPrefs, db: DatabaseSync = getPlayerOneDb()): UiPrefs {
  let patch: UiPrefs;
  db.exec("BEGIN IMMEDIATE");
  try {
    const prefs = readUiPrefs(db);
    patch = update(prefs);
    const next: UiPrefs = { ...prefs };
    for (const [rawKey, value] of Object.entries(patch)) {
      const key = rawKey.trim();
      if (!key) {
        throw new Error("ui prefs key must not be empty");
      }
      if (value === null) {
        delete next[key];
      } else {
        next[key] = value;
      }
    }
    assertPrefsSize(next);
    const updatedAt = new Date().toISOString();
    for (const [rawKey, value] of Object.entries(patch)) {
      writeUiPref(rawKey.trim(), value, updatedAt, db);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  if (Object.keys(patch).length > 0) {
    emitUiPrefsUpdated({ prefs: patch });
  }
  return patch;
}
