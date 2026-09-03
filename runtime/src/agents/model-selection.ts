import { resolveThinkingDefaultForModel } from "../auto-reply/thinking.shared.js";
import {
  isProviderSwitchedOff,
  resolveOperatorDisabledProviderIds,
  resolveOperatorIgnoredModelKeys,
} from "../canon/availability.js";
import { CURATED, type CuratedModel } from "../catalog/curated-models.js";
import type { EasyConfig } from "../config/config.js";
import { resolveAgentConfig } from "./agent-scope.js";
import { DEFAULT_MODEL, DEFAULT_PROVIDER } from "./defaults.js";
import type { ModelCatalogEntry } from "./model-catalog.js";
import { modelKey } from "./model-key.js";

// Re-exported so the seven existing importers keep their path; the derivation
// itself lives in the leaf module that the routing store can also afford.
export { modelKey };
import { normalizeGoogleModelId, normalizeXaiModelId } from "./model-id-normalization.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";
import {
  findNormalizedProviderKey,
  findNormalizedProviderValue,
  normalizeProviderId,
  normalizeProviderIdForAuth,
} from "./provider-id.js";
import { readProviders } from "./providers/store.js";
import { resolveRoute } from "./routing/router.js";
import { readUnavailableModels } from "./routing/store.js";

export type ModelRef = {
  provider: string;
  model: string;
};

export type ThinkLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "adaptive";

export type ModelAliasIndex = {
  byAlias: Map<string, { alias: string; ref: ModelRef }>;
  byKey: Map<string, string[]>;
};

function normalizeAliasKey(value: string): string {
  return value.trim().toLowerCase();
}

export function legacyModelKey(provider: string, model: string): string | null {
  const providerId = provider.trim();
  const modelId = model.trim();
  if (!providerId || !modelId) {
    return null;
  }
  const rawKey = `${providerId}/${modelId}`;
  const canonicalKey = modelKey(providerId, modelId);
  return rawKey === canonicalKey ? null : rawKey;
}

export { findNormalizedProviderKey, findNormalizedProviderValue, normalizeProviderId, normalizeProviderIdForAuth };

export function isCliProvider(provider: string, cfg?: EasyConfig): boolean {
  const normalized = normalizeProviderId(provider);
  if (normalized === "claude-cli") {
    return true;
  }
  if (normalized === "codex-cli") {
    return true;
  }
  const backends = cfg?.agents?.defaults?.cliBackends ?? {};
  return Object.keys(backends).some((key) => normalizeProviderId(key) === normalized);
}

function normalizeAnthropicModelId(model: string): string {
  const trimmed = model.trim();
  if (!trimmed) {
    return trimmed;
  }
  const lower = trimmed.toLowerCase();
  // Keep alias resolution local so bundled startup paths cannot trip a TDZ on
  // a module-level alias table while config parsing is still initializing.
  switch (lower) {
    case "opus-4.6":
      return "claude-opus-4-6";
    case "opus-4.5":
      return "claude-opus-4-5";
    case "sonnet-4.6":
      return "claude-sonnet-4-6";
    case "sonnet-4.5":
      return "claude-sonnet-4-5";
    default:
      return trimmed;
  }
}

function normalizeProviderModelId(provider: string, model: string): string {
  if (provider === "anthropic") {
    return normalizeAnthropicModelId(model);
  }
  if (provider === "vercel-ai-gateway" && !model.includes("/")) {
    // Allow Vercel-specific Claude refs without an upstream prefix.
    const normalizedAnthropicModel = normalizeAnthropicModelId(model);
    if (normalizedAnthropicModel.startsWith("claude-")) {
      return `anthropic/${normalizedAnthropicModel}`;
    }
  }
  if (provider === "google" || provider === "google-vertex") {
    return normalizeGoogleModelId(model);
  }
  if (provider === "xai") {
    return normalizeXaiModelId(model);
  }
  // OpenRouter-native models (e.g. "openrouter/aurora-alpha") need the full
  // "openrouter/<name>" as the model ID sent to the API. Models from external
  // providers already contain a slash (e.g. "anthropic/claude-sonnet-4-5") and
  // are passed through as-is (#12924).
  if (provider === "openrouter" && !model.includes("/")) {
    return `openrouter/${model}`;
  }
  return model;
}

