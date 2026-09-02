import { beforeEach, describe, expect, it } from "vitest";
import {
  charsPerTokenForFamily,
  describeCalibration,
  estimateTokensFromChars,
  LEGACY_CHARS_PER_TOKEN,
  recordCalibrationObservation,
  resetCalibrationForTest,
  seedCharsPerToken,
} from "./tokenizer-calibration.js";

const PRE_47 = "anthropic-pre-4.7";
const POST_47 = "anthropic-4.7+";

beforeEach(() => {
  resetCalibrationForTest();
});

describe("seeds", () => {
  it("separates the two Anthropic tokenizer generations", () => {
    expect(seedCharsPerToken(PRE_47)).toBe(4.2);
    expect(seedCharsPerToken(POST_47)).toBe(2.9);
    // The whole reason the table exists: one constant cannot serve both.
    expect(seedCharsPerToken(PRE_47)).toBeGreaterThan(seedCharsPerToken(POST_47));
  });

  it("seeds pessimistically, over-stating tokens rather than under", () => {
    // Measured 4.74 and 3.27; seeds sit below so the estimate runs high.
    // An extra chunk beats a rejected request.
    expect(seedCharsPerToken(PRE_47)).toBeLessThan(4.74);
    expect(seedCharsPerToken(POST_47)).toBeLessThan(3.27);
  });

  it("falls back to the compactor's historical assumption for an unseeded family", () => {
    expect(seedCharsPerToken("openai")).toBeCloseTo(LEGACY_CHARS_PER_TOKEN, 10);
    expect(seedCharsPerToken("some-provider-we-have-never-used")).toBeCloseTo(
      LEGACY_CHARS_PER_TOKEN,
      10,
    );
  });
});

describe("learning from live traffic", () => {
  it("keeps the seed until there is enough evidence", () => {
    recordCalibrationObservation({ family: POST_47, chars: 100_000, tokens: 20_000 }); // 5.0
    recordCalibrationObservation({ family: POST_47, chars: 100_000, tokens: 20_000 });
    expect(charsPerTokenForFamily(POST_47)).toBe(2.9);
  });

  it("switches to the observed ratio once it does", () => {
    for (let i = 0; i < 3; i++) {
      recordCalibrationObservation({ family: POST_47, chars: 100_000, tokens: 20_000 });
    }
    expect(charsPerTokenForFamily(POST_47)).toBeCloseTo(5, 10);
  });

  it("pools observations so a large turn outweighs a tiny one", () => {
    // Budgets are dominated by large payloads, so the ratio should be too.
    recordCalibrationObservation({ family: POST_47, chars: 900_000, tokens: 300_000 }); // 3.0
    recordCalibrationObservation({ family: POST_47, chars: 100, tokens: 20 }); // 5.0
    recordCalibrationObservation({ family: POST_47, chars: 100, tokens: 20 });
    expect(charsPerTokenForFamily(POST_47)).toBeCloseTo(900_200 / 300_040, 6);
  });

  it("keeps families independent", () => {
    for (let i = 0; i < 3; i++) {
      recordCalibrationObservation({ family: POST_47, chars: 10_000, tokens: 5_000 }); // 2.0
    }
    expect(charsPerTokenForFamily(POST_47)).toBeCloseTo(2, 10);
    expect(charsPerTokenForFamily(PRE_47)).toBe(4.2);
  });

  it("drops implausible observations instead of blending them away", () => {
    // A pooled ratio hides a single bad sample, so reject at the door.
    for (let i = 0; i < 5; i++) {
      recordCalibrationObservation({ family: POST_47, chars: 1_000, tokens: 1 }); // 1000
      recordCalibrationObservation({ family: POST_47, chars: 1, tokens: 1_000 }); // 0.001
      recordCalibrationObservation({ family: POST_47, chars: 0, tokens: 10 });
      recordCalibrationObservation({ family: POST_47, chars: 10, tokens: 0 });
      recordCalibrationObservation({ family: POST_47, chars: Number.NaN, tokens: 10 });
    }
    expect(charsPerTokenForFamily(POST_47)).toBe(2.9);
  });

  it("ignores a nameless family", () => {
    for (let i = 0; i < 5; i++) {
      recordCalibrationObservation({ family: "", chars: 10_000, tokens: 5_000 });
    }
    expect(charsPerTokenForFamily("")).toBeCloseTo(LEGACY_CHARS_PER_TOKEN, 10);
  });

  it("bounds how many families it will track", () => {
    for (let i = 0; i < 200; i++) {
      recordCalibrationObservation({ family: `family-${i}`, chars: 10_000, tokens: 5_000 });
    }
    // A late family gets no entry, so it keeps the fallback ratio.
    expect(charsPerTokenForFamily("family-199")).toBeCloseTo(LEGACY_CHARS_PER_TOKEN, 10);
  });
});

describe("estimateTokensFromChars", () => {
  it("charges the same text differently per family", () => {
    const chars = 819_583;
    const post = estimateTokensFromChars(chars, POST_47);
    const pre = estimateTokensFromChars(chars, PRE_47);
    expect(post).toBeGreaterThan(pre);
    expect(post).toBe(Math.ceil(chars / 2.9));
    expect(pre).toBe(Math.ceil(chars / 4.2));
  });

  it("never returns zero for real text, and returns zero for none", () => {
    expect(estimateTokensFromChars(1, POST_47)).toBe(1);
    expect(estimateTokensFromChars(0, POST_47)).toBe(0);
    expect(estimateTokensFromChars(-5, POST_47)).toBe(0);
    expect(estimateTokensFromChars(Number.NaN, POST_47)).toBe(0);
  });

  it("follows the learned ratio once a family has evidence", () => {
    for (let i = 0; i < 3; i++) {
      recordCalibrationObservation({ family: POST_47, chars: 10_000, tokens: 2_000 }); // 5.0
    }
    expect(estimateTokensFromChars(10_000, POST_47)).toBe(2_000);
  });
});

describe("describeCalibration", () => {
  it("says whether a ratio is seeded or observed", () => {
    expect(describeCalibration(POST_47)).toContain("seed");
    for (let i = 0; i < 3; i++) {
      recordCalibrationObservation({ family: POST_47, chars: 10_000, tokens: 2_000 });
    }
    expect(describeCalibration(POST_47)).toContain("observed over 3 turns");
  });
});
