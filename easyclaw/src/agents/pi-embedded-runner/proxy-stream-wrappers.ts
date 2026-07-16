import type { StreamFn } from "@mariozechner/pi-agent-core";
import { streamSimple, type CacheRetention } from "@mariozechner/pi-ai";
import type { ThinkLevel } from "../../auto-reply/thinking.js";
import { resolveProviderAttributionHeaders } from "../provider-attribution.js";
import { getFinalSystemContextForCache } from "./system-prompt-cache-context.js";
const KILOCODE_FEATURE_HEADER = "X-KILOCODE-FEATURE";
const KILOCODE_FEATURE_DEFAULT = "openclaw";
const KILOCODE_FEATURE_ENV_VAR = "KILOCODE_FEATURE";

function resolveKilocodeAppHeaders(): Record<string, string> {
  const feature = process.env[KILOCODE_FEATURE_ENV_VAR]?.trim() || KILOCODE_FEATURE_DEFAULT;
  return { [KILOCODE_FEATURE_HEADER]: feature };
}

function isOpenRouterAnthropicModel(provider: string, modelId: string): boolean {
  return provider.toLowerCase() === "openrouter" && modelId.toLowerCase().startsWith("anthropic/");
}

function mapThinkingLevelToOpenRouterReasoningEffort(
  thinkingLevel: ThinkLevel,
): "none" | "minimal" | "low" | "medium" | "high" | "xhigh" {
  if (thinkingLevel === "off") {
    return "none";
  }
  if (thinkingLevel === "adaptive") {
    return "medium";
  }
  if (thinkingLevel === "max" || thinkingLevel === "ultra") {
    // OpenRouter's unified reasoning effort tops out at xhigh.
    return "xhigh";
  }
  return thinkingLevel;
}

function normalizeProxyReasoningPayload(payload: unknown, thinkingLevel?: ThinkLevel): void {
  if (!payload || typeof payload !== "object") {
    return;
  }

  const payloadObj = payload as Record<string, unknown>;
  delete payloadObj.reasoning_effort;
  if (!thinkingLevel || thinkingLevel === "off") {
    return;
  }

  const existingReasoning = payloadObj.reasoning;
  if (
    existingReasoning &&
    typeof existingReasoning === "object" &&
    !Array.isArray(existingReasoning)
  ) {
    const reasoningObj = existingReasoning as Record<string, unknown>;
    if (!("max_tokens" in reasoningObj) && !("effort" in reasoningObj)) {
      reasoningObj.effort = mapThinkingLevelToOpenRouterReasoningEffort(thinkingLevel);
    }
  } else if (!existingReasoning) {
    payloadObj.reasoning = {
      effort: mapThinkingLevelToOpenRouterReasoningEffort(thinkingLevel),
    };
  }
}

// Marks the last item in an array (system message content blocks, or tool
// definitions) with cache_control: { type: "ephemeral" }. Anthropic caches
// from the start of the payload up to and including each cache breakpoint,
// so a single marker on the last entry caches the entire prefix.
function markLastEntryEphemeral(arr: unknown[]): void {
  if (arr.length === 0) {
    return;
  }
  const last = arr[arr.length - 1];
  if (last && typeof last === "object") {
    (last as Record<string, unknown>).cache_control = { type: "ephemeral" };
  }
}

/**
 * Turn the final agent-specific suffix into its own Anthropic system block.
 * The existing marker stays on the suffix and is copied to the stable prefix,
 * giving Claude an explicit cache write before changes to agent skills or memory.
 * This uses the fourth explicit breakpoint alongside tools, the full system
 * suffix, and pi-ai's last-user marker.
 */
function splitFinalSystemContextCacheBlock(
  blocks: unknown[],
  finalSystemContext: string | undefined,
): void {
  const finalText = finalSystemContext?.trim();
  if (!finalText) return;

  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const candidate = blocks[index];
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const block = candidate as Record<string, unknown>;
    if (block.type !== "text" || typeof block.text !== "string" || !block.cache_control) {
      continue;
    }

    const text = block.text.trimEnd();
    if (!text.endsWith(finalText)) continue;
    const prefix = text.slice(0, text.length - finalText.length).trimEnd();
    if (!prefix) return;

    blocks.splice(index, 1, { ...block, text: prefix }, { ...block, text: finalText });
    return;
  }
}

function appendBedrockToolsCachePoint(arr: unknown[], cacheRetention?: CacheRetention): void {
  if (arr.length === 0 || cacheRetention === "none") {
    return;
  }
  const last = arr[arr.length - 1];
  if (last && typeof last === "object" && "cachePoint" in last) {
    return;
  }
  arr.push({
    cachePoint: {
      type: "default",
      ...(cacheRetention === "long" ? { ttl: "1h" } : {}),
    },
  });
}

function applyOpenRouterSessionId(payload: unknown, sessionId?: string): void {
  const normalizedSessionId = sessionId?.trim();
  if (!normalizedSessionId || !payload || typeof payload !== "object" || Array.isArray(payload)) {
    return;
  }
  (payload as Record<string, unknown>).session_id = normalizedSessionId;
}

