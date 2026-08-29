import { describe, expect, it } from "vitest";

import {
  extractLessonBody,
  lessonOverlap,
  mergeNoteContents,
} from "../../easyclaw/src/agents/skills/notes.js";

/**
 * The dedupe heuristic that keeps a skill's NOTES.md readable, pinned before it
 * moves.
 *
 * Its failure modes are opposite and both quiet. Too LOOSE and one agent's
 * repeated mistake fills the file: a single coordinator once wrote five
 * paraphrases of "don't call flow_runs_get with placeholder ids" in one
 * session, and every later coordinator paid for it in prompt bytes on every
 * skill load. Too TIGHT and a genuinely new lesson is dropped on write and
 * nobody is told -- `appendSkillNote` skips silently by design.
 *
 * The threshold is 0.6 Jaccard over tokens of three characters or more, applied
 * to the lesson BODY: the date, the `[kind]` tag and the markdown emphasis are
 * stripped first, so re-stating yesterday's lesson today is still a duplicate.
 */

describe("extractLessonBody", () => {
  it("strips the bullet, the date in either spelling, the kind tag and the emphasis", () => {
    // NOTE the underscores: the emphasis strip removes ` * _ ~ , so a
    // snake_case identifier is flattened (`flow_runs_get` -> `flowrunsget`).
    // Pinned as it stands -- it only affects the dedupe BODY, never the text
    // written to NOTES.md -- but it does mean two lessons about different
    // snake_case symbols share more tokens than they look like they should.
    expect(extractLessonBody("- 2026-08-29 [gotcha] Do **not** call `flow_runs_get` blind"))
      .toBe("do not call flowrunsget blind");
    expect(extractLessonBody("- August 29th 2026 [fix] Use _the_ resolver"))
      .toBe("use the resolver");
    expect(extractLessonBody("-    Plain lesson")).toBe("plain lesson");
  });

  it("answers null for anything that is not a bullet, so prose is never deduped against", () => {
    // A NOTES.md holds bullets. Headings, blank lines and wrapped continuation
    // text must not be treated as lessons, or a heading could suppress a real
    // entry that happens to share its words.
    for (const line of ["# Notes", "", "   ", "continued from the line above", "* star bullet"]) {
      expect(extractLessonBody(line), JSON.stringify(line)).toBeNull();
    }
  });
});

describe("lessonOverlap", () => {
  it("scores identical text 1 and shares only what the two lessons share", () => {
    expect(lessonOverlap("use the canon resolver", "use the canon resolver")).toBe(1);
    // Not zero: "the" is three characters, so it survives tokenising and two
    // otherwise unrelated lessons still share it. Well under the 0.6 the
    // writer dedupes at, which is what makes the threshold do the work rather
    // than the tokeniser.
    expect(lessonOverlap("use the canon resolver", "restart the docker daemon"))
      .toBeCloseTo(1 / 7);
  });

  it("drops tokens shorter than three characters, which can leave two lessons looking identical", () => {
    // Both sides reduce to the single token "not", so the score is 1 and a
    // writer would treat the second as a duplicate. Pinned as observed
    // behaviour, not endorsed: it needs a lesson made almost entirely of
    // two-letter words to happen, and real entries carry the symbol or the
    // verb that separates them.
    expect(lessonOverlap("do not up it", "do not up so")).toBe(1);
    // The control: give each side one real word and they separate again.
    expect(lessonOverlap("do not upsert rows", "do not delete rows")).toBeLessThan(0.6);
  });

  it("scores a paraphrase of one lesson above the 0.6 the writer dedupes at", () => {
    const a = extractLessonBody("- 2026-08-29 do not call flow_runs_get with placeholder ids")!;
    const b = extractLessonBody("- 2026-08-30 [gotcha] do not call flow_runs_get with placeholder ids again")!;

    expect(lessonOverlap(a, b)).toBeGreaterThanOrEqual(0.6);
  });

  it("scores two genuinely different lessons below it, which is what keeps writes flowing", () => {
    const a = extractLessonBody("- do not call flow_runs_get with placeholder ids")!;
    const b = extractLessonBody("- always resolve the workspace through the canon helper")!;

    expect(lessonOverlap(a, b)).toBeLessThan(0.6);
  });

  it("answers 0 rather than dividing by zero when a side has no scoreable tokens", () => {
    expect(lessonOverlap("", "a real lesson about resolvers")).toBe(0);
    expect(lessonOverlap("a b c", "a real lesson about resolvers")).toBe(0);
  });
});

describe("mergeNoteContents", () => {
  it("keeps both files' entries and puts the newest date first", () => {
    const merged = mergeNoteContents(
      "- 2026-08-01 first lesson about resolvers\n",
      "- 2026-08-20 second lesson about mounting cloud folders\n",
    );

    expect(merged.trimEnd().split("\n")).toEqual([
      "- 2026-08-20 second lesson about mounting cloud folders",
      "- 2026-08-01 first lesson about resolvers",
    ]);
  });

  it("drops an incoming entry that duplicates one already present", () => {
    const merged = mergeNoteContents(
      "- 2026-08-01 do not call flow_runs_get with placeholder ids\n",
      "- 2026-08-20 [gotcha] do not call flow_runs_get with placeholder ids again\n",
    );

    expect(merged.trimEnd().split("\n")).toHaveLength(1);
    expect(merged).toContain("2026-08-01");
  });

  it("keeps an undated entry, after the dated ones, rather than losing it", () => {
    // Undated entries are older files and hand edits. Sorting them out of the
    // list would be silent data loss on a merge.
    const merged = mergeNoteContents(
      "- an undated lesson about resolvers\n",
      "- 2026-08-20 a dated lesson about mounting\n",
    );

    const lines = merged.trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("2026-08-20");
    expect(lines[1]).toContain("undated");
  });

  it("never drops an existing entry, even one that duplicates another existing entry", () => {
    // Dedupe applies to what is ARRIVING. A merge must not quietly prune the
    // file it was handed: that would turn a read-modify-write into a rewrite.
    const existing =
      "- 2026-08-02 do not call flow_runs_get with placeholder ids\n" +
      "- 2026-08-01 do not call flow_runs_get with placeholder ids at all\n";

    const merged = mergeNoteContents(existing, "");

    expect(merged.trimEnd().split("\n")).toHaveLength(2);
  });

  it("ends with exactly one trailing newline, so repeated merges do not grow blank lines", () => {
    const once = mergeNoteContents("- 2026-08-01 a lesson about resolvers\n", "");
    const twice = mergeNoteContents(once, "");

    expect(once.endsWith("\n")).toBe(true);
    expect(once.endsWith("\n\n")).toBe(false);
    expect(twice).toBe(once);
  });
});
