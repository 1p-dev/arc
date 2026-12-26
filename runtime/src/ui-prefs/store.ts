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

let nextSavepointId = 0;

/**
 * Runs a short SQLite write sequence atomically: uses a named SAVEPOINT when the connection is already inside an
 * outer transaction (`db.isTransaction`), and `BEGIN IMMEDIATE` otherwise.
 */
function runInTransaction<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) {
    const name = `ui_prefs_sp_${++nextSavepointId}`;
    db.exec(`SAVEPOINT ${name}`);
    try {
      const result = fn();
      db.exec(`RELEASE SAVEPOINT ${name}`);
      return result;
    } catch (error) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${name}`);
        db.exec(`RELEASE SAVEPOINT ${name}`);
      } catch {
        // Preserve the original failure when rollback itself fails.
      }
      throw error;
    }
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Preserve the original failure when rollback itself fails.
    }
    throw error;
  }
}

/** Updates one ui.prefs key atomically. `emit` as in `updateUiPrefs`. */
export function updateUiPref<T>(
  keyValue: string,
  update: (current: unknown) => T,
  db: DatabaseSync = getPlayerOneDb(),
  options: { emit?: boolean } = {},
): T {
  const key = keyValue.trim();
  if (!key) {
    throw new Error("ui prefs key must not be empty");
  }

  const value = runInTransaction(db, () => {
    const prefs = readUiPrefs(db);
    const nextValue = update(prefs[key]);
    const next = { ...prefs, [key]: nextValue };
    assertPrefsSize(next);
    writeUiPref(key, nextValue, new Date().toISOString(), db);
    return nextValue;
  });
  if (options.emit !== false) {
    emitUiPrefsUpdated({ prefs: { [key]: value } });
  }
  return value;
}

/**
 * Updates one or more ui.prefs keys atomically in one transaction (or savepoint if already in one). Returns the written
 * patch. `emit: false` is for a key whose writer has a change event of its own: `ui.prefs.updated` carries the values.
 */
export function updateUiPrefs(
  update: (current: UiPrefs) => UiPrefs,
  db: DatabaseSync = getPlayerOneDb(),
  options: { emit?: boolean } = {},
): UiPrefs {
  const patch = runInTransaction(db, () => {
    const prefs = readUiPrefs(db);
    const nextPatch = update(prefs);
    const next: UiPrefs = { ...prefs };
    for (const [rawKey, value] of Object.entries(nextPatch)) {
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
    for (const [rawKey, value] of Object.entries(nextPatch)) {
      writeUiPref(rawKey.trim(), value, updatedAt, db);
    }
    return nextPatch;
  });
  if (options.emit !== false && Object.keys(patch).length > 0) {
    emitUiPrefsUpdated({ prefs: patch });
  }
  return patch;
}
