import type { CompactionBoundaries } from "./compaction-boundaries.js";
import { isCompactionImpossibleFitReason, type CompactionImpossibleFitReason } from "./compaction-policy.js";

/**
 * Why a compaction is pending. Every cause is held until the next safe seam,
 * before the next model call, whatever a later size observation says.
 *
 * - `measured_threshold`: the session's trigger. A reply whose request the
 *   provider counted at or past the session's threshold
 *   (private-repo/1p/plans/session-compaction-strategies/sections/03-the-trigger.md).
 *   Only the provider's count raises it, never the runtime's estimate. When the
 *   turn's last reply crosses it no seam follows, and the attempt compacts as
 *   it ends.
 * - `output_allowance_exhausted`: the provider would leave no room to reply.
 * - `agent_requested`: the session's own agent asking, through `oc_subagents`
 *   action `compact`.
 * - `user_requested`: the operator asking while the turn runs ("Compact now"
 *   or `/compact`, through agents/compaction-request.ts).
 *
 * The two asked-for causes come in through run/agent-compaction-seam.ts. The
 * trigger and an asked-for compaction never end the turn, whatever the
 * compaction's outcome.
 */
export type PlayerOneCompactionRequestCause =
  | "measured_threshold"
  | "output_allowance_exhausted"
  | "agent_requested"
  | "user_requested";

/** The causes someone asked for, the agent or the operator, as against those the runtime decided. */
export type AskedCompactionCause = Extract<PlayerOneCompactionRequestCause, "agent_requested" | "user_requested">;

export function isAskedCompactionCause(
  cause: PlayerOneCompactionRequestCause | undefined,
): cause is AskedCompactionCause {
  return cause === "agent_requested" || cause === "user_requested";
}

/** Who asked, as the episode's `requested` entry records it. */
export function askedCompactionSource(cause: AskedCompactionCause): "user" | "agent" {
  return cause === "user_requested" ? "user" : "agent";
}

export type PlayerOneCompactionRequest = {
  mechanism: "local_player_one";
  cause: PlayerOneCompactionRequestCause;
  /** The provider's count of the request whose reply crossed the threshold. Only the trigger's request has one. */
  measuredPromptTokens?: number;
  boundaries: CompactionBoundaries;
  /** Pin ids confirmed at the `oc_subagents compact` gate for an `agent_requested` compaction. */
  confirmedPins?: readonly string[];
};

export type PlayerOneCompactionScheduler = {
  /** At each reply: the provider's count of the request it answered. */
  observeMeasuredPromptTokens: (
    promptTokens: number,
    boundaries?: CompactionBoundaries,
  ) => PlayerOneCompactionRequest | undefined;
  requestImmediateCompaction: (
    cause: Exclude<PlayerOneCompactionRequestCause, "measured_threshold">,
    boundaries?: CompactionBoundaries,
    confirmedPins?: readonly string[],
  ) => PlayerOneCompactionRequest | undefined;
  getPendingRequest: () => PlayerOneCompactionRequest | undefined;
};

export type PlayerOneCompactionPausedResolution =
  | { action: "resume_after_compaction" }
  | { action: "impossible_fit"; reason: CompactionImpossibleFitReason }
  | { action: "failed"; reason?: string };

export type PlayerOneCompactionContinuationGate = {
  resolvePausedCompaction: (result: {
    ok: boolean;
    compacted: boolean;
    reason?: string;
    cause?: PlayerOneCompactionRequestCause;
    tokensBefore?: number;
    tokensAfter?: number;
    nonReductive?: boolean;
    triggerTokens?: number;
  }) => PlayerOneCompactionPausedResolution;
  /**
   * True once after the trigger's own compaction paused the turn: the attempt
   * that resumes it starts with its trigger disarmed.
   */
  consumeTriggerDisarm: () => boolean;
};

export const PLAYER_ONE_COMPACTION_SAFE_SEAM_PAUSE_MESSAGE = "Arc compaction is pending at the next pre-call safe seam";

export function createPlayerOneCompactionContinuationGate(): PlayerOneCompactionContinuationGate {
  let triggerDisarmPending = false;
  let outputAllowanceCompactions = 0;

  return {
    resolvePausedCompaction(result) {
      // The trigger compacts early by design, so the turn it paused goes on
      // whatever became of it, with the session no worse than before. The
      // next attempt's trigger waits for a reply measured under the threshold,
      // so a compaction that could not bring the session under it is not
      // asked for again at the very next seam.
      if (result.cause === "measured_threshold") {
        triggerDisarmPending = true;
        return { action: "resume_after_compaction" };
      }
      // An asked-for compaction is optional: whatever became of it (compacted,
      // nothing to reduce, failed), the turn it paused goes on. The durable
      // status entry tells the model the outcome.
      if (isAskedCompactionCause(result.cause)) {
        return { action: "resume_after_compaction" };
      }
      if (result.ok && result.compacted) {
        if (result.cause === "output_allowance_exhausted") {
          const hasValidAfter = typeof result.tokensAfter === "number" && Number.isFinite(result.tokensAfter);
          const hasBeforeAfter =
            hasValidAfter && typeof result.tokensBefore === "number" && Number.isFinite(result.tokensBefore);
          const didNotReduce =
            result.nonReductive === true || (hasBeforeAfter && result.tokensAfter! >= result.tokensBefore!);
          const stillOverTrigger =
            hasValidAfter &&
            typeof result.triggerTokens === "number" &&
            Number.isFinite(result.triggerTokens) &&
            result.triggerTokens > 0 &&
            result.tokensAfter! >= result.triggerTokens;
          outputAllowanceCompactions += 1;
          // Never loop output_allowance_exhausted:
          // - If compaction proved non-reductive (same-basis tokensAfter >= tokensBefore,
          //   or explicit nonReductive when post-compaction transcript grew past the sanity
          //   check and dropped tokensAfter), surface impossible_fit immediately.
          // - If a repeated output_allowance_exhausted compaction in the same turn stays
          //   over the trigger or has no valid tokensAfter, fail closed as impossible_fit.
          if (didNotReduce || (outputAllowanceCompactions > 1 && (stillOverTrigger || !hasValidAfter))) {
            return { action: "impossible_fit", reason: "base_prompt_exceeds_model_window" };
          }
          if (stillOverTrigger || !hasValidAfter) {
            triggerDisarmPending = true;
          }
        }
        return { action: "resume_after_compaction" };
      }
      if (isCompactionImpossibleFitReason(result.reason)) {
        return { action: "impossible_fit", reason: result.reason };
      }
      return { action: "failed", ...(result.reason ? { reason: result.reason } : {}) };
    },
    consumeTriggerDisarm() {
      const disarm = triggerDisarmPending;
      triggerDisarmPending = false;
      return disarm;
    },
  };
}

