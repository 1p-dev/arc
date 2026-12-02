import { resolveThinkingDefaultForModel } from "../auto-reply/thinking.shared.js";
import {
  isProviderSwitchedOff,
  resolveOperatorDisabledProviderIds,
  resolveOperatorIgnoredModelKeys,
} from "../canon/availability.js";
import { isPlayerOneAiModel, PLAYER_ONE_AI_MODEL_ID, PLAYER_ONE_PLAN_PROVIDER_ID } from "../canon/player-one-plans.js";
import { isVoiceOnlyProvider, voiceOnlyProviderRefusal } from "../canon/player-one-voice.js";
import { isCatalogueModelIdOf } from "../catalog/catalogue-model-ids.js";
import {
  CURATED,
  type CuratedModel,
  curatedBareModelCandidates,
  curatedCanonicalRef,
  curatedCanonicalModelId,
  curatedMakerPrefixedModelId,
  curatedSuccessor,
  isCuratedModel,
  isCuratedProvider,
  type RankedModelNeed,
} from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveAgentConfig } from "./agent-scope.js";
import type { ModelCatalogEntry } from "./model-catalog.js";
import { modelKey } from "./model-key.js";

// Re-exported so the seven existing importers keep their path; the derivation
// itself lives in the leaf module that the routing store can also afford.
export { modelKey };
import { compareServingProviders, preferredSubscription } from "../canon/provider-preference.js";
import { evaluateStoredCredentialEligibility } from "./auth-profiles/credential-state.js";
import { listProfilesForProvider } from "./auth-profiles/provider-profiles.js";
import { profileRoutabilityOfKind } from "./auth-profiles/routability.js";
import { ensureAuthProfileStore } from "./auth-profiles/store.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { isProfileInCooldown } from "./auth-profiles/usage.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";
import {
  findNormalizedProviderKey,
  findNormalizedProviderValue,
  normalizeProviderId,
  normalizeProviderIdForAuth,
} from "./provider-id.js";
import {
  discoveredRowsServingCanonical,
  getDiscoveredModelMetadata,
  normalizeVerifiedCanonicalRef,
} from "./providers/router-feature-carry.js";
import { readProviders } from "./providers/store.js";
import { type ChatRowJudge, readChatRowJudge } from "./routing/chat-row-routability.js";
import { resolveNeedPickOnAccount, resolveProviderConnectivity, resolveRoute } from "./routing/router.js";
import { readRoutingTable, readUnavailableModels } from "./routing/store.js";
import { isSubscriptionServedByStore } from "./subscription-served.js";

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

