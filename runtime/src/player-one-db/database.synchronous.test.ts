import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, expect, it } from "vitest";
import { PLAYER_ONE_DB_FILENAME, getPlayerOneDb, setPlayerOneDbPathForTests } from "./database.js";

/**
 * 1p.db commits without an fsync on the event loop: WAL with synchronous
 * NORMAL, as journal.db, sessions.db and orchestration.db. With SQLite's
 * default FULL, each commit waited for the disk to sync, and on a busy host the
 * gateway stopped for seconds at a time (mai, 2026-11-20).
 */

const tempDirs: string[] = [];

afterEach(() => {
  setPlayerOneDbPathForTests(null);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

it("opens 1p.db in WAL mode with synchronous NORMAL, so a commit does not wait on an fsync", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-db-synchronous-"));
  tempDirs.push(dir);
  setPlayerOneDbPathForTests(path.join(dir, PLAYER_ONE_DB_FILENAME));

  const db = getPlayerOneDb();
  const journal = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
  const synchronous = db.prepare("PRAGMA synchronous").get() as { synchronous: number };

  expect(journal.journal_mode).toBe("wal");
  // 1 is NORMAL; SQLite's default, FULL, is 2.
  expect(synchronous.synchronous).toBe(1);
});
