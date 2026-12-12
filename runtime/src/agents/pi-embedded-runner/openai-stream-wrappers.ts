import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  clampEffortLevel,
  curatedEffortSpec,
  isCuratedModel,
  isCuratedProvider,
  type EffortLevel,
} from "../../catalog/curated-models.js";
import { streamSimple } from "../pi-api-registry.js";
import { resolveProviderAttributionHeaders } from "../provider-attribution.js";
import { log } from "./logger.js";
import { streamWithPayloadPatch } from "./stream-payload-utils.js";

type OpenAIServiceTier = "auto" | "default" | "flex" | "priority";

const OPENAI_RESPONSES_APIS = new Set(["openai-responses"]);
const OPENAI_RESPONSES_PROVIDERS = new Set(["openai", "azure-openai", "azure-openai-responses"]);
const OPENAI_STRICT_TOOL_PROVIDERS = new Set(["openai", "openai-codex", "azure-openai", "azure-openai-responses"]);

function isDirectOpenAIBaseUrl(baseUrl: unknown): boolean {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) {
    return false;
  }

  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === "api.openai.com" || host === "chatgpt.com" || host.endsWith(".openai.azure.com");
  } catch {
    const normalized = baseUrl.toLowerCase();
    return (
      normalized.includes("api.openai.com") ||
      normalized.includes("chatgpt.com") ||
      normalized.includes(".openai.azure.com")
    );
  }
}

export function isOpenAIPublicApiBaseUrl(baseUrl: unknown): boolean {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) {
    return false;
  }

  try {
    return new URL(baseUrl).hostname.toLowerCase() === "api.openai.com";
  } catch {
    return baseUrl.toLowerCase().includes("api.openai.com");
  }
}

function isOpenAICodexBaseUrl(baseUrl: unknown): boolean {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) {
    return false;
  }

  try {
    return new URL(baseUrl).hostname.toLowerCase() === "chatgpt.com";
  } catch {
    return baseUrl.toLowerCase().includes("chatgpt.com");
  }
}

function shouldApplyOpenAIAttributionHeaders(model: {
  api?: unknown;
  provider?: unknown;
  baseUrl?: unknown;
}): "openai" | "openai-codex" | undefined {
  if (
    model.provider === "openai" &&
    (model.api === "openai-completions" || model.api === "openai-responses") &&
    isOpenAIPublicApiBaseUrl(model.baseUrl)
  ) {
    return "openai";
  }
  if (
    model.provider === "openai-codex" &&
    (model.api === "openai-codex-responses" || model.api === "openai-responses") &&
    isOpenAICodexBaseUrl(model.baseUrl)
  ) {
    return "openai-codex";
  }
  return undefined;
}

// Gate for OpenAI server-side state storage AND, by extension, server-side
// auto-compaction (see shouldEnableOpenAIResponsesServerCompaction below).
// Returns true ONLY for direct OpenAI Responses API on api.openai.com -- the
// literal-set checks below deliberately exclude openai-codex (chatgpt.com
// backend), Azure non-direct hosts, and anything routed via OpenRouter or a
// proxy. For sessions that fail this gate we do NOT pass `store: true` and
// do NOT pass the `context_management` compaction parameter; those sessions
// fall back to the embedded-Pi runner's REACTIVE overflow recovery in
// run.ts:1075-1119 (catches `context_window_exceeded`, runs an in-attempt
// compact, retries up to 3 times). That fallback fires effectively at ~100%
// of the provider's enforced window -- much later than the 70% server-side
// trigger -- so a gauge reading on a non-OpenAI-direct session means
// something different than on a direct-OpenAI one.
function compatDisablesStore(compat: unknown): boolean {
  return !!compat && typeof compat === "object" && (compat as { supportsStore?: unknown }).supportsStore === false;
}

