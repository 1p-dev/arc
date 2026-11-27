import { describe, expect, it } from "vitest";
import { entry, memoryJournal } from "../journal/journal.test-helpers.js";
import { newestArcChat } from "./newest-arc.js";

/**
 * The top chat of the arc that wrote to the journal last (A-1123-01), left to the runtime so a pretend project's arc
 * can be passed over (D-1127): while a test writes in one, the operator's own bare Live arc must not open on it.
 */

const REAL_ARC = "agent:main:aa:real-arc";
const TEST_ARC = "agent:main:aa:harness-testing";
const PRETEND_CHATS = new Set([TEST_ARC]);
const skip = (chat: string) => PRETEND_CHATS.has(chat);

async function journalOf(rows: Array<Record<string, unknown>>) {
  const { db, store } = memoryJournal();
  for (const row of rows) {
    await store.append(entry(row as never));
  }
  return db;
}

describe("the arc that wrote to the journal last", () => {
  it("is the newest entry's arc", async () => {
    const db = await journalOf([
      { arc: "agent:main:aa:older", rootKey: "agent:main:aa:older", at: 1000 },
      { arc: REAL_ARC, rootKey: REAL_ARC, at: 2000 },
    ]);
    expect(newestArcChat(db, skip)).toBe(REAL_ARC);
  });

  it("is the root of its tree when the entry names no arc", async () => {
    const db = await journalOf([{ arc: null, rootKey: REAL_ARC, at: 2000 }]);
    expect(newestArcChat(db, skip)).toBe(REAL_ARC);
  });

  it("passes over the arcs of pretend projects, however many entries a test wrote since", async () => {
    const rows: Array<Record<string, unknown>> = [{ arc: REAL_ARC, rootKey: REAL_ARC, at: 1000 }];
    for (let i = 0; i < 30; i += 1) {
      rows.push({ arc: TEST_ARC, rootKey: TEST_ARC, at: 2000 + i });
    }
    expect(newestArcChat(await journalOf(rows), skip)).toBe(REAL_ARC);
  });

  it("is none when only a pretend project has written, or nothing has", async () => {
    expect(newestArcChat(await journalOf([{ arc: TEST_ARC, rootKey: TEST_ARC, at: 1000 }]), skip)).toBeNull();
    expect(newestArcChat(await journalOf([]), skip)).toBeNull();
  });

  it("asks about each chat once, and takes no entry with no usable key", async () => {
    const asked: string[] = [];
    const db = await journalOf([
      { arc: REAL_ARC, rootKey: REAL_ARC, at: 1000 },
      { arc: null, rootKey: "", at: 3000 },
      { arc: TEST_ARC, rootKey: TEST_ARC, at: 2000 },
      { arc: TEST_ARC, rootKey: TEST_ARC, at: 2500 },
    ]);
    expect(
      newestArcChat(db, (chat) => {
        asked.push(chat);
        return skip(chat);
      }),
    ).toBe(REAL_ARC);
    expect(asked.toSorted()).toEqual([REAL_ARC, TEST_ARC].toSorted());
  });
});
