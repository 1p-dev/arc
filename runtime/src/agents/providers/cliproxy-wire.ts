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

/** Stream option: asked whether this request goes without an affinity key. A symbol, so it never reaches a wire. */
export const ROUTER_AFFINITY_OFF = Symbol.for("player-one.routerAffinityOff");

type AffinityStreamOptions = {
  promptCacheKey?: unknown;
  sessionId?: unknown;
  [ROUTER_AFFINITY_OFF]?: () => boolean;
};

/**
 * The session-affinity key of a request: its chat's own `sessionId`, so a chat
 * stays on one upstream account while an agent's chats still spread over the
 * router's accounts. The agent-wide prompt cache key
 * (`createAgentPromptCacheKeyWrapper`) would gather them all on one, so it is
 * used only by a caller that names no session. None for a request the run
 * leaves out (`router-affinity-scope.ts`).
 */
export function resolveCliProxyAffinityKey(options: unknown): string | undefined {
  if (!options || typeof options !== "object") {
    return undefined;
  }
  const rec = options as AffinityStreamOptions;
  if (rec[ROUTER_AFFINITY_OFF]?.()) {
    return undefined;
  }
  const raw =
    typeof rec.sessionId === "string" && rec.sessionId.trim()
      ? rec.sessionId
      : typeof rec.promptCacheKey === "string"
        ? rec.promptCacheKey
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

// Zero-import mirror of `shouldApplyOpenAIResponsesStrictDefault` and
// `applyOpenAIResponsesFunctionToolsStrictDefault` in
// `runtime/src/agents/request-contract.ts` (re-exported by
// `runtime/src/agents/pi-embedded-runner/openai-stream-wrappers.ts`).
// Kept local here so `cliproxy-wire.ts` stays within
// `runtime/src/plugin-sdk/budgets/router-model-map.json`; keep both copies in step.
const OPENAI_RESPONSES_MODEL_ID_PATTERN = /^(?:[^/]+\/)?(?:gpt-|o[134](?:[-.]|$)|chatgpt-|codex-)/i;

function shouldDefaultCliProxyResponsesStrictFalse(model: {
  api?: unknown;
  provider?: unknown;
  id?: unknown;
  compat?: unknown;
}): boolean {
  if (model.api !== "openai-responses" && model.api !== "openai-codex-responses") {
    return false;
  }
  const compat =
    model.compat && typeof model.compat === "object" ? (model.compat as { supportsStrictMode?: unknown }) : undefined;
  if (compat?.supportsStrictMode === false) {
    return false;
  }
  if (model.api === "openai-codex-responses" || compat?.supportsStrictMode === true) {
    return true;
  }
  if (typeof model.provider === "string") {
    const provider = model.provider.trim().toLowerCase();
    if (provider === "openai" || provider === "openai-codex") {
      return true;
    }
  }
  return typeof model.id === "string" && OPENAI_RESPONSES_MODEL_ID_PATTERN.test(model.id.trim());
}

function normalizeCliProxyResponsesFunctionToolsStrict(tools: unknown): void {
  if (!Array.isArray(tools)) {
    return;
  }
  for (const entry of tools) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const tool = entry as Record<string, unknown>;
    if (tool.type === "function" && (tool.strict === undefined || tool.strict === null)) {
      tool.strict = false;
    }
  }
}

function applyCliProxyResponsesToolStrictDefault(payload: Record<string, unknown>): void {
  normalizeCliProxyResponsesFunctionToolsStrict(payload.tools);
  if (!Array.isArray(payload.input)) {
    return;
  }
  for (const item of payload.input) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const record = item as Record<string, unknown>;
    if (record.type === "tool_search_output") {
      normalizeCliProxyResponsesFunctionToolsStrict(record.tools);
    }
  }
}

/**
 * CLIProxyAPI transport and session-affinity stream wrapper:
 * 1. Forces HTTP SSE (`transport: "sse"`) on `openai-responses` rows because
 *    CLIProxyAPI does not expose OpenAI Responses WebSockets.
 * 2. Runs outer `onPayload` hooks first (including core's non-direct OpenAI
 *    `responsesPromptCacheStrip`), waiting for an async one to settle, then
 *    injects the session-affinity key into the payload it leaves, so
 *    CLIProxyAPI pins a chat's turns to one upstream account instead of
 *    thrashing caches. pi's agent session sets an async hook on every chat
 *    turn, so that is the ordinary case.
 * 3. Ensures OpenAI Responses / Codex Responses function tools carry explicit
 *    `strict: false` rather than omitted/`null` (T-1212), while leaving
 *    non-OpenAI Responses models (such as Grok) untouched.
 */
export function createCliProxyStreamWrapper(baseStreamFn: StreamFn): StreamFn {
  return (model, context, options) => {
    const affinityKey = resolveCliProxyAffinityKey(options);
    const forceSse = model.api === "openai-responses";
    const defaultStrictFalse = shouldDefaultCliProxyResponsesStrictFalse(model);
    const originalOnPayload = options?.onPayload;

    if (!forceSse && !affinityKey && !defaultStrictFalse) {
      return baseStreamFn(model, context, options);
    }

    const needsPayloadPatch = Boolean(affinityKey) || defaultStrictFalse;
    const nextOptions: Parameters<StreamFn>[2] = {
      ...options,
      ...(forceSse ? { transport: "sse" as const } : {}),
      ...(needsPayloadPatch
        ? {
            onPayload: (payload, currentModel) => {
              const effectiveModel = currentModel ?? model;
              if (
                payload &&
                typeof payload === "object" &&
                !Array.isArray(payload) &&
                shouldDefaultCliProxyResponsesStrictFalse(effectiveModel)
              ) {
                applyCliProxyResponsesToolStrictDefault(payload as Record<string, unknown>);
              }
              const finish = (outerResult: unknown): unknown => {
                const target = outerResult !== undefined ? outerResult : payload;
                if (target && typeof target === "object" && !Array.isArray(target)) {
                  const payloadObj = target as Record<string, unknown>;
                  if (affinityKey) {
                    applyCliProxySessionAffinity(payloadObj, effectiveModel.api, affinityKey);
                  }
                  if (shouldDefaultCliProxyResponsesStrictFalse(effectiveModel)) {
                    applyCliProxyResponsesToolStrictDefault(payloadObj);
                  }
                }
                return outerResult;
              };
              // A sync hook is answered in the same tick: some callers read the payload without awaiting.
              const outerResult = originalOnPayload?.(payload, currentModel);
              return outerResult instanceof Promise ? outerResult.then(finish) : finish(outerResult);
            },
          }
        : {}),
    };

    return baseStreamFn(model, context, nextOptions);
  };
}
