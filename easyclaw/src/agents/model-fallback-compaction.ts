import type {
  BeforeUndersizedCandidateParams,
  BeforeUndersizedCandidateResult,
} from "./model-fallback.js";

type FallbackCompactionResult = {
  compacted: boolean;
  result?: { tokensAfter?: number };
};

const MODEL_FALLBACK_CHARS_PER_TOKEN_ESTIMATE = 4;

function normalizeTokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

/** Estimate pending text that is not present in the last persisted prompt snapshot yet. */
export function estimateModelFallbackPendingInputTokens(
  ...segments: Array<string | null | undefined>
): number {
  const chars = segments.reduce(
    (total, segment) => total + (typeof segment === "string" ? segment.length : 0),
    0,
  );
  return chars > 0 ? Math.max(1, Math.ceil(chars / MODEL_FALLBACK_CHARS_PER_TOKEN_ESTIMATE)) : 0;
}

export function createModelFallbackCompactionController(params: {
  initialProjectedInputTokens?: number;
  /** Input queued for this turn but absent from the persisted prompt snapshot. */
  pendingInputTokens?: number;
  compact: (candidate: BeforeUndersizedCandidateParams) => Promise<FallbackCompactionResult>;
}) {
  let persistedInputTokens = normalizeTokenCount(params.initialProjectedInputTokens);
  let pendingInputTokens = normalizeTokenCount(params.pendingInputTokens);

  const getProjectedInputTokens = (): number => persistedInputTokens + pendingInputTokens;

  return {
    /** Add one newly queued turn before its first provider attempt. */
    includePendingInputTokens(next: number): void {
      pendingInputTokens += normalizeTokenCount(next);
    },
    observeProjectedInputTokens(next: number): void {
      if (typeof next === "number" && Number.isFinite(next) && next >= 0) {
        // Monitor observations are absolute prompt occupancy that already
        // includes the queued turn, so they supersede both tracked parts.
        persistedInputTokens = Math.floor(next);
        pendingInputTokens = 0;
      }
    },
    getProjectedInputTokens,
    async beforeUndersizedCandidate(
      candidate: BeforeUndersizedCandidateParams,
    ): Promise<BeforeUndersizedCandidateResult> {
      const result = await params.compact(candidate);
      const tokensAfter = result.result?.tokensAfter;
      if (typeof tokensAfter === "number" && Number.isFinite(tokensAfter) && tokensAfter >= 0) {
        // Compaction reads persisted history before the queued input is
        // dispatched, so its tokensAfter does not include pendingInputTokens.
        persistedInputTokens = Math.floor(tokensAfter);
      }
      return {
        compacted: result.compacted,
        projectedInputTokens: getProjectedInputTokens(),
      };
    },
  };
}
