import { resolveEffectiveEffortDefault, resolveEffectiveEffortSpec } from "../agents/providers/delegated-effort.js";
import { curatedHostedAnthropicEffortDefault } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";

export type ThinkLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "adaptive";
export type VerboseLevel = "off" | "on" | "full";
export type NoticeLevel = "off" | "on" | "full";
export type ElevatedLevel = "off" | "on" | "ask" | "full";
export type ElevatedMode = "off" | "ask" | "full";
export type ReasoningLevel = "off" | "on" | "stream";
export type UsageDisplayLevel = "off" | "tokens" | "full";
export type ThinkingCatalogEntry = {
  provider: string;
  id: string;
  api?: string;
  canonicalRef?: string;
  reasoning?: boolean;
};

// Base surface for UNCURATED models only. Curated models get their levels from
// the catalogue's per-row EffortSpec (curated-models.ts) — the single source of
// truth for per-model effort — so never add per-model knowledge here.
const BASE_THINKING_LEVELS: ThinkLevel[] = ["off", "minimal", "low", "medium", "high", "adaptive"];
export function normalizeProviderId(provider?: string | null): string {
  if (!provider) {
    return "";
  }
  const normalized = provider.trim().toLowerCase();
  if (normalized === "z.ai" || normalized === "z-ai") {
    return "zai";
  }
  if (normalized === "bedrock" || normalized === "aws-bedrock") {
    return "amazon-bedrock";
  }
  return normalized;
}

export function isBinaryThinkingProvider(provider?: string | null): boolean {
  return normalizeProviderId(provider) === "zai";
}

export function supportsBuiltInXHighThinking(
  provider?: string | null,
  model?: string | null,
  cfg?: PlayerOneConfig,
): boolean {
  const providerId = normalizeProviderId(provider);
  const modelId = model?.trim().toLowerCase();
  if (!providerId || !modelId) {
    return false;
  }
  // The curated catalogue is the only authority here (including delegated
  // router/configured models via resolveEffectiveEffortSpec).
  //
  // Until 2026-08-16 this fell through to hardcoded id lists for openai,
  // openai-codex and github-copilot -- exactly the per-model level table the
  // catalogue's own EffortSpec docs tell you not to write. Every id in them was
  // either already curated, so the branch was unreachable, or a retired model
  // (5.1 through 5.4); only 5.5 and 5.6 are in use, on the API as well as the
  // subscription surfaces. github-copilot's two ids were a verbatim copy of the
  // list its own extension carried, and that list went too when github-copilot
  // joined the catalogue (2026-09-24), so its rows answer here like any other.
  //
  // An uncurated model now gets no xhigh from core. Its provider may still
  // claim one through `supportsXHighThinking`, which is where a provider-owned
  // opinion belongs.
  return resolveEffectiveEffortSpec({ provider: providerId, modelId, cfg })?.levels.includes("xhigh") ?? false;
}

// Normalize user-provided thinking level strings to the canonical enum.
export function normalizeThinkLevel(raw?: string | null): ThinkLevel | undefined {
  if (!raw) {
    return undefined;
  }
  const key = raw.trim().toLowerCase();
  const collapsed = key.replace(/[\s_-]+/g, "");
  if (collapsed === "adaptive" || collapsed === "auto") {
    return "adaptive";
  }
  if (collapsed === "xhigh" || collapsed === "extrahigh") {
    return "xhigh";
  }
  // "max" is a first-class level (above xhigh) since the effort-control work:
  // Anthropic output_config.effort, Ollama think:"max" and Z.AI reasoning_effort
  // all distinguish it. Models without it clamp via the catalogue effort spec.
  if (collapsed === "max" || collapsed === "maximum") {
    return "max";
  }
  // Codex's Ultra mode is software-level task delegation, not a model effort.
  // Keep existing free-text commands safe by treating it as the highest model
  // effort rather than exposing it as a distinct level.
  if (collapsed === "ultra" || collapsed === "ultrathink") {
    return "max";
  }
  if (["off"].includes(key)) {
    return "off";
  }
  if (["on", "enable", "enabled"].includes(key)) {
    return "low";
  }
  if (["min", "minimal"].includes(key)) {
    return "minimal";
  }
  if (["low", "thinkhard", "think-hard", "think_hard"].includes(key)) {
    return "low";
  }
  if (["mid", "med", "medium", "thinkharder", "think-harder", "harder"].includes(key)) {
    return "medium";
  }
  if (["high", "think-hard", "thinkhardest", "highest"].includes(key)) {
    return "high";
  }
  if (["think"].includes(key)) {
    return "minimal";
  }
  return undefined;
}

export function listThinkingLevels(
  provider?: string | null,
  model?: string | null,
  cfg?: PlayerOneConfig,
): ThinkLevel[] {
  const spec = resolveEffectiveEffortSpec({
    provider: normalizeProviderId(provider),
    modelId: model?.trim() ?? "",
    cfg,
  });
  if (spec) {
    return [...spec.levels];
  }
  return [...BASE_THINKING_LEVELS];
}

export function listThinkingLevelLabels(
  provider?: string | null,
  model?: string | null,
  cfg?: PlayerOneConfig,
): string[] {
  const spec = resolveEffectiveEffortSpec({
    provider: normalizeProviderId(provider),
    modelId: model?.trim() ?? "",
    cfg,
  });
  if (spec) {
    return spec.binary ? ["off", "on"] : [...spec.levels];
  }
  if (isBinaryThinkingProvider(provider)) {
    return ["off", "on"];
  }
  return listThinkingLevels(provider, model, cfg);
}

