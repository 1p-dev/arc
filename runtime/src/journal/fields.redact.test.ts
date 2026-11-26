import { describe, expect, it } from "vitest";
import { redactSensitiveText } from "../logging/redact.js";
import { parseJournalWrite } from "./fields.js";
import { ARC, arcServiceDeps, memoryJournal } from "./journal.test-helpers.js";
import { appendJournalEntry, queryJournal } from "./service.js";

/** Each entry its own task: a read shows each task's latest entry only. */
const fixtureTask = (() => {
  let n = 0;
  return () => `t-fixture-${++n}`;
})();

/**
 * Secrets stay out of the journal (private-repo/1p/plans/arc/PLAN.md,
 * "Approvals and secrets"). A note is masked with the same `redactSensitiveText`
 * that `sessions_history` and teammate delivery use, when it is parsed, so a
 * pasted token is never stored and so never served to any reader (review of
 * lane C, finding 3). Built at run time so the repository's secret scan has
 * no literal to find.
 */

const TOKEN = ["sk", "journal", "PLANTED0for0the0mask0test"].join("-");

describe("a note that carries a secret", () => {
  it("is masked when it is parsed, exactly as the history read path masks it", () => {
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
    expect(note).not.toContain(TOKEN);
    expect(note).toBe(redactSensitiveText(`Deploy failed with ${TOKEN} in the header`));
  });

  it("is never stored or served whole, whatever the scope of the read", async () => {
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
    expect(JSON.stringify(read)).not.toContain(TOKEN);
  });
});
