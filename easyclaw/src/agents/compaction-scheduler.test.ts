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
    const refreshedRequest = scheduler.observeProjectedInputTokens(120_000);
    expect(refreshedRequest).not.toBe(request);
    expect(refreshedRequest).toMatchObject({
      mechanism: "local_easy",
      projectedInputTokens: 120_000,
    });
    expect(scheduler.getPendingRequest()).toBe(refreshedRequest);
    expect(onTrigger).toHaveBeenCalledTimes(1);
  });

  it("refreshes pending diagnostics and clears a request made stale by tool growth", () => {
    const onTrigger = vi.fn();
    const scheduler = createEasyCompactionScheduler({ boundaries, onTrigger });
    const initialRequest = scheduler.observeProjectedInputTokens(110_000);
    const refreshedBoundaries = {
      ...boundaries,
      compactionTriggerTokens: 109_000,
      diagnostics: {
        contextWindowTokens: 128_000,
        estimatedImmutablePromptTokens: 20_000,
        retainedHistoryTargetTokens: 20_000,
        checkpointAllowanceTokens: 4_000,
        replyHeadroomTokens: 1_000,
        minimumSavingsTokens: 1_000,
        compactionTriggerTokens: 109_000,
        reasons: ["compaction_trigger:model_relative_viability_floor"],
      },
      reasons: ["compaction_trigger:model_relative_viability_floor"],
    };

    const refreshedRequest = scheduler.observeProjectedInputTokens(110_000, refreshedBoundaries);
    expect(refreshedRequest).not.toBe(initialRequest);
    expect(refreshedRequest?.boundaries.diagnostics).toMatchObject({
      estimatedImmutablePromptTokens: 20_000,
      compactionTriggerTokens: 109_000,
    });
    expect(onTrigger).toHaveBeenCalledTimes(1);

    const raisedBoundaries = {
      ...refreshedBoundaries,
      compactionTriggerTokens: 112_000,
      diagnostics: {
        ...refreshedBoundaries.diagnostics,
        estimatedImmutablePromptTokens: 23_000,
        compactionTriggerTokens: 112_000,
      },
    };
    expect(scheduler.observeProjectedInputTokens(110_000, raisedBoundaries)).toBeUndefined();
    expect(scheduler.getPendingRequest()).toBeUndefined();

    expect(scheduler.observeProjectedInputTokens(112_000, raisedBoundaries)).toMatchObject({
      projectedInputTokens: 112_000,
      boundaries: {
        diagnostics: {
          estimatedImmutablePromptTokens: 23_000,
          compactionTriggerTokens: 112_000,
        },
      },
    });
    expect(onTrigger).toHaveBeenCalledTimes(2);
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
