import type { CompactionBoundaries } from "./compaction-boundaries.js";
import { isCompactionImpossibleFitReason, type CompactionImpossibleFitReason } from "./compaction-policy.js";

export type PlayerOneCompactionRequestCause = "estimated_threshold" | "output_allowance_exhausted";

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
    cause: Extract<PlayerOneCompactionRequestCause, "output_allowance_exhausted">,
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
      if (result.ok && result.compacted) {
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
      if (pendingRequest?.cause === "output_allowance_exhausted") {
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
