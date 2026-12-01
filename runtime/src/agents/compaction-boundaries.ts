import type { AgentTool } from "@earendil-works/pi-agent-core";
import { DEFAULT_COMPACTION_SUMMARY_TOKENS } from "../config/compaction-settings.js";
import type { PlayerOneConfig } from "../config/config.js";
import { CHARS_PER_TOKEN_ESTIMATE } from "./pi-embedded-runner/tool-result-char-estimator.js";
import { normalizeProviderId } from "./provider-id.js";

/**
 * The pre-compaction warning comes max(3% of the compaction point, min(10,000
 * tokens, 10% of the point)) before it (operator, 2026-11-20: "the compaction
 * should fire 10k tokens minimum before, or 3% - so there's always tokens to do
 * something"). The agent always gets room for a few steps to leave its work in
 * a resumable state, and the floor never takes more than a tenth of a small
 * window. A fixed 5,000 tokens was 0.5% of a 1,000,000-token point, so one tool
 * batch passed the warning and the trigger together and the warning was
 * dropped.
 */
export const COMPACTION_WARNING_LEAD_RATIO = 0.03;
export const COMPACTION_WARNING_MIN_LEAD_TOKENS = 10_000;
export const COMPACTION_WARNING_MIN_LEAD_MAX_RATIO = 0.1;
export const WARNING_REARM_WINDOW_RATIO = 0.05;
export const COMPACTOR_HEADROOM_TOKENS = 1_000;
export const MINIMUM_REPLY_HEADROOM_TOKENS = 1_000;
/** The summary size the built-in default asks for, owned by the settings' shape. */
export const DEFAULT_CHECKPOINT_OUTPUT_ALLOWANCE_TOKENS = DEFAULT_COMPACTION_SUMMARY_TOKENS; // secret-scan-ok -- token count
export const MINIMUM_COMPACTION_SAVINGS_TOKENS = 1_000;

export type CompactionBoundarySuppression = "openai_server";

export type CompactionTriggerPolicyDiagnostics = {
  contextWindowTokens: number;
  estimatedImmutablePromptTokens: number;
  retainedHistoryTargetTokens: number;
  checkpointAllowanceTokens: number;
  replyHeadroomTokens: number;
  minimumSavingsTokens: number;
  compactionTriggerTokens: number;
  reasons: string[];
};

export type CompactionBoundaries = {
  /** The uncapped provider-surface context window. */
  contextWindowTokens: number;
  /** True when the window is an estimated default (neither config, provider discovery, nor catalogue knew it). */
  contextWindowEstimated?: boolean;
  warningBoundaryTokens: number;
  compactionTriggerTokens: number;
  suppression?: CompactionBoundarySuppression;
  /** A managed pre-call guard can surface this without starting a compaction lifecycle. */
  impossibleFitReason?: "base_prompt_exceeds_model_window";
  diagnostics?: CompactionTriggerPolicyDiagnostics;
  reasons: string[];
};

export type ResolveCompactionBoundariesParams = {
  cfg: PlayerOneConfig | undefined;
  provider: string;
  model: string;
  /** Provider-surface fallback when the configured model row has no window. */
  modelContextWindow?: number;
  /** The effective window after the agent context cap has been applied. */
  effectiveContextWindowTokens: number;
  /** True when the effective window came from an estimated default rather than a known window. */
  contextWindowEstimated?: boolean;
  compactionReserveTokens: number;
  /** Estimated non-compactable ordinary prompt, including offered tool schemas. */
  estimatedImmutablePromptTokens?: number;
  /** Configured recent-history preference used to avoid a non-reductive cut. */
  compactionKeepRecentTokens?: number;
  /** Soft checkpoint output target used to keep the replacement reductive. */
  checkpointOutputAllowanceTokens?: number;
  /** A Player One-owned trigger may request an earlier viable threshold. */
  compactionTriggerTokens?: number;
  /** Safeguard mode uses the provider allowance guard instead of Pi's reserve threshold. */
  managedCompaction?: boolean;
  automaticCompactionEnabled?: boolean;
  openAIResponsesServerCompactionEnabled?: boolean;
};

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "undefined";
  } catch {
    return "[unserializable]";
  }
}

/**
 * Mirrors Pi's first-call prefix estimate: final system text plus full offered
 * tools. `charsPerToken` lets a caller that knows the compacting model's
 * tokeniser family estimate in that family's currency
 * (`resolveCompactionCharsPerToken`); absent, the fixed estimate stands, which
 * is what attempt.ts still uses.
 */