export function normalizeModelRef(provider: string, model: string): ModelRef {
  const normalizedProvider = normalizeProviderId(provider);
  const normalizedModel = normalizeProviderModelId(normalizedProvider, model.trim());
  return { provider: normalizedProvider, model: normalizedModel };
}

export function parseModelRef(raw: string, defaultProvider: string): ModelRef | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const slash = trimmed.indexOf("/");
  if (slash === -1) {
    return normalizeModelRef(defaultProvider, trimmed);
  }
  const providerRaw = trimmed.slice(0, slash).trim();
  const model = trimmed.slice(slash + 1).trim();
  if (!providerRaw || !model) {
    return null;
  }
  return normalizeModelRef(providerRaw, model);
}

export function inferUniqueProviderFromConfiguredModels(params: {
  cfg: EasyConfig;
  model: string;
}): string | undefined {
  const model = params.model.trim();
  if (!model) {
    return undefined;
  }
  const configuredModels = params.cfg.agents?.defaults?.models;
  if (!configuredModels) {
    return undefined;
  }
  const normalized = model.toLowerCase();
  const providers = new Set<string>();
  for (const key of Object.keys(configuredModels)) {
    const ref = key.trim();
    if (!ref || !ref.includes("/")) {
      continue;
    }
    const parsed = parseModelRef(ref, DEFAULT_PROVIDER);
    if (!parsed) {
      continue;
    }
    if (parsed.model === model || parsed.model.toLowerCase() === normalized) {
      providers.add(parsed.provider);
      if (providers.size > 1) {
        return undefined;
      }
    }
  }
  if (providers.size !== 1) {
    return undefined;
  }
  return providers.values().next().value;
}

export function resolveAllowlistModelKey(raw: string, defaultProvider: string): string | null {
  const parsed = parseModelRef(raw, defaultProvider);
  if (!parsed) {
    return null;
  }
  return modelKey(parsed.provider, parsed.model);
}

export function buildConfiguredAllowlistKeys(params: {
  cfg: EasyConfig | undefined;
  defaultProvider: string;
}): Set<string> | null {
  const rawAllowlist = Object.keys(params.cfg?.agents?.defaults?.models ?? {});
  if (rawAllowlist.length === 0) {
    return null;
  }

  const keys = new Set<string>();
  for (const raw of rawAllowlist) {
    const key = resolveAllowlistModelKey(raw ?? "", params.defaultProvider);
    if (key) {
      keys.add(key);
    }
  }
  return keys.size > 0 ? keys : null;
}

export function buildModelAliasIndex(params: { cfg: EasyConfig; defaultProvider: string }): ModelAliasIndex {
  const byAlias = new Map<string, { alias: string; ref: ModelRef }>();
  const byKey = new Map<string, string[]>();

  const rawModels = params.cfg.agents?.defaults?.models ?? {};
  for (const [keyRaw, entryRaw] of Object.entries(rawModels)) {
    const parsed = parseModelRef(keyRaw ?? "", params.defaultProvider);
    if (!parsed) {
      continue;
    }
    const alias = ((entryRaw as { alias?: string } | undefined)?.alias ?? "").trim();
    if (!alias) {
      continue;
    }
    const aliasKey = normalizeAliasKey(alias);
    byAlias.set(aliasKey, { alias, ref: parsed });
    const key = modelKey(parsed.provider, parsed.model);
    const existing = byKey.get(key) ?? [];
    existing.push(alias);
    byKey.set(key, existing);
  }

  return { byAlias, byKey };
}

export function resolveModelRefFromString(params: {
  raw: string;
  defaultProvider: string;
  aliasIndex?: ModelAliasIndex;
}): { ref: ModelRef; alias?: string } | null {
  const { model } = splitTrailingAuthProfile(params.raw);
  if (!model) {
    return null;
  }
  if (!model.includes("/")) {
    const aliasKey = normalizeAliasKey(model);
    const aliasMatch = params.aliasIndex?.byAlias.get(aliasKey);
    if (aliasMatch) {
      return { ref: aliasMatch.ref, alias: aliasMatch.alias };
    }
  }
  const parsed = parseModelRef(model, params.defaultProvider);
  if (!parsed) {
    return null;
  }
  return { ref: parsed };
}

