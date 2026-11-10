import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openJournalDb } from "./database.js";
import { seedRows } from "./journal.test-helpers.js";
import { JOURNAL_PRUNE_BATCH, pruneJournal } from "./prune.js";
import { createJournalStore, type JournalStore } from "./store.js";

/**
 * The prune runs on the gateway's event loop, so it goes gently (Frank: "make
 * sure it's done in batches or at least gently"): the cutoff is read once,
 * each batch reads and deletes at most JOURNAL_PRUNE_BATCH entries, and the
 * file gives its pages back afterwards. On a real journal.db (WAL, incremental
 * auto-vacuum), with fifty sessions writing in turn, as an arc does.
 */

const NOW = Date.parse("2026-11-10T12:00:00Z");
const NOTE = "Working through the parser refactor; tests for the edge cases still to write. ".repeat(4);

let directory = "";
let file = "";

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "journal-prune-gentle-"));
  file = path.join(directory, "journal.db");
});

afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

function fileJournal() {
  const db = openJournalDb(file);
  const store = createJournalStore({ db: () => db, write: async (run) => run() });
  return { db, store };
}

/** The store, with every batch's size and time recorded. */
function timed(store: JournalStore, batches: Array<{ deleted: number; ms: number }>): JournalStore {
  return {
    ...store,
    pruneBatch: async (params) => {
      const started = performance.now();
      const result = await store.pruneBatch(params);
      batches.push({ deleted: result.deleted, ms: performance.now() - started });
      return result;
    },
  };
}

describe("a gentle prune on a real journal.db", () => {
  it("commits without waiting on an fsync each time, as sessions.db does (synchronous NORMAL in WAL)", () => {
    const { db } = fileJournal();
    expect(db.prepare("PRAGMA synchronous").get()).toEqual({ synchronous: 1 });
    db.close();
  });

  it("never deletes more than one small batch at a time", async () => {
    const { db, store } = fileJournal();
    seedRows(db, 20_000, (index) => ({
      at: NOW - 20_000 + index,
      sessionKey: `agent:main:subagent:s${index % 50}`,
      note: NOTE,
      files: ["runtime/src/journal/prune.ts", "runtime/src/journal/store.ts"],
    }));
    const batches: Array<{ deleted: number; ms: number }> = [];
    const result = await pruneJournal({ store: timed(store, batches), maxEntries: 10_000 });
    expect(result.removed).toBe(10_000);
    expect(JOURNAL_PRUNE_BATCH).toBeLessThanOrEqual(200);
    expect(Math.max(...batches.map((batch) => batch.deleted))).toBeLessThanOrEqual(JOURNAL_PRUNE_BATCH);
    db.close();
  });

  it("takes no longer a batch on a big journal than on a small one: no batch walks the table", async () => {
    // The median batch, so the odd one that carries a WAL checkpoint's fsync
    // does not decide it. The old entries are short-lived sessions that wrote
    // once, the shape the year-long keep walked in every batch (review of the
    // cap, must-fix 2): a batch that reads past what it deletes grows tenfold
    // between these two.
    const medianBatchMs = async (rows: number) => {
      const { db, store } = fileJournal();
      seedRows(db, rows, (index) => ({
        at: NOW - rows + index,
        sessionKey: index < rows - 2_000 ? `agent:main:subagent:once-${index}` : `agent:main:subagent:s${index % 50}`,
      }));
      const batches: Array<{ deleted: number; ms: number }> = [];
      await pruneJournal({ store: timed(store, batches), maxEntries: 2_000 });
      db.close();
      fs.rmSync(file, { force: true });
      for (const suffix of ["-wal", "-shm"]) {
        fs.rmSync(`${file}${suffix}`, { force: true });
      }
      const times = batches.map((batch) => batch.ms).toSorted((a, b) => a - b);
      return times[Math.floor(times.length / 2)];
    };
    const small = await medianBatchMs(5_000);
    const big = await medianBatchMs(50_000);
    expect(big).toBeLessThan(small * 3 + 2);
  }, 60_000);

  it("gives the freed space back to the file system, after a checkpoint", async () => {
    const { db, store } = fileJournal();
    seedRows(db, 12_000, (index) => ({
      at: NOW - 12_000 + index,
      sessionKey: `agent:main:subagent:s${index % 50}`,
      note: NOTE,
      files: ["runtime/src/journal/prune.ts", "runtime/src/journal/store.ts"],
    }));
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const before = fs.statSync(file).size;
    const result = await pruneJournal({ store, maxEntries: 2_000 });
    expect(result.removed).toBe(10_000);
    expect(result.reclaimedPages).toBeGreaterThan(0);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    expect(fs.statSync(file).size).toBeLessThan(before * 0.35);
    db.close();
  });
});
