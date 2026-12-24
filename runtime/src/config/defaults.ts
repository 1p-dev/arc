import { DEFAULT_CONTEXT_TOKENS } from "../agents/defaults.js";
import { normalizeProviderId } from "../agents/model-selection.js";
import { curatedAliasFor, curatedRowIdForSpelling, curatedRowsForProvider } from "../catalog/curated-models.js";
import { DEFAULT_AGENT_MAX_CONCURRENT, DEFAULT_SUBAGENT_MAX_CONCURRENT } from "./agent-limits.js";
import { normalizeTalkConfig } from "./talk.js";
import type { PlayerOneConfig } from "./types.js";
import type { ModelDefinitionConfig } from "./types.models.js";

type WarnState = { warned: boolean };

let defaultWarnState: WarnState = { warned: false };

type AnthropicAuthDefaultsMode = "api_key" | "oauth";

const DEFAULT_MODEL_COST: ModelDefinitionConfig["cost"] = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
};
const DEFAULT_MODEL_INPUT: ModelDefinitionConfig["input"] = ["text"];
const DEFAULT_MODEL_MAX_TOKENS = 8192;

type ModelDefinitionLike = Partial<ModelDefinitionConfig> & Pick<ModelDefinitionConfig, "id" | "name">;

function resolveDefaultProviderApi(
  providerId: string,
  providerApi: ModelDefinitionConfig["api"] | undefined,
): ModelDefinitionConfig["api"] | undefined {
  if (providerApi) {
    return providerApi;
  }
  return normalizeProviderId(providerId) === "anthropic" ? "anthropic-messages" : undefined;
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function resolveModelCost(raw?: Partial<ModelDefinitionConfig["cost"]>): ModelDefinitionConfig["cost"] {
  return {
    input: typeof raw?.input === "number" ? raw.input : DEFAULT_MODEL_COST.input,
    output: typeof raw?.output === "number" ? raw.output : DEFAULT_MODEL_COST.output,
    cacheRead: typeof raw?.cacheRead === "number" ? raw.cacheRead : DEFAULT_MODEL_COST.cacheRead,
    cacheWrite: typeof raw?.cacheWrite === "number" ? raw.cacheWrite : DEFAULT_MODEL_COST.cacheWrite,
  };
}

export function resolveNormalizedProviderModelMaxTokens(params: {
  providerId: string;
  modelId: string;
  contextWindow: number;
  rawMaxTokens: number;
}): number {
  const clamped = Math.min(params.rawMaxTokens, params.contextWindow);
  if (normalizeProviderId(params.providerId) !== "mistral" || clamped < params.contextWindow) {
    return clamped;
  }

  // Mistral bounds the prompt plus max_tokens by the context window, so a
  // config row whose output cap equals its window fails on any real prompt.
  // Such a row takes the catalogue row's output budget, read when asked (an
  // other id such as a `-latest` alias names its row), else the default.
  const rowId = curatedRowIdForSpelling("mistral", params.modelId) ?? params.modelId;
  const row = curatedRowsForProvider("mistral").find((candidate) => candidate.id === rowId);
  return Math.min(row?.maxTokens ?? DEFAULT_MODEL_MAX_TOKENS, params.contextWindow);
}

function resolveAnthropicDefaultAuthMode(cfg: PlayerOneConfig): AnthropicAuthDefaultsMode | null {
  const profiles = cfg.auth?.profiles ?? {};
  const anthropicProfiles = Object.entries(profiles).filter(([, profile]) => profile?.provider === "anthropic");

  const order = cfg.auth?.order?.anthropic ?? [];
  for (const profileId of order) {
    const entry = profiles[profileId];
    if (!entry || entry.provider !== "anthropic") {
      continue;
    }
    if (entry.mode === "api_key") {
      return "api_key";
    }
    if (entry.mode === "oauth" || entry.mode === "token") {
      return "oauth";
    }
  }

  const hasApiKey = anthropicProfiles.some(([, profile]) => profile?.mode === "api_key");
  const hasOauth = anthropicProfiles.some(([, profile]) => profile?.mode === "oauth" || profile?.mode === "token");
  if (hasApiKey && !hasOauth) {
    return "api_key";
  }
  if (hasOauth && !hasApiKey) {
    return "oauth";
  }

  // A key in the environment is no connection: it never calls a provider (plan one-provider-connection, phase 7).
  return null;
}

export type SessionDefaultsOptions = {
  warn?: (message: string) => void;
  warnState?: WarnState;
};

export function applyMessageDefaults(cfg: PlayerOneConfig): PlayerOneConfig {
  const messages = cfg.messages;
  const hasAckScope = messages?.ackReactionScope !== undefined;
  if (hasAckScope) {
    return cfg;
  }

  const nextMessages = messages ? { ...messages } : {};
  nextMessages.ackReactionScope = "group-mentions";
  return {
    ...cfg,
    messages: nextMessages,
  };
}

export function applySessionDefaults(cfg: PlayerOneConfig, options: SessionDefaultsOptions = {}): PlayerOneConfig {
  const session = cfg.session;
  if (!session || session.mainKey === undefined) {
    return cfg;
  }

  const trimmed = session.mainKey.trim();
  const warn = options.warn ?? console.warn;
  const warnState = options.warnState ?? defaultWarnState;

  const next: PlayerOneConfig = {
    ...cfg,
    session: { ...session, mainKey: "main" },
  };

  if (trimmed && trimmed !== "main" && !warnState.warned) {
    warnState.warned = true;
    warn('session.mainKey is ignored; main session is always "main".');
  }

  return next;
}

export function applyTalkConfigNormalization(config: PlayerOneConfig): PlayerOneConfig {
  return normalizeTalkConfig(config);
}

export function applyModelDefaults(cfg: PlayerOneConfig): PlayerOneConfig {
  let mutated = false;
  let nextCfg = cfg;

  const providerConfig = nextCfg.models?.providers;
  if (providerConfig) {
    const nextProviders = { ...providerConfig };
    for (const [providerId, provider] of Object.entries(providerConfig)) {
      const models = provider.models;
      if (!Array.isArray(models) || models.length === 0) {
        continue;
      }
      const providerApi = resolveDefaultProviderApi(providerId, provider.api);
      let nextProvider = provider;
      if (providerApi && provider.api !== providerApi) {
        mutated = true;
        nextProvider = { ...nextProvider, api: providerApi };
      }
      let providerMutated = false;
      const nextModels = models.map((model) => {
        const raw = model as ModelDefinitionLike;
        let modelMutated = false;

        const reasoning = typeof raw.reasoning === "boolean" ? raw.reasoning : false;
        if (raw.reasoning !== reasoning) {
          modelMutated = true;
        }

        const input = raw.input ?? [...DEFAULT_MODEL_INPUT];
        if (raw.input === undefined) {
          modelMutated = true;
        }

        const costOmitted = raw.cost === undefined;
        const cost = resolveModelCost(raw.cost);
        const costUnknown = raw.costUnknown ?? (costOmitted ? true : undefined);
        const costMutated =
          !raw.cost ||
          raw.cost.input !== cost.input ||
          raw.cost.output !== cost.output ||
          raw.cost.cacheRead !== cost.cacheRead ||
          raw.cost.cacheWrite !== cost.cacheWrite ||
          raw.costUnknown !== costUnknown;
        if (costMutated) {
          modelMutated = true;
        }

        const contextWindow = isPositiveNumber(raw.contextWindow) ? raw.contextWindow : DEFAULT_CONTEXT_TOKENS; // secret-scan-ok: context window token limit
        const contextWindowKnown = raw.contextWindowKnown ?? (isPositiveNumber(raw.contextWindow) ? undefined : false);
        if (raw.contextWindow !== contextWindow || raw.contextWindowKnown !== contextWindowKnown) {
          modelMutated = true;
        }

        const defaultMaxTokens = Math.min(DEFAULT_MODEL_MAX_TOKENS, contextWindow);
        const rawMaxTokens = isPositiveNumber(raw.maxTokens) ? raw.maxTokens : defaultMaxTokens;
        const maxTokens = resolveNormalizedProviderModelMaxTokens({
          providerId,
          modelId: raw.id,
          contextWindow,
          rawMaxTokens,
        });
        if (raw.maxTokens !== maxTokens) {
          modelMutated = true;
        }
        const api = raw.api ?? providerApi;
        if (raw.api !== api) {
          modelMutated = true;
        }

        if (!modelMutated) {
          return model;
        }
        providerMutated = true;
        return {
          ...raw,
          reasoning,
          input,
          cost,
          ...(costUnknown !== undefined ? { costUnknown } : {}),
          contextWindow,
          ...(contextWindowKnown !== undefined ? { contextWindowKnown } : {}),
          maxTokens,
          api,
        } as ModelDefinitionConfig;
      });

      if (!providerMutated) {
        if (nextProvider !== provider) {
          nextProviders[providerId] = nextProvider;
        }
        continue;
      }
      nextProviders[providerId] = { ...nextProvider, models: nextModels };
      mutated = true;
    }

    if (mutated) {
      nextCfg = {
        ...nextCfg,
        models: {
          ...nextCfg.models,
          providers: nextProviders,
        },
      };
    }
  }

  const existingAgent = nextCfg.agents?.defaults;
  if (!existingAgent) {
    return mutated ? nextCfg : cfg;
  }
  const existingModels = existingAgent.models ?? {};
  if (Object.keys(existingModels).length === 0) {
    return mutated ? nextCfg : cfg;
  }

  const nextModels: Record<string, { alias?: string }> = {
    ...existingModels,
  };

  // The short name the catalogue gives a row (its `alias`, read from the
  // catalogue in hand), labelled onto the allowlist key that names that row
  // exactly, unless the operator labelled it already. The catalogue moves an
  // alias to the new row of its tier, so no model is named here.
  // An alias another key already answers to is not labelled again: an
  // operator who moves `opus` to a newer row keeps the older key unlabelled,
  // rather than two keys answering to one name (the alias index keeps only
  // one of them, silently).
  const claimed = new Set(
    Object.values(nextModels).flatMap((entry) => {
      const name = typeof entry?.alias === "string" ? entry.alias.trim().toLowerCase() : "";
      return name ? [name] : [];
    }),
  );
  for (const [key, entry] of Object.entries(nextModels)) {
    if (!entry || entry.alias !== undefined) {
      continue;
    }
    const slash = key.indexOf("/");
    const alias = slash > 0 ? curatedAliasFor(key.slice(0, slash), key.slice(slash + 1)) : undefined;
    if (!alias || claimed.has(alias.trim().toLowerCase())) {
      continue;
    }
    claimed.add(alias.trim().toLowerCase());
    nextModels[key] = { ...entry, alias };
    mutated = true;
  }

  if (!mutated) {
    return cfg;
  }

  return {
    ...nextCfg,
    agents: {
      ...nextCfg.agents,
      defaults: { ...existingAgent, models: nextModels },
    },
  };
}

type ModelEntries = Record<string, { alias?: string } | undefined>;

function withModelEntries(cfg: PlayerOneConfig, models: ModelEntries): PlayerOneConfig {
  return {
    ...cfg,
    agents: { ...cfg.agents, defaults: { ...cfg.agents?.defaults, models: models as never } },
  };
}

/**
 * `doc` (a config a caller is about to write, built on the loaded config)
 * without the aliases the catalogue filled in on load: an alias the file did
 * not hold for that key (`source`, the pre-defaults view) and that is still
 * the value the loaded config (`loaded`) gave it. What is left is the aliases
 * someone set, so the filler can re-run on the result and see who claims what.
 * An alias `sent` (a merge patch's own document) names for a key is always
 * kept as set, even when it equals the filled value.
 */
export function withoutFilledModelAliases(
  doc: PlayerOneConfig,
  loaded: PlayerOneConfig | undefined,
  source: PlayerOneConfig | undefined,
  sent?: unknown,
): PlayerOneConfig {
  const models = doc.agents?.defaults?.models as ModelEntries | undefined;
  if (!models) {
    return doc;
  }
  const loadedModels = (loaded?.agents?.defaults?.models ?? {}) as ModelEntries;
  const sourceModels = (source?.agents?.defaults?.models ?? {}) as ModelEntries;
  const sentModels = ((sent as PlayerOneConfig | undefined)?.agents?.defaults?.models ?? {}) as ModelEntries;
  let next: ModelEntries | undefined;
  for (const [key, entry] of Object.entries(models)) {
    if (
      entry?.alias === undefined ||
      sourceModels[key]?.alias !== undefined ||
      typeof sentModels[key]?.alias === "string" ||
      entry.alias !== loadedModels[key]?.alias
    ) {
      continue;
    }
    const { alias: _filled, ...rest } = entry;
    next ??= { ...models };
    next[key] = rest;
  }
  return next ? withModelEntries(doc, next) : doc;
}

/**
 * `cfg` with an alias only on the keys `setIn` gives one: the defaults pass
 * fills aliases in, and a write must save only what was set (a key written
 * without an alias is saved without one).
 */
export function keepOnlySetModelAliases(cfg: PlayerOneConfig, setIn: PlayerOneConfig): PlayerOneConfig {
  const models = cfg.agents?.defaults?.models as ModelEntries | undefined;
  if (!models) {
    return cfg;
  }
  const setModels = (setIn.agents?.defaults?.models ?? {}) as ModelEntries;
  let next: ModelEntries | undefined;
  for (const [key, entry] of Object.entries(models)) {
    if (entry?.alias === undefined || setModels[key]?.alias !== undefined) {
      continue;
    }
    const { alias: _filled, ...rest } = entry;
    next ??= { ...models };
    next[key] = rest;
  }
  return next ? withModelEntries(cfg, next) : cfg;
}

/**
 * The aliases two or more `agents.defaults.models` keys answer to, with the
 * keys (in config order). The alias index keeps only the last of them, so a
 * name such as `opus` would silently mean whichever key was written last.
 */
export function listModelAliasClashes(cfg: PlayerOneConfig | undefined): Array<{ alias: string; keys: string[] }> {
  const byName = new Map<string, { alias: string; keys: string[] }>();
  for (const [key, entry] of Object.entries(cfg?.agents?.defaults?.models ?? {})) {
    const alias = typeof entry?.alias === "string" ? entry.alias.trim() : "";
    if (!alias) {
      continue;
    }
    const name = alias.toLowerCase();
    const found = byName.get(name) ?? { alias, keys: [] };
    found.keys.push(key);
    byName.set(name, found);
  }
  return [...byName.values()].filter((clash) => clash.keys.length > 1);
}

/**
 * The alias clashes `next` has that `previous` did not: the ones a write
 * introduces. A config that already holds a clash can still be written (to
 * fix it, or to change something else); a write may not add one.
 */
export function findIntroducedModelAliasClashes(params: {
  previous: PlayerOneConfig | undefined;
  next: PlayerOneConfig | undefined;
}): Array<{ path: string; message: string }> {
  const before = new Set(listModelAliasClashes(params.previous).map((clash) => clash.alias.toLowerCase()));
  return listModelAliasClashes(params.next)
    .filter((clash) => !before.has(clash.alias.toLowerCase()))
    .map((clash) => ({
      path: `agents.defaults.models.${clash.keys[clash.keys.length - 1]}.alias`,
      message:
        `alias "${clash.alias}" is already used by ${clash.keys.slice(0, -1).join(", ")}; ` +
        `one alias names one model (set alias to "" on the other key to move it)`,
    }));
}

export function applyAgentDefaults(cfg: PlayerOneConfig): PlayerOneConfig {
  const agents = cfg.agents;
  const defaults = agents?.defaults;
  const hasMax = typeof defaults?.maxConcurrent === "number" && Number.isFinite(defaults.maxConcurrent);
  const hasSubMax =
    typeof defaults?.subagents?.maxConcurrent === "number" && Number.isFinite(defaults.subagents.maxConcurrent);
  if (hasMax && hasSubMax) {
    return cfg;
  }

  let mutated = false;
  const nextDefaults = defaults ? { ...defaults } : {};
  if (!hasMax) {
    nextDefaults.maxConcurrent = DEFAULT_AGENT_MAX_CONCURRENT;
    mutated = true;
  }

  const nextSubagents = defaults?.subagents ? { ...defaults.subagents } : {};
  if (!hasSubMax) {
    nextSubagents.maxConcurrent = DEFAULT_SUBAGENT_MAX_CONCURRENT;
    mutated = true;
  }

  if (!mutated) {
    return cfg;
  }

  return {
    ...cfg,
    agents: {
      ...agents,
      defaults: {
        ...nextDefaults,
        subagents: nextSubagents,
      },
    },
  };
}

export function applyLoggingDefaults(cfg: PlayerOneConfig): PlayerOneConfig {
  const logging = cfg.logging;
  if (!logging) {
    return cfg;
  }
  if (logging.redactSensitive) {
    return cfg;
  }
  return {
    ...cfg,
    logging: {
      ...logging,
      redactSensitive: "tools",
    },
  };
}

/**
 * Sentry defaults for an instance whose default sign-in is Anthropic: a coarse
 * 1h interval, and isolated sessions so each beat is cheap (a fresh session
 * that does not carry the whole transcript). Both are applied only when the
 * operator has not set them explicitly.
 *
 * This applier used to switch context pruning on as well (`mode: "cache-ttl"`),
 * which trimmed old tool results once the provider's cache had expired and left
 * the agent without them. The option is removed (operator, 2026-11-11), and a
 * stored copy is stripped on load (legacy.migrations.part-3.ts).
 */
export function applySentryDefaults(cfg: PlayerOneConfig): PlayerOneConfig {
  const defaults = cfg.agents?.defaults;
  if (!defaults) {
    return cfg;
  }

  if (!resolveAnthropicDefaultAuthMode(cfg)) {
    return cfg;
  }

  const sentryNeedsEvery = defaults.sentry?.every === undefined;
  const sentryNeedsIsolated = defaults.sentry?.isolatedSession === undefined;
  if (!sentryNeedsEvery && !sentryNeedsIsolated) {
    return cfg;
  }

  return {
    ...cfg,
    agents: {
      ...cfg.agents,
      defaults: {
        ...defaults,
        sentry: {
          ...defaults.sentry,
          ...(sentryNeedsEvery ? { every: "1h" } : {}),
          ...(sentryNeedsIsolated ? { isolatedSession: true } : {}),
        },
      },
    },
  };
}

export function applyCompactionDefaults(cfg: PlayerOneConfig): PlayerOneConfig {
  const defaults = cfg.agents?.defaults;
  if (!defaults) {
    return cfg;
  }
  const compaction = defaults?.compaction;
  if (compaction?.mode) {
    return cfg;
  }

  return {
    ...cfg,
    agents: {
      ...cfg.agents,
      defaults: {
        ...defaults,
        compaction: {
          ...compaction,
          mode: "safeguard",
        },
      },
    },
  };
}

export function resetSessionDefaultsWarningForTests() {
  defaultWarnState = { warned: false };
}
