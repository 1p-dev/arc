import type { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getTailPreCompactionMetadata } from "../sessions/session-manager-tail.js";
import type { SessionPin } from "../sessions/session-pins.js";
import { WARNING_REARM_WINDOW_RATIO, type CompactionBoundaries } from "./compaction-boundaries.js";
import { type CompactionGenerationScan, scanCompactionGeneration } from "./compaction-generation.js";
import { readLatestCompletedCompactionMarker } from "./compaction-status.js";
import { CHARS_PER_TOKEN_ESTIMATE } from "./pi-embedded-runner/tool-result-char-estimator.js";
import { formatPreCompactionPinsReminder } from "./pins/pre-compaction-pins.js";
import type { PassiveEntryDeps } from "./session-input/passive-entry.js";

const log = createSubsystemLogger("compaction-warning");

export const COMPACTION_WARNING_ROLLUP_KEY = "compaction:warning";
export const COMPACTION_WARNING_MECHANISM = "local";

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

export type CompactionWarningRuntimeState = {
  /** The marker, or the literal `"none"`. */
  compactionMarker: string;
  generation: string;
  initialState: CompactionWarningMonitorInitialState;
  /** The branch read once for the whole ladder; the context notices decide from it too. */
  scan: CompactionGenerationScan;
};

export function resolveCompactionWarningRuntimeState(params: {
  sessionManager?: Pick<SessionManager, "getBranch">;
  transcriptPath?: string;
  provider: string;
  model: string;
  boundaries: CompactionBoundaries;
}): CompactionWarningRuntimeState {
  const currentModel = `${params.provider.trim()}/${params.model.trim()}`;
  const scan = scanCompactionGeneration({
    // The branch, not every entry: a warning on a branch a rewind abandoned
    // was never in this context (review finding 14).
    entries: params.sessionManager?.getBranch() ?? [],
    model: currentModel,
    rearmBoundaryTokens: Math.max(
      0,
      params.boundaries.warningBoundaryTokens -
        Math.floor(params.boundaries.contextWindowTokens * WARNING_REARM_WINDOW_RATIO),
    ),
    triggerBoundaryTokens: params.boundaries.compactionTriggerTokens, // secret-scan-ok -- token count
    preTailSeed: getTailPreCompactionMetadata(params.sessionManager)?.compactionGeneration,
  });
  const latest = scan.latestWarning;
  const resolvedCompactionMarker =
    scan.compactionMarker ?? readLatestCompletedCompactionMarker({ transcriptPath: params.transcriptPath });
  const foundCurrentGenerationStart = scan.compactionMarker !== undefined || resolvedCompactionMarker === "none";
  const generation = buildCompactionWarningGeneration({
    compactionMarker: resolvedCompactionMarker,
    provider: params.provider,
    model: params.model,
  });
  const result = (initialState: CompactionWarningMonitorInitialState): CompactionWarningRuntimeState => ({
    compactionMarker: resolvedCompactionMarker,
    generation,
    initialState,
    scan,
  });

  // The chat already stood at or past the point when its last turn ended: no
  // growth of this turn crossed it. The point moved under the chat (its
  // trigger lowered, a smaller window), or the chat crossed it before and was
  // warned then. It waits to fall below the re-arm band, as after a warning.
  if (scan.latestPromptTokens !== undefined && scan.latestPromptTokens >= params.boundaries.warningBoundaryTokens) {
    return result({ armed: false, emitted: latest?.generation === generation, authoritativeRearmPending: false });
  }
  if (scan.latestReplyModel && scan.latestReplyModel !== currentModel) {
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
      foundCurrentGenerationStart && scan.observedBelowRearm
        ? { armed: true, emitted: false, authoritativeRearmPending: false }
        : { armed: false, emitted: false, authoritativeRearmPending: true },
    );
  }
  return result({ armed: true, emitted: false, authoritativeRearmPending: false });
}

type FillBoundaries = Pick<
  CompactionBoundaries,
  "contextWindowTokens" | "compactionTriggerTokens" | "contextWindowEstimated"
>;

/**
 * Where automatic compaction starts: the model's window, unless an early
 * trigger or an agent's context cap sets it lower. Every rung of the ladder
 * (the context notices, then this warning) gives its figures as a share of it,
 * so a capped session still has a ladder; on an ordinary session it is the
 * window `oc_context_usage` divides by.
 */
export function compactionPoint(boundaries: FillBoundaries): number {
  const trigger = boundaries.compactionTriggerTokens;
  return trigger > 0 ? Math.min(trigger, boundaries.contextWindowTokens) : boundaries.contextWindowTokens;
}

export const formatTokens = (value: number): string => Math.round(value).toLocaleString("en-US");

/** "context is 61% full, about 122,400 of 200,000 tokens": the figure every rung shows. */
export function describeContextFill(usedTokens: number, boundaries: FillBoundaries): string {
  const limit = compactionPoint(boundaries);
  const pct = limit > 0 ? Math.min(100, Math.floor((usedTokens * 100) / limit)) : 100;
  const windowLabel = boundaries.contextWindowEstimated
    ? `estimated ${formatTokens(boundaries.contextWindowTokens)}`
    : formatTokens(boundaries.contextWindowTokens);
  const lower =
    limit < boundaries.contextWindowTokens
      ? `, the point set for automatic compaction (the model's window is ${windowLabel})`
      : boundaries.contextWindowEstimated
        ? " (estimated model window)"
        : "";
  return `context is ${pct}% full, about ${formatTokens(usedTokens)} of ${formatTokens(limit)} tokens${lower}`;
}

