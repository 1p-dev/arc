import {
  MODEL_APIS,
  type ModelApi,
  type ModelDefinitionConfig,
  type ModelsJsonProviderConfig,
} from "../config/types.models.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  enrichOllamaModelsWithContext,
  OLLAMA_DEFAULT_CONTEXT_WINDOW,
  OLLAMA_DEFAULT_COST,
  OLLAMA_DEFAULT_MAX_TOKENS,
  isReasoningModelHeuristic,
  resolveOllamaApiBase,
  type OllamaTagsResponse,
} from "./ollama-models.js";
import type { DiscoveredRouterModelRaw, RouterModelBilling } from "./providers/router-provider.types.js";
import {
  SELF_HOSTED_DEFAULT_CONTEXT_WINDOW,
  SELF_HOSTED_DEFAULT_COST,
  SELF_HOSTED_DEFAULT_MAX_TOKENS,
} from "./self-hosted-provider-defaults.js";
import { SGLANG_DEFAULT_BASE_URL, SGLANG_PROVIDER_LABEL } from "./sglang-defaults.js";
import { VLLM_DEFAULT_BASE_URL, VLLM_PROVIDER_LABEL } from "./vllm-defaults.js";
export {
  buildHuggingfaceProvider,
  buildKilocodeProviderWithDiscovery,
  buildVeniceProvider,
  buildVercelAiGatewayProvider,
} from "../plugin-sdk/provider-catalog.js";

export { resolveOllamaApiBase } from "./ollama-models.js";

/** A provider as models.json carries it, registration marker included. */
type ProviderConfig = ModelsJsonProviderConfig;

const log = createSubsystemLogger("agents/model-providers");

const OLLAMA_SHOW_CONCURRENCY = 8;
const OLLAMA_SHOW_MAX_MODELS = 200;

type OpenAICompatModelsResponse = {
  data?: Array<Record<string, unknown>>;
};

function positiveFiniteNumber(...candidates: unknown[]): number | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) {
      return Math.floor(candidate);
    }
  }
  return undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseFiniteNonNegative(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return value;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return undefined;
}

function parseReportedInputModalities(raw: Record<string, unknown>): Array<"text" | "image"> | undefined {
  const modalities = new Set<"text" | "image">();
  const addList = (list: unknown) => {
    if (!Array.isArray(list)) {
      return;
    }
    for (const item of list) {
      if (typeof item !== "string") {
        continue;
      }
      const lower = item.trim().toLowerCase();
      if (lower === "text") {
        modalities.add("text");
      } else if (lower === "image" || lower === "vision") {
        modalities.add("image");
      }
    }
  };
  addList(raw.input);
  addList(raw.modalities);
  if (raw.architecture && typeof raw.architecture === "object" && !Array.isArray(raw.architecture)) {
    addList((raw.architecture as Record<string, unknown>).input_modalities);
  }
  const caps =
    raw.capabilities && typeof raw.capabilities === "object" && !Array.isArray(raw.capabilities)
      ? (raw.capabilities as Record<string, unknown>)
      : undefined;
  if (raw.vision === true || caps?.vision === true || caps?.image === true) {
    modalities.add("text");
    modalities.add("image");
  }
  return modalities.size > 0 ? [...modalities] : undefined;
}

function parseReportedCost(raw: Record<string, unknown>): ModelDefinitionConfig["cost"] | undefined {
  if (raw.cost && typeof raw.cost === "object" && !Array.isArray(raw.cost)) {
    const c = raw.cost as Record<string, unknown>;
    const input = parseFiniteNonNegative(c.input);
    const output = parseFiniteNonNegative(c.output);
    const cacheRead = parseFiniteNonNegative(c.cacheRead ?? c.cache_read) ?? 0;
    const cacheWrite = parseFiniteNonNegative(c.cacheWrite ?? c.cache_write) ?? 0;
    if (input !== undefined && output !== undefined) {
      return { input, output, cacheRead, cacheWrite };
    }
  }
  if (raw.pricing && typeof raw.pricing === "object" && !Array.isArray(raw.pricing)) {
    const p = raw.pricing as Record<string, unknown>;
    const prompt = parseFiniteNonNegative(p.prompt);
    const completion = parseFiniteNonNegative(p.completion);
    if (prompt !== undefined && completion !== undefined) {
      const cacheRead = parseFiniteNonNegative(p.input_cache_read) ?? 0;
      const cacheWrite = parseFiniteNonNegative(p.input_cache_write) ?? 0;
      return {
        input: prompt * 1_000_000,
        output: completion * 1_000_000,
        cacheRead: cacheRead * 1_000_000,
        cacheWrite: cacheWrite * 1_000_000,
      };
    }
  }
  return undefined;
}

