import { describe, expect, it, vi } from "vitest";
import {
  EasyCompactionSafeSeamPause,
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
