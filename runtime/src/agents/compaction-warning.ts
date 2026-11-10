import type { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { WARNING_REARM_WINDOW_RATIO, type CompactionBoundaries } from "./compaction-boundaries.js";
import { readCompletedCompactionOperationId, readLatestCompletedCompactionMarker } from "./compaction-status.js";
import { CHARS_PER_TOKEN_ESTIMATE } from "./pi-embedded-runner/tool-result-char-estimator.js";
import type { DeliverSessionInputParams, DeliverSessionInputResult } from "./session-input/types.js";
import { derivePromptTokens, normalizeUsage, type UsageLike } from "./usage.js";

const log = createSubsystemLogger("compaction-warning");

export const COMPACTION_WARNING_ROLLUP_KEY = "compaction:warning";
export const COMPACTION_WARNING_MECHANISM = "local";

type DeliverCompactionWarning = (params: DeliverSessionInputParams) => Promise<DeliverSessionInputResult>;

type CompactionWarningLogger = (message: string) => void;

export type CompactionWarningGenerationParams = {
  /** The marker, or the literal `"none"`. */
  compactionMarker: string;
  provider: string;
  model: string;
};

export function buildCompactionWarningGeneration(params: CompactionWarningGenerationParams): string {
  const marker = params.compactionMarker.trim() || "none";
  return `${marker}:${params.provider.trim()}/${params.model.trim()}`;
}

export type CompactionWarningMonitorInitialState = {
  armed: boolean;
  emitted: boolean;
  authoritativeRearmPending: boolean;
};

type CompactionWarningHistory = {
  generation: string;
  model: string;
};

function readCompactionWarningHistory(message: unknown): CompactionWarningHistory | undefined {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return undefined;
  }
  const meta = (message as { playerOneSystem?: unknown }).playerOneSystem;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    return undefined;
  }
  const typedMeta = meta as { type?: unknown; data?: unknown };
  if (
    typedMeta.type !== "compaction-warning" ||
    !typedMeta.data ||
    typeof typedMeta.data !== "object" ||
    Array.isArray(typedMeta.data)
  ) {
    return undefined;
  }
  const data = typedMeta.data as Record<string, unknown>;
  const generation = typeof data.generation === "string" ? data.generation.trim() : "";
  const model = typeof data.model === "string" ? data.model.trim() : "";
  return generation && model ? { generation, model } : undefined;
}

/** A reply's `provider/model` and the provider's count of the prompt it answered. */
export function readAssistantPromptObservation(message: unknown):
  | {
      model?: string;
      promptTokens?: number;
    }
  | undefined {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return undefined;
  }
  const record = message as Record<string, unknown>;
  if (record.role !== "assistant") {
    return undefined;
  }
  const provider = typeof record.provider === "string" ? record.provider.trim() : "";
  const model = typeof record.model === "string" ? record.model.trim() : "";
  const usage =
    record.usage && typeof record.usage === "object" && !Array.isArray(record.usage)
      ? (record.usage as UsageLike)
      : undefined;
  const promptTokens = derivePromptTokens(normalizeUsage(usage)); // secret-scan-ok -- token count
  return {
    ...(provider && model ? { model: `${provider}/${model}` } : {}),
    ...(promptTokens !== undefined ? { promptTokens } : {}),
  };
}

export type CompactionWarningRuntimeState = {
  /** The marker, or the literal `"none"`. */
  compactionMarker: string;
  generation: string;
  initialState: CompactionWarningMonitorInitialState;
};