export function estimateCompactionImmutablePromptTokens(params: {
  systemPrompt: string;
  tools: readonly AgentTool[];
  charsPerToken?: number;
}): number {
  const charsPerToken =
    typeof params.charsPerToken === "number" && params.charsPerToken > 0
      ? params.charsPerToken
      : CHARS_PER_TOKEN_ESTIMATE;
  const systemPromptTokens = /* secret-scan-ok -- token count */ Math.ceil(params.systemPrompt.length / charsPerToken);
  const toolTokens = params.tools.length > 0 ? Math.ceil(safeJsonStringify(params.tools).length / charsPerToken) : 0;
  return systemPromptTokens + toolTokens;
}

/** A model as a message or a session names it, for converting a count between tokenisers. */
export interface TokenizerModelRef {
  provider: string;
  id: string;
}

/**
 * The provider's OWN count of a thread's immutable prefix: the whole first
 * request, `input + cacheRead + cacheWrite` on the first assistant turn, before
 * any history exists.
 *
 * This estimates nothing -- it reads a measurement the provider already made,
 * in the model's real tokeniser, which is the only exact figure available. It
 * exists because the managed compaction path cannot estimate: it assembles the
 * compactor's base-promptless prompt with tools shed (plan 12), so the agent's
 * prompt is never built there and any estimate of it is structurally 0
 * (old tracker #634).
 *
 * All three parts, because providers split one request differently. Anthropic
 * writes the cache explicitly, so the first turn is nearly all `cacheWrite`.
 * OpenAI caches implicitly and reports only what it read, so the first turn is
 * mostly uncached `input`, with a `cacheRead` that may be 0 or a partial 8,192
 * carried over from another thread. Counting only the cache halves read 8,192
 * of a 60k prefix there, and the size after compaction showed 14k when the next
 * request measured 66k. Only the first turn answers this question: on later
 * turns the sum grows with history. The figure includes the first user
 * message, so it over-counts by that much -- tens of tokens against tens of
 * thousands, and bounded, unlike the 0 it replaces.
 *
 * The count is in the measuring model's tokeniser. When `convert` names the
 * model the thread runs on now and the first turn names another, the count is
 * carried across by the two families' calibrated characters per token: the same
 * prompt measured 32k on an OpenAI model and about 60k on Opus 5.5.
 *
 * Returns undefined when no assistant turn carries usage, or when its usage
 * counts no input at all: absent is not zero, and a zero here would be a worse
 * lie than an honest estimate.
 */
export function providerImmutablePrefixTokens(
  messages: readonly {
    role?: string;
    provider?: string;
    model?: string;
    usage?: { input?: number; cacheRead?: number; cacheWrite?: number };
  }[],
  convert?: { to: TokenizerModelRef; charsPerToken: (model: TokenizerModelRef) => number },
): number | undefined {
  const first = messages.find((message) => message?.role === "assistant" && message.usage !== undefined);
  if (!first?.usage) {
    return undefined;
  }
  const input = normalizeNonNegativeInteger(first.usage.input) ?? 0;
  const read = normalizeNonNegativeInteger(first.usage.cacheRead) ?? 0;
  const written = normalizeNonNegativeInteger(first.usage.cacheWrite) ?? 0;
  const total = input + read + written;
  if (total <= 0) {
    return undefined;
  }
  if (!convert || !first.provider || !first.model) {
    return total;
  }
  return carryTokenCountToModel(total, { provider: first.provider, id: first.model }, convert);
}

/**
 * A count measured in one model's tokeniser, carried into another's by the two
 * families' calibrated characters per token. Unchanged when the families share
 * a ratio or either is unknown.
 */
export function carryTokenCountToModel(
  tokens: number,
  measuredOn: TokenizerModelRef,
  convert: { to: TokenizerModelRef; charsPerToken: (model: TokenizerModelRef) => number },
): number {
  const measuredRatio = convert.charsPerToken(measuredOn);
  const runsOnRatio = convert.charsPerToken(convert.to);
  if (!(measuredRatio > 0) || !(runsOnRatio > 0) || measuredRatio === runsOnRatio) {
    return tokens;
  }
  return Math.ceil((tokens * measuredRatio) / runsOnRatio);
}

function normalizeNonNegativeInteger(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  return Math.max(0, Math.floor(value));
}

function normalizePositiveInteger(value: unknown): number | undefined {
  const normalized = normalizeNonNegativeInteger(value);
  return normalized && normalized > 0 ? normalized : undefined;
}