function shouldForceResponsesStore(model: {
  api?: unknown;
  provider?: unknown;
  baseUrl?: unknown;
  compat?: unknown;
}): boolean {
  if (compatDisablesStore(model.compat)) {
    return false;
  }
  if (typeof model.api !== "string" || typeof model.provider !== "string") {
    return false;
  }
  if (!OPENAI_RESPONSES_APIS.has(model.api)) {
    return false;
  }
  if (!OPENAI_RESPONSES_PROVIDERS.has(model.provider)) {
    return false;
  }
  return isDirectOpenAIBaseUrl(model.baseUrl);
}

function parsePositiveInteger(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  if (typeof value === "string") {
    const parsed = Number.parseInt(value, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return undefined;
}

// Token threshold we hand OpenAI's Responses API as `compact_threshold` on
// the `context_management: [{type: "compaction"}]` payload. OpenAI's server
// runs an inline compaction pass when the rendered prompt crosses this and
// emits a compaction output item in the same stream
// (https://developers.openai.com/api/docs/guides/compaction). Default is
// 70% of catalog window -- 700k on a 1M model, 280k on 400k, 168k on 240k.
// 70% is aggressive on huge windows; operators can override per-call via
// `extraParams.responsesCompactThreshold`. 80k fallback for catalog-less
// models matches OpenAI's documented minimum guidance.
// Hard floor of 1000 mirrors OpenAI's API contract (compact_threshold must
// be >= 1000).
function resolveOpenAIResponsesCompactThreshold(model: { contextWindow?: unknown }): number {
  const contextWindow = parsePositiveInteger(model.contextWindow);
  if (contextWindow) {
    return Math.max(1_000, Math.floor(contextWindow * 0.7));
  }
  return 80_000;
}

export function shouldEnableOpenAIResponsesServerCompaction(
  model: {
    api?: unknown;
    provider?: unknown;
    baseUrl?: unknown;
    compat?: unknown;
  },
  extraParams: Record<string, unknown> | undefined,
): boolean {
  const configured = extraParams?.responsesServerCompaction;
  if (configured === false) {
    return false;
  }
  if (!shouldForceResponsesStore(model)) {
    return false;
  }
  if (configured === true) {
    return true;
  }
  return false;
}

function shouldStripResponsesStore(model: { api?: unknown; compat?: unknown }, forceStore: boolean): boolean {
  if (forceStore) {
    return false;
  }
  if (typeof model.api !== "string") {
    return false;
  }
  return OPENAI_RESPONSES_APIS.has(model.api) && compatDisablesStore(model.compat);
}

/**
 * xAI's Responses endpoint. It takes `prompt_cache_key`, which routes a
 * request to the server holding its cache exactly as `x-grok-conv-id` does on
 * Chat Completions, and documents no retention field (#867).
 */
function isXaiBaseUrl(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname.toLowerCase() === "api.x.ai";
  } catch {
    return false;
  }
}

type ResponsesPromptCacheStrip = "none" | "retention" | "all";

/**
 * Which prompt-cache fields a Responses request keeps. OpenAI's own endpoints
 * keep both; xAI keeps the key and loses the retention it does not document;
 * any other endpoint loses both, since an OpenAI-compatible host may reject
 * fields it does not know.
 */
function responsesPromptCacheStrip(model: { api?: unknown; baseUrl?: unknown }): ResponsesPromptCacheStrip {
  if (typeof model.api !== "string" || !OPENAI_RESPONSES_APIS.has(model.api)) {
    return "none";
  }
  // Missing baseUrl means pi-ai will use the default OpenAI endpoint, so keep
  // prompt cache fields for that direct path.
  if (typeof model.baseUrl !== "string" || !model.baseUrl.trim()) {
    return "none";
  }
  if (isDirectOpenAIBaseUrl(model.baseUrl)) {
    return "none";
  }
  return isXaiBaseUrl(model.baseUrl) ? "retention" : "all";
}

function applyOpenAIResponsesPayloadOverrides(params: {
  payloadObj: Record<string, unknown>;
  forceStore: boolean;
  stripStore: boolean;
  stripPromptCache: ResponsesPromptCacheStrip;
  useServerCompaction: boolean;
  compactThreshold: number;
}): void {
  if (params.forceStore) {
    params.payloadObj.store = true;
  }
  if (params.stripStore) {
    delete params.payloadObj.store;
  }
  if (params.stripPromptCache === "all") {
    delete params.payloadObj.prompt_cache_key;
  }
  if (params.stripPromptCache !== "none") {
    delete params.payloadObj.prompt_cache_retention;
  }
  if (params.useServerCompaction && params.payloadObj.context_management === undefined) {
    params.payloadObj.context_management = [
      {
        type: "compaction",
        compact_threshold: params.compactThreshold,
      },
    ];
  }
}

function normalizeOpenAIServiceTier(value: unknown): OpenAIServiceTier | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === "auto" || normalized === "default" || normalized === "flex" || normalized === "priority") {
    return normalized;
  }
  return undefined;
}

