import { describe, expect, it } from "vitest";
import {
  buildV2CompactorRequest,
  chunkMessagesByMaxTokens,
  resolveCompactionCharsPerToken,
  SAFETY_MARGIN,
} from "./compaction.js";

type ModelArg = Parameters<typeof resolveCompactionCharsPerToken>[0];

const HAIKU_4_5 = { provider: "anthropic", id: "claude-haiku-4-5-20251001" } as ModelArg;
const SONNET_5 = { provider: "anthropic", id: "claude-sonnet-5" } as ModelArg;

describe("resolveCompactionCharsPerToken", () => {
  it("charges the two Anthropic tokenizer generations differently", () => {
    const pre = resolveCompactionCharsPerToken(HAIKU_4_5);
    const post = resolveCompactionCharsPerToken(SONNET_5);
    expect(pre).toBe(4.2);
    expect(post).toBe(2.9);
    // The whole point: the old single constant sat between these two and was
    // wrong in opposite directions for each.
    expect(pre).toBeGreaterThan(post);
  });

  it("falls back to the legacy ratio for an unknown or absent model", () => {
    const legacy = 4 / 1.2;
    expect(resolveCompactionCharsPerToken(undefined)).toBeCloseTo(legacy, 10);
    expect(
      resolveCompactionCharsPerToken({ provider: "openai-codex", id: "gpt-5.5" } as ModelArg),
    ).toBeCloseTo(legacy, 10);
  });
});

describe("compactor source budgeting", () => {
  const source = "x".repeat(100_000);

  it("sizes the same source differently per family", () => {
    const pre = buildV2CompactorRequest({
      serializedConversation: source,
      variant: "initial",
      charsPerToken: resolveCompactionCharsPerToken(HAIKU_4_5), // secret-scan-ok -- token estimate
    });
    const post = buildV2CompactorRequest({
      serializedConversation: source,
      variant: "initial",
      charsPerToken: resolveCompactionCharsPerToken(SONNET_5), // secret-scan-ok -- token estimate
    });
    expect(pre.estimatedSourceInputTokens).toBe(Math.ceil(100_000 / 4.2));
    expect(post.estimatedSourceInputTokens).toBe(Math.ceil(100_000 / 2.9));
    // The newer tokenizer costs more, so less source fits one request.
    expect(post.estimatedSourceInputTokens).toBeGreaterThan(pre.estimatedSourceInputTokens);
  });

  it("keeps the legacy estimate when no ratio is supplied", () => {
    const legacy = buildV2CompactorRequest({
      serializedConversation: source,
      variant: "initial",
    });
    expect(legacy.estimatedSourceInputTokens).toBe(Math.ceil((100_000 / 4) * SAFETY_MARGIN));
  });
});

describe("chunkMessagesByMaxTokens", () => {
  const messages = Array.from({ length: 40 }, (_, i) => ({
    role: "user" as const,
    content: `message ${i} ${"y".repeat(4_000)}`,
  })) as unknown as Parameters<typeof chunkMessagesByMaxTokens>[0];

  it("does not compound the blanket safety margin onto a calibrated ratio", () => {
    // A calibrated seed already sits below measurement on purpose. Applying
    // the 1.2 margin on top is what made the old estimate 41% too
    // conservative, so a calibrated run must produce no more chunks than the
    // uncalibrated one at the same nominal budget.
    const calibrated = chunkMessagesByMaxTokens(messages, 20_000, 4.2);
    const legacy = chunkMessagesByMaxTokens(messages, 20_000);
    expect(calibrated.length).toBeLessThanOrEqual(legacy.length);
  });

  it("still returns every message exactly once", () => {
    for (const chunks of [
      chunkMessagesByMaxTokens(messages, 20_000, 2.9),
      chunkMessagesByMaxTokens(messages, 20_000, 4.2),
      chunkMessagesByMaxTokens(messages, 20_000),
    ]) {
      expect(chunks.flat()).toHaveLength(messages.length);
    }
  });

  it("splits a denser family into at least as many chunks", () => {
    const dense = chunkMessagesByMaxTokens(messages, 20_000, 2.9);
    const sparse = chunkMessagesByMaxTokens(messages, 20_000, 4.2);
    expect(dense.length).toBeGreaterThanOrEqual(sparse.length);
  });
});
