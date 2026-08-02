import type { OpenClawConfig } from "../config/config.js";

export const WARNING_WINDOW_RATIO = 0.9;
export const MINIMUM_WARNING_GAP_TOKENS = 10_000;
export const WARNING_REARM_WINDOW_RATIO = 0.05;
export const COMPACTOR_HEADROOM_TOKENS = 1_000;

export type CompactionBoundarySuppression = "openai_server";

export type CompactionBoundaries = {
  /** The uncapped provider-surface context window. */
  contextWindowTokens: number;
  warningBoundaryTokens: number;
  compactionTriggerTokens: number;
  suppression?: CompactionBoundarySuppression;
  reasons: string[];
};

export type ResolveCompactionBoundariesParams = {
  cfg: OpenClawConfig | undefined;
  provider: string;
  model: string;
  /** Provider-surface fallback when the configured model row has no window. */
  modelContextWindow?: number;
  /** The effective window after the agent context cap has been applied. */
  effectiveContextWindowTokens: number;
  compactionReserveTokens: number;
  /** An Easy-owned trigger may override the interim Pi threshold. */
  compactionTriggerTokens?: number;
  automaticCompactionEnabled?: boolean;
  openAIResponsesServerCompactionEnabled?: boolean;
};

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
  cfg: OpenClawConfig | undefined;
  provider: string;
  model: string;
}): number | undefined {
  const providers = params.cfg?.models?.providers as
    | Record<string, { models?: Array<{ id?: string; contextWindow?: number }> }>
    | undefined;
  const models = providers?.[params.provider]?.models;
  if (!Array.isArray(models)) {
    return undefined;
  }
  return normalizePositiveInteger(
    models.find((candidate) => candidate?.id === params.model)?.contextWindow,
  );
}

export function resolveCompactionBoundaries(
  params: ResolveCompactionBoundariesParams,
): CompactionBoundaries {
  const effectiveContextWindowTokens =
    normalizePositiveInteger(params.effectiveContextWindowTokens) ?? 1;
  const configuredContextWindowTokens = resolveConfiguredModelWindow(params); // secret-scan-ok
  const modelContextWindowTokens = normalizePositiveInteger(params.modelContextWindow); // secret-scan-ok
  const contextWindowTokens =
    configuredContextWindowTokens ?? modelContextWindowTokens ?? effectiveContextWindowTokens;
  const reserveTokens = normalizeNonNegativeInteger(params.compactionReserveTokens) ?? 0; // secret-scan-ok
  const configuredTriggerTokens = normalizeNonNegativeInteger(params.compactionTriggerTokens); // secret-scan-ok
  const latestSafeTriggerTokens = Math.max(0, effectiveContextWindowTokens - reserveTokens); // secret-scan-ok
  const compactionTriggerTokens =
    configuredTriggerTokens === undefined
      ? latestSafeTriggerTokens
      : Math.min(configuredTriggerTokens, latestSafeTriggerTokens);
  const automaticCompactionEnabled = params.automaticCompactionEnabled !== false;
  const ratioBoundaryTokens = Math.floor(contextWindowTokens * WARNING_WINDOW_RATIO); // secret-scan-ok
  const triggerLeadBoundaryTokens = compactionTriggerTokens - MINIMUM_WARNING_GAP_TOKENS; // secret-scan-ok
  const warningBoundaryTokens = Math.max(
    0,
    automaticCompactionEnabled
      ? Math.min(ratioBoundaryTokens, triggerLeadBoundaryTokens)
      : ratioBoundaryTokens,
  );

  const reasons = [
    configuredContextWindowTokens
      ? "context_window:models_config"
      : modelContextWindowTokens
        ? "context_window:model"
        : "context_window:effective_fallback",
    configuredTriggerTokens === undefined
      ? "compaction_trigger:effective_window_minus_reserve"
      : configuredTriggerTokens > latestSafeTriggerTokens
        ? "compaction_trigger:configured_clamped_to_effective_window_minus_reserve"
        : "compaction_trigger:configured",
    automaticCompactionEnabled
      ? "warning:ratio_and_trigger_gap"
      : "warning:ratio_only_auto_compaction_disabled",
  ];

  return {
    contextWindowTokens,
    warningBoundaryTokens,
    compactionTriggerTokens,
    ...(params.openAIResponsesServerCompactionEnabled
      ? { suppression: "openai_server" as const }
      : {}),
    reasons,
  };
}