export function resolveConfiguredModelRef(params: {
  cfg: EasyConfig;
  defaultProvider: string;
  defaultModel: string;
}): ModelRef {
  // Model choice is owned by the Model Router; this remains the compat
  // accessor for callers that only need "the configured default". Implicit
  // defaults (no catch-all configured) are embedded in the router, including
  // the agency-agent#37 billing safety (subscription providers preferred).
  const route = resolveRoute({ cfg: params.cfg, context: {} });
  // When NOTHING is configured (no routing data, no provider flagships) the
  // router answers with the platform constants; honour the caller's stated
  // defaults in that case -- that part of the old contract is still real for
  // callers that pass non-platform defaults.
  if (
    route.source === "platform" &&
    route.primary.provider === DEFAULT_PROVIDER &&
    route.primary.model === DEFAULT_MODEL &&
    route.fallbacks.length === 0
  ) {
    return normalizeModelRef(params.defaultProvider, params.defaultModel);
  }
  return route.primary;
}

export function resolveDefaultModelForAgent(params: { cfg: EasyConfig; agentId?: string }): ModelRef {
  return resolveRoute({
    cfg: params.cfg,
    context: { agentId: params.agentId },
  }).primary;
}

function resolveAllowedFallbacks(params: { cfg: EasyConfig; agentId?: string }): string[] {
  return resolveRoute({ cfg: params.cfg, context: { agentId: params.agentId } }).fallbacks;
}

export function resolveSubagentConfiguredModelSelection(params: {
  cfg: EasyConfig;
  agentId: string;
}): string | undefined {
  // subagents.model stays config-side: it is an input to the spawned
  // session's override (like a /model directive), not a parallel resolver.
  // The per-agent model itself comes from the router (resolveDefaultModelForAgent).
  const agentConfig = resolveAgentConfig(params.cfg, params.agentId);
  return (
    normalizeModelSelection(agentConfig?.subagents?.model) ??
    normalizeModelSelection(params.cfg.agents?.defaults?.subagents?.model)
  );
}

/**
 * The model a spawn PINS on the child session -- and only when a caller or an
 * operator actually asked for one: an explicit `model` on the spawn, else the
 * configured `subagents.model`. Absent both, the answer is `undefined` and
 * NOTHING is pinned, so the child's own run resolves its chain through the
 * Model Router with the full context it has by then (agent + taskKind derived
 * from its session key + its stored capability scope).
 *
 * There used to be a third rung here -- the agent's routed default, resolved
 * from an `{agentId}`-only context. It looked harmless and was the D1 defect
 * of 2026-08-31: an absent context value never matches a predicate, so every
 * task/scope rule was skipped and the DEFAULT chain's head came back; pinning
 * it then REPLACED the primary of the richer run-time resolution while that
 * resolution's fallbacks were still used. On mai every job worker was pinned
 * `openai-codex/gpt-5.6-terra` (the default chain's head) and walked
 * [terra, sol] instead of the compiler rule's [opus-5, sol, terra], dying on
 * its first model call for as long as codex was rate-limited. The contract
 * this restores is not new: `routeRole`'s own docstring, the spawn's comment
 * and the 2026-07-31 capability-scope ruling all already say a routed spawn
 * "does not pin a concrete provider or model".
 */
export function resolveSubagentSpawnModelSelection(params: {
  cfg: EasyConfig;
  agentId: string;
  modelOverride?: unknown;
}): string | undefined {
  return (
    normalizeModelSelection(params.modelOverride) ??
    resolveSubagentConfiguredModelSelection({
      cfg: params.cfg,
      agentId: params.agentId,
    })
  );
}

/**
 * Build the selectable model set from the runtime catalogue plus explicit
 * config-only references.
 *
 * `agents.defaults.models` is a legacy allowlist, but it also carries aliases
 * and per-model settings. Provider setup may seed only its recommended model.
 * Those entries can extend the runtime catalogue, but must never narrow it.
 */
