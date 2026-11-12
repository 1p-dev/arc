import type { CompactionBoundaries } from "./compaction-boundaries.js";
import { isCompactionImpossibleFitReason, type CompactionImpossibleFitReason } from "./compaction-policy.js";

/**
 * Why a compaction is pending. `agent_requested` is the session's own agent
 * asking, through `oc_subagents` action `compact`, and `user_requested` the
 * operator asking while the turn runs ("Compact now" or `/compact`, through
 * agents/compaction-request.ts); both come in through
 * run/agent-compaction-seam.ts. Each is held until the next safe seam like the
 * output floor, and is never a reason to end the turn, whatever the
 * compaction's outcome.
 */
export type PlayerOneCompactionRequestCause =
  | "estimated_threshold"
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

/** Causes that stay pending until the seam, whatever the next size observation says. */
function isHeldCause(cause: PlayerOneCompactionRequestCause | undefined): boolean {
  return cause === "output_allowance_exhausted" || isAskedCompactionCause(cause);
}

export type PlayerOneCompactionRequest = {
  mechanism: "local_player_one";
  cause: PlayerOneCompactionRequestCause;
  projectedInputTokens?: number;
  boundaries: CompactionBoundaries;
};

export type PlayerOneCompactionScheduler = {
  observeProjectedInputTokens: (
    projectedInputTokens: number,
    boundaries?: CompactionBoundaries,
  ) => PlayerOneCompactionRequest | undefined;
  requestImmediateCompaction: (
    cause: Exclude<PlayerOneCompactionRequestCause, "estimated_threshold">,
    boundaries?: CompactionBoundaries,
  ) => PlayerOneCompactionRequest | undefined;
  getPendingRequest: () => PlayerOneCompactionRequest | undefined;
};

export type PlayerOneCompactionPausedResolution =
  | { action: "resume_after_compaction" }
  | { action: "retry_once_without_threshold"; reason: "no_real_history" }
  | { action: "impossible_fit"; reason: CompactionImpossibleFitReason }
  | { action: "failed"; reason?: string };

export type PlayerOneCompactionContinuationGate = {
  resolvePausedCompaction: (result: {
    ok: boolean;
    compacted: boolean;
    reason?: string;
    cause?: PlayerOneCompactionRequestCause;
  }) => PlayerOneCompactionPausedResolution;
  consumeThresholdSuppression: () => boolean;
};

export const PLAYER_ONE_COMPACTION_SAFE_SEAM_PAUSE_MESSAGE =
  "Player One compaction is pending at the next pre-call safe seam";

export function createPlayerOneCompactionContinuationGate(): PlayerOneCompactionContinuationGate {
  let thresholdSuppressionPending = false;

  return {
    resolvePausedCompaction(result) {
      // An asked-for compaction is optional: whatever became of it (compacted,
      // nothing to reduce, failed), the turn it paused goes on. The durable
      // status entry tells the model the outcome.
      if ((result.ok && result.compacted) || isAskedCompactionCause(result.cause)) {
        return { action: "resume_after_compaction" };
      }
      if (result.ok && result.reason === "no_real_history" && result.cause !== "output_allowance_exhausted") {
        thresholdSuppressionPending = true;
        return { action: "retry_once_without_threshold", reason: "no_real_history" };
      }
      if (isCompactionImpossibleFitReason(result.reason)) {
        return { action: "impossible_fit", reason: result.reason };
      }
      return { action: "failed", ...(result.reason ? { reason: result.reason } : {}) };
    },
    consumeThresholdSuppression() {
      const suppress = thresholdSuppressionPending;
      thresholdSuppressionPending = false;
      return suppress;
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
  enabled?: boolean;
  thresholdEnabled?: boolean;
  onTrigger?: (request: PlayerOneCompactionRequest) => void;
}): PlayerOneCompactionScheduler {
  let pendingRequest: PlayerOneCompactionRequest | undefined;
  const enabled = params.enabled !== false;
  const thresholdEnabled = params.thresholdEnabled === true;

  const setPendingRequest = (request: PlayerOneCompactionRequest): PlayerOneCompactionRequest => {
    const wasPending = pendingRequest !== undefined;
    pendingRequest = request;
    if (!wasPending) {
      params.onTrigger?.(request);
    }
    return request;
  };

  return {
    observeProjectedInputTokens(projectedInputTokens, nextBoundaries) {
      const boundaries = nextBoundaries ?? params.boundaries;
      const normalized =
        typeof projectedInputTokens === "number" && Number.isFinite(projectedInputTokens)
          ? Math.max(0, Math.floor(projectedInputTokens))
          : 0;
      if (pendingRequest && isHeldCause(pendingRequest.cause)) {
        if (pendingRequest.boundaries !== boundaries) {
          pendingRequest = { ...pendingRequest, boundaries };
        }
        return pendingRequest;
      }
      if (
        !enabled ||
        !thresholdEnabled ||
        boundaries.suppression !== undefined ||
        boundaries.impossibleFitReason !== undefined ||
        normalized < boundaries.compactionTriggerTokens
      ) {
        pendingRequest = undefined;
        return undefined;
      }
      if (pendingRequest?.boundaries === boundaries) {
        if (pendingRequest.projectedInputTokens !== normalized) {
          pendingRequest = {
            ...pendingRequest,
            projectedInputTokens: normalized,
          };
        }
        return pendingRequest;
      }
      return setPendingRequest({
        mechanism: "local_player_one",
        cause: "estimated_threshold",
        projectedInputTokens: normalized,
        boundaries,
      });
    },
    requestImmediateCompaction(cause, nextBoundaries) {
      const boundaries = nextBoundaries ?? params.boundaries;
      if (!enabled || boundaries.suppression !== undefined || boundaries.impossibleFitReason !== undefined) {
        return undefined;
      }
      if (pendingRequest?.cause === cause && pendingRequest.boundaries === boundaries) {
        return pendingRequest;
      }
      // The agent or the operator asking while another compaction is already
      // pending joins it: one is coming at the seam either way, and the pending
      // cause keeps its own handling (the output floor still ends a turn it
      // cannot save).
      if (isAskedCompactionCause(cause) && pendingRequest) {
        return pendingRequest;
      }
      return setPendingRequest({
        mechanism: "local_player_one",
        cause,
        boundaries,
      });
    },
    getPendingRequest() {
      return pendingRequest;
    },
  };
}
