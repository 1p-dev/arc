// Lazy-load pi-coding-agent model metadata so we can infer context windows when
// the agent reports a model id. This includes custom models.json entries.

import path from "node:path";
import { CLI_COMMAND_NAME, PLAYER_ONE_CLI_LAUNCHER } from "../canon/cli-launcher.js";
import {
  curatedCanonicalContextWindowMatch,
  curatedContextWindow,
  isCuratedProvider,
} from "../catalog/curated-models.js";
import { loadConfig } from "../config/config.js";
import type { PlayerOneConfig } from "../config/config.js";
import { computeBackoff, type BackoffPolicy } from "../infra/backoff.js";
import { consumeRootOptionToken, FLAG_TERMINATOR } from "../infra/cli-root-options.js";
import { resolvePlayerOneCodingAgentDir } from "./agent-paths.js";
import { contextWindowCacheKey, lookupCachedContextTokens, MODEL_CONTEXT_TOKEN_CACHE } from "./context-cache.js";
import { normalizeProviderId } from "./model-selection.js";
import { getDiscoveredModelMetadata } from "./providers/discovered-model-metadata.js";

type ModelEntry = { id: string; provider?: string; contextWindow?: number; contextWindowKnown?: boolean };
type ModelRegistryLike = {
  getAvailable?: () => ModelEntry[];
  getAll: () => ModelEntry[];
};
type ConfigModelEntry = { id?: string; contextWindow?: number; contextWindowKnown?: boolean };
type ProviderConfigEntry = { models?: ConfigModelEntry[] };
type ModelsConfig = { providers?: Record<string, ProviderConfigEntry | undefined> };

const CONFIG_LOAD_RETRY_POLICY: BackoffPolicy = {
  initialMs: 1_000,
  maxMs: 60_000,
  factor: 2,
  jitter: 0,
};

/** Each discovered model's window, under its provider (#589); a row with no provider under its id alone. */
export function applyDiscoveredContextWindows(params: { cache: Map<string, number>; models: ModelEntry[] }) {
  for (const model of params.models) {
    if (!model?.id) {
      continue;
    }
    const provider = model.provider?.trim();
    // Never cache a fabricated discovery placeholder as a known window.
    if (
      model.contextWindowKnown === false ||
      (provider && getDiscoveredModelMetadata(provider, model.id)?.contextWindowKnown === false)
    ) {
      continue;
    }
    const contextWindow = typeof model.contextWindow === "number" ? Math.trunc(model.contextWindow) : undefined;
    if (!contextWindow || contextWindow <= 0) {
      continue;
    }
    const key = provider ? contextWindowCacheKey(provider, model.id) : model.id;
    const existing = params.cache.get(key);
    // The same key twice (a provider listing one id twice): keep the smaller
    // window. This cache feeds runtime paths (flush thresholds, the persisted
    // session window) as well as display, and an overestimate delays compaction
    // into an overflow.
    if (existing === undefined || contextWindow < existing) {
      params.cache.set(key, contextWindow);
    }
  }
}

export function applyConfiguredContextWindows(params: {
  cache: Map<string, number>;
  modelsConfig: ModelsConfig | undefined;
}) {
  const providers = params.modelsConfig?.providers;
  if (!providers || typeof providers !== "object") {
    return;
  }
  for (const [providerId, provider] of Object.entries(providers)) {
    if (!Array.isArray(provider?.models) || !providerId.trim()) {
      continue;
    }
    for (const model of provider.models) {
      if (model?.contextWindowKnown === false) {
        continue;
      }
      const modelId = typeof model?.id === "string" ? model.id : undefined;
      const contextWindow = typeof model?.contextWindow === "number" ? model.contextWindow : undefined;
      if (!modelId || !contextWindow || contextWindow <= 0) {
        continue;
      }
      // Under its provider, so it overrides that provider's discovered window
      // and nobody else's (#589: a bare key let the last provider written win).
      params.cache.set(contextWindowCacheKey(providerId, modelId), contextWindow);
    }
  }
}

let loadPromise: Promise<void> | null = null;
let configuredConfig: PlayerOneConfig | undefined;
let configLoadFailures = 0;
let nextConfigLoadAttemptAtMs = 0;
let modelsConfigRuntimePromise: Promise<typeof import("./models-config.runtime.js")> | undefined;

function loadModelsConfigRuntime() {
  modelsConfigRuntimePromise ??= import("./models-config.runtime.js");
  return modelsConfigRuntimePromise;
}

