import { describe, expect, it } from "vitest";
import { createJournalTool } from "../agents/tools/journal-tool.js";
import { ARC, arcServiceDeps, memoryJournal, PROJECTS } from "./journal.test-helpers.js";
import { pruneJournal } from "./prune.js";
import { appendJournalEntry, queryJournal } from "./service.js";

/**
 * Under the cap every session's entries are counted, its last one included,
 * so a session that has been quiet for long enough can have none left. Every
 * reader then sees an empty page, which a manager reads as quiet (the
 * arc-recovery skill), never an error.
 */

describe("a session whose entries have all been pruned", () => {
  it("reads as quiet: an empty page from its own read, its manager's, and the tool, with no error", async () => {
    let clock = 1_000;
    const { store } = memoryJournal();
    const deps = arcServiceDeps(store, () => (clock += 1));
    const write = (sessionKey: string, note: string) =>
      appendJournalEntry(
        {
          sessionKey,
          raw: { kind: "status", scale: "task", urgency: "routine", status: "waiting", note },
          idemKey: null,
        },
        deps,
      );
    await write(ARC.worker2.sessionKey, "Waiting on the review");
    for (let index = 0; index < 20; index += 1) {
      await write(ARC.worker1.sessionKey, `step ${index}`);
    }
    await pruneJournal({ store, maxEntries: 20 });

    const own = queryJournal({ readerSessionKey: ARC.worker2.sessionKey, raw: {}, maxBytes: 100_000 }, deps);
    expect(own).toMatchObject({ ok: true, page: { entries: [] } });
    for (const who of [ARC.worker2.sessionKey, ARC.worker2.who]) {
      const managers = queryJournal(
        { readerSessionKey: ARC.manager.sessionKey, raw: { who }, maxBytes: 100_000 },
        deps,
      );
      expect(managers).toMatchObject({ ok: true, page: { entries: [] } });
    }
    const tool = createJournalTool({ sessionKey: ARC.manager.sessionKey }, () => deps);
    const result = (await tool.execute("call-1", { action: "read", who: ARC.worker2.sessionKey })) as {
      content: Array<{ text: string }>;
    };
    expect(JSON.parse(result.content[0].text)).toEqual({ scope: "branch", project: PROJECTS.build.id, entries: [] });
  });
});
