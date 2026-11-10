import { describe, expect, it } from "vitest";
import { entry, memoryJournal, seedRows } from "./journal.test-helpers.js";
import { JOURNAL_MAX_ENTRIES, pruneJournal } from "./prune.js";

/**
 * The journal keeps its newest JOURNAL_MAX_ENTRIES entries, not thirty days
 * (Frank, 2026-11-10: "make it 50k if possible"; about 1.1 KB an entry with
 * its files and indexes, so about 55 MB). Beyond the cap each session's
 * newest entry stays for up to a year, so an arc woken months later still
 * shows where every position stood. A journal under the cap is not touched,
 * however old its entries.
 */

const DAY = 24 * 60 * 60_000;
const NOW = Date.parse("2026-11-10T12:00:00Z");
const CAP = 100;

const ats = (db: ReturnType<typeof memoryJournal>["db"]) =>
  (db.prepare("SELECT at FROM journal_entries ORDER BY at").all() as Array<{ at: number }>).map((row) => row.at);

describe("the journal's cap", () => {
  it("is fifty thousand entries", () => {
    expect(JOURNAL_MAX_ENTRIES).toBe(50_000);
  });

  it("prunes a journal over the cap to the cap, oldest first, with their files", async () => {
    const { db, store } = memoryJournal();
    seedRows(db, CAP + 37, (index) => ({ at: NOW - (CAP + 37 - index) * 60_000, files: [`f${index}.ts`] }));
    const result = await pruneJournal({ store, now: () => NOW, maxEntries: CAP, batch: 10 });
    expect(result.removed).toBe(37);
    const left = ats(db);
    expect(left).toHaveLength(CAP);
    expect(left[0]).toBe(NOW - CAP * 60_000);
    expect(db.prepare("SELECT COUNT(*) AS n FROM journal_files").get()).toEqual({ n: CAP });
  });

  it("does not touch a journal at or under the cap, however old its entries", async () => {
    const { db, store } = memoryJournal();
    seedRows(db, CAP, (index) => ({ at: NOW - 500 * DAY + index }));
    const result = await pruneJournal({ store, now: () => NOW, maxEntries: CAP });
    expect(result.removed).toBe(0);
    expect(ats(db)).toHaveLength(CAP);
  });

  it("keeps each session's newest entry beyond the cap for up to a year", async () => {
    const { db, store } = memoryJournal();
    const write = (sessionKey: string, at: number, note: string) => store.append(entry({ sessionKey, at, note }));
    await write("agent:main:subagent:quiet", NOW - 90 * DAY, "started");
    await write("agent:main:subagent:quiet", NOW - 60 * DAY, "waiting on review");
    await write("agent:main:subagent:ancient", NOW - 400 * DAY, "a year and more ago");
    await write("agent:main:subagent:busy", NOW - 45 * DAY, "old");
    for (let index = 0; index < CAP; index += 1) {
      await write("agent:main:subagent:busy", NOW - (CAP - index) * 60_000, `step ${index}`);
    }
    await pruneJournal({ store, now: () => NOW, maxEntries: CAP });
    const kept = db
      .prepare("SELECT session_key, note FROM journal_entries WHERE at < ? ORDER BY at")
      .all(NOW - DAY) as Array<{ session_key: string; note: string }>;
    expect(kept).toEqual([{ session_key: "agent:main:subagent:quiet", note: "waiting on review" }]);
    expect(ats(db)).toHaveLength(CAP + 1);
  });

  it("a cap that is not a positive number keeps the default rather than emptying the journal", async () => {
    for (const maxEntries of [0, -5, Number.NaN]) {
      const { db, store } = memoryJournal();
      seedRows(db, 20, (index) => ({ at: NOW - index }));
      await pruneJournal({ store, now: () => NOW, maxEntries });
      expect(ats(db)).toHaveLength(20);
    }
  });
});
