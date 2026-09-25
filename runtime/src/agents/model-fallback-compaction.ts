import { resolveSessionProjectedInputTokens, type SessionEntry } from "../config/sessions/types.js";
import type { ModelRef, ThreadMeasurement } from "../sessions/thread-size.js";
import type { BeforeUndersizedCandidateParams, BeforeUndersizedCandidateResult } from "./model-fallback.js";

type FallbackCompactionResult = {
  compacted: boolean;
  result?: { tokensAfter?: number };
};

type FallbackCompactionCandidate = BeforeUndersizedCandidateParams & {
  /** Persisted prompt occupancy only; queued input is not yet compactable. */
  persistedInputTokens: number;
};

function normalizeTokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value))
    : 0;
}

function normalizeOptionalTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value))
    : undefined;
}

function addTokenCounts(left: unknown, right: unknown): number {
  const leftTokens = normalizeTokenCount(left);
  const rightTokens = normalizeTokenCount(right);
  return leftTokens >= Number.MAX_SAFE_INTEGER - rightTokens ? Number.MAX_SAFE_INTEGER : leftTokens + rightTokens;
}

type ModelFallbackSessionUsage = Pick<
  SessionEntry,
  | "totalTokens"
  | "totalTokensFresh"
  | "inputTokens"
  | "outputTokens"
  | "lastCallOutputTokens"
  | "cacheRead"
  | "cacheWrite"
>;

/** Project the persisted transcript at the start of its next provider turn. */
export function resolveModelFallbackInitialInputTokens(entry: ModelFallbackSessionUsage | null | undefined): number {
  return resolveSessionProjectedInputTokens(entry);
}

/** Bound pending text that is not present in the last persisted prompt snapshot yet. */
export function estimateModelFallbackPendingInputTokens(...segments: Array<string | null | undefined>): number {
  let bytes = 0;
  for (const segment of segments) {
    if (typeof segment !== "string") {
      continue;
    }
    bytes = addTokenCounts(bytes, Buffer.byteLength(segment, "utf8"));
  }
  // A tokenizer cannot emit more byte-level tokens than the UTF-8 payload has
  // bytes. This deliberately favours safe admission over an average /4 guess.
  return bytes;
}

/**
 * A run result with the compactions made before its fallback candidate added
 * to its own compaction count, for callers whose session accounting reads the
 * result (`updateSessionStoreAfterAgentRun`). Unchanged with none, or with no
 * agent meta to carry them.
 */
export function withFallbackCompactions<T extends { meta: { agentMeta?: { compactionCount?: number } } }>(
  result: T,
  count: number,
): T {
  const agentMeta = result.meta.agentMeta;
  if (count <= 0 || !agentMeta) {
    return result;
  }
  return {
    ...result,
    meta: { ...result.meta, agentMeta: { ...agentMeta, compactionCount: (agentMeta.compactionCount ?? 0) + count } },
  };
}

export function createModelFallbackCompactionController(params: {
  initialProjectedInputTokens?: number;
  /** Input queued for this turn but absent from the persisted prompt snapshot. */
  pendingInputTokens?: number;
  compact: (candidate: FallbackCompactionCandidate) => Promise<FallbackCompactionResult>;
}) {
  let persistedInputTokens = normalizeTokenCount(params.initialProjectedInputTokens);
  let pendingInputTokens = normalizeTokenCount(params.pendingInputTokens);
  let hasAbsolutePromptObservation = false;
  // Which model's tokenizer produced the current absolute observation (#503).
  // The persisted baseline carries no provenance, so this starts unknown and
  // is only ever set by a real provider observation.
  let observedOn: ModelRef | undefined;
  // Compactions made before a fallback candidate: they happen outside any run
  // attempt, so no attempt reports them, and the caller adds them to its own
  // accounting (`withFallbackCompactions`, or its run's compaction count).
  let compactions = 0;

  const getProjectedInputTokens = (): number => addTokenCounts(persistedInputTokens, pendingInputTokens);

  return {
    /** Add one newly queued turn before its first provider attempt. */
    includePendingInputTokens(next: number): void {
      pendingInputTokens = addTokenCounts(pendingInputTokens, next);
    },
    /** Replace the baseline only with prompt usage reported by a real provider call. */
    observeProviderPromptTokens(next: number, measuredOn?: ModelRef): void {
      if (typeof next === "number" && Number.isFinite(next) && next > 0) {
        // Provider observations are absolute prompt occupancy that already
        // includes the queued turn, so they supersede both tracked parts.
        persistedInputTokens = Math.floor(next);
        pendingInputTokens = 0;
        hasAbsolutePromptObservation = true;
        observedOn = measuredOn;
      }
    },
    /**
     * The projection with its provenance, for admission decisions that must
     * distinguish same-family evidence from a family-blind estimate (#503).
     * `measuredOn` is present only while the projection IS a real provider
     * observation; pending-text additions and turn carries drop it.
     */
    getProjectedInputMeasurement(): ThreadMeasurement {
      return {
        tokens: getProjectedInputTokens(),
        ...(hasAbsolutePromptObservation && pendingInputTokens === 0 && observedOn ? { measuredOn: observedOn } : {}),
      };
    },
    /** Carry one completed turn into another turn using the same controller. */
    completeTurn(params: { promptTokens?: number; outputTokens?: number }): void {
      const promptTokens = normalizeOptionalTokenCount(params.promptTokens);
      const outputTokens = normalizeOptionalTokenCount(params.outputTokens);
      if (outputTokens === undefined || (promptTokens === undefined && !hasAbsolutePromptObservation)) {
        persistedInputTokens = Number.MAX_SAFE_INTEGER;
        pendingInputTokens = 0;
        hasAbsolutePromptObservation = false;
        observedOn = undefined;
        return;
      }
      persistedInputTokens = addTokenCounts(promptTokens ?? getProjectedInputTokens(), outputTokens);
      pendingInputTokens = 0;
      hasAbsolutePromptObservation = false;
      observedOn = undefined;
    },
    getProjectedInputTokens,
    /** How many compactions ran before a fallback candidate this turn. */
    compactionsBeforeCandidates(): number {
      return compactions;
    },
    async beforeUndersizedCandidate(
      candidate: BeforeUndersizedCandidateParams,
    ): Promise<BeforeUndersizedCandidateResult> {
      const result = await params.compact({
        ...candidate,
        persistedInputTokens,
      });
      if (result.compacted) {
        compactions += 1;
      }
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