function isLikelyPlayerOneCliProcess(argv: string[] = process.argv): boolean {
  const entryBasename = path
    .basename(argv[1] ?? "")
    .trim()
    .toLowerCase();
  return (
    entryBasename === CLI_COMMAND_NAME ||
    entryBasename === PLAYER_ONE_CLI_LAUNCHER ||
    entryBasename === "entry.js" ||
    entryBasename === "entry.mjs"
  );
}

function getCommandPathFromArgv(argv: string[]): string[] {
  const args = argv.slice(2);
  const tokens: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg || arg === FLAG_TERMINATOR) {
      break;
    }
    const consumed = consumeRootOptionToken(args, i);
    if (consumed > 0) {
      i += consumed - 1;
      continue;
    }
    if (arg.startsWith("-")) {
      continue;
    }
    tokens.push(arg);
    if (tokens.length >= 2) {
      break;
    }
  }
  return tokens;
}

const SKIP_EAGER_WARMUP_PRIMARY_COMMANDS = new Set([
  "backup",
  "completion",
  "config",
  "directory",
  "doctor",
  "gateway",
  "health",
  "hooks",
  "logs",
  "plugins",
  "secrets",
  "status",
  "update",
  "webhooks",
]);

function shouldEagerWarmContextWindowCache(argv: string[] = process.argv): boolean {
  // Keep this gate tied to the real Player One CLI entrypoints.
  //
  // This module can also land inside shared dist chunks that are imported from
  // plugin-sdk/library surfaces during smoke tests and plugin loading. If we do
  // eager warmup for those generic Node script imports, merely importing the
  // built plugin-sdk can call ensurePlayerOneModelsJson(), which cascades into
  // plugin discovery and breaks dist/source singleton assumptions.
  if (!isLikelyPlayerOneCliProcess(argv)) {
    return false;
  }
  const [primary] = getCommandPathFromArgv(argv);
  return Boolean(primary) && !SKIP_EAGER_WARMUP_PRIMARY_COMMANDS.has(primary);
}

function primeConfiguredContextWindows(): PlayerOneConfig | undefined {
  if (configuredConfig) {
    return configuredConfig;
  }
  if (Date.now() < nextConfigLoadAttemptAtMs) {
    return undefined;
  }
  try {
    const cfg = loadConfig();
    applyConfiguredContextWindows({
      cache: MODEL_CONTEXT_TOKEN_CACHE,
      modelsConfig: cfg.models as ModelsConfig | undefined,
    });
    configuredConfig = cfg;
    configLoadFailures = 0;
    nextConfigLoadAttemptAtMs = 0;
    return cfg;
  } catch {
    configLoadFailures += 1;
    const backoffMs = computeBackoff(CONFIG_LOAD_RETRY_POLICY, configLoadFailures);
    nextConfigLoadAttemptAtMs = Date.now() + backoffMs;
    // If config can't be loaded, leave cache empty and retry after backoff.
    return undefined;
  }
}

function ensureContextWindowCacheLoaded(): Promise<void> {
  if (loadPromise) {
    return loadPromise;
  }

  const cfg = primeConfiguredContextWindows();
  if (!cfg) {
    return Promise.resolve();
  }

  loadPromise = (async () => {
    try {
      await (await loadModelsConfigRuntime()).ensurePlayerOneModelsJson(cfg);
    } catch {
      // Continue with best-effort discovery/overrides.
    }

    try {
      const { discoverAuthStorage, discoverModels } = await import("./pi-model-discovery-runtime.js");
      const agentDir = resolvePlayerOneCodingAgentDir();
      const authStorage = discoverAuthStorage(agentDir);
      // discoverModels is async under pi 0.8x; without the await the cast hid
      // a Promise and the catch silently dropped discovered context windows.
      const modelRegistry = (await discoverModels(authStorage, agentDir)) as unknown as ModelRegistryLike;
      const models =
        typeof modelRegistry.getAvailable === "function" ? modelRegistry.getAvailable() : modelRegistry.getAll();
      applyDiscoveredContextWindows({
        cache: MODEL_CONTEXT_TOKEN_CACHE,
        models,
      });
    } catch {
      // If model discovery fails, continue with config overrides only.
    }

    applyConfiguredContextWindows({
      cache: MODEL_CONTEXT_TOKEN_CACHE,
      modelsConfig: cfg.models as ModelsConfig | undefined,
    });
  })().catch(() => {
    // Keep lookup best-effort.
  });
  return loadPromise;
}

