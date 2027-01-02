import { formatFallbackAttemptReason } from "../agents/model-fallback.js";
import { modelNotOfferedText } from "../agents/model-not-offered.js";
import { explainDisplacement, formatFallbackNotice, type TraceReason, type TraceStep } from "../canon/displacement.js";
import type { SessionEntry } from "../config/sessions.js";
import { formatProviderModelRef, stripTrailingProfileFromModelRef } from "./model-runtime.js";
import type { RuntimeFallbackAttempt } from "./reply/agent-runner-execution.js";

const FALLBACK_REASON_PART_MAX = 80;

export type FallbackNoticeState = Pick<
  SessionEntry,
  "fallbackNoticeSelectedModel" | "fallbackNoticeActiveModel" | "fallbackNoticeReason"
>;

export function normalizeFallbackModelRef(value?: string): string | undefined {
  const trimmed = (value ?? "").trim();
  return trimmed || undefined;
}

function normalizeFallbackModelRefWithoutProfile(value?: string): string | undefined {
  const stripped = stripTrailingProfileFromModelRef(value ?? "");
  return stripped || undefined;
}

function truncateFallbackReasonPart(value: string, max = FALLBACK_REASON_PART_MAX): string {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  if (text.length <= max) {
    return text;
  }
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function attemptsToTraceSteps(
  attempts: ReadonlyArray<RuntimeFallbackAttempt>,
  priorTrace?: ReadonlyArray<TraceStep>,
  servedRef?: string,
): TraceStep[] {
  const steps: TraceStep[] = [
    ...(priorTrace ?? []).map((step) => ({ ...step })),
    ...attempts.map(
      (attempt): TraceStep => ({
        ref: formatProviderModelRef(attempt.provider, attempt.model),
        outcome: attempt.dispatched ? "failed" : "skipped",
        reason: (attempt.code === "not_used_in_arc"
          ? "no_usable_account"
          : attempt.reason?.trim() || "unknown") as TraceReason,
        ...(attempt.until !== undefined ? { until: attempt.until } : {}),
      }),
    ),
  ];
  if (servedRef) {
    steps.push({ ref: servedRef, outcome: "served" });
  }
  return steps;
}

/** The recommended model stood aside before the turn, its connection not offering it: told as the refusal it is. */
export function notOfferedAttempt(ref: { provider: string; model: string }): RuntimeFallbackAttempt {
  return {
    provider: ref.provider,
    model: ref.model,
    error: modelNotOfferedText(ref.provider, ref.model),
    reason: "model_not_found",
    recommendationMoved: true,
  };
}

/**
 * The chat's one-time notice (`repinNotice`) for a recommended model its connection doesn't offer, for a channel or the
 * API, whose replies carry that notice whatever the verbose level. The web app shows the fallback itself.
 */
export function notOfferedNotice(params: {
  asked: { provider: string; model: string };
  served: { provider: string; model: string };
}): NonNullable<SessionEntry["repinNotice"]> {
  const { asked, served } = params;
  return {
    oldModel: formatProviderModelRef(asked.provider, asked.model),
    newModel: formatProviderModelRef(served.provider, served.model),
    reason: modelNotOfferedText(asked.provider, asked.model),
    at: Date.now(),
  };
}

export function buildFallbackReasonSummary(attempts: RuntimeFallbackAttempt[]): string {
  const firstAttempt = attempts[0];
  const firstReason = firstAttempt ? formatFallbackAttemptReason(firstAttempt) : "Selected model unavailable";
  const moreAttempts = attempts.length > 1 ? ` (+${attempts.length - 1} more attempts)` : "";
  return `${truncateFallbackReasonPart(firstReason)}${moreAttempts}`;
}

export function buildFallbackAttemptSummaries(
  attempts: RuntimeFallbackAttempt[],
  opts?: {
    chosenRef?: string;
    priorTrace?: ReadonlyArray<TraceStep>;
    now?: number;
  },
): string[] {
  const steps = attemptsToTraceSteps(attempts, opts?.priorTrace);
  if (steps.length === 0) {
    return [];
  }
  return explainDisplacement({
    selection: "runtime",
    chosenRef: opts?.chosenRef,
    steps,
    now: opts?.now,
  }).errors.map((entry) => entry.text);
}

// shouldPromoteFallback is shared with the agent-command (homepage chat) path;
// the single source of truth lives in agents/model-fallback.ts.
export { shouldPromoteFallback } from "../agents/model-fallback.js";

export function buildFallbackNotice(params: {
  selectedProvider: string;
  selectedModel: string;
  activeProvider: string;
  activeModel: string;
  attempts: RuntimeFallbackAttempt[];
  priorTrace?: ReadonlyArray<TraceStep>;
  now?: number;
}): string | null {
  const selected = formatProviderModelRef(params.selectedProvider, params.selectedModel);
  const active = formatProviderModelRef(params.activeProvider, params.activeModel);
  if (selected === active) {
    return null;
  }
  const steps = attemptsToTraceSteps(params.attempts, params.priorTrace, active);
  return formatFallbackNotice({
    chosenRef: selected,
    activeRef: active,
    steps,
    now: params.now,
  });
}

export function buildFallbackClearedNotice(params: {
  selectedProvider: string;
  selectedModel: string;
  previousActiveModel?: string;
}): string {
  const selected = formatProviderModelRef(params.selectedProvider, params.selectedModel);
  const previous = normalizeFallbackModelRefWithoutProfile(params.previousActiveModel);
  if (previous && previous !== selected) {
    return `↪️ Model Fallback cleared: ${selected} (was ${previous})`;
  }
  return `↪️ Model Fallback cleared: ${selected}`;
}

export function resolveActiveFallbackState(params: {
  selectedModelRef: string;
  activeModelRef: string;
  state?: FallbackNoticeState;
}): { active: boolean; reason?: string } {
  const selectedRef = normalizeFallbackModelRefWithoutProfile(params.selectedModelRef) ?? params.selectedModelRef;
  const activeRef = normalizeFallbackModelRefWithoutProfile(params.activeModelRef) ?? params.activeModelRef;
  const selected = normalizeFallbackModelRefWithoutProfile(params.state?.fallbackNoticeSelectedModel);
  const active = normalizeFallbackModelRefWithoutProfile(params.state?.fallbackNoticeActiveModel);
  const reason = normalizeFallbackModelRef(params.state?.fallbackNoticeReason);
  const fallbackActive = selectedRef !== activeRef && selected === selectedRef && active === activeRef;
  return {
    active: fallbackActive,
    reason: fallbackActive ? reason : undefined,
  };
}

export type ResolvedFallbackTransition = {
  selectedModelRef: string;
  activeModelRef: string;
  fallbackActive: boolean;
  fallbackTransitioned: boolean;
  fallbackCleared: boolean;
  reasonSummary: string;
  attemptSummaries: string[];
  previousState: {
    selectedModel?: string;
    activeModel?: string;
    reason?: string;
  };
  nextState: {
    selectedModel?: string;
    activeModel?: string;
    reason?: string;
  };
  stateChanged: boolean;
};

export function resolveFallbackTransition(params: {
  selectedProvider: string;
  selectedModel: string;
  activeProvider: string;
  activeModel: string;
  attempts: RuntimeFallbackAttempt[];
  state?: FallbackNoticeState;
  priorTrace?: ReadonlyArray<TraceStep>;
  now?: number;
}): ResolvedFallbackTransition {
  const selectedModelRef = formatProviderModelRef(params.selectedProvider, params.selectedModel);
  const activeModelRef = formatProviderModelRef(params.activeProvider, params.activeModel);
  const previousState = {
    selectedModel: normalizeFallbackModelRef(params.state?.fallbackNoticeSelectedModel),
    activeModel: normalizeFallbackModelRef(params.state?.fallbackNoticeActiveModel),
    reason: normalizeFallbackModelRef(params.state?.fallbackNoticeReason),
  };
  const fallbackActive = selectedModelRef !== activeModelRef;
  const fallbackTransitioned =
    fallbackActive &&
    (previousState.selectedModel !== selectedModelRef || previousState.activeModel !== activeModelRef);
  const fallbackCleared = !fallbackActive && Boolean(previousState.selectedModel || previousState.activeModel);
  const reasonSummary = buildFallbackReasonSummary(params.attempts);
  const attemptSummaries = buildFallbackAttemptSummaries(params.attempts, {
    chosenRef: selectedModelRef,
    priorTrace: params.priorTrace,
    now: params.now,
  });
  const nextState = fallbackActive
    ? {
        selectedModel: selectedModelRef,
        activeModel: activeModelRef,
        reason: reasonSummary,
      }
    : {
        selectedModel: undefined,
        activeModel: undefined,
        reason: undefined,
      };
  const stateChanged =
    previousState.selectedModel !== nextState.selectedModel ||
    previousState.activeModel !== nextState.activeModel ||
    previousState.reason !== nextState.reason;
  return {
    selectedModelRef,
    activeModelRef,
    fallbackActive,
    fallbackTransitioned,
    fallbackCleared,
    reasonSummary,
    attemptSummaries,
    previousState,
    nextState,
    stateChanged,
  };
}
