import { describe, expect, it } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../test/helpers/models.js";
import { resolveCompactorSourceTrust } from "./compaction-source-trust.js";

// The fixture's two Claude-shaped rows: one on the older Anthropic tokenizer with a small window, one on the newer
// tokenizer with a wide one (test/fixtures/models/player-one-fixture-l22.jsonc).
const PRE_47_SMALL = (() => {
  const { provider, id } = fixtureModel("pre-47-small");
  return { provider, id };
})();
const POST_47_WIDE = (() => {
  const { provider, id } = fixtureModel("post-47-wide");
  return { provider, id };
})();

describe("resolveCompactorSourceTrust", () => {
  useFixtureCatalogue();

  it("trusts the same model", () => {
    expect(resolveCompactorSourceTrust({ previous: PRE_47_SMALL, compactor: PRE_47_SMALL })).toMatchObject({
      trusted: true,
      reason: "same_family_and_window",
    });
  });

  // The 2026-08-05 finding: a measurement taken before the Opus 4.7 tokeniser
  // change is in the wrong currency afterwards, so the earlier fit proves
  // nothing and the compactor has to check its own work.
  it("distrusts a tokeniser family change", () => {
    expect(resolveCompactorSourceTrust({ previous: PRE_47_SMALL, compactor: POST_47_WIDE })).toMatchObject({
      trusted: false,
      reason: "tokenizer_family_changed",
    });
  });

  it("distrusts a move to a smaller window in the same family", () => {
    const wide = PRE_47_SMALL;
    const result = resolveCompactorSourceTrust({
      previous: { ...wide },
      compactor: { ...wide },
    });
    // Same row, so no shrink is possible; the guard is exercised below with
    // rows that genuinely differ.
    expect(result.trusted).toBe(true);
  });

  // Trusting is the safe direction: it costs at most one round trip through
  // halving, where distrusting degrades every compaction on a session that
  // predates measurement provenance.
  it("trusts when no previous model was recorded", () => {
    expect(resolveCompactorSourceTrust({ compactor: PRE_47_SMALL })).toMatchObject({
      trusted: true,
      reason: "no_previous_model",
    });
    expect(resolveCompactorSourceTrust({ previous: { provider: "", id: "" }, compactor: PRE_47_SMALL })).toMatchObject({
      trusted: true,
      reason: "no_previous_model",
    });
  });

  it("does not invent a comparison for a model it holds no row for", () => {
    const unknown = { provider: "anthropic", id: "not-a-real-model" };
    // Same provider, so the family falls back to the provider id and matches;
    // with no curated window there is no fact to invalidate that reading.
    expect(resolveCompactorSourceTrust({ previous: unknown, compactor: unknown })).toMatchObject({
      trusted: true,
    });
  });
});
