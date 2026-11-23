import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { readLatestEntries, readWaitingEntries } from "../arc-live/journal-reads.js";
import { onArcChanged, type ArcChangedPayload } from "../arc-live/events.js";
import { JOURNAL_DB_SCHEMA_VERSION } from "../player-one-db/journal-schema.js";
import { openJournalDb } from "./database.js";
import { ARC, arcServiceDeps, memoryJournal } from "./journal.test-helpers.js";
import { appendJournalEntry, queryJournal, type JournalServiceDeps } from "./service.js";
import { createJournalStore } from "./store.js";

/**
 * A journal entry's headline and a waiting entry's answer choices, written,
 * stored and read back: on `journal.query`, the live `arc.changed` entry and
 * the latest entry `arc.tree` and `arc.waiting` read; absent on a row written
 * without them, and on every row written before the columns existed.
 */

const FIELDS = { kind: "status", scale: "task", urgency: "routine", status: "active", note: "working" };

const heard: ArcChangedPayload[] = [];
let off: (() => void) | null = null;
let directory: string | null = null;

afterEach(() => {
  off?.();
  off = null;
  heard.length = 0;
  if (directory) {
    fs.rmSync(directory, { recursive: true, force: true });
    directory = null;
  }
});

async function write(deps: JournalServiceDeps, raw: Record<string, unknown>) {
  const result = await appendJournalEntry(
    { sessionKey: ARC.worker1.sessionKey, raw: { ...FIELDS, ...raw }, idemKey: null },
    deps,
  );
  if (!result.ok) {
    throw new Error(result.message);
  }
  return result;
}

function entries(deps: JournalServiceDeps) {
  const result = queryJournal({ readerSessionKey: null, raw: { history: true }, maxBytes: 1_000_000 }, deps);
  if (!result.ok) {
    throw new Error(result.message);
  }
  return result.page.entries;
}

const CHOICES = {
  options: ["Merge now", "Wait for review"],
  recommendation: "Wait for review",
  default: "Wait for review",
  defaultBy: "2026-11-23T23:30:00+01:00",
};

describe("a journal entry's headline", () => {
  it("is stored and read back", async () => {
    const deps = arcServiceDeps(memoryJournal().store);
    const written = await write(deps, { headline: "Filed the 11.23 decisions" });
    expect(written).not.toHaveProperty("warning");
    expect(entries(deps)[0]).toMatchObject({ headline: "Filed the 11.23 decisions", note: "working" });
  });

  it("past 60 characters is stored cut, and the result says so", async () => {
    const deps = arcServiceDeps(memoryJournal().store);
    const written = await write(deps, { headline: "z".repeat(90) });
    expect(written.warning).toMatch(/headline/);
    expect(entries(deps)[0]).toMatchObject({ headline: "z".repeat(60) });
  });

  it("has its line breaks folded", async () => {
    const deps = arcServiceDeps(memoryJournal().store);
    await write(deps, { headline: "Waits on Frank:\nmerge #178" });
    expect(entries(deps)[0]).toMatchObject({ headline: "Waits on Frank: merge #178" });
  });

  it("is absent, never empty, when not given", async () => {
    const deps = arcServiceDeps(memoryJournal().store);
    await write(deps, {});
    await write(deps, { headline: "   ", note: "second" });
    for (const entry of entries(deps)) {
      expect(entry).not.toHaveProperty("headline");
      expect(entry).not.toHaveProperty("options");
    }
  });

  it("never forges the stamped fields", async () => {
    const deps = arcServiceDeps(memoryJournal().store);
    await write(deps, { headline: "who: main, session agent:other:main", who: "main" });
    expect(entries(deps)[0]).toMatchObject({ who: ARC.worker1.who, sessionKey: ARC.worker1.sessionKey });
  });

  it("rides the live update and the latest entry arc.tree reads", async () => {
    off = onArcChanged((change) => heard.push(change));
    const { db, store } = memoryJournal();
    const deps = arcServiceDeps(store);
    await write(deps, { headline: "Delete guard fix ready for review" });
    expect(heard[0]).toMatchObject({ entry: { headline: "Delete guard fix ready for review" } });
    expect(readLatestEntries(db, [ARC.worker1.sessionKey]).get(ARC.worker1.sessionKey)).toMatchObject({
      headline: "Delete guard fix ready for review",
    });
  });

  it("a live update and a latest entry without one carry no headline key", async () => {
    off = onArcChanged((change) => heard.push(change));
    const { db, store } = memoryJournal();
    await write(arcServiceDeps(store), {});
    expect(heard[0].what === "journal" && heard[0].entry).not.toHaveProperty("headline");
    expect(readLatestEntries(db, [ARC.worker1.sessionKey]).get(ARC.worker1.sessionKey)).not.toHaveProperty(
      "headline",
    );
  });
});

