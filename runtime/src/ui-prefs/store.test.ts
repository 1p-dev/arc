import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { onUiPrefsUpdated } from "./events.js";
import { MAX_UI_PREFS_BYTES, patchUiPrefs, readUiPrefs, updateUiPref, updateUiPrefs } from "./store.js";

let db: DatabaseSync;
let directory = "";
let databasePath = "";

function openDatabase(): DatabaseSync {
  const opened = new (requireNodeSqlite().DatabaseSync)(databasePath);
  migratePlayerOneDb(opened);
  return opened;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-ui-prefs-"));
  databasePath = join(directory, "1p.db");
  db = openDatabase();
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("1p.db UI preferences store", () => {
  it("merges top-level keys and deletes only keys patched to null", () => {
    expect(readUiPrefs(db)).toEqual({});

    expect(
      patchUiPrefs(
        {
          chatFolders: { folders: [{ id: "work", name: "Work" }], assign: {} },
          density: "compact",
        },
        db,
      ),
    ).toEqual({
      chatFolders: { folders: [{ id: "work", name: "Work" }], assign: {} },
      density: "compact",
    });

    expect(patchUiPrefs({ density: "comfortable" }, db)).toEqual({
      chatFolders: { folders: [{ id: "work", name: "Work" }], assign: {} },
      density: "comfortable",
    });
    expect(patchUiPrefs({ density: null }, db)).toEqual({
      chatFolders: { folders: [{ id: "work", name: "Work" }], assign: {} },
    });
    expect(readUiPrefs(db)).toEqual({
      chatFolders: { folders: [{ id: "work", name: "Work" }], assign: {} },
    });
  });

  it("survives a database reopen", () => {
    patchUiPrefs({ chatFolders: { folders: [], assign: { chat: "folder" } } }, db);
    db.close();
    db = openDatabase();

    expect(readUiPrefs(db)).toEqual({
      chatFolders: { folders: [], assign: { chat: "folder" } },
    });
  });

  it("rejects an oversized patch without changing stored preferences", () => {
    patchUiPrefs({ density: "compact" }, db);

    expect(() => patchUiPrefs({ oversized: "x".repeat(MAX_UI_PREFS_BYTES) }, db)).toThrow(
      `ui prefs exceed ${MAX_UI_PREFS_BYTES} bytes`,
    );
    expect(readUiPrefs(db)).toEqual({ density: "compact" });
  });

  it("updates one key atomically and emits only that changed preference", () => {
    patchUiPrefs({ density: "compact", untouched: true }, db);
    const events: unknown[] = [];
    const unsubscribe = onUiPrefsUpdated((event) => events.push(event));

    const updated = updateUiPref("density", (current) => `${String(current)}-wide`, db);
    unsubscribe();

    expect(updated).toBe("compact-wide");
    expect(readUiPrefs(db)).toEqual({ density: "compact-wide", untouched: true });
    expect(events).toEqual([{ prefs: { density: "compact-wide" } }]);
  });

  it("updates multiple keys atomically in both the outer transaction path and a nested savepoint path", () => {
    const events: unknown[] = [];
    const unsubscribe = onUiPrefsUpdated((event) => events.push(event));
    try {
      expect(db.isTransaction).toBe(false);
      updateUiPrefs(() => ({ first: 1, second: 2 }), db);
      expect(readUiPrefs(db)).toEqual({ first: 1, second: 2 });

      db.exec("BEGIN IMMEDIATE");
      try {
        expect(db.isTransaction).toBe(true);
        updateUiPrefs((current) => ({ first: Number(current.first) + 10, third: 3 }), db);
        expect(db.isTransaction).toBe(true);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } finally {
      unsubscribe();
    }

    expect(readUiPrefs(db)).toEqual({ first: 11, second: 2, third: 3 });
    expect(events).toEqual([{ prefs: { first: 1, second: 2 } }, { prefs: { first: 11, third: 3 } }]);
  });

  it("writes without announcing when the writer announces the change itself", () => {
    const events: unknown[] = [];
    const unsubscribe = onUiPrefsUpdated((event) => events.push(event));
    try {
      updateUiPrefs(() => ({ own: 1 }), db, { emit: false });
      expect(updateUiPref("single", () => "a", db, { emit: false })).toBe("a");
      expect(readUiPrefs(db)).toEqual({ own: 1, single: "a" });
      expect(events).toEqual([]);
      updateUiPrefs(() => ({ own: 2 }), db);
      expect(events).toEqual([{ prefs: { own: 2 } }]);
    } finally {
      unsubscribe();
    }
  });

  it("rolls back only the savepoint writes on throw and leaves the outer transaction usable", () => {
    const events: unknown[] = [];
    const unsubscribe = onUiPrefsUpdated((event) => events.push(event));
    try {
      db.exec("BEGIN IMMEDIATE");
      try {
        updateUiPrefs(() => ({ outer: "kept" }), db);
        // `first` is written before `second` throws on non-JSON-serializable `undefined`.
        expect(() => updateUiPrefs(() => ({ first: "rolled-back", second: undefined }), db)).toThrow(
          "ui prefs value for second is not JSON serializable",
        );
        // Outer transaction is still active, still holds its own write, and can keep writing and commit.
        expect(db.isTransaction).toBe(true);
        expect(readUiPrefs(db)).toEqual({ outer: "kept" });
        updateUiPrefs(() => ({ after: "still-works" }), db);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } finally {
      unsubscribe();
    }

    expect(readUiPrefs(db)).toEqual({ outer: "kept", after: "still-works" });
    expect(events).toEqual([{ prefs: { outer: "kept" } }, { prefs: { after: "still-works" } }]);
  });
});
