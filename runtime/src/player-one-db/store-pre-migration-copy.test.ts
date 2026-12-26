/**
 * The copy each store takes before it migrates its own file (operator ruling
 * 2026-11-11): the journal, sessions, vault, phone lines, providers and routing
 * stores. 1p.db's own cases are `pre-migration-copy.test.ts` and
 * `gateway/server.pre-migration-copy.test.ts`; the copy is the same code.
 *
 * Every case goes through the store's real open on a real file in a state
 * directory: a file this build migrated and whose recorded schema was then set
 * one back, which is what an older build leaves. Nothing about the copy is
 * mocked. The copy is found where the open put it and read back, so a copy
 * taken after the migration fails here as "one behind" not holding. Only the
 * logger is replaced, to read what a copy and a failed copy say.
 *
 * A store that cannot take its copy does not migrate, and what happens next is
 * the store's own contract for a file it cannot open: the fail-open stores
 * carry on without it and say so once, the journal is unavailable, and the
 * vault's constructor throws.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scaleTestTimeout } from "../../test/helpers/timeout-scale.js";
import { providersStoreAvailable, setProvidersDbPathForTests } from "../agents/providers/store.js";
import { readUnavailableModelKeys, setRoutingDbPathForTests } from "../agents/routing/store.js";
import { sessionsDbReady, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { getJournalDb, setJournalDbPathForTests } from "../journal/database.js";
import type { SubsystemLogger } from "../logging/subsystem.js";
import { captureEnv } from "../test-utils/env.js";
import { VaultStore } from "../vault/store.js";
import { listPhoneLines, setPhoneLinesDbPathForTests } from "../voice/telephony/line-store.js";
import {
  listPreMigrationCopies,
  PRE_MIGRATION_COPIES_KEPT,
  PRE_MIGRATION_COPY_DATABASES,
  PRE_MIGRATION_COPY_DIRNAME,
  PRE_MIGRATION_COPY_EVENT,
  PreMigrationCopyError,
} from "./pre-migration-copy.js";
import {
  copyStoreBeforeMigration,
  readSettingsSchema,
  readUserVersionSchema,
  STORE_COPY_RETRY_AFTER_MS,
} from "./store-pre-migration-copy.js";

const { logged } = vi.hoisted(() => ({ logged: [] as string[] }));

vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../logging/subsystem.js")>();
  // The real logger, with what it is asked to say also kept for the test to read.
  const watched = (logger: SubsystemLogger): SubsystemLogger => {
    const keep = (level: "info" | "warn" | "error") => (message: string, meta?: Record<string, unknown>) => {
      logged.push(`${level} ${message}`);
      logger[level](message, meta);
    };
    return {
      ...logger,
      info: keep("info"),
      warn: keep("warn"),
      error: keep("error"),
      child: (name) => watched(logger.child(name)),
    };
  };
  return {
    ...original,
    createSubsystemLogger: (subsystem: string) => watched(original.createSubsystemLogger(subsystem)),
  };
});

/** How a file records the schema it is at: `PRAGMA user_version`, or the `schema_version` row of a table. */
type Recorded = { pragma: true } | { table: string; column: "value_json" | "value" };

interface StoreCase {
  label: string;
  /** The database's name, which the copy is named after. */
  file: string;
  recorded: Recorded;
  /** What a store does with a file it cannot open: say so once and carry on, or throw to its caller. */
  refusal: "logs" | "throws";
  /** The store's real first open on `file`, the way a caller meets it. Throws when the store refuses. */
  open(file: string): void;
  close(): void;
}

