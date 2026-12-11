import { describe, expect, it } from "vitest";
import type { EffortSpec } from "../../catalog/catalogue-format.js";
import { limitEffortSpecForRouterId } from "../../catalog/effort-ladder.js";
import {
  foldEffortVariantEntries,
  parseEffortVariantId,
  stripEffortFromModelName,
  type FoldableModelRow,
} from "./effort-variant-folding.js";

const GEMINI_3_LEVELS: EffortSpec = {
  levels: ["low", "medium", "high"],
  native: "high",
  default: "high",
};

const GEMINI_4_LEVELS: EffortSpec = {
  levels: ["low", "medium", "high", "xhigh"],
  native: "high",
  default: "high",
};

const CLAUDE_FULL: EffortSpec = {
  levels: ["low", "medium", "high", "xhigh", "max", "adaptive"],
  native: "adaptive",
  default: "high",
  adaptive: true,
};

describe("effort-out-of-model-names: parsing & stripping", () => {
  it("strips bracketed and parenthesised effort words while keeping non-effort qualifiers", () => {
    expect(stripEffortFromModelName("Gemini 4 Neon (XHigh)")).toBe("Gemini 4 Neon");
    expect(stripEffortFromModelName("Gemini 4 Neon (High)")).toBe("Gemini 4 Neon");
    expect(stripEffortFromModelName("Claude Opus 5.5 (Medium)")).toBe("Claude Opus 5.5");
    expect(stripEffortFromModelName("Claude Opus 5.5 (Low)")).toBe("Claude Opus 5.5");
    expect(stripEffortFromModelName("Claude Opus 4.6 (Thinking)")).toBe("Claude Opus 4.6");
    expect(stripEffortFromModelName("Gemini 4 Neon [xhigh]")).toBe("Gemini 4 Neon");
    expect(stripEffortFromModelName("Gemini 4 Hydrogen (Tiered) (XHigh)")).toBe("Gemini 4 Hydrogen (Tiered)");

    // Non-effort qualifiers must stay untouched.
    expect(stripEffortFromModelName("Gemini 3.8 Flash (Tiered)")).toBe("Gemini 3.8 Flash (Tiered)");
    expect(stripEffortFromModelName("Gemini 3.1 Flash Image (Nano Banana 2)")).toBe(
      "Gemini 3.1 Flash Image (Nano Banana 2)",
    );
    expect(stripEffortFromModelName("Gemini 3.1 Pro (Custom Tools)")).toBe("Gemini 3.1 Pro (Custom Tools)");
    expect(stripEffortFromModelName("Kimi K3 (subscription)")).toBe("Kimi K3 (subscription)");
  });

  it("parses dash and parenthesised effort suffixes while keeping -tiered distinct", () => {
    expect(parseEffortVariantId("gemini-4-neon-xhigh")).toEqual({
      baseId: "gemini-4-neon",
      effort: "xhigh",
      kind: "ceiling",
    });
    expect(parseEffortVariantId("gemini-4-hydrogen-tiered-xhigh")).toEqual({
      baseId: "gemini-4-hydrogen-tiered",
      effort: "xhigh",
      kind: "ceiling",
    });
    expect(parseEffortVariantId("claude-opus-5-5(high)")).toEqual({
      baseId: "claude-opus-5-5",
      effort: "high",
      kind: "pinned",
    });
    expect(parseEffortVariantId("gemini-3.8-flash-tiered")).toEqual({
      baseId: "gemini-3.8-flash-tiered",
    });
  });
});