export class PlayerOneCompactionSafeSeamPause extends Error {
  readonly request: PlayerOneCompactionRequest;

  constructor(request: PlayerOneCompactionRequest) {
    super(PLAYER_ONE_COMPACTION_SAFE_SEAM_PAUSE_MESSAGE);
    this.name = "PlayerOneCompactionSafeSeamPause";
    this.request = request;
  }
}

export function pauseForPendingPlayerOneCompaction(
  scheduler: PlayerOneCompactionScheduler | undefined,
  onPause?: (pause: PlayerOneCompactionSafeSeamPause) => void,
): void {
  const request = scheduler?.getPendingRequest();
  if (request) {
    const pause = new PlayerOneCompactionSafeSeamPause(request);
    onPause?.(pause);
    throw pause;
  }
}

export function isPlayerOneCompactionSafeSeamPause(value: unknown): value is PlayerOneCompactionSafeSeamPause {
  return value instanceof PlayerOneCompactionSafeSeamPause;
}

export function createPlayerOneCompactionScheduler(params: {
  boundaries: CompactionBoundaries;
  /** The session's trigger is a percentage. Under "full", a request that no longer fits is what compacts. */
  measuredTrigger?: boolean;
  /**
   * False when the trigger's own compaction paused this turn: the trigger
   * fires again only after a reply measured under the threshold.
   */
  measuredTriggerArmed?: boolean;
  onTrigger?: (request: PlayerOneCompactionRequest) => void;
}): PlayerOneCompactionScheduler {
  let pendingRequest: PlayerOneCompactionRequest | undefined;
  const measuredTrigger = params.measuredTrigger === true;
  let measuredTriggerArmed = params.measuredTriggerArmed !== false;

  const setPendingRequest = (request: PlayerOneCompactionRequest): PlayerOneCompactionRequest => {
    const wasPending = pendingRequest !== undefined;
    pendingRequest = request;
    if (!wasPending) {
      params.onTrigger?.(request);
    }
    return request;
  };

  return {
    observeMeasuredPromptTokens(promptTokens, nextBoundaries) {
      const boundaries = nextBoundaries ?? params.boundaries;
      if (pendingRequest) {
        if (pendingRequest.boundaries !== boundaries) {
          pendingRequest = { ...pendingRequest, boundaries };
        }
        return pendingRequest;
      }
      if (
        !measuredTrigger ||
        boundaries.suppression !== undefined ||
        boundaries.impossibleFitReason !== undefined ||
        !Number.isFinite(promptTokens) ||
        promptTokens <= 0
      ) {
        return undefined;
      }
      const measured = Math.floor(promptTokens);
      if (measured < boundaries.compactionTriggerTokens) {
        measuredTriggerArmed = true;
        return undefined;
      }
      if (!measuredTriggerArmed) {
        return undefined;
      }
      return setPendingRequest({
        mechanism: "local_player_one",
        cause: "measured_threshold",
        measuredPromptTokens: measured,
        boundaries,
      });
    },
    requestImmediateCompaction(cause, nextBoundaries, confirmedPins) {
      const boundaries = nextBoundaries ?? params.boundaries;
      if (boundaries.suppression !== undefined || boundaries.impossibleFitReason !== undefined) {
        return undefined;
      }
      const normalizedConfirmedPins =
        confirmedPins && confirmedPins.length > 0 ? [...new Set(confirmedPins)] : undefined;
      if (pendingRequest?.cause === cause && pendingRequest.boundaries === boundaries) {
        if (normalizedConfirmedPins) {
          const merged = [...new Set([...(pendingRequest.confirmedPins ?? []), ...normalizedConfirmedPins])];
          pendingRequest = { ...pendingRequest, confirmedPins: merged };
        }
        return pendingRequest;
      }
      // The agent or the operator asking while another compaction is already
      // pending joins it: one is coming at the seam either way, and the pending
      // cause keeps its own handling (the output floor still ends a turn it
      // cannot save). The trigger's request is the exception: the ask takes
      // its place, so the one compaction is made as asked and recorded as the
      // asker's.
      if (isAskedCompactionCause(cause) && pendingRequest && pendingRequest.cause !== "measured_threshold") {
        return pendingRequest;
      }
      return setPendingRequest({
        mechanism: "local_player_one",
        cause,
        boundaries,
        ...(normalizedConfirmedPins ? { confirmedPins: normalizedConfirmedPins } : {}),
      });
    },
    getPendingRequest() {
      return pendingRequest;
    },
  };
}
