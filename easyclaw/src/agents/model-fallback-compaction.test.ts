import { describe, expect, it, vi } from "vitest";
import {
  createModelFallbackCompactionController,
  estimateModelFallbackPendingInputTokens,
} from "./model-fallback-compaction.js";

describe("createModelFallbackCompactionController", () => {
  it("publishes fresh attempt observations and post-compaction occupancy", async () => {
    const compact = vi.fn(async () => ({ compacted: true, result: { tokensAfter: 4_000 } }));
    const controller = createModelFallbackCompactionController({
      initialProjectedInputTokens: 20_000,
      compact,
    });
    controller.observeProjectedInputTokens(22_000);

    expect(controller.getProjectedInputTokens()).toBe(22_000);
    await expect(
      controller.beforeUndersizedCandidate({
        provider: "test",
        model: "small",
        projectedInputTokens: 22_000,
        contextWindowTokens: 8_000,
      }),
    ).resolves.toEqual({ compacted: true, projectedInputTokens: 4_000 });
    expect(controller.getProjectedInputTokens()).toBe(4_000);
  });

  it("seeds pending input once and replaces it with absolute monitor observations", () => {
    const controller = createModelFallbackCompactionController({
      initialProjectedInputTokens: 10_000,
      pendingInputTokens: estimateModelFallbackPendingInputTokens("12345678"),
      compact: vi.fn(),
    });

    expect(controller.getProjectedInputTokens()).toBe(10_002);

    controller.observeProjectedInputTokens(12_000);
    expect(controller.getProjectedInputTokens()).toBe(12_000);

    controller.includePendingInputTokens(estimateModelFallbackPendingInputTokens("1234"));
    expect(controller.getProjectedInputTokens()).toBe(12_001);
  });

  it("keeps pending input additive after pre-dispatch compaction", async () => {
    const controller = createModelFallbackCompactionController({
      initialProjectedInputTokens: 20_000,
      pendingInputTokens: 2_000,
      compact: vi.fn(async () => ({ compacted: true, result: { tokensAfter: 4_000 } })),
    });

    await expect(
      controller.beforeUndersizedCandidate({
        provider: "test",
        model: "small",
        projectedInputTokens: 22_000,
        contextWindowTokens: 8_000,
      }),
    ).resolves.toEqual({ compacted: true, projectedInputTokens: 6_000 });
    expect(controller.getProjectedInputTokens()).toBe(6_000);

    controller.observeProjectedInputTokens(6_500);
    expect(controller.getProjectedInputTokens()).toBe(6_500);
  });
});
