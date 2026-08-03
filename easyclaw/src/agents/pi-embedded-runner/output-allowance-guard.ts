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
    if (
      requestedMaxTokens > 1 &&
      clampMaxTokensToContext(physicalWindowModel, context, requestedMaxTokens) === 1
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