export function resolveCompactionWarningRuntimeState(params: {
  sessionManager?: Pick<SessionManager, "getEntries">;
  transcriptPath?: string;
  provider: string;
  model: string;
  boundaries: CompactionBoundaries;
}): CompactionWarningRuntimeState {
  const entries = params.sessionManager?.getEntries() ?? [];
  const currentModel = `${params.provider.trim()}/${params.model.trim()}`;
  const rearmBoundaryTokens = Math.max(
    0,
    params.boundaries.warningBoundaryTokens -
      Math.floor(params.boundaries.contextWindowTokens * WARNING_REARM_WINDOW_RATIO),
  );
  let latest: CompactionWarningHistory | undefined;
  let latestAssistantModel: string | undefined;
  let observedCurrentGenerationBelowRearm = false;
  let compactionMarker: string | undefined;
  let scanningCurrentGeneration = true;
  let foundCurrentGenerationStart = false;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry?.type !== "message") {
      continue;
    }
    const assistant =
      scanningCurrentGeneration || latestAssistantModel === undefined
        ? readAssistantPromptObservation(entry.message)
        : undefined;
    if (assistant) {
      latestAssistantModel ??= assistant.model;
      if (
        scanningCurrentGeneration &&
        assistant.model === currentModel &&
        assistant.promptTokens !== undefined &&
        assistant.promptTokens < rearmBoundaryTokens
      ) {
        observedCurrentGenerationBelowRearm = true;
      }
    }
    latest ??= readCompactionWarningHistory(entry.message);
    const completedOperationId = readCompletedCompactionOperationId(entry.message);
    if (scanningCurrentGeneration && completedOperationId) {
      compactionMarker = completedOperationId;
      scanningCurrentGeneration = false;
      foundCurrentGenerationStart = true;
    }
    if (!scanningCurrentGeneration && latest && latestAssistantModel !== undefined) {
      break;
    }
  }

  const resolvedCompactionMarker =
    compactionMarker ?? readLatestCompletedCompactionMarker({ transcriptPath: params.transcriptPath });
  if (resolvedCompactionMarker === "none") {
    foundCurrentGenerationStart = true;
  }
  const generation = buildCompactionWarningGeneration({
    compactionMarker: resolvedCompactionMarker,
    provider: params.provider,
    model: params.model,
  });
  const result = (initialState: CompactionWarningMonitorInitialState): CompactionWarningRuntimeState => ({
    compactionMarker: resolvedCompactionMarker,
    generation,
    initialState,
  });

  if (latestAssistantModel && latestAssistantModel !== currentModel) {
    return result({ armed: true, emitted: false, authoritativeRearmPending: false });
  }
  if (!latest) {
    return result({ armed: true, emitted: false, authoritativeRearmPending: false });
  }
  if (latest.generation === generation) {
    return result({ armed: false, emitted: true, authoritativeRearmPending: false });
  }
  if (latest.model === currentModel) {
    return result(
      foundCurrentGenerationStart && observedCurrentGenerationBelowRearm
        ? { armed: true, emitted: false, authoritativeRearmPending: false }
        : { armed: false, emitted: false, authoritativeRearmPending: true },
    );
  }
  return result({ armed: true, emitted: false, authoritativeRearmPending: false });
}

/**
 * The last rung of the ladder the context notices start (`context-notices.ts`),
 * so it shows the same figures they do. Since 2026-11-10 an agent may start its
 * own compaction (`oc_subagents` action `compact`), so the text offers that
 * instead of forbidding it; the automatic one still cannot be put off.
 */
export function buildCompactionWarningText(params: {
  projectedTokens: number;
  contextWindowTokens: number;
  remainingTokens: number;
}): string {
  const format = (value: number) => Math.round(value).toLocaleString("en-US");
  const pct =
    params.contextWindowTokens > 0
      ? Math.min(100, Math.floor((params.projectedTokens / params.contextWindowTokens) * 100))
      : 100;
  return `[Pre-compaction notice]
Automatic context compaction is near: your context is ${pct}% full, about ${format(params.projectedTokens)} of ${format(params.contextWindowTokens)} tokens, and about ${format(params.remainingTokens)} remain before the platform compacts it.

If work is active, continue it and leave it in a state that can be resumed from a checkpoint: save whatever must outlive the summary, and pin a short note of where you are if you need one. If this is a good place to pause, you can compact now with \`oc_subagents\` action \`compact\` instead of waiting. The automatic compaction cannot be deferred or cancelled. If no work is active, do not start or repeat work solely because of this notice.

Tell the user only if compaction may interrupt a sensitive operation, requires their choice, or risks losing content that must remain exact. Do not announce routine compaction.`;
}

async function defaultDeliver(params: DeliverSessionInputParams): Promise<DeliverSessionInputResult> {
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
  const remainingTokens = Math.max(0, Math.floor(params.boundaries.compactionTriggerTokens - projectedTokens));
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
            text: buildCompactionWarningText({
              projectedTokens,
              contextWindowTokens: params.boundaries.contextWindowTokens, // secret-scan-ok -- token count
              remainingTokens,
            }),
            severity: "warn",
            rollupKey: COMPACTION_WARNING_ROLLUP_KEY,
            modelContextLimit: 1,
            data: {
              projectedTokens,
              contextWindowTokens: params.boundaries.contextWindowTokens, // secret-scan-ok
              warningBoundaryTokens: params.boundaries.warningBoundaryTokens, // secret-scan-ok
              compactionTriggerTokens: params.boundaries.compactionTriggerTokens, // secret-scan-ok
              ...(params.boundaries.diagnostics
                ? {
                    estimatedImmutablePromptTokens: params.boundaries.diagnostics.estimatedImmutablePromptTokens, // secret-scan-ok
                  }
                : {}),
              remainingTokens,
              model: `${params.provider}/${params.model}`,
              mechanism: COMPACTION_WARNING_MECHANISM,
              generation: params.generation,
            },
          },
        }),
    )
    .catch((error) => {
      logWarn(`compaction warning delivery failed: ${error instanceof Error ? error.message : String(error)}`);
    });
}

export type CompactionWarningMonitorSnapshot = {
  projectedTokens: number | undefined;
  estimatedContextChars: number | undefined;
  estimatedImmutablePromptTokens: number;
  observedPromptTokens: number | undefined;
  observedImmutablePromptTokens: number | undefined;
  armed: boolean;
  aboveBoundary: boolean;
  emitted: boolean;
  authoritativeRearmPending: boolean;
  suppressed: boolean;
};

