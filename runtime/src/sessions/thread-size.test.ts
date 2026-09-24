import { describe, expect, it } from "vitest";
import { type ModelHandle, realCatalogue } from "../../test/helpers/models.js";
import { curatedTokenizerFamily } from "../catalog/curated-models.js";
import { admissionTokens, describeThreadSize, type ModelRef, resolveThreadSize } from "./thread-size.js";

// The rows are found by what these cases need: two Anthropic rows that share a
// tokenizer family, and one on Anthropic's other family. (Anthropic ships two
// tokenizers, split at Opus 4.7; a measurement on one side is invalid on the other.)
const anthropicRows = realCatalogue.all().filter((model) => model.provider === "anthropic");
const SHARED = realCatalogue.where(
  "an anthropic row that shares its tokenizer family with another",
  (row) =>
    row.provider === "anthropic" &&
    anthropicRows.some((other) => other.id !== row.id && other.row.tokenizerFamily === row.tokenizerFamily),
);
const SHARED_SIBLING = realCatalogue.where(
  "a second anthropic row in that tokenizer family",
  (row) => row.provider === "anthropic" && row.id !== SHARED.id && row.tokenizerFamily === SHARED.row.tokenizerFamily,
);
const OTHER_FAMILY = realCatalogue.where(
  "an anthropic row on the other tokenizer family",
  (row) => row.provider === "anthropic" && row.tokenizerFamily !== SHARED.row.tokenizerFamily,
);
const OPENAI = realCatalogue.recommended("openai");
const ref = (model: ModelHandle): ModelRef => ({ provider: model.provider, model: model.id });
const MEASURED_ON = ref(SHARED);
const SAME_FAMILY_TARGET = ref(SHARED_SIBLING);
const OTHER_FAMILY_TARGET = ref(OTHER_FAMILY);
const SHARED_FAMILY = SHARED.row.tokenizerFamily ?? "";
const OTHER_FAMILY_NAME = OTHER_FAMILY.row.tokenizerFamily ?? "";

describe("resolveThreadSize", () => {
  it("pins the tokenizer families the rest of these cases assume", () => {
    expect(curatedTokenizerFamily(MEASURED_ON.provider, MEASURED_ON.model)).toBe(SHARED_FAMILY);
    expect(curatedTokenizerFamily(SAME_FAMILY_TARGET.provider, SAME_FAMILY_TARGET.model)).toBe(SHARED_FAMILY);
    expect(curatedTokenizerFamily(OTHER_FAMILY_TARGET.provider, OTHER_FAMILY_TARGET.model)).toBe(OTHER_FAMILY_NAME);
    expect(OTHER_FAMILY_NAME).not.toBe(SHARED_FAMILY);
  });

  it("returns a measured size within one tokenizer family", () => {
    // Two different models, one family: the measurement carries.
    const size = resolveThreadSize({
      measurement: { tokens: 287_164, measuredOn: MEASURED_ON },
      target: SAME_FAMILY_TARGET,
    });
    expect(size.kind).toBe("measured");
    expect(size).toMatchObject({ tokens: 287_164, family: SHARED_FAMILY });
    expect(admissionTokens(size)).toBe(287_164);
  });

  it("returns a measured size for the very model that produced it", () => {
    const size = resolveThreadSize({
      measurement: { tokens: 287_164, measuredOn: MEASURED_ON },
      target: MEASURED_ON,
    });
    expect(size).toMatchObject({ kind: "measured", tokens: 287_164 });
  });

  it("refuses to carry a measurement across the Anthropic 4.7 boundary", () => {
    // The live incident. session_index held 288,090 measured on Sonnet 5;
    // reusing it for Haiku 4.5 refused a switch the thread would have fit,
    // because Haiku counts the same conversation at roughly 199k.
    const size = resolveThreadSize({
      measurement: { tokens: 288_090, measuredOn: MEASURED_ON },
      target: OTHER_FAMILY_TARGET,
    });
    expect(size).toMatchObject({
      kind: "unknown",
      reason: "tokenizer_family_mismatch",
      measuredTokens: 288_090,
      measuredFamily: SHARED_FAMILY,
      targetFamily: OTHER_FAMILY_NAME,
    });
    // The whole point: nothing may refuse on this number.
    expect(admissionTokens(size)).toBeUndefined();
  });

  it("blocks the mismatch in both directions", () => {
    const upgrade = resolveThreadSize({
      measurement: { tokens: 190_631, measuredOn: OTHER_FAMILY_TARGET },
      target: SAME_FAMILY_TARGET,
    });
    expect(upgrade).toMatchObject({ kind: "unknown", reason: "tokenizer_family_mismatch" });
  });

  it("treats a cross-provider measurement as unknown", () => {
    const size = resolveThreadSize({
      measurement: { tokens: 120_000, measuredOn: ref(OPENAI) },
      target: MEASURED_ON,
    });
    expect(size).toMatchObject({ kind: "unknown", reason: "tokenizer_family_mismatch" });
  });

  it("reports missing provenance rather than assuming the target measured it", () => {
    // A `/model` switch rewrites the session's runtime model with no
    // intervening turn, so "the session's current model" is NOT evidence of
    // what produced the stored number.
    const size = resolveThreadSize({
      measurement: { tokens: 191_646 },
      target: OTHER_FAMILY_TARGET,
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
      measurement: { tokens: Number.MAX_SAFE_INTEGER, measuredOn: OTHER_FAMILY_TARGET }, // secret-scan-ok
      target: OTHER_FAMILY_TARGET,
    });
    expect(size).toMatchObject({ kind: "unknown", reason: "saturated_measurement" });
    expect(admissionTokens(size)).toBeUndefined();
  });

  it("treats absent, negative and non-finite measurements as no measurement", () => {
    for (const measurement of [
      undefined,
      null,
      { tokens: Number.NaN, measuredOn: OTHER_FAMILY_TARGET },
      { tokens: -1, measuredOn: OTHER_FAMILY_TARGET },
      { tokens: Number.POSITIVE_INFINITY, measuredOn: OTHER_FAMILY_TARGET }, // secret-scan-ok
    ]) {
      const size = resolveThreadSize({ measurement, target: OTHER_FAMILY_TARGET });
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
      measurement: { tokens: 0, measuredOn: OTHER_FAMILY_TARGET },
      target: OTHER_FAMILY_TARGET,
    });
    expect(size).toMatchObject({ kind: "measured", tokens: 0 });
    expect(admissionTokens(size)).toBe(0);
  });

  it("describes both outcomes compactly", () => {
    expect(
      describeThreadSize(
        resolveThreadSize({
          measurement: { tokens: 1_000, measuredOn: MEASURED_ON },
          target: SAME_FAMILY_TARGET,
        }),
      ),
    ).toContain(`measured 1000 tokens on ${MEASURED_ON.provider}/${MEASURED_ON.model}`);
    expect(
      describeThreadSize(
        resolveThreadSize({
          measurement: { tokens: 288_090, measuredOn: MEASURED_ON },
          target: OTHER_FAMILY_TARGET,
        }),
      ),
    ).toBe(`unknown: tokenizer_family_mismatch, measured 288090 (${SHARED_FAMILY} -> ${OTHER_FAMILY_NAME})`);
  });
});