export function resolveOpenAIServiceTier(
  extraParams: Record<string, unknown> | undefined,
): OpenAIServiceTier | undefined {
  const raw = extraParams?.serviceTier ?? extraParams?.service_tier;
  const normalized = normalizeOpenAIServiceTier(raw);
  if (raw !== undefined && normalized === undefined) {
    const rawSummary = typeof raw === "string" ? raw : typeof raw;
    log.warn(`ignoring invalid OpenAI service tier param: ${rawSummary}`);
  }
  return normalized;
}

export function createOpenAIResponsesContextManagementWrapper(
  baseStreamFn: StreamFn | undefined,
  extraParams: Record<string, unknown> | undefined,
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    const forceStore = shouldForceResponsesStore(model);
    const useServerCompaction = shouldEnableOpenAIResponsesServerCompaction(model, extraParams);
    const stripStore = shouldStripResponsesStore(model, forceStore);
    const stripPromptCache = responsesPromptCacheStrip(model);
    const defaultStrictFalse = shouldApplyOpenAIResponsesStrictDefault(model);
    if (!forceStore && !useServerCompaction && !stripStore && stripPromptCache === "none" && !defaultStrictFalse) {
      return underlying(model, context, options);
    }

    const compactThreshold =
      parsePositiveInteger(extraParams?.responsesCompactThreshold) ?? resolveOpenAIResponsesCompactThreshold(model);
    const originalOnPayload = options?.onPayload;
    return underlying(model, context, {
      ...options,
      onPayload: (payload) => {
        if (payload && typeof payload === "object") {
          const payloadObj = payload as Record<string, unknown>;
          applyOpenAIResponsesPayloadOverrides({
            payloadObj,
            forceStore,
            stripStore,
            stripPromptCache,
            useServerCompaction,
            compactThreshold,
          });
          if (defaultStrictFalse) {
            applyOpenAIResponsesFunctionToolsStrictDefault(payloadObj);
          }
        }
        return originalOnPayload?.(payload, model);
      },
    });
  };
}

export function createOpenAIServiceTierWrapper(
  baseStreamFn: StreamFn | undefined,
  serviceTier: OpenAIServiceTier,
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    if (model.api !== "openai-responses" || model.provider !== "openai" || !isOpenAIPublicApiBaseUrl(model.baseUrl)) {
      return underlying(model, context, options);
    }
    return streamWithPayloadPatch(underlying, model, context, options, (payloadObj) => {
      if (payloadObj.service_tier === undefined) {
        payloadObj.service_tier = serviceTier;
      }
    });
  };
}

export function createCodexDefaultTransportWrapper(baseStreamFn: StreamFn | undefined): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) =>
    underlying(model, context, {
      ...options,
      transport: options?.transport ?? "auto",
    });
}

export function createOpenAIDefaultTransportWrapper(baseStreamFn: StreamFn | undefined): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) =>
    underlying(model, context, {
      ...options,
      transport: options?.transport ?? "auto",
    });
}