export function buildAllowedModelSet(params: {
  cfg: EasyConfig;
  catalog: ModelCatalogEntry[];
  defaultProvider: string;
  defaultModel?: string;
  agentId?: string;
}): {
  allowAny: boolean;
  allowedCatalog: ModelCatalogEntry[];
  allowedKeys: Set<string>;
} {
  const rawAllowlist = (() => {
    const modelMap = params.cfg.agents?.defaults?.models ?? {};
    return Object.keys(modelMap);
  })();
  const allowAny = rawAllowlist.length === 0;
  const defaultModel = params.defaultModel?.trim();
  const defaultRef =
    defaultModel && params.defaultProvider ? parseModelRef(defaultModel, params.defaultProvider) : null;
  const defaultKey = defaultRef ? modelKey(defaultRef.provider, defaultRef.model) : undefined;
  const catalogKeys = new Set(params.catalog.map((entry) => modelKey(entry.provider, entry.id)));

  if (allowAny) {
    if (defaultKey) {
      catalogKeys.add(defaultKey);
    }
    return {
      allowAny: true,
      allowedCatalog: params.catalog,
      allowedKeys: catalogKeys,
    };
  }

  // The runtime catalogue is the platform-owned availability boundary. Keep
  // every catalogue row selectable even when agents.defaults.models contains
  // only a default, alias, or effort setting for one model.
  const allowedKeys = new Set(catalogKeys);
  const syntheticCatalogEntries = new Map<string, ModelCatalogEntry>();
  for (const raw of rawAllowlist) {
    const parsed = parseModelRef(raw, params.defaultProvider);
    if (!parsed) {
      continue;
    }
    const key = modelKey(parsed.provider, parsed.model);
    // Explicit allowlist entries are always trusted, even when bundled catalog
    // data is stale and does not include the configured model yet.
    allowedKeys.add(key);

    if (!catalogKeys.has(key) && !syntheticCatalogEntries.has(key)) {
      syntheticCatalogEntries.set(key, {
        id: parsed.model,
        name: parsed.model,
        provider: parsed.provider,
      });
    }
  }

  for (const fallback of resolveAllowedFallbacks({
    cfg: params.cfg,
    agentId: params.agentId,
  })) {
    const parsed = parseModelRef(fallback, params.defaultProvider);
    if (parsed) {
      const key = modelKey(parsed.provider, parsed.model);
      allowedKeys.add(key);

      if (!catalogKeys.has(key) && !syntheticCatalogEntries.has(key)) {
        syntheticCatalogEntries.set(key, {
          id: parsed.model,
          name: parsed.model,
          provider: parsed.provider,
        });
      }
    }
  }

  if (defaultKey) {
    allowedKeys.add(defaultKey);
  }

  const allowedCatalog = [...params.catalog, ...syntheticCatalogEntries.values()];

  if (allowedCatalog.length === 0 && allowedKeys.size === 0) {
    if (defaultKey) {
      catalogKeys.add(defaultKey);
    }
    return {
      allowAny: true,
      allowedCatalog: params.catalog,
      allowedKeys: catalogKeys,
    };
  }

  return { allowAny: false, allowedCatalog, allowedKeys };
}

// Curated models the runtime owns unconditionally for dispatch (anthropic /
// openai / openai-codex), sourced from curated-models.ts (THE one catalogue).
// The boot injector that used to write these rows into every config is REMOVED;
// this snapshot is what keeps the configured catalogue (and the non-directive
// allowlist path in auto-reply/reply/model-selection.ts) populated with curated
// models. Google and cloud-ollama are deliberately excluded: they are only
// useful with a credential, so merging them unconditionally would advertise
// dead ids; their dispatch comes from the per-run
// registry instead.
const CURATED_CONFIGURED_SNAPSHOT: readonly CuratedModel[] = [
  ...CURATED.anthropic,
  ...CURATED.openai,
  ...CURATED.codex,
];

/**
 * The operator-off provider set for run-primary admission (#488), read once
 * per command from the providers store through the canon derivation. Fail-
 * open on store trouble: an unreadable store must never refuse every model.
 */
export function readOperatorDisabledProviderIds(): ReadonlySet<string> {
  try {
    return resolveOperatorDisabledProviderIds(readProviders(), normalizeProviderIdForAuth);
  } catch {
    return new Set();
  }
}

/**
 * The operator-ignored model set for run-primary admission and write-time pin
 * refusal (ruling 25), read once per command from the routing store through
 * the canon derivation. Fail-open on store trouble, like the provider arm.
 */
export function readOperatorIgnoredModelKeys(): ReadonlySet<string> {
  try {
    return resolveOperatorIgnoredModelKeys(readUnavailableModels());
  } catch {
    return new Set();
  }
}

/** The one calm sentence for a refused switched-off provider (#488). Every
 * surface that refuses -- the run-primary gate, the session patch, the /model
 * directive, the agent tool relaying the runtime -- says exactly this, so the
 * operator meets one voice and the remedy by name. Callers pass already-
 * sanitised ids where the text reaches a log. */