export function createOpenRouterSystemCacheWrapper(baseStreamFn: StreamFn | undefined): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    if (
      typeof model.provider !== "string" ||
      typeof model.id !== "string" ||
      !isOpenRouterAnthropicModel(model.provider, model.id)
    ) {
      return underlying(model, context, options);
    }

    const originalOnPayload = options?.onPayload;
    const finalSystemContext = getFinalSystemContextForCache(context);
    return underlying(model, context, {
      ...options,
      onPayload: (payload) => {
        const obj = payload as Record<string, unknown>;
        const messages = obj?.messages;
        if (Array.isArray(messages)) {
          for (const msg of messages as Array<{ role?: string; content?: unknown }>) {
            if (msg.role !== "system" && msg.role !== "developer") {
              continue;
            }
            if (typeof msg.content === "string") {
              msg.content = [
                { type: "text", text: msg.content, cache_control: { type: "ephemeral" } },
              ];
            } else if (Array.isArray(msg.content) && msg.content.length > 0) {
              markLastEntryEphemeral(msg.content);
            }
            if (Array.isArray(msg.content)) {
              splitFinalSystemContextCacheBlock(msg.content, finalSystemContext);
            }
          }
        }
        // Also cache the tool schema -- this is the ~5-8 KB block that
        // Claude Code's 92% cache hit rate hinges on. Without this marker,
        // tool definitions are recomputed at full price every turn.
        const tools = obj?.tools;
        if (Array.isArray(tools)) {
          markLastEntryEphemeral(tools);
        }
        return originalOnPayload?.(payload, model);
      },
    });
  };
}

// Anthropic-family detection for the tools-only cache wrapper. Direct
// Anthropic and Vertex use cache_control on a tool definition. Bedrock
// Converse uses a separate cachePoint entry in toolConfig.tools.
function isDirectAnthropicFamily(provider: string, modelId: string): boolean {
  const p = provider.toLowerCase();
  const id = modelId.toLowerCase();
  if (p === "anthropic" || p === "anthropic-vertex") {
    return true;
  }
  if (p === "amazon-bedrock" && id.includes("claude")) {
    return true;
  }
  return false;
}

// pi-ai's anthropic provider applies cache_control to the system message
// and the last user message automatically (via the cacheRetention option
// we set in extra-params), but its `convertTools()` does NOT add
// cache_control to the tool schema. That leaves ~5-8 KB of stable prefix
// uncached on every turn. This wrapper plugs the gap using each provider's
// native payload shape.
export function createAnthropicToolsCacheWrapper(baseStreamFn: StreamFn | undefined): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    if (
      typeof model.provider !== "string" ||
      typeof model.id !== "string" ||
      !isDirectAnthropicFamily(model.provider, model.id)
    ) {
      return underlying(model, context, options);
    }
    const originalOnPayload = options?.onPayload;
    const finalSystemContext = getFinalSystemContextForCache(context);
    return underlying(model, context, {
      ...options,
      onPayload: (payload) => {
        const payloadObj = payload as Record<string, unknown>;
        const system = payloadObj?.system;
        if (Array.isArray(system)) {
          splitFinalSystemContextCacheBlock(system, finalSystemContext);
        }
        if (model.provider.toLowerCase() === "amazon-bedrock") {
          const toolConfig = payloadObj?.toolConfig;
          if (toolConfig && typeof toolConfig === "object" && !Array.isArray(toolConfig)) {
            const tools = (toolConfig as Record<string, unknown>).tools;
            if (Array.isArray(tools)) {
              appendBedrockToolsCachePoint(tools, options?.cacheRetention);
            }
          }
        } else {
          const tools = payloadObj?.tools;
          if (Array.isArray(tools)) {
            markLastEntryEphemeral(tools);
          }
        }
        return originalOnPayload?.(payload, model);
      },
    });
  };
}

export function createOpenRouterWrapper(
  baseStreamFn: StreamFn | undefined,
  thinkingLevel?: ThinkLevel,
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    const onPayload = options?.onPayload;
    const attributionHeaders = resolveProviderAttributionHeaders("openrouter");
    return underlying(model, context, {
      ...options,
      headers: {
        ...attributionHeaders,
        ...options?.headers,
      },
      onPayload: (payload) => {
        normalizeProxyReasoningPayload(payload, thinkingLevel);
        applyOpenRouterSessionId(payload, options?.sessionId);
        return onPayload?.(payload, model);
      },
    });
  };
}

export function isProxyReasoningUnsupported(modelId: string): boolean {
  return modelId.toLowerCase().startsWith("x-ai/");
}

export function createKilocodeWrapper(
  baseStreamFn: StreamFn | undefined,
  thinkingLevel?: ThinkLevel,
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    const onPayload = options?.onPayload;
    return underlying(model, context, {
      ...options,
      headers: {
        ...options?.headers,
        ...resolveKilocodeAppHeaders(),
      },
      onPayload: (payload) => {
        normalizeProxyReasoningPayload(payload, thinkingLevel);
        return onPayload?.(payload, model);
      },
    });
  };
}
