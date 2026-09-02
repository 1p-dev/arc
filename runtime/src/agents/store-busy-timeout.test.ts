import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeProvidersStore,
  countProviders,
  setProvidersDbPathForTests,
  upsertProvider,
} from "./providers/store.js";
import {
  closeRoutingStore,
  readRoutingTable,
  setRoutingDbPathForTests,
  writeRoutingTable,
} from "./routing/store.js";

// #563. Both stores set journal_mode and neither set busy_timeout, so SQLite
// did not wait for a lock: a write held by another connection made the next
// statement throw SQLITE_BUSY at once. Every statement in migrate() is a write
// -- CREATE TABLE IF NOT EXISTS, the ALTER TABLE in addColumnIfMissing, the
// version bump -- so a concurrent writer during a first open became a thrown
// migration, the fail-open catch, and an instance serving from fallbacks. That
// is the most plausible way anyone would ever meet #558: not a corrupt file or
// a dead disk, but two processes touching one store at the same moment.
//
// The lock is held from a SEPARATE PROCESS on purpose, and it is the only way
// this can be tested honestly. The store's open is synchronous, so a second
// connection in this process could never release its lock while this thread sat
// inside the open waiting for it -- the test would deadlock and prove the
// opposite of what it claims.

const HOLD_MS = 1_500;

/** The child: take a real write lock, say so, hold it, release it. */
function lockScript(file: string, marker: string, holdMs: number): string {
  return `
    const { DatabaseSync } = require("node:sqlite");
    const fs = require("node:fs");
    const db = new DatabaseSync(${JSON.stringify(file)});
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("CREATE TABLE IF NOT EXISTS lock_probe (k TEXT PRIMARY KEY);");
    db.exec("BEGIN IMMEDIATE;");
    db.exec("INSERT OR REPLACE INTO lock_probe (k) VALUES ('held');");
    fs.writeFileSync(${JSON.stringify(marker)}, "held");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${holdMs});
    db.exec("COMMIT;");
    db.close();
  `;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Run `open` while another process holds a write lock on `file`. Returns only
 * once the lock is genuinely held, so the open happens inside the window rather
 * than racing the child's start-up.
 */
async function whileWriteLockHeld(file: string, open: () => void): Promise<void> {
  const marker = `${file}.locked`;
  let child: ChildProcess | null = spawn(
    process.execPath,
    ["-e", lockScript(file, marker, HOLD_MS)],
    { stdio: "ignore" },
  );
  try {
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(marker)) {
      if (Date.now() > deadline) throw new Error("the lock holder never took its lock");
      if (child.exitCode !== null) throw new Error(`the lock holder exited early (${child.exitCode})`);
      await sleep(20);
    }
    open();
  } finally {
    child?.kill();
    child = null;
  }
}

describe("store open under a concurrent writer (#563)", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "store-busy-"));
  });

  afterEach(() => {
    closeProvidersStore();
    closeRoutingStore();
    setProvidersDbPathForTests(null);
    setRoutingDbPathForTests(null);
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  it("providers: waits for the lock instead of failing the migration", async () => {
    const file = path.join(root, "providers.db");
    setProvidersDbPathForTests(file);

    await whileWriteLockHeld(file, () => {
      // The first write is what opens the store, so this call IS the migration
      // running against a locked database. Without a busy timeout it throws
      // SQLITE_BUSY, the catch latches, and this surfaces as the fail-open
      // message rather than as the lock it actually was.
      upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
    });

    expect(countProviders()).toBe(1);
  });

  it("routing: waits for the lock instead of failing the migration", async () => {
    const file = path.join(root, "routing.db");
    setRoutingDbPathForTests(file);

    await whileWriteLockHeld(file, () => {
      writeRoutingTable({ default: { models: ["anthropic/claude-opus-5"] } });
    });

    const stored = readRoutingTable().default;
    expect(stored && "models" in stored ? stored.models : undefined).toEqual([
      "anthropic/claude-opus-5",
    ]);
  });
});