function resolveConfiguredModelWindow(params: {
  cfg: PlayerOneConfig | undefined;
  provider: string;
  model: string;
}): number | undefined {
  const providers = params.cfg?.models?.providers as
    | Record<string, { models?: Array<{ id?: string; contextWindow?: number; contextWindowKnown?: boolean }> }>
    | undefined;
  if (!providers || !params.provider.trim()) {
    return undefined;
  }
  const findInProviders = (matchesProvider: (id: string) => boolean): number | undefined => {
    for (const [providerId, providerEntry] of Object.entries(providers)) {
      if (!matchesProvider(providerId) || !Array.isArray(providerEntry?.models)) {
        continue;
      }
      const match = providerEntry.models.find((candidate) => candidate?.id === params.model);
      if (match?.contextWindowKnown === false) {
        continue;
      }
      const tokens = normalizePositiveInteger(match?.contextWindow); // secret-scan-ok -- token count
      if (tokens !== undefined) {
        return tokens;
      }
    }
    return undefined;
  };
  const exact = findInProviders((id) => id.trim().toLowerCase() === params.provider.trim().toLowerCase());
  if (exact !== undefined) {
    return exact;
  }
  const normalized = normalizeProviderId(params.provider);
  return findInProviders((id) => normalizeProviderId(id) === normalized);
}