export function createOpenAIAttributionHeadersWrapper(baseStreamFn: StreamFn | undefined): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    const attributionProvider = shouldApplyOpenAIAttributionHeaders(model);
    if (!attributionProvider) {
      return underlying(model, context, options);
    }
    return underlying(model, context, {
      ...options,
      headers: {
        ...options?.headers,
        ...resolveProviderAttributionHeaders(attributionProvider),
      },
    });
  };
}

/**
 * Send the OpenAI-Codex reasoning effort per the catalogue effort spec for the
 * levels pi-agent-core cannot express. Its ThinkingLevel ceilings at "xhigh"
 * (mapThinkingLevel squashes max down to it). For a requested max, this wrapper
 * rewrites the outgoing `reasoning.effort` from the original platform level,
 * clamped to the model's curated ladder, so supported models receive max.
 * Every other level keeps pi-ai's own translation untouched.
 */
export function createOpenAICodexEffortWrapper(
  baseStreamFn: StreamFn | undefined,
  thinkingLevel: string | undefined,
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    if (model.provider !== "openai-codex" || thinkingLevel !== "max") {
      return underlying(model, context, options);
    }
    const spec = curatedEffortSpec("openai-codex", model.id ?? "");
    if (!spec) {
      // Uncurated codex model: pi-core already clamped to xhigh; leave it.
      return underlying(model, context, options);
    }
    const level = clampEffortLevel(thinkingLevel as EffortLevel, spec);
    return streamWithPayloadPatch(underlying, model, context, options, (payloadObj) => {
      const existing = payloadObj.reasoning;
      if (existing && typeof existing === "object" && !Array.isArray(existing)) {
        (existing as Record<string, unknown>).effort = level;
      } else {
        payloadObj.reasoning = { effort: level };
      }
    });
  };
}

/**
 * Minimal placeholder sent in top-level `instructions` on `openai-codex-responses`.
 * ChatGPT's Codex backend refuses calls whose `instructions` field is missing or empty,
 * so the field stays present as this fixed stub while the real system prompt rides in
 * `input[0]` as a `developer` message.
 */
export const OPENAI_CODEX_STUB_INSTRUCTIONS = "You are a helpful assistant.";

function isMatchingDeveloperMessage(item: unknown, text: string): boolean {
  if (!item || typeof item !== "object") {
    return false;
  }
  const record = item as { role?: unknown; content?: unknown };
  if (record.role !== "developer") {
    return false;
  }
  if (typeof record.content === "string") {
    return record.content === text;
  }
  if (!Array.isArray(record.content) || record.content.length !== 1) {
    return false;
  }
  const block = record.content[0] as { type?: unknown; text?: unknown } | undefined;
  return block?.type === "input_text" && block.text === text;
}

/**
 * Move the standing system prompt out of top-level `instructions` and into
 * `input[0]` as a `developer` message on `openai-codex-responses`.
 *
 * OpenAI's GPT-6.2 Responses pipeline evaluates top-level `instructions` after
 * `input`, so any growth in `input` shifts the entire system prompt past the
 * cached prefix and re-bills it uncached on every call (2026-11-29 live check
 * on `openai-codex/gpt-6.2-sol`: 0% hit with `instructions`, 97.2% hit with a
 * leading `developer` message). Because `onPayload` runs before pi-ai's
 * WebSocket continuation snapshots `fullBody`, both SSE and WebSocket delta
 * paths keep a matching prefix.
 */
export function createOpenAICodexDeveloperInstructionsWrapper(baseStreamFn: StreamFn | undefined): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    if (model.api !== "openai-codex-responses") {
      return underlying(model, context, options);
    }
    return streamWithPayloadPatch(underlying, model, context, options, (payloadObj) => {
      if (shouldApplyOpenAIResponsesStrictDefault(model)) {
        applyOpenAIResponsesFunctionToolsStrictDefault(payloadObj);
      }
      const instructions = payloadObj.instructions;
      if (typeof instructions !== "string" || !instructions.trim() || instructions === OPENAI_CODEX_STUB_INSTRUCTIONS) {
        return;
      }
      if (!Array.isArray(payloadObj.input)) {
        return;
      }
      if (!isMatchingDeveloperMessage(payloadObj.input[0], instructions)) {
        payloadObj.input = [
          {
            role: "developer",
            content: [{ type: "input_text", text: instructions }],
          },
          ...payloadObj.input,
        ];
      }
      payloadObj.instructions = OPENAI_CODEX_STUB_INSTRUCTIONS;
    });
  };
}

