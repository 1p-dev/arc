import { describe, expect, it } from "vitest";
import {
  ANTHROPIC_TOKENIZER_4_7_PLUS,
  ANTHROPIC_TOKENIZER_PRE_4_7,
  curatedTokenizerFamily,
} from "../catalog/curated-models.js";
import {
  admissionTokens,
  describeThreadSize,
  type ModelRef,
  resolveThreadSize,
} from "./thread-size.js";

const HAIKU_4_5: ModelRef = { provider: "anthropic", model: "claude-haiku-4-5-20251001" };
const SONNET_5: ModelRef = { provider: "anthropic", model: "claude-sonnet-5" };
const OPUS_5: ModelRef = { provider: "anthropic", model: "claude-opus-5" };

describe("resolveThreadSize", () => {
  // These cases only mean what they say while the catalogue keeps Sonnet 5 and
  // Opus 5 in one tokenizer family and Haiku 4.5 in another. Sonnet 4.6 used to
  // be the second pre-4.7 row and was pulled from the active catalogue on
  // 2026-08-09, which turned the same-family case below into a mismatch with no
  // signal about why. Assert the fixture facts so a future catalogue move fails
  // here first, naming the cause.
  it("pins the tokenizer families the rest of these cases assume", () => {
    expect(curatedTokenizerFamily(HAIKU_4_5.provider, HAIKU_4_5.model)).toBe(
      ANTHROPIC_TOKENIZER_PRE_4_7,
    );
    expect(curatedTokenizerFamily(SONNET_5.provider, SONNET_5.model)).toBe(
      ANTHROPIC_TOKENIZER_4_7_PLUS,
    );
    expect(curatedTokenizerFamily(OPUS_5.provider, OPUS_5.model)).toBe(
      ANTHROPIC_TOKENIZER_4_7_PLUS,
    );
  });

  it("returns a measured size within one tokenizer family", () => {
    // Two different models, one family: the measurement carries.
    const size = resolveThreadSize({
      measurement: { tokens: 287_164, measuredOn: SONNET_5 },
      target: OPUS_5,
    });
    expect(size.kind).toBe("measured");
    expect(size).toMatchObject({ tokens: 287_164, family: ANTHROPIC_TOKENIZER_4_7_PLUS });
    expect(admissionTokens(size)).toBe(287_164);
  });

  it("returns a measured size for the very model that produced it", () => {
    const size = resolveThreadSize({
      measurement: { tokens: 287_164, measuredOn: SONNET_5 },
      target: SONNET_5,
    });
    expect(size).toMatchObject({ kind: "measured", tokens: 287_164 });
  });

  it("refuses to carry a measurement across the Anthropic 4.7 boundary", () => {
    // The live incident. session_index held 288,090 measured on Sonnet 5;
    // reusing it for Haiku 4.5 refused a switch the thread would have fit,
    // because Haiku counts the same conversation at roughly 199k.
    const size = resolveThreadSize({
      measurement: { tokens: 288_090, measuredOn: SONNET_5 },
      target: HAIKU_4_5,
    });
    expect(size).toMatchObject({
      kind: "unknown",
      reason: "tokenizer_family_mismatch",
      measuredTokens: 288_090,
      measuredFamily: "anthropic-4.7+",
      targetFamily: "anthropic-pre-4.7",
    });
    // The whole point: nothing may refuse on this number.
    expect(admissionTokens(size)).toBeUndefined();
  });

  it("blocks the mismatch in both directions", () => {
    const upgrade = resolveThreadSize({
      measurement: { tokens: 190_631, measuredOn: HAIKU_4_5 },
      target: OPUS_5,
    });
    expect(upgrade).toMatchObject({ kind: "unknown", reason: "tokenizer_family_mismatch" });
  });

  it("treats a cross-provider measurement as unknown", () => {
    const size = resolveThreadSize({
      measurement: { tokens: 120_000, measuredOn: { provider: "openai", model: "gpt-5.4" } },
      target: SONNET_5,
    });
    expect(size).toMatchObject({ kind: "unknown", reason: "tokenizer_family_mismatch" });
  });

  it("reports missing provenance rather than assuming the target measured it", () => {
    // A `/model` switch rewrites the session's runtime model with no
    // intervening turn, so "the session's current model" is NOT evidence of
    // what produced the stored number.
    const size = resolveThreadSize({
      measurement: { tokens: 191_646 },
      target: HAIKU_4_5,
    });
    expect(size).toMatchObject({
      kind: "unknown",
      reason: "no_measurement_provenance",
      measuredTokens: 191_646,
    });
    expect(admissionTokens(size)).toBeUndefined();
  });

  it("treats the saturated sentinel as unknown, not as an enormous thread", () => {
    // Live 2026-08-04: this sentinel reached a capacity message as
    // "~9007199254.7M tokens".
    const size = resolveThreadSize({
      measurement: { tokens: Number.MAX_SAFE_INTEGER, measuredOn: HAIKU_4_5 }, // secret-scan-ok
      target: HAIKU_4_5,
    });
    expect(size).toMatchObject({ kind: "unknown", reason: "saturated_measurement" });
    expect(admissionTokens(size)).toBeUndefined();
  });

  it("treats absent, negative and non-finite measurements as no measurement", () => {
    for (const measurement of [
      undefined,
      null,
      { tokens: Number.NaN, measuredOn: HAIKU_4_5 },
      { tokens: -1, measuredOn: HAIKU_4_5 },
      { tokens: Number.POSITIVE_INFINITY, measuredOn: HAIKU_4_5 }, // secret-scan-ok
    ]) {
      const size = resolveThreadSize({ measurement, target: HAIKU_4_5 });
      expect(size, JSON.stringify(measurement)).toMatchObject({
        kind: "unknown",
        reason: "no_measurement",
      });
    }
  });

  it("keeps a measured zero measured", () => {
    // A genuine zero is evidence (a fresh thread really is empty) and must not
    // be conflated with "we do not know".
    const size = resolveThreadSize({
      measurement: { tokens: 0, measuredOn: HAIKU_4_5 },
      target: HAIKU_4_5,
    });
    expect(size).toMatchObject({ kind: "measured", tokens: 0 });
    expect(admissionTokens(size)).toBe(0);
  });

  it("describes both outcomes compactly", () => {
    expect(
      describeThreadSize(
        resolveThreadSize({
          measurement: { tokens: 1_000, measuredOn: SONNET_5 },
          target: OPUS_5,
        }),
      ),
    ).toContain("measured 1000 tokens on anthropic/claude-sonnet-5");
    expect(
      describeThreadSize(
        resolveThreadSize({
          measurement: { tokens: 288_090, measuredOn: SONNET_5 },
          target: HAIKU_4_5,
        }),
      ),
    ).toBe(
      "unknown: tokenizer_family_mismatch, measured 288090 (anthropic-4.7+ -> anthropic-pre-4.7)",
    );
  });
});
