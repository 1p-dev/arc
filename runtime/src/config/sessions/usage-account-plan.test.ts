import { describe, expect, it } from "vitest";
import {
  copySessionTokenUsage,
  createConservativeSessionTokenUsage,
  invalidateSessionTokenUsage,
  type SessionEntry,
  sessionUsageOnAccountPlan,
} from "./types.js";

/**
 * `usageAccountPlan` says the account that produced the session's usage
 * snapshot was on a plan, so an estimate from the snapshot's counts is zero.
 * It belongs to the snapshot: it travels where `usageModel` travels.
 */

const PROVIDER = "player-one-fixture-l5-plan";

function entry(overrides: Partial<SessionEntry> = {}): SessionEntry {
  return {
    sessionId: "session",
    updatedAt: 1,
    inputTokens: 1_000,
    outputTokens: 200,
    usageModelProvider: PROVIDER,
    usageModel: "plan-priced",
    usageAccountPlan: true,
    ...overrides,
  };
}

describe("a session's usage snapshot from an account on a plan", () => {
  it("counts for the provider that measured it, whatever its case or padding", () => {
    expect(sessionUsageOnAccountPlan(entry(), PROVIDER)).toBe(true);
    expect(sessionUsageOnAccountPlan(entry(), ` ${PROVIDER.toUpperCase()} `)).toBe(true);
    // A snapshot without provenance, or a caller that does not name a
    // provider, still carries the answer the run recorded.
    expect(sessionUsageOnAccountPlan(entry({ usageModelProvider: undefined }), PROVIDER)).toBe(true);
    expect(sessionUsageOnAccountPlan(entry(), undefined)).toBe(true);
  });

  it("says nothing about another provider's account, or a run not on a plan", () => {
    expect(sessionUsageOnAccountPlan(entry(), "player-one-fixture-api")).toBe(false);
    expect(sessionUsageOnAccountPlan(entry({ usageAccountPlan: undefined }), PROVIDER)).toBe(false);
    expect(sessionUsageOnAccountPlan(undefined, PROVIDER)).toBe(false);
  });

  it("is cleared with the snapshot and copied with it", () => {
    expect(invalidateSessionTokenUsage(entry()).usageAccountPlan).toBeUndefined();
    expect(createConservativeSessionTokenUsage(entry()).usageAccountPlan).toBeUndefined();
    expect(copySessionTokenUsage(entry()).usageAccountPlan).toBe(true);
  });
});
