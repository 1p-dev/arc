import { createSubsystemLogger } from "../logging/subsystem.js";
import { WARNING_REARM_WINDOW_RATIO, type CompactionBoundaries } from "./compaction-boundaries.js";
import { CHARS_PER_TOKEN_ESTIMATE } from "./pi-embedded-runner/tool-result-char-estimator.js";
import type {
  DeliverSessionInputParams,
  DeliverSessionInputResult,
} from "./session-input/types.js";

const log = createSubsystemLogger("compaction-warning");

export const COMPACTION_WARNING_ROLLUP_KEY = "compaction:warning";
export const COMPACTION_WARNING_MECHANISM = "local";

type DeliverCompactionWarning = (
  params: DeliverSessionInputParams,
) => Promise<DeliverSessionInputResult>;

type CompactionWarningLogger = (message: string) => void;

export type CompactionWarningGenerationParams = {
  compactionMarker: string | "none";
  provider: string;
  model: string;
};

export function buildCompactionWarningGeneration(
  params: CompactionWarningGenerationParams,
): string {
  const marker = params.compactionMarker.trim() || "none";
  return `${marker}:${params.provider.trim()}/${params.model.trim()}`;
}

function buildCompactionWarningText(remainingTokens: number): string {
  return `[Pre-compaction notice]
Automatic context compaction is approaching. About ${remainingTokens} input tokens remain before the platform-managed trigger.

If work is active, continue it and leave it in a state that can be resumed from a checkpoint before the trigger is reached. If no work is active, do not start or repeat work solely because of this notice.

Tell the user only if compaction may interrupt a sensitive operation, requires their choice, or risks losing content that must remain exact. Do not announce routine compaction.

The platform controls compaction. Do not attempt to start, defer or cancel it.`;
}

async function defaultDeliver(
  params: DeliverSessionInputParams,
): Promise<DeliverSessionInputResult> {
  const { deliverSystemSessionInput } = await import("./session-input/system-delivery.runtime.js");
  return await deliverSystemSessionInput(params);
}

export function emitCompactionWarning(params: {
  sessionKey: string;
  generation: string;
  provider: string;
  model: string;
  projectedTokens: number;
  boundaries: CompactionBoundaries;
  deliver?: DeliverCompactionWarning;
  logWarn?: CompactionWarningLogger;
}): void {
  const projectedTokens = Math.max(0, Math.floor(params.projectedTokens));
  const remainingTokens = Math.max(
    0,
    Math.floor(params.boundaries.compactionTriggerTokens - projectedTokens),
  );
  const idempotencyKey = `compaction-warning:${params.sessionKey}:${params.generation}`;
  const deliver = params.deliver ?? defaultDeliver;
  const logWarn = params.logWarn ?? ((message: string) => log.warn(message));

  void Promise.resolve()
    .then(
      async () =>
        await deliver({
          sessionKey: params.sessionKey,
          idempotencyKey,
          steerMode: "interrupt",
          input: {
            kind: "system",
            type: "compaction-warning",
            text: buildCompactionWarningText(remainingTokens),
            severity: "warn",
            rollupKey: COMPACTION_WARNING_ROLLUP_KEY,
            modelContextLimit: 1,
            data: {
              projectedTokens,
              contextWindowTokens: params.boundaries.contextWindowTokens, // secret-scan-ok
              warningBoundaryTokens: params.boundaries.warningBoundaryTokens, // secret-scan-ok
              compactionTriggerTokens: params.boundaries.compactionTriggerTokens, // secret-scan-ok
              remainingTokens,
              model: `${params.provider}/${params.model}`,
              mechanism: COMPACTION_WARNING_MECHANISM,
              generation: params.generation,
            },
          },
        }),
    )
    .catch((error) => {
      logWarn(
        `compaction warning delivery failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
}

export type CompactionWarningMonitorSnapshot = {
  projectedTokens: number | undefined;
  estimatedContextChars: number | undefined;
  observedPromptTokens: number | undefined;
  armed: boolean;
  aboveBoundary: boolean;
  emitted: boolean;
  suppressed: boolean;
};

export type CompactionWarningMonitor = {
  observeEstimatedContextChars: (estimatedContextChars: number) => number;
  observeAssistantPromptTokens: (promptTokens: number) => number; // secret-scan-ok
  snapshot: () => CompactionWarningMonitorSnapshot;
};

export function createCompactionWarningMonitor(params: {
  boundaries: CompactionBoundaries;
  onWarning: (projectedTokens: number) => void;
}): CompactionWarningMonitor {
  let projectedTokens: number | undefined;
  let estimatedContextChars: number | undefined;
  let observedContextChars: number | undefined;
  let observedPromptTokens: number | undefined;
  let armed = true;
  let aboveBoundary = false;
  let emitted = false;
  const hysteresisTokens = Math.floor(
    params.boundaries.contextWindowTokens * WARNING_REARM_WINDOW_RATIO,
  );
  const rearmBoundaryTokens = Math.max(
    0,
    params.boundaries.warningBoundaryTokens - hysteresisTokens,
  );

  const observeProjection = (value: number): number => {
    const next = Math.max(0, Math.floor(value));
    projectedTokens = next;

    if (next < rearmBoundaryTokens) {
      armed = true;
      aboveBoundary = false;
      return next;
    }
    if (next < params.boundaries.warningBoundaryTokens) {
      aboveBoundary = false;
      return next;
    }
    if (!aboveBoundary && armed) {
      aboveBoundary = true;
      armed = false;
      if (!emitted && !params.boundaries.suppression) {
        emitted = true;
        params.onWarning(next);
      }
    }
    return next;
  };

  return {
    observeEstimatedContextChars(nextEstimatedContextChars) {
      const normalizedChars = Math.max(0, Math.floor(nextEstimatedContextChars));
      estimatedContextChars = normalizedChars;
      if (observedPromptTokens === undefined || observedContextChars === undefined) {
        return observeProjection(Math.ceil(normalizedChars / CHARS_PER_TOKEN_ESTIMATE));
      }
      const trailingChars = normalizedChars - observedContextChars;
      return observeProjection(
        Math.max(0, observedPromptTokens + Math.ceil(trailingChars / CHARS_PER_TOKEN_ESTIMATE)),
      );
    },
    observeAssistantPromptTokens(nextPromptTokens) {
      observedPromptTokens = Math.max(0, Math.floor(nextPromptTokens));
      observedContextChars = estimatedContextChars;
      return observeProjection(observedPromptTokens);
    },
    snapshot() {
      return {
        projectedTokens,
        estimatedContextChars,
        observedPromptTokens,
        armed,
        aboveBoundary,
        emitted,
        suppressed: params.boundaries.suppression !== undefined,
      };
    },
  };
}
