import { describe, expect, it } from "vitest";

import { SYNONYMS, buildIdf, scoreTemplate } from "../../easyclaw/src/agents/forge/template-search.js";
import type { ForgeTemplateLite } from "../../easyclaw/src/agents/template-registry.js";

/**
 * CHUNK 13 PIN -- the two exports of `forge-templates.ts` that nothing
 * exercised: `buildIdf` and `SYNONYMS`. 51 cases across four suites covered the
 * other seven.
 *
 * Both are ranking behaviour, which is the kind that degrades silently: a
 * broken IDF or a dropped synonym does not throw, it just puts the wrong
 * template first, and the operator sees a Forge search that "isn't very good"
 * rather than a failure.
 *
 * IDF is what stops a token every template contains from deciding the ranking.
 * The weights it scales are the field tiers in `bestFieldHit` -- title/name/id
 * 5, search aliases 4, description/strengths/category/domain 3, capabilities
 * and skills 2 -- so a common word scoring 5 against every row would drown a
 * rare word scoring 3 against one.
 */

function template(over: Partial<ForgeTemplateLite> = {}): ForgeTemplateLite {
  return {
    id: "t",
    name: "t",
    title: "t",
    domain: "",
    description: "",
    emoji: "",
    category: "",
    source: "bundled",
    ...over,
  } as ForgeTemplateLite;
}

describe("buildIdf", () => {
  it("gives a token no template matches the full weight", () => {
    // df = 0 -> 1. A raw token that missed everywhere must not be penalised,
    // because scoreTemplate keys idf on the ORIGINAL token even when the hit
    // came from a synonym; discounting it would double-penalise the synonym.
    const idf = buildIdf([template({ title: "alpha" }), template({ title: "beta" })], ["zzz"]);
    expect(idf("zzz")).toBe(1);
  });

  it("gives a token exactly one template matches the full weight", () => {
    const idf = buildIdf([template({ title: "alpha" }), template({ title: "beta" })], ["alpha"]);
    expect(idf("alpha")).toBe(1);
  });

  it("discounts a token that matches many templates", () => {
    const templates = Array.from({ length: 10 }, (_, i) =>
      template({ id: `t${i}`, title: `agent ${i}` }),
    );
    const idf = buildIdf(templates, ["agent", "7"]);
    // "agent" is in all ten; "7" is in one.
    expect(idf("agent")).toBeLessThan(1);
    expect(idf("7")).toBe(1);
    expect(idf("agent")).toBeGreaterThan(0);
  });

  it("is monotonic: the more templates a token hits, the lower its weight", () => {
    const templates = Array.from({ length: 12 }, (_, i) =>
      template({
        id: `t${i}`,
        // "common" in all twelve, "half" in six, "rare" in two.
        title: `common ${i < 6 ? "half" : ""} ${i < 2 ? "rare" : ""}`.trim(),
      }),
    );
    const idf = buildIdf(templates, ["common", "half", "rare"]);
    expect(idf("common")).toBeLessThan(idf("half"));
    expect(idf("half")).toBeLessThan(idf("rare"));
    expect(idf("rare")).toBeLessThanOrEqual(1);
  });

  it("never exceeds 1, so it can only ever discount", () => {
    const templates = Array.from({ length: 20 }, (_, i) => template({ id: `t${i}`, title: "x" }));
    const idf = buildIdf(templates, ["x", "unseen"]);
    for (const tok of ["x", "unseen"]) expect(idf(tok)).toBeLessThanOrEqual(1);
  });

  it("returns a constant 1 for an empty corpus rather than dividing by zero", () => {
    const idf = buildIdf([], ["anything"]);
    expect(idf("anything")).toBe(1);
  });

  it("actually changes the ranking it feeds", () => {
    // The point of the whole function, asserted end to end: without idf the
    // template matching the COMMON word by title (weight 5) outranks the one
    // matching the RARE word by description (weight 3). With idf the rare hit
    // wins. If this ever flips, Forge search has quietly regressed to
    // "whatever says 'agent' in its title".
    const corpus: ForgeTemplateLite[] = [
      ...Array.from({ length: 9 }, (_, i) =>
        template({ id: `common${i}`, title: "agent helper" }),
      ),
      template({ id: "rare", title: "zzz", description: "kubernetes" }),
    ];
    const tokens = ["agent", "kubernetes"];
    const idf = buildIdf(corpus, tokens);

    const commonRow = corpus[0]!;
    const rareRow = corpus.at(-1)!;

    expect(scoreTemplate(commonRow, tokens, true)).toBeGreaterThan(
      scoreTemplate(rareRow, tokens, true),
    );
    expect(scoreTemplate(rareRow, tokens, true, idf)).toBeGreaterThan(
      scoreTemplate(commonRow, tokens, true, idf),
    );
  });
});

describe("SYNONYMS", () => {
  it("maps every key to a non-empty list of distinct lowercase terms", () => {
    const entries = Object.entries(SYNONYMS);
    expect(entries.length).toBeGreaterThan(0);
    for (const [key, values] of entries) {
      expect(key, `${key} must be lowercase`).toBe(key.toLowerCase());
      expect(values.length, `${key} has no synonyms`).toBeGreaterThan(0);
      expect(new Set(values).size, `${key} repeats a synonym`).toBe(values.length);
      for (const value of values) {
        expect(value, `${key} -> ${value} must be lowercase`).toBe(value.toLowerCase());
        expect(value, `${key} lists itself`).not.toBe(key);
      }
    }
  });

  it("lets a synonym qualify a template the raw token misses, at a discount", () => {
    const [key, values] = Object.entries(SYNONYMS)[0]!;
    const synonym = values[0]!;
    const direct = template({ title: "zzz", description: key });
    const viaSynonym = template({ title: "zzz", description: synonym });

    // The raw token misses `viaSynonym` entirely; the synonym rescues it.
    expect(scoreTemplate(viaSynonym, [key], true)).toBeGreaterThan(0);
    // And it scores BELOW the direct hit: a synonym is one weight tier down.
    expect(scoreTemplate(viaSynonym, [key], true)).toBeLessThan(
      scoreTemplate(direct, [key], true),
    );
  });

  it("a synonym hit alone does not clear the strict primary gate", () => {
    // Strict mode requires a primary-field hit (weight >= 3). A synonym match
    // on a description scores 3 - 1 = 2, so it qualifies only in relaxed mode
    // -- which is what the Forge matching flow asks for and ordinary search
    // does not.
    const [key, values] = Object.entries(SYNONYMS)[0]!;
    const viaSynonym = template({ title: "zzz", description: values[0]! });
    expect(scoreTemplate(viaSynonym, [key], false)).toBe(0);
    expect(scoreTemplate(viaSynonym, [key], true)).toBeGreaterThan(0);
  });
});