describe("effort-out-of-model-names: Option A folding & strict (provider, upstream) boundaries", () => {
  it("folds live Antigravity -low/-medium/-high/-xhigh siblings into one row with Option A effortVariants", () => {
    const rows: FoldableModelRow[] = [
      {
        provider: "google-antigravity",
        id: "gemini-4-neon-low",
        name: "gemini-4-neon-low",
        canonicalRef: "google/gemini-4-neon",
        effort: { levels: ["low"], native: "low", default: "low" },
      },
      {
        provider: "google-antigravity",
        id: "gemini-4-neon-medium",
        name: "Gemini 4 Neon (Medium)",
        canonicalRef: "google/gemini-4-neon",
        effort: { levels: ["low", "medium"], native: "medium", default: "medium" },
      },
      {
        provider: "google-antigravity",
        id: "gemini-4-neon-high",
        name: "Gemini 4 Neon (High)",
        canonicalRef: "google/gemini-4-neon",
        effort: GEMINI_3_LEVELS,
      },
      {
        provider: "google-antigravity",
        id: "gemini-4-neon-xhigh",
        name: "Gemini 4 Neon (XHigh)",
        canonicalRef: "google/gemini-4-neon",
        effort: GEMINI_4_LEVELS,
      },
    ];

    const { folded, groupByMemberKey } = foldEffortVariantEntries(rows);
    expect(folded).toHaveLength(1);
    expect(folded[0]).toMatchObject({
      provider: "google-antigravity",
      id: "gemini-4-neon-xhigh",
      name: "Gemini 4 Neon",
      effort: {
        levels: ["low", "medium", "high", "xhigh"],
      },
      effortVariants: {
        low: "gemini-4-neon-low",
        medium: "gemini-4-neon-medium",
        high: "gemini-4-neon-high",
        xhigh: "gemini-4-neon-xhigh",
      },
      foldedIds: ["gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-neon-xhigh"],
    });

    // Saved sibling ref lookup via groupByMemberKey returns the exact same clean name and full combined ladder.
    const savedHigh = groupByMemberKey.get("google-antigravity::gemini-4-neon-high");
    expect(savedHigh?.name).toBe("Gemini 4 Neon");
    expect(savedHigh?.effort?.levels).toEqual(["low", "medium", "high", "xhigh"]);
    expect(savedHigh?.effortVariants?.xhigh).toBe("gemini-4-neon-xhigh");
  });

  it("prefers bare id when present in the same upstream, else lowest covering ceiling for gaps", () => {
    const withBare: FoldableModelRow[] = [
      {
        provider: "google-antigravity",
        id: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        canonicalRef: "anthropic/claude-opus-5-5",
        effort: { levels: ["low", "medium", "high"], native: "high", default: "high" },
      },
      {
        provider: "google-antigravity",
        id: "claude-opus-5-5-medium",
        name: "Claude Opus 5.5 (Medium)",
        canonicalRef: "anthropic/claude-opus-5-5",
        effort: { levels: ["low", "medium"], native: "medium", default: "medium" },
      },
      {
        provider: "google-antigravity",
        id: "claude-opus-5-5-low",
        name: "claude-opus-5-5-low",
        canonicalRef: "anthropic/claude-opus-5-5",
        effort: { levels: ["low"], native: "low", default: "low" },
      },
    ];
    const bareResult = foldEffortVariantEntries(withBare);
    expect(bareResult.folded).toHaveLength(1);
    expect(bareResult.folded[0]?.id).toBe("claude-opus-5-5");
    expect(bareResult.folded[0]?.effortVariants).toEqual({
      low: "claude-opus-5-5",
      medium: "claude-opus-5-5",
      high: "claude-opus-5-5",
    });

    // Gap case: only -high and -xhigh exist -> low/medium fall back to lowest covering ceiling (-high).
    const withGap: FoldableModelRow[] = [
      {
        provider: "google-antigravity",
        id: "gemini-4-hydrogen-tiered-high",
        name: "Gemini 4 Hydrogen (Tiered)",
        canonicalRef: "google/gemini-4-hydrogen",
        effort: GEMINI_3_LEVELS,
      },
      {
        provider: "google-antigravity",
        id: "gemini-4-hydrogen-tiered-xhigh",
        name: "Gemini 4 Hydrogen (Tiered)",
        canonicalRef: "google/gemini-4-hydrogen",
        effort: GEMINI_4_LEVELS,
      },
    ];
    const gapResult = foldEffortVariantEntries(withGap);
    expect(gapResult.folded).toHaveLength(1);
    expect(gapResult.folded[0]?.name).toBe("Gemini 4 Hydrogen (Tiered)");
    expect(gapResult.folded[0]?.effortVariants).toEqual({
      low: "gemini-4-hydrogen-tiered-high",
      medium: "gemini-4-hydrogen-tiered-high",
      high: "gemini-4-hydrogen-tiered-high",
      xhigh: "gemini-4-hydrogen-tiered-xhigh",
    });
  });

  it("never folds across different providers, disjoint upstreams, or non-effort variants", () => {
    const rows: FoldableModelRow[] = [
      // Direct Anthropic vs Google Antigravity
      { provider: "anthropic", id: "claude-opus-5-5", name: "Claude Opus 5.5", effort: CLAUDE_FULL },
      {
        provider: "google-antigravity",
        id: "claude-opus-5-5-high",
        name: "Claude Opus 5.5",
        effort: GEMINI_3_LEVELS,
      },
      // Disjoint upstreams behind cliproxy: claude-code vs antigravity
      {
        provider: "cliproxy",
        id: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        upstreams: ["claude-code"],
        effort: CLAUDE_FULL,
      },
      {
        provider: "cliproxy",
        id: "claude-opus-5-5-high",
        name: "Claude Opus 5.5",
        upstreams: ["antigravity"],
        effort: GEMINI_3_LEVELS,
      },
      {
        provider: "cliproxy",
        id: "claude-opus-5-5-low",
        name: "Claude Opus 5.5",
        upstreams: ["antigravity"],
        effort: { levels: ["low"], native: "low", default: "low" },
      },
      // Non-effort variant (-tiered) stays separate from standard model
      {
        provider: "google-antigravity",
        id: "gemini-4-hydrogen-xhigh",
        name: "Gemini 4 Hydrogen",
        effort: GEMINI_4_LEVELS,
      },
      {
        provider: "google-antigravity",
        id: "gemini-4-hydrogen-tiered-xhigh",
        name: "Gemini 4 Hydrogen (Tiered)",
        effort: GEMINI_4_LEVELS,
      },
    ];

    const { folded } = foldEffortVariantEntries(rows);
    expect(folded.map((r) => `${r.provider}/${r.id}[${(r.upstreams ?? []).join(",")}]`)).toEqual([
      "anthropic/claude-opus-5-5[]",
      "google-antigravity/claude-opus-5-5-high[]",
      "cliproxy/claude-opus-5-5[claude-code]",
      "cliproxy/claude-opus-5-5-high[antigravity]",
      "google-antigravity/gemini-4-hydrogen-xhigh[]",
      "google-antigravity/gemini-4-hydrogen-tiered-xhigh[]",
    ]);
  });

  it("extends canonical ladder with router-declared xhigh so live switches never clamp xhigh down to high", () => {
    const extended = limitEffortSpecForRouterId(GEMINI_3_LEVELS, {
      effortCeiling: "xhigh",
      effortWithoutOff: true,
      routerEffortLevels: ["low", "medium", "high", "xhigh"],
    });
    expect(extended.levels).toEqual(["low", "medium", "high", "xhigh"]);
  });

  it("preserves display-only maker when folding unmapped effort-suffixed siblings", () => {
    const rows: Array<FoldableModelRow & { maker?: string }> = [
      {
        provider: "player-one-provider",
        id: "claude-opus-4-8",
        name: "claude-opus-4-8",
        maker: "anthropic",
      },
      {
        provider: "player-one-provider",
        id: "claude-opus-4-8(high)",
        name: "claude-opus-4-8",
        maker: "anthropic",
      },
    ];
    const { folded } = foldEffortVariantEntries(rows);
    expect(folded).toHaveLength(1);
    expect(folded[0]?.id).toBe("claude-opus-4-8");
    expect(folded[0]?.maker).toBe("anthropic");
    expect(folded[0]?.foldedIds).toEqual(["claude-opus-4-8", "claude-opus-4-8(high)"]);
  });
});