export function formatProviderSwitchedOffRefusal(provider: string, model: string): string {
  return `Provider "${provider}" is switched off. Re-enable it under Settings → Providers to use "${provider}/${model}".`;
}

export type ProviderSwitchedOffRefusal = {
  kind: "PROVIDER_SWITCHED_OFF";
  provider: string;
  /** Provider-qualified model id, e.g. `anthropic/claude-opus-5`. */
  candidate: string;
  message: string;
};

/** The one calm sentence for a refused IGNORED model (ruling 25): same voice
 * and shape as the provider arm's, the remedy by name (the Ignore control on
 * the model's info panel). */
export function formatModelIgnoredRefusal(provider: string, model: string): string {
  return `Model "${provider}/${model}" is ignored. Unignore it from the model's info panel to use it.`;
}

export type ModelIgnoredRefusal = {
  kind: "MODEL_IGNORED";
  /** Provider-qualified model id. */
  candidate: string;
  message: string;
};

/** A write-time pin refusal: the provider arm (#488) or the model arm (ruling
 * 25). Both carry `candidate` + `message`; renderers need nothing else. */
export type ModelPinRefusal = ProviderSwitchedOffRefusal | ModelIgnoredRefusal;

export function isModelPinRefusal(refusal: { kind: string }): refusal is ModelPinRefusal {
  return refusal.kind === "PROVIDER_SWITCHED_OFF" || refusal.kind === "MODEL_IGNORED";
}

/**
 * The WRITE-TIME twin of the run-primary gate (#488, ruling 25): may this
 * model be PINNED to a session at all? Operator-intent arms only -- the
 * provider switch, then the model ignore; agent allowlists are run-time
 * concerns the gate still applies -- so a surface can never report "done"
 * about a pin that dispatch will refuse one turn later. Null when admitted.
 */
export function resolveModelPinRefusal(params: {
  provider: string;
  model: string;
  /** Defaults to a fresh store read; tests and batch callers pass the set. */
  disabledProviders?: ReadonlySet<string>;
  /** Defaults to a fresh store read; tests and batch callers pass the set. */
  ignoredModelKeys?: ReadonlySet<string>;
}): ModelPinRefusal | null {
  const disabled = params.disabledProviders ?? readOperatorDisabledProviderIds();
  const candidate = modelKey(params.provider, params.model);
  if (isProviderSwitchedOff(params.provider, disabled, normalizeProviderIdForAuth)) {
    return {
      kind: "PROVIDER_SWITCHED_OFF",
      provider: params.provider,
      candidate,
      message: formatProviderSwitchedOffRefusal(params.provider, params.model),
    };
  }
  const ignored = params.ignoredModelKeys ?? readOperatorIgnoredModelKeys();
  if (ignored.has(candidate)) {
    return {
      kind: "MODEL_IGNORED",
      candidate,
      message: formatModelIgnoredRefusal(params.provider, params.model),
    };
  }
  return null;
}

export type RunPrimaryRefusal =
  /** The operator switched the model's provider off -- intent, calm tone. */
  | "provider_switched_off"
  /** The operator ignored the model itself (ruling 25) -- intent, calm tone. */
  | "model_ignored"
  /** Outside this agent's allowlist (catalogue member, not allowed). */
  | "not_allowed"
  /** Not a catalogue member at all. */
  | "not_in_catalog";

/**
 * May this model become the RUN PRIMARY? The ONE admission question, asked
 * once from one owner wherever a model can be adopted as the primary -- the
 * sticky session pin, the stored override, the explicit run override. Three
 * independent checks that had to agree is the shape that produced #488;
 * this is the collapse: a control mutation here fails every gate at once.
 *
 * Precedence: the operator-intent arms FIRST, broadest level first (the
 * ladder: provider > model) -- intent outranks allowlists, so a switched-off
 * provider's model or an ignored model is refused even when allowlisted --
 * then the agent allowlist with its CLI-provider and catalogue-override
 * carve-outs exactly as before. Returns null when admitted.
 */
