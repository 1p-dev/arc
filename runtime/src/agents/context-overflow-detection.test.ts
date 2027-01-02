import { describe, expect, it } from "vitest";
import { describeUnknownOverflowShape, detectContextOverflow } from "./context-overflow-detection.js";

// Captured from a real Anthropic rejection (mirrors the payload already used in
// run.overflow-compaction.test.ts).
const ANTHROPIC_OVERFLOW =
  '400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 277403 tokens > 200000 maximum"}}';

// Observed live 2026-08-04. Same 400 invalid_request_error envelope as the
// overflow above, entirely different cause: classifying it as overflow would
// compact for nothing, on every turn, forever.
const ANTHROPIC_THINKING_BUDGET =
  'LLM request rejected: 400 {"type":"error","error":{"type":"invalid_request_error","message":"thinking.enabled.budget_tokens: Input should be greater than or equal to 1024"}}';

describe("detectContextOverflow", () => {
  it("extracts both numbers from the exact Anthropic shape", () => {
    const verdict = detectContextOverflow({
      provider: "anthropic",
      errorMessage: ANTHROPIC_OVERFLOW,
    });

    expect(verdict).toMatchObject({
      overflow: true,
      observedTokens: 277_403,
      limitTokens: 200_000,
      confidence: "exact",
      detector: "anthropic",
    });
  });

  it("does not treat the thinking-budget rejection as overflow", () => {
    const verdict = detectContextOverflow({
      provider: "anthropic",
      errorMessage: ANTHROPIC_THINKING_BUDGET,
    });

    expect(verdict.overflow).toBe(false);
  });

  it("does not treat an output-token-limit refusal as overflow", () => {
    const verdict = detectContextOverflow({
      provider: "custom-router",
      errorMessage:
        '400 {"type":"error","error":{"type":"invalid_request_error","message":"max_tokens: 177658 > 128000, which is the maximum allowed number of output tokens for claude-haiku-5-5"}}',
    });

    expect(verdict.overflow).toBe(false);
  });

  it("keeps rate-limit and billing rejections out of overflow", () => {
    for (const errorMessage of [
      "429 rate limit exceeded: requests per minute",
      "Your credit balance is too low to access the Anthropic API",
    ]) {
      expect(detectContextOverflow({ provider: "anthropic", errorMessage }).overflow).toBe(false);
    }
  });

  it("falls back to the shared heuristic for providers with no exact detector", () => {
    const verdict = detectContextOverflow({
      provider: "some-new-provider",
      errorMessage: "This model's maximum context length is 128000 tokens, however you requested 190000 tokens",
    });

    expect(verdict.overflow).toBe(true);
    expect(verdict.confidence).toBe("heuristic");
    expect(verdict.detector).toBe("generic");
  });

  it("does not apply one provider's exact shape to another provider", () => {
    const verdict = detectContextOverflow({
      provider: "some-new-provider",
      errorMessage: ANTHROPIC_OVERFLOW,
    });

    // Still overflow via the heuristic, but not credited to the Anthropic
    // detector and without claiming exact confidence.
    expect(verdict.overflow).toBe(true);
    expect(verdict.confidence).toBe("heuristic");
    expect(verdict.limitTokens).toBeUndefined();
  });

  it("reports no overflow for an empty message", () => {
    expect(detectContextOverflow({ provider: "anthropic" }).overflow).toBe(false);
  });
});

describe("describeUnknownOverflowShape", () => {
  it("masks digits and bounds the signature", () => {
    const signature = describeUnknownOverflowShape({
      provider: "Some-New-Provider",
      errorMessage: "context length 128000 exceeded by 190000 tokens",
    });

    expect(signature).toBe("some-new-provider: context length ###### exceeded by ###### tokens");
  });

  it("returns nothing without a message", () => {
    expect(describeUnknownOverflowShape({ provider: "anthropic" })).toBeUndefined();
  });
});
