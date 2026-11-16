/**
 * Snippet deduplication across files -- issue #677.
 *
 * `deduplicateResults` collapses rows whose content looks the same. It used to
 * decide that on the first 60 characters of the snippet, which is a guess about
 * identity: two chunks of one document set, a boilerplate header, or a shared
 * opening sentence across two files in a Memory Space all agree on 60
 * characters while being different results in different files.
 *
 * Providers push FTS5, skills, tools, flows, triggers, forge_templates and
 * agents before Fold, so on such a collision the Fold row was always the later
 * one, and the branch that fired when it carried no line span threw the whole
 * result object away and appended only its provider name to the incumbent
 * (`fts5+fold:<slug>`). The score, the path, the snippet and the sections went
 * with it; the surviving row was a different file; and because the merged row
 * keeps the incumbent's BASE provider, the fold interleave group could lose its
 * only member while the tag survived -- invisible to #676's accounting, which
 * reads exactly that tag.
 *
 * The rule these pins state:
 *
 *   - same file, meaning the same source AND the same path (#774) -- merge
 *     through `mergeSameFileResults`, which preserves both sides' line facts
 *     (the 2026-07-18 fix; still the control here);
 *   - different files, IDENTICAL normalised snippets -- one row, the
 *     higher-scored one, keeping its own path, span and score, with the other's
 *     provider tag and query provenance;
 *   - different files, snippets that merely share an opening -- two rows. Two
 *     different files are not one result, whatever their first 60 characters
 *     look like.
 */
import { describe, expect, it } from "vitest";

import {
  aggregateQueryBuckets,
  deduplicateResults,
  interleaveResults,
} from "../../runtime/src/search/context-search-rank.js";
import { type UnifiedResult } from "../../runtime/src/search/context-search-shared.js";

/** 80 characters, so two rows can share the first 60 and still differ. */
const SHARED_OPENING = "The compiler accepts a build when every artifact resolves and the ledger agrees.";

/** The incumbent: pushed first, no score, no line information. */
function fts5Row(): UnifiedResult {
  return {
    provider: "fts5",
    type: "file",
    path: "workspaces/main/notes/build-log.md",
    snippet: `${SHARED_OPENING} The FTS5 copy then describes last night's run.`,
  };
}

/** The Fold hit from #677: a different file, scored, and with no line span --
 *  the shape the `hasLineInfo` rescue of 2026-07-18 cannot save. */
function foldRow(): UnifiedResult {
  return {
    provider: "fold:player-one-docs",
    path: "library/docs/technical/reference/configuration.md",
    snippet: `${SHARED_OPENING} The Fold copy then states the rule the reader wants.`,
    score: 0.68,
  };
}

describe("snippet dedup keeps two files as two results", () => {
  it("keeps both rows when different files only share an opening sentence", () => {
    const out = deduplicateResults([fts5Row(), foldRow()]);

    expect(out).toHaveLength(2);
    expect(out.map((r) => r.provider)).toEqual(["fts5", "fold:player-one-docs"]);
    expect(out.map((r) => r.path)).toEqual([
      "workspaces/main/notes/build-log.md",
      "library/docs/technical/reference/configuration.md",
    ]);
    // Every fact the merge used to discard, named one by one.
    expect(out[1].score).toBe(0.68);
    expect(out[1].snippet).toContain("the rule the reader wants");
  });

  it("keeps the Fold row's sections when the collision is only an opening", () => {
    const ranged: UnifiedResult = {
      ...foldRow(),
      path: "library/docs/technical/reference/configuration.md:71-95",
      sections: [{ range: "120-140", score: 0.6, snippet: "A second span of the same file." }],
    };

    const out = deduplicateResults([fts5Row(), ranged]);

    expect(out).toHaveLength(2);
    expect(out[1].path).toBe("library/docs/technical/reference/configuration.md:71-95");
    expect(out[1].sections).toEqual([{ range: "120-140", score: 0.6, snippet: "A second span of the same file." }]);
  });

  it("leaves the Fold row in its own interleave group, so a pinned source still gets its slot", () => {
    // The third consequence in #677: the merged row's base provider stayed
    // `fts5`, so the fold group lost its only member and the priority the
    // #676 fix gives a pinned source had nothing to place. The priority is
    // the named source's row tag.
    const ordered = interleaveResults(deduplicateResults([fts5Row(), foldRow()]), new Set(["fold:player-one-docs"]));

    expect(ordered.map((r) => r.provider)).toEqual(["fold:player-one-docs", "fts5"]);
  });

  it("still merges two rows of the SAME file, line facts preserved", () => {
    // The control. A same-file pair never took the snippet branch and must
    // not start to: `mergeSameFileResults` is what keeps the span, the
    // sections and the better score on one row. The same file is one source's
    // path (#774), so both rows come from the one Fold project: a rangeless
    // whole-file hit and a ranged one.
    const rangeless: UnifiedResult = {
      provider: "fold:player-one-docs",
      path: "library/docs/technical/reference/configuration.md",
      snippet: `${SHARED_OPENING} The whole-file summary of the same file.`,
    };
    const ranged: UnifiedResult = {
      provider: "fold:player-one-docs",
      path: "library/docs/technical/reference/configuration.md:71-95",
      snippet: `${SHARED_OPENING} The Fold copy of the same file.`,
      score: 0.68,
      filePath: "library/docs/technical/reference/configuration.md",
      lineStart: 71,
      lineEnd: 95,
      sections: [{ range: "120-140", score: 0.6 }],
    };

    const out = deduplicateResults([rangeless, ranged]);

    expect(out).toHaveLength(1);
    expect(out[0].path).toBe("library/docs/technical/reference/configuration.md:71-95");
    expect(out[0].provider).toBe("fold:player-one-docs");
    expect(out[0].score).toBe(0.68);
    expect(out[0].lineStart).toBe(71);
    expect(out[0].sections).toEqual([{ range: "120-140", score: 0.6 }]);
  });
});

