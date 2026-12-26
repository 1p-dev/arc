/**
 * Which files the gateway's background job removes from `config-backups`, and
 * which it never does. Real files in a real state directory; only the wait
 * between the two looks runs on a fake clock, and the logger is read. That a
 * gateway's boot starts the job is `gateway/server.pre-migration-part-files.test.ts`.
 */

import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureEnv } from "../test-utils/env.js";
import {
  copyDatabaseBeforeMigration,
  listPreMigrationCopies,
  PRE_MIGRATION_COPY_DATABASES,
  PRE_MIGRATION_COPY_DIRNAME,
  preMigrationCopyName,
} from "./pre-migration-copy.js";
import { PART_FILE_UNCHANGED_MS, removeLeftoverPartFiles } from "./pre-migration-part-files.js";
import { SQLITE_SNAPSHOT_SYNC_TIMEOUT_MS } from "./sqlite-snapshot.js";

const { logged } = vi.hoisted(() => ({ logged: [] as string[] }));

vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...original,
    createSubsystemLogger: (subsystem: string) => ({
      ...original.createSubsystemLogger(subsystem),
      info: (message: string) => void logged.push(`info ${message}`),
      warn: (message: string) => void logged.push(`warn ${message}`),
    }),
  };
});

const PART = "1p.db.pre-migration.partial";

let stateDir = "";
let backupsDir = "";
let env: ReturnType<typeof captureEnv> | undefined;
let gateway = new AbortController();

beforeEach(() => {
  logged.length = 0;
  gateway = new AbortController();
  env = captureEnv(["PLAYER_ONE_STATE_DIR"]);
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "pre-migration-part-files-"));
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  backupsDir = path.join(stateDir, PRE_MIGRATION_COPY_DIRNAME);
  fs.mkdirSync(backupsDir);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  gateway.abort();
  vi.restoreAllMocks();
  vi.useRealTimers();
  env?.restore();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

function put(name: string, content = name): void {
  fs.writeFileSync(path.join(backupsDir, name), content);
}

function names(): string[] {
  return fs.readdirSync(backupsDir).toSorted();
}

/** Starts the job as the gateway does. A stop by the test's end is not a failure. */
function start(): Promise<void> {
  const job = removeLeftoverPartFiles(gateway.signal);
  job.catch(() => undefined);
  return job;
}

async function untilNextLook(): Promise<void> {
  await vi.advanceTimersByTimeAsync(PART_FILE_UNCHANGED_MS);
}

describe("a part file an interrupted copy left", () => {
  it("goes for every database, with no copy due, and says how much was freed", async () => {
    for (const database of PRE_MIGRATION_COPY_DATABASES) {
      put(`${database}.pre-migration.partial`, "0123456789");
    }

    const job = start();
    await untilNextLook();
    await job;

    expect(names()).toEqual([]);
    expect(logged).toHaveLength(PRE_MIGRATION_COPY_DATABASES.length);
    expect(logged[0]).toBe(`info evt=db-pre-migration-part-removed path=${path.join(backupsDir, PART)} bytes=10`);
  });

  it("takes the -wal, -shm and -journal beside it along, and goes for one of those left alone", async () => {
    for (const name of [PART, `${PART}-wal`, `${PART}-shm`, `${PART}-journal`]) {
      put(name);
    }
    put("vault.db.pre-migration.partial-journal");

    const job = start();
    await untilNextLook();
    await job;

    expect(names()).toEqual([]);
  });

  it("leaves every finished copy and every other file as it was, byte for byte", async () => {
    const kept = [
      ...PRE_MIGRATION_COPY_DATABASES.map((name) => preMigrationCopyName(name, 60, new Date(0))),
      `${preMigrationCopyName("1p.db", 60, new Date(0))}-wal`,
      `${preMigrationCopyName("1p.db", 60, new Date(0))}.partial`,
      `${PART}.kept`,
      "history.db.pre-migration.partial",
      "player-one.2026-01-01.bak.json",
    ].toSorted();
    for (const name of [...kept, PART]) {
      put(name);
    }

    const job = start();
    await untilNextLook();
    await job;

    expect(names()).toEqual(kept);
    for (const name of kept) {
      expect(fs.readFileSync(path.join(backupsDir, name), "utf8"), name).toBe(name);
    }
  });
});

