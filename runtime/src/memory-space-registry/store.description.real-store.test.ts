import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { ensureMemorySpacesSchema } from "../player-one-db/memory-spaces-schema.js";
import { readStoredMemorySpace, saveConnectedMemorySpace, setStoredMemorySpaceDescription } from "./store.js";

// Frank, 2026-11-20: the registry caches each space's title and description,
// with where each came from and when it was read; a local title is an override
// only, which the provider's never writes over.

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "memory-space-description-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function connected(): string {
  return saveConnectedMemorySpace({
    provider: "fold-community",
    spaceId: "8f0e2c1a-7c4b-4b8e-9b0e-2f1d3c4b5a69",
    title: "Research",
    account: "acc-1",
    indexSource: "manual-fold:1",
  }).id;
}

describe("a space's cached description", () => {
  it("is read back with where it came from and when, and a repeat changes nothing else", () => {
    const id = connected();
    setStoredMemorySpaceDescription(id, { title: "Research notes", description: "Pricing.", from: "provider" }, 1_000);
    setStoredMemorySpaceDescription(id, { title: "Research notes", description: "Pricing.", from: "provider" }, 1_000);

    const row = readStoredMemorySpace(id);
    expect(row).toMatchObject({ title: "Research notes", titleFrom: "provider", providerTitle: "Research notes" });
    expect(row?.described).toEqual({ description: "Pricing.", from: "provider", at: 1_000 });
  });

  it("never writes the provider's title over one set on this instance", () => {
    const id = connected();
    getPlayerOneDb().prepare("UPDATE memory_spaces SET title = 'Ours', title_from = 'local' WHERE id = ?").run(id);
    setStoredMemorySpaceDescription(id, { title: "Theirs", description: "Pricing.", from: "guide" }, 2_000);

    const row = readStoredMemorySpace(id);
    expect(row).toMatchObject({ title: "Ours", titleFrom: "local", providerTitle: "Theirs" });
    expect(row?.described).toMatchObject({ description: "Pricing.", from: "guide" });
  });

  it("reads a row never described as having no description", () => {
    expect(readStoredMemorySpace(connected())?.described).toBeUndefined();
  });
});

describe("a table an older build made", () => {
  it("gains the description columns, and opening it again changes nothing", () => {
    const db = new DatabaseSync(join(directory, "old.db"));
    db.exec(`CREATE TABLE memory_spaces (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, provider TEXT NOT NULL, space_id TEXT NOT NULL,
      title TEXT, account TEXT, held_json TEXT, yes TEXT, index_source TEXT, index_made TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
    db.exec(
      `CREATE TABLE fold_sources (id TEXT PRIMARY KEY, name TEXT, config_json TEXT, fold_project_id TEXT, created_at TEXT)`,
    );
    db.exec(`CREATE TABLE memory_accounts (id TEXT PRIMARY KEY)`);
    ensureMemorySpacesSchema(db);
    ensureMemorySpacesSchema(db);
    const columns = (db.prepare("PRAGMA table_info(memory_spaces)").all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    expect(columns).toEqual(
      expect.arrayContaining(["title_from", "provider_title", "description", "description_from", "described_at"]),
    );
    db.close();
  });
});
