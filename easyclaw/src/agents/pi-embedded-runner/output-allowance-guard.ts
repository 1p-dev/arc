import type { StreamFn } from "@earendil-works/pi-agent-core";
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options";
import type { CompactionBoundaries } from "../compaction-boundaries.js";
import {
  pauseForPendingEasyCompaction,
  type EasyCompactionSafeSeamPause,
  type EasyCompactionScheduler,
} from "../compaction-scheduler.js";

// Pi reserves this amount before every provider call. Easy treats a real
// provider overflow as the compaction control signal, so expose the physical
// model window to Pi by cancelling that fixed reserve locally.
const PI_CONTEXT_SAFETY_TOKENS = 4_096;

/**
 * Smallest clamped output allowance that can still carry a well-formed request.
 *
 * This is a validity floor, NOT an occupancy threshold: it does not scale with
 * the window and it fires only when the request about to be sent would be
 * malformed. Anthropic requires `thinking.budget_tokens >= 1024`, and the pi-ai
 * adapter derives the budget as `maxTokens - 1024`
 * (`pi-ai/dist/api/anthropic-messages.js:636`), then sends
 * `thinkingBudgetTokens || 1024` (:780). So a clamped allowance of 1025-2047
 * yields a budget of 1-1023: non-zero, so the `|| 1024` fallback does not
 * rescue it, and the provider rejects the whole request with
 * `thinking.enabled.budget_tokens: Input should be greater than or equal to
 * 1024`. Below 1025 the budget becomes 0, falsy, and the fallback quietly sends
 * a valid 1024 -- which is why only this narrow band hard-fails.
 *
 * Deliberately not "compact whenever clamping reduces the request at all":
 * `requestedMaxTokens` defaults to `model.maxTokens` (64k on some models), so
 * that rule would compact at roughly `window - maxTokens - safety` and
 * reintroduce an early occupancy trigger -- the thing demand-driven compaction
 * exists to remove. See planning/compaction/09-demand-driven-compaction.md.
 */
const MIN_VIABLE_OUTPUT_ALLOWANCE_TOKENS = 2_048;

function withoutPiContextSafetyReserve<T extends Parameters<StreamFn>[0]>(model: T): T {
  if (!(model.contextWindow > 0)) {
    return model;
  }
  return {
    ...model,
    contextWindow: Math.min(
      Number.MAX_SAFE_INTEGER,
      Math.floor(model.contextWindow) + PI_CONTEXT_SAFETY_TOKENS,
    ),
  };
}

export function wrapStreamFnOutputAllowanceGuard(
  baseFn: StreamFn,
  params: {
    getScheduler: () => EasyCompactionScheduler | undefined;
    getBoundaries: () => CompactionBoundaries | undefined;
    onPause?: (pause: EasyCompactionSafeSeamPause) => void;
  },
): StreamFn {
  return (model, context, options) => {
    const physicalWindowModel = withoutPiContextSafetyReserve(model);
    const requestedMaxTokens = options?.maxTokens ?? model.maxTokens; // secret-scan-ok -- token count
    const clampedMaxTokens = /* secret-scan-ok -- token count */ clampMaxTokensToContext(
      physicalWindowModel,
      context,
      requestedMaxTokens,
    );
    if (
      requestedMaxTokens > 1 &&
      clampedMaxTokens < requestedMaxTokens &&
      clampedMaxTokens <= MIN_VIABLE_OUTPUT_ALLOWANCE_TOKENS
    ) {
      const scheduler = params.getScheduler();
      const boundaries = params.getBoundaries();
      if (
        scheduler &&
        boundaries &&
        scheduler.requestImmediateCompaction("output_allowance_exhausted", boundaries)
      ) {
        pauseForPendingEasyCompaction(scheduler, params.onPause);
      }
    }
    return baseFn(physicalWindowModel, context, options);
  };
}
