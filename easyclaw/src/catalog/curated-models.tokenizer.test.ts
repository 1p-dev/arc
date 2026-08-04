import { describe, expect, it } from "vitest";
import {
  ANTHROPIC_TOKENIZER_4_7_PLUS,
  ANTHROPIC_TOKENIZER_PRE_4_7,
  CURATED,
  curatedTokenizerFamily,
  sharesTokenizerFamily,
} from "./curated-models.js";

const allRows = Object.values(CURATED).flat();
const anthropicRows = allRows.filter((row) => row.provider === "anthropic");

describe("tokenizer family catalogue invariants", () => {
  it("every Anthropic row declares its family explicitly", () => {
    // Anthropic is the one provider we KNOW ships two tokenizers, so an absent
    // value here is a bug rather than a safe default: a new row would silently
    // land in the bare "anthropic" family and stop transferring measurements
    // to and from every sibling.
    expect(anthropicRows.length).toBeGreaterThan(0);
    for (const row of anthropicRows) {
      expect(
        row.tokenizerFamily,
        `${row.provider}/${row.id} is missing tokenizerFamily -- see dev-skills/models-runbook`,
      ).toBeDefined();
      expect([ANTHROPIC_TOKENIZER_PRE_4_7, ANTHROPIC_TOKENIZER_4_7_PLUS]).toContain(
        row.tokenizerFamily,
      );
    }
  });

  it("splits the Anthropic catalogue at Opus 4.7", () => {
    const familyOf = (id: string) => curatedTokenizerFamily("anthropic", id);
    expect(familyOf("claude-opus-5")).toBe(ANTHROPIC_TOKENIZER_4_7_PLUS);
    expect(familyOf("claude-fable-5")).toBe(ANTHROPIC_TOKENIZER_4_7_PLUS);
    expect(familyOf("claude-opus-4-8")).toBe(ANTHROPIC_TOKENIZER_4_7_PLUS);
    expect(familyOf("claude-sonnet-5")).toBe(ANTHROPIC_TOKENIZER_4_7_PLUS);
    expect(familyOf("claude-sonnet-4-6")).toBe(ANTHROPIC_TOKENIZER_PRE_4_7);
    expect(familyOf("claude-haiku-4-5-20251001")).toBe(ANTHROPIC_TOKENIZER_PRE_4_7);
  });

  it("does not transfer a measurement across the 4.7 boundary", () => {
    // The live incident: a Sonnet 5 measurement was reused as the thread size
    // for Haiku 4.5 and refused a switch that would have fit.
    const sonnet5 = { provider: "anthropic", id: "claude-sonnet-5" };
    const haiku45 = { provider: "anthropic", id: "claude-haiku-4-5-20251001" };
    const opus5 = { provider: "anthropic", id: "claude-opus-5" };
    const sonnet46 = { provider: "anthropic", id: "claude-sonnet-4-6" };

    expect(sharesTokenizerFamily(sonnet5, haiku45)).toBe(false);
    expect(sharesTokenizerFamily(opus5, sonnet46)).toBe(false);
    expect(sharesTokenizerFamily(sonnet5, opus5)).toBe(true);
    expect(sharesTokenizerFamily(haiku45, sonnet46)).toBe(true);
  });

  it("falls back to the provider id, so unknown rows share with nothing foreign", () => {
    // Uncurated or undeclared rows must not borrow a sibling's ratio. Falling
    // back to the provider id keeps a measurement transferable within that
    // provider's default family and nowhere else.
    expect(curatedTokenizerFamily("openai", "gpt-nonexistent-model")).toBe("openai");
    expect(
      sharesTokenizerFamily(
        { provider: "openai", id: "gpt-nonexistent-model" },
        { provider: "groq", id: "some-other-model" },
      ),
    ).toBe(false);
    expect(
      sharesTokenizerFamily(
        { provider: "anthropic", id: "claude-sonnet-5" },
        { provider: "openai", id: "gpt-nonexistent-model" },
      ),
    ).toBe(false);
  });

  it("resolves a dated snapshot id onto its base row's family", () => {
    // findCuratedRowFuzzy widens a LONGER requested id onto a shorter row id,
    // so a future dated pin inherits the family rather than dropping to the
    // provider default.
    expect(curatedTokenizerFamily("anthropic", "claude-sonnet-5-20260601")).toBe(
      ANTHROPIC_TOKENIZER_4_7_PLUS,
    );
  });

  it("leaves an undated alias of a dated row in the safe provider default", () => {
    // The widening is deliberately one-directional: the Haiku row IS the dated
    // id, so the undated alias does not resolve to it. That is the correct
    // outcome here -- it lands in the bare "anthropic" family and therefore
    // shares a family with NO explicitly declared row, so no measurement is
    // wrongly transferred. Pinning this so the safety is intentional rather
    // than incidental; do not "fix" it by widening findCuratedRowFuzzy, which
    // is shared with params, effort and system-role resolution.
    expect(curatedTokenizerFamily("anthropic", "claude-haiku-4-5")).toBe("anthropic");
    expect(
      sharesTokenizerFamily(
        { provider: "anthropic", id: "claude-haiku-4-5" },
        { provider: "anthropic", id: "claude-haiku-4-5-20251001" },
      ),
    ).toBe(false);
  });
});
