import { beforeEach, describe, expect, it } from "vitest";
import {
  charsPerTokenForFamily,
  countCjkChars,
  describeCalibration,
  estimateTokensFromChars,
  estimateTokensFromText,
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
    expect(seedCharsPerToken(POST_47)).toBe(2.5);
    // The whole reason the table exists: one constant cannot serve both.
    expect(seedCharsPerToken(PRE_47)).toBeGreaterThan(seedCharsPerToken(POST_47));
  });

  it("seeds pessimistically, over-stating tokens rather than under", () => {
    // Measured 4.74 and 3.27; seeds sit below so the estimate runs high.
    // An extra chunk beats a rejected request.
    expect(seedCharsPerToken(PRE_47)).toBeLessThan(4.74);
    expect(seedCharsPerToken(POST_47)).toBeLessThan(3.27);
  });

  it("puts the chat refused at 1.08M tokens over the guard's 900k threshold (#82)", () => {
    // 2,284,393 characters as the guard counts them, beside about 60k tokens of
    // fixed prompt. At the old 2.9 that came to 848k: no trim, then a refusal.
    expect(estimateTokensFromChars(2_284_393, POST_47) + 60_000).toBeGreaterThan(900_000);
  });

  it("falls back to the compactor's historical assumption for an unseeded family", () => {
    expect(seedCharsPerToken("openai")).toBeCloseTo(LEGACY_CHARS_PER_TOKEN, 10);
    expect(seedCharsPerToken("some-provider-we-have-never-used")).toBeCloseTo(LEGACY_CHARS_PER_TOKEN, 10);
  });
});

describe("learning from live traffic", () => {
  it("keeps the seed until there is enough evidence", () => {
    recordCalibrationObservation({ family: POST_47, chars: 100_000, tokens: 20_000 }); // 5.0
    recordCalibrationObservation({ family: POST_47, chars: 100_000, tokens: 20_000 });
    expect(charsPerTokenForFamily(POST_47)).toBe(2.5);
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
    expect(charsPerTokenForFamily(POST_47)).toBe(2.5);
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
    expect(post).toBe(Math.ceil(chars / 2.5));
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

describe("estimateTokensFromText (browser-locate benchmark, 2026-11-02)", () => {
  it("charges CJK characters at their own, denser rate", () => {
    const latin = "a".repeat(2300);
    const japanese = "東".repeat(2300);
    expect(countCjkChars(japanese)).toBe(2300);
    // Jev measured 0.39 tokens a Latin character and 1.31 a CJK one; both
    // seeds over-state, the safe direction for a hard per-request limit.
    // Within a token: 2300 / 2.3 lands a hair over 1000 in floating point.
    expect(estimateTokensFromText(latin, "typesafe")).toBeGreaterThanOrEqual(1000);
    expect(estimateTokensFromText(latin, "typesafe")).toBeLessThanOrEqual(1001);
    expect(estimateTokensFromText(japanese, "typesafe")).toBeGreaterThanOrEqual(Math.ceil(2300 * 1.31));
    expect(estimateTokensFromText(japanese, "typesafe")).toBeGreaterThan(3 * estimateTokensFromText(latin, "typesafe"));
  });

  it("charges a mixed text by its parts", () => {
    const mixed = estimateTokensFromText(`${"a".repeat(230)}${"東".repeat(100)}`, "typesafe");
    expect(mixed).toBeGreaterThanOrEqual(100 + 145);
    expect(mixed).toBeLessThanOrEqual(100 + 145 + 1);
  });

  it("over-states CJK for a family with no CJK seed, and is zero for no text", () => {
    expect(estimateTokensFromText("東".repeat(10), "openai-o200k")).toBe(15);
    expect(estimateTokensFromText("", "typesafe")).toBe(0);
  });

  it("follows a learned Latin ratio, leaving the CJK rate alone", () => {
    for (let i = 0; i < 3; i++) {
      recordCalibrationObservation({ family: "typesafe", chars: 5000, tokens: 2000 });
    }
    expect(estimateTokensFromText("a".repeat(2500), "typesafe")).toBe(1000);
  });
});