/**
 * The last rung of the ladder the context notices start (`context-notices.ts`),
 * so it shows the same figures. It names no tool: the lead before the point
 * (3% to 10% of it, `COMPACTION_WARNING_LEAD_RATIO`) from the automatic
 * compaction an agent's own buys little (review of 2026-11-10, finding 3), and
 * the offer to compact lives in the notices. Like them it is
 * an entry, never a turn: crossed on a turn's last reply, it is read at the
 * chat's next real turn (`emitCompactionWarning`).
 */
export function buildCompactionWarningText(params: {
  projectedTokens: number;
  boundaries: FillBoundaries;
  remainingTokens: number;
  triggeredPins?: readonly SessionPin[];
}): string {
  const reminder = formatPreCompactionPinsReminder(params.triggeredPins);
  return `[Pre-compaction notice]
Automatic context compaction is near: your ${describeContextFill(params.projectedTokens, params.boundaries)}, and about ${formatTokens(params.remainingTokens)} remain before the platform compacts it. It cannot be deferred or cancelled.

Compaction is coming, so this is a good moment for quick housekeeping: save what you've learnt, trim your notes and lists, and drop the pins, skills and tools you no longer need.

If work is active, continue it and leave it in a state that can be resumed from a checkpoint before the trigger is reached. If no work is active, do not start or repeat work solely because of this notice.

Tell the user only if compaction may interrupt a sensitive operation, requires their choice, or risks losing content that must remain exact. Do not announce routine compaction.${reminder ? `\n\n${reminder}` : ""}`;
}

/**
 * The warning, as an entry for the model and never a turn (Frank, 2026-11-13:
 * "those should not be turns"). With another model call to come in the
 * running turn it joins at that call's seam; otherwise it is recorded with no
 * turn and read at the chat's next real one. The chat shows nothing for it.
 * It is dropped when a compaction has replaced the context it describes.
 */
export function emitCompactionWarning(params: {
  sessionKey: string;
  /** The transcript the figures were measured on. */
  sessionFile: string;
  generation: string;
  /** The generation's latest completed compaction, or "none". */
  compactionMarker: string;
  provider: string;
  model: string;
  projectedTokens: number;
  boundaries: CompactionBoundaries;
  triggeredPins?: readonly SessionPin[];
  /** Another model call follows in this turn, so the entry can join it. */
  callFollows: boolean;
  deps?: PassiveEntryDeps & { readMarker?: (transcriptPath: string) => string };
  logWarn?: CompactionWarningLogger;
}): void {
  const projectedTokens = Math.max(0, Math.floor(params.projectedTokens));
  const remainingTokens = Math.max(0, Math.floor(params.boundaries.compactionTriggerTokens - projectedTokens));
  const logWarn = params.logWarn ?? ((message: string) => log.warn(message));
  const readMarker =
    params.deps?.readMarker ?? ((transcriptPath: string) => readLatestCompletedCompactionMarker({ transcriptPath }));
  const deliver = (passive: PassiveDelivery) => {
    const append = params.deps?.append ?? passive.appendSystemEntryInSessionLane;
    // A steer after the turn's last reply would make the run call the model again.
    const steer = params.callFollows ? params.deps?.steer : () => false;
    return passive.deliverPassiveSystemEntry(
      {
        sessionKey: params.sessionKey,
        idempotencyKey: `compaction-warning:${params.sessionKey}:${params.generation}`,
        type: "compaction-warning",
        text: buildCompactionWarningText({
          projectedTokens,
          boundaries: params.boundaries,
          remainingTokens,
          triggeredPins: params.triggeredPins,
        }),
        severity: "warn",
        rollupKey: COMPACTION_WARNING_ROLLUP_KEY,
        modelContextLimit: 1,
        data: {
          projectedTokens,
          contextWindowTokens: params.boundaries.contextWindowTokens, // secret-scan-ok
          ...(params.boundaries.contextWindowEstimated ? { contextWindowEstimated: true } : {}),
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
          ...(params.triggeredPins && params.triggeredPins.length > 0
            ? { triggeredPins: params.triggeredPins.map((pin) => pin.id) }
            : {}),
        },
      },
      {
        ...(steer ? { steer } : {}),
        ...(params.deps?.resolveSessionId ? { resolveSessionId: params.deps.resolveSessionId } : {}),
        append: (entry) =>
          append(entry, {
            beforeTranscriptWrite: () => {
              if (readMarker(params.sessionFile) !== params.compactionMarker) {
                throw new Error("compaction warning superseded by a compaction");
              }
            },
          }),
      },
    );
  };
  void loadPassiveDelivery()
    .then(deliver)
    .catch((error: unknown) => {
      logWarn(`compaction warning delivery failed: ${error instanceof Error ? error.message : String(error)}`);
    });
}

type PassiveDelivery = typeof import("./session-input/passive-entry.runtime.js");

async function loadPassiveDelivery(): Promise<PassiveDelivery> {
  return await import("./session-input/passive-entry.runtime.js");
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
