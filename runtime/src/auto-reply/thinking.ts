import {
  formatThinkingLevels as formatThinkingLevelsFallback,
  isBinaryThinkingProvider as isBinaryThinkingProviderFallback,
  listThinkingLevelLabels as listThinkingLevelLabelsFallback,
  listThinkingLevels as listThinkingLevelsFallback,
  normalizeProviderId,
  resolveThinkingDefaultForModel as resolveThinkingDefaultForModelFallback,
  supportsBuiltInXHighThinking,
} from "./thinking.shared.js";
import type { ThinkLevel, ThinkingCatalogEntry } from "./thinking.shared.js";
export {
  formatXHighModelHint,
  normalizeElevatedLevel,
  normalizeFastMode,
  normalizeNoticeLevel,
  normalizeReasoningLevel,
  normalizeThinkLevel,
  normalizeUsageDisplay,
  normalizeVerboseLevel,
  resolveResponseUsageMode,
  resolveElevatedMode,
} from "./thinking.shared.js";
export type {
  ElevatedLevel,
  ElevatedMode,
  NoticeLevel,
  ReasoningLevel,
  ThinkLevel,
  ThinkingCatalogEntry,
  UsageDisplayLevel,
  VerboseLevel,
} from "./thinking.shared.js";
import { resolveEffectiveEffortSpec } from "../agents/providers/delegated-effort.js";
import { clampEffortLevel } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import {
  resolveActiveProviderBinaryThinking,
  resolveActiveProviderDefaultThinkingLevel,
  resolveActiveProviderXHighThinking,
} from "../plugins/provider-thinking.js";

export function isBinaryThinkingProvider(
  provider?: string | null,
  model?: string | null,
  cfg?: PlayerOneConfig,
): boolean {
  // Curated models (and delegated router/configured rows): the catalogue effort
  // spec is authoritative — e.g. zai is a binary PROVIDER by fallback, but
  // glm-5.3 has real effort tiers.
  const spec = resolveEffectiveEffortSpec({
    provider: normalizeProviderId(provider),
    modelId: model?.trim() ?? "",
    cfg,
  });
  if (spec) {
    return spec.binary === true;
  }
  if (isBinaryThinkingProviderFallback(provider)) {
    return true;
  }
  const normalizedProvider = normalizeProviderId(provider);
  if (!normalizedProvider) {
    return false;
  }

  const pluginDecision = resolveActiveProviderBinaryThinking({
    provider: normalizedProvider,
    context: {
      provider: normalizedProvider,
      modelId: model?.trim() ?? "",
    },
  });
  if (typeof pluginDecision === "boolean") {
    return pluginDecision;
  }
  return isBinaryThinkingProviderFallback(provider);
}

export function supportsXHighThinking(provider?: string | null, model?: string | null, cfg?: PlayerOneConfig): boolean {
  const modelKey = model?.trim().toLowerCase();
  if (!modelKey) {
    return false;
  }
  if (supportsBuiltInXHighThinking(provider, modelKey, cfg)) {
    return true;
  }
  const providerKey = normalizeProviderId(provider);
  if (providerKey) {
    const pluginDecision = resolveActiveProviderXHighThinking({
      provider: providerKey,
      context: {
        provider: providerKey,
        modelId: modelKey,
      },
    });
    if (typeof pluginDecision === "boolean") {
      return pluginDecision;
    }
  }
  return false;
}

export function listThinkingLevels(
  provider?: string | null,
  model?: string | null,
  cfg?: PlayerOneConfig,
): ThinkLevel[] {
  const levels = listThinkingLevelsFallback(provider, model, cfg);
  // Curated models carry xhigh in their catalogue spec already; the splice only
  // augments the generic base list for plugin-declared uncurated support.
  if (!levels.includes("xhigh") && supportsXHighThinking(provider, model, cfg)) {
    levels.splice(levels.length - 1, 0, "xhigh");
  }
  return levels;
}

export function listThinkingLevelLabels(
  provider?: string | null,
  model?: string | null,
  cfg?: PlayerOneConfig,
): string[] {
  if (isBinaryThinkingProvider(provider, model, cfg)) {
    return ["off", "on"];
  }
  return listThinkingLevelLabelsFallback(provider, model, cfg);
}

export function formatThinkingLevels(provider?: string | null, model?: string | null, separator = ", "): string {
  return supportsXHighThinking(provider, model)
    ? listThinkingLevelLabels(provider, model).join(separator)
    : formatThinkingLevelsFallback(provider, model, separator);
}

/**
 * Runtime guard: snap a resolved thinking level onto what the model actually
 * supports (catalogue effort spec, or the generic base list + plugin xhigh for
 * uncurated models). Clamp-and-notice is the platform policy (operator decision
 * 2026-07-05) — callers surface `changed` to the user, they do not error on
 * inherited levels. Generalizes the old xhigh-only downgrade to every level
 * (incl. "max", and e.g. "off" on always-on models).
 */
export function reconcileThinkLevel(params: {
  level: ThinkLevel;
  provider?: string | null;
  model?: string | null;
  cfg?: PlayerOneConfig;
}): {
  level: ThinkLevel;
  changed: boolean;
  allowed: ThinkLevel[];
} {
  const allowed = listThinkingLevels(params.provider, params.model, params.cfg);
  if (allowed.includes(params.level)) {
    return { level: params.level, changed: false, allowed };
  }
  const spec = resolveEffectiveEffortSpec({
    provider: normalizeProviderId(params.provider),
    modelId: params.model?.trim() ?? "",
    cfg: params.cfg,
  });
  const clamped = clampEffortLevel(
    params.level,
    spec ?? {
      levels: allowed,
      native: "off",
      default: allowed.includes("low") ? "low" : (allowed[0] ?? "off"),
    },
  );
  return { level: clamped as ThinkLevel, changed: clamped !== params.level, allowed };
}

export function resolveThinkingDefaultForModel(params: {
  provider: string;
  model: string;
  catalog?: ThinkingCatalogEntry[];
  cfg?: PlayerOneConfig;
}): ThinkLevel {
  const normalizedProvider = normalizeProviderId(params.provider);
  const candidate = params.catalog?.find((entry) => entry.provider === params.provider && entry.id === params.model);
  const pluginDecision = resolveActiveProviderDefaultThinkingLevel({
    provider: normalizedProvider,
    context: {
      provider: normalizedProvider,
      modelId: params.model,
      reasoning: candidate?.reasoning,
    },
  });
  if (pluginDecision) {
    return pluginDecision;
  }
  return resolveThinkingDefaultForModelFallback(params);
}
