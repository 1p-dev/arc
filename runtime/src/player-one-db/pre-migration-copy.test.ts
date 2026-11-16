/**
 * What the boot cases in `gateway/server.pre-migration-copy.test.ts` cannot
 * reach: a database an older build left under its old names, a schema number
 * nobody can read, a file that records none, and which copies count as the
 * newest when the schema number gains a digit. Each goes through
 * `getPlayerOneDb`, the open every caller makes, on a real file.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LEGACY_META_TABLE } from "../canon/legacy-names.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { captureEnv } from "../test-utils/env.js";
import {
  closePlayerOneDb,
  getPlayerOneDb,
  LEGACY_DB_FILENAME,
  PLAYER_ONE_DB_FILENAME,
  setPlayerOneDbPathForTests,
} from "./database.js";
import {
  listPreMigrationCopies,
  PRE_MIGRATION_COPIES_KEPT,
  PRE_MIGRATION_COPY_DIRNAME,
  preMigrationCopyName,
} from "./pre-migration-copy.js";
import { PLAYER_ONE_DB_SCHEMA_VERSION, readStoredPlayerOneDbSchemaVersion } from "./schema.js";

let stateDir = "";
let env: ReturnType<typeof captureEnv> | undefined;

function backupsDir(): string {
  return path.join(stateDir, PRE_MIGRATION_COPY_DIRNAME);
}

function databaseFile(): string {
  return path.join(stateDir, PLAYER_ONE_DB_FILENAME);
}

function openFile(file: string) {
  return new (requireNodeSqlite().DatabaseSync)(file);
}

function copyNames(): string[] {
  return listPreMigrationCopies(backupsDir(), PLAYER_ONE_DB_FILENAME).map((file) => path.basename(file));
}

/** A database this build migrated, with `value` then written as its recorded schema: what another build leaves. */
function leaveSchemaRecordedAs(value: string): void {
  getPlayerOneDb().prepare("UPDATE player_one_meta SET value = ? WHERE key = 'schema_version'").run(value);
  closePlayerOneDb();
}

beforeEach(() => {
  env = captureEnv(["PLAYER_ONE_STATE_DIR"]);
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-db-pre-migration-copy-"));
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setPlayerOneDbPathForTests(databaseFile());
});

