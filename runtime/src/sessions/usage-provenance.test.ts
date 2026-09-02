// The provenance contract, end to end: the usage writer stamps the model that
// produced a measurement, the session helpers carry or drop it honestly, and
// the resolver refuses to validate an unstamped number against a target model.

import { describe, expect, it } from "vitest";
import { deriveSessionTokenUsageSnapshot } from "../agents/usage.js";
import {
  copySessionTokenUsage,
  createConservativeSessionTokenUsage,
  invalidateSessionTokenUsage,
  resolveSessionThreadMeasurement,
  type SessionEntry,
} from "../config/sessions/types.js";
import { admissionTokens, resolveThreadSize } from "./thread-size.js";

const SONNET_5 = { provider: "anthropic", model: "claude-sonnet-5" };
const HAIKU_4_5 = { provider: "anthropic", model: "claude-haiku-4-5-20251001" };

function snapshotMeasuredOnSonnet5() {
  return deriveSessionTokenUsageSnapshot({
    lastCallUsage: { input: 2, output: 3, cacheRead: 36_217, cacheWrite: 250_945 },
    measuredOn: SONNET_5,
  });
}

describe("usage snapshot provenance", () => {
  it("stamps the model that produced the measurement", () => {
    const snapshot = snapshotMeasuredOnSonnet5();
    expect(snapshot).toBeDefined();
    expect(snapshot).toMatchObject({
      usageModelProvider: "anthropic",
      usageModel: "claude-sonnet-5",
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
    expect(
      deriveSessionTokenUsageSnapshot({ lastCallUsage: null, measuredOn: SONNET_5 }),
    ).toBeUndefined();
  });
});

describe("resolveSessionThreadMeasurement", () => {
  it("returns the measurement with its model when provenance is stored", () => {
    const entry = { ...snapshotMeasuredOnSonnet5() } as SessionEntry;
    expect(resolveSessionThreadMeasurement(entry)).toMatchObject({
      tokens: 287_167,
      measuredOn: SONNET_5,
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
      target: HAIKU_4_5,
    });
    expect(size).toMatchObject({ kind: "unknown", reason: "no_measurement_provenance" });
    // Leniency is the point: the switch proceeds and the provider decides.
    expect(admissionTokens(size)).toBeUndefined();
  });

  it("a stamped session in the same family stays refusable", () => {
    const entry = { ...snapshotMeasuredOnSonnet5() } as SessionEntry;
    const size = resolveThreadSize({
      measurement: resolveSessionThreadMeasurement(entry),
      target: { provider: "anthropic", model: "claude-opus-5" },
    });
    expect(size.kind).toBe("measured");
    expect(admissionTokens(size)).toBe(287_167);
  });

  it("a stamped session across the 4.7 boundary is not refusable", () => {
    const entry = { ...snapshotMeasuredOnSonnet5() } as SessionEntry;
    const size = resolveThreadSize({
      measurement: resolveSessionThreadMeasurement(entry),
      target: HAIKU_4_5,
    });
    expect(size).toMatchObject({ kind: "unknown", reason: "tokenizer_family_mismatch" });
    expect(admissionTokens(size)).toBeUndefined();
  });

  it("clearing usage clears its provenance", () => {
    const entry = { ...snapshotMeasuredOnSonnet5() } as SessionEntry;
    const cleared = invalidateSessionTokenUsage(entry);
    expect(cleared.usageModelProvider).toBeUndefined();
    expect(cleared.usageModel).toBeUndefined();
    expect(resolveSessionThreadMeasurement(cleared).measuredOn).toBeUndefined();
  });

  it("a conservative bound drops provenance so it cannot pose as a measurement", () => {
    const entry = { ...snapshotMeasuredOnSonnet5() } as SessionEntry;
    const bounded = createConservativeSessionTokenUsage(entry);
    expect(bounded.usageModelProvider).toBeUndefined();
    expect(bounded.usageModel).toBeUndefined();
    const size = resolveThreadSize({
      measurement: resolveSessionThreadMeasurement(bounded as SessionEntry),
      target: SONNET_5,
    });
    expect(size).toMatchObject({ kind: "unknown", reason: "no_measurement_provenance" });
  });

  it("a full fork carries provenance with the copied snapshot", () => {
    const entry = { ...snapshotMeasuredOnSonnet5() } as SessionEntry;
    const copied = copySessionTokenUsage(entry);
    expect(copied).toMatchObject({
      usageModelProvider: "anthropic",
      usageModel: "claude-sonnet-5",
    });
    expect(
      resolveThreadSize({
        measurement: resolveSessionThreadMeasurement(copied as SessionEntry),
        target: SONNET_5,
      }).kind,
    ).toBe("measured");
  });
});
