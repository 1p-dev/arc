/**
 * 1p.db is copied before its schema is migrated (operator ruling 2026-11-11: no
 * release is rolled back, so a migration that goes wrong is recovered from a
 * copy).
 *
 * Every case boots the real gateway through the harness the other suites use,
 * on a database file in the state directory: one this build migrated and whose
 * recorded schema was then set one back, which is what an older build leaves.
 * Nothing is mocked. The copy is found where the open put it, opened, and asked
 * for its schema number, so a copy taken after the migration fails here as
 * "one behind" not holding.
 *
 * The harness cannot show WHEN a real start first opens 1p.db: under vitest the
 * store is in memory while modules load. On a real start that open is at module
 * load, which is why the copy is taken inside the open and not by a step of the
 * boot (`player-one-db/pre-migration-copy.ts`).
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { scaleTestTimeout } from "../../test/helpers/timeout-scale.js";
import { resolveCensusPathOwner } from "../backup/census.js";
import { AgentProtectedPathError, createAgentProtectedPathPolicy } from "../infra/agent-protected-path.js";
import {
  closePlayerOneDb,
  getPlayerOneDb,
  PLAYER_ONE_DB_FILENAME,
  setPlayerOneDbPathForTests,
} from "../player-one-db/database.js";
import {
  listPreMigrationCopies,
  PRE_MIGRATION_COPIES_KEPT,
  PRE_MIGRATION_COPY_DIRNAME,
  PreMigrationCopyError,
} from "../player-one-db/pre-migration-copy.js";
import { PLAYER_ONE_DB_SCHEMA_VERSION, readStoredPlayerOneDbSchemaVersion } from "../player-one-db/schema.js";
import { getFreePort, installGatewayTestHooks, startGatewayServer } from "./test-helpers.js";

installGatewayTestHooks();

const BEHIND = PLAYER_ONE_DB_SCHEMA_VERSION - 1;
const BOOT_TIMEOUT_MS = scaleTestTimeout(120_000);

function stateDir(): string {
  const dir = process.env.PLAYER_ONE_STATE_DIR;
  if (!dir) {
    throw new Error("the gateway harness set no state directory");
  }
  return dir;
}

function databaseFile(): string {
  return path.join(stateDir(), PLAYER_ONE_DB_FILENAME);
}

function backupsDir(): string {
  return path.join(stateDir(), PRE_MIGRATION_COPY_DIRNAME);
}

function copies(): string[] {
  return listPreMigrationCopies(backupsDir(), PLAYER_ONE_DB_FILENAME);
}

/** The schema number a database file records, read without the runtime's opener, so nothing migrates. */
function recordedSchema(file: string): number | null {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return readStoredPlayerOneDbSchemaVersion(db);
  } finally {
    db.close();
  }
}

/** Point the runtime at a database file in the state directory, as a host has it. */
function useDatabaseFile(): void {
  fs.mkdirSync(stateDir(), { recursive: true });
  setPlayerOneDbPathForTests(databaseFile());
}

/** Set the recorded schema one back on the file this build has migrated: the state an older build leaves. */
function setSchemaBehind(): void {
  getPlayerOneDb().prepare("UPDATE player_one_meta SET value = ? WHERE key = 'schema_version'").run(String(BEHIND));
  closePlayerOneDb();
  expect(recordedSchema(databaseFile())).toBe(BEHIND);
}

async function boot(): Promise<void> {
  const server = await startGatewayServer(await getFreePort());
  await server.close();
  // The next boot is a new process on a real host: it opens the file again.
  closePlayerOneDb();
}