export type CompactionWarningMonitor = {
  updateBoundaries: (boundaries: CompactionBoundaries) => void;
  observeEstimatedContextChars: (
    estimatedContextChars: number,
    estimatedImmutablePromptTokens?: number,
    suppressWarning?: boolean,
  ) => number;
  observeAssistantPromptTokens: (promptTokens: number) => number; // secret-scan-ok
  snapshot: () => CompactionWarningMonitorSnapshot;
};

export function createCompactionWarningMonitor(params: {
  boundaries: CompactionBoundaries;
  onWarning: (projectedTokens: number) => void;
  initialState?: CompactionWarningMonitorInitialState;
  estimatedImmutablePromptTokens?: number;
}): CompactionWarningMonitor {
  let boundaries = params.boundaries;
  let projectedTokens: number | undefined;
  let estimatedContextChars: number | undefined;
  let observedContextChars: number | undefined;
  let observedPromptTokens: number | undefined;
  let observedImmutablePromptTokens: number | undefined;
  let armed = params.initialState?.armed ?? true;
  let aboveBoundary = false;
  let emitted = params.initialState?.emitted ?? false;
  let authoritativeRearmPending = params.initialState?.authoritativeRearmPending ?? false;
  let estimatedImmutablePromptTokens = Math.max(0, Math.floor(params.estimatedImmutablePromptTokens ?? 0));
  let hysteresisTokens =
    /* secret-scan-ok -- token count */ Math.floor(boundaries.contextWindowTokens * WARNING_REARM_WINDOW_RATIO);
  let rearmBoundaryTokens = Math.max(0, boundaries.warningBoundaryTokens - hysteresisTokens);
  let fixedSuppression = boundaries.suppression !== undefined || boundaries.impossibleFitReason !== undefined;
  let suppressed = fixedSuppression;

  const observeProjection = (value: number, authoritative: boolean): number => {
    const next = Math.max(0, Math.floor(value));
    projectedTokens = next;

    if (authoritative) {
      authoritativeRearmPending = false;
    } else if (authoritativeRearmPending) {
      return next;
    }

    if (next < rearmBoundaryTokens) {
      armed = true;
      aboveBoundary = false;
      return next;
    }
    if (next < boundaries.warningBoundaryTokens) {
      aboveBoundary = false;
      return next;
    }
    if (!aboveBoundary) {
      aboveBoundary = true;
      if (armed) {
        armed = false;
        if (!emitted && !suppressed) {
          emitted = true;
          params.onWarning(next);
        }
      }
    }
    return next;
  };

  return {
    updateBoundaries(nextBoundaries) {
      boundaries = nextBoundaries;
      hysteresisTokens =
        /* secret-scan-ok -- token count */ Math.floor(boundaries.contextWindowTokens * WARNING_REARM_WINDOW_RATIO);
      rearmBoundaryTokens = Math.max(0, boundaries.warningBoundaryTokens - hysteresisTokens);
      fixedSuppression = boundaries.suppression !== undefined || boundaries.impossibleFitReason !== undefined;
      suppressed = fixedSuppression;
      if (projectedTokens === undefined || projectedTokens < boundaries.warningBoundaryTokens) {
        aboveBoundary = false;
      }
    },
    observeEstimatedContextChars(nextEstimatedContextChars, nextEstimatedImmutablePromptTokens, suppressWarning) {
      suppressed = fixedSuppression || suppressWarning === true;
      const normalizedChars = Math.max(0, Math.floor(nextEstimatedContextChars));
      estimatedContextChars = normalizedChars;
      if (nextEstimatedImmutablePromptTokens !== undefined) {
        estimatedImmutablePromptTokens = Math.max(0, Math.floor(nextEstimatedImmutablePromptTokens));
      }
      if (
        observedPromptTokens === undefined ||
        observedContextChars === undefined ||
        observedImmutablePromptTokens === undefined
      ) {
        return observeProjection(
          estimatedImmutablePromptTokens + Math.ceil(normalizedChars / CHARS_PER_TOKEN_ESTIMATE),
          false,
        );
      }
      const trailingChars = normalizedChars - observedContextChars;
      const immutableGrowthTokens = Math.max(0, estimatedImmutablePromptTokens - observedImmutablePromptTokens);
      return observeProjection(
        Math.max(0, observedPromptTokens + Math.ceil(trailingChars / CHARS_PER_TOKEN_ESTIMATE) + immutableGrowthTokens),
        false,
      );
    },
    observeAssistantPromptTokens(nextPromptTokens) {
      observedPromptTokens = Math.max(0, Math.floor(nextPromptTokens));
      observedContextChars = estimatedContextChars;
      observedImmutablePromptTokens = /* secret-scan-ok -- token count */ estimatedImmutablePromptTokens;
      return observeProjection(observedPromptTokens, true);
    },
    snapshot() {
      return {
        projectedTokens,
        estimatedContextChars,
        estimatedImmutablePromptTokens,
        observedPromptTokens,
        observedImmutablePromptTokens,
        armed,
        aboveBoundary,
        emitted,
        authoritativeRearmPending,
        suppressed,
      };
    },
  };
}