const CASES: StoreCase[] = [
  {
    label: "journal",
    file: "journal.db",
    recorded: { pragma: true },
    refusal: "throws",
    open: (file) => {
      setJournalDbPathForTests(file);
      getJournalDb();
    },
    close: () => setJournalDbPathForTests(null),
  },
  {
    label: "sessions",
    file: "sessions.db",
    recorded: { table: "sessions_meta", column: "value_json" },
    refusal: "logs",
    open: (file) => {
      setSessionsDbPathForTests(file);
      sessionsDbReady();
    },
    close: () => setSessionsDbPathForTests(null),
  },
  {
    label: "vault",
    file: "vault.db",
    recorded: { table: "vault_metadata", column: "value" },
    refusal: "throws",
    open: (file) => {
      new VaultStore({ dbPath: file }).close();
    },
    close: () => {},
  },
  {
    label: "phone lines",
    file: "phone-lines.db",
    recorded: { table: "phone_lines_settings", column: "value_json" },
    refusal: "logs",
    open: (file) => {
      setPhoneLinesDbPathForTests(file);
      listPhoneLines();
    },
    close: () => setPhoneLinesDbPathForTests(null),
  },
  {
    label: "providers",
    file: "providers.db",
    recorded: { table: "providers_settings", column: "value_json" },
    refusal: "logs",
    open: (file) => {
      setProvidersDbPathForTests(file);
      providersStoreAvailable();
    },
    close: () => setProvidersDbPathForTests(null),
  },
  {
    label: "routing",
    file: "routing.db",
    recorded: { table: "routing_settings", column: "value_json" },
    refusal: "logs",
    open: (file) => {
      setRoutingDbPathForTests(file);
      readUnavailableModelKeys();
    },
    close: () => setRoutingDbPathForTests(null),
  },
];

const TIMEOUT_MS = scaleTestTimeout(30_000);

let stateDir = "";
let env: ReturnType<typeof captureEnv> | undefined;

beforeEach(() => {
  logged.length = 0;
  env = captureEnv(["PLAYER_ONE_STATE_DIR"]);
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "store-pre-migration-copy-"));
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
});