function sha256(file: string): string {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

afterEach(() => {
  setPlayerOneDbPathForTests(null);
});

describe("a boot that migrates 1p.db copies it first", () => {
  it(
    "takes exactly one copy, of the database as it was before the migration",
    async () => {
      useDatabaseFile();
      setSchemaBehind();

      await boot();

      const taken = copies();
      expect(taken).toHaveLength(1);
      expect(path.basename(taken[0])).toMatch(
        new RegExp(
          `^1p\\.db\\.pre-v${PLAYER_ONE_DB_SCHEMA_VERSION}-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z$`,
          "u",
        ),
      );
      // Nothing but the copy: no unfinished file, no write-ahead log left by checking it.
      // Asked before this test opens the copy, which leaves a log of its own.
      expect(fs.readdirSync(backupsDir())).toEqual([path.basename(taken[0])]);
      expect(recordedSchema(taken[0])).toBe(BEHIND);
      expect(recordedSchema(databaseFile())).toBe(PLAYER_ONE_DB_SCHEMA_VERSION);
      if (process.platform !== "win32") {
        expect(fs.statSync(taken[0]).mode & 0o777).toBe(0o600);
      }
    },
    BOOT_TIMEOUT_MS,
  );

  it(
    "takes none when there is nothing to migrate",
    async () => {
      useDatabaseFile();
      getPlayerOneDb();
      closePlayerOneDb();
      expect(recordedSchema(databaseFile())).toBe(PLAYER_ONE_DB_SCHEMA_VERSION);

      await boot();

      expect(copies()).toEqual([]);
      expect(fs.existsSync(backupsDir())).toBe(false);
    },
    BOOT_TIMEOUT_MS,
  );

  it(
    "takes none for a new database",
    async () => {
      useDatabaseFile();
      expect(fs.existsSync(databaseFile())).toBe(false);

      await boot();

      expect(recordedSchema(databaseFile())).toBe(PLAYER_ONE_DB_SCHEMA_VERSION);
      expect(copies()).toEqual([]);
    },
    BOOT_TIMEOUT_MS,
  );

  it(
    "keeps three copies, and of a migration copied on every start the first copy stays",
    async () => {
      useDatabaseFile();
      const taken: string[] = [];
      for (let round = 0; round < PRE_MIGRATION_COPIES_KEPT + 1; round++) {
        setSchemaBehind();
        await boot();
        const newest = copies().at(-1);
        expect(newest, `boot ${round + 1} took a copy`).toBeDefined();
        expect(taken).not.toContain(newest);
        taken.push(newest as string);
        expect(copies()).toHaveLength(Math.min(round + 1, PRE_MIGRATION_COPIES_KEPT));
      }

      // Four starts migrated to the same schema, which is what a migration that
      // fails on every start does. The first copy is the only one sure to hold
      // the database untouched, so the fourth start removes the second.
      expect(copies()).toEqual([taken[0], taken[2], taken[3]]);
      expect(fs.existsSync(taken[1])).toBe(false);
    },
    scaleTestTimeout(300_000),
  );

  it(
    "stops the boot when the copy cannot be made, and leaves the database as it was",
    async () => {
      useDatabaseFile();
      setSchemaBehind();
      // The backups folder cannot be made: a file has its name.
      fs.writeFileSync(backupsDir(), "not a folder");
      const before = sha256(databaseFile());

      const failure = await startGatewayServer(await getFreePort()).then(
        async (server) => {
          await server.close();
          return null;
        },
        (error: unknown) => error,
      );

      expect(failure).toBeInstanceOf(PreMigrationCopyError);
      // The store stays closed for the process: a later caller gets the same
      // error, never a connection the migration ran on without a copy.
      expect(() => getPlayerOneDb()).toThrow(failure as PreMigrationCopyError);
      closePlayerOneDb();
      const message = (failure as PreMigrationCopyError).message;
      expect(message).toContain(databaseFile());
      expect(message).toContain(backupsDir());
      expect(message).toMatch(/EEXIST|ENOTDIR/u);
      expect(recordedSchema(databaseFile())).toBe(BEHIND);
      expect(sha256(databaseFile())).toBe(before);
    },
    BOOT_TIMEOUT_MS,
  );

  it(
    "stops the boot when the migration fails after an earlier caller swallowed the error",
    async () => {
      useDatabaseFile();
      setSchemaBehind();
      const db = new DatabaseSync(databaseFile());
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

      // Simulate a module-load caller swallowing the first failed open before
      // startOwnedGatewayServer calls getPlayerOneDb().
      let firstFailure: unknown;
      try {
        getPlayerOneDb();
      } catch (error) {
        firstFailure = error;
      }
      expect(firstFailure).toBeInstanceOf(Error);
      expect((firstFailure as Error).message).toContain("simulated_migration_failure");
      expect(copies()).toHaveLength(1);

      const bootFailure = await startGatewayServer(await getFreePort()).then(
        async (server) => {
          await server.close();
          return null;
        },
        (error: unknown) => error,
      );

      expect(bootFailure).toBe(firstFailure);
      expect(copies()).toHaveLength(1);
      expect(recordedSchema(databaseFile())).toBe(BEHIND);
      closePlayerOneDb();
    },
    BOOT_TIMEOUT_MS,
  );

  it(
    "puts the copy where no agent's file tool reaches it and a full backup leaves it",
    async () => {
      useDatabaseFile();
      setSchemaBehind();
      await boot();
      const [copy] = copies();

      const policy = createAgentProtectedPathPolicy();
      for (const operation of ["read", "copy", "write", "delete"] as const) {
        await expect(policy.assertPath({ path: copy, operation }), operation).rejects.toBeInstanceOf(
          AgentProtectedPathError,
        );
      }
      const relative = path.relative(stateDir(), copy).split(path.sep).join("/");
      expect(resolveCensusPathOwner([{ root: "state", path: relative }])?.owner).toBe("leave");
    },
    BOOT_TIMEOUT_MS,
  );
});
