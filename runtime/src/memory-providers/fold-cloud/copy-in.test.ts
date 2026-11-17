import { describe, expect, it } from "vitest";
import { planFoldCopy } from "./copy-in.js";

/**
 * Where a Player One memory space's files go in a fold space, by Fold's own
 * migrate-to-fold rules: curated notes to inbox/ for Fold's sleep to file,
 * everything else to reference/ with its folders, the guidance files as the
 * new space's own, and what Fold has no place for listed as left.
 */

const file = (path: string, text = `# ${path}\n`) => ({ path, text });

describe("a memory space's files in a fold space", () => {
  const planned = planFoldCopy([
    file("README.md", "# Launches\n\nWhat the launches team learned."),
    file("SUMMARY.md", "Launch lessons."),
    file("READ.md", "Read for launch work."),
    file("WRITE.md", "Write dated notes.\nnew engram space, not slept yet"),
    file("RECALL.md"),
    file("NOTES.md"),
    file("system/access.json", "{}"),
    file("memory/inbox/2026-11-17-venue.md"),
    file("memory/concepts/people/kit.md"),
    file("memory/events/2026/kit.md"),
    file("memory/concepts/overview.md"),
    file("memory/concepts/diagram.png.txt", "not a note"),
    file("memory/library/suppliers/bakers.md"),
    file("memory/user/notes.md"),
  ]);

  it("sends curated notes to the inbox, a clashing name taking its folders' names", () => {
    expect(planned.writes.map((write) => write.path)).toEqual([
      "inbox/2026-11-17-venue.md",
      "inbox/kit.md",
      "inbox/events-2026-kit.md",
      "inbox/concepts-overview.md",
      "reference/concepts/diagram.png.txt",
      "reference/library/suppliers/bakers.md",
      "reference/user/notes.md",
    ]);
  });

  it("makes the guidance files the new space's own, without Engram's first-sleep line", () => {
    expect(planned.guidance).toEqual({
      overview: "Launch lessons.\n\nRead for launch work.",
      saving: "Write dated notes.",
    });
  });

  it("lists what Fold has no place for, with why", () => {
    expect(planned.left.map((entry) => entry.path)).toEqual([
      "README.md",
      "RECALL.md",
      "NOTES.md",
      "system/access.json",
    ]);
    expect(planned.left.every((entry) => entry.why.length > 0)).toBe(true);
  });
});