describe("a part file that may belong to a copy under way", () => {
  it("stays for longer than a copy may take", async () => {
    expect(PART_FILE_UNCHANGED_MS).toBeGreaterThan(SQLITE_SNAPSHOT_SYNC_TIMEOUT_MS);
    put(PART);

    const job = start();
    await vi.advanceTimersByTimeAsync(PART_FILE_UNCHANGED_MS - 1);
    expect(names()).toEqual([PART]);

    await vi.advanceTimersByTimeAsync(1);
    await job;
    expect(names()).toEqual([]);
  });

  it("stays while it changes, and goes at the look that finds it unchanged", async () => {
    put(PART);

    const job = start();
    fs.appendFileSync(path.join(backupsDir, PART), "more");
    await untilNextLook();
    expect(names()).toEqual([PART]);
    // Written to again at the same size: only its time differs.
    fs.utimesSync(path.join(backupsDir, PART), new Date(0), new Date(0));
    await untilNextLook();
    expect(names()).toEqual([PART]);

    await untilNextLook();
    await job;
    expect(names()).toEqual([]);
  });

  it("stays when it is a new file under the same name, with the same size", async () => {
    put(PART);

    void start();
    put("other", PART);
    fs.renameSync(path.join(backupsDir, "other"), path.join(backupsDir, PART));
    await untilNextLook();

    expect(names()).toEqual([PART]);
  });

  it("leaves the finished copy of a copy that replaced it", async () => {
    put(PART);
    const databasePath = path.join(stateDir, "1p.db");
    const db = new DatabaseSync(databasePath);
    db.exec("CREATE TABLE kept (value TEXT); INSERT INTO kept VALUES ('here')");
    db.close();

    const job = start();
    copyDatabaseBeforeMigration({ databasePath, backupsDir, storedVersion: 59, codeVersion: 60 });
    const [copy] = listPreMigrationCopies(backupsDir, "1p.db");
    const before = fs.readFileSync(copy);
    await untilNextLook();
    await job;

    expect(names()).toEqual([path.basename(copy)]);
    expect(fs.readFileSync(copy).equals(before)).toBe(true);
  });
});

describe("what the job never does", () => {
  it("removes no folder and no link with that name, nor what the link points to", async () => {
    fs.mkdirSync(path.join(backupsDir, PART));
    put("target");
    fs.symlinkSync(path.join(backupsDir, "target"), path.join(backupsDir, "vault.db.pre-migration.partial"));

    const job = start();
    await untilNextLook();
    await job;

    expect(names()).toEqual([PART, "target", "vault.db.pre-migration.partial"].toSorted());
  });

  it("removes nothing through a backups folder that is a link", async () => {
    const elsewhere = path.join(stateDir, "elsewhere");
    fs.renameSync(backupsDir, elsewhere);
    fs.symlinkSync(elsewhere, backupsDir);
    put(PART);

    const job = start();
    await untilNextLook();
    await job;

    expect(names()).toEqual([PART]);
  });

  it("fails for a file that cannot be deleted: one warning, and the other databases' files go", async () => {
    put(PART);
    put("vault.db.pre-migration.partial");
    const unlink = fs.unlinkSync;
    vi.spyOn(fs, "unlinkSync").mockImplementation((file) => {
      if (file === path.join(backupsDir, PART)) {
        throw new Error("EPERM: operation not permitted");
      }
      unlink(file);
    });

    const job = start();
    await untilNextLook();
    await expect(job).resolves.toBeUndefined();

    expect(names()).toEqual([PART]);
    expect(logged.filter((line) => line.startsWith("warn "))).toEqual([
      `warn evt=db-pre-migration-part-not-removed path=${path.join(backupsDir, PART)}: Error: EPERM: operation not permitted`,
    ]);
  });

  it("goes on after the gateway closes", async () => {
    put(PART);

    const job = start();
    gateway.abort();
    await expect(job).rejects.toThrow("aborted");
    await untilNextLook();

    expect(names()).toEqual([PART]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