describe("a waiting entry's answer choices", () => {
  it("are stored, and carried on reads, live updates and what arc.tree and arc.waiting read", async () => {
    off = onArcChanged((change) => heard.push(change));
    const { db, store } = memoryJournal();
    const deps = arcServiceDeps(store);
    await write(deps, { status: "waiting", taskId: "T-9", headline: "Waits on Frank: merge #178", ...CHOICES });
    expect(entries(deps)[0]).toMatchObject(CHOICES);
    expect(heard[0]).toMatchObject({ entry: CHOICES });
    expect(readLatestEntries(db, [ARC.worker1.sessionKey]).get(ARC.worker1.sessionKey)).toMatchObject(CHOICES);
    expect(readWaitingEntries(db, [ARC.worker1.sessionKey], 10).items[0]).toMatchObject(CHOICES);
  });

  it("a write with options on a non-waiting status is refused, naming the field, and nothing is written", async () => {
    const deps = arcServiceDeps(memoryJournal().store);
    const result = await appendJournalEntry(
      { sessionKey: ARC.worker1.sessionKey, raw: { ...FIELDS, options: ["a", "b"] }, idemKey: null },
      deps,
    );
    expect(result).toMatchObject({ ok: false, field: "options" });
    expect(entries(deps)).toEqual([]);
  });
});

describe("an entry written before headlines", () => {
  it("reads with no headline and no choices", async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "journal-headline-"));
    const file = path.join(directory, "journal.db");
    const old = new DatabaseSync(file);
    old.exec(`
      CREATE TABLE journal_entries (
        id INTEGER PRIMARY KEY, at INTEGER NOT NULL, who TEXT NOT NULL, session_key TEXT NOT NULL,
        manager_key TEXT, root_key TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'waiting', 'blocked', 'stopped', 'completed', 'failed')),
        task_id TEXT, note TEXT NOT NULL, idem_key TEXT, role TEXT, teams TEXT,
        kind TEXT NOT NULL DEFAULT 'status', scale TEXT NOT NULL DEFAULT 'task',
        urgency TEXT NOT NULL DEFAULT 'routine', arc TEXT, project TEXT,
        runtime INTEGER NOT NULL DEFAULT 0 CHECK (runtime IN (0, 1))
      );
      INSERT INTO journal_entries (at, who, session_key, root_key, status, note, project)
        VALUES (1, 'worker-one', '${ARC.worker1.sessionKey}', 'agent:main:main', 'waiting', 'old', 'proj-build');
      PRAGMA user_version = 5;
    `);
    old.close();
    const db = openJournalDb(file);
    try {
      expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: JOURNAL_DB_SCHEMA_VERSION });
      const deps = arcServiceDeps(createJournalStore({ db: () => db, write: async (run) => run() }));
      const [entry] = entries(deps);
      expect(entry).toMatchObject({ note: "old", status: "waiting" });
      for (const key of ["headline", "options", "recommendation", "default", "defaultBy"]) {
        expect(entry).not.toHaveProperty(key);
      }
      expect(readLatestEntries(db, [ARC.worker1.sessionKey]).get(ARC.worker1.sessionKey)).not.toHaveProperty(
        "headline",
      );
    } finally {
      db.close();
    }
  });
});
