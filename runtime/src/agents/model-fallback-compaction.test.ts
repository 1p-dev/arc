import { describe, expect, it, vi } from "vitest";
import {
  createModelFallbackCompactionController,
  estimateModelFallbackPendingInputTokens,
  resolveModelFallbackInitialInputTokens,
  withFallbackCompactions,
} from "./model-fallback-compaction.js";
import type { EmbeddedPiRunResult } from "./pi-embedded-runner/types.js";

describe("resolveModelFallbackInitialInputTokens", () => {
  it("adds only the final call output to a fresh prompt snapshot", () => {
    expect(
      resolveModelFallbackInitialInputTokens({
        totalTokens: 20_000,
        totalTokensFresh: true,
        inputTokens: 45_000,
        outputTokens: 6_000,
        lastCallOutputTokens: 750,
      }),
    ).toBe(20_750);
  });

  it("uses accumulated output as a conservative legacy upper bound", () => {
    expect(
      resolveModelFallbackInitialInputTokens({
        totalTokens: 20_000,
        totalTokensFresh: true,
        inputTokens: 45_000,
        outputTokens: 6_000,
      }),
    ).toBe(26_000);
  });

  it("uses accumulated output when the exact completion is invalid, but honours exact zero", () => {
    expect(
      resolveModelFallbackInitialInputTokens({
        totalTokens: 20_000,
        totalTokensFresh: true,
        outputTokens: 6_000,
        lastCallOutputTokens: Number.NaN,
      }),
    ).toBe(26_000);
    expect(
      resolveModelFallbackInitialInputTokens({
        totalTokens: 20_000,
        totalTokensFresh: true,
        outputTokens: 6_000,
        lastCallOutputTokens: 0,
      }),
    ).toBe(20_000);
  });

  it("does not add an old completion after a compaction snapshot clears it", () => {
    expect(
      resolveModelFallbackInitialInputTokens({
        totalTokens: 4_000,
        totalTokensFresh: true,
      }),
    ).toBe(4_000);
  });

  it("falls back to accumulated input when the prompt snapshot is stale", () => {
    expect(
      resolveModelFallbackInitialInputTokens({
        totalTokens: 20_000,
        totalTokensFresh: false,
        inputTokens: 12_000,
        outputTokens: 4_000,
        lastCallOutputTokens: 500,
        cacheRead: 4_000,
        cacheWrite: 1_000,
      }),
    ).toBe(17_500);
  });

  it("clamps corrupt oversized counters instead of wrapping admission to zero", () => {
    expect(
      resolveModelFallbackInitialInputTokens({
        totalTokens: Number.MAX_VALUE,
        totalTokensFresh: true,
        outputTokens: Number.MAX_VALUE,
      }),
    ).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("blocks legacy output-only rows whose prompt occupancy is unknown", () => {
    expect(
      resolveModelFallbackInitialInputTokens({
        inputTokens: 0,
        outputTokens: 500,
      }),
    ).toBe(Number.MAX_SAFE_INTEGER);
  });
});

describe("createModelFallbackCompactionController", () => {
  it("publishes provider prompt observations and post-compaction occupancy", async () => {
    const compact = vi.fn(async () => ({ compacted: true, result: { tokensAfter: 4_000 } }));
    const controller = createModelFallbackCompactionController({
      initialProjectedInputTokens: 20_000,
      compact,
    });
    controller.observeProviderPromptTokens(22_000);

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

  it("seeds pending input once and replaces it with absolute provider usage", () => {
    const controller = createModelFallbackCompactionController({
      initialProjectedInputTokens: 10_000,
      pendingInputTokens: estimateModelFallbackPendingInputTokens("12345678"),
      compact: vi.fn(),
    });

    expect(controller.getProjectedInputTokens()).toBe(10_008);

    controller.observeProviderPromptTokens(12_000);
    expect(controller.getProjectedInputTokens()).toBe(12_000);

    controller.includePendingInputTokens(estimateModelFallbackPendingInputTokens("1234"));
    expect(controller.getProjectedInputTokens()).toBe(12_004);
  });

  it("does not replace provider occupancy with a zero synthetic observation", () => {
    const controller = createModelFallbackCompactionController({
      initialProjectedInputTokens: 10_000,
      pendingInputTokens: 500,
      compact: vi.fn(),
    });

    controller.observeProviderPromptTokens(0);
    expect(controller.getProjectedInputTokens()).toBe(10_500);
  });

  it("uses UTF-8 bytes as a conservative pending-input bound", () => {
    expect(estimateModelFallbackPendingInputTokens("plain", "漢字", "😀")).toBe(
      Buffer.byteLength("plain漢字😀", "utf8"),
    );
    expect(estimateModelFallbackPendingInputTokens("", undefined, null)).toBe(0);
  });

  it("keeps pending input additive after pre-dispatch compaction", async () => {
    const compact = vi.fn(async () => ({ compacted: true, result: { tokensAfter: 4_000 } }));
    const controller = createModelFallbackCompactionController({
      initialProjectedInputTokens: 20_000,
      pendingInputTokens: 2_000,
      compact,
    });

    await expect(
      controller.beforeUndersizedCandidate({
        provider: "test",
        model: "small",
        projectedInputTokens: 22_000,
        contextWindowTokens: 8_000,
      }),
    ).resolves.toEqual({ compacted: true, projectedInputTokens: 6_000 });
    expect(compact).toHaveBeenCalledWith({
      provider: "test",
      model: "small",
      projectedInputTokens: 22_000,
      contextWindowTokens: 8_000,
      persistedInputTokens: 20_000,
    });
    expect(controller.getProjectedInputTokens()).toBe(6_000);

    controller.observeProviderPromptTokens(6_500);
    expect(controller.getProjectedInputTokens()).toBe(6_500);
  });

  it("carries the completed prompt and final output into a second turn", () => {
    const controller = createModelFallbackCompactionController({
      initialProjectedInputTokens: 10_000,
      pendingInputTokens: 500,
      compact: vi.fn(),
    });

    controller.completeTurn({ promptTokens: 12_000, outputTokens: 750 });
    expect(controller.getProjectedInputTokens()).toBe(12_750);

    controller.includePendingInputTokens(250);
    expect(controller.getProjectedInputTokens()).toBe(13_000);
  });

  it("blocks a second turn when completed output telemetry is missing or invalid", () => {
    const missing = createModelFallbackCompactionController({
      initialProjectedInputTokens: 10_000,
      compact: vi.fn(),
    });
    missing.completeTurn({ promptTokens: 12_000 });
    expect(missing.getProjectedInputTokens()).toBe(Number.MAX_SAFE_INTEGER);

    const invalid = createModelFallbackCompactionController({
      initialProjectedInputTokens: 10_000,
      compact: vi.fn(),
    });
    invalid.completeTurn({ promptTokens: 12_000, outputTokens: -1 });
    expect(invalid.getProjectedInputTokens()).toBe(Number.MAX_SAFE_INTEGER);

    const missingPrompt = createModelFallbackCompactionController({
      initialProjectedInputTokens: 10_000,
      compact: vi.fn(),
    });
    missingPrompt.completeTurn({ outputTokens: 750 });
    expect(missingPrompt.getProjectedInputTokens()).toBe(Number.MAX_SAFE_INTEGER);

    const exactZero = createModelFallbackCompactionController({
      initialProjectedInputTokens: 10_000,
      compact: vi.fn(),
    });
    exactZero.completeTurn({ promptTokens: 12_000, outputTokens: 0 });
    expect(exactZero.getProjectedInputTokens()).toBe(12_000);
  });

  it("uses an absolute provider observation when completed prompt telemetry is absent", () => {
    const controller = createModelFallbackCompactionController({
      initialProjectedInputTokens: 10_000,
      pendingInputTokens: 500,
      compact: vi.fn(),
    });
    controller.observeProviderPromptTokens(12_000);
    controller.completeTurn({ outputTokens: 750 });
    expect(controller.getProjectedInputTokens()).toBe(12_750);
  });

  it("saturates accumulated projections at the safe-integer ceiling", () => {
    const controller = createModelFallbackCompactionController({
      initialProjectedInputTokens: Number.MAX_VALUE,
      pendingInputTokens: Number.MAX_VALUE,
      compact: vi.fn(),
    });

    expect(controller.getProjectedInputTokens()).toBe(Number.MAX_SAFE_INTEGER);
    controller.completeTurn({ outputTokens: Number.MAX_VALUE });
    expect(controller.getProjectedInputTokens()).toBe(Number.MAX_SAFE_INTEGER);
  });
});

describe("compactions before a fallback candidate", () => {
  it("are counted, so the run's accounting bumps the session's compaction count", async () => {
    const results = [true, false, true];
    const controller = createModelFallbackCompactionController({
      initialProjectedInputTokens: 100_000,
      compact: async () => ({ ok: true, compacted: results.shift() ?? false }),
    });
    expect(controller.compactionsBeforeCandidates()).toBe(0);
    for (let attempt = 0; attempt < 3; attempt++) {
      await controller.beforeUndersizedCandidate({
        provider: "p",
        model: "m",
        contextWindowTokens: 8_000,
        projectedInputTokens: 100_000,
      });
    }
    expect(controller.compactionsBeforeCandidates()).toBe(2);
  });

  it("are added to a run result's own count", () => {
    // The real result shape, as the runners hand it over.
    const result: EmbeddedPiRunResult = {
      meta: { durationMs: 1, agentMeta: { sessionId: "s", provider: "p", model: "m", compactionCount: 1 } },
    };
    expect(withFallbackCompactions(result, 2).meta.agentMeta?.compactionCount).toBe(3);
    expect(withFallbackCompactions(result, 0)).toBe(result);
    const bare: EmbeddedPiRunResult = { meta: { durationMs: 1 } };
    expect(withFallbackCompactions(bare, 2)).toBe(bare);
  });

  it("forwards candidate.allowedProfileIds to the pre-turn compact callback", async () => {
    const compact = vi.fn(async () => ({ ok: true, compacted: true }));
    const controller = createModelFallbackCompactionController({
      initialProjectedInputTokens: 100_000,
      compact,
    });
    await controller.beforeUndersizedCandidate({
      provider: "openai",
      model: "gpt-5",
      allowedProfileIds: ["openai:via:openrouter:work"],
      contextWindowTokens: 8_000,
      projectedInputTokens: 100_000,
    });
    expect(compact).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "openai",
        model: "gpt-5",
        allowedProfileIds: ["openai:via:openrouter:work"],
      }),
    );
  });
});
