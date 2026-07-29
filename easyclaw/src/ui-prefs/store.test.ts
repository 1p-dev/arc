import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { migrateEasyDb } from "../easy-db/schema.js";
import { requireNodeSqlite } from "../memory/sqlite.js";
import { MAX_UI_PREFS_BYTES, patchUiPrefs, readUiPrefs } from "./store.js";

let db: DatabaseSync;
let directory = "";
let databasePath = "";

function openDatabase(): DatabaseSync {
  const opened = new (requireNodeSqlite().DatabaseSync)(databasePath);
  migrateEasyDb(opened);
  return opened;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "easy-ui-prefs-"));
  databasePath = join(directory, "easy.db");
  db = openDatabase();
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("easy.db UI preferences store", () => {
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

    expect(() =>
      patchUiPrefs({ oversized: "x".repeat(MAX_UI_PREFS_BYTES) }, db),
    ).toThrow(`ui prefs exceed ${MAX_UI_PREFS_BYTES} bytes`);
    expect(readUiPrefs(db)).toEqual({ density: "compact" });
  });
});
