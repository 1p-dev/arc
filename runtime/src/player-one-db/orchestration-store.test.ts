/**
 * The orchestration store's connection: one handle per process, at the path
 * the state-dir canon resolves, opened in WAL with a busy timeout, and a test
 * lifecycle that routes 1p.db beside it.
 *
 * Characterisation for the chunk 02 move. Every case here is something a
 * consumer of `getDb()` relies on without saying so: that two callers share
 * one connection (the WAL write convoy of 2026-06-23 was exactly two callers
 * NOT sharing one), that the file lands under `<stateDir>/jobs` and nowhere
 * else (the 2026-06-14 homedir incident), and that the pragmas are the ones
 * the contention plan settled on.
 */
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getPlayerOneDb, resolvePlayerOneDbPath } from "./database.js";
import {
  checkpointOrchestrationWal,
  closeOrchestrationDb,
  flowScratchpadDir,
  getOrchestrationDb,
  orchestrationDataDir,
  resolveOrchestrationDbPath,
  setOrchestrationDbPathForTests,
  sqlParams,
} from "./orchestration-store.js";

let dir: string;
let dbFile: string;
const savedStateDir = process.env.PLAYER_ONE_STATE_DIR;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "player-one-orchestration-store-"));
  dbFile = join(dir, "orchestration.db");
  setOrchestrationDbPathForTests(dbFile);
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  rmSync(dir, { recursive: true, force: true });
});

function insertJob(id: string): void {
  getOrchestrationDb()
    .prepare(
      `INSERT INTO jobs (id, title, description, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(id, "t", "d", "2026-08-28T00:00:00.000Z", "2026-08-28T00:00:00.000Z");
}

function jobCount(): number {
  const row = getOrchestrationDb().prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number };
  return row.n;
}

describe("orchestration store: where the file is", () => {
  it("resolves under the state dir's jobs directory, from the canon and nowhere else", () => {
    setOrchestrationDbPathForTests(null);
    const stateDir = join(dir, "state");
    process.env.PLAYER_ONE_STATE_DIR = stateDir;

    const expected = join(stateDir, "jobs", "orchestration.db");
    expect(resolveOrchestrationDbPath()).toBe(expected);
    // An explicit state dir is honoured verbatim: the container preflight
    // passes one in before any environment is set.
    expect(resolveOrchestrationDbPath({ stateDir: "/elsewhere" })).toBe(join("/elsewhere", "jobs", "orchestration.db"));

    expect(existsSync(expected)).toBe(false);
    getOrchestrationDb();
    // The jobs directory is created on the way; the file lands exactly there.
    expect(existsSync(expected)).toBe(true);
    expect(existsSync(join(dir, "orchestration.db"))).toBe(false);
  });

  it("derives the data and scratchpad directories from the store's own directory", () => {
    expect(orchestrationDataDir()).toBe(dirname(dbFile));
    expect(flowScratchpadDir()).toBe(join(dirname(dbFile), "flowdown-scratchpads"));
  });
});

describe("orchestration store: one connection", () => {
  it("hands every caller the same connection, and a fresh one only after close", () => {
    const first = getOrchestrationDb();
    expect(getOrchestrationDb()).toBe(first);

    insertJob("job-1");
    closeOrchestrationDb();

    const second = getOrchestrationDb();
    // Compared by identity without handing a closed handle to expect(), whose
    // failure formatting would touch it and throw "database is not open".
    expect(Object.is(second, first)).toBe(false);
    // The old handle is really closed, not merely forgotten.
    expect(() => first.prepare("SELECT 1")).toThrow();
    // And the data went to the file, not to the handle.
    expect(jobCount()).toBe(1);
  });

  it("closes the old connection and opens the new file when the path changes", () => {
    const first = getOrchestrationDb();
    insertJob("job-1");

    const other = join(dir, "other.db");
    setOrchestrationDbPathForTests(other);
    const second = getOrchestrationDb();

    expect(Object.is(second, first)).toBe(false);
    expect(() => first.prepare("SELECT 1")).toThrow();
    expect(existsSync(other)).toBe(true);
    expect(jobCount()).toBe(0);
  });

  it("opens in WAL with a five second busy timeout and synchronous NORMAL", () => {
    const db = getOrchestrationDb();
    expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(db.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
    expect(db.prepare("PRAGMA synchronous").get()).toEqual({ synchronous: 1 });
  });

  it("truncates the WAL file back to nothing on checkpoint", () => {
    for (let i = 0; i < 200; i += 1) {
      insertJob(`job-${i}`);
    }
    const wal = `${dbFile}-wal`;
    expect(existsSync(wal)).toBe(true);
    expect(statSync(wal).size).toBeGreaterThan(0);

    checkpointOrchestrationWal();

    // A passive checkpoint leaves the file at its high-water mark; TRUNCATE
    // is the mode that shrinks it, and it only works because nothing else
    // holds a read lock: the single connection is what makes this reliable.
    expect(statSync(wal).size).toBe(0);
    expect(jobCount()).toBe(200);
  });
});

describe("orchestration store: helpers", () => {
  it("coerces undefined to null for node:sqlite and passes everything else through", () => {
    expect(sqlParams(undefined, 0, "", null, "x", 7)).toEqual([null, 0, "", null, "x", 7]);
    expect(sqlParams()).toEqual([]);
  });
});

describe("orchestration store: the vitest lifecycle also routes 1p.db", () => {
  it("places 1p.db beside the store, in memory for a memory store, and back to memory on reset", () => {
    expect(resolvePlayerOneDbPath()).toBe(`${dbFile}.1p.db`);

    setOrchestrationDbPathForTests(":memory:");
    expect(resolvePlayerOneDbPath()).toBe(":memory:");

    setOrchestrationDbPathForTests(null);
    expect(resolvePlayerOneDbPath()).toBe(":memory:");
  });

  it("closes 1p.db together with the store", () => {
    const playerOneBefore = getPlayerOneDb();
    getOrchestrationDb();
    closeOrchestrationDb();
    expect(() => playerOneBefore.prepare("SELECT 1")).toThrow();
    expect(Object.is(getPlayerOneDb(), playerOneBefore)).toBe(false);
  });
});
