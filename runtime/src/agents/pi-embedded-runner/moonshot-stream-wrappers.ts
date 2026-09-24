import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { ThinkLevel } from "../../auto-reply/thinking.js";
import { curatedEffortSpec, curatedOpenAiPayloadNormalization } from "../../catalog/curated-models.js";
import { streamSimple } from "../pi-api-registry.js";
import { usesMoonshotThinkingPayloadCompat } from "../provider-capabilities.js";

type MoonshotThinkingType = "enabled" | "disabled";

/**
 * Whether this model can genuinely have thinking switched off, per the
 * catalogue: EffortSpec's contract is that "off" appears in `levels` only when
 * reasoning can be disabled. Always-on rows (K2.7 Code, K3) reject
 * `{type:"disabled"}` with a 400, so no payload may carry it for them.
 *
 * Unknown to the catalogue means unknown, not "always on": uncurated and
 * self-hosted Kimi-compatible endpoints keep the previous behaviour.
 */
function moonshotThinkingCanBeDisabled(model: { provider?: unknown; id?: unknown }): boolean {
  const provider = typeof model.provider === "string" ? model.provider : "";
  const id = typeof model.id === "string" ? model.id : "";
  if (!provider || !id) {
    return true;
  }
  const spec = curatedEffortSpec(provider, id);
  return spec ? spec.levels.includes("off") : true;
}

function normalizeMoonshotThinkingType(value: unknown): MoonshotThinkingType | undefined {
  if (typeof value === "boolean") {
    return value ? "enabled" : "disabled";
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["enabled", "enable", "on", "true"].includes(normalized)) {
      return "enabled";
    }
    if (["disabled", "disable", "off", "false"].includes(normalized)) {
      return "disabled";
    }
    return undefined;
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return normalizeMoonshotThinkingType((value as Record<string, unknown>).type);
  }
  return undefined;
}

function isMoonshotToolChoiceCompatible(toolChoice: unknown): boolean {
  if (toolChoice == null || toolChoice === "auto" || toolChoice === "none") {
    return true;
  }
  if (typeof toolChoice === "object" && !Array.isArray(toolChoice)) {
    const typeValue = (toolChoice as Record<string, unknown>).type;
    return typeValue === "auto" || typeValue === "none";
  }
  return false;
}

function isPinnedToolChoice(toolChoice: unknown): boolean {
  if (!toolChoice || typeof toolChoice !== "object" || Array.isArray(toolChoice)) {
    return false;
  }
  const typeValue = (toolChoice as Record<string, unknown>).type;
  return typeValue === "tool" || typeValue === "function";
}

export function shouldApplySiliconFlowThinkingOffCompat(params: {
  provider: string;
  modelId: string;
  thinkingLevel?: ThinkLevel;
}): boolean {
  return params.provider === "siliconflow" && params.thinkingLevel === "off" && params.modelId.startsWith("Pro/");
}

export function shouldApplyMoonshotPayloadCompat(params: { provider: string; modelId: string }): boolean {
  const normalizedProvider = params.provider.trim().toLowerCase();
  const normalizedModelId = params.modelId.trim().toLowerCase();

  if (usesMoonshotThinkingPayloadCompat(normalizedProvider)) {
    return true;
  }

  // A local Ollama serves an Ollama Cloud model through its OpenAI-compatible
  // API as `<id>:cloud`. That model's own cloud-ollama row says whether it needs
  // Moonshot's payload shape (a Kimi model does, when thinking and tool_choice
  // are enabled together); the id itself is never inspected for a family.
  const cloudSuffix = ":cloud";
  if (normalizedProvider === "ollama" && normalizedModelId.endsWith(cloudSuffix)) {
    const cloudId = params.modelId.trim().slice(0, -cloudSuffix.length);
    return curatedOpenAiPayloadNormalization("cloud-ollama", cloudId) === "moonshot-thinking";
  }
  return false;
}

export function createSiliconFlowThinkingWrapper(baseStreamFn: StreamFn | undefined): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    const originalOnPayload = options?.onPayload;
    return underlying(model, context, {
      ...options,
      onPayload: (payload) => {
        if (payload && typeof payload === "object") {
          const payloadObj = payload as Record<string, unknown>;
          if (payloadObj.thinking === "off") {
            payloadObj.thinking = null;
          }
        }
        return originalOnPayload?.(payload, model);
      },
    });
  };
}

export function resolveMoonshotThinkingType(params: {
  configuredThinking: unknown;
  thinkingLevel?: ThinkLevel;
}): MoonshotThinkingType | undefined {
  const configured = normalizeMoonshotThinkingType(params.configuredThinking);
  if (configured) {
    return configured;
  }
  if (!params.thinkingLevel) {
    return undefined;
  }
  return params.thinkingLevel === "off" ? "disabled" : "enabled";
}

export function createMoonshotThinkingWrapper(
  baseStreamFn: StreamFn | undefined,
  thinkingType?: MoonshotThinkingType,
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    const originalOnPayload = options?.onPayload;
    return underlying(model, context, {
      ...options,
      onPayload: (payload) => {
        if (payload && typeof payload === "object") {
          const payloadObj = payload as Record<string, unknown>;
          const canDisable = moonshotThinkingCanBeDisabled(model);
          let effectiveThinkingType = normalizeMoonshotThinkingType(payloadObj.thinking);

          if (thinkingType) {
            payloadObj.thinking = { type: thinkingType };
            effectiveThinkingType = thinkingType;
          }

          // An always-on model rejects a disabled payload outright, so drop the
          // parameter and let its native behaviour stand rather than sending a
          // value it cannot accept.
          if (effectiveThinkingType === "disabled" && !canDisable) {
            delete payloadObj.thinking;
            effectiveThinkingType = undefined;
          }

          if (effectiveThinkingType === "enabled" && !isMoonshotToolChoiceCompatible(payloadObj.tool_choice)) {
            if (payloadObj.tool_choice === "required") {
              payloadObj.tool_choice = "auto";
            } else if (isPinnedToolChoice(payloadObj.tool_choice)) {
              // Moonshot refuses thinking together with a pinned tool choice.
              // Where thinking can be switched off, turning it off honours the
              // pin. Where it cannot, the pin is what has to give: relaxing it
              // to "auto" keeps the request valid (same remedy as "required"),
              // whereas disabling would 400 the turn outright.
              if (canDisable) {
                payloadObj.thinking = { type: "disabled" };
              } else {
                payloadObj.tool_choice = "auto";
              }
            }
          }
        }
        return originalOnPayload?.(payload, model);
      },
    });
  };
}
