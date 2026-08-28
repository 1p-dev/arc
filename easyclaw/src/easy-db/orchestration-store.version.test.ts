/**
 * #576: an older build must refuse a store a newer build wrote.
 *
 * `orchestration.db` carries per-migration markers in `meta` but nothing that
 * says what the store as a whole is. An older build therefore finds every
 * marker it knows absent, concludes "old store", and runs its backfills. The
 * concrete cost is #467's: `sync_baselines` became the record, and a build from
 * before that re-baselines live pairs. One way, no rescue.
 *
 * Failing-first on the refusal cases: before the gate, `getOrchestrationDb()` opens a
 * version-2 store without complaint and creates its whole schema in it.
 *
 * These drive the real `getOrchestrationDb()` over a real file, because the behaviour under
 * test is what happens to the file. An in-memory store cannot be handed from
 * one build to another, which is the entire scenario.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ORCHESTRATION_STORE_VERSION,
  OrchestrationStoreVersionError,
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "./orchestration-store.js";

const require = createRequire(import.meta.url);
const { DatabaseSync: Sqlite } = require("node:sqlite") as typeof import("node:sqlite");

let dir: string;
let dbFile: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "easy-store-version-"));
  dbFile = join(dir, "orchestration.db");
  setOrchestrationDbPathForTests(dbFile);
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

/** Stand up a store carrying exactly one recorded version, as another build left it. */
function writeStoreRecording(value: string): void {
  const db: DatabaseSync = new Sqlite(dbFile);
  db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('store_version', ?)").run(value);
  db.close();
}

/** Every table in the file, so "untouched" can be asserted rather than assumed. */
function tableNames(): string[] {
  const db: DatabaseSync = new Sqlite(dbFile);
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all() as { name: string }[];
  db.close();
  return rows.map((row) => row.name);
}

function recordedStoreVersion(): unknown {
  const db: DatabaseSync = new Sqlite(dbFile);
  const row = db.prepare("SELECT value FROM meta WHERE key = 'store_version'").get() as
    | { value: string }
    | undefined;
  db.close();
  return row === undefined ? undefined : JSON.parse(row.value);
}