afterEach(() => {
  setPlayerOneDbPathForTests(null);
  env?.restore();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("the copy 1p.db's first open takes before it migrates", () => {
  it("copies a database an older build left as easy.db, with its old meta table as it was", () => {
    leaveSchemaRecordedAs("40");
    const shaped = openFile(databaseFile());
    shaped.exec(`ALTER TABLE player_one_meta RENAME TO ${LEGACY_META_TABLE};`);
    shaped.close();
    fs.renameSync(databaseFile(), path.join(stateDir, LEGACY_DB_FILENAME));

    const migrated = getPlayerOneDb();

    expect(readStoredPlayerOneDbSchemaVersion(migrated)).toBe(PLAYER_ONE_DB_SCHEMA_VERSION);
    const [copy] = listPreMigrationCopies(backupsDir(), PLAYER_ONE_DB_FILENAME);
    const copied = openFile(copy);
    try {
      expect(copied.prepare(`SELECT value FROM ${LEGACY_META_TABLE} WHERE key = 'schema_version'`).get()).toMatchObject(
        { value: "40" },
      );
      expect(
        copied.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'player_one_meta'").get(),
      ).toBeUndefined();
    } finally {
      copied.close();
    }
  });

  it("copies a database whose schema number cannot be read: the migration is about to write over it", () => {
    leaveSchemaRecordedAs("sixty");

    getPlayerOneDb();

    const [copy] = listPreMigrationCopies(backupsDir(), PLAYER_ONE_DB_FILENAME);
    const copied = openFile(copy);
    try {
      expect(copied.prepare("SELECT value FROM player_one_meta WHERE key = 'schema_version'").get()).toMatchObject({
        value: "sixty",
      });
    } finally {
      copied.close();
    }
  });

  it("takes none for a file that records no schema, and makes no folder for it", () => {
    openFile(databaseFile()).close();

    expect(readStoredPlayerOneDbSchemaVersion(getPlayerOneDb())).toBe(PLAYER_ONE_DB_SCHEMA_VERSION);

    expect(fs.existsSync(backupsDir())).toBe(false);
  });

  it("counts the newest by time, not by name, and removes only its own finished copies", () => {
    fs.mkdirSync(backupsDir(), { recursive: true });
    const at = (day: number) => new Date(Date.UTC(2026, 0, day, 8, 50, 53, 7));
    // Schema 100 sorts before schema 99 as text, and is the newer copy.
    const old = [
      preMigrationCopyName(PLAYER_ONE_DB_FILENAME, 98, at(1)),
      preMigrationCopyName(PLAYER_ONE_DB_FILENAME, 99, at(2)),
      preMigrationCopyName(PLAYER_ONE_DB_FILENAME, 100, at(3)),
    ];
    const notCopies = [
      `${preMigrationCopyName(PLAYER_ONE_DB_FILENAME, 99, at(1))}.partial`,
      `${PLAYER_ONE_DB_FILENAME}.pre-v99-notes`,
      preMigrationCopyName("journal.db", 2, at(1)),
      "player-one.2026-01-01.bak.json",
    ];
    // What opening a copy to look at it leaves beside it: they go with their copy.
    const sidecars = [`${old[0]}-wal`, `${old[0]}-shm`];
    for (const name of [...old, ...notCopies, ...sidecars]) {
      fs.writeFileSync(path.join(backupsDir(), name), name);
    }
    expect(copyNames()).toEqual(old);
    leaveSchemaRecordedAs(String(PLAYER_ONE_DB_SCHEMA_VERSION - 1));

    getPlayerOneDb();

    const kept = copyNames();
    expect(kept).toHaveLength(PRE_MIGRATION_COPIES_KEPT);
    expect(kept.slice(0, 2)).toEqual(old.slice(1));
    expect(kept[2]).toMatch(new RegExp(`^1p\\.db\\.pre-v${PLAYER_ONE_DB_SCHEMA_VERSION}-`, "u"));
    for (const name of notCopies) {
      expect(fs.existsSync(path.join(backupsDir(), name)), name).toBe(true);
    }
    for (const name of sidecars) {
      expect(fs.existsSync(path.join(backupsDir(), name)), name).toBe(false);
    }
  });

  it("removes a schema's later copies before any schema's first copy, and never the one just taken", () => {
    fs.mkdirSync(backupsDir(), { recursive: true });
    const at = (day: number) => new Date(Date.UTC(2026, 0, day, 8, 50, 53, 7));
    // Schema 98 failed on three starts, each start copied first, and its steps
    // commit one by one: only the first copy is sure to hold the database as
    // schema 97 left it. Schema 97's own copy is older than all of them.
    const old = [
      preMigrationCopyName(PLAYER_ONE_DB_FILENAME, 97, at(1)),
      preMigrationCopyName(PLAYER_ONE_DB_FILENAME, 98, at(2)),
      preMigrationCopyName(PLAYER_ONE_DB_FILENAME, 98, at(3)),
      preMigrationCopyName(PLAYER_ONE_DB_FILENAME, 98, at(4)),
    ];
    for (const name of old) {
      fs.writeFileSync(path.join(backupsDir(), name), name);
    }
    leaveSchemaRecordedAs(String(PLAYER_ONE_DB_SCHEMA_VERSION - 1));

    getPlayerOneDb();

    const kept = copyNames();
    expect(kept).toHaveLength(PRE_MIGRATION_COPIES_KEPT);
    // Both later copies for schema 98 went, though the copy for schema 97 is older than either.
    expect(kept.slice(0, 2)).toEqual([old[0], old[1]]);
    expect(kept[2]).toMatch(new RegExp(`^1p\\.db\\.pre-v${PLAYER_ONE_DB_SCHEMA_VERSION}-`, "u"));
  });
});