export function resetContextWindowCacheForTest(): void {
  loadPromise = null;
  configuredConfig = undefined;
  configLoadFailures = 0;
  nextConfigLoadAttemptAtMs = 0;
  modelsConfigRuntimePromise = undefined;
  MODEL_CONTEXT_TOKEN_CACHE.clear();
}

/**
 * The cached window for a provider's model, loading the cache on demand. With
 * no provider, a window only when every provider that knows the id agrees on
 * it (`lookupCachedContextTokens`).
 */
export function lookupContextTokens(
  provider: string | undefined,
  modelId: string | undefined,
  options?: { allowAsyncLoad?: boolean },
): number | undefined {
  if (!modelId) {
    return undefined;
  }
  if (options?.allowAsyncLoad === false) {
    // Read-only callers still need synchronous config-backed overrides, but they
    // should not start background model discovery or models.json writes.
    primeConfiguredContextWindows();
  } else {
    // Best-effort: kick off loading on demand, but don't block lookups.
    void ensureContextWindowCacheLoaded();
  }
  return lookupCachedContextTokens(provider, modelId);
}

if (shouldEagerWarmContextWindowCache()) {
  // Keep startup warmth for the real CLI, but avoid import-time side effects
  // when this module is pulled in through library/plugin-sdk surfaces.
  void ensureContextWindowCacheLoaded();
}

function resolveProviderModelRef(params: {
  provider?: string;
  model?: string;
}): { provider: string; model: string } | undefined {
  const modelRaw = params.model?.trim();
  if (!modelRaw) {
    return undefined;
  }
  const providerRaw = params.provider?.trim();
  if (providerRaw) {
    // Keep the exact (lowercased) provider key; callers that need the canonical
    // alias (e.g. cache key construction) apply normalizeProviderId explicitly.
    return { provider: providerRaw.toLowerCase(), model: modelRaw };
  }
  const slash = modelRaw.indexOf("/");
  if (slash <= 0) {
    return undefined;
  }
  const provider = normalizeProviderId(modelRaw.slice(0, slash));
  const model = modelRaw.slice(slash + 1).trim();
  if (!provider || !model) {
    return undefined;
  }
  return { provider, model };
}

// Look up an explicit contextWindow override for a specific provider+model
// directly from config, without going through the shared discovery cache:
// the cache holds one key per canonical provider, so it cannot keep an exact
// config key apart from an alias of it (below).
function resolveConfiguredProviderContextWindow(
  cfg: PlayerOneConfig | undefined,
  provider: string,
  model: string,
): number | undefined {
  const providers = (cfg?.models as ModelsConfig | undefined)?.providers;
  if (!providers) {
    return undefined;
  }

  // Mirror the lookup order in pi-embedded-runner/model.ts: exact key first,
  // then normalized fallback. This prevents alias collisions (e.g. when both
  // "bedrock" and "amazon-bedrock" exist as config keys) from picking the wrong
  // contextWindow based on Object.entries iteration order.
  function findContextWindow(matchProviderId: (id: string) => boolean): number | undefined {
    for (const [providerId, providerConfig] of Object.entries(providers!)) {
      if (!matchProviderId(providerId)) {
        continue;
      }
      if (!Array.isArray(providerConfig?.models)) {
        continue;
      }
      for (const m of providerConfig.models) {
        if (
          m?.contextWindowKnown !== false &&
          typeof m?.id === "string" &&
          m.id === model &&
          typeof m?.contextWindow === "number" &&
          m.contextWindow > 0
        ) {
          return m.contextWindow;
        }
      }
    }
    return undefined;
  }

  // 1. Exact match (case-insensitive, no alias expansion).
  const exactResult = findContextWindow((id) => id.trim().toLowerCase() === provider.toLowerCase());
  if (exactResult !== undefined) {
    return exactResult;
  }

  // 2. Normalized fallback: covers alias keys such as "bedrock" → "amazon-bedrock".
  const normalizedProvider = normalizeProviderId(provider);
  return findContextWindow((id) => normalizeProviderId(id) === normalizedProvider);
}

