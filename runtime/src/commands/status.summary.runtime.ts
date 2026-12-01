import { DEFAULT_CONTEXT_TOKENS } from "../agents/defaults.js";
import { type ModelRef, parseModelRef, resolveConfiguredModelRef } from "../agents/model-selection.js";
import { resolveAgentModelPrimaryValue } from "../config/model-input.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { PlayerOneConfig } from "../config/types.js";

/**
 * The two catalogue and router reads a status model ref can need. Both depend
 * only on the config, so one summary may answer each once and reuse it
 * (createStatusModelResolver): the router's default loads the accounts store
 * and walks the curated rows on every call, and a summary resolves a model for
 * every recent session row.
 */
type StatusModelLookups = {
  /** The router's default model (resolveConfiguredModelRef). */
  routedDefault: () => ModelRef | undefined;
  /** A bare model id read through the catalogue (parseModelRef with no provider). */
  parseBare: (trimmed: string) => ModelRef | null;
};

function uncachedLookups(cfg: PlayerOneConfig): StatusModelLookups {
  return {
    routedDefault: () => resolveConfiguredModelRef({ cfg }),
    parseBare: (trimmed) => parseModelRef(trimmed, undefined, cfg),
  };
}

/**
 * A status model ref: `provider/model`, or a bare model read against the
 * session's provider when it has one, else through the catalogue (null when
 * it names no single model).
 */
function parseStatusModelRef(
  raw: string,
  defaultProvider: string | undefined,
  lookups: StatusModelLookups,
): { provider: string; model: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const slash = trimmed.indexOf("/");
  if (slash === -1) {
    return defaultProvider ? { provider: defaultProvider, model: trimmed } : lookups.parseBare(trimmed);
  }
  const provider = trimmed.slice(0, slash).trim();
  const model = trimmed.slice(slash + 1).trim();
  if (!provider || !model) {
    return null;
  }
  return { provider, model };
}

function resolveStatusModelRefFromRaw(params: {
  cfg: PlayerOneConfig;
  rawModel: string;
  lookups: StatusModelLookups;
}): { provider: string; model: string } | null {
  const trimmed = params.rawModel.trim();
  if (!trimmed) {
    return null;
  }
  const configuredModels = params.cfg.agents?.defaults?.models ?? {};
  if (!trimmed.includes("/")) {
    const aliasKey = trimmed.toLowerCase();
    for (const [modelKey, entry] of Object.entries(configuredModels)) {
      const aliasValue = (entry as { alias?: unknown } | undefined)?.alias;
      const alias = typeof aliasValue === "string" ? aliasValue.trim() : "";
      if (!alias || alias.toLowerCase() !== aliasKey) {
        continue;
      }
      const parsed = parseStatusModelRef(modelKey, undefined, params.lookups);
      if (parsed) {
        return parsed;
      }
    }
  }
  return parseStatusModelRef(trimmed, undefined, params.lookups);
}

function resolveConfiguredStatusModelRef(params: {
  cfg: PlayerOneConfig;
  agentId?: string;
  lookups: StatusModelLookups;
}): { provider: string; model: string } | undefined {
  const agentRawModel = params.agentId
    ? resolveAgentModelPrimaryValue(params.cfg.agents?.list?.find((entry) => entry?.id === params.agentId)?.model)
    : undefined;
  if (agentRawModel) {
    const parsed = resolveStatusModelRefFromRaw({
      cfg: params.cfg,
      rawModel: agentRawModel,
      lookups: params.lookups,
    });
    if (parsed) {
      return parsed;
    }
  }

  const defaultsRawModel = resolveAgentModelPrimaryValue(params.cfg.agents?.defaults?.model);
  if (defaultsRawModel) {
    const parsed = resolveStatusModelRefFromRaw({
      cfg: params.cfg,
      rawModel: defaultsRawModel,
      lookups: params.lookups,
    });
    if (parsed) {
      return parsed;
    }
  }

  // Nothing configured names a model: the router's default, and none with no
  // provider connected. (A guess at "the first configured provider's first
  // model" when anthropic was not configured used to sit here, keyed on the
  // parse default; the router's implicit default reads the connected
  // providers itself.)
  return params.lookups.routedDefault();
}

function resolveConfiguredProviderContextWindow(
  cfg: PlayerOneConfig | undefined,
  provider: string,
  model: string,
): number | undefined {
  const providers = cfg?.models?.providers;
  if (!providers || typeof providers !== "object") {
    return undefined;
  }
  const providerKey = provider.trim().toLowerCase();
  for (const [id, providerConfig] of Object.entries(providers)) {
    if (id.trim().toLowerCase() !== providerKey || !Array.isArray(providerConfig?.models)) {
      continue;
    }
    for (const entry of providerConfig.models) {
      if (
        typeof entry?.id === "string" &&
        entry.id === model &&
        typeof entry.contextWindow === "number" &&
        entry.contextWindow > 0
      ) {
        return entry.contextWindow;
      }
    }
  }
  return undefined;
}

function classifySessionKey(key: string, entry?: SessionEntry) {
  if (key === "global") {
    return "global";
  }
  if (key === "unknown") {
    return "unknown";
  }
  if (entry?.chatType === "group" || entry?.chatType === "channel") {
    return "group";
  }
  if (key.includes(":group:") || key.includes(":channel:")) {
    return "group";
  }
  return "direct";
}

