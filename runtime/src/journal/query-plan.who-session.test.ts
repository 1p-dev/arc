import { describe, expect, it } from "vitest";
import { entry, memoryJournal, readFilters } from "./journal.test-helpers.js";
import { planJournalScan, type JournalScopeResolved } from "./query-plan.js";

/**
 * `who` names a writer by its label or by its session key, as the tool says.
 * The `who` column holds the label when a session has one, so a manager
 * passing a worker's key from the tree tool found nothing (review of lane C,
 * finding 4). A key walks the session index instead.
 */

const ALL: JournalScopeResolved = { kind: "all" };
const WORKER = "agent:main:subagent:w1";

describe("who given as a session key", () => {
  it("finds that session's entries, labelled or not", async () => {
    const { store } = memoryJournal();
    await store.append(entry({ at: 1, sessionKey: WORKER, who: "worker-one" }));
    await store.append(entry({ at: 2, sessionKey: "agent:main:subagent:w2", who: "worker-two" }));
    await store.append(entry({ at: 3, sessionKey: WORKER, who: "worker-one" }));
    const read = (who: string) =>
      store.readPage({ filters: readFilters({ who }), scope: ALL, maxBytes: 1_000_000 }).entries.map((e) => e.at);
    expect(read(WORKER)).toEqual([3, 1]);
    expect(read("AGENT:MAIN:SUBAGENT:W1")).toEqual([3, 1]);
    expect(read("worker-one")).toEqual([3, 1]);
  });

  it("walks the session index, and a label walks the writer index", () => {
    expect(planJournalScan(readFilters({ who: WORKER }), ALL, 2_000).index).toBe("idx_journal_entries_session");
    expect(planJournalScan(readFilters({ who: "worker-one" }), ALL, 2_000).index).toBe("idx_journal_entries_who");
  });
});
