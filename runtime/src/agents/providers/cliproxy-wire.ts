import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { ModelApi } from "../../config/types.models.js";

/**
 * Known CLIProxyAPI wire path suffixes ordered longest-first so stripping a
 * configured connection URL yields the router's root while keeping any
 * reverse-proxy path prefix intact (for example `https://host.example/cpa/v1`
 * normalizes to `https://host.example/cpa`).
 */
const WIRE_PATH_SUFFIXES = [
  "/openai/v1/chat/completions",
  "/openai/v1/responses",
  "/openai/v1/models",
  "/openai/v1",
  "/v1/chat/completions",
  "/v1/responses",
  "/v1/messages",
  "/v1/models",
  "/v1beta/models",
  "/v1beta",
  "/v1",
] as const;

/**
 * Normalizes a CLIProxyAPI connection URL down to its router root (no trailing
 * slash, no query/fragment, no wire suffix). Fails closed on non-http(s) URLs
 * or URLs carrying embedded userinfo so wire URLs never change origin or
 * smuggle credentials.
 */
export function normalizeCliProxyRootUrl(baseUrl: string | undefined): string | undefined {
  if (typeof baseUrl !== "string") {
    return undefined;
  }
  const trimmed = baseUrl.trim();
  if (!trimmed) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return undefined;
  }
  if (parsed.username || parsed.password) {
    return undefined;
  }

  let pathname = parsed.pathname.replace(/\/+$/u, "");
  const lowerPath = pathname.toLowerCase();
  for (const suffix of WIRE_PATH_SUFFIXES) {
    if (lowerPath === suffix || lowerPath.endsWith(suffix)) {
      pathname = pathname.slice(0, pathname.length - suffix.length).replace(/\/+$/u, "");
      break;
    }
  }
  return `${parsed.origin}${pathname}`;
}

/**
 * Normalizes a CLIProxyAPI connection URL to its OpenAI-compatible `/v1` base
 * URL (`<root>/v1`), preserving reverse-proxy path prefixes and failing closed
 * on non-http(s) URLs or embedded credentials. Storing `<root>/v1` ensures
 * `/models` discovery and probes reach `<root>/v1/models` while
 * `buildCliProxyWireBaseUrls` still derives native `<root>`, `<root>/v1`, and
 * `<root>/v1beta` wires cleanly.
 */
export function normalizeCliProxyBaseUrl(baseUrl: string | undefined): string | undefined {
  const root = normalizeCliProxyRootUrl(baseUrl);
  return root ? `${root}/v1` : undefined;
}

/**
 * Maps a CLIProxyAPI connection base URL onto each native wire endpoint
 * CLIProxyAPI v8 serves on that same origin:
 * - `anthropic-messages` -> `<root>` (pi-ai appends `/v1/messages`)
 * - `openai-responses` -> `<root>/v1` (pi-ai appends `/responses`)
 * - `openai-completions` -> `<root>/v1` (pi-ai appends `/chat/completions`)
 * - `google-generative-ai` -> `<root>/v1beta` (pi-ai appends `/models/...`)
 */
export function buildCliProxyWireBaseUrls(baseUrl: string): Partial<Record<ModelApi, string>> {
  const root = normalizeCliProxyRootUrl(baseUrl);
  if (!root) {
    return {};
  }
  return {
    "anthropic-messages": root,
    "openai-responses": `${root}/v1`,
    "openai-completions": `${root}/v1`,
    "google-generative-ai": `${root}/v1beta`,
  };
}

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
export function createCliProxyStreamWrapper(baseStreamFn: StreamFn): StreamFn {
  return (model, context, options) => {
    const affinityKey = resolveCliProxyAffinityKey(options);
    const forceSse = model.api === "openai-responses";
    const originalOnPayload = options?.onPayload;

    if (!forceSse && !affinityKey) {
      return baseStreamFn(model, context, options);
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

    return baseStreamFn(model, context, nextOptions);
  };
}
