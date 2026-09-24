import { describe, expect, it } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../test/helpers/models.js";
import { CURATED, curatedTokenizerFamily, sharesTokenizerFamily } from "./curated-models.js";

describe("tokenizer family catalogue invariants", () => {
  const allRows = Object.values(CURATED).flat();

  it("every row names its family, and the lookup answers it", () => {
    for (const row of allRows) {
      expect(row.tokenizerFamily, `${row.provider}/${row.id}`).toBeTruthy();
      expect(curatedTokenizerFamily(row.provider, row.id), `${row.provider}/${row.id}`).toBe(row.tokenizerFamily);
    }
  });

  it("puts every Anthropic row on one side of the Opus 4.7 split", () => {
    // Anthropic is the one provider we KNOW ships two tokenizers, so its rows
    // name at most two families: a row on a third would silently stop
    // transferring measurements to and from every sibling. See
    // dev-skills/models-runbook. The families are the rows' own names.
    const anthropicRows = allRows.filter((row) => row.provider === "anthropic");
    expect(anthropicRows.length).toBeGreaterThan(0);
    const families = new Set(anthropicRows.map((row) => row.tokenizerFamily));
    expect(families.size).toBeGreaterThan(0);
    expect(families.size).toBeLessThanOrEqual(2);
  });

  it("shares a family between two rows exactly when they name the same one", () => {
    // Pairwise over the shipped rows: a measurement transfers within a family
    // and never across (the live incident: a Sonnet 5 measurement was reused
    // for Haiku 4.5 and refused a switch that would have fit).
    for (const a of allRows) {
      for (const b of allRows) {
        expect(sharesTokenizerFamily(a, b), `${a.provider}/${a.id} ~ ${b.provider}/${b.id}`).toBe(
          a.tokenizerFamily === b.tokenizerFamily,
        );
      }
    }
  });
});

describe("tokenizer family lookups", () => {
  useFixtureCatalogue();

  it("does not transfer a measurement across families on one provider", () => {
    const flagship = fixtureModel("api-flagship");
    const thinker = fixtureModel("api-thinker");
    const mini = fixtureModel("api-mini");
    expect(flagship.provider).toBe(thinker.provider);
    expect(sharesTokenizerFamily(flagship, thinker)).toBe(false);
    expect(sharesTokenizerFamily(flagship, mini)).toBe(true);
  });

  it("falls back to the provider id, so unknown rows share with nothing foreign", () => {
    // Uncurated or undeclared rows must not borrow a sibling's ratio. Falling
    // back to the provider id keeps a measurement transferable within that
    // provider's default family and nowhere else.
    const flagship = fixtureModel("api-flagship");
    expect(curatedTokenizerFamily(flagship.provider, "not-a-real-model")).toBe(flagship.provider);
    expect(
      sharesTokenizerFamily(
        { provider: flagship.provider, id: "not-a-real-model" },
        { provider: "another-provider", id: "some-other-model" },
      ),
    ).toBe(false);
    expect(
      sharesTokenizerFamily(fixtureModel("api-thinker"), { provider: flagship.provider, id: "not-a-real-model" }),
    ).toBe(false);
  });

  it("resolves a dated snapshot id onto its base row's family", () => {
    // The lookup widens a LONGER requested id onto a shorter row id, so a
    // future dated pin inherits the family rather than dropping to the
    // provider default.
    const thinker = fixtureModel("api-thinker");
    expect(curatedTokenizerFamily(thinker.provider, `${thinker.id}-20991231`)).toBe(thinker.row.tokenizerFamily);
  });

  it("leaves an undated alias of a dated row in the safe provider default", () => {
    // The widening is deliberately one-directional: when the row IS the dated
    // id, the undated alias does not resolve to it. That is the correct
    // outcome -- it lands in the bare provider family and therefore shares a
    // family with NO explicitly declared row, so no measurement is wrongly
    // transferred. Pinned so the safety is intentional rather than incidental;
    // do not "fix" it by widening the lookup, which is shared with params,
    // effort and system-role resolution.
    const dated = fixtureModel("api-snapshot-20260115");
    const alias = dated.id.replace(/-\d{8}$/, "");
    expect(alias).not.toBe(dated.id);
    expect(curatedTokenizerFamily(dated.provider, alias)).toBe(dated.provider);
    expect(sharesTokenizerFamily({ provider: dated.provider, id: alias }, dated)).toBe(false);
  });
});
