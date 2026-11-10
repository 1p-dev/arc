import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { JOURNAL_DB_WAL_LIMIT_BYTES, openJournalDb } from "./database.js";

/**
 * journal.db's write-ahead log shrinks back after a checkpoint. Without
 * `journal_size_limit` a WAL keeps the largest size it ever reached, so one
 * busy day's prune would leave the -wal file at its peak for good (review of
 * lane C, finding 10).
 */

describe("journal.db's write-ahead log", () => {
  it("is held to a size limit, so a checkpoint truncates it", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "journal-db-wal-"));
    const db = openJournalDb(path.join(directory, "journal.db"));
    try {
      expect(db.prepare("PRAGMA journal_size_limit").get()).toEqual({ journal_size_limit: JOURNAL_DB_WAL_LIMIT_BYTES });
      expect(JOURNAL_DB_WAL_LIMIT_BYTES).toBeGreaterThan(0);
    } finally {
      db.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
