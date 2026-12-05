import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  getEphemeralModelContent,
  getFinalSystemContextForCache,
  normalizeProxyReasoningPayload,
  placeFinalMessageCacheMarkerOnStableContent,
  promptCacheRoutingKey,
  resolveProviderAttributionHeaders,
  splitFinalSystemContextCacheBlock,
  streamSimple,
  type AnthropicCacheControl,
  type ThinkLevel,
} from "player-one/plugin-sdk/provider-stream";

/** The mark the OpenRouter wrapper gives its Claude rows: no ttl, so Anthropic's default lifetime. */
export const OPENROUTER_ANTHROPIC_CACHE_CONTROL: Readonly<AnthropicCacheControl> = { type: "ephemeral" };

export function isOpenRouterAnthropicModel(provider: string, modelId: string): boolean {
  return provider.toLowerCase() === "openrouter" && modelId.toLowerCase().startsWith("anthropic/");
}

// Marks the last item in an array (system message content blocks, or tool
// definitions) with OpenRouter's Claude mark. Anthropic caches from the start
// of the payload up to and including each cache breakpoint, so a single
// marker on the last entry caches the entire prefix.
function markLastEntryEphemeral(arr: unknown[]): void {
  if (arr.length === 0) {
    return;
  }
  const last = arr[arr.length - 1];
  if (last && typeof last === "object") {
    (last as Record<string, unknown>).cache_control = { ...OPENROUTER_ANTHROPIC_CACHE_CONTROL };
  }
}

/**
 * OpenRouter's sticky-routing key: requests that share it stay on one upstream
 * provider, so its cache can serve them. It carries the agent's prompt cache
 * key, so every chat of an agent reaches the provider holding its shared
 * prefix (#849); outside the agent runner it falls back to the session id.
 */
function applyOpenRouterSessionId(payload: unknown, routingKey: string | undefined): void {
  if (!routingKey || !payload || typeof payload !== "object" || Array.isArray(payload)) {
    return;
  }
  (payload as Record<string, unknown>).session_id = routingKey;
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
    const ephemeralModelContent = getEphemeralModelContent(context);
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
                { type: "text", text: msg.content, cache_control: { ...OPENROUTER_ANTHROPIC_CACHE_CONTROL } },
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
        placeFinalMessageCacheMarkerOnStableContent(obj, ephemeralModelContent);
        return originalOnPayload?.(payload, model);
      },
    });
  };
}

export function createOpenRouterWrapper(baseStreamFn: StreamFn | undefined, thinkingLevel?: ThinkLevel): StreamFn {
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
        applyOpenRouterSessionId(payload, promptCacheRoutingKey(options));
        return onPayload?.(payload, model);
      },
    });
  };
}
