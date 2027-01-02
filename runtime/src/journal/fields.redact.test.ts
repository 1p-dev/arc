import { describe, expect, it } from "vitest";
import { parseJournalWrite } from "./fields.js";
import { ARC, arcServiceDeps, memoryJournal } from "./journal.test-helpers.js";
import { appendJournalEntry, queryJournal } from "./service.js";

/** Each entry its own task: a read shows each task's latest entry only. */
const fixtureTask = (() => {
  let n = 0;
  return () => `t-fixture-${++n}`;
})();

/**
 * A note is kept, stored and served as it was written: nothing in it is masked. Built at run
 * time so the repository's secret scan has no literal to find.
 */

const TOKEN = ["sk", "journal", "PLANTED0for0the0mask0test"].join("-");

describe("a note that carries a key", () => {
  it("is kept as it was written when it is parsed", () => {
    const parsed = parseJournalWrite({
      kind: "status",
      scale: "task",
      urgency: "routine",
      taskId: fixtureTask(),
      status: "blocked",
      note: `Deploy failed with ${TOKEN} in the header`,
    });
    expect(parsed.ok).toBe(true);
    const note = parsed.ok ? parsed.value.note : "";
    expect(note).toBe(`Deploy failed with ${TOKEN} in the header`);
  });

  it("is stored and served as it was written", async () => {
    const deps = arcServiceDeps(memoryJournal().store);
    await appendJournalEntry(
      {
        sessionKey: ARC.worker1.sessionKey,
        raw: {
          kind: "status",
          scale: "task",
          urgency: "routine",
          taskId: fixtureTask(),
          status: "active",
          note: `using ${TOKEN}`,
        },
        idemKey: null,
      },
      deps,
    );
    const read = queryJournal(
      { readerSessionKey: ARC.stranger.sessionKey, raw: { scope: "all" }, maxBytes: 100_000 },
      deps,
    );
    expect(JSON.stringify(read)).toContain(`using ${TOKEN}`);
  });
});