export function resolveRunPrimaryRefusal(params: {
  cfg?: EasyConfig;
  provider: string;
  model: string;
  disabledProviders: ReadonlySet<string>;
  /** Operator-ignored model keys (ruling 25); absent = no model arm. */
  ignoredModelKeys?: ReadonlySet<string>;
  allowAny: boolean;
  allowedKeys: ReadonlySet<string>;
  /** The model is a catalogue member (drives not_allowed vs not_in_catalog). */
  inCatalog: boolean;
  /** Explicit-override carve-out: any catalogue member may be requested. */
  allowCatalogModelOverride?: boolean;
}): RunPrimaryRefusal | null {
  if (isProviderSwitchedOff(params.provider, params.disabledProviders, normalizeProviderIdForAuth)) {
    return "provider_switched_off";
  }
  const key = modelKey(params.provider, params.model);
  if (params.ignoredModelKeys?.has(key)) {
    return "model_ignored";
  }
  if (isCliProvider(params.provider, params.cfg)) {
    return null;
  }
  if (params.allowAny) {
    return null;
  }
  if (params.allowedKeys.has(key)) {
    return null;
  }
  if (params.allowCatalogModelOverride === true && params.inCatalog) {
    return null;
  }
  return params.inCatalog ? "not_allowed" : "not_in_catalog";
}

export function buildConfiguredModelCatalog(params: { cfg: EasyConfig }): ModelCatalogEntry[] {
  const providers = params.cfg.models?.providers;
  // No providers block at all => no configured catalogue. Return empty so the
  // callers' "configured catalogue is empty" signal still fires and they fall
  // through to the full pi-ai catalogue (loadModelCatalog). The scrub keeps the
  // provider CONNECTION entries, so post-scrub `providers` is present (with
  // scrubbed/empty models[]) and the curated snapshot below still applies.
  if (!providers || typeof providers !== "object") {
    return [];
  }

  const catalog: ModelCatalogEntry[] = [];
  for (const [providerRaw, provider] of Object.entries(providers)) {
    const providerId = normalizeProviderId(providerRaw);
    if (!providerId || !Array.isArray(provider?.models)) {
      continue;
    }
    for (const model of provider.models) {
      const id = typeof model?.id === "string" ? model.id.trim() : "";
      if (!id) {
        continue;
      }
      const name = typeof model?.name === "string" && model.name.trim() ? model.name.trim() : id;
      const contextWindow =
        typeof model?.contextWindow === "number" && model.contextWindow > 0 ? model.contextWindow : undefined;
      const reasoning = typeof model?.reasoning === "boolean" ? model.reasoning : undefined;
      const input = Array.isArray(model?.input) ? model.input : undefined;
      catalog.push({
        provider: providerId,
        id,
        name,
        contextWindow,
        reasoning,
        input,
      });
    }
  }

  return mergeCuratedSnapshot(catalog);
}

/**
 * Merge the curated dispatch snapshot into a configured catalogue, deduped by
 * modelKey. Existing (config-derived) entries WIN -- so while the boot injector
 * still writes curated rows into the config the merge is a no-op, and after the
 * scrub removes them the snapshot supplies the curated models instead.
 */
function mergeCuratedSnapshot(catalog: ModelCatalogEntry[]): ModelCatalogEntry[] {
  const seen = new Set(catalog.map((entry) => modelKey(entry.provider, entry.id)));
  for (const model of CURATED_CONFIGURED_SNAPSHOT) {
    const provider = normalizeProviderId(model.provider);
    if (!provider) {
      continue;
    }
    const key = modelKey(provider, model.id);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    catalog.push({
      provider,
      id: model.id,
      name: model.name,
      contextWindow: model.contextWindow,
      reasoning: model.reasoning,
      input: model.input,
    });
  }
  return catalog;
}

export type ModelRefStatus = {
  key: string;
  inCatalog: boolean;
  allowAny: boolean;
  allowed: boolean;
};

export function getModelRefStatus(params: {
  cfg: EasyConfig;
  catalog: ModelCatalogEntry[];
  ref: ModelRef;
  defaultProvider: string;
  defaultModel?: string;
}): ModelRefStatus {
  const allowed = buildAllowedModelSet({
    cfg: params.cfg,
    catalog: params.catalog,
    defaultProvider: params.defaultProvider,
    defaultModel: params.defaultModel,
  });
  const key = modelKey(params.ref.provider, params.ref.model);
  return {
    key,
    inCatalog: params.catalog.some((entry) => modelKey(entry.provider, entry.id) === key),
    allowAny: allowed.allowAny,
    allowed: allowed.allowAny || allowed.allowedKeys.has(key),
  };
}

