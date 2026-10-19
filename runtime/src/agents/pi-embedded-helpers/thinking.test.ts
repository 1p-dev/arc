import { describe, expect, it } from "vitest";
import { pickFallbackThinkingLevel } from "./thinking.js";

describe("pickFallbackThinkingLevel", () => {
  it("returns undefined for empty message", () => {
    expect(pickFallbackThinkingLevel({ message: "", attempted: new Set(), failoverReason: null })).toBeUndefined();
  });

  it("returns undefined for undefined message", () => {
    expect(
      pickFallbackThinkingLevel({ message: undefined, attempted: new Set(), failoverReason: null }),
    ).toBeUndefined();
  });

  it("extracts supported values from error message", () => {
    const result = pickFallbackThinkingLevel({
      message: 'Supported values are: "high", "medium"',
      attempted: new Set(),
      failoverReason: null,
    });
    expect(result).toBe("high");
  });

  it("skips already attempted values", () => {
    const result = pickFallbackThinkingLevel({
      message: 'Supported values are: "high", "medium"',
      attempted: new Set(["high"]),
      failoverReason: null,
    });
    expect(result).toBe("medium");
  });

  it('falls back to "off" when error says "not supported" without listing values', () => {
    const result = pickFallbackThinkingLevel({
      message: '400 think value "low" is not supported for this model',
      attempted: new Set(),
      failoverReason: null,
    });
    expect(result).toBe("off");
  });

  it('falls back to "off" for generic not-supported messages', () => {
    const result = pickFallbackThinkingLevel({
      message: "thinking level not supported by this provider",
      attempted: new Set(),
      failoverReason: null,
    });
    expect(result).toBe("off");
  });

  it('returns undefined if "off" was already attempted', () => {
    const result = pickFallbackThinkingLevel({
      message: '400 think value "low" is not supported for this model',
      attempted: new Set(["off"]),
      failoverReason: null,
    });
    expect(result).toBeUndefined();
  });

  it("returns undefined for unrelated error messages", () => {
    const result = pickFallbackThinkingLevel({
      message: "rate limit exceeded, please retry after 30 seconds",
      attempted: new Set(),
      failoverReason: null,
    });
    expect(result).toBeUndefined();
  });

  // #70: the verbatim body a ChatGPT subscription returns for a model its plan
  // lacks. It says "not supported", which used to buy one retry of the same
  // account with thinking off before the walk moved on.
  const PLAN_REFUSAL = "The 'gpt-6-sol' model is not supported when using Codex with a ChatGPT account.";

  it("offers no level for a plan refusal, which names its own cause", () => {
    expect(
      pickFallbackThinkingLevel({
        message: PLAN_REFUSAL,
        attempted: new Set(["high"]),
        failoverReason: "model_unavailable_on_account",
      }),
    ).toBeUndefined();
  });

  it("offers no level for any classified reason other than format", () => {
    for (const reason of ["model_not_found", "rate_limit", "auth", "billing", "overloaded", "timeout"] as const) {
      expect(
        pickFallbackThinkingLevel({
          message: 'Supported values are: "low", "medium"',
          attempted: new Set(["high"]),
          failoverReason: reason,
        }),
        reason,
      ).toBeUndefined();
    }
  });

  it('still falls back to "off" for a format error or an unclassified one', () => {
    for (const reason of ["format", "unknown", null] as const) {
      expect(
        pickFallbackThinkingLevel({
          message: "Invalid request format: thinking level high is not supported for this model",
          attempted: new Set(["high"]),
          failoverReason: reason,
        }),
        String(reason),
      ).toBe("off");
    }
  });
});