export function resolveCompactionBoundaries(params: ResolveCompactionBoundariesParams): CompactionBoundaries {
  const effectiveContextWindowTokens = normalizePositiveInteger(params.effectiveContextWindowTokens) ?? 1;
  const configuredContextWindowTokens = resolveConfiguredModelWindow(params); // secret-scan-ok
  const modelContextWindowTokens = normalizePositiveInteger(params.modelContextWindow); // secret-scan-ok
  const contextWindowTokens = configuredContextWindowTokens ?? modelContextWindowTokens ?? effectiveContextWindowTokens;
  const reserveTokens = normalizeNonNegativeInteger(params.compactionReserveTokens) ?? 0; // secret-scan-ok
  const configuredTriggerTokens = normalizeNonNegativeInteger(params.compactionTriggerTokens); // secret-scan-ok
  const managedCompaction = params.managedCompaction === true;
  const estimatedImmutablePromptTokens =
    /* secret-scan-ok -- token count */ normalizeNonNegativeInteger(params.estimatedImmutablePromptTokens);
  const compactionKeepRecentTokens =
    /* secret-scan-ok -- token count */ normalizePositiveInteger(params.compactionKeepRecentTokens);
  const checkpointOutputAllowanceTokens =
    /* secret-scan-ok -- token count */
    normalizePositiveInteger(params.checkpointOutputAllowanceTokens) ?? DEFAULT_CHECKPOINT_OUTPUT_ALLOWANCE_TOKENS;
  const managedViabilityInputsAvailable =
    managedCompaction && estimatedImmutablePromptTokens !== undefined && compactionKeepRecentTokens !== undefined;
  const minimumReplyHeadroomTokens = managedCompaction // secret-scan-ok -- boolean policy
    ? 0
    : Math.min(MINIMUM_REPLY_HEADROOM_TOKENS, Math.max(0, effectiveContextWindowTokens - 1));
  const nativeTriggerTokens = Math.max(0, effectiveContextWindowTokens - reserveTokens);
  const latestSafeTriggerTokens =
    /* secret-scan-ok -- token count */ managedViabilityInputsAvailable
      ? effectiveContextWindowTokens
      : effectiveContextWindowTokens;
  const requestedMinimumViableTriggerTokens =
    /* secret-scan-ok -- token count */ !managedViabilityInputsAvailable
      ? undefined
      : estimatedImmutablePromptTokens +
        compactionKeepRecentTokens +
        checkpointOutputAllowanceTokens +
        MINIMUM_COMPACTION_SAVINGS_TOKENS;
  const impossibleFitReason =
    managedViabilityInputsAvailable && estimatedImmutablePromptTokens >= effectiveContextWindowTokens
      ? ("base_prompt_exceeds_model_window" as const)
      : undefined;
  const minimumViableTriggerTokens = Math.min(latestSafeTriggerTokens, requestedMinimumViableTriggerTokens ?? 0);
  const managedTriggerTokens =
    configuredTriggerTokens === undefined
      ? effectiveContextWindowTokens
      : Math.max(minimumViableTriggerTokens, Math.min(configuredTriggerTokens, latestSafeTriggerTokens));
  const nativeDefaultTriggerTokens = Math.max(nativeTriggerTokens, minimumViableTriggerTokens); // secret-scan-ok -- token count
  const nativeConfiguredTriggerTokens = Math.max(
    minimumViableTriggerTokens,
    Math.min(configuredTriggerTokens ?? nativeDefaultTriggerTokens, nativeDefaultTriggerTokens),
  );
  const compactionTriggerTokens = managedCompaction // secret-scan-ok -- boolean policy
    ? managedTriggerTokens
    : nativeConfiguredTriggerTokens;
  const automaticCompactionEnabled = params.automaticCompactionEnabled !== false;
  const warningTargetTokens = automaticCompactionEnabled // secret-scan-ok -- boolean policy
    ? compactionTriggerTokens
    : contextWindowTokens;
  // The share rounds up, so the warning is never less than the ratio before its target.
  const warningLeadShareTokens = Math.ceil(warningTargetTokens * COMPACTION_WARNING_LEAD_RATIO); // secret-scan-ok -- token count
  const warningLeadFloorTokens = Math.min(
    COMPACTION_WARNING_MIN_LEAD_TOKENS,
    Math.floor(warningTargetTokens * COMPACTION_WARNING_MIN_LEAD_MAX_RATIO),
  ); // secret-scan-ok -- token count
  const warningBoundaryTokens = warningTargetTokens - Math.max(warningLeadShareTokens, warningLeadFloorTokens); // secret-scan-ok -- token count

  const contextWindowEstimated = params.contextWindowEstimated === true && configuredContextWindowTokens === undefined;
  const reasons = [
    configuredContextWindowTokens
      ? "context_window:models_config"
      : contextWindowEstimated
        ? "context_window:estimated_default"
        : modelContextWindowTokens
          ? "context_window:model"
          : "context_window:effective_fallback",
    managedCompaction
      ? configuredTriggerTokens === undefined
        ? "compaction_trigger:managed_physical_window"
        : configuredTriggerTokens < compactionTriggerTokens
          ? "compaction_trigger:configured_raised_to_model_relative_viability_floor"
          : configuredTriggerTokens > compactionTriggerTokens
            ? "compaction_trigger:configured_clamped_to_latest_safe_threshold"
            : "compaction_trigger:configured"
      : configuredTriggerTokens === undefined
        ? minimumViableTriggerTokens > nativeTriggerTokens
          ? "compaction_trigger:model_relative_viability_floor"
          : "compaction_trigger:effective_window_minus_reserve"
        : configuredTriggerTokens < compactionTriggerTokens
          ? "compaction_trigger:configured_raised_to_model_relative_viability_floor"
          : configuredTriggerTokens > compactionTriggerTokens
            ? minimumViableTriggerTokens > nativeTriggerTokens
              ? "compaction_trigger:configured_clamped_to_model_relative_default"
              : "compaction_trigger:configured_clamped_to_effective_window_minus_reserve"
            : "compaction_trigger:configured",
    managedCompaction && configuredTriggerTokens === undefined
      ? "compaction_viability:provider_output_allowance_guard"
      : minimumViableTriggerTokens > 0
        ? configuredTriggerTokens !== undefined && configuredTriggerTokens < minimumViableTriggerTokens
          ? "compaction_viability:checkpoint_reduction_floor_applied"
          : "compaction_viability:configured_trigger_sufficient"
        : "compaction_viability:estimate_unavailable",
    ...(requestedMinimumViableTriggerTokens !== undefined &&
    requestedMinimumViableTriggerTokens > latestSafeTriggerTokens
      ? ["compaction_viability:latest_safe_cap_applied"]
      : []),
    ...(impossibleFitReason ? ["compaction_viability:base_prompt_exceeds_model_window"] : []),
    automaticCompactionEnabled ? "warning:trigger_lead" : "warning:physical_window_lead_auto_compaction_disabled",
  ];

  return {
    contextWindowTokens,
    ...(contextWindowEstimated ? { contextWindowEstimated: true } : {}),
    warningBoundaryTokens,
    compactionTriggerTokens,
    ...(impossibleFitReason ? { impossibleFitReason } : {}),
    ...(estimatedImmutablePromptTokens !== undefined && compactionKeepRecentTokens !== undefined
      ? {
          diagnostics: {
            contextWindowTokens,
            estimatedImmutablePromptTokens,
            retainedHistoryTargetTokens: /* secret-scan-ok -- token count */ compactionKeepRecentTokens,
            checkpointAllowanceTokens: /* secret-scan-ok -- token count */ checkpointOutputAllowanceTokens,
            replyHeadroomTokens: /* secret-scan-ok -- token count */ minimumReplyHeadroomTokens,
            minimumSavingsTokens: /* secret-scan-ok -- token count */ MINIMUM_COMPACTION_SAVINGS_TOKENS,
            compactionTriggerTokens,
            reasons: [...reasons],
          },
        }
      : {}),
    ...(params.openAIResponsesServerCompactionEnabled ? { suppression: "openai_server" as const } : {}),
    reasons,
  };
}
