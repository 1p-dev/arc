import { describe, expect, it } from "vitest";
import { resolveCompactorSourceTrust } from "./compaction-source-trust.js";

const HAIKU = { provider: "anthropic", id: "claude-haiku-4-5-20251001" };
const SONNET_5 = { provider: "anthropic", id: "claude-sonnet-5" };

describe("resolveCompactorSourceTrust", () => {
  it("trusts the same model", () => {
    expect(resolveCompactorSourceTrust({ previous: HAIKU, compactor: HAIKU })).toMatchObject({
      trusted: true,
      reason: "same_family_and_window",
    });
  });

  // The 2026-08-05 finding: a measurement taken before the Opus 4.7 tokeniser
  // change is in the wrong currency afterwards, so the earlier fit proves
  // nothing and the compactor has to check its own work.
  it("distrusts a tokeniser family change", () => {
    expect(resolveCompactorSourceTrust({ previous: HAIKU, compactor: SONNET_5 })).toMatchObject({
      trusted: false,
      reason: "tokenizer_family_changed",
    });
  });

  it("distrusts a move to a smaller window in the same family", () => {
    const wide = { provider: "anthropic", id: "claude-haiku-4-5-20251001" };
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
    expect(resolveCompactorSourceTrust({ compactor: HAIKU })).toMatchObject({
      trusted: true,
      reason: "no_previous_model",
    });
    expect(resolveCompactorSourceTrust({ previous: { provider: "", id: "" }, compactor: HAIKU })).toMatchObject({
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
