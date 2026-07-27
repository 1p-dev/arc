import type { StreamFn } from "@earendil-works/pi-agent-core";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import type { ThinkLevel } from "../../auto-reply/thinking.js";
import {
  clampEffortLevel,
  curatedEffortSpec,
  type EffortLevel,
} from "../../catalog/curated-models.js";

function isGemini31Model(modelId: string): boolean {
  const normalized = modelId.toLowerCase();
  return normalized.includes("gemini-3.1-pro") || normalized.includes("gemini-3.1-flash");
}

function mapThinkLevelToGoogleThinkingLevel(
  thinkingLevel: ThinkLevel,
): "MINIMAL" | "LOW" | "MEDIUM" | "HIGH" | undefined {
  switch (thinkingLevel) {
    case "minimal":
      return "MINIMAL";
    case "low":
      return "LOW";
    case "medium":
    case "adaptive":
      return "MEDIUM";
    case "high":
    case "xhigh":
    case "max":
    case "ultra":
      return "HIGH";
    default:
      return undefined;
  }
}

export function sanitizeGoogleThinkingPayload(params: {
  payload: unknown;
  modelId?: string;
  provider?: string;
  thinkingLevel?: ThinkLevel;
}): void {
  if (!params.payload || typeof params.payload !== "object") {
    return;
  }
  const payloadObj = params.payload as Record<string, unknown>;
  const config = payloadObj.config;
  if (!config || typeof config !== "object") {
    return;
  }
  const configObj = config as Record<string, unknown>;

  // Curated Gemini models: the catalogue effort spec owns the wire level —
  // pi-ai collapses the 3.x ladder to LOW/HIGH, so the MEDIUM tier (new on
  // 3.1 Pro) and MINIMAL (flash tiers) were unreachable. thinking_level and
  // thinkingBudget together 400, so the budget goes when we set the level;
  // "adaptive" clears both and lets Google's dynamic default drive.
  const spec =
    typeof params.modelId === "string" && params.provider
      ? curatedEffortSpec(params.provider, params.modelId)
      : undefined;
  if (spec && params.thinkingLevel) {
    const level = clampEffortLevel(params.thinkingLevel as EffortLevel, spec);
    const existingThinkingConfig =
      configObj.thinkingConfig && typeof configObj.thinkingConfig === "object"
        ? (configObj.thinkingConfig as Record<string, unknown>)
        : undefined;
    if (level === "adaptive") {
      if (existingThinkingConfig) {
        delete existingThinkingConfig.thinkingBudget;
        delete existingThinkingConfig.thinkingLevel;
        if (Object.keys(existingThinkingConfig).length === 0) {
          delete configObj.thinkingConfig;
        }
      }
      return;
    }
    const mapped = mapThinkLevelToGoogleThinkingLevel(level === "off" ? "minimal" : level);
    if (mapped) {
      const target = existingThinkingConfig ?? {};
      delete target.thinkingBudget;
      target.thinkingLevel = mapped;
      configObj.thinkingConfig = target;
    }
    return;
  }

  // Uncurated ids keep the original guard: pi-ai can emit thinkingBudget=-1
  // for some Gemini 3.1 IDs; a negative budget is invalid for
  // Google-compatible backends and can lead to malformed handling.
  const thinkingConfig = configObj.thinkingConfig;
  if (!thinkingConfig || typeof thinkingConfig !== "object") {
    return;
  }
  const thinkingConfigObj = thinkingConfig as Record<string, unknown>;
  const thinkingBudget = thinkingConfigObj.thinkingBudget;
  if (typeof thinkingBudget !== "number" || thinkingBudget >= 0) {
    return;
  }
  delete thinkingConfigObj.thinkingBudget;

  if (
    typeof params.modelId === "string" &&
    isGemini31Model(params.modelId) &&
    params.thinkingLevel &&
    params.thinkingLevel !== "off" &&
    thinkingConfigObj.thinkingLevel === undefined
  ) {
    const mappedLevel = mapThinkLevelToGoogleThinkingLevel(params.thinkingLevel);
    if (mappedLevel) {
      thinkingConfigObj.thinkingLevel = mappedLevel;
    }
  }
}

export function createGoogleThinkingPayloadWrapper(
  baseStreamFn: StreamFn | undefined,
  thinkingLevel?: ThinkLevel,
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    const onPayload = options?.onPayload;
    return underlying(model, context, {
      ...options,
      onPayload: (payload) => {
        if (model.api === "google-generative-ai") {
          sanitizeGoogleThinkingPayload({
            payload,
            modelId: model.id,
            provider: model.provider,
            thinkingLevel,
          });
        }
        return onPayload?.(payload, model);
      },
    });
  };
}