export function isCliProvider(provider: string, cfg?: PlayerOneConfig): boolean {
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

/**
 * The catalogue provider whose rows name a provider's model ids: its own, except
 * google-vertex, which serves Google's Gemini ids.
 */
function catalogueProviderFor(provider: string): string {
  return provider === "google-vertex" ? "google" : provider;
}

function normalizeProviderModelId(provider: string, model: string): string {
  // An id that lost its provider's own prefix (NVIDIA serves `nvidia/<model>`,
  // and a key an older build collapsed reads as `<model>`) gets it back when the
  // prefixed id is one the catalogue names and the bare one is not.
  if (!isCatalogueModelIdOf(provider, model) && isCatalogueModelIdOf(provider, `${provider}/${model}`)) {
    return curatedCanonicalModelId(provider, `${provider}/${model}`);
  }
  // A spelling the catalogue lists for a row (its otherIds) becomes the row's
  // id, ignoring case. A no-op for a provider the catalogue does not curate.
  const canonical = curatedCanonicalModelId(catalogueProviderFor(provider), model);
  if (provider === "vercel-ai-gateway" && !model.includes("/")) {
    // Vercel's ids carry the maker's prefix (`<maker>/<model>`). A bare id names
    // the Vercel row, or superseded id, that ends with it. Anything else passes
    // as written.
    return curatedMakerPrefixedModelId(provider, model) ?? canonical;
  }
  // OpenRouter's ids carry the maker's prefix too (`<maker>/<model>`), so a bare
  // id names the OpenRouter row, or superseded id, that ends with it. Anything
  // else is an OpenRouter-native model, which needs the full
  // "openrouter/<name>" as the model ID sent to the API. Models from external
  // providers already contain a slash (`<upstream>/<model>`) and are passed
  // through as-is (#12924).
  if (provider === "openrouter" && !model.includes("/")) {
    return curatedMakerPrefixedModelId(provider, model) ?? `openrouter/${model}`;
  }
  return canonical;
}

export function normalizeModelRef(provider: string, model: string): ModelRef {
  const normalizedProvider = normalizeProviderId(provider);
  const normalizedModel = normalizeProviderModelId(normalizedProvider, model.trim());
  return { provider: normalizedProvider, model: normalizedModel };
}

/** What a bare model id (one with no `provider/`) names, read from the catalogue and the instance. */
export type BareModelResolution =
  | { kind: "resolved"; ref: ModelRef }
  /** Several models answer to the name and no single connected one decides it: each full ref, in catalogue order. */
  | { kind: "ambiguous"; refs: string[] }
  /** No catalogue model and none of the operator's own configured models answers to the name. */
  | { kind: "unknown" };

/**
 * The model a bare id names, in this order: the one catalogue model that
 * answers to it (a row id or other id, an alias, a dated snapshot or a
 * superseded key); of several, the one whose provider is connected here; of
 * several connected, the one whose provider comes first in the operator's own
 * provider order (the Model Router's, which set_provider_order writes); then
 * the operator's own configured model of that id, when exactly one provider
 * has it. Never by catalogue order: a name the operator's order does not
 * settle is ambiguous, and the caller names each full ref. Without `cfg` only
 * the single-candidate rule applies.
 */
export function resolveBareModelRef(name: string, cfg?: PlayerOneConfig): BareModelResolution {
  const bare = name.trim();
  if (!bare || bare.includes("/")) {
    return { kind: "unknown" };
  }
  const candidates = curatedBareModelCandidates(bare);
  if (candidates.length === 1) {
    const [only] = candidates;
    return { kind: "resolved", ref: normalizeModelRef(only.provider, only.id) };
  }
  if (candidates.length > 1) {
    if (cfg) {
      const connected = new Set(resolveProviderConnectivity(cfg).ids.map((id) => normalizeProviderId(id)));
      const reachable = candidates.filter((candidate) => connected.has(normalizeProviderId(candidate.provider)));
      if (reachable.length === 1) {
        const [only] = reachable;
        return { kind: "resolved", ref: normalizeModelRef(only.provider, only.id) };
      }
      const preferred = reachable.length > 1 ? firstInOperatorProviderOrder(reachable) : undefined;
      if (preferred) {
        return { kind: "resolved", ref: normalizeModelRef(preferred.provider, preferred.id) };
      }
    }
    const configured = cfg ? inferUniqueProviderFromConfiguredModels({ cfg, model: bare }) : undefined;
    if (configured) {
      return { kind: "resolved", ref: normalizeModelRef(configured, bare) };
    }
    return { kind: "ambiguous", refs: candidates.map((candidate) => modelKey(candidate.provider, candidate.id)) };
  }
  const configuredProvider = cfg ? inferUniqueProviderFromConfiguredModels({ cfg, model: bare }) : undefined;
  if (configuredProvider) {
    return { kind: "resolved", ref: normalizeModelRef(configuredProvider, bare) };
  }
  return { kind: "unknown" };
}

/**
 * Why a bare id an operator typed names no model, as one sentence to show
 * them, or undefined when `raw` is not a bare id read through the catalogue
 * (it has a provider, the caller gave a context provider, or it resolves).
 */
export function bareModelRefError(raw: string, defaultProvider?: string, cfg?: PlayerOneConfig): string | undefined {
  const bare = raw.trim();
  if (!bare || bare.includes("/") || defaultProvider?.trim()) {
    return undefined;
  }
  const resolved = resolveBareModelRef(bare, cfg);
  if (resolved.kind === "ambiguous") {
    return `model "${bare}" names more than one model here; use one of: ${resolved.refs.join(", ")}`;
  }
  if (resolved.kind === "unknown") {
    return `model "${bare}" names no model in the catalogue or the configured models; write it as provider/${bare}`;
  }
  return undefined;
}

/**
 * Of several connected candidates, the one whose provider the operator's own
 * provider order puts first, or undefined when the order names none of them
 * (or cannot be read).
 */
function firstInOperatorProviderOrder<T extends { provider: string }>(candidates: readonly T[]): T | undefined {
  let order: string[];
  try {
    order = (readRoutingTable().providerOrder ?? []).map((id) => normalizeProviderId(id));
  } catch {
    return undefined;
  }
  let best: { candidate: T; position: number } | undefined;
  for (const candidate of candidates) {
    const position = order.indexOf(normalizeProviderId(candidate.provider));
    if (position >= 0 && (!best || position < best.position)) {
      best = { candidate, position };
    }
  }
  return best?.candidate;
}

/**
 * What the subscription step reads, when the caller already holds it (the
 * router, once for a resolution). Each one absent is read here.
 */
export type SubscriptionStepFacts = {
  /** The one rule for a chat row (routing/chat-row-routability.ts). */
  judge?: ChatRowJudge;
  /** The connected providers, asked only when another provider serves the model. */
  connectivity?: () => { ids: readonly string[]; disabled: ReadonlySet<string> };
  /** Model keys the routing store has flagged or the operator ignored. */
  unavailable?: ReadonlySet<string>;
  /** The operator's provider order. */
  providerOrder?: readonly string[];
};

/** One account row that serves a picked model, and whether a plan pays for it (canon/provider-preference.ts). */
export type SameModelRow = { provider: string; id: string; subscription: boolean };

/**
 * The verified canonical model (`<maker>/<id>`) a row serves, or undefined when the row names no model the signed
 * catalogue knows on the asked provider. A curated row answers by its `inheritsFrom`, else by a sibling curated row's
 * (a maker without `inheritsFrom`, such as anthropic-vertex, still reaches the router rows the maker's id maps to),
 * else by itself. A router row answers by the canonical model its discovery verified. A custom or uncurated provider
 * reusing a curated model id answers nothing (#612): it names a distinct endpoint and never folds.
 */
function canonicalModelOfRow(
  ref: ModelRef,
): { canonical: string; curated: Array<{ provider: string; id: string }> } | undefined {
  const current = normalizeProviderId(ref.provider);
  const byId = curatedBareModelCandidates(ref.model);
  const asked = byId.find((candidate) => normalizeProviderId(candidate.provider) === current);
  if (asked) {
    const canonical =
      curatedCanonicalRef(asked.provider, asked.id) ??
      byId.map((candidate) => curatedCanonicalRef(candidate.provider, candidate.id)).find(Boolean) ??
      `${asked.provider}/${asked.id}`;
    return { canonical, curated: byId };
  }
  const discovered = normalizeVerifiedCanonicalRef(getDiscoveredModelMetadata(ref.provider, ref.model)?.canonicalRef);
  if (!discovered) {
    return undefined;
  }
  const slash = discovered.indexOf("/");
  return { canonical: discovered, curated: curatedBareModelCandidates(discovered.slice(slash + 1)) };
}

/**
 * The stored accounts of `provider` that could take a turn of `modelId` now: a credential routing can use (not a
 * machine sign-in, an empty one or an environment reference: evaluateStoredCredentialEligibility, as the rest of
 * routing), routable for chat for that model (not one used only when picked) and not resting, cooling or switched off
 * (the canon's one availability verdict). Undefined when the provider holds no stored account (a keyless or local
 * endpoint), which the row judge alone decides.
 */
function usableAccountsOf(
  store: AuthProfileStore,
  provider: string,
  modelId: string,
  now: number,
): string[] | undefined {
  const accounts = listProfilesForProvider(store, provider);
  if (accounts.length === 0) {
    return undefined;
  }
  return accounts.filter(
    (profileId) =>
      store.profiles[profileId] !== undefined &&
      evaluateStoredCredentialEligibility({ credential: store.profiles[profileId], now }).eligible && // secret-scan-ok: a stored account passed by reference, no value
      profileRoutabilityOfKind({ store, profileId, kind: "chat", modelId })?.routable === true &&
      !isProfileInCooldown(store, profileId, now),
  );
}

/** The store narrowed to some accounts, for reading how those accounts bill. */
function billedByAccounts(
  store: AuthProfileStore,
  profileIds: readonly string[],
): Pick<AuthProfileStore, "profiles" | "ownerBilling"> {
  return {
    profiles: Object.fromEntries(profileIds.map((id) => [id, store.profiles[id]])),
    ownerBilling: store.ownerBilling,
  };
}

/**
 * Every other account row that serves the model `ref` names, usable now, in the one Accounts order (Frank, 1 Dec 2026
 * 13:29: "the account's list should just be one, the order there should dictate what happens"; T-15b94974f8f3): the
 * curated rows of the same model and the router rows whose verified canonical model it is, whichever row the pick
 * started on. A row counts only when its provider is connected and not switched off, the model is not flagged or
 * ignored there, the rule lets the row run by itself for chat, and at least one of its accounts could take the turn
 * now (routable for chat, not resting, cooling or switched off). Whether a plan pays is read over those usable accounts
 * only, so a Flat-rate account that is out never makes its per-use sibling look like a plan. `current` is how `ref`
 * itself bills. Undefined when nothing else serves the model.
 */
function sameModelServing(
  ref: ModelRef,
  cfg: PlayerOneConfig,
  facts: SubscriptionStepFacts,
): { current: SameModelRow; rows: SameModelRow[]; order: readonly string[] } | undefined {
  const model = canonicalModelOfRow(ref);
  if (!model) {
    return undefined;
  }
  const current = normalizeProviderId(ref.provider);
  // The same model through a router: router ids differ from the catalogue's (cliproxy/gemini-4-neon-xhigh for
  // player-one-provider/gemini-4-neon), so a bare-id match never finds them.
  // Asked by the model's canonical ref and by each curated row of it, so a row whose maker the catalogue does not
  // name (openai-codex/gpt-6-sol, with the router's row mapped to openai/gpt-6-sol) still finds it: a few map reads.
  const routed = [...new Set([model.canonical, ...model.curated.map((row) => `${row.provider}/${row.id}`)])].flatMap(
    (canonical) => discoveredRowsServingCanonical(canonical),
  );
  const others = [...model.curated, ...routed].filter((row) => normalizeProviderId(row.provider) !== current);
  if (others.length === 0) {
    return undefined;
  }
  // From the auth profile store the runtime already holds, never a file read: this runs on the turn path
  // (scripts/check-turn-path-whole-reads.mjs) and on every read of a chat's pin.
  const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
  const { ids, disabled } = facts.connectivity ? facts.connectivity() : resolveProviderConnectivity(cfg);
  const connected = new Set(ids.map((id) => normalizeProviderId(id)));
  const unavailable = facts.unavailable ?? new Set(readUnavailableModels().map((row) => row.modelKey));
  const now = Date.now();
  let judge = facts.judge;
  const rows: SameModelRow[] = [];
  const seen = new Set<string>();
  for (const row of others) {
    const provider = normalizeProviderId(row.provider);
    const key = modelKey(row.provider, row.id);
    if (
      seen.has(key) ||
      !connected.has(provider) ||
      isProviderSwitchedOff(row.provider, disabled, normalizeProviderIdForAuth) ||
      unavailable.has(key) ||
      !(judge ??= readChatRowJudge({ store }))({ provider: row.provider, model: row.id }).routable
    ) {
      continue;
    }
    const usable = usableAccountsOf(store, row.provider, row.id, now);
    if (usable && usable.length === 0) {
      continue;
    }
    seen.add(key);
    const billedBy = usable ? billedByAccounts(store, usable) : store;
    // With the row's id: a router or custom connection can be Flat rate for one model only (canon/owner-billing.ts).
    rows.push({
      provider: row.provider,
      id: row.id,
      subscription: isSubscriptionServedByStore(row.provider, billedBy, row.id),
    });
  }
  if (rows.length === 0) {
    return undefined;
  }
  // How the asked row bills, read the same way: a resting plan account beside a usable key leaves it per use.
  const currentUsable = usableAccountsOf(store, ref.provider, ref.model, now);
  const currentBilledBy = currentUsable && currentUsable.length > 0 ? billedByAccounts(store, currentUsable) : store;
  return {
    current: {
      provider: ref.provider,
      id: ref.model,
      subscription: isSubscriptionServedByStore(ref.provider, currentBilledBy, ref.model),
    },
    rows,
    order: facts.providerOrder ?? readRoutingTable().providerOrder ?? [],
  };
}

/**
 * The picked model's rotation for one row (T-15b94974f8f3): every other account row that serves the same model and
 * could take the turn now, split by the one Accounts order (`compareServingProviders`: the order, then a plan breaks a
 * tie) into the rows ranked ahead of `ref` and the rows after it, each in that order. The walk and the route try
 * `ahead`, then `ref`, then `behind`, before any other model. Empty when nothing else serves it, or with no config.
 */
export function sameModelRotationFor(
  ref: ModelRef,
  cfg: PlayerOneConfig | undefined,
  facts: SubscriptionStepFacts = {},
): { ahead: ModelRef[]; behind: ModelRef[] } {
  const none = { ahead: [], behind: [] };
  if (!cfg) {
    return none;
  }
  try {
    const serving = sameModelServing(ref, cfg, facts);
    if (!serving) {
      return none;
    }
    const sorted = serving.rows.toSorted((a, b) => compareServingProviders(a, b, serving.order));
    const toRef = (row: SameModelRow) => normalizeModelRef(row.provider, row.id);
    return {
      ahead: sorted.filter((row) => compareServingProviders(row, serving.current, serving.order) < 0).map(toRef),
      behind: sorted.filter((row) => compareServingProviders(row, serving.current, serving.order) >= 0).map(toRef),
    };
  } catch {
    // An optimisation of which account serves, never a reason to fail a turn.
    return none;
  }
}

/**
 * The subscription step's answer for one row (canon/provider-preference.ts), which a chat's pin moves by: the plan
 * that should serve `ref` instead of the per-token row it names, or undefined. Of the rows `sameModelServing` finds
 * (curated rows of the same model and router rows of it, each with an account that could take the turn now), the
 * plan-billed one that the operator's provider order puts first, or that the order leaves level. Undefined when `ref`
 * is itself plan-billed, or when nothing outranks it.
 */
export function subscriptionAlternativeFor(
  ref: ModelRef,
  cfg: PlayerOneConfig | undefined,
  facts: SubscriptionStepFacts = {},
): ModelRef | undefined {
  if (!cfg) {
    return undefined;
  }
  try {
    const serving = sameModelServing(ref, cfg, facts);
    if (!serving || serving.current.subscription) {
      return undefined;
    }
    const best = preferredSubscription(serving.current, serving.rows, serving.order);
    return best ? normalizeModelRef(best.provider, best.id) : undefined;
  } catch {
    // An optimisation of whose account pays, never a reason to fail a turn.
    return undefined;
  }
}

/**
 * Parse `provider/model`, or a bare `model`. A bare id is read against
 * `defaultProvider` when the caller has one from its own context (a session's
 * provider, a route's primary); otherwise it resolves through the catalogue
 * (resolveBareModelRef), and null when it names no single model.
 */
export function parseModelRef(raw: string, defaultProvider?: string, cfg?: PlayerOneConfig): ModelRef | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const slash = trimmed.indexOf("/");
  if (slash === -1) {
    const contextProvider = defaultProvider?.trim();
    if (contextProvider) {
      return normalizeModelRef(contextProvider, trimmed);
    }
    const resolved = resolveBareModelRef(trimmed, cfg);
    return resolved.kind === "resolved" ? resolved.ref : null;
  }
  const providerRaw = trimmed.slice(0, slash).trim();
  const model = trimmed.slice(slash + 1).trim();
  if (!providerRaw || !model) {
    return null;
  }
  return normalizeModelRef(providerRaw, model);
}