describe("#576 orchestration store version gate", () => {
  it("refuses a store written by a newer build, and leaves it untouched", () => {
    writeStoreRecording(
      JSON.stringify({ version: ORCHESTRATION_STORE_VERSION + 1, build: "9.9.9" }),
    );
    const before = tableNames();
    expect(before).toEqual(["meta"]);

    let thrown: unknown;
    try {
      getOrchestrationDb();
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(OrchestrationStoreVersionError);
    const error = thrown as OrchestrationStoreVersionError;
    expect(error.readable).toBe(true);
    expect(error.expected).toBe(ORCHESTRATION_STORE_VERSION);
    // The operator has to be able to act on this without reading the source:
    // both numbers, and the fact that the file was not altered.
    expect(error.message).toContain(String(ORCHESTRATION_STORE_VERSION + 1));
    expect(error.message).toContain(String(ORCHESTRATION_STORE_VERSION));
    expect(error.message).toMatch(/newer build/i);
    expect(error.message).toMatch(/not been opened or modified/i);

    // The refusal is only worth anything if the store really is untouched: no
    // schema created, and the recorded version still the newer build's.
    expect(tableNames()).toEqual(before);
    expect(recordedStoreVersion()).toMatchObject({ version: ORCHESTRATION_STORE_VERSION + 1 });
  });

  it.each([
    ["not json at all", "banana"],
    ["a non-numeric version", JSON.stringify({ version: "banana" })],
    ["a null version", JSON.stringify({ version: null })],
    ["a JSON string", JSON.stringify("2")],
  ])("treats %s as its own state, never as older", (_label, value) => {
    writeStoreRecording(value);
    const before = tableNames();

    let thrown: unknown;
    try {
      getOrchestrationDb();
    } catch (error) {
      thrown = error;
    }

    // The #560 lesson: `Number(JSON.parse(value))` is NaN here, and both
    // `NaN < N` and `NaN > N` are false. A gate written as a bare comparison
    // opens this store silently -- the one it understands least.
    expect(thrown).toBeInstanceOf(OrchestrationStoreVersionError);
    const error = thrown as OrchestrationStoreVersionError;
    expect(error.readable).toBe(false);
    // It must not claim the store is newer: that would be confidently wrong
    // about a store that is merely corrupt.
    expect(error.message).toMatch(/unreadable version/i);
    expect(error.message).not.toMatch(/written by a newer build/i);
    expect(error.message).toMatch(/newer or corrupt is unknown/i);
    expect(tableNames()).toEqual(before);
  });

  it("opens a store this build wrote, and one from an older build", () => {
    writeStoreRecording(JSON.stringify({ version: ORCHESTRATION_STORE_VERSION }));
    expect(() => getOrchestrationDb()).not.toThrow();
    expect(tableNames()).toContain("jobs");

    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    dbFile = join(dir, "older.db");
    setOrchestrationDbPathForTests(dbFile);
    writeStoreRecording(JSON.stringify({ version: ORCHESTRATION_STORE_VERSION - 1 }));
    expect(() => getOrchestrationDb()).not.toThrow();
    expect(recordedStoreVersion()).toMatchObject({ version: ORCHESTRATION_STORE_VERSION });
  });

  it("stamps a fresh store with the version and the build that wrote it", () => {
    getOrchestrationDb();
    const stamped = recordedStoreVersion() as {
      version: number;
      build: string;
      commit: string;
      stampedAt: string;
    };
    expect(stamped.version).toBe(ORCHESTRATION_STORE_VERSION);
    // The version is what gates; the build identity beside it is what an
    // operator reads to find which artefact last held this file.
    expect(stamped.build).toBeTruthy();
    expect(stamped.commit).toBeTruthy();
    expect(Number.isFinite(Date.parse(stamped.stampedAt))).toBe(true);
  });

  it("does not treat a store with no recorded version as a fault", () => {
    // Every store written before this gate existed is in exactly this state,
    // so it must open and acquire a stamp rather than be refused.
    const db: DatabaseSync = new Sqlite(dbFile);
    db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.prepare("INSERT INTO meta (key, value) VALUES ('json_imported', ?)").run("2026-01-01");
    db.close();

    expect(() => getOrchestrationDb()).not.toThrow();
    expect(recordedStoreVersion()).toMatchObject({ version: ORCHESTRATION_STORE_VERSION });
  });

  it("does not treat a store with tables but no meta table as a fault", () => {
    // `meta` is created by the schema; a store that has other tables and no
    // `meta` is one this build is about to complete, not one it must refuse.
    const db: DatabaseSync = new Sqlite(dbFile);
    db.exec("CREATE TABLE tag_order (tag TEXT PRIMARY KEY, position INTEGER NOT NULL DEFAULT 0)");
    db.close();

    expect(() => getOrchestrationDb()).not.toThrow();
    expect(tableNames()).toContain("meta");
    expect(recordedStoreVersion()).toMatchObject({ version: ORCHESTRATION_STORE_VERSION });
  });

  it("opens a store recording exactly this version and re-stamps which build has it", () => {
    writeStoreRecording(
      JSON.stringify({ version: ORCHESTRATION_STORE_VERSION, build: "earlier", commit: "earlier" }),
    );
    expect(() => getOrchestrationDb()).not.toThrow();
    // Written on every open so a store that changes hands says so.
    const stamped = recordedStoreVersion() as { version: number; build: string; commit: string };
    expect(stamped.version).toBe(ORCHESTRATION_STORE_VERSION);
    expect(stamped.build).not.toBe("earlier");
    expect(stamped.commit).not.toBe("earlier");
  });

  it("accepts a bare number from another writer of the key, and gates on it", () => {
    writeStoreRecording(String(ORCHESTRATION_STORE_VERSION));
    expect(() => getOrchestrationDb()).not.toThrow();
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);

    dbFile = join(dir, "bare-newer.db");
    setOrchestrationDbPathForTests(dbFile);
    writeStoreRecording(String(ORCHESTRATION_STORE_VERSION + 1));
    let thrown: unknown;
    try {
      getOrchestrationDb();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(OrchestrationStoreVersionError);
    expect((thrown as OrchestrationStoreVersionError).readable).toBe(true);
  });

  it("refuses before the pragmas, so a refused store keeps its journal mode", () => {
    writeStoreRecording(JSON.stringify({ version: ORCHESTRATION_STORE_VERSION + 1 }));
    expect(() => getOrchestrationDb()).toThrow(OrchestrationStoreVersionError);

    // "Not modified" has to be true of the FILE: switching a rollback journal
    // to WAL rewrites it, and would leave a -wal beside a store we promised
    // not to touch.
    expect(existsSync(`${dbFile}-wal`)).toBe(false);
    const raw: DatabaseSync = new Sqlite(dbFile);
    expect(raw.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
    raw.close();
  });
});