describe("snippet dedup collapses genuinely identical content", () => {
  /** One boilerplate paragraph, copied verbatim into two different files. */
  const BOILERPLATE =
    "This file is generated by the flow compiler. Do not edit it by hand; regenerate it from the source flow instead.";

  it("keeps one row, the higher-scored one, with the other's provider tag", () => {
    const weaker: UnifiedResult = { provider: "fts5", path: "workspaces/main/flows/a.md", snippet: BOILERPLATE };
    const stronger: UnifiedResult = {
      provider: "fold:player-one-docs",
      path: "library/docs/flows/b.md",
      snippet: BOILERPLATE,
      score: 0.42,
    };

    const out = deduplicateResults([weaker, stronger]);

    expect(out).toHaveLength(1);
    // The survivor's own facts, not the incumbent's.
    expect(out[0].path).toBe("library/docs/flows/b.md");
    expect(out[0].score).toBe(0.42);
    // ...and the strand that lost is still named on the row. #676's accounting
    // splits this tag on `+` to decide whether a source was displayed, so a
    // collapsed row is counted as shown-and-merged, never as trimmed away.
    expect(out[0].provider).toBe("fold:player-one-docs+fts5");
    expect(out[0].provider.split("+")).toContain("fts5");
  });

  it("keeps the incumbent when it scores higher, and tags it", () => {
    const stronger: UnifiedResult = {
      provider: "fold:player-one-docs",
      path: "library/docs/flows/b.md",
      snippet: BOILERPLATE,
      score: 0.42,
    };
    const weaker: UnifiedResult = {
      provider: "fts5",
      path: "workspaces/main/flows/a.md",
      snippet: BOILERPLATE,
      score: 0.1,
    };

    const out = deduplicateResults([stronger, weaker]);

    expect(out).toHaveLength(1);
    expect(out[0].path).toBe("library/docs/flows/b.md");
    expect(out[0].provider).toBe("fold:player-one-docs+fts5");
  });

  it("prefers the copy carrying line information when the scores tie", () => {
    const flat: UnifiedResult = { provider: "fts5", path: "workspaces/main/flows/a.md", snippet: BOILERPLATE };
    const ranged: UnifiedResult = {
      provider: "fold:player-one-docs",
      path: "library/docs/flows/b.md:12-40",
      snippet: BOILERPLATE,
      lineStart: 12,
      lineEnd: 40,
    };

    const out = deduplicateResults([flat, ranged]);

    expect(out).toHaveLength(1);
    expect(out[0].path).toBe("library/docs/flows/b.md:12-40");
    expect(out[0].lineStart).toBe(12);
  });

  it("carries the collapsed row's query provenance onto the survivor", () => {
    const weaker: UnifiedResult = {
      provider: "fts5",
      path: "workspaces/main/flows/a.md",
      snippet: BOILERPLATE,
      queryMatches: [{ angle: 0, score: 0.3 }],
    };
    const stronger: UnifiedResult = {
      provider: "fold:player-one-docs",
      path: "library/docs/flows/b.md",
      snippet: BOILERPLATE,
      score: 0.42,
      queryMatches: [{ angle: 1, score: 0.42 }],
    };

    const out = deduplicateResults([weaker, stronger]);

    expect(out).toHaveLength(1);
    expect(out[0].queryMatches).toEqual([
      { angle: 0, score: 0.3 },
      { angle: 1, score: 0.42 },
    ]);
  });

  it("never collapses on a snippet too short to identify anything", () => {
    // Under the 30-character floor the content says nothing about identity;
    // two files keep their rows however identical the words are.
    const short = "Generated file.";
    const out = deduplicateResults([
      { provider: "fts5", path: "a.md", snippet: short },
      { provider: "fold:player-one-docs", path: "b.md", snippet: short, score: 0.9 },
    ]);

    expect(out).toHaveLength(2);
  });

  it("never collapses compaction reports, whose prose repeats by nature", () => {
    // Compaction histories are distinct operation records addressed by their
    // own entry paths. Identical prose across two of them is expected.
    const out = deduplicateResults([
      {
        provider: "fts5",
        type: "compaction_report",
        path: "session:agent:main:aa:one#entry-4",
        snippet: BOILERPLATE,
      },
      {
        provider: "fts5",
        type: "compaction_report",
        path: "session:agent:main:aa:two#entry-9",
        snippet: BOILERPLATE,
      },
    ]);

    expect(out).toHaveLength(2);
  });
});

