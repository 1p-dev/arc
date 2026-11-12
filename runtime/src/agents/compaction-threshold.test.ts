import { describe, expect, it } from "vitest";
import {
  compactionThresholdTokens,
  DEFAULT_COMPACTION_BASE_PROMPT_TOKENS,
  resolveCompactionTriggerTokens,
} from "./compaction-threshold.js";

// The trigger's table (private-repo/1p/plans/session-compaction-strategies/sections/03-the-trigger.md#a-percentage-of-what):
// threshold = base + percentage of (window - base).

describe("compactionThresholdTokens", () => {
  it.each([
    [32_000, 20, 22_400],
    [32_000, 50, 26_000],
    [32_000, 80, 29_600],
    [32_000, 95, 31_400],
    [200_000, 20, 56_000],
    [200_000, 50, 110_000],
    [200_000, 80, 164_000],
    [200_000, 95, 191_000],
    [1_000_000, 20, 216_000],
    [1_000_000, 50, 510_000],
    [1_000_000, 80, 804_000],
    [1_000_000, 95, 951_000],
  ])("on a %i-token window at %i%% with the 20,000-token base, is %i", (window, percent, threshold) => {
    expect(compactionThresholdTokens({ percent, contextWindowTokens: window, basePromptTokens: 20_000 })).toBe(
      threshold,
    );
  });

  it("takes 20,000 tokens as the base where none is measured", () => {
    expect(DEFAULT_COMPACTION_BASE_PROMPT_TOKENS).toBe(20_000);
    expect(compactionThresholdTokens({ percent: 95, contextWindowTokens: 200_000 })).toBe(191_000);
    expect(compactionThresholdTokens({ percent: 50, contextWindowTokens: 200_000 })).toBe(110_000);
  });

  it("counts from a measured base: 60,000 at 50% of a 200,000-token window is 130,000", () => {
    expect(compactionThresholdTokens({ percent: 50, contextWindowTokens: 200_000, basePromptTokens: 60_000 })).toBe(
      130_000,
    );
  });

  it.each([0, -5, Number.NaN])("treats a base that is not a count (%s) as unmeasured", (base) => {
    expect(compactionThresholdTokens({ percent: 50, contextWindowTokens: 200_000, basePromptTokens: base })).toBe(
      110_000,
    );
  });

  it("gives the window when the base fills it or more: there is no room above it", () => {
    expect(compactionThresholdTokens({ percent: 20, contextWindowTokens: 32_000, basePromptTokens: 32_000 })).toBe(
      32_000,
    );
    expect(compactionThresholdTokens({ percent: 20, contextWindowTokens: 16_000 })).toBe(16_000);
  });

  it("gives the window at 100%", () => {
    expect(compactionThresholdTokens({ percent: 100, contextWindowTokens: 200_000 })).toBe(200_000);
  });
});

describe("resolveCompactionTriggerTokens", () => {
  it('gives nothing for "full": the session compacts only when a request no longer fits', () => {
    expect(resolveCompactionTriggerTokens({ trigger: "full", contextWindowTokens: 200_000 })).toBeUndefined();
  });

  it("gives the threshold for a percentage", () => {
    expect(resolveCompactionTriggerTokens({ trigger: { percent: 95 }, contextWindowTokens: 200_000 })).toBe(191_000);
    expect(
      resolveCompactionTriggerTokens({
        trigger: { percent: 50 },
        contextWindowTokens: 200_000,
        basePromptTokens: 20_000,
      }),
    ).toBe(110_000);
  });
});
