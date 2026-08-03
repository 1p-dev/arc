import type { StreamFn } from "@earendil-works/pi-agent-core";
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options";
import type { CompactionBoundaries } from "../compaction-boundaries.js";
import {
  pauseForPendingEasyCompaction,
  type EasyCompactionSafeSeamPause,
  type EasyCompactionScheduler,
} from "../compaction-scheduler.js";

export function wrapStreamFnOutputAllowanceGuard(
  baseFn: StreamFn,
  params: {
    getScheduler: () => EasyCompactionScheduler | undefined;
    getBoundaries: () => CompactionBoundaries | undefined;
    onPause?: (pause: EasyCompactionSafeSeamPause) => void;
  },
): StreamFn {
  return (model, context, options) => {
    const requestedMaxTokens = options?.maxTokens ?? model.maxTokens; // secret-scan-ok -- token count
    if (
      requestedMaxTokens > 1 &&
      clampMaxTokensToContext(model, context, requestedMaxTokens) === 1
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
    return baseFn(model, context, options);
  };
}
