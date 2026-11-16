import { describe, expect, it, vi } from "vitest";
import type { SessionBasePrompt } from "../../compaction-base-prompt.js";
import type { CompactionBoundaries } from "../../compaction-boundaries.js";
import {
  createPlayerOneCompactionScheduler,
  PlayerOneCompactionSafeSeamPause,
  type PlayerOneCompactionRequest,
} from "../../compaction-scheduler.js";
import {
  createAttemptCompactionThreshold,
  createCompactionTriggerObservers,
  isEndOfTurnTrigger,
} from "./compaction-trigger.js";

const runsOn = { provider: "test", id: "model-a" };
const sameFamily = () => 4;

function threshold(base: SessionBasePrompt, options: { baseRecorded?: boolean; percent?: number | "full" } = {}) {
  const recordBase = vi.fn();
  const percent = options.percent ?? 50;
  return {
    recordBase,
    threshold: createAttemptCompactionThreshold({
      trigger: percent === "full" ? "full" : { percent },
      contextWindowTokens: 200_000,
      base,
      baseRecorded: options.baseRecorded ?? false,
      runsOn,
      charsPerToken: sameFamily,
      recordBase,
    }),
  };
}

function boundariesAt(trigger: number): CompactionBoundaries {
  return {
    contextWindowTokens: 200_000,
    warningBoundaryTokens: trigger - 5_000,
    compactionTriggerTokens: trigger,
    reasons: [],
  };
}

describe("createAttemptCompactionThreshold", () => {
  it("counts from the default 20,000-token base until one is measured: 110,000 at 50% of 200,000", () => {
    expect(threshold({ state: "awaiting_first_reply" }).threshold.triggerTokens()).toBe(110_000);
    expect(threshold({ state: "unmeasured" }).threshold.triggerTokens()).toBe(110_000);
  });

  it("counts from the measured base, and records one found unrecorded on the transcript", () => {
    const base = { tokens: 60_000, provider: "test", model: "model-a" };
    const { threshold: found, recordBase } = threshold({ state: "measured", base });

    expect(found.triggerTokens()).toBe(130_000);
    expect(recordBase).toHaveBeenCalledExactlyOnceWith(base);
  });

  it("does not record a base the session already holds", () => {
    const { recordBase } = threshold(
      { state: "measured", base: { tokens: 60_000, provider: "test", model: "model-a" } },
      { baseRecorded: true },
    );

    expect(recordBase).not.toHaveBeenCalled();
  });

  it("takes the session's first reply as its base, once, and moves the threshold", () => {
    const { threshold: awaiting, recordBase } = threshold({ state: "awaiting_first_reply" });

    expect(awaiting.observeReply(60_000)).toBe(true);
    expect(recordBase).toHaveBeenCalledExactlyOnceWith({ tokens: 60_000, provider: "test", model: "model-a" });
    expect(awaiting.triggerTokens()).toBe(130_000);
    expect(awaiting.observeReply(90_000)).toBe(false);
    expect(recordBase).toHaveBeenCalledOnce();
  });

  it('records the base under "full" too, for when the setting changes, with no threshold to move', () => {
    const { threshold: full, recordBase } = threshold({ state: "awaiting_first_reply" }, { percent: "full" });

    expect(full.triggerTokens()).toBeUndefined();
    expect(full.observeReply(60_000)).toBe(false);
    expect(recordBase).toHaveBeenCalledOnce();
  });

  it("carries a base measured on another tokeniser into this model's", () => {
    const moved = createAttemptCompactionThreshold({
      trigger: { percent: 50 },
      contextWindowTokens: 200_000,
      base: { state: "measured", base: { tokens: 30_000, provider: "test", model: "model-b" } },
      baseRecorded: true,
      runsOn,
      charsPerToken: (model) => (model.id === "model-b" ? 2 : 4),
      recordBase: vi.fn(),
    });

    // 30,000 tokens at 2 characters each is 15,000 at 4: 15,000 + 92,500.
    expect(moved.triggerTokens()).toBe(107_500);
  });
});

describe("createCompactionTriggerObservers", () => {
  it("settles a base measured at the first reply before the trigger reads it, so that reply cannot cross it", () => {
    const { threshold: awaiting } = threshold({ state: "awaiting_first_reply" });
    let boundaries = boundariesAt(awaiting.triggerTokens()!);
    const scheduler = createPlayerOneCompactionScheduler({ boundaries, measuredTrigger: true });
    const observers = createCompactionTriggerObservers({
      scheduler: () => scheduler,
      boundaries: () => boundaries,
      threshold: () => awaiting,
      onThresholdMoved: () => {
        boundaries = boundariesAt(awaiting.triggerTokens()!);
      },
      onPause: vi.fn(),
    });

    // Over the default threshold of 110,000, but it is the base itself.
    observers.atReply(115_000);
    expect(boundaries.compactionTriggerTokens).toBe(157_500);
    expect(scheduler.getPendingRequest()).toBeUndefined();

    observers.atReply(158_000);
    expect(scheduler.getPendingRequest()).toMatchObject({ cause: "measured_threshold", measuredPromptTokens: 158_000 });
  });

  it("pauses at the seam only for a request already pending, and reads no size there", () => {
    const boundaries = boundariesAt(110_000);
    const scheduler = createPlayerOneCompactionScheduler({ boundaries, measuredTrigger: true });
    const onPause = vi.fn();
    const observers = createCompactionTriggerObservers({
      scheduler: () => scheduler,
      boundaries: () => boundaries,
      threshold: () => undefined,
      onThresholdMoved: vi.fn(),
      onPause,
    });

    expect(() => observers.atSeam()).not.toThrow();
    observers.atReply(112_000);
    expect(() => observers.atSeam()).toThrowError(PlayerOneCompactionSafeSeamPause);
    expect(onPause).toHaveBeenCalledOnce();
  });
});

describe("isEndOfTurnTrigger", () => {
  const request = (cause: PlayerOneCompactionRequest["cause"]): PlayerOneCompactionRequest => ({
    mechanism: "local_player_one",
    cause,
    boundaries: boundariesAt(110_000),
  });

  it("is the trigger crossed on the last reply, with no seam after it, in a session with a key", () => {
    expect(
      isEndOfTurnTrigger({ request: request("measured_threshold"), paused: false, sessionKey: "agent:main:main" }),
    ).toBe(true);
  });

  it("is not a trigger that paused the turn at a seam: that compacts in the run and the turn goes on", () => {
    expect(
      isEndOfTurnTrigger({ request: request("measured_threshold"), paused: true, sessionKey: "agent:main:main" }),
    ).toBe(false);
  });

  it.each(["agent_requested", "user_requested", "output_allowance_exhausted"] as const)(
    "is not a compaction pending for %s",
    (cause) => {
      expect(isEndOfTurnTrigger({ request: request(cause), paused: false, sessionKey: "agent:main:main" })).toBe(false);
    },
  );

  it("is not one in a run with no session key, which has no lane to queue on", () => {
    expect(isEndOfTurnTrigger({ request: request("measured_threshold"), paused: false, sessionKey: undefined })).toBe(
      false,
    );
    expect(isEndOfTurnTrigger({ request: request("measured_threshold"), paused: false, sessionKey: "  " })).toBe(false);
    expect(isEndOfTurnTrigger({ request: undefined, paused: false, sessionKey: "agent:main:main" })).toBe(false);
  });
});
