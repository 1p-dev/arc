import { describe, expect, it } from "vitest";
import { boundedEditDistance, closestSearchableSource, type SearchableSourceHintCandidate } from "./close-match.js";

const HOST = "arc.example.com";
const FOLD_HOST = "fold.example.com";

const DIV_UI: SearchableSourceHintCandidate = {
  ref: `arc://${HOST}/11111111-7d04-4cab-86df-dffa45c8eda7`,
  slug: "div-ui",
};
const DIV_RUNTIME: SearchableSourceHintCandidate = {
  ref: `arc://${HOST}/22222222-2c82-4296-b924-f53ff0583169`,
  slug: "div-runtime",
};
const REPO_PLAN: SearchableSourceHintCandidate = {
  ref: `fold-community://${FOLD_HOST}/33333333-454d-463e-8160-396d082bb83c`,
};
const WORKSPACE: SearchableSourceHintCandidate = {
  ref: "fold:design-docs",
};

const CANDIDATES: SearchableSourceHintCandidate[] = [DIV_UI, DIV_RUNTIME, REPO_PLAN, WORKSPACE];

describe("boundedEditDistance", () => {
  it("counts substitutions, insertions, deletions and adjacent transpositions within maxDist", () => {
    expect(boundedEditDistance("7d04", "7d04", 2)).toBe(0);
    expect(boundedEditDistance("7d44", "7d04", 2)).toBe(1);
    expect(boundedEditDistance("7d4a", "7d04", 2)).toBe(2);
    expect(boundedEditDistance("b294", "b924", 2)).toBe(1);
    expect(boundedEditDistance("dffa5c8eda7", "dffa45c8eda7", 2)).toBe(1);
    expect(boundedEditDistance("f53ff50583169", "f53ff0583169", 2)).toBe(1);
    expect(boundedEditDistance("abcd", "wxyz", 2)).toBe(3);
  });
});

describe("closestSearchableSource", () => {
  it.each([
    ["1-char UUID substitution", `arc://${HOST}/11111111-7d44-4cab-86df-dffa45c8eda7`, DIV_UI],
    ["2-char UUID substitution", `arc://${HOST}/11111111-7d4a-4cab-86df-dffa45c8eda7`, DIV_UI],
    ["1-char UUID deletion", `arc://${HOST}/11111111-7d04-4cab-86df-dffa5c8eda7`, DIV_UI],
    ["UUID adjacent transposition", `arc://${HOST}/22222222-2c82-4296-b294-f53ff0583169`, DIV_RUNTIME],
    ["1-char UUID insertion", `arc://${HOST}/22222222-2c82-4296-b924-f53ff50583169`, DIV_RUNTIME],
    ["fold-community UUID typo", `fold-community://${FOLD_HOST}/33333333-4545-463e-8160-396d082bb83c`, REPO_PLAN],
    ["bare slug transposition", "div-iu", DIV_UI],
    ["fold:<slug> typo", "fold:div-iu", DIV_UI],
    ["workspace source id typo", "fold:design-doc", WORKSPACE],
  ])("suggests the unique close match for %s", (_label, input, expected) => {
    expect(closestSearchableSource(input, CANDIDATES)).toEqual(expected);
  });

  it("returns null for foreign hosts, unrelated names, ties, edits past the bound, and oversized inputs", () => {
    // Different host must never match a local ref even with an identical UUID.
    expect(
      closestSearchableSource("arc://other.example.com/11111111-7d44-4cab-86df-dffa45c8eda7", CANDIDATES),
    ).toBeNull();
    // Unrelated name stays silent.
    expect(closestSearchableSource("fold:nothing-here", CANDIDATES)).toBeNull();
    // Past max edit distance (4 distinct hex digits changed: 7d04 -> aaaa).
    expect(closestSearchableSource(`arc://${HOST}/11111111-aaaa-4cab-86df-dffa45c8eda7`, CANDIDATES)).toBeNull();
    // Ambiguous tie between two equidistant reachable candidates returns null.
    expect(closestSearchableSource("fold:team-c", [{ ref: "fold:team-a" }, { ref: "fold:team-b" }])).toBeNull();
    // Oversized input is rejected immediately.
    expect(closestSearchableSource("a".repeat(300), CANDIDATES)).toBeNull();
  });

  it("stays bounded on long candidate lists", () => {
    const refFor = (i: number) => {
      const hex = ((i * 0x9e3779b1) >>> 0).toString(16).padStart(8, "0");
      return `arc://${HOST}/${hex}-${hex.slice(0, 4)}-4000-8000-${hex}${hex.slice(0, 4)}`;
    };
    const many: SearchableSourceHintCandidate[] = Array.from({ length: 600 }, (_, i) => ({
      ref: refFor(i),
      slug: `space-${i}`,
    }));
    const flipLast = (ref: string) => `${ref.slice(0, -1)}${ref.at(-1) === "a" ? "b" : "a"}`;
    // Entry 10 is within the 500-candidate bound; entry 550 is past the cap.
    expect(closestSearchableSource(flipLast(many[10].ref), many)).toEqual(many[10]);
    expect(closestSearchableSource(flipLast(many[550].ref), many)).toBeNull();
  });
});
