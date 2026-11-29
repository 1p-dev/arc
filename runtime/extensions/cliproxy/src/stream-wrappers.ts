import type { StreamFn } from "@earendil-works/pi-agent-core";
import { streamSimple } from "player-one/plugin-sdk/provider-stream";

type AffinityStreamOptions = {
  promptCacheKey?: unknown;
  sessionId?: unknown;
};

/**
 * Reads the stable prompt-cache / session-affinity key installed by core's
 * outermost `createAgentPromptCacheKeyWrapper` (per instance + agent + provider
 * + model), falling back to the per-chat `sessionId` for callers outside the
 * agent runner.
 */
export function resolveCliProxyAffinityKey(options: unknown): string | undefined {
  if (!options || typeof options !== "object") {
    return undefined;
  }
  const rec = options as AffinityStreamOptions;
  const raw =
    typeof rec.promptCacheKey === "string"
      ? rec.promptCacheKey
      : typeof rec.sessionId === "string"
        ? rec.sessionId
        : "";
  return raw.trim() || undefined;
}

/**
 * Injects CLIProxyAPI session-affinity identifiers without touching credentials
 * or stripping native Anthropic/OpenAI features:
 * - `anthropic-messages`: sets `metadata.user_id` (CLIProxyAPI v8.0.52 live
 *   wire probe confirmed it forwards `metadata.user_id` verbatim and strips
 *   the `x-session-id` HTTP header).
 * - `openai-responses` / `openai-completions`: sets `prompt_cache_key` for
 *   sticky upstream account routing when `routing.session-affinity: true`.
 * - `google-generative-ai`: left untouched (Gemini REST rejects unknown keys).
 */
export function applyCliProxySessionAffinity(
  payload: Record<string, unknown>,
  modelApi: unknown,
  affinityKey: string | undefined,
): void {
  if (!affinityKey) {
    return;
  }
  if (modelApi === "anthropic-messages") {
    const existing = payload.metadata;
    if (existing && typeof existing === "object" && !Array.isArray(existing)) {
      const meta = existing as Record<string, unknown>;
      if (typeof meta.user_id !== "string" || !meta.user_id.trim()) {
        meta.user_id = affinityKey;
      }
    } else if (existing === undefined) {
      payload.metadata = { user_id: affinityKey };
    }
    return;
  }
  if (modelApi === "openai-responses" || modelApi === "openai-completions") {
    if (typeof payload.prompt_cache_key !== "string" || !payload.prompt_cache_key.trim()) {
      payload.prompt_cache_key = affinityKey;
    }
  }
}

/**
 * CLIProxyAPI transport and session-affinity stream wrapper:
 * 1. Forces HTTP SSE (`transport: "sse"`) on `openai-responses` rows because
 *    CLIProxyAPI does not expose OpenAI Responses WebSockets.
 * 2. Runs outer `onPayload` hooks first (including core's non-direct OpenAI
 *    `responsesPromptCacheStrip`), then injects the session-affinity key so
 *    CLIProxyAPI pins turns to one upstream account instead of thrashing caches.
 */
export function createCliProxyStreamWrapper(baseStreamFn: StreamFn | undefined): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    const affinityKey = resolveCliProxyAffinityKey(options);
    const forceSse = model.api === "openai-responses";
    const originalOnPayload = options?.onPayload;

    if (!forceSse && !affinityKey) {
      return underlying(model, context, options);
    }

    const nextOptions: Parameters<StreamFn>[2] = {
      ...options,
      ...(forceSse ? { transport: "sse" as const } : {}),
      ...(affinityKey
        ? {
            onPayload: (payload, currentModel) => {
              const outerResult = originalOnPayload?.(payload, currentModel);
              const target = outerResult !== undefined ? outerResult : payload;
              if (target && typeof target === "object" && !Array.isArray(target)) {
                applyCliProxySessionAffinity(
                  target as Record<string, unknown>,
                  currentModel?.api ?? model.api,
                  affinityKey,
                );
              }
              return outerResult;
            },
          }
        : {}),
    };

    return underlying(model, context, nextOptions);
  };
}