export function resolveAllowedModelRef(params: {
  cfg: EasyConfig;
  catalog: ModelCatalogEntry[];
  raw: string;
  defaultProvider: string;
  defaultModel?: string;
}):
  | { ref: ModelRef; key: string }
  | {
      error: string;
    } {
  const trimmed = params.raw.trim();
  if (!trimmed) {
    return { error: "invalid model: empty" };
  }

  const aliasIndex = buildModelAliasIndex({
    cfg: params.cfg,
    defaultProvider: params.defaultProvider,
  });
  const resolved = resolveModelRefFromString({
    raw: trimmed,
    defaultProvider: params.defaultProvider,
    aliasIndex,
  });
  if (!resolved) {
    return { error: `invalid model: ${trimmed}` };
  }

  const status = getModelRefStatus({
    cfg: params.cfg,
    catalog: params.catalog,
    ref: resolved.ref,
    defaultProvider: params.defaultProvider,
    defaultModel: params.defaultModel,
  });
  if (!status.allowed) {
    return { error: `model not allowed: ${status.key}` };
  }

  return { ref: resolved.ref, key: status.key };
}

/**
 * The Effort tab's per-model default for one model
 * (`agents.defaults.models[ref].params.thinking`), read under the canonical
 * key and the legacy spelling alike. One home: `resolveThinkingDefault` below
 * and the per-attempt resolver (`thinking-resolution.ts`) both read it here.
 */
export function configuredThinkingDefaultForModel(
  cfg: EasyConfig,
  provider: string,
  model: string,
): ThinkLevel | undefined {
  const configuredModels = cfg.agents?.defaults?.models;
  const canonicalKey = modelKey(provider, model);
  const legacyKey = legacyModelKey(provider, model);
  const perModelThinking =
    configuredModels?.[canonicalKey]?.params?.thinking ??
    (legacyKey ? configuredModels?.[legacyKey]?.params?.thinking : undefined);
  if (
    perModelThinking === "off" ||
    perModelThinking === "minimal" ||
    perModelThinking === "low" ||
    perModelThinking === "medium" ||
    perModelThinking === "high" ||
    perModelThinking === "xhigh" ||
    perModelThinking === "max" ||
    perModelThinking === "adaptive"
  ) {
    return perModelThinking;
  }
  return undefined;
}

export function resolveThinkingDefault(params: {
  cfg: EasyConfig;
  provider: string;
  model: string;
  catalog?: ModelCatalogEntry[];
}): ThinkLevel {
  const perModelThinking = configuredThinkingDefaultForModel(params.cfg, params.provider, params.model);
  if (perModelThinking) {
    return perModelThinking;
  }
  const configured = params.cfg.agents?.defaults?.thinkingDefault;
  if (configured) {
    return configured;
  }
  return resolveThinkingDefaultForModel({
    provider: params.provider,
    model: params.model,
    catalog: params.catalog,
  });
}

/** Default reasoning level when session/directive do not set it: "on" if model supports reasoning, else "off". */
export function resolveReasoningDefault(params: {
  provider: string;
  model: string;
  catalog?: ModelCatalogEntry[];
}): "on" | "off" {
  const key = modelKey(params.provider, params.model);
  const candidate = params.catalog?.find(
    (entry) =>
      (entry.provider === params.provider && entry.id === params.model) ||
      (entry.provider === key && entry.id === params.model),
  );
  return candidate?.reasoning === true ? "on" : "off";
}

/**
 * Resolve the model configured for Gmail hook processing.
 * Returns null if hooks.gmail.model is not set.
 */
export function resolveHooksGmailModel(params: { cfg: EasyConfig; defaultProvider: string }): ModelRef | null {
  const hooksModel = params.cfg.hooks?.gmail?.model;
  if (!hooksModel?.trim()) {
    return null;
  }

  const aliasIndex = buildModelAliasIndex({
    cfg: params.cfg,
    defaultProvider: params.defaultProvider,
  });

  const resolved = resolveModelRefFromString({
    raw: hooksModel,
    defaultProvider: params.defaultProvider,
    aliasIndex,
  });

  return resolved?.ref ?? null;
}

/**
 * Normalize a model selection value (string or `{primary?: string}`) to a
 * plain trimmed string.  Returns `undefined` when the input is empty/missing.
 * Shared by sessions-spawn and cron isolated-agent model resolution.
 */
export function normalizeModelSelection(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed || undefined;
  }
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const primary = (value as { primary?: unknown }).primary;
  if (typeof primary === "string" && primary.trim()) {
    return primary.trim();
  }
  return undefined;
}