function isCuratedOpenAIResponsesModelId(modelId: unknown): boolean {
  if (typeof modelId !== "string") {
    return false;
  }
  const trimmed = modelId.trim();
  if (!trimmed) {
    return false;
  }
  if (isCuratedModel("openai", trimmed) || isCuratedModel("openai-codex", trimmed)) {
    return true;
  }
  const slash = trimmed.indexOf("/");
  if (slash > 0 && slash < trimmed.length - 1) {
    const bare = trimmed.slice(slash + 1);
    return isCuratedModel("openai", bare) || isCuratedModel("openai-codex", bare);
  }
  return false;
}

/**
 * Whether an outgoing Responses payload targets an OpenAI-family backend where
 * an omitted or `null` `strict` field on function tools defaults to server-side
 * strict mode (T-1212). Non-OpenAI `openai-responses` hosts (such as xAI or
 * Perplexity) stay untouched unless their row opts in via
 * `compat.supportsStrictMode: true`.
 */
export function shouldApplyOpenAIResponsesStrictDefault(model: {
  api?: unknown;
  provider?: unknown;
  id?: unknown;
  baseUrl?: unknown;
  compat?: unknown;
}): boolean {
  const compat =
    model.compat && typeof model.compat === "object" ? (model.compat as { supportsStrictMode?: unknown }) : undefined;
  if (compat?.supportsStrictMode === false) {
    return false;
  }
  if (model.api === "openai-codex-responses") {
    return true;
  }
  if (model.api !== "openai-responses") {
    return false;
  }
  if (compat?.supportsStrictMode === true) {
    return true;
  }
  if (typeof model.provider === "string" && OPENAI_STRICT_TOOL_PROVIDERS.has(model.provider.toLowerCase())) {
    return true;
  }
  if (isDirectOpenAIBaseUrl(model.baseUrl)) {
    return true;
  }
  if (
    typeof model.provider === "string" &&
    !isCuratedProvider(model.provider) &&
    isCuratedOpenAIResponsesModelId(model.id)
  ) {
    return true;
  }
  return false;
}

function normalizeResponsesFunctionToolStrictList(tools: unknown): void {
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

/**
 * Ensure every non-strict function tool in an OpenAI Responses / Codex Responses
 * payload carries an explicit `strict: false` (covering both top-level `tools`
 * and mid-session deferred `tool_search_output.tools` items). Explicit
 * `strict: true` (JSON-schema constrained sampling) and non-function tools are
 * left untouched.
 */
export function applyOpenAIResponsesFunctionToolsStrictDefault(payloadObj: Record<string, unknown>): void {
  normalizeResponsesFunctionToolStrictList(payloadObj.tools);
  if (!Array.isArray(payloadObj.input)) {
    return;
  }
  for (const item of payloadObj.input) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const record = item as Record<string, unknown>;
    if (record.type === "tool_search_output") {
      normalizeResponsesFunctionToolStrictList(record.tools);
    }
  }
}

/**
 * Wire-level safety net for OpenAI Responses and Codex Responses payloads:
 * converts omitted or `null` `strict` fields on function tools to explicit
 * `strict: false` so OpenAI's server never applies its Responses default
 * (`strict: true`) and rewrites optional tool parameters as required (T-1212).
 */
export function createOpenAIResponsesToolStrictDefaultWrapper(baseStreamFn: StreamFn | undefined): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    if (!shouldApplyOpenAIResponsesStrictDefault(model)) {
      return underlying(model, context, options);
    }
    return streamWithPayloadPatch(underlying, model, context, options, (payloadObj) => {
      applyOpenAIResponsesFunctionToolsStrictDefault(payloadObj);
    });
  };
}
