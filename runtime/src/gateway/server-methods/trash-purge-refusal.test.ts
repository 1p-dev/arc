import { describe, expect, it } from "vitest";
import { describePurgeUnverified } from "./trash-purge-refusal.js";

// #167: a refused purge said only that captured transcript data could not be proven absent. It now names the chat
// (whose key holds colons), what is left, and the step that removes it; a detail it does not know adds nothing.
const KEY = "agent:codex:acp:02dfd35a-666c-4bc3-8ef9-64923aeaf42e";

describe("what a refused purge says", () => {
  it("names the chat whose transcript is still there, and the step that deletes it", () => {
    const said = describePurgeUnverified(`${KEY}:transcript_remaining`);
    expect(said).toContain(`The transcript of ${KEY} is still there.`);
    expect(said).toContain('sessions.delete {key, sessionId, purgeTranscript: true, trashEntityType: "chat"}');
    expect(said).toContain("deepest child first");
  });

  it("says a chat's files could not be checked, or that its history is not proven", () => {
    expect(describePurgeUnverified(`${KEY}:probe_error`)).toBe(
      `The transcript files of ${KEY} could not be checked. Nothing was changed; try again.`,
    );
    expect(describePurgeUnverified(`${KEY}:lineage_ambiguous`)).toContain(
      `The Trash record of ${KEY} does not prove its whole transcript history (ambiguous).`,
    );
  });

  it("adds nothing for a detail it does not know, and never a path", () => {
    for (const detail of ["", KEY, `${KEY}:`, ":transcript_remaining", `${KEY}:something_else`]) {
      expect(describePurgeUnverified(detail), detail).toBe("");
    }
    expect(describePurgeUnverified(`${KEY}:transcript_remaining`)).not.toMatch(/\.jsonl|\/data|\/home/u);
  });
});
