/**
 * When `getPlayerOneDb` fails during open, pragma setup, or `migratePlayerOneDb`,
 * it must close the handle and never cache a half-migrated connection. On a real
 * start the first open happens while modules load and a caller there can catch
 * and log the error; the later `getPlayerOneDb()` call at gateway boot must see
 * the same failure instead of receiving the cached connection and starting up
 * on a half-updated database.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { captureEnv } from "../test-utils/env.js";
import { closePlayerOneDb, getPlayerOneDb, PLAYER_ONE_DB_FILENAME, setPlayerOneDbPathForTests } from "./database.js";
import { listPreMigrationCopies, PRE_MIGRATION_COPY_DIRNAME } from "./pre-migration-copy.js";
import { PLAYER_ONE_DB_SCHEMA_VERSION, readStoredPlayerOneDbSchemaVersion } from "./schema.js";

const BEHIND = PLAYER_ONE_DB_SCHEMA_VERSION - 1;

let stateDir = "";
let env: ReturnType<typeof captureEnv> | undefined;

function backupsDir(): string {
  return path.join(stateDir, PRE_MIGRATION_COPY_DIRNAME);
}

function databaseFile(): string {
  return path.join(stateDir, PLAYER_ONE_DB_FILENAME);
}

function openFile(file: string, options?: { readOnly?: boolean }) {
  const { DatabaseSync } = requireNodeSqlite();
  return options ? new DatabaseSync(file, options) : new DatabaseSync(file);
}

function installSchemaVersionFailureTriggers(file: string): void {
  const db = openFile(file);
  try {
    db.exec(`
      CREATE TRIGGER fail_schema_version_insert
      BEFORE INSERT ON player_one_meta
      WHEN NEW.key = 'schema_version'
      BEGIN
        SELECT RAISE(ABORT, 'simulated_migration_failure');
      END;
      CREATE TRIGGER fail_schema_version_update
      BEFORE UPDATE ON player_one_meta
      WHEN NEW.key = 'schema_version'
      BEGIN
        SELECT RAISE(ABORT, 'simulated_migration_failure');
      END;
    `);
  } finally {
    db.close();
  }
}

function dropSchemaVersionFailureTriggers(file: string): void {
  const db = openFile(file);
  try {
    db.exec(`
      DROP TRIGGER IF EXISTS fail_schema_version_insert;
      DROP TRIGGER IF EXISTS fail_schema_version_update;
    `);
  } finally {
    db.close();
  }
}

function captureOpenFailure(): unknown {
  try {
    getPlayerOneDb();
    return null;
  } catch (error) {
    return error;
  }
}

beforeEach(() => {
  env = captureEnv(["PLAYER_ONE_STATE_DIR"]);
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-db-migration-failure-"));
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setPlayerOneDbPathForTests(databaseFile());
});

afterEach(() => {
  setPlayerOneDbPathForTests(null);
  env?.restore();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("getPlayerOneDb when migration or open fails", () => {
  it("closes the connection, rethrows the same error to later callers, and avoids a second pre-migration copy", () => {
    const seeded = getPlayerOneDb();
    seeded.prepare("UPDATE player_one_meta SET value = ? WHERE key = 'schema_version'").run(String(BEHIND));
    // Drop one table that migratePlayerOneDb recreates before stamping
    // schema_version, so the failed run genuinely leaves a half-updated file.
    seeded.exec("DROP TABLE skill_note_writers;");
    closePlayerOneDb();
    installSchemaVersionFailureTriggers(databaseFile());

    const firstFailure = captureOpenFailure();
    expect(firstFailure).toBeInstanceOf(Error);
    expect((firstFailure as Error).message).toContain("simulated_migration_failure");

    const copiesAfterFirst = listPreMigrationCopies(backupsDir(), PLAYER_ONE_DB_FILENAME);
    expect(copiesAfterFirst).toHaveLength(1);

    // A later caller (such as gateway startup after a module-load caller
    // swallowed the first error) gets the exact same failure, never the
    // half-updated connection, and does not take a second copy in the same boot.
    const secondFailure = captureOpenFailure();
    expect(secondFailure).toBe(firstFailure);
    expect(listPreMigrationCopies(backupsDir(), PLAYER_ONE_DB_FILENAME)).toEqual(copiesAfterFirst);

    // Verify the failed open closed its handle and left the on-disk state
    // half-updated while the pre-migration copy still holds the pre-update shape.
    const onDisk = openFile(databaseFile(), { readOnly: true });
    try {
      expect(readStoredPlayerOneDbSchemaVersion(onDisk)).toBe(BEHIND);
      expect(
        onDisk.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'skill_note_writers'").get(),
      ).toBeDefined();
    } finally {
      onDisk.close();
    }

    const copied = openFile(copiesAfterFirst[0], { readOnly: true });
    try {
      expect(readStoredPlayerOneDbSchemaVersion(copied)).toBe(BEHIND);
      expect(
        copied.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'skill_note_writers'").get(),
      ).toBeUndefined();
    } finally {
      copied.close();
    }

    // Closing clears the latched failure so a fresh process after repair opens cleanly.
    closePlayerOneDb();
    dropSchemaVersionFailureTriggers(databaseFile());

    const recovered = getPlayerOneDb();
    expect(readStoredPlayerOneDbSchemaVersion(recovered)).toBe(PLAYER_ONE_DB_SCHEMA_VERSION);
  });

  it("remembers a migration failure even when the file is already at the current schema and no copy is due", () => {
    getPlayerOneDb();
    closePlayerOneDb();
    installSchemaVersionFailureTriggers(databaseFile());

    const firstFailure = captureOpenFailure();
    expect(firstFailure).toBeInstanceOf(Error);
    expect((firstFailure as Error).message).toContain("simulated_migration_failure");
    expect(fs.existsSync(backupsDir())).toBe(false);

    expect(captureOpenFailure()).toBe(firstFailure);

    closePlayerOneDb();
    dropSchemaVersionFailureTriggers(databaseFile());
    expect(readStoredPlayerOneDbSchemaVersion(getPlayerOneDb())).toBe(PLAYER_ONE_DB_SCHEMA_VERSION);
  });

  it("closes and remembers an open failure on a corrupt database file until closePlayerOneDb resets it", () => {
    fs.writeFileSync(databaseFile(), "not a sqlite database");

    const firstFailure = captureOpenFailure();
    expect(firstFailure).toBeInstanceOf(Error);
    expect(captureOpenFailure()).toBe(firstFailure);

    closePlayerOneDb();
    fs.rmSync(databaseFile(), { force: true });

    expect(readStoredPlayerOneDbSchemaVersion(getPlayerOneDb())).toBe(PLAYER_ONE_DB_SCHEMA_VERSION);
  });
});