afterEach(() => {
  vi.useRealTimers();
  for (const store of CASES) {
    store.close();
  }
  env?.restore();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

function backupsDir(): string {
  return path.join(stateDir, PRE_MIGRATION_COPY_DIRNAME);
}

function databaseFile(store: StoreCase): string {
  return path.join(stateDir, store.file);
}

function copies(store: StoreCase): string[] {
  return listPreMigrationCopies(backupsDir(), store.file);
}

function withReadOnly<T>(file: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

/** The schema number a file records, read without the store's opener, so nothing migrates. */
function recordedSchema(store: StoreCase, file: string): number | null {
  return withReadOnly(file, (db) => {
    if ("pragma" in store.recorded) {
      return Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
    }
    const { table, column } = store.recorded;
    const row = db.prepare(`SELECT ${column} AS recorded FROM ${table} WHERE key = 'schema_version'`).get() as
      | { recorded: unknown }
      | undefined;
    return row ? Number(JSON.parse(String(row.recorded))) : null;
  });
}

function setRecordedSchema(store: StoreCase, file: string, version: number): void {
  const db = new DatabaseSync(file);
  try {
    if ("pragma" in store.recorded) {
      db.exec(`PRAGMA user_version = ${version}`);
      return;
    }
    const { table, column } = store.recorded;
    db.prepare(`UPDATE ${table} SET ${column} = ? WHERE key = 'schema_version'`).run(
      column === "value" ? String(version) : JSON.stringify(version),
    );
  } finally {
    db.close();
  }
}

/** Every row of every table, as text: two files that hold the same data give the same string. */
function dump(file: string): string {
  return withReadOnly(file, (db) => {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as Array<{ name: string }>;
    return JSON.stringify(
      tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]),
      (_key, value: unknown) =>
        typeof value === "bigint"
          ? value.toString()
          : value instanceof Uint8Array
            ? Buffer.from(value).toString("hex")
            : value,
    );
  });
}

function sha256(file: string): string {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/**
 * Opens the store once, so its file is as this build migrates it, then sets the
 * recorded schema one back: the state an older build leaves. Returns the schema
 * number this build migrates to. A file that is there already (a later round)
 * is current and takes no copy on this open.
 */
function leaveSchemaBehind(store: StoreCase): number {
  store.open(databaseFile(store));
  store.close();
  const current = recordedSchema(store, databaseFile(store));
  expect(current, `${store.label} records a schema`).toBeGreaterThan(1);
  setRecordedSchema(store, databaseFile(store), (current as number) - 1);
  expect(recordedSchema(store, databaseFile(store))).toBe((current as number) - 1);
  return current as number;
}

function attempt(run: () => void): { error?: unknown } {
  try {
    run();
    return {};
  } catch (error) {
    return { error };
  }
}

/** The copy's own error, under whatever a store wrapped it in. */
function copyErrorIn(error: unknown): unknown {
  let found = error;
  while (found instanceof Error && !(found instanceof PreMigrationCopyError) && found.cause !== undefined) {
    found = found.cause;
  }
  return found;
}

describe.each(CASES)("the $label store copies its file before it migrates", (store) => {
  it(
    "takes exactly one copy, of the file as it was before the migration",
    () => {
      const current = leaveSchemaBehind(store);
      const before = dump(databaseFile(store));
      logged.length = 0;

      store.open(databaseFile(store));
      store.close();

      const taken = copies(store);
      expect(taken).toHaveLength(1);
      expect(path.basename(taken[0])).toMatch(
        new RegExp(
          `^${store.file.replace(/\./gu, "\\.")}\\.pre-v${current}-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z$`,
          "u",
        ),
      );
      // Nothing but the copy: no unfinished file, no write-ahead log left by checking it.
      // Asked before this test opens the copy, which leaves a log of its own.
      expect(fs.readdirSync(backupsDir())).toEqual([path.basename(taken[0])]);
      expect(recordedSchema(store, taken[0])).toBe(current - 1);
      expect(recordedSchema(store, databaseFile(store))).toBe(current);
      expect(dump(taken[0])).toBe(before);
      if (process.platform !== "win32") {
        expect(fs.statSync(taken[0]).mode & 0o777).toBe(0o600);
      }
      // The line says how long the open stood still: a lazy store copies while the gateway serves.
      const lines = logged.filter((line) => line.includes(`evt=${PRE_MIGRATION_COPY_EVENT} `));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(
        new RegExp(`db=${store.file.replace(/\./gu, "\\.")} from=${current - 1} to=${current} .* ms=\\d+ `, "u"),
      );
    },
    TIMEOUT_MS,
  );

  it(
    "takes none for a new file",
    () => {
      expect(fs.existsSync(databaseFile(store))).toBe(false);

      store.open(databaseFile(store));
      store.close();

      expect(recordedSchema(store, databaseFile(store))).toBeGreaterThan(1);
      expect(copies(store)).toEqual([]);
      expect(fs.existsSync(backupsDir())).toBe(false);
    },
    TIMEOUT_MS,
  );

  it(
    "takes none when there is nothing to migrate",
    () => {
      store.open(databaseFile(store));
      store.close();
      const current = recordedSchema(store, databaseFile(store));

      store.open(databaseFile(store));
      store.close();

      expect(recordedSchema(store, databaseFile(store))).toBe(current);
      expect(copies(store)).toEqual([]);
      expect(fs.existsSync(backupsDir())).toBe(false);
    },
    TIMEOUT_MS,
  );

  it(
    "keeps three copies, and of a migration copied on every start the first copy stays",
    () => {
      const taken: string[] = [];
      for (let round = 0; round < PRE_MIGRATION_COPIES_KEPT + 1; round++) {
        leaveSchemaBehind(store);
        store.open(databaseFile(store));
        store.close();
        const newest = copies(store).at(-1);
        expect(newest, `start ${round + 1} took a copy`).toBeDefined();
        expect(taken).not.toContain(newest);
        taken.push(newest as string);
        expect(copies(store)).toHaveLength(Math.min(round + 1, PRE_MIGRATION_COPIES_KEPT));
      }

      // Four starts migrated to the same schema, which is what a migration that
      // fails on every start does. The first copy is the only one sure to hold
      // the database untouched, so the fourth start removes the second.
      expect(copies(store)).toEqual([taken[0], taken[2], taken[3]]);
      expect(fs.existsSync(taken[1])).toBe(false);
    },
    scaleTestTimeout(60_000),
  );

  it(
    "does not migrate when the copy cannot be made, does not retry at once, and goes on when it can",
    () => {
      // Only the date: the snapshot's worker and the sqlite calls run on real time.
      vi.useFakeTimers({ toFake: ["Date"] });
      const current = leaveSchemaBehind(store);
      // The backups folder cannot be made: a file has its name.
      fs.writeFileSync(backupsDir(), "not a folder");
      const before = sha256(databaseFile(store));
      logged.length = 0;

      const refused = attempt(() => store.open(databaseFile(store)));
      store.close();

      expect(sha256(databaseFile(store))).toBe(before);
      expect(recordedSchema(store, databaseFile(store))).toBe(current - 1);
      const said = logged.filter((line) => line.includes("was not migrated to schema"));
      if (store.refusal === "throws") {
        expect(refused.error).toBeDefined();
        expect(copyErrorIn(refused.error)).toBeInstanceOf(PreMigrationCopyError);
      } else {
        // The store carries on as it does for a file it cannot open, and says so once.
        expect(refused.error).toBeUndefined();
        expect(said).toHaveLength(1);
        expect(said[0]).toContain(`${store.file} was not migrated to schema ${current}`);
      }

      // The journal and the vault open again on every call, and a failed copy
      // can be a long one: with the copy possible again, the next open within
      // the wait still refuses, and takes no copy.
      fs.rmSync(backupsDir(), { force: true });
      const again = attempt(() => store.open(databaseFile(store)));
      store.close();
      expect(again.error === undefined).toBe(store.refusal === "logs");
      expect(copies(store)).toEqual([]);
      expect(recordedSchema(store, databaseFile(store))).toBe(current - 1);

      // After the wait, the open copies and migrates.
      vi.setSystemTime(Date.now() + STORE_COPY_RETRY_AFTER_MS + 1);
      store.open(databaseFile(store));
      store.close();
      expect(copies(store)).toHaveLength(1);
      expect(recordedSchema(store, databaseFile(store))).toBe(current);
    },
    TIMEOUT_MS,
  );
});

it("names every store that takes a copy, and 1p.db, as a database whose part file may be left", () => {
  expect([...PRE_MIGRATION_COPY_DATABASES].toSorted()).toEqual(["1p.db", ...CASES.map(({ file }) => file)].toSorted());
});

describe("how a store file records its schema", () => {
  function memory(): DatabaseSync {
    return new DatabaseSync(":memory:");
  }

  it("reads PRAGMA user_version, and takes zero as a file nothing has stamped", () => {
    const db = memory();
    expect(readUserVersionSchema(db)).toBeNull();
    db.exec("PRAGMA user_version = 3");
    expect(readUserVersionSchema(db)).toBe(3);
    db.close();
  });

  it("reads the schema_version row of a settings table as a number, JSON or plain text", () => {
    const db = memory();
    db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL)");
    db.exec("CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.exec("INSERT INTO settings VALUES ('schema_version', '6')");
    db.exec("INSERT INTO metadata VALUES ('schema_version', '8')");
    expect(readSettingsSchema("settings", "value_json")(db)).toBe(6);
    expect(readSettingsSchema("metadata", "value")(db)).toBe(8);
    db.close();
  });

  it("reads no table as a new file, a table with no row as schema 0, and a row nobody can read as NaN", () => {
    const db = memory();
    const read = readSettingsSchema("settings", "value_json");
    expect(read(db)).toBeNull();
    db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL)");
    expect(read(db)).toBe(0);
    db.exec("INSERT INTO settings VALUES ('schema_version', 'not json')");
    expect(read(db)).toBeNaN();
    db.close();
  });

  it("never copies an in-memory database", () => {
    const db = memory();
    db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL)");
    db.exec("INSERT INTO settings VALUES ('schema_version', '1')");
    copyStoreBeforeMigration({
      db,
      file: ":memory:",
      codeVersion: 2,
      readStoredVersion: readSettingsSchema("settings", "value_json"),
    });
    expect(fs.existsSync(backupsDir())).toBe(false);
    db.close();
  });
});
