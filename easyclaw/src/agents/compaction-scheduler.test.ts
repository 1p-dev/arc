import { describe, expect, it, vi } from "vitest";
import {
  EasyCompactionSafeSeamPause,
  createEasyCompactionContinuationGate,
  createEasyCompactionScheduler,
  pauseForPendingEasyCompaction,
} from "./compaction-scheduler.js";

const boundaries = {
  contextWindowTokens: 128_000,
  warningBoundaryTokens: 90_000,
  compactionTriggerTokens: 108_000,
  reasons: [],
};

describe("createEasyCompactionScheduler", () => {
  it("starts exactly one local operation at the Easy trigger", () => {
    const onTrigger = vi.fn();
    const scheduler = createEasyCompactionScheduler({ boundaries, onTrigger });

    expect(scheduler.observeProjectedInputTokens(107_999)).toBeUndefined();
    const request = scheduler.observeProjectedInputTokens(108_000);
    expect(request).toMatchObject({ mechanism: "local_easy", projectedInputTokens: 108_000 });
    expect(scheduler.observeProjectedInputTokens(120_000)).toBe(request);
    expect(onTrigger).toHaveBeenCalledTimes(1);
  });

  it("does not trigger while OpenAI server compaction owns the boundary", () => {
    const scheduler = createEasyCompactionScheduler({
      boundaries: { ...boundaries, suppression: "openai_server" },
    });

    expect(scheduler.observeProjectedInputTokens(128_000)).toBeUndefined();
  });

  it("does not trigger during an explicit one-attempt continuation bypass", () => {
    const scheduler = createEasyCompactionScheduler({ boundaries, enabled: false });

    expect(scheduler.observeProjectedInputTokens(128_000)).toBeUndefined();
    expect(() => pauseForPendingEasyCompaction(scheduler)).not.toThrow();
  });

  it("pauses before the next provider subcall after a post-call crossing", () => {
    const scheduler = createEasyCompactionScheduler({ boundaries });

    // message_end is authoritative, but tools from that assistant message must
    // finish before compaction. The following pre-call transform is the safe seam.
    scheduler.observeProjectedInputTokens(108_000);

    expect(() => pauseForPendingEasyCompaction(scheduler)).toThrowError(
      EasyCompactionSafeSeamPause,
    );
    expect(scheduler.getPendingRequest()).toMatchObject({
      mechanism: "local_easy",
      projectedInputTokens: 108_000,
    });
  });

  it("continues through a pre-call seam while no compaction is pending", () => {
    const scheduler = createEasyCompactionScheduler({ boundaries });

    expect(() => pauseForPendingEasyCompaction(scheduler)).not.toThrow();
  });
});

describe("createEasyCompactionContinuationGate", () => {
  it("consumes a no-history threshold bypass exactly once", () => {
    const gate = createEasyCompactionContinuationGate();

    expect(
      gate.resolvePausedCompaction({
        ok: true,
        compacted: false,
        reason: "no_real_history",
      }),
    ).toEqual({ action: "retry_once_without_threshold", reason: "no_real_history" });
    expect(gate.consumeThresholdSuppression()).toBe(true);
    expect(gate.consumeThresholdSuppression()).toBe(false);
  });

  it.each(["base_prompt_exceeds_model_window", "newest_turn_exceeds_model_window"] as const)(
    "preserves the typed impossible-fit outcome %s",
    (reason) => {
      const gate = createEasyCompactionContinuationGate();

      expect(gate.resolvePausedCompaction({ ok: true, compacted: false, reason })).toEqual({
        action: "impossible_fit",
        reason,
      });
      expect(gate.consumeThresholdSuppression()).toBe(false);
    },
  );
});
