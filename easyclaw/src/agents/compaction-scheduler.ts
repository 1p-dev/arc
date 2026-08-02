import type { CompactionBoundaries } from "./compaction-boundaries.js";
import {
  isCompactionImpossibleFitReason,
  type CompactionImpossibleFitReason,
} from "./compaction-policy.js";

export type EasyCompactionRequest = {
  mechanism: "local_easy";
  projectedInputTokens: number;
  boundaries: CompactionBoundaries;
};

export type EasyCompactionScheduler = {
  observeProjectedInputTokens: (
    projectedInputTokens: number,
    boundaries?: CompactionBoundaries,
  ) => EasyCompactionRequest | undefined;
  getPendingRequest: () => EasyCompactionRequest | undefined;
};

export type EasyCompactionPausedResolution =
  | { action: "resume_after_compaction" }
  | { action: "retry_once_without_threshold"; reason: "no_real_history" }
  | { action: "impossible_fit"; reason: CompactionImpossibleFitReason }
  | { action: "failed"; reason?: string };

export type EasyCompactionContinuationGate = {
  resolvePausedCompaction: (result: {
    ok: boolean;
    compacted: boolean;
    reason?: string;
  }) => EasyCompactionPausedResolution;
  consumeThresholdSuppression: () => boolean;
};

export function createEasyCompactionContinuationGate(): EasyCompactionContinuationGate {
  let thresholdSuppressionPending = false;

  return {
    resolvePausedCompaction(result) {
      if (result.ok && result.compacted) {
        return { action: "resume_after_compaction" };
      }
      if (result.ok && result.reason === "no_real_history") {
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

export class EasyCompactionSafeSeamPause extends Error {
  readonly request: EasyCompactionRequest;

  constructor(request: EasyCompactionRequest) {
    super("Easy compaction is pending at the next pre-call safe seam");
    this.name = "EasyCompactionSafeSeamPause";
    this.request = request;
  }
}

export function pauseForPendingEasyCompaction(
  scheduler: EasyCompactionScheduler | undefined,
): void {
  const request = scheduler?.getPendingRequest();
  if (request) {
    throw new EasyCompactionSafeSeamPause(request);
  }
}

export function isEasyCompactionSafeSeamPause(
  value: unknown,
): value is EasyCompactionSafeSeamPause {
  return value instanceof EasyCompactionSafeSeamPause;
}

export function createEasyCompactionScheduler(params: {
  boundaries: CompactionBoundaries;
  enabled?: boolean;
  onTrigger?: (request: EasyCompactionRequest) => void;
}): EasyCompactionScheduler {
  let pendingRequest: EasyCompactionRequest | undefined;
  const enabled = params.enabled !== false;

  return {
    observeProjectedInputTokens(projectedInputTokens, nextBoundaries) {
      const boundaries = nextBoundaries ?? params.boundaries;
      const normalized =
        typeof projectedInputTokens === "number" && Number.isFinite(projectedInputTokens)
          ? Math.max(0, Math.floor(projectedInputTokens))
          : 0;
      if (
        !enabled ||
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
      const wasPending = pendingRequest !== undefined;
      pendingRequest = {
        mechanism: "local_easy",
        projectedInputTokens: normalized,
        boundaries,
      };
      if (!wasPending) {
        params.onTrigger?.(pendingRequest);
      }
      return pendingRequest;
    },
    getPendingRequest() {
      return pendingRequest;
    },
  };
}
