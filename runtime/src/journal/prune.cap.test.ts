import { describe, expect, it } from "vitest";
import { entry, memoryJournal, seedRows } from "./journal.test-helpers.js";
import { JOURNAL_MAX_ENTRIES, pruneJournal } from "./prune.js";

/**
 * The journal is its newest JOURNAL_MAX_ENTRIES entries, every session's
 * counted (Frank, 2026-11-10: "make it 50k if possible", then, on the
 * review, every session's newest entry counted inside the 100,000 rather than
 * kept beside it for a year). A journal under the cap is not touched, however
 * old its entries.
 */

const DAY = 24 * 60 * 60_000;
const NOW = Date.parse("2026-11-10T12:00:00Z");
const CAP = 100;

const count = (db: ReturnType<typeof memoryJournal>["db"]) =>
  (db.prepare("SELECT COUNT(*) AS n FROM journal_entries").get() as { n: number }).n;
const ats = (db: ReturnType<typeof memoryJournal>["db"]) =>
  (db.prepare("SELECT at FROM journal_entries ORDER BY at").all() as Array<{ at: number }>).map((row) => row.at);

describe("the journal's cap", () => {
  it("is a hundred thousand entries", () => {
    expect(JOURNAL_MAX_ENTRIES).toBe(100_000);
  });

  it("prunes a journal over the cap to the cap, oldest first, with their files", async () => {
    const { db, store } = memoryJournal();
    seedRows(db, CAP + 37, (index) => ({ at: NOW - (CAP + 37 - index) * 60_000, files: [`f${index}.ts`] }));
    const result = await pruneJournal({ store, maxEntries: CAP, batch: 10 });
    expect(result.removed).toBe(37);
    const left = ats(db);
    expect(left).toHaveLength(CAP);
    expect(left[0]).toBe(NOW - CAP * 60_000);
    expect(db.prepare("SELECT COUNT(*) AS n FROM journal_files").get()).toEqual({ n: CAP });
  });

  it("does not touch a journal at or under the cap, however old its entries", async () => {
    const { db, store } = memoryJournal();
    seedRows(db, CAP, (index) => ({ at: NOW - 500 * DAY + index }));
    const result = await pruneJournal({ store, maxEntries: CAP });
    expect(result.removed).toBe(0);
    expect(ats(db)).toHaveLength(CAP);
  });

  it("holds exactly the cap however many sessions wrote, each one's newest entry counted inside it", async () => {
    const { db, store } = memoryJournal();
    // A thousand short-lived sessions that each wrote once, long ago, then a busy one.
    seedRows(db, 1_000, (index) => ({ at: NOW - 300 * DAY + index, sessionKey: `agent:main:subagent:once-${index}` }));
    seedRows(db, CAP, (index) => ({ at: NOW - CAP + index, sessionKey: "agent:main:subagent:busy" }));
    const result = await pruneJournal({ store, maxEntries: CAP });
    expect(result.removed).toBe(1_000);
    expect(count(db)).toBe(CAP);
    expect(db.prepare("SELECT COUNT(DISTINCT session_key) AS n FROM journal_entries").get()).toEqual({ n: 1 });
  });

  it("lets a session's last entry go like any other", async () => {
    const { db, store } = memoryJournal();
    await store.append(
      entry({ sessionKey: "agent:main:subagent:quiet", at: NOW - 60 * DAY, note: "waiting on review" }),
    );
    for (let index = 0; index < CAP; index += 1) {
      await store.append(
        entry({ sessionKey: "agent:main:subagent:busy", at: NOW - CAP + index, note: `step ${index}` }),
      );
    }
    await pruneJournal({ store, maxEntries: CAP });
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM journal_entries WHERE session_key = ?").get("agent:main:subagent:quiet"),
    ).toEqual({ n: 0 });
    expect(count(db)).toBe(CAP);
  });

  it("a cap that is not a positive number keeps the default rather than emptying the journal", async () => {
    for (const maxEntries of [0, -5, Number.NaN]) {
      const { db, store } = memoryJournal();
      seedRows(db, 20, (index) => ({ at: NOW - index }));
      await pruneJournal({ store, maxEntries });
      expect(ats(db)).toHaveLength(20);
    }
  });
});
