import { describe, expect, it } from "vitest";
import { bandTrim } from "../../runtime/src/search/context-search-providers.js";
import { orderAndCapFoldResults } from "../../runtime/src/search/context-search-rank.js";
import {
  FOLD_BAND_SLACK,
  FOLD_FINAL_CAP,
  type UnifiedResult,
} from "../../runtime/src/search/context-search-shared.js";

function fold(path: string, score: number | undefined, provider = "fold:mai"): UnifiedResult {
  return {
    provider,
    type: "file",
    path,
    snippet: path,
    ...(score === undefined ? {} : { score }),
  } as UnifiedResult;
}

describe("Fold band trim", () => {
  it("keeps a band whole only up to the slack past the cap", () => {
    // Thirteen hits within one 0.05 band: "make a new haiku job" on mai,
    // 2026-09-16. The cap was 3 and the answer carried all thirteen.
    const hits = Array.from({ length: 13 }, (_, i) => fold(`f${i}`, 0.76 - i * 0.003));
    const out = bandTrim(hits, 3);
    expect(out.length).toBe(3 + FOLD_BAND_SLACK);
    expect(out.map((r) => r.path)).toEqual(["f0", "f1", "f2", "f3", "f4"]);
  });

  it("stops at a band edge below the cap rather than pulling the next band in", () => {
    const hits = [
      fold("a", 0.9),
      fold("b", 0.89),
      fold("c", 0.6),
      fold("d", 0.59),
      fold("e", 0.58),
    ];
    expect(bandTrim(hits, 3).map((r) => r.path)).toEqual(
      ["a", "b", "c", "d", "e"].slice(0, 3 + FOLD_BAND_SLACK),
    );
    expect(bandTrim(hits, 2).map((r) => r.path)).toEqual(["a", "b"]);
  });

  it("fills with unscored rows only up to the cap", () => {
    const hits = [
      fold("a", 0.9),
      fold("u1", undefined),
      fold("u2", undefined),
      fold("u3", undefined),
    ];
    expect(bandTrim(hits, 2).map((r) => r.path)).toEqual(["a", "u1"]);
  });
});

describe("Fold rows on the merged result", () => {
  it("orders Fold-only rows by best score across queries and caps them in place", () => {
    const q = (path: string, scores: number[]): UnifiedResult => ({
      ...fold(path, scores[0]),
      queryMatches: scores.map((score, angle) => ({ angle, score })),
    });
    const results: UnifiedResult[] = [
      { provider: "fts5:skill", type: "skill", path: "skill-a", snippet: "" } as UnifiedResult,
      q("f-low", [0.71]),
      q("f-top", [0.72, 0.79]),
      { provider: "tools", type: "plugin", path: "job_create", snippet: "" } as UnifiedResult,
      q("f-mid", [0.75]),
      ...Array.from({ length: 8 }, (_, i) => q(`f-tail${i}`, [0.7])),
    ];
    const out = orderAndCapFoldResults(results);
    const paths = out.map((r) => r.path);
    expect(paths[0]).toBe("skill-a");
    expect(paths.slice(1, 4)).toEqual(["f-top", "f-mid", "f-low"]);
    expect(paths).toContain("job_create");
    expect(out.filter((r) => r.provider === "fold:mai").length).toBe(FOLD_FINAL_CAP);
  });

  it("leaves rows other providers also found where they are", () => {
    const shared = fold("shared", 0.5, "fts5:sessions+fold:mai");
    const results = [shared, fold("a", 0.9), fold("b", 0.8)];
    expect(orderAndCapFoldResults(results).map((r) => r.path)).toEqual(["shared", "a", "b"]);
  });
});
