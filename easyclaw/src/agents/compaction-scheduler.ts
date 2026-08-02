import type { CompactionBoundaries } from "./compaction-boundaries.js";

export type EasyCompactionRequest = {
  mechanism: "local_easy";
  projectedInputTokens: number;
  boundaries: CompactionBoundaries;
};

export type EasyCompactionScheduler = {
  observeProjectedInputTokens: (projectedInputTokens: number) => EasyCompactionRequest | undefined;
  getPendingRequest: () => EasyCompactionRequest | undefined;
};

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
  const enabled = params.enabled !== false && params.boundaries.suppression === undefined;

  return {
    observeProjectedInputTokens(projectedInputTokens) {
      if (!enabled || pendingRequest) {
        return pendingRequest;
      }
      const normalized =
        typeof projectedInputTokens === "number" && Number.isFinite(projectedInputTokens)
          ? Math.max(0, Math.floor(projectedInputTokens))
          : 0;
      if (normalized < params.boundaries.compactionTriggerTokens) {
        return undefined;
      }
      pendingRequest = {
        mechanism: "local_easy",
        projectedInputTokens: normalized,
        boundaries: params.boundaries,
      };
      params.onTrigger?.(pendingRequest);
      return pendingRequest;
    },
    getPendingRequest() {
      return pendingRequest;
    },
  };
}
