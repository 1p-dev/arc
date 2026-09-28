// The provenance contract, end to end: the usage writer stamps the model that
// produced a measurement, the session helpers carry or drop it honestly, and
// the resolver refuses to validate an unstamped number against a target model.

import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { deriveSessionTokenUsageSnapshot } from "../agents/usage.js";
import {
  copySessionTokenUsage,
  createConservativeSessionTokenUsage,
  invalidateSessionTokenUsage,
  resolveSessionThreadMeasurement,
  type SessionEntry,
} from "../config/sessions/types.js";
import { admissionTokens, resolveThreadSize } from "./thread-size.js";

type ModelRef = { provider: string; model: string };

/** The first Anthropic row matching `predicate`, as the provider and model a session records. */
function anthropicRow(description: string, predicate: (tokenizerFamily: string | undefined, id: string) => boolean) {
  const { provider, id } = realCatalogue.where(
    description,
    (row) => row.provider === "anthropic" && predicate(row.tokenizerFamily, row.id),
  );
  return { provider, model: id };
}

/** The model a session was measured on: an Anthropic row on the 4.7+ tokenizer. */
function measuredOnModel(): ModelRef {
  return anthropicRow("an Anthropic row on the anthropic-4.7+ tokenizer", (family) => family === "anthropic-4.7+");
}

/** Another Anthropic model on the same tokenizer as `measuredOnModel()`. */
function sameFamilyModel(): ModelRef {
  const measuredOn = measuredOnModel();
  return anthropicRow(
    "a second Anthropic row on the anthropic-4.7+ tokenizer",
    (family, id) => family === "anthropic-4.7+" && id !== measuredOn.model,
  );
}

/** An Anthropic model from before the 4.7 tokenizer change. */
function otherFamilyModel(): ModelRef {
  return anthropicRow(
    "an Anthropic row on the anthropic-pre-4.7 tokenizer",
    (family) => family === "anthropic-pre-4.7",
  );
}

function snapshotMeasuredOnModel() {
  return deriveSessionTokenUsageSnapshot({
    lastCallUsage: { input: 2, output: 3, cacheRead: 36_217, cacheWrite: 250_945 },
    measuredOn: measuredOnModel(),
  });
}

describe("usage snapshot provenance", () => {
  it("stamps the model that produced the measurement", () => {
    const snapshot = snapshotMeasuredOnModel();
    expect(snapshot).toBeDefined();
    expect(snapshot).toMatchObject({
      usageModelProvider: measuredOnModel().provider,
      usageModel: measuredOnModel().model,
    });
    // The measurement itself is unchanged: input + cacheRead + cacheWrite.
    expect(snapshot?.totalTokens).toBe(287_164);
  });

  it("omits provenance rather than storing blanks when the caller has none", () => {
    const snapshot = deriveSessionTokenUsageSnapshot({
      lastCallUsage: { input: 2, output: 3, cacheRead: 10, cacheWrite: 20 },
      measuredOn: { provider: "   ", model: undefined },
    });
    expect(snapshot?.usageModelProvider).toBeUndefined();
    expect(snapshot?.usageModel).toBeUndefined();
  });

  it("does not invent a snapshot just because a model was supplied", () => {
    // An all-zero synthetic completion is not a provider measurement, and
    // naming a model must not promote it into one.
    expect(deriveSessionTokenUsageSnapshot({ lastCallUsage: null, measuredOn: measuredOnModel() })).toBeUndefined();
  });
});

describe("resolveSessionThreadMeasurement", () => {
  it("returns the measurement with its model when provenance is stored", () => {
    const entry = { ...snapshotMeasuredOnModel() } as SessionEntry;
    expect(resolveSessionThreadMeasurement(entry)).toMatchObject({
      tokens: 287_167,
      measuredOn: measuredOnModel(),
    });
  });

  it("omits measuredOn for a session written before provenance existed", () => {
    const legacy = {
      totalTokens: 191_646,
      totalTokensFresh: true,
      lastCallOutputTokens: 0,
    } as SessionEntry;
    const measurement = resolveSessionThreadMeasurement(legacy);
    expect(measurement.tokens).toBe(191_646);
    expect(measurement.measuredOn).toBeUndefined();
  });
});

describe("legacy and mutated sessions degrade safely", () => {
  it("an old chat resolves to unknown and cannot be refused on", () => {
    const legacy = { totalTokens: 191_646, totalTokensFresh: true } as SessionEntry;
    const size = resolveThreadSize({
      measurement: resolveSessionThreadMeasurement(legacy),
      target: otherFamilyModel(),
    });
    expect(size).toMatchObject({ kind: "unknown", reason: "no_measurement_provenance" });
    // Leniency is the point: the switch proceeds and the provider decides.
    expect(admissionTokens(size)).toBeUndefined();
  });

  it("a stamped session in the same family stays refusable", () => {
    const entry = { ...snapshotMeasuredOnModel() } as SessionEntry;
    const size = resolveThreadSize({
      measurement: resolveSessionThreadMeasurement(entry),
      target: sameFamilyModel(),
    });
    expect(size.kind).toBe("measured");
    expect(admissionTokens(size)).toBe(287_167);
  });

  it("a stamped session across the 4.7 boundary is not refusable", () => {
    const entry = { ...snapshotMeasuredOnModel() } as SessionEntry;
    const size = resolveThreadSize({
      measurement: resolveSessionThreadMeasurement(entry),
      target: otherFamilyModel(),
    });
    expect(size).toMatchObject({ kind: "unknown", reason: "tokenizer_family_mismatch" });
    expect(admissionTokens(size)).toBeUndefined();
  });

  it("clearing usage clears its provenance", () => {
    const entry = { ...snapshotMeasuredOnModel() } as SessionEntry;
    const cleared = invalidateSessionTokenUsage(entry);
    expect(cleared.usageModelProvider).toBeUndefined();
    expect(cleared.usageModel).toBeUndefined();
    expect(resolveSessionThreadMeasurement(cleared).measuredOn).toBeUndefined();
  });

  it("a conservative bound drops provenance so it cannot pose as a measurement", () => {
    const entry = { ...snapshotMeasuredOnModel() } as SessionEntry;
    const bounded = createConservativeSessionTokenUsage(entry);
    expect(bounded.usageModelProvider).toBeUndefined();
    expect(bounded.usageModel).toBeUndefined();
    const size = resolveThreadSize({
      measurement: resolveSessionThreadMeasurement(bounded as SessionEntry),
      target: measuredOnModel(),
    });
    expect(size).toMatchObject({ kind: "unknown", reason: "no_measurement_provenance" });
  });

  it("a full fork carries provenance with the copied snapshot", () => {
    const entry = { ...snapshotMeasuredOnModel() } as SessionEntry;
    const copied = copySessionTokenUsage(entry);
    expect(copied).toMatchObject({
      usageModelProvider: measuredOnModel().provider,
      usageModel: measuredOnModel().model,
    });
    expect(
      resolveThreadSize({
        measurement: resolveSessionThreadMeasurement(copied as SessionEntry),
        target: measuredOnModel(),
      }).kind,
    ).toBe("measured");
  });
});