/**
 * A stored (provider, model) pair as a ref: normalised against its provider,
 * or, when the provider is missing, the bare model read through the catalogue
 * (resolveBareModelRef). Null when a provider-less model names no single model.
 */
export function modelRefFor(provider: string | undefined, model: string, cfg?: PlayerOneConfig): ModelRef | null {
  const providerId = provider?.trim();
  return providerId ? normalizeModelRef(providerId, model) : parseModelRef(model, undefined, cfg);
}

export function inferUniqueProviderFromConfiguredModels(params: {
  cfg: PlayerOneConfig;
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
    const parsed = parseModelRef(ref);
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

export function resolveAllowlistModelKey(raw: string, defaultProvider?: string, cfg?: PlayerOneConfig): string | null {
  const parsed = parseModelRef(raw, defaultProvider, cfg);
  if (!parsed) {
    return null;
  }
  return modelKey(parsed.provider, parsed.model);
}

export function buildConfiguredAllowlistKeys(params: {
  cfg: PlayerOneConfig | undefined;
  /** The provider a bare key is read against; without one it resolves through the catalogue. */
  defaultProvider?: string;
}): Set<string> | null {
  const rawAllowlist = Object.keys(params.cfg?.agents?.defaults?.models ?? {});
  if (rawAllowlist.length === 0) {
    return null;
  }

  const keys = new Set<string>();
  for (const raw of rawAllowlist) {
    const key = resolveAllowlistModelKey(raw ?? "", params.defaultProvider, params.cfg);
    if (key) {
      keys.add(key);
    }
  }
  return keys.size > 0 ? keys : null;
}

export function buildModelAliasIndex(params: {
  cfg: PlayerOneConfig;
  /** The provider a bare key is read against; without one it resolves through the catalogue. */
  defaultProvider?: string;
}): ModelAliasIndex {
  const byAlias = new Map<string, { alias: string; ref: ModelRef }>();
  const byKey = new Map<string, string[]>();

  const rawModels = params.cfg.agents?.defaults?.models ?? {};
  for (const [keyRaw, entryRaw] of Object.entries(rawModels)) {
    const parsed = parseModelRef(keyRaw ?? "", params.defaultProvider, params.cfg);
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
  /** The provider a bare id is read against; without one it resolves through the catalogue. */
  defaultProvider?: string;
  /** For a bare id with no default provider: which providers are connected, and the operator's own models. */
  cfg?: PlayerOneConfig;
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
  const parsed = parseModelRef(model, params.defaultProvider, params.cfg);
  if (!parsed) {
    return null;
  }
  return { ref: parsed };
}

/**
 * The instance's default model: the Model Router's answer for a run with no
 * context. Implicit defaults (no catch-all configured) are embedded in the
 * router, including the old tracker #37 billing safety (subscription
 * providers preferred). Undefined when the router has no model at all, which
 * is an instance with no provider connected: there is no model to name, and a
 * caller that needs one to run a turn refuses rather than inventing one.
 */
export function resolveConfiguredModelRef(params: { cfg: PlayerOneConfig }): ModelRef | undefined {
  return resolveRoute({ cfg: params.cfg, context: {} }).primary;
}

/**
 * The model a run was handed, with a half it left empty (provider or model)
 * filled from the router's default, as the run has always read it. Undefined
 * when neither the caller nor the router names a model -- no provider is
 * connected -- so the run refuses instead of dispatching a model written here.
 */
export function resolveRunModelRef(params: {
  cfg: PlayerOneConfig | undefined;
  provider?: string;
  model?: string;
}): ModelRef | undefined {
  const provider = params.provider?.trim();
  const model = params.model?.trim();
  if (provider && model) {
    return { provider, model };
  }
  const fallback = resolveConfiguredModelRef({ cfg: params.cfg ?? {} });
  const runProvider = provider || fallback?.provider;
  const runModel = model || fallback?.model;
  return runProvider && runModel ? { provider: runProvider, model: runModel } : undefined;
}

/** The default model of one agent, as the router resolves it; undefined with no provider connected. */
export function resolveDefaultModelForAgent(params: { cfg: PlayerOneConfig; agentId?: string }): ModelRef | undefined {
  return resolveRoute({
    cfg: params.cfg,
    context: { agentId: params.agentId },
  }).primary;
}

/** A model a job runs on, with the level its chain entry carries. */
export type JobModelEntry = { ref: ModelRef; thinking?: ThinkLevel };

/** The answer for a job: the model and its level, the operator's rule when
 *  one chose it, and the rest of the chain it came from. */
export type JobModel = JobModelEntry & {
  /** The Advanced Routing rule that chose the model (the route's
   *  `matchedRuleId`). Absent when no rule did. */
  ruleId?: string;
  /** The rest of the chain the model came from, in order, each with its
   *  level. Absent when the chain has one entry. */
  fallbacks?: JobModelEntry[];
  /** The auth profile the job runs on: its chat's own credential, when the account pins one. */
  profileId?: string;
  /** A pick by need: where the model came from (agents/model-picks.ts). */
  needSource?: "catalogue" | "modelPicks" | "session-model";
  /** Why a pick by need fell back to the session's own model, when it did. */
  fellBack?: string;
  refused?: undefined;
};

/** A job by need that must not run: one no person watches, on an account whose terms rule out background use. */
export type JobRefused = {
  ref?: undefined;
  refused: string;
  thinking?: undefined;
  ruleId?: undefined;
  fallbacks?: undefined;
  profileId?: undefined;
  needSource?: undefined;
  fellBack?: undefined;
};

/**
 * The account a background job runs on, and the session's own model on it
 * (agents/model-picks.ts): the routing context's `account`.
 *
 *   - A job inside a chat (a title, the topic label, a file summary, search
 *     ranking) runs on the chat's account: the model its turn runs on right
 *     now (`turn`), else the one its session last ran (`session`), with the
 *     session's pinned auth profile. It is attended: the operator started it.
 *   - A job with no session (Fold, a job an operator's tool call makes) runs
 *     on its agent's default route, or the instance's with no agent. It is
 *     unattended, so it never falls onto an account whose terms rule out
 *     background use.
 *
 * Undefined when nothing names a model (no provider connected).
 */
export type JobAccount = {
  account: { provider: string; profileId?: string; model?: string; thinking?: ThinkLevel };
  attended: boolean;
};

export function jobAccount(params: {
  cfg: PlayerOneConfig;
  agentId?: string;
  turn?: { provider: string; model: string; thinking?: ThinkLevel; profileId?: string };
  session?: { modelProvider?: string; model?: string; authProfileOverride?: string };
}): JobAccount | undefined {
  const turn = params.turn;
  if (turn?.provider.trim() && turn.model.trim()) {
    return {
      account: {
        provider: turn.provider.trim(),
        model: turn.model.trim(),
        ...(turn.thinking ? { thinking: turn.thinking } : {}),
        ...(turn.profileId ? { profileId: turn.profileId } : {}),
      },
      attended: true,
    };
  }
  const session = params.session;
  const profileId = session?.authProfileOverride?.trim() || undefined;
  if (session?.modelProvider?.trim() && session.model?.trim()) {
    return {
      account: {
        provider: session.modelProvider.trim(),
        model: session.model.trim(),
        ...(profileId ? { profileId } : {}),
      },
      attended: true,
    };
  }
  const route = resolveRoute({ cfg: params.cfg, context: params.agentId ? { agentId: params.agentId } : {} });
  const primary = route.primary;
  if (!primary) {
    return undefined;
  }
  const thinking = route.thinking?.[modelKey(primary.provider, primary.model)];
  return {
    account: {
      provider: primary.provider,
      model: primary.model,
      ...(thinking ? { thinking } : {}),
      ...(profileId && session ? { profileId } : {}),
    },
    attended: session !== undefined,
  };
}

/**
 * The model a background job runs on, with the level its route entry carries:
 * the router's answer for the job's own context (its routing scope, its need
 * and its account), so a pick by need arrives with the effort it was graded
 * at and stays on the job's account. A job that is not the chat itself asks
 * this rather than for the agent's default. The answer names the Advanced
 * Routing rule that chose the model (`ruleId`, the route's `matchedRuleId`),
 * when one did, carries the rest of the chain (`fallbacks`), each entry with
 * its level, and the auth profile the job runs on (`profileId`).
 *
 * `account` is the job's (`jobAccount`), and `attended` whether a person is
 * using the chat it serves. `pickOnly` asks for the need's pick on `account`
 * alone, below any rule, so it never carries a `ruleId`: for a caller that
 * asked the operator's rules first.
 *
 * `{ refused }` when the job must not run: it is unattended and its account's
 * terms rule out background use. Undefined when the route names no model
 * (nothing connected).
 */
export function resolveModelForJob(params: {
  cfg: PlayerOneConfig;
  agentId?: string;
  scope?: string;
  need?: RankedModelNeed;
  account?: JobAccount["account"];
  attended?: boolean;
  pickOnly?: boolean;
}): JobModel | JobRefused | undefined {
  if (params.pickOnly && params.need && params.account?.provider.trim()) {
    return needPickOnAccount({
      cfg: params.cfg,
      need: params.need,
      account: params.account,
      attended: params.attended ?? false,
    });
  }
  const route = resolveRoute({
    cfg: params.cfg,
    context: {
      ...(params.agentId ? { agentId: params.agentId } : {}),
      ...(params.scope ? { scope: params.scope } : {}),
      ...(params.need ? { need: params.need } : {}),
      ...(params.account ? { account: params.account } : {}),
      ...(params.attended !== undefined ? { attended: params.attended } : {}),
    },
  });
  if (route.refused) {
    return { refused: route.refused.message };
  }
  const primary = route.primary;
  if (!primary) {
    return undefined;
  }
  const entry = (ref: ModelRef): JobModelEntry => {
    const thinking = route.thinking?.[modelKey(ref.provider, ref.model)];
    return { ref, ...(thinking ? { thinking } : {}) };
  };
  const fallbacks = route.fallbacks.flatMap((raw) => {
    const ref = splitProviderModel(raw);
    return ref ? [entry(ref)] : [];
  });
  return {
    ...entry(primary),
    ...(route.matchedRuleId ? { ruleId: route.matchedRuleId } : {}),
    ...(fallbacks.length > 0 ? { fallbacks } : {}),
    ...(route.authProfile ? { profileId: route.authProfile } : {}),
    ...(route.needPick ? { needSource: route.needPick.source } : {}),
    ...(route.needPick?.fellBack ? { fellBack: route.needPick.fellBack } : {}),
  };
}

/** `provider/model` as a reference, or null when either half is missing. */
function splitProviderModel(raw: string): ModelRef | null {
  const slash = raw.indexOf("/");
  return slash > 0 && slash < raw.length - 1 ? { provider: raw.slice(0, slash), model: raw.slice(slash + 1) } : null;
}

/**
 * The need's pick on one account, below any rule: the router's need tier
 * answers it (`resolveNeedPickOnAccount`), so the pick asks the rule on the
 * job's own account the same way, and is kept to connected providers and to
 * models the routing store has not flagged or the operator ignored.
 */
function needPickOnAccount(params: {
  cfg: PlayerOneConfig;
  need: RankedModelNeed;
  account: JobAccount["account"];
  attended: boolean;
}): JobModel | JobRefused | undefined {
  const { pick, refs, thinking } = resolveNeedPickOnAccount({
    cfg: params.cfg,
    need: params.need,
    account: params.account,
    attended: params.attended,
  });
  if (!pick?.ref) {
    return pick?.account ? { refused: pick.refused } : undefined;
  }
  const [first, ...rest] = refs;
  if (!first) {
    return undefined;
  }
  const entry = (ref: ModelRef): JobModelEntry => {
    const level = thinking?.[modelKey(ref.provider, ref.model)];
    return { ref, ...(level ? { thinking: level } : {}) };
  };
  const profileId =
    pick.account.profileId && normalizeProviderId(first.provider) === pick.account.provider
      ? pick.account.profileId
      : undefined;
  return {
    ...entry(first),
    ...(rest.length > 0 ? { fallbacks: rest.map(entry) } : {}),
    ...(profileId ? { profileId } : {}),
    needSource: pick.source,
    ...(pick.fellBack ? { fellBack: pick.fellBack } : {}),
  };
}

function resolveAllowedFallbacks(params: { cfg: PlayerOneConfig; agentId?: string }): string[] {
  return resolveRoute({ cfg: params.cfg, context: { agentId: params.agentId } }).fallbacks;
}

export function resolveSubagentConfiguredModelSelection(params: {
  cfg: PlayerOneConfig;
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
 * The effort twin of the model above, read from the same two places in the
 * same order: `agents.<id>.subagents.thinking`, else
 * `agents.defaults.subagents.thinking`. Returned as written -- the vocabulary
 * check belongs to whoever is about to refuse by name.
 */
export function resolveSubagentConfiguredEffortSelection(params: {
  cfg: PlayerOneConfig;
  agentId: string;
}): string | undefined {
  // `subagents.thinking` is not on the typed shape (the config schema carries
  // allowAgents and model there), so it is read the way every other caller
  // reads it: as an unknown string on the same bag.
  const readThinking = (bag: unknown): string | undefined => {
    const value = (bag as { thinking?: unknown } | undefined)?.thinking;
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  };
  const agentConfig = resolveAgentConfig(params.cfg, params.agentId);
  return readThinking(agentConfig?.subagents) ?? readThinking(params.cfg.agents?.defaults?.subagents);
}

/**
 * Build the selectable model set from the runtime catalogue plus explicit
 * config-only references.
 *
 * `agents.defaults.models` is a legacy allowlist, but it also carries aliases
 * and per-model settings. Provider setup may seed only its recommended model.
 * Those entries can extend the runtime catalogue, but must never narrow it.
 */
/**
 * The ref an allowlist key or fallback admits. For a provider the catalogue
 * curates, the catalogue is the only source of models: a key naming a current
 * row admits it; a key naming a superseded row admits its SUCCESSOR, so a chat
 * or channel pinned to a removed model keeps running on the model that
 * replaced it rather than falling back to the default (operator ruling,
 * 2026-09-23); a key naming a dropped row with no successor admits nothing.
 * Boot repair then moves the key itself (catalog/model-routing-check.ts). An
 * uncurated provider's keys are the operator's own and extend the catalogue.
 */
function admittedAllowlistRef(ref: ModelRef): ModelRef | null {
  if (!isCuratedProvider(ref.provider) || isCuratedModel(ref.provider, ref.model)) {
    return ref;
  }
  const successor = curatedSuccessor(ref.provider, ref.model);
  return successor ? { provider: ref.provider, model: successor } : null;
}

function admitConfiguredRef(
  parsed: ModelRef | null,
  allowedKeys: Set<string>,
  catalogKeys: ReadonlySet<string>,
  syntheticCatalogEntries: Map<string, ModelCatalogEntry>,
): void {
  const ref = parsed ? admittedAllowlistRef(parsed) : null;
  if (!ref) {
    return;
  }
  const key = modelKey(ref.provider, ref.model);
  allowedKeys.add(key);
  if (!catalogKeys.has(key) && !syntheticCatalogEntries.has(key)) {
    const row = Object.values(CURATED)
      .flat()
      .find((m) => m.provider === ref.provider && m.id === ref.model);
    syntheticCatalogEntries.set(key, { id: ref.model, name: row?.name ?? ref.model, provider: ref.provider });
  }
}

export function buildAllowedModelSet(params: {
  cfg: PlayerOneConfig;
  catalog: ModelCatalogEntry[];
  /** The provider a bare id is read against; without one it resolves through the catalogue. */
  defaultProvider?: string;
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
    // Explicit allowlist entries are always trusted, even when bundled catalog
    // data is stale and does not include the configured model yet -- except
    // on a curated provider, see admittedAllowlistRef.
    admitConfiguredRef(
      parseModelRef(raw, params.defaultProvider, params.cfg),
      allowedKeys,
      catalogKeys,
      syntheticCatalogEntries,
    );
  }

  for (const fallback of resolveAllowedFallbacks({
    cfg: params.cfg,
    agentId: params.agentId,
  })) {
    admitConfiguredRef(
      parseModelRef(fallback, params.defaultProvider, params.cfg),
      allowedKeys,
      catalogKeys,
      syntheticCatalogEntries,
    );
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
function curatedConfiguredSnapshot(): readonly CuratedModel[] {
  // Read when needed, never at import: a hosted catalogue can change these rows while the gateway runs.
  return [...CURATED.anthropic, ...CURATED.openai, ...CURATED.codex];
}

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
  return `Provider "${provider}" is switched off. Re-enable it under Admin → Accounts to use "${provider}/${model}".`;
}

export type ProviderSwitchedOffRefusal = {
  kind: "PROVIDER_SWITCHED_OFF";
  provider: string;
  /** Provider-qualified model id, `<provider>/<model>`. */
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
  | "not_in_catalog"
  /**
   * Player One AI (`player-one-provider/player-one-ai`) while no plan holds a model: the pin is kept and passed over,
   * and serves again when a plan brings it back (A-1201-11). Never a refusal of the turn.
   */
  | "plan_model_gone"
  /** One of Player One Provider's own rows while a plan's Player One AI stands in for them: kept, passed over. */
  | "plan_hides_model";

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
  cfg?: PlayerOneConfig;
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
  // Asked of the catalogue in hand, where the plan row lives while a plan holds a model: a caller's catalogue may be
  // one it did not load (no allowlist), and this pin must never be dispatched to a provider that has no such model.
  if (isPlayerOneAiModel(params.provider, params.model) && !isCuratedModel(params.provider, params.model)) {
    return "plan_model_gone";
  }
  if (
    normalizeProviderId(params.provider) === PLAYER_ONE_PLAN_PROVIDER_ID &&
    !isCuratedModel(PLAYER_ONE_PLAN_PROVIDER_ID, params.model) &&
    isCuratedModel(PLAYER_ONE_PLAN_PROVIDER_ID, PLAYER_ONE_AI_MODEL_ID)
  ) {
    return "plan_hides_model";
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

export function buildConfiguredModelCatalog(params: { cfg: PlayerOneConfig }): ModelCatalogEntry[] {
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
  for (const model of curatedConfiguredSnapshot()) {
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
  cfg: PlayerOneConfig;
  catalog: ModelCatalogEntry[];
  ref: ModelRef;
  defaultProvider?: string;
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
  cfg: PlayerOneConfig;
  catalog: ModelCatalogEntry[];
  raw: string;
  /** The provider a bare id is read against; without one it resolves through the catalogue. */
  defaultProvider?: string;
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
    cfg: params.cfg,
    aliasIndex,
  });
  if (!resolved) {
    return { error: bareModelRefError(trimmed, params.defaultProvider, params.cfg) ?? `invalid model: ${trimmed}` };
  }
  // Player One Voice only transcribes voice: never a chat pick (canon/player-one-voice.ts).
  if (isVoiceOnlyProvider(resolved.ref.provider)) {
    return { error: voiceOnlyProviderRefusal(resolved.ref.provider) };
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
  cfg: PlayerOneConfig,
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
  cfg: PlayerOneConfig;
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
    cfg: params.cfg,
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
export function resolveHooksGmailModel(params: { cfg: PlayerOneConfig; defaultProvider?: string }): ModelRef | null {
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
    cfg: params.cfg,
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