type StatusSessionModelEntry =
  | SessionEntry
  | Pick<SessionEntry, "model" | "modelProvider" | "modelOverride" | "providerOverride">;

function resolveSessionModelRefWith(
  lookups: StatusModelLookups,
  resolveConfigured: (agentId: string | undefined) => { provider: string; model: string } | undefined,
  entry?: StatusSessionModelEntry,
  agentId?: string,
): { provider?: string; model?: string } {
  const resolved = resolveConfigured(agentId);

  let provider = resolved?.provider;
  let model = resolved?.model;
  const runtimeModel = entry?.model?.trim();
  const runtimeProvider = entry?.modelProvider?.trim();
  if (runtimeModel) {
    if (runtimeProvider) {
      return { provider: runtimeProvider, model: runtimeModel };
    }
    const parsedRuntime = parseStatusModelRef(runtimeModel, provider, lookups);
    if (parsedRuntime) {
      provider = parsedRuntime.provider;
      model = parsedRuntime.model;
    } else {
      model = runtimeModel;
    }
    return { provider, model };
  }

  const storedModelOverride = entry?.modelOverride?.trim();
  if (storedModelOverride) {
    const overrideProvider = entry?.providerOverride?.trim() || provider;
    const parsedOverride = parseStatusModelRef(storedModelOverride, overrideProvider, lookups);
    if (parsedOverride) {
      provider = parsedOverride.provider;
      model = parsedOverride.model;
    } else {
      provider = overrideProvider;
      model = storedModelOverride;
    }
  }
  return { provider, model };
}

function resolveSessionModelRef(
  cfg: PlayerOneConfig,
  entry?: StatusSessionModelEntry,
  agentId?: string,
): { provider?: string; model?: string } {
  const lookups = uncachedLookups(cfg);
  return resolveSessionModelRefWith(
    lookups,
    (id) => resolveConfiguredStatusModelRef({ cfg, agentId: id, lookups }),
    entry,
    agentId,
  );
}

/**
 * Model resolution for ONE status summary. The router's default, each bare
 * catalogue lookup and each agent's configured default are read once and
 * reused for every session row: they depend only on the config, which is
 * fixed for the summary, while the per-row facts (the session's own model,
 * provider and override) are still read row by row. Without this a summary
 * ran the router once per recent row -- about a thousand times on a 10k-session
 * instance with no configured default, each one an accounts-store clone and a
 * curated-row walk, which held the event loop for 4-6 s every health refresh.
 *
 * Make one per summary, never a long-lived one: the config, the connected
 * accounts and the catalogue may change between summaries.
 */
function createStatusModelResolver(cfg: PlayerOneConfig): {
  routedDefault: () => ModelRef | undefined;
  resolveSessionModelRef: (entry?: StatusSessionModelEntry, agentId?: string) => { provider?: string; model?: string };
} {
  let routed: { value: ModelRef | undefined } | undefined;
  const bare = new Map<string, ModelRef | null>();
  const configured = new Map<string, { provider: string; model: string } | undefined>();
  const lookups: StatusModelLookups = {
    routedDefault: () => {
      routed ??= { value: resolveConfiguredModelRef({ cfg }) };
      return routed.value;
    },
    parseBare: (trimmed) => {
      if (!bare.has(trimmed)) {
        bare.set(trimmed, parseModelRef(trimmed, undefined, cfg));
      }
      return bare.get(trimmed) ?? null;
    },
  };
  const resolveConfigured = (agentId: string | undefined) => {
    const key = agentId ?? "";
    if (!configured.has(key)) {
      configured.set(key, resolveConfiguredStatusModelRef({ cfg, agentId, lookups }));
    }
    return configured.get(key);
  };
  return {
    routedDefault: lookups.routedDefault,
    resolveSessionModelRef: (entry, agentId) =>
      resolveSessionModelRefWith(lookups, resolveConfigured, entry, agentId),
  };
}

function resolveContextTokensForModel(params: {
  cfg?: PlayerOneConfig;
  provider?: string;
  model?: string;
  /** A window already recorded for this session. It IS a window, so it wins. */
  contextTokensOverride?: number;
  /** Upper bound on the window, applied as min(cap, window) (#573). */
  contextTokensCap?: number;
  fallbackContextTokens?: number;
  allowAsyncLoad?: boolean;
}): number | undefined {
  void params.allowAsyncLoad;
  // The two used to share one parameter, and the cap won as though it were the
  // window. They are different things and now have different names (#573).
  let window: number | undefined;
  if (typeof params.contextTokensOverride === "number" && params.contextTokensOverride > 0) {
    window = params.contextTokensOverride;
  }
  if (window === undefined && params.provider && params.model) {
    window = resolveConfiguredProviderContextWindow(params.cfg, params.provider, params.model);
  }
  window ??= params.fallbackContextTokens ?? DEFAULT_CONTEXT_TOKENS;
  const cap = params.contextTokensCap;
  return typeof cap === "number" && cap > 0 && cap < window ? cap : window;
}

/** The router's default model; undefined with no provider connected. */
function resolveRoutedDefaultModelRef(cfg: PlayerOneConfig): { provider: string; model: string } | undefined {
  return resolveConfiguredModelRef({ cfg });
}

export const statusSummaryRuntime = {
  resolveContextTokensForModel,
  classifySessionKey,
  createStatusModelResolver,
  resolveRoutedDefaultModelRef,
  resolveSessionModelRef,
};
