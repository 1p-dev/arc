import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JOURNAL_DB_SCHEMA_VERSION } from "../player-one-db/journal-schema.js";
import { openJournalDb } from "./database.js";

/**
 * Opening journal.db writes only when the schema changes. Stamping the version
 * on every open took the write lock under a synchronous 5 s busy wait, on the
 * event loop, and stamped over a newer version after a rollback (review of
 * lane C, finding 8).
 */

let directory = "";
let file = "";

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "journal-db-version-"));
  file = path.join(directory, "journal.db");
  openJournalDb(file).close();
});

afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("opening journal.db", () => {
  it("writes nothing when the schema is current, so a writer holding the lock does not stall it", () => {
    const holder = new DatabaseSync(file);
    holder.exec("BEGIN IMMEDIATE");
    try {
      const started = performance.now();
      const db = openJournalDb(file);
      db.close();
      expect(performance.now() - started).toBeLessThan(1_000);
    } finally {
      holder.exec("ROLLBACK");
      holder.close();
    }
  }, 15_000);

  it("never lowers a newer schema version a later build stamped", () => {
    const newer = new DatabaseSync(file);
    newer.exec(`PRAGMA user_version = ${JOURNAL_DB_SCHEMA_VERSION + 5}`);
    newer.close();
    const db = openJournalDb(file);
    try {
      expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: JOURNAL_DB_SCHEMA_VERSION + 5 });
    } finally {
      db.close();
    }
  });
});