describe("a path names a file only inside its own source (#774)", () => {
  /** Memory Spaces are engram-shaped, so two of them share file names. */
  function spaceRow(space: string, overrides: Partial<UnifiedResult> = {}): UnifiedResult {
    return {
      provider: `fold:${space}`,
      path: "memory.md:1-20",
      filePath: "memory.md",
      lineStart: 1,
      lineEnd: 20,
      snippet: `What the ${space} Space remembers about the payment run, in its own words.`,
      score: 0.7,
      ...overrides,
    };
  }

  it("keeps two Spaces' memory.md as two rows, each on its own source with its own text", () => {
    const out = deduplicateResults([
      spaceRow("space-a", { score: 0.8 }),
      spaceRow("space-b", { path: "memory.md:5-30", lineStart: 5, lineEnd: 30, score: 0.6 }),
    ]);

    expect(out).toHaveLength(2);
    expect(out.map((r) => r.provider)).toEqual(["fold:space-a", "fold:space-b"]);
    expect(out.map((r) => r.path)).toEqual(["memory.md:1-20", "memory.md:5-30"]);
    expect(out[0].snippet).toContain("space-a");
    expect(out[1].snippet).toContain("space-b");
    // Neither row borrowed the other's span: the old merge added B's range to
    // A's row as a section.
    expect(out.map((r) => r.sections)).toEqual([undefined, undefined]);
  });

  it("still merges two hits of one file from the same source", () => {
    const out = deduplicateResults([
      spaceRow("space-a", { score: 0.8 }),
      spaceRow("space-a", { path: "memory.md:40-60", lineStart: 40, lineEnd: 60, score: 0.5 }),
    ]);

    expect(out).toHaveLength(1);
    expect(out[0].provider).toBe("fold:space-a");
    expect(out[0].path).toBe("memory.md:1-20");
    expect(out[0].sections).toEqual([{ range: ":40-60", score: 0.5 }]);
  });

  it("merges one source's file across two query angles, and keeps two sources apart there too", () => {
    const merged = aggregateQueryBuckets([[spaceRow("space-a")], [spaceRow("space-a", { score: 0.6 })]]);
    expect(merged).toHaveLength(1);
    expect(merged[0].queryMatches).toEqual([
      { angle: 0, score: 0.7 },
      { angle: 1, score: 0.6 },
    ]);

    const apart = aggregateQueryBuckets([[spaceRow("space-a")], [spaceRow("space-b")]]);
    expect(apart.map((r) => r.provider)).toEqual(["fold:space-a", "fold:space-b"]);
  });

  it("reads a merged row's source from the tag it lists first, the row whose path it carries", () => {
    // A row the first pass collapsed wears `fold:space-a+fts5`; the second
    // pass must still see it as space-a's memory.md. The other angle found a
    // different span with different text, so only the file key can join them.
    const collapsed = spaceRow("space-a", { provider: "fold:space-a+fts5" });
    const otherSpan = spaceRow("space-a", {
      path: "memory.md:40-60",
      lineStart: 40,
      lineEnd: 60,
      snippet: "A later span of the same memory.md, which only the second query found.",
      score: 0.6,
    });
    const out = aggregateQueryBuckets([[collapsed], [otherSpan]]);

    expect(out).toHaveLength(1);
    expect(out[0].provider.split("+")[0]).toBe("fold:space-a");
    expect(out[0].sections).toEqual([{ range: ":40-60", score: 0.6 }]);
  });

  it("collapses identical text in two Spaces by the #677 rule, keeping the survivor's own source first", () => {
    // Identical content is one result whatever file holds it (#677). The
    // survivor keeps its own path and source, and the other Space stays named
    // on its tag, so nothing is shown under the wrong Space.
    const text = "This Space follows the engram layout: memory.md, then concepts, then events.";
    const out = deduplicateResults([
      spaceRow("space-a", { snippet: text, score: 0.5 }),
      spaceRow("space-b", { snippet: text, score: 0.9 }),
    ]);

    expect(out).toHaveLength(1);
    expect(out[0].provider).toBe("fold:space-b+fold:space-a");
    expect(out[0].score).toBe(0.9);
  });
});