export function resolveContextTokensForModel(params: {
  cfg?: PlayerOneConfig;
  provider?: string;
  model?: string;
  /**
   * A window already KNOWN for this session -- e.g. one recorded on the
   * session row. It wins outright, because it is a window.
   *
   * It is NOT the place for `agents.defaults.contextTokens`: that setting is a
   * CAP, and passing it here returned it verbatim as though it were the
   * model's window. That is how a 200,000-token haiku session came to record
   * 1,000,000 (#573). Caps go to `contextTokensCap`.
   */
  contextTokensOverride?: number;
  /**
   * An upper BOUND on the window, applied as `min(cap, window)` -- the same
   * reading the runner has always used and the one the setting's own
   * declaration describes. Never a substitute for the window.
   */
  contextTokensCap?: number;
  catalogContextTokens?: number;
  fallbackContextTokens?: number;
  allowAsyncLoad?: boolean;
}): number | undefined {
  const resolved = resolveContextTokensForModelInner(params);
  const cap = params.contextTokensCap;
  return resolved !== undefined && typeof cap === "number" && cap > 0 && cap < resolved ? cap : resolved;
}

function resolveContextTokensForModelInner(params: {
  cfg?: PlayerOneConfig;
  provider?: string;
  model?: string;
  contextTokensOverride?: number;
  contextTokensCap?: number;
  catalogContextTokens?: number;
  fallbackContextTokens?: number;
  allowAsyncLoad?: boolean;
}): number | undefined {
  if (typeof params.contextTokensOverride === "number" && params.contextTokensOverride > 0) {
    return params.contextTokensOverride;
  }

  const ref = resolveProviderModelRef({
    provider: params.provider,
    model: params.model,
  });
  if (ref) {
    // Only do the config direct scan when the caller explicitly passed a
    // provider. When provider is inferred from a slash in the model string
    // (e.g. "<upstream>/<model>" → ref.provider = "<upstream>"), the model ID
    // may belong to a DIFFERENT provider (e.g. an OpenRouter session). Scanning
    // cfg.models.providers.<upstream> in that case would return that provider's
    // configured window and misreport context limits for the OpenRouter session.
    // See status.ts log-usage fallback which calls with only { model } set.
    if (params.provider) {
      const configuredWindow = resolveConfiguredProviderContextWindow(params.cfg, ref.provider, ref.model);
      if (configuredWindow !== undefined) {
        return configuredWindow;
      }
    }
  }

  // Runtime catalogue rows can describe dispatchable models that do not exist
  // in cfg.models or discovery. Explicit config remains authoritative, while
  // the provider-qualified catalogue value wins over an ambiguous bare cache.
  if (typeof params.catalogContextTokens === "number" && params.catalogContextTokens > 0) {
    return params.catalogContextTokens;
  }

  // The curated catalogue is the single source of model data, and its
  // `contextWindow` is per PROVIDER SURFACE: the same id can be 1,050,000 on
  // openai and 372,000 on openai-codex. A curated row answers before the
  // caches (#573): it is the catalogue's own figure for that surface, where a
  // discovered window is only what the provider reported. Uncurated models
  // fall through, which is where the caches belong: a provider the operator
  // added themselves has no curated row by definition.
  if (params.provider && ref) {
    const curated = curatedContextWindow(ref.provider, ref.model);
    if (curated !== undefined) {
      return curated;
    }
  }

  // The provider's own cached window: discovery and config are keyed by
  // provider plus id (#589), so this holds for an id with a slash in it too
  // (OpenRouter's "<upstream>/<model>" sits under "openrouter/<upstream>/<model>").
  if (params.provider && ref) {
    const qualifiedResult = lookupContextTokens(ref.provider, ref.model, {
      allowAsyncLoad: params.allowAsyncLoad,
    });
    if (qualifiedResult !== undefined) {
      return qualifiedResult;
    }
    if (!isCuratedProvider(ref.provider)) {
      const canonical = curatedCanonicalContextWindowMatch(ref.model);
      if (canonical !== undefined) {
        return canonical.contextWindow;
      }
    }
  }

  // The id alone, answered only when every provider that knows it gives the
  // same window. For a model-only call with a slash-containing id (a transcript's
  // "<upstream>/<model>") this is the provider that serves that id.
  const bareResult = lookupContextTokens(undefined, params.model, {
    allowAsyncLoad: params.allowAsyncLoad,
  });
  if (bareResult !== undefined) {
    return bareResult;
  }

  // A model-only "<provider>/<model>" read as a qualified ref, last.
  if (!params.provider && ref) {
    const qualifiedResult = lookupContextTokens(ref.provider, ref.model, {
      allowAsyncLoad: params.allowAsyncLoad,
    });
    if (qualifiedResult !== undefined) {
      return qualifiedResult;
    }
  }

  return params.fallbackContextTokens;
}
