import type { CompactionTriggerSetting } from "../../../config/compaction-settings.js";
import type { MeasuredBasePrompt } from "../../../config/sessions/types.js";
import { basePromptTokensOn, type SessionBasePrompt } from "../../compaction-base-prompt.js";
import type { CompactionBoundaries, TokenizerModelRef } from "../../compaction-boundaries.js";
import {
  pauseForPendingPlayerOneCompaction,
  type PlayerOneCompactionRequest,
  type PlayerOneCompactionSafeSeamPause,
  type PlayerOneCompactionScheduler,
} from "../../compaction-scheduler.js";
import { resolveCompactionTriggerTokens } from "../../compaction-threshold.js";

// The session's trigger inside one attempt
// (private-repo/1p/plans/session-compaction-strategies/sections/03-the-trigger.md).
// The threshold is the session's setting on this attempt's window, counted
// above the session's base prompt. It is tested at each reply against the
// provider's count of the request the reply answered, and never against the
// estimate the runtime keeps between replies. Crossed mid-turn, the request
// waits for the seam before the next model call; crossed on the last reply, a
// run that only compacts is queued straight after the turn
// (run/end-of-turn-compaction.ts), so the reply is never held by the call.

export type AttemptCompactionThreshold = {
  /** The threshold before the boundary resolver clamps it. Undefined for "full". */
  triggerTokens: () => number | undefined;
  /** At each reply. True when the reply measured the session's first request, so the threshold moved. */
  observeReply: (promptTokens: number) => boolean;
};

export function createAttemptCompactionThreshold(params: {
  trigger: CompactionTriggerSetting;
  /** The window the session's model is given for this turn, after any cap. */
  contextWindowTokens: number;
  base: SessionBasePrompt;
  /** Whether the session's record already holds the base, so a base found on the transcript is recorded once. */
  baseRecorded: boolean;
  runsOn: TokenizerModelRef;
  charsPerToken: (model: TokenizerModelRef) => number;
  recordBase: (base: MeasuredBasePrompt) => void;
}): AttemptCompactionThreshold {
  let base = params.base;
  if (base.state === "measured" && !params.baseRecorded) {
    params.recordBase(base.base);
  }
  const basePromptTokens = (): number | undefined =>
    base.state === "measured" ? basePromptTokensOn(base.base, params.runsOn, params.charsPerToken) : undefined;
  return {
    triggerTokens: () =>
      resolveCompactionTriggerTokens({
        trigger: params.trigger,
        contextWindowTokens: params.contextWindowTokens, // secret-scan-ok -- token count
        basePromptTokens: basePromptTokens(), // secret-scan-ok -- token count
      }),
    observeReply(promptTokens) {
      if (base.state !== "awaiting_first_reply" || !Number.isFinite(promptTokens) || promptTokens < 1) {
        return false;
      }
      const measured: MeasuredBasePrompt = {
        tokens: Math.floor(promptTokens), // secret-scan-ok -- token count
        provider: params.runsOn.provider,
        model: params.runsOn.id,
      };
      base = { state: "measured", base: measured };
      params.recordBase(measured);
      return params.trigger !== "full";
    },
  };
}

/**
 * Pure. Whether the attempt ends with the session's trigger crossed on its
 * last reply, no seam having followed: then the attempt makes no compaction
 * call and the run queues one after the turn (run/end-of-turn-compaction.ts).
 * A run with no session key has no lane or last turn to queue on, and
 * compacts in the run.
 */
export function isEndOfTurnTrigger(params: {
  request: PlayerOneCompactionRequest | undefined;
  paused: boolean;
  sessionKey: string | undefined;
}): boolean {
  return params.request?.cause === "measured_threshold" && !params.paused && Boolean(params.sessionKey?.trim());
}

/**
 * The two places an attempt observes a request's size for compaction. Only
 * the reply's figure, the provider's own, can raise the trigger. The seam
 * before each model call takes no size at all: it only pauses for a request
 * already pending, so an estimate cannot start a compaction.
 */
export function createCompactionTriggerObservers(deps: {
  scheduler: () => PlayerOneCompactionScheduler | undefined;
  boundaries: () => CompactionBoundaries | undefined;
  threshold: () => AttemptCompactionThreshold | undefined;
  /** The base was measured at this reply: the boundaries are resolved again before the trigger reads them. */
  onThresholdMoved: () => void;
  onPause: (pause: PlayerOneCompactionSafeSeamPause) => void;
}): { atSeam: () => void; atReply: (promptTokens: number) => void } {
  return {
    atSeam() {
      pauseForPendingPlayerOneCompaction(deps.scheduler(), deps.onPause);
    },
    atReply(promptTokens) {
      if (deps.threshold()?.observeReply(promptTokens)) {
        deps.onThresholdMoved();
      }
      deps.scheduler()?.observeMeasuredPromptTokens(promptTokens, deps.boundaries());
    },
  };
}