function parseReportedBilling(raw: Record<string, unknown>): RouterModelBilling | undefined {
  if (!raw.billing || typeof raw.billing !== "object" || Array.isArray(raw.billing)) {
    return undefined;
  }
  const b = raw.billing as Record<string, unknown>;
  const mode = b.mode;
  if (mode !== "plan" && mode !== "per-token" && mode !== "free" && mode !== "included") {
    return undefined;
  }
  const label = nonEmptyString(b.label);
  return { mode, ...(label ? { label } : {}) };
}

/**
 * Parses one entry from an OpenAI-compatible `/models` response, preserving
 * only metadata the endpoint actually reported (never inventing context windows,
 * grades, prices, or billing).
 */
export function parseOpenAICompatModelEntry(entry: unknown): DiscoveredRouterModelRaw | undefined {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return undefined;
  }
  const raw = entry as Record<string, unknown>;
  const id = nonEmptyString(raw.id);
  if (!id) {
    return undefined;
  }
  const displayName = nonEmptyString(raw.display_name);
  const name = nonEmptyString(raw.name);
  const ownedBy = nonEmptyString(raw.owned_by);
  const apiRaw = nonEmptyString(raw.api);
  const api = apiRaw && MODEL_APIS.includes(apiRaw as ModelApi) ? (apiRaw as ModelApi) : undefined;
  const contextWindow = positiveFiniteNumber(
    raw.context_window,
    raw.context_length,
    raw.max_context_length,
    raw.max_model_len,
    raw.input_token_limit,
  );
  const outputLimit = positiveFiniteNumber(
    raw.max_tokens,
    raw.max_output_tokens,
    raw.output_token_limit,
    raw.max_completion_tokens,
  );
  const input = parseReportedInputModalities(raw);
  const caps =
    raw.capabilities && typeof raw.capabilities === "object" && !Array.isArray(raw.capabilities)
      ? (raw.capabilities as Record<string, unknown>)
      : undefined;
  const reasoning =
    typeof raw.reasoning === "boolean"
      ? raw.reasoning
      : typeof raw.supports_reasoning === "boolean"
        ? raw.supports_reasoning
        : typeof caps?.reasoning === "boolean"
          ? caps.reasoning
          : undefined;
  const cost = parseReportedCost(raw);
  const billing = parseReportedBilling(raw);
  return {
    id,
    ...(displayName ? { displayName } : {}),
    ...(name ? { name } : {}),
    ...(ownedBy ? { ownedBy } : {}),
    ...(api ? { api } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(outputLimit !== undefined ? { maxTokens: outputLimit } : {}), // secret-scan-ok: model output token limit field
    ...(input ? { input } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(cost ? { cost } : {}),
    ...(billing ? { billing } : {}),
    raw,
  };
}

/**
 * Converts a parsed raw `/models` entry into a `ModelDefinitionConfig`, stamping
 * explicit `*Known: false` / `costUnknown: true` flags whenever a fallback
 * placeholder was used so pickers and routing never treat invented placeholders
 * as real context windows or $0.00 prices.
 */
export function discoveredModelFromRaw(
  raw: DiscoveredRouterModelRaw,
  defaults?: { contextWindow?: number; maxTokens?: number },
): ModelDefinitionConfig {
  const contextWindowKnown = raw.contextWindow !== undefined || defaults?.contextWindow !== undefined;
  const maxTokensKnown = raw.maxTokens !== undefined || defaults?.maxTokens !== undefined;
  const costKnown = raw.cost !== undefined;
  return {
    id: raw.id,
    name: raw.displayName ?? raw.name ?? raw.id,
    ...(raw.api ? { api: raw.api } : {}),
    reasoning: raw.reasoning ?? isReasoningModelHeuristic(raw.id),
    input: raw.input ?? ["text"],
    cost: raw.cost ?? SELF_HOSTED_DEFAULT_COST,
    contextWindow: raw.contextWindow ?? defaults?.contextWindow ?? SELF_HOSTED_DEFAULT_CONTEXT_WINDOW,
    maxTokens: raw.maxTokens ?? defaults?.maxTokens ?? SELF_HOSTED_DEFAULT_MAX_TOKENS, // secret-scan-ok: model output token limit field
    ...(!contextWindowKnown ? { contextWindowKnown: false } : {}),
    ...(!maxTokensKnown ? { maxTokensKnown: false } : {}),
    ...(!costKnown ? { costUnknown: true } : {}),
  };
}

/**
 * Why a discovery attempt produced nothing. Discovery is fail-open -- it always
 * answers `[]` -- so the empty array alone cannot tell a caller whether the
 * endpoint refused the credential, answered an error, or is simply empty. A
 * caller that reschedules itself needs that difference: a refused key does not
 * fix itself on the next tick, and re-asking an external vendor every half
 * minute is an unauthenticated retry loop pointed at someone else's service
 * (shakedown F4, `moonshot-kimi-api` 401 every 30-40 s for a whole run).
 *
 * `auth` is a 401/403; `http` is any other refused status; `error` is a thrown
 * fetch (timeout, DNS, connection refused).
 */
export type ProviderDiscoveryFailure = {
  kind: "auth" | "http" | "error";
  /** HTTP status, when the endpoint answered one. */
  status?: number;
  /** Short, already-safe text for a log line or a notice. Never a credential. */
  detail: string;
};

/** Called at most once per discovery attempt, and never on success. */
export type ProviderDiscoveryFailureReporter = (failure: ProviderDiscoveryFailure) => void;

function httpDiscoveryFailure(status: number): ProviderDiscoveryFailure {
  return {
    kind: status === 401 || status === 403 ? "auth" : "http",
    status,
    detail: `HTTP ${status}`,
  };
}

export async function discoverOllamaModels(
  baseUrl?: string,
  opts?: { quiet?: boolean; onFailure?: ProviderDiscoveryFailureReporter },
): Promise<ModelDefinitionConfig[]> {
  if (process.env.VITEST || process.env.NODE_ENV === "test") {
    return [];
  }
  try {
    const apiBase = resolveOllamaApiBase(baseUrl);
    const response = await fetch(`${apiBase}/api/tags`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      opts?.onFailure?.(httpDiscoveryFailure(response.status));
      if (!opts?.quiet) {
        log.warn(`Failed to discover Ollama models: ${response.status}`);
      }
      return [];
    }
    const data = (await response.json()) as OllamaTagsResponse;
    if (!data.models || data.models.length === 0) {
      log.debug("No Ollama models found on local instance");
      return [];
    }
    const modelsToInspect = data.models.slice(0, OLLAMA_SHOW_MAX_MODELS);
    if (modelsToInspect.length < data.models.length && !opts?.quiet) {
      log.warn(
        `Capping Ollama /api/show inspection to ${OLLAMA_SHOW_MAX_MODELS} models (received ${data.models.length})`,
      );
    }
    const discovered = await enrichOllamaModelsWithContext(apiBase, modelsToInspect, {
      concurrency: OLLAMA_SHOW_CONCURRENCY,
    });
    return discovered.map((model) => ({
      id: model.name,
      name: model.name,
      reasoning: isReasoningModelHeuristic(model.name),
      input: ["text"],
      cost: OLLAMA_DEFAULT_COST,
      contextWindow: model.contextWindow ?? OLLAMA_DEFAULT_CONTEXT_WINDOW,
      maxTokens: OLLAMA_DEFAULT_MAX_TOKENS,
    }));
  } catch (error) {
    opts?.onFailure?.({ kind: "error", detail: String(error) });
    if (!opts?.quiet) {
      log.warn(`Failed to discover Ollama models: ${String(error)}`);
    }
    return [];
  }
}

export async function discoverOpenAICompatibleLocalModels(params: {
  baseUrl: string;
  apiKey?: string;
  label: string;
  contextWindow?: number;
  maxTokens?: number;
  /** Told why this attempt produced nothing, so a scheduling caller can back
   *  off instead of re-asking on its own fixed cadence. Never called on
   *  success, and never called for an endpoint that answers an empty list. */
  onFailure?: ProviderDiscoveryFailureReporter;
  /** Receives the parsed raw `/models` entries before fallback defaults are stamped. */
  onRawModels?: (rawModels: DiscoveredRouterModelRaw[]) => void;
  /** Optional Fetch redirect mode (set `"error"` for fixed-origin providers). */
  redirect?: RequestRedirect;
}): Promise<ModelDefinitionConfig[]> {
  if (process.env.VITEST || process.env.NODE_ENV === "test") {
    return [];
  }

  const trimmedBaseUrl = params.baseUrl.trim().replace(/\/+$/, "");
  const url = `${trimmedBaseUrl}/models`;

  try {
    const trimmedApiKey = params.apiKey?.trim();
    const response = await fetch(url, {
      headers: trimmedApiKey ? { Authorization: `Bearer ${trimmedApiKey}` } : undefined,
      ...(params.redirect ? { redirect: params.redirect } : {}),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      params.onFailure?.(httpDiscoveryFailure(response.status));
      log.warn(`Failed to discover ${params.label} models: ${response.status}`);
      return [];
    }
    const data = (await response.json()) as OpenAICompatModelsResponse;
    const models = data.data ?? [];
    if (models.length === 0) {
      log.warn(`No ${params.label} models found on local instance`);
      return [];
    }

    const rawModels = models
      .map((entry) => parseOpenAICompatModelEntry(entry))
      .filter((entry): entry is DiscoveredRouterModelRaw => entry !== undefined);
    params.onRawModels?.(rawModels);
    return rawModels.map((entry) =>
      discoveredModelFromRaw(entry, {
        contextWindow: params.contextWindow,
        maxTokens: params.maxTokens, // secret-scan-ok: model output token limit field
      }),
    );
  } catch (error) {
    params.onFailure?.({ kind: "error", detail: String(error) });
    log.warn(`Failed to discover ${params.label} models: ${String(error)}`);
    return [];
  }
}

export async function buildOllamaProvider(
  configuredBaseUrl?: string,
  opts?: { quiet?: boolean },
): Promise<ProviderConfig> {
  const models = await discoverOllamaModels(configuredBaseUrl, opts);
  return {
    baseUrl: resolveOllamaApiBase(configuredBaseUrl),
    api: "ollama",
    models,
  };
}

export async function buildVllmProvider(params?: { baseUrl?: string; apiKey?: string }): Promise<ProviderConfig> {
  const baseUrl = (params?.baseUrl?.trim() || VLLM_DEFAULT_BASE_URL).replace(/\/+$/, "");
  const models = await discoverOpenAICompatibleLocalModels({
    baseUrl,
    apiKey: params?.apiKey,
    label: VLLM_PROVIDER_LABEL,
  });
  return {
    baseUrl,
    api: "openai-completions",
    models,
  };
}

export async function buildSglangProvider(params?: { baseUrl?: string; apiKey?: string }): Promise<ProviderConfig> {
  const baseUrl = (params?.baseUrl?.trim() || SGLANG_DEFAULT_BASE_URL).replace(/\/+$/, "");
  const models = await discoverOpenAICompatibleLocalModels({
    baseUrl,
    apiKey: params?.apiKey,
    label: SGLANG_PROVIDER_LABEL,
  });
  return {
    baseUrl,
    api: "openai-completions",
    models,
  };
}