export function formatThinkingLevels(provider?: string | null, model?: string | null, separator = ", "): string {
  return listThinkingLevelLabels(provider, model).join(separator);
}

export function formatXHighModelHint(): string {
  return "provider models that advertise xhigh reasoning";
}

export function resolveThinkingDefaultForModel(params: {
  provider: string;
  model: string;
  catalog?: ThinkingCatalogEntry[];
  cfg?: PlayerOneConfig;
}): ThinkLevel {
  const normalizedProvider = normalizeProviderId(params.provider);
  const modelId = params.model.trim();
  const candidate = params.catalog?.find((entry) => entry.provider === params.provider && entry.id === params.model);
  // Curated models (and delegated router / configured anthropic-messages Claude
  // rows): the effective row's effort spec carries the platform default. A
  // superseded id takes its successor's, since that is what runs.
  const curatedDefault = resolveEffectiveEffortDefault({
    provider: normalizedProvider,
    modelId,
    api: candidate?.api,
    canonicalRef: candidate?.canonicalRef,
    cfg: params.cfg,
    allowAnthropicWireFallback: candidate?.api === "anthropic-messages",
  });
  if (curatedDefault) {
    return curatedDefault;
  }
  // A Bedrock id the catalogue does not carry (an operator's own
  // `us.anthropic.<model>-v1:0` pin) takes its default from the anthropic row
  // that id names; the catalogue's amazon-bedrock rows answered above.
  if (normalizedProvider === "amazon-bedrock") {
    const hostedDefault = curatedHostedAnthropicEffortDefault(modelId);
    if (hostedDefault) {
      return hostedDefault;
    }
  }
  // Anything else: a reasoning model starts at low, everything else off.
  if (candidate?.reasoning) {
    return "low";
  }
  return "off";
}

type OnOffFullLevel = "off" | "on" | "full";

function normalizeOnOffFullLevel(raw?: string | null): OnOffFullLevel | undefined {
  if (!raw) {
    return undefined;
  }
  const key = raw.toLowerCase();
  if (["off", "false", "no", "0"].includes(key)) {
    return "off";
  }
  if (["full", "all", "everything"].includes(key)) {
    return "full";
  }
  if (["on", "minimal", "true", "yes", "1"].includes(key)) {
    return "on";
  }
  return undefined;
}

export function normalizeVerboseLevel(raw?: string | null): VerboseLevel | undefined {
  return normalizeOnOffFullLevel(raw);
}

export function normalizeNoticeLevel(raw?: string | null): NoticeLevel | undefined {
  return normalizeOnOffFullLevel(raw);
}

export function normalizeUsageDisplay(raw?: string | null): UsageDisplayLevel | undefined {
  if (!raw) {
    return undefined;
  }
  const key = raw.toLowerCase();
  if (["off", "false", "no", "0", "disable", "disabled"].includes(key)) {
    return "off";
  }
  if (["on", "true", "yes", "1", "enable", "enabled"].includes(key)) {
    return "tokens";
  }
  if (["tokens", "token", "tok", "minimal", "min"].includes(key)) {
    return "tokens";
  }
  if (["full", "session"].includes(key)) {
    return "full";
  }
  return undefined;
}

export function resolveResponseUsageMode(raw?: string | null): UsageDisplayLevel {
  return normalizeUsageDisplay(raw) ?? "off";
}

export function normalizeFastMode(raw?: string | boolean | null): boolean | undefined {
  if (typeof raw === "boolean") {
    return raw;
  }
  if (!raw) {
    return undefined;
  }
  const key = raw.toLowerCase();
  if (["off", "false", "no", "0", "disable", "disabled", "normal"].includes(key)) {
    return false;
  }
  if (["on", "true", "yes", "1", "enable", "enabled", "fast"].includes(key)) {
    return true;
  }
  return undefined;
}

export function normalizeElevatedLevel(raw?: string | null): ElevatedLevel | undefined {
  if (!raw) {
    return undefined;
  }
  const key = raw.toLowerCase();
  if (["off", "false", "no", "0"].includes(key)) {
    return "off";
  }
  if (["full", "auto", "auto-approve", "autoapprove"].includes(key)) {
    return "full";
  }
  if (["ask", "prompt", "approval", "approve"].includes(key)) {
    return "ask";
  }
  if (["on", "true", "yes", "1"].includes(key)) {
    return "on";
  }
  return undefined;
}

export function resolveElevatedMode(level?: ElevatedLevel | null): ElevatedMode {
  if (!level || level === "off") {
    return "off";
  }
  if (level === "full") {
    return "full";
  }
  return "ask";
}

export function normalizeReasoningLevel(raw?: string | null): ReasoningLevel | undefined {
  if (!raw) {
    return undefined;
  }
  const key = raw.toLowerCase();
  if (["off", "false", "no", "0", "hide", "hidden", "disable", "disabled"].includes(key)) {
    return "off";
  }
  if (["on", "true", "yes", "1", "show", "visible", "enable", "enabled"].includes(key)) {
    return "on";
  }
  if (["stream", "streaming", "draft", "live"].includes(key)) {
    return "stream";
  }
  return undefined;
}
